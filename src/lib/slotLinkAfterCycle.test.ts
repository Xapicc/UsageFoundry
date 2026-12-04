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
 * A link planted at a slot **between a step's check and the step**, not before
 * the first of them.
 *
 * Each step in a run's slot asked `isSlotDirectory` and then awaited git — a
 * chain of children, or one that is the operator's verify command for up to
 * fifteen minutes — before using the slot, so a link planted in that stretch
 * was followed by the use the check had been asked for. The link is planted
 * here from inside the spawn of the first git child after the check, once that
 * child has started in the real slot: the latest the check could have been
 * asked and the earliest a planter can be sure of the moment.
 */
describe("a link planted at a run's slot after a step has checked it", () => {
  const review = require("./review") as typeof import("./review");
  const land = require("./land") as typeof import("./land");

  /**
   * Run `body`, and plant a link by `plant` just after the spawn of the first
   * git child `matches` accepts has returned: that child has already changed
   * into the directory it was started in, so it ran where the check looked and
   * every call after it runs where the link points.
   */
  async function plantingAfterGitSpawn(
    matches: (cwd: string, args: string[]) => boolean,
    plant: () => void,
    body: () => Promise<unknown>,
  ): Promise<string | null> {
    const real = { spawn: childProcess.spawn, spawnSync: childProcess.spawnSync } as Record<
      "spawn" | "spawnSync",
      (...args: unknown[]) => unknown
    >;
    let planted: string | null = null;
    for (const name of ["spawn", "spawnSync"] as const) {
      childProcess[name] = (command: unknown, ...rest: unknown[]) => {
        const child = real[name](command, ...rest);
        const args = (rest[0] as string[] | undefined) ?? [];
        const cwd = (rest[1] as { cwd?: string } | undefined)?.cwd ?? "";
        if (planted === null && command === config.GIT_BIN && matches(cwd, args)) {
          planted = `${cwd}: git ${args.filter((arg) => !arg.includes("=")).join(" ")}`;
          plant();
        }
        return child;
      };
    }
    try {
      await body();
    } finally {
      Object.assign(childProcess, real);
    }
    return planted;
  }

  /**
   * A run that makes one commit in its own checkout. `onCycle` runs in the
   * cycle's spawn after the commit, so a planter can be armed by the cycle and
   * not by anything the run did before it.
   */
  function startRun(folder: string, onCycle: () => void = () => {}): { id: string; slot: string } {
    saveSettings({ maxConcurrentRuns: 4 });
    during = (cwd) => {
      fs.writeFileSync(path.join(cwd, "note.md"), "the run's work\n");
      sh(cwd, "add", "-A");
      sh(cwd, "commit", "-q", "-m", "write note.md");
      onCycle();
    };
    const id = orchestrator.createRun({
      folder,
      mountId: null,
      prompt: "write a note",
      budget: { maxIterations: 1 },
      origin: "form",
      isolate: true,
    }).id;
    const slot = orchestrator.getRun(id)!.worktree_path!;
    assert.ok(slot.startsWith(path.join(tmp, "workspace", ".uf-worktrees")), slot);
    return { id, slot };
  }

  const stampCases = [
    { name: "the branch is read", slug: "stamp-head", match: (args: string[]) => args.includes("--abbrev-ref") },
    { name: "the commits are re-made", slug: "stamp-tree", match: (args: string[]) => args.includes("commit-tree") },
  ];
  for (const { name, slug, match } of stampCases) {
    it(`is not followed by the trailer stamp when it lands after ${name}`, async () => {
      makeRepo(path.join(tmp, "workspace", slug));
      const far = path.join(tmp, `elsewhere-${slug}`);
      let cycleRan = false;
      const { id, slot } = startRun(slug, () => {
        cycleRan = true;
      });
      let farTip = "";
      let through: string[] = [];

      const planted = await plantingAfterGitSpawn(
        (cwd, args) => cycleRan && cwd === slot && match(args),
        () => {
          farTip = linkSlotToAnotherCheckout(slot, far);
        },
        async () => {
          through = await gitSpawnedThrough(slot, far, async () => {
            await settled(id);
            await handoffDecided(id);
          });
        },
      );
      const branch = orchestrator.getRun(id)!.worktree_branch!;

      assert.notEqual(planted, null, "the link was never planted, so this proves nothing");
      assert.ok(fs.lstatSync(slot).isSymbolicLink(), "the fixture's link is gone");
      assert.deepEqual(
        through.filter((call) => call.includes(" update-ref ")),
        [],
        "the stamp moved a branch in the repository the link points at",
      );
      assert.equal(sh(far, "rev-parse", branch), farTip, "the far repository's branch moved");
      assert.doesNotMatch(sh(far, "log", "--format=%B", branch), /UF-Run/);
      assert.deepEqual(through, [], "git was run through the link after it was planted");
      const lead = `Run trailers were not added to ${branch}: the checkout at ${slot} is no longer a directory`;
      assert.ok(
        logLines(id).some((line) => line.startsWith(lead)),
        `no log line starting "${lead}" in:\n${logLines(id).join("\n")}`,
      );
    });
  }

  it("writes no handoff card off the far checkout when the link lands after the log is read", async () => {
    makeRepo(path.join(tmp, "workspace", "handoff-slot"));
    const far = path.join(tmp, "elsewhere-handoff-slot");
    const { id, slot } = startRun("handoff-slot");
    await settled(id);
    await handoffDecided(id);
    assert.equal(handoffCards(id), 1, "the run's own card was not written");
    const run = orchestrator.getRun(id)!;
    let through: string[] = [];

    const planted = await plantingAfterGitSpawn(
      (cwd, args) => cwd === slot && args.includes("log"),
      () => {
        linkSlotToAnotherCheckout(slot, far);
      },
      async () => {
        through = await gitSpawnedThrough(slot, far, () => orchestrator.emitHandoff(id, run, slot));
      },
    );

    assert.notEqual(planted, null, "the link was never planted, so this proves nothing");
    assert.deepEqual(through, [], "git was run through the link after it was planted");
    assert.equal(handoffCards(id), 1, "a handoff card was written off the far checkout");
    const lead = `No handoff card was written: the checkout at ${slot}`;
    assert.ok(
      logLines(id).some((line) => line.startsWith(lead)),
      `no log line starting "${lead}" in:\n${logLines(id).join("\n")}`,
    );
  });

  const handoffFolderCases = [
    { name: "its status", slug: "handoff-folder", match: (args: string[]) => args.includes("status") },
    { name: "its branch", slug: "handoff-branch", match: (args: string[]) => args.includes("--abbrev-ref") },
  ];
  for (const { name, slug, match } of handoffFolderCases) {
    it(`offers no merge from a repository that became a link after the handoff read ${name}`, async () => {
      const repo = makeRepo(path.join(tmp, "workspace", slug));
      const far = path.join(tmp, `elsewhere-${slug}`);
      const { id, slot } = startRun(slug);
      await settled(id);
      await handoffDecided(id);
      const run = orchestrator.getRun(id)!;
      let through: string[] = [];

      const planted = await plantingAfterGitSpawn(
        (cwd, args) => cwd === repo && match(args),
        () => {
          makeRepo(far);
          sh(far, "checkout", "-q", "-b", run.worktree_branch!);
          fs.renameSync(repo, `${repo}-aside`);
          fs.symlinkSync(far, repo);
        },
        async () => {
          through = await gitSpawnedThrough(repo, far, () => orchestrator.emitHandoff(id, run, slot));
        },
      );

      assert.notEqual(planted, null, "the link was never planted, so this proves nothing");
      assert.deepEqual(through, [], "git was run through the link after it was planted");
      const cards = dbMod
        .db()
        .prepare("SELECT payload FROM run_events WHERE run_id = ? AND kind = 'handoff' ORDER BY id")
        .all(id) as Array<{ payload: string }>;
      const last = JSON.parse(cards[cards.length - 1].payload) as {
        merge: string | null;
        mergeBlocked: string | null;
      };
      assert.equal(last.merge, null, "a merge command was offered off a repository that was not read");
      assert.match(String(last.mergeBlocked), /no merge command is offered/);
    });
  }

  /** A finished isolated run recorded at `slot`, a checkout of `branch` made in `repo`. */
  function recordedRun(tag: string, repo: string, branch: string, slot: string) {
    const id = `slot-step-${tag}`;
    dbMod
      .db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations,
                           created_at, finished_at, isolation, repo_root, worktree_path,
                           worktree_branch, worktree_base, worktree_base_branch)
         VALUES (?, ?, 'work', 'completed', '{"maxIterations":1}', 1, 1, ?, ?,
                 'worktree', ?, ?, ?, ?, 'main')`,
      )
      .run(id, repo, Date.now(), Date.now(), repo, slot, branch, sh(repo, "rev-parse", "main"));
    return orchestrator.getRun(id)!;
  }

  it("is not where an assist is started once the link lands after the slot's branch is read", async () => {
    const repo = makeRepo(path.join(tmp, "workspace", "assist-slot"));
    const slot = path.join(orchestrator.worktreeStore(repo)!, `${orchestrator.repoSlug(repo)}-1`);
    const branch = "uf/assist-slot";
    sh(repo, "worktree", "add", "-q", "-b", branch, slot);
    const run = recordedRun("assist-slot", repo, branch, slot);
    assert.equal(await review.assistCwd(run, slot), slot, "the slot was refused before any link");
    const far = path.join(tmp, "elsewhere-assist-slot");

    const planted = await plantingAfterGitSpawn(
      (cwd, args) => cwd === slot && args.includes("--abbrev-ref"),
      () => {
        linkSlotToAnotherCheckout(slot, far);
      },
      async () => {
        assert.equal(
          await review.assistCwd(run, slot),
          repo,
          "the assist was started through the link rather than in the repository",
        );
      },
    );

    assert.notEqual(planted, null, "the link was never planted, so this proves nothing");
    assert.ok(fs.lstatSync(slot).isSymbolicLink(), "the fixture's link is gone");
  });

  it("is not where an assist is started once a run's own folder becomes a link after its branch is read", async () => {
    const repo = makeRepo(path.join(tmp, "workspace", "assist-folder"));
    const id = "slot-step-assist-folder";
    dbMod
      .db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations,
                           created_at, finished_at, isolation, repo_root)
         VALUES (?, ?, 'work', 'completed', '{"maxIterations":1}', 1, 1, ?, ?, 'none', ?)`,
      )
      .run(id, repo, Date.now(), Date.now(), repo);
    const run = orchestrator.getRun(id)!;
    assert.equal(await review.assistCwd(run, repo), repo, "the folder was refused before any link");
    const far = makeRepo(path.join(tmp, "elsewhere-assist-folder"));

    const planted = await plantingAfterGitSpawn(
      (cwd, args) => cwd === repo && args.includes("--abbrev-ref"),
      () => {
        fs.renameSync(repo, `${repo}-aside`);
        fs.symlinkSync(far, repo);
      },
      async () => {
        assert.equal(await review.assistCwd(run, repo), null, "the assist was started through the link");
      },
    );

    assert.notEqual(planted, null, "the link was never planted, so this proves nothing");
  });

  /**
   * The verify command, which records where it ran in a file outside every
   * checkout: a file in the slot would be uncommitted work to every check that
   * reads the slot after it.
   */
  const verifyScript = path.join(tmp, "verify-where.js");
  fs.writeFileSync(
    verifyScript,
    `const fs = require("node:fs");\nfs.writeFileSync(process.argv[2], fs.realpathSync("."));\n`,
  );

  /** A run's finished branch checked out in its own slot, with a commit on it. */
  function verifiableRun(tag: string) {
    const repo = makeRepo(path.join(tmp, "workspace", tag));
    const slot = path.join(orchestrator.worktreeStore(repo)!, `${orchestrator.repoSlug(repo)}-1`);
    const branch = `uf/${tag}`;
    sh(repo, "worktree", "add", "-q", "-b", branch, slot);
    fs.writeFileSync(path.join(slot, "work.txt"), "work\n");
    sh(slot, "add", "-A");
    sh(slot, "commit", "-q", "-m", "work");
    const marker = path.join(tmp, `${tag}-ran`);
    return {
      repo,
      slot,
      branch,
      marker,
      command: `${process.execPath} ${verifyScript} ${marker}`,
      run: recordedRun(tag, repo, branch, slot),
    };
  }

  it("is not where the verify command runs once the link lands after the commit is read", async () => {
    const { slot, marker, command, run } = verifiableRun("verify-before");
    const far = path.join(tmp, "elsewhere-verify-before");

    let through: string[] = [];

    const planted = await plantingAfterGitSpawn(
      (cwd, args) => cwd === slot && args.includes("--verify") && args.at(-1) === "HEAD",
      () => {
        linkSlotToAnotherCheckout(slot, far);
      },
      async () => {
        through = await gitSpawnedThrough(slot, far, async () => {
          const outcome = await land.verifyBranchForReview(run, command);
          assert.equal(outcome.passed, false, "a check that ran in another checkout passed");
        });
      },
    );

    assert.notEqual(planted, null, "the link was never planted, so this proves nothing");
    assert.deepEqual(through, [], "git was run through the link after it was planted");
    assert.equal(
      fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "never ran",
      "never ran",
      "the verify command ran through the link",
    );
  });

  it("does not pass a check whose slot became a link while its command ran", async () => {
    const { slot, branch, marker, command, run } = verifiableRun("verify-after");
    const far = path.join(tmp, "elsewhere-verify-after");

    let through: string[] = [];

    const planted = await plantingAfterGitSpawn(
      (cwd, args) => fs.existsSync(marker) && cwd === slot && args.at(-1) === branch,
      () => {
        linkSlotToAnotherCheckout(slot, far);
      },
      async () => {
        through = await gitSpawnedThrough(slot, far, async () => {
          const outcome = await land.verifyBranchForReview(run, command);
          assert.equal(outcome.passed, false, "a branch read through a link passed its check");
        });
      },
    );

    assert.notEqual(planted, null, "the link was never planted, so this proves nothing");
    assert.deepEqual(through, [], "git was run through the link after it was planted");
  });

  it("does not pass a check whose slot became a link as its command exited", async () => {
    const { slot, marker, command, run } = verifiableRun("verify-exit");
    const far = path.join(tmp, "elsewhere-verify-exit");
    // Planted from the command's own exit, since no git child sits between the
    // command and the first read after it: the check in front of that read is
    // the one this proves, and the command ran in the real slot.
    const real = childProcess.spawn as (...args: unknown[]) => { on(event: string, fn: () => void): unknown };
    let planted = false;
    childProcess.spawn = (spawnCommand: unknown, ...rest: unknown[]) => {
      const child = real(spawnCommand, ...rest);
      if (spawnCommand === process.execPath && (rest[0] as string[])[0] === verifyScript) {
        child.on("exit", () => {
          if (planted) return;
          planted = true;
          linkSlotToAnotherCheckout(slot, far);
        });
      }
      return child;
    };
    let through: string[] = [];
    try {
      through = await gitSpawnedThrough(slot, far, async () => {
        const outcome = await land.verifyBranchForReview(run, command);
        assert.equal(outcome.passed, false, "a branch read through a link passed its check");
      });
    } finally {
      childProcess.spawn = real;
    }

    assert.equal(planted, true, "the link was never planted, so this proves nothing");
    assert.deepEqual(through, [], "git was run through the link after it was planted");
    assert.equal(fs.readFileSync(marker, "utf8"), slot, "the command did not run in the real slot");
  });

  const switchBackCases = [
    { name: "the command's leftovers are read", slug: "switch-merge", plantAt: "merge-head", expectRan: false },
    { name: "its branch is read", slug: "switch-head", plantAt: "head", expectRan: true },
    { name: "its status is read", slug: "switch-status", plantAt: "status", expectRan: true },
  ] as const;
  for (const { name, slug, plantAt, expectRan } of switchBackCases) {
    it(`is not switched back through a link that lands after ${name}`, async () => {
      const { repo, slot, branch, marker, command, run } = verifiableRun(slug);
      // A later run's checkout: the slot is on its branch until the check
      // switches it to this run's, and the switch back puts it there again.
      const holds = `uf/later-${slug}`;
      sh(slot, "switch", "-q", "-c", holds, "main");
      assert.ok(sh(repo, "rev-parse", "--verify", `refs/heads/${branch}`), "the run's branch is gone");
      const far = path.join(tmp, `elsewhere-${slug}`);
      let seenHead = false;
      let through: string[] = [];

      const planted = await plantingAfterGitSpawn(
        (cwd, args) => {
          // Only the slot's children after the command has run: what follows
          // the command's own check is read-backs, then the switch back's, and
          // its first read is the branch's.
          if (cwd !== slot || !fs.existsSync(marker)) return false;
          if (plantAt === "merge-head") return args.includes("MERGE_HEAD");
          if (args.includes("--abbrev-ref")) {
            seenHead = true;
            return plantAt === "head";
          }
          return plantAt === "status" && seenHead && args.includes("status");
        },
        () => {
          linkSlotToAnotherCheckout(slot, far);
          sh(far, "branch", holds);
          // Clean, so that nothing but the link's being followed can stop the
          // switch back reading it as the command's leftovers.
          fs.rmSync(path.join(far, ".bashrc"));
        },
        async () => {
          through = await gitSpawnedThrough(slot, far, async () => {
            const outcome = await land.verifyBranchForReview(run, command);
            if (expectRan) {
              assert.equal(outcome.passed, true, `the check did not pass: ${JSON.stringify(outcome)}`);
            }
          });
        },
      );

      assert.notEqual(planted, null, "the link was never planted, so this proves nothing");
      assert.equal(
        sh(far, "rev-parse", "--abbrev-ref", "HEAD"),
        branch,
        "the switch back moved the far checkout's branch",
      );
      // The switch back's own first read, which the entry check keeps from the
      // link in every case; the rest of what runs through it after a plant at
      // `merge-head` is the read-backs it interrupts, which are not this check's.
      assert.deepEqual(
        through.filter((call) => call.includes("--abbrev-ref")),
        [],
        "the switch back read the slot's branch through the link",
      );
      if (expectRan) assert.deepEqual(through, [], "git was run through the link after it was planted");
    });
  }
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
    // Both files matched and both were refused, so the checkout's own line may
    // not say the repository needed no seeding (measured: it did, above the
    // line that names them).
    const checkout = lines.find((line) => line.startsWith("Working in an isolated checkout on branch "));
    assert.ok(checkout !== undefined, `no checkout line, in:\n${lines.join("\n")}`);
    assert.doesNotMatch(checkout, /nothing to seed|matched none of/);
    assert.match(checkout, /\(nothing seeded: 2 left out, named below\)$/);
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

