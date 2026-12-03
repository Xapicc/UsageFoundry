import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";

/**
 * A link planted at a run's slot while the trailer stamp is between its own
 * `commit-tree` calls is not written through.
 *
 * `stampBranchCommits` re-makes each unlabelled commit with `git commit-tree`,
 * one child per commit with a `cat-file` before it, and `commit-tree` writes a
 * loose object into whichever repository its cwd
 * names. `slotLinkAfterCycle.test.ts` covers the checks before the first read
 * and before `update-ref`; a plant after one of the stamp's own children and
 * before the next `commit-tree` needs a branch with two commits to have a next
 * one at all, which is why it is its own file on a copy of that file's harness
 * (its helpers are not exported, and importing it would run its cases here).
 */

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-slot-link-stamp-chain-")));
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
    stdout.write(`${JSON.stringify({ type: "system", subtype: "init", session_id: "sess-stamp-chain" })}\n`);
    stdout.write(
      `${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "DONE", total_cost_usd: 0, session_id: "sess-stamp-chain" })}\n`,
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

/** Loose objects in `repo`'s object database: what `commit-tree` adds to. */
function looseObjects(repo: string): number {
  const match = /^count: (\d+)$/m.exec(sh(repo, "count-objects", "-v"));
  assert.ok(match, "git count-objects -v printed no count");
  return Number(match[1]);
}

/**
 * The slot replaced by a link to a checkout of **another** repository with the
 * run's branch name out, and the run's commits fetched into it: that is the
 * only far repository `commit-tree` can write a re-made commit into, because
 * the `cat-file` before it fails on a sha the repository does not hold and ends
 * the stamp first (measured, `slotLinkStampChain` against `d6bc737b`, with the
 * fetch left out). It is the shape of a second clone the operator pulled the
 * branch into.
 *
 * Unlike `slotLinkAfterCycle.test.ts`' planter the slot is moved aside and not
 * deleted: the child this is planted from is already running in the slot's old
 * inode, and a deleted working directory would fail that child on its own,
 * which ends the stamp for a reason that is not the guard under test.
 */
function linkSlotToAnotherCheckout(slot: string, far: string, repo: string): void {
  const branch = sh(slot, "rev-parse", "--abbrev-ref", "HEAD");
  makeRepo(far);
  sh(far, "checkout", "-q", "-b", branch);
  sh(far, "fetch", "-q", repo, `refs/heads/${branch}:refs/remotes/slot/${branch}`);
  fs.renameSync(slot, `${far}-moved-slot`);
  fs.symlinkSync(far, slot);
}

/**
 * Every git child spawned while `body` ran in `link` or `target`, or handed
 * either by name, **at a moment `link` was a symbolic link**
 * (`slotLinkAfterCycle.test.ts`' wrapper, for its reasons).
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

/**
 * Run `body`, and plant a link by `plant` just after the spawn of the first git
 * child `matches` accepts has returned: that child has already changed into the
 * directory it was started in, so it ran where the check looked and every call
 * after it runs where the link points.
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

function logLines(id: string): string[] {
  const rows = dbMod
    .db()
    .prepare("SELECT payload FROM run_events WHERE run_id = ? AND kind = 'log' ORDER BY id")
    .all(id) as Array<{ payload: string }>;
  return rows.map((row) => String((JSON.parse(row.payload) as { message?: unknown }).message));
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
 * Until the handoff has decided, one way or the other: the run loop does not
 * await it, so the run reads settled before it has run, and a link left
 * standing would otherwise be read through by a child this wrapper is still
 * recording.
 */
async function handoffDecided(id: string): Promise<void> {
  const cards = () =>
    (
      dbMod
        .db()
        .prepare("SELECT COUNT(*) AS n FROM run_events WHERE run_id = ? AND kind = 'handoff'")
        .get(id) as { n: number }
    ).n;
  for (let i = 0; i < 1_000; i++) {
    if (cards() > 0 || logLines(id).some((line) => line.startsWith("No handoff card"))) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`run ${id} never wrote a handoff card or said why not`);
}

describe("a link planted at a run's slot while the trailer stamp re-makes a branch's commits", () => {
  const cases = [
    {
      name: "after the first commit is re-made",
      slug: "chain-after-commit-tree",
      match: (args: string[]) => args.includes("commit-tree"),
    },
    {
      // The stamp's trailers were added by an `interpret-trailers` child here
      // until audit H1; they are added in this process now, so the child
      // between a commit's first check and its `commit-tree` is its `cat-file`.
      name: "once a commit has been read, before its own commit-tree",
      slug: "chain-after-read",
      match: (args: string[]) => args.includes("cat-file"),
    },
  ];

  for (const { name, slug, match } of cases) {
    it(`writes no commit into the repository the link points at when it lands ${name}`, async () => {
      const repo = makeRepo(path.join(tmp, "workspace", slug));
      const far = path.join(tmp, `elsewhere-${slug}`);
      saveSettings({ maxConcurrentRuns: 4 });

      // Two commits, so that a `commit-tree` follows the first one's. Armed
      // from the cycle's spawn, so that the stamp's children are the ones
      // matched and not anything the run set up before it.
      let cycleRan = false;
      during = (cwd) => {
        for (const file of ["one.md", "two.md"]) {
          fs.writeFileSync(path.join(cwd, file), `${file}\n`);
          sh(cwd, "add", "-A");
          sh(cwd, "commit", "-q", "-m", `write ${file}`);
        }
        cycleRan = true;
      };
      const id = orchestrator.createRun({
        folder: slug,
        mountId: null,
        prompt: "write two notes",
        budget: { maxIterations: 1 },
        origin: "form",
        isolate: true,
      }).id;
      const slot = orchestrator.getRun(id)!.worktree_path!;
      assert.ok(slot.startsWith(path.join(tmp, "workspace", ".uf-worktrees")), slot);

      let objectsBefore = -1;
      let through: string[] = [];
      const planted = await plantingAfterGitSpawn(
        (cwd, args) => cycleRan && cwd === slot && match(args),
        () => {
          linkSlotToAnotherCheckout(slot, far, repo);
          objectsBefore = looseObjects(far);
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
        through.filter((call) => call.includes(" commit-tree ")),
        [],
        "a commit was written into the repository the link points at",
      );
      assert.equal(looseObjects(far), objectsBefore, "the far repository's object database grew");
      assert.doesNotMatch(sh(far, "log", "--format=%B", branch), /UF-Run/);
      assert.deepEqual(through, [], "git was run through the link after it was planted");
      const lead = `Run trailers were not added to ${branch}: the checkout at ${slot} is no longer a directory`;
      assert.ok(
        logLines(id).some((line) => line.startsWith(lead)),
        `no log line starting "${lead}" in:\n${logLines(id).join("\n")}`,
      );
    });
  }
});