/**
 * `plantingAfterGitSpawn`, copied out of the describe above it so that the
 * blocks below stand on their own: run `body`, and call `plant` just after the
 * spawn of the first git child `matches` accepts has returned, when that child
 * has already changed into the directory it was started in. Returns that
 * child's argv, or null when none matched.
 */
async function plantedAtGitSpawn(
  matches: (cwd: string, args: string[]) => boolean,
  plant: () => void,
  body: () => Promise<unknown>,
): Promise<string | null> {
  const real = { spawn: childProcess.spawn, spawnSync: childProcess.spawnSync } as Record<
    "spawn" | "spawnSync",
    (...args: unknown[]) => unknown
  >;
  let planted: string | null = null;
  for (const name of ["spawn", "spawnSync"] as const) {
    childProcess[name] = (command: unknown, ...rest: unknown[]) => {
      const child = real[name](command, ...rest);
      const args = (rest[0] as string[] | undefined) ?? [];
      const cwd = (rest[1] as { cwd?: string } | undefined)?.cwd ?? "";
      if (planted === null && command === config.GIT_BIN && matches(cwd, args)) {
        planted = `${cwd}: git ${args.filter((arg) => !arg.includes("=")).join(" ")}`;
        plant();
      }
      return child;
    };
  }
  try {
    await body();
  } finally {
    Object.assign(childProcess, real);
  }
  return planted;
}

/**
 * Run `body`, and call `plant` as the first git child `matches` accepts
 * exits. Not at its spawn, as `plantedAtGitSpawn` does: git finds its
 * repository from the path of its working directory, re-read after it starts,
 * so a link planted then races the child's own setup, which can meet the
 * repository moved aside and the link not yet made and fail in git rather
 * than in the check under test. At `exit` the read is whole, and nothing after
 * it has run, because `spawnGit` settles on `close`, which follows. Returns
 * that child's argv, or null when none matched.
 */
async function plantedAtGitExit(
  matches: (cwd: string, args: string[]) => boolean,
  plant: () => void,
  body: () => Promise<unknown>,
): Promise<string | null> {
  const real = childProcess.spawn as (...args: unknown[]) => EventEmitter;
  let matched = false;
  let planted: string | null = null;
  childProcess.spawn = (command: unknown, ...rest: unknown[]) => {
    const child = real(command, ...rest);
    const args = (rest[0] as string[] | undefined) ?? [];
    const cwd = (rest[1] as { cwd?: string } | undefined)?.cwd ?? "";
    if (!matched && command === config.GIT_BIN && matches(cwd, args)) {
      matched = true;
      child.once("exit", () => {
        planted = `${cwd}: git ${args.filter((arg) => !arg.includes("=")).join(" ")}`;
        plant();
      });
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

/**
 * The first probe step `git()` spawns in `cwd` once `after` has been spawned:
 * the read that opens the filter probe of the next content call there, and so
 * the first child between the caller's last ask and that call
 * (`landResolverRechecksHarness.ts`' helper of the name, for `plantedAtGitExit`).
 */
function theFirstProbeStepIn(cwd: string, after: (args: string[], cwd: string) => boolean) {
  let armed = false;
  return (at: string, args: string[]) => {
    if (!armed) {
      armed = after(args, at);
      return false;
    }
    return at === cwd && args.includes("--show-cdup");
  };
}

describe("a link planted at a switched slot once switchBlocker has read it", () => {
  const land = require("./land") as typeof import("./land");

  it("is not where the switch's checkout runs", async () => {
    const tag = "switched-blocker";
    const repo = makeRepo(path.join(tmp, "workspace", tag));
    const slot = path.join(orchestrator.worktreeStore(repo)!, `${orchestrator.repoSlug(repo)}-1`);
    const branch = `uf/${tag}`;
    sh(repo, "worktree", "add", "-q", "-b", branch, slot);
    fs.writeFileSync(path.join(slot, "work.txt"), "work\n");
    sh(slot, "add", "-A");
    sh(slot, "commit", "-q", "-m", "work");
    // A later run's checkout, which the check has to switch to this run's branch.
    const holds = `uf/later-${tag}`;
    sh(slot, "switch", "-q", "-c", holds, "main");
    const id = `switched-slot-${tag}`;
    dbMod
      .db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations,
                           created_at, finished_at, isolation, repo_root, worktree_path,
                           worktree_branch, worktree_base, worktree_base_branch)
         VALUES (?, ?, 'work', 'completed', '{"maxIterations":1}', 1, 1, ?, ?,
                 'worktree', ?, ?, ?, ?, 'main')`,
      )
      .run(id, repo, Date.now(), Date.now(), repo, slot, branch, sh(repo, "rev-parse", "main"));
    const run = orchestrator.getRun(id)!;
    // Outside every checkout, because a file in the slot would be uncommitted work.
    const marker = path.join(tmp, `${tag}-ran`);
    const script = path.join(tmp, `${tag}-verify.js`);
    fs.writeFileSync(script, `require("node:fs").writeFileSync(process.argv[2], process.cwd());\n`);
    const far = path.join(tmp, `elsewhere-${tag}`);
    let through: string[] = [];
    const outcomes: Array<Awaited<ReturnType<typeof land.verifyBranchForReview>>> = [];

    const planted = await plantedAtGitSpawn(
      // `switchBlocker`'s last child, after which only `untrackedAt`'s
      // synchronous reads stand before the checkout.
      (cwd, args) => cwd === slot && args.includes("diff-tree") && args.includes(`refs/heads/${branch}`),
      () => {
        linkSlotToAnotherCheckout(slot, far);
        // So that a checkout of the run's branch sent through the link succeeds.
        sh(far, "branch", branch);
      },
      async () => {
        through = await gitSpawnedThrough(slot, far, async () => {
          outcomes.push(await land.verifyBranchForReview(run, `${process.execPath} ${script} ${marker}`));
        });
      },
    );

    assert.notEqual(planted, null, "the link was never planted, so this proves nothing");
    assert.ok(fs.lstatSync(slot).isSymbolicLink(), "the fixture's link is gone");
    assert.equal(
      sh(far, "rev-parse", "--abbrev-ref", "HEAD"),
      holds,
      "the switch moved the far checkout's branch",
    );
    assert.deepEqual(through, [], "git was run through the link after it was planted");
    assert.equal(fs.existsSync(marker), false, "the verify command ran");
    const [outcome] = outcomes;
    assert.equal(outcome.passed, false, "a check whose slot became a link passed");
    assert.match(
      outcome.reason,
      /It was not switched back to uf\/switched-blocker for the check, because the checkout is no longer a directory standing at its own path inside a workspace mount\./,
    );
  });
});

/**
 * A link planted at a switched slot **as a probe step of the switch's or the
 * switch back's `checkout` exits**, which the ask ahead of `git()` cannot
 * refuse: `checkout` is a probed subcommand, so `git()` awaits a `rev-parse`, a
 * `config` and an `ls-files` first, and the steps after the plant ran in the
 * link's target. Each `checkout` hands its ask to `git()` as `stands`.
 */
describe("a link planted at a switched slot as a probe step of its checkout exits", () => {
  const land = require("./land") as typeof import("./land");
  const SLOT_LINKED =
    "the checkout is no longer a directory standing at its own path inside a workspace mount";

  /** A finished run's branch, and the slot a later run took over and holds `holds` in. */
  function switchedSlot(tag: string) {
    const repo = makeRepo(path.join(tmp, "workspace", tag));
    const slot = path.join(orchestrator.worktreeStore(repo)!, `${orchestrator.repoSlug(repo)}-1`);
    const branch = `uf/${tag}`;
    sh(repo, "worktree", "add", "-q", "-b", branch, slot);
    fs.writeFileSync(path.join(slot, "work.txt"), "work\n");
    sh(slot, "add", "-A");
    sh(slot, "commit", "-q", "-m", "work");
    const holds = `uf/later-${tag}`;
    sh(slot, "switch", "-q", "-c", holds, "main");
    const id = `switched-probe-${tag}`;
    dbMod
      .db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations,
                           created_at, finished_at, isolation, repo_root, worktree_path,
                           worktree_branch, worktree_base, worktree_base_branch)
         VALUES (?, ?, 'work', 'completed', '{"maxIterations":1}', 1, 1, ?, ?,
                 'worktree', ?, ?, ?, ?, 'main')`,
      )
      .run(id, repo, Date.now(), Date.now(), repo, slot, branch, sh(repo, "rev-parse", "main"));
    // Outside every checkout, because a file in the slot would be uncommitted work.
    const marker = path.join(tmp, `${tag}-ran`);
    const script = path.join(tmp, `${tag}-verify.js`);
    fs.writeFileSync(script, `require("node:fs").writeFileSync(process.argv[2], process.cwd());\n`);
    return {
      slot,
      branch,
      holds,
      marker,
      far: path.join(tmp, `elsewhere-${tag}`),
      run: orchestrator.getRun(id)!,
      command: `${process.execPath} ${script} ${marker}`,
    };
  }

  it("is not where the switch's checkout runs once its probe has begun", async () => {
    const { slot, branch, holds, marker, far, run, command } = switchedSlot("probe-switch");
    let through: string[] = [];
    const outcomes: Array<Awaited<ReturnType<typeof land.verifyBranchForReview>>> = [];
    // `switchBlocker`'s last child, then the next probe step in the slot: the
    // first read of the switch's own `checkout`.
    const firstStep = theFirstProbeStepIn(
      slot,
      (args, cwd) => cwd === slot && args.includes("diff-tree") && args.includes(`refs/heads/${branch}`),
    );

    const planted = await plantedAtGitExit(
      firstStep,
      () => {
        linkSlotToAnotherCheckout(slot, far);
        // So that a checkout of the run's branch sent through the link succeeds.
        sh(far, "branch", branch);
      },
      async () => {
        through = await gitSpawnedThrough(slot, far, async () => {
          outcomes.push(await land.verifyBranchForReview(run, command));
        });
      },
    );

    assert.notEqual(planted, null, "the link was never planted, so this proves nothing");
    assert.ok(planted!.includes("--show-cdup"), `planted at ${planted}, not at a probe step`);
    assert.ok(fs.lstatSync(slot).isSymbolicLink(), "the fixture's link is gone");
    assert.deepEqual(through, [], "git was run through the link after it was planted");
    assert.equal(sh(far, "rev-parse", "--abbrev-ref", "HEAD"), holds, "the switch moved the far checkout's branch");
    assert.equal(fs.existsSync(marker), false, "the verify command ran");
    const [outcome] = outcomes;
    assert.equal(outcome.passed, false, "a check whose slot became a link passed");
    assert.match(
      outcome.reason,
      new RegExp(`It was not switched back to ${branch} for the check, because ${SLOT_LINKED}\\.`),
    );
  });

  it("is not where the switch back's checkout runs once its probe has begun", async () => {
    const { slot, branch, holds, marker, far, run, command } = switchedSlot("probe-back");
    let through: string[] = [];
    const outcomes: Array<Awaited<ReturnType<typeof land.verifyBranchForReview>>> = [];
    // The switch back's own `status`, which follows its read of HEAD's branch and
    // follows the command: the first probe step after it is the `checkout`'s.
    let readHead = false;
    const firstStep = theFirstProbeStepIn(slot, (args, cwd) => {
      if (cwd !== slot || !fs.existsSync(marker)) return false;
      if (args.includes("--abbrev-ref")) readHead = true;
      return readHead && args.includes("status");
    });
    const warnings: string[] = [];
    const realWarn = console.warn;
    console.warn = (...parts: unknown[]) => void warnings.push(parts.join(" "));

    let planted: string | null;
    try {
      planted = await plantedAtGitExit(
        firstStep,
        () => {
          linkSlotToAnotherCheckout(slot, far);
          sh(far, "branch", holds);
          // Clean, so that nothing but the link's being followed can stop the
          // switch back reading it as the command's leftovers.
          fs.rmSync(path.join(far, ".bashrc"));
        },
        async () => {
          through = await gitSpawnedThrough(slot, far, async () => {
            outcomes.push(await land.verifyBranchForReview(run, command));
          });
        },
      );
    } finally {
      console.warn = realWarn;
    }

    assert.ok(fs.existsSync(marker), "the verify command never ran, so the switch back was not reached");
    assert.notEqual(planted, null, "the link was never planted, so this proves nothing");
    assert.ok(planted!.includes("--show-cdup"), `planted at ${planted}, not at a probe step`);
    assert.ok(fs.lstatSync(slot).isSymbolicLink(), "the fixture's link is gone");
    assert.deepEqual(through, [], "git was run through the link after it was planted");
    assert.equal(sh(far, "rev-parse", "--abbrev-ref", "HEAD"), branch, "the switch back moved the far checkout's branch");
    assert.equal(outcomes[0].passed, true, `the check did not pass: ${JSON.stringify(outcomes[0])}`);
    assert.deepEqual(
      warnings,
      [`A verify command left ${slot} on ${branch} rather than ${holds}: ${SLOT_LINKED}.`],
      "a refused switch back was told as one git ran and failed",
    );
  });
});

describe("a link planted at a repository once seededOnBranch has read its log", () => {
  const land = require("./land") as typeof import("./land");
  const { repoPathFor } = require("./diff") as typeof import("./diff");

  it("is not where the target's files are listed", async () => {
    const tag = "seeded-log";
    const repo = makeRepo(path.join(tmp, "workspace", tag));
    const base = sh(repo, "rev-parse", "main");
    const branch = `uf/${tag}`;
    sh(repo, "switch", "-q", "-c", branch);
    fs.writeFileSync(path.join(repo, ".env"), "SECRET=operator\n");
    sh(repo, "add", "-A");
    sh(repo, "commit", "-q", "-m", "carry .env");
    sh(repo, "switch", "-q", "main");
    const stands = () => repoPathFor(repo) === repo;
    const read = () => land.seededOnBranch(repo, `refs/heads/${branch}`, "main", base, [".env"], "land", stands);
    assert.deepEqual(await read(), { ok: true, paths: [".env"] }, "the branch's seeded file was not found before any link");
    // Another repository whose target tracks the file, so that a listing read
    // there takes it out of what the branch is said to carry.
    const far = makeRepo(path.join(tmp, `elsewhere-${tag}`));
    fs.writeFileSync(path.join(far, ".env"), "SECRET=someone else\n");
    sh(far, "add", "-A");
    sh(far, "commit", "-q", "-m", "track .env");
    let through: string[] = [];
    const reads: Array<Awaited<ReturnType<typeof read>>> = [];

    const planted = await plantedAtGitExit(
      (cwd, args) => cwd === repo && args.includes("log") && args.includes("--name-only"),
      () => {
        fs.renameSync(repo, `${repo}-aside`);
        fs.symlinkSync(far, repo);
      },
      async () => {
        through = await gitSpawnedThrough(repo, far, async () => {
          reads.push(await read());
        });
      },
    );

    assert.notEqual(planted, null, "the link was never planted, so this proves nothing");
    assert.deepEqual(
      through.filter((call) => call.includes(" ls-tree ")),
      [],
      "the target's files were listed through the link",
    );
    assert.deepEqual(through, [], "git was run through the link after it was planted");
    const [after] = reads;
    assert.equal(after.ok, false, `the read answered through the link: ${JSON.stringify(after)}`);
    assert.match(after.ok ? "" : after.error, /is no longer the folder this run recorded inside its workspace mount/);
  });
});

describe("a link planted at a repository root once the Land card has read it", () => {
  const land = require("./land") as typeof import("./land");

  /** A finished worktree run on `branch` in `slot`, as the Land card reads one. */
  function insertRun(id: string, repo: string, slot: string, branch: string, base: string): void {
    dbMod
      .db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations,
                           created_at, finished_at, isolation, repo_root, worktree_path,
                           worktree_branch, worktree_base, worktree_base_branch)
         VALUES (?, ?, 'work', 'completed', '{"maxIterations":1}', 1, 1, ?, ?,
                 'worktree', ?, ?, ?, ?, 'main')`,
      )
      .run(id, repo, Date.now(), Date.now(), repo, slot, branch, base);
  }

  function commitFile(cwd: string, file: string, message: string): string {
    fs.writeFileSync(path.join(cwd, file), `${message}\n`);
    sh(cwd, "add", "-A");
    sh(cwd, "commit", "-q", "-m", message);
    return sh(cwd, "rev-parse", "HEAD");
  }

  /**
   * The card's poll of `id`, with `repo` replaced by a link to `far` from the
   * spawn of the fast-forward check, the last read before the preview.
   */
  async function pollPlanted(id: string, repo: string, far: string, branch: string) {
    let through: string[] = [];
    const states: Array<Awaited<ReturnType<typeof land.landState>>> = [];
    const planted = await plantedAtGitSpawn(
      (cwd, args) =>
        cwd === repo && args.includes("merge-base") && args.at(-2) === "main" && args.at(-1) === branch,
      () => {
        fs.renameSync(repo, `${repo}-aside`);
        fs.symlinkSync(far, repo);
      },
      async () => {
        through = await gitSpawnedThrough(repo, far, async () => {
          states.push(await land.landState(id));
        });
      },
    );
    assert.notEqual(planted, null, "the link was never planted, so this proves nothing");
    const [state] = states;
    assert.ok(state, "the card read nothing");
    return { through, preview: state.preview };
  }

  function assertMovedPreview(preview: import("./land").LandState["preview"], repo: string): void {
    assert.equal(preview.outcome, "unknown", `the card previewed through the link: ${JSON.stringify(preview)}`);
    assert.match(
      preview.outcome === "unknown" ? preview.reason : "",
      new RegExp(`repository at ${repo} is no longer the folder it recorded inside its workspace mount`),
    );
  }

  it("is not where the card's merge preview writes", async () => {
    const tag = "card-preview";
    const repo = makeRepo(path.join(tmp, "workspace", tag));
    const base = sh(repo, "rev-parse", "main");
    const slot = path.join(orchestrator.worktreeStore(repo)!, `${orchestrator.repoSlug(repo)}-1`);
    const branch = `uf/${tag}`;
    sh(repo, "worktree", "add", "-q", "-b", branch, slot);
    commitFile(slot, "work.txt", "work");
    // A target that moved on, so the branch is neither merged nor a
    // fast-forward and the card works out the merge.
    commitFile(repo, "later.txt", "later");
    const id = `card-preview-${tag}`;
    insertRun(id, repo, slot, branch, base);
    assert.equal(
      (await land.landState(id))?.preview.outcome,
      "clean",
      "the card did not work out the merge before any link, so this proves nothing",
    );
    // Another repository holding both names, diverged, so that a `merge-tree`
    // sent through the link succeeds there and writes a tree no ref names.
    const far = makeRepo(path.join(tmp, `elsewhere-${tag}`));
    sh(far, "switch", "-q", "-c", branch);
    commitFile(far, "theirs.txt", "their branch");
    sh(far, "switch", "-q", "main");
    commitFile(far, "their-main.txt", "their main");
    const objectsBefore = sh(far, "count-objects", "-v");

    const { through, preview } = await pollPlanted(id, repo, far, branch);

    assert.deepEqual(
      through.filter((call) => call.includes(" merge-tree ")),
      [],
      "the merge preview was spawned through the link",
    );
    assert.equal(
      sh(far, "count-objects", "-v"),
      objectsBefore,
      "objects were written into the repository the link points at",
    );
    assert.deepEqual(through, [], "git was run through the link after it was planted");
    assertMovedPreview(preview, repo);
  });

  it("is not where the card's preview past a squash writes its commits", async () => {
    const tag = "card-preview-squash";
    const repo = makeRepo(path.join(tmp, "workspace", tag));
    const base = sh(repo, "rev-parse", "main");
    const slot = path.join(orchestrator.worktreeStore(repo)!, `${orchestrator.repoSlug(repo)}-1`);
    const branch = `uf/${tag}`;
    sh(repo, "worktree", "add", "-q", "-b", branch, slot);
    const squashedTip = commitFile(slot, "work.txt", "work");
    sh(repo, "merge", "-q", "--squash", branch);
    sh(repo, "commit", "-q", "-m", "squash");
    const squashCommit = sh(repo, "rev-parse", "main");
    commitFile(slot, "more.txt", "more");
    // The chain's first link squash-landed, the second still on the branch, so
    // the card measures the second from the squashed tip (`squashBase`).
    const first = `card-preview-${tag}-first`;
    const second = `card-preview-${tag}-second`;
    insertRun(first, repo, slot, branch, base);
    insertRun(second, repo, slot, branch, base);
    dbMod
      .db()
      .prepare(
        `UPDATE runs SET landed_at = ?, landed_into = 'main', landed_strategy = 'squash',
                         landed_tip = ?, landed_commit = ? WHERE id = ?`,
      )
      .run(Date.now(), squashedTip, squashCommit, first);
    dbMod.db().prepare("UPDATE runs SET continues_run = ? WHERE id = ?").run(first, second);
    assert.equal(
      (await land.landState(second))?.preview.outcome,
      "clean",
      "the card did not work out the merge past the squash before any link, so this proves nothing",
    );
    // A copy of the repository, so that it holds the squashed tip `overBase`'s
    // first commit is made over, and the commits are written there.
    const far = path.join(tmp, `elsewhere-${tag}`);
    sh(tmp, "clone", "-q", "--no-local", repo, far);
    sh(far, "branch", branch, `origin/${branch}`);
    const objectsBefore = sh(far, "count-objects", "-v");

    const { through, preview } = await pollPlanted(second, repo, far, branch);

    assert.deepEqual(
      through.filter((call) => call.includes(" commit-tree ") || call.includes(" merge-tree ")),
      [],
      "the preview's commits or merge were spawned through the link",
    );
    assert.equal(
      sh(far, "count-objects", "-v"),
      objectsBefore,
      "objects were written into the repository the link points at",
    );
    // Not `through` whole: `countPastSquash`'s `rev-list` follows the preview
    // and still reads through the link, which this ask was never for.
    assertMovedPreview(preview, repo);
  });
});

describe("a checkout's seed sources", () => {
  const fsModule = require("node:fs") as Record<string, unknown>;

  /**
   * Runs `body` with `swap` called once, as the first `fs[name]` handed `at`
   * after `addWorktree` returns does: from inside the server's own seed, which
   * has no `await` in it, so that is where a process racing it would have to
   * win. Armed only then because `createRun`'s `fileCostNotice` walks the
   * repository too. Returns whether it swapped.
   */
  async function swappedAfter(
    name: "openSync" | "readdirSync",
    at: string,
    swap: () => void,
    body: () => Promise<unknown>,
  ): Promise<boolean> {
    const real = fsModule[name] as (...args: unknown[]) => unknown;
    let armed = false;
    let swapped = false;
    fsModule[name] = (...args: unknown[]) => {
      const result = real(...args);
      if (armed && !swapped && args[0] === at) {
        swapped = true;
        swap();
      }
      return result;
    };
    try {
      await plantedAfterAdd(() => {
        armed = true;
      }, body);
    } finally {
      fsModule[name] = real;
    }
    return swapped;
  }

  /** `dir` moved aside and a link to `far` left where it was. */
  function linkedAway(dir: string, far: string): () => void {
    return () => {
      fs.renameSync(dir, `${far}-moved`);
      fs.symlinkSync(far, dir);
    };
  }

  async function isolatedRun(folder: string): Promise<NonNullable<ReturnType<typeof orchestrator.getRun>>> {
    const id = orchestrator.createRun({
      folder,
      mountId: null,
      prompt: "seed",
      budget: { maxIterations: 1 },
      origin: "form",
      isolate: true,
    }).id;
    return settled(id);
  }

  it("are not read through a directory of the repository swapped for a link after the walk listed it", async () => {
    const repo = makeRepo(path.join(tmp, "workspace", "seed-source-swap"));
    fs.mkdirSync(path.join(repo, "config"));
    fs.writeFileSync(path.join(repo, "config", "app.json"), "{}\n");
    fs.writeFileSync(path.join(repo, ".gitignore"), ".env\nconfig/.env\n");
    sh(repo, "add", "-A");
    sh(repo, "commit", "-q", "-m", "config");
    fs.writeFileSync(path.join(repo, ".env"), "SECRET=operator\n");
    fs.writeFileSync(path.join(repo, "config", ".env"), "SECRET=operator config\n");
    // Outside every mount, holding a file at the seed file's name.
    const far = path.join(tmp, "elsewhere-seed-source-swap");
    fs.mkdirSync(far);
    fs.writeFileSync(path.join(far, ".env"), "SECRET=not the repository's\n");
    saveSettings({ isolationCopyGlobsByRepo: { [repo]: [".env", "config/.env"] } });

    // As the first seed file's source is opened, after the walk listed both.
    let run: Awaited<ReturnType<typeof isolatedRun>> | null = null;
    const swapped = await swappedAfter(
      "openSync",
      path.join(repo, ".env"),
      linkedAway(path.join(repo, "config"), far),
      async () => {
        run = await isolatedRun("seed-source-swap");
      },
    );
    assert.ok(run !== null);
    const { id, isolation, worktree_path: slot } = run as NonNullable<typeof run>;

    assert.equal(isolation, "worktree");
    assert.ok(swapped, "the first seed file's source was never opened, so this proves nothing");
    assert.equal(fs.readFileSync(path.join(slot!, ".env"), "utf8"), "SECRET=operator\n", "the seed did not run");
    assert.equal(
      fs.existsSync(path.join(slot!, "config", ".env")),
      false,
      "a seed file was read through the link swapped into the repository",
    );
    const lines = logLines(id);
    assert.ok(
      lines.includes(
        "Not seeded, because a symbolic link stands at or above it in the repository: config/.env. " +
          "A seed file is never read through one.",
      ),
      `no line naming the file the link kept out, in:\n${lines.join("\n")}`,
    );
  });

  it("are not looked for in a directory of the repository swapped for a link while the walk descends", async () => {
    const repo = makeRepo(path.join(tmp, "workspace", "seed-walk-swap"));
    fs.mkdirSync(path.join(repo, "apps", "web"), { recursive: true });
    fs.writeFileSync(path.join(repo, "apps", "web", "page.ts"), "\n");
    fs.writeFileSync(path.join(repo, ".gitignore"), ".env*\n");
    sh(repo, "add", "-A");
    sh(repo, "commit", "-q", "-m", "apps");
    fs.writeFileSync(path.join(repo, "apps", "web", ".env"), "SECRET=operator\n");
    // A name only the far directory has, so reading it is visible in the log.
    const far = path.join(tmp, "elsewhere-seed-walk-swap");
    fs.mkdirSync(far);
    fs.writeFileSync(path.join(far, ".env.far-only"), "SECRET=not the repository's\n");
    saveSettings({ isolationCopyGlobsByRepo: { [repo]: ["apps/web/.env*"] } });

    // After the walk listed `apps` and before it lists `apps/web`.
    let run: Awaited<ReturnType<typeof isolatedRun>> | null = null;
    const swapped = await swappedAfter(
      "readdirSync",
      path.join(repo, "apps"),
      linkedAway(path.join(repo, "apps", "web"), far),
      async () => {
        run = await isolatedRun("seed-walk-swap");
      },
    );
    assert.ok(run !== null);
    const { id, isolation, worktree_path: slot } = run as NonNullable<typeof run>;

    assert.equal(isolation, "worktree");
    assert.ok(swapped, "the walk never listed `apps`, so this proves nothing");
    assert.equal(
      fs.existsSync(path.join(slot!, "apps", "web", ".env.far-only")),
      false,
      "a seed file was read through the link swapped into the repository",
    );
    const lines = logLines(id);
    assert.ok(
      lines.includes(
        "Not seeded, because a symbolic link stands at or above it in the repository: apps/web/. " +
          "A seed file is never read through one.",
      ),
      `no line naming the directory the link kept out, in:\n${lines.join("\n")}`,
    );
    assert.deepEqual(
      lines.filter((line) => line.includes(".env.far-only")),
      [],
      "the walk listed the directory the link names",
    );
  });
});

describe("a checkout's seed directories", () => {
  const privsep = require("./privsep") as Record<string, unknown>;
  const fsModule = require("node:fs") as Record<string, unknown>;
  // No test runs as root, so the agent is given this process's own ids: the
  // chown changes nothing on disk, and what each call was handed is read off
  // its descriptor instead.
  const agent = { uid: process.getuid!(), gid: process.getgid!() };

  /**
   * An isolated run of a repository whose seed names a file in a directory it
   * ignores whole, and one in a directory the checkout has, with
   * `childCredentials` answering `agent` and every `fchownSync` passed to
   * `fchown` instead. Returns the run's slot and id.
   */
  async function seeded(
    folder: string,
    fchown: (fd: number, uid: number, gid: number, real: (fd: number, uid: number, gid: number) => void) => void,
  ): Promise<{ slot: string; id: string }> {
    const repo = makeRepo(path.join(tmp, "workspace", folder));
    fs.mkdirSync(path.join(repo, "config"));
    fs.writeFileSync(path.join(repo, "config", "app.json"), "{}\n");
    fs.writeFileSync(path.join(repo, ".gitignore"), "secrets/\nconfig/local.json\n");
    sh(repo, "add", "-A");
    sh(repo, "commit", "-q", "-m", "config");
    fs.mkdirSync(path.join(repo, "secrets", "dev"), { recursive: true });
    fs.writeFileSync(path.join(repo, "secrets", "dev", "app.json"), "SECRET=operator\n");
    fs.writeFileSync(path.join(repo, "config", "local.json"), "SECRET=operator\n");
    saveSettings({ isolationCopyGlobsByRepo: { [repo]: ["secrets/dev/app.json", "config/local.json"] } });

    const realCredentials = privsep.childCredentials;
    const realFchown = fsModule.fchownSync as (fd: number, uid: number, gid: number) => void;
    privsep.childCredentials = () => agent;
    fsModule.fchownSync = (fd: number, uid: number, gid: number) => fchown(fd, uid, gid, realFchown);
    let id = "";
    try {
      id = orchestrator.createRun({
        folder,
        mountId: null,
        prompt: "seed",
        budget: { maxIterations: 1 },
        origin: "form",
        isolate: true,
      }).id;
      await settled(id);
    } finally {
      privsep.childCredentials = realCredentials;
      fsModule.fchownSync = realFchown;
    }
    const run = orchestrator.getRun(id)!;
    assert.equal(run.isolation, "worktree");
    return { slot: run.worktree_path!, id };
  }

  it("are handed to the agent uid when the seed makes them, and only then", async () => {
    const handed: Array<{ dev: number; ino: number; uid: number; gid: number }> = [];
    const { slot } = await seeded("seed-dirs", (fd, uid, gid, real) => {
      const { dev, ino } = fs.fstatSync(fd);
      handed.push({ dev, ino, uid, gid });
      real(fd, uid, gid);
    });
    const handedTo = (rel: string) => {
      const { dev, ino } = fs.lstatSync(path.join(slot, rel));
      return handed.filter((call) => call.dev === dev && call.ino === ino).map(({ uid, gid }) => ({ uid, gid }));
    };

    assert.equal(fs.readFileSync(path.join(slot, "secrets", "dev", "app.json"), "utf8"), "SECRET=operator\n");
    assert.equal(fs.readFileSync(path.join(slot, "config", "local.json"), "utf8"), "SECRET=operator\n");
    assert.deepEqual(handedTo("secrets/dev/app.json"), [agent], "the seed file was not handed to the agent");
    assert.deepEqual(handedTo("secrets"), [agent], "a directory the seed made was not handed to the agent");
    assert.deepEqual(handedTo("secrets/dev"), [agent], "a directory the seed made was not handed to the agent");
    assert.deepEqual(handedTo("config"), [], "a directory the checkout already had was re-owned");
  });

  it("are taken back out, with the file, when the agent cannot be handed them", async () => {
    const { slot, id } = await seeded("seed-dirs-unowned", (fd, uid, gid, real) => {
      if (fs.fstatSync(fd).isDirectory()) {
        throw Object.assign(new Error("EPERM: operation not permitted, fchown"), { code: "EPERM" });
      }
      real(fd, uid, gid);
    });

    assert.equal(fs.existsSync(path.join(slot, "secrets")), false, "a directory the agent cannot write was left");
    assert.equal(fs.readFileSync(path.join(slot, "config", "local.json"), "utf8"), "SECRET=operator\n");
    // The file that went with its directory is named, with what failed, and the
    // one that was copied is not.
    const lines = logLines(id);
    assert.ok(
      lines.some((line) =>
        line.startsWith(
          "Not seeded, because copying it failed: secrets/dev/app.json (EPERM: operation not permitted, fchown). ",
        ),
      ),
      `no line naming the file whose directory could not be handed over, in:\n${lines.join("\n")}`,
    );
    assert.ok(
      lines.some((line) => line.startsWith("Working in an isolated checkout on branch ") && line.endsWith("(copied config/local.json)")),
      `the checkout line does not name what was copied, in:\n${lines.join("\n")}`,
    );
  });

  it("are named, and not called unmatched, when the agent cannot be handed any of them", async () => {
    const { slot, id } = await seeded("seed-dirs-all-unowned", () => {
      throw Object.assign(new Error("EPERM: operation not permitted, fchown"), { code: "EPERM" });
    });

    assert.equal(fs.existsSync(path.join(slot, "secrets")), false, "a directory the agent cannot write was left");
    assert.equal(fs.existsSync(path.join(slot, "config", "local.json")), false, "a copy the agent cannot rewrite was left");
    const lines = logLines(id);
    const failed = lines.find((line) => line.startsWith("Not seeded, because copying it failed: "));
    assert.ok(failed !== undefined, `no line naming the files that failed, in:\n${lines.join("\n")}`);
    assert.ok(failed.includes("secrets/dev/app.json (EPERM: operation not permitted, fchown)"), failed);
    assert.ok(failed.includes("config/local.json (EPERM: operation not permitted, fchown)"), failed);
    // `config/local.json` is an ignored file in the operator's tree, so it is
    // what the checkout's line used to report as matching none of the globs.
    const checkout = lines.find((line) => line.startsWith("Working in an isolated checkout on branch "));
    assert.ok(checkout !== undefined, `no checkout line, in:\n${lines.join("\n")}`);
    assert.doesNotMatch(checkout, /nothing to seed|matched none of/);
    assert.match(checkout, /\(nothing seeded: 2 left out, named below\)$/);
  });
});

describe("a checkout's seed walk", () => {
  // Root reads a mode-000 directory, so the case only means something run as
  // anyone else; under compose the server is root and this cannot happen this
  // way, which is why it is a skip and not a failure.
  const asRoot = process.getuid?.() === 0;

  it("names a directory of the repository it could not read, and does not call the repository empty", { skip: asRoot && "root reads a mode-000 directory" }, async () => {
    const repo = makeRepo(path.join(tmp, "workspace", "seed-unreadable"));
    const config = path.join(repo, "config");
    fs.mkdirSync(config);
    fs.writeFileSync(path.join(config, "app.json"), "{}\n");
    fs.writeFileSync(path.join(repo, ".gitignore"), "config/.env\n");
    sh(repo, "add", "-A");
    sh(repo, "commit", "-q", "-m", "config");
    fs.writeFileSync(path.join(config, ".env"), "SECRET=operator\n");
    saveSettings({ isolationCopyGlobsByRepo: { [repo]: ["config/.env"] } });

    fs.chmodSync(config, 0o000);
    let id = "";
    try {
      id = orchestrator.createRun({
        folder: "seed-unreadable",
        mountId: null,
        prompt: "seed",
        budget: { maxIterations: 1 },
        origin: "form",
        isolate: true,
      }).id;
      await settled(id);
    } finally {
      fs.chmodSync(config, 0o755);
    }
    const run = orchestrator.getRun(id)!;
    assert.equal(run.isolation, "worktree");
    assert.equal(fs.existsSync(path.join(run.worktree_path!, "config", ".env")), false);

    const lines = logLines(id);
    const unread = lines.find((line) => line.startsWith("Not seeded, because the directory could not be read: "));
    assert.ok(unread !== undefined, `no line naming the directory the walk could not read, in:\n${lines.join("\n")}`);
    assert.ok(unread.startsWith("Not seeded, because the directory could not be read: config/ (EACCES: "), unread);
    const checkout = lines.find((line) => line.startsWith("Working in an isolated checkout on branch "));
    assert.ok(checkout !== undefined, `no checkout line, in:\n${lines.join("\n")}`);
    assert.doesNotMatch(checkout, /nothing to seed|matched none of/);
    assert.match(checkout, /\(nothing seeded: 1 left out, named below\)$/);
  });
});
