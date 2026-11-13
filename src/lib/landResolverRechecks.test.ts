import assert from "node:assert/strict";
import { execFileSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, beforeEach, describe, it } from "node:test";

/**
 * A link planted at a path Land, Deliver or a conflict resolution proved
 * before an `await` is not written through.
 *
 * `landRun` and `deliverRun` prove the operator's checkout in `landState`, then
 * await the verify command — up to fifteen minutes — and a run of git reads
 * before the merge or the push with the GitHub credential. `startResolution`
 * proves the repository root and the slot, then awaits the merge and the
 * conflict reads before spawning the resolver with `acceptEdits`, and its
 * `after` commits minutes later. Whatever can write the mount root or the store
 * can put a link at any of those paths meanwhile, and before the rechecks each
 * write went to the link's target: a clone with the target out and a clean tree
 * passed `landRecheck`, received the merge, and the run was recorded as landed.
 *
 * Each case plants the link the way the window allows — from the verify
 * command, or from a wrapped spawn of the last git child before the write — to
 * a copy taken at that moment, so that everything read through it still
 * answers as the real one would, which is what made the write go ahead. Real
 * git, a real database, the stand-in transport `deliverRun.test.ts` serves a
 * GitHub URL with, and the resolver answered in-process. Its own file because
 * `config.ts` reads the environment at load.
 */

for (const key of Object.keys(process.env)) {
  if (/^(GIT_|GH_|GITHUB_)/.test(key)) delete process.env[key];
}

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-land-resolver-rechecks-")));
const ws = path.join(root, "ws");
const remotes = path.join(root, "remotes");
fs.mkdirSync(ws, { recursive: true });
fs.mkdirSync(remotes);
fs.mkdirSync(path.join(root, "claude", "projects"), { recursive: true });

const githubRemote = (name: string) => `https://github.com/acme/${name}.git`;
const PULLS_ENDPOINT = /^https:\/\/api\.github\.com\/repos\/acme\/([^/]+)\/pulls$/;

/** `deliverRun.test.ts`' stand-in: a `git-remote-https` that serves `<remotes>/<name>.git`. */
function standInTransport(): string {
  const real = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
  const dir = path.join(root, "git-exec");
  fs.mkdirSync(dir);
  for (const entry of fs.readdirSync(real)) {
    if (entry !== "git-remote-https") fs.symlinkSync(path.join(real, entry), path.join(dir, entry));
  }
  fs.writeFileSync(
    path.join(dir, "git-remote-https"),
    [
      "#!/bin/sh",
      'repo=$(basename "$2" .git)',
      "while read -r line; do",
      '  case "$line" in',
      "    capabilities) printf 'connect\\n\\n' ;;",
      `    "connect "*) printf '\\n'; exec \${line#connect } "${remotes}/$repo.git" ;;`,
      "    *) exit 1 ;;",
      "  esac",
      "done",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return dir;
}

process.env.GIT_EXEC_PATH = standInTransport();
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
Object.assign(process.env, {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
});
process.env.DATA_DIR = path.join(root, "data");
process.env.CLAUDE_HOME = path.join(root, "claude");
process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude");
process.env.WORKSPACE_ROOT = ws;
process.env.WORKSPACE_ROOTS = "";
process.env.UF_GITHUB_TOKEN = "test-token-not-a-real-credential";
process.env.UF_GITHUB_TOKENS = "";
// Answered in-process below; a path that cannot run should anything get past.
process.env.CLAUDE_BIN = path.join(root, "no-such-claude");

// `require`, not `import`: imports are hoisted above the environment above.
const config = require("./config") as typeof import("./config");
assert.equal(
  config.DATA_DIR,
  process.env.DATA_DIR,
  "config was already loaded by another test file in this process — refusing to run against the real database",
);
const land = require("./land") as typeof import("./land");
const orchestrator = require("./orchestrator") as typeof import("./orchestrator");
const dbMod = require("./db") as typeof import("./db");
const settings = require("./settings") as typeof import("./settings");

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/**
 * Where a link goes, what it points at, and where the real directory was moved to.
 * With `outside`, the target is not a copy of the directory but a directory that
 * holds only a copy of its `.git` file and a `precious.txt`: all git asks of a
 * registered checkout before `worktree remove --force` empties it.
 */
interface Plant {
  link: string;
  target: string;
  aside: string;
  outside?: boolean;
}

/**
 * Put `p.link` aside and a link to a copy of it in its place. The copy is taken
 * now, so git through the link reads the state the real one is in — for a slot,
 * through the same registration in the repository's `.git`.
 */
function plant(p: Plant): void {
  if (p.outside) {
    fs.mkdirSync(p.target);
    fs.copyFileSync(path.join(p.link, ".git"), path.join(p.target, ".git"));
    fs.writeFileSync(path.join(p.target, "precious.txt"), "not this app's\n");
  } else {
    fs.cpSync(p.link, p.target, { recursive: true, verbatimSymlinks: true });
  }
  fs.renameSync(p.link, p.aside);
  fs.symlinkSync(p.target, p.link);
}

const isPlanted = (p: Plant) => fs.lstatSync(p.link, { throwIfNoEntry: false })?.isSymbolicLink() === true;

/**
 * What the current case plants, and when: at the exit of the `exits`th git
 * child `atExitOf` matched, the first unless said, so that a window after two
 * children awaited together opens once both have exited. `planted` runs once
 * the link is there, before the call the child belongs to returns.
 */
let watch:
  | (Plant & {
      atExitOf?: (args: string[], cwd: string) => boolean;
      exits?: number;
      planted?: () => void;
      inResolver?: boolean;
    })
  | null = null;
/** How many children `watch.atExitOf` matched have exited. */
let matchedExits = 0;
/** Every git child spawned in or naming the link or its target once the link was there. */
let through: string[] = [];
/** The cwd of every resolver spawned. */
let resolvers: string[] = [];

const childProcess = require("node:child_process") as Record<string, unknown>;
const realSpawn = childProcess.spawn as (...args: unknown[]) => ChildProcess;

/** A child that prints `lines` and exits with `code` on the next turn of the loop. */
function fakeChild(lines: string[], code: number): ChildProcess {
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
    child.emit("exit", code, null);
    child.emit("close", code, null);
  });
  return child as unknown as ChildProcess;
}

/** The resolver: takes the branch's side, and plants the link while it runs when asked to. */
function resolverChild(cwd: string): ChildProcess {
  if (!watch) return fakeChild([], 1);
  fs.writeFileSync(path.join(cwd, "shared.txt"), "branch\n");
  if (watch.inResolver) plant(watch);
  return fakeChild(
    [
      JSON.stringify({ type: "system", subtype: "init", session_id: "sess-resolve" }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "Kept the branch's side.",
        total_cost_usd: 0,
        session_id: "sess-resolve",
      }),
    ],
    0,
  );
}

childProcess.spawn = (command: unknown, ...rest: unknown[]) => {
  const args = (rest[0] ?? []) as string[];
  const cwd = String((rest[1] as { cwd?: string } | undefined)?.cwd ?? "");
  if (command === config.CLAUDE_BIN || args.includes(config.CLAUDE_BIN)) {
    resolvers.push(cwd);
    return resolverChild(cwd);
  }
  const w = watch;
  if (command === config.GIT_BIN && w && isPlanted(w)) {
    const reaches = [w.link, w.target].some(
      (p) => cwd === p || cwd.startsWith(`${p}${path.sep}`) || args.includes(p),
    );
    if (reaches) through.push(`${cwd}: git ${args.filter((arg) => !arg.includes("=")).join(" ")}`);
  }
  const child = realSpawn(command, ...rest);
  if (command === config.GIT_BIN && w?.atExitOf && !isPlanted(w) && w.atExitOf(args, cwd)) {
    // Registered before `git()` attaches its own, so the link is there by the
    // time the call it belongs to returns.
    child.once("exit", () => {
      if (++matchedExits !== (w.exits ?? 1)) return;
      plant(w);
      w.planted?.();
    });
  }
  return child;
};

let opened: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const repo = PULLS_ENDPOINT.exec(url)?.[1];
  if (!repo) throw new Error(`the test's fetch stub refuses ${url}`);
  opened.push(repo);
  return new Response(JSON.stringify({ number: 7, html_url: `https://github.com/acme/${repo}/pull/7` }), {
    status: 201,
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;

after(() => {
  childProcess.spawn = realSpawn;
  globalThis.fetch = realFetch;
  (globalThis as { __ufDb?: { close(): void } }).__ufDb?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  settings.saveSettings({ landVerifyCommand: "", maxConcurrentRuns: 0 });
  watch = null;
  matchedExits = 0;
  through = [];
  resolvers = [];
  opened = [];
});

interface Scene {
  runId: string;
  repo: string;
  slot: string;
  branch: string;
  remote: string;
}

/**
 * A finished isolated run with one commit on its branch in the slot
 * `allocateSlotPath` would give it, the operator's checkout on `main` and
 * clean, and `origin` a GitHub URL the stand-in serves. With `conflicting`,
 * `main` has since changed the same line, so the branch needs a resolution.
 * With `markerless` as well, the branch deleted a file `main` has since edited,
 * which `markerlessRefusal` refuses after the merge. With `slotGone`, the slot
 * was removed after the commit, so a resolution makes a checkout of its own.
 */
function scene(
  name: string,
  opts: { conflicting?: boolean; markerless?: boolean; slotGone?: boolean } = {},
): Scene {
  const repo = path.join(ws, name);
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "shared.txt"), "base\n");
  if (opts.markerless) fs.writeFileSync(path.join(repo, "gone.txt"), "base\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const base = git(repo, "rev-parse", "main");

  const remote = path.join(remotes, `${name}.git`);
  git(root, "init", "-q", "--bare", remote);
  git(repo, "remote", "add", "origin", githubRemote(name));
  git(repo, "push", "-q", "origin", "main:refs/heads/main");

  const branch = `uf/${name}`;
  const slot = path.join(orchestrator.worktreeStore(repo)!, `${orchestrator.repoSlug(repo)}-1`);
  git(repo, "worktree", "add", "-q", "-b", branch, slot);
  fs.writeFileSync(path.join(slot, "shared.txt"), "branch\n");
  if (opts.markerless) git(slot, "rm", "-q", "gone.txt");
  git(slot, "commit", "-qam", "the run's work");
  if (opts.conflicting) {
    fs.writeFileSync(path.join(repo, "shared.txt"), "main\n");
    if (opts.markerless) fs.writeFileSync(path.join(repo, "gone.txt"), "main\n");
    git(repo, "commit", "-qam", "main moved on");
  }
  if (opts.slotGone) git(repo, "worktree", "remove", slot);

  const runId = `run-${name}`;
  dbMod
    .db()
    .prepare(
      `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations,
                         created_at, finished_at, isolation, repo_root, work_dir,
                         worktree_path, worktree_branch, worktree_base, worktree_base_branch)
       VALUES (?, ?, 'do the thing', 'completed', '{}', 1, 1, ?, ?, 'worktree', ?, ?, ?, ?, ?, 'main')`,
    )
    .run(runId, repo, Date.now(), Date.now(), repo, slot, slot, branch, base);
  return { runId, repo, slot, branch, remote };
}

/** A link at the operator's checkout, which is the repository root here, to a copy of it. */
const atRepo = (s: Scene): Plant => ({
  link: s.repo,
  target: `${s.repo}-copy`,
  aside: `${s.repo}-aside`,
});

/** A link at the run's slot, to a copy of it inside the mount and outside the store. */
const atSlot = (s: Scene): Plant => ({
  link: s.slot,
  target: path.join(ws, `${path.basename(s.slot)}-copy`),
  aside: path.join(ws, `${path.basename(s.slot)}-aside`),
});

/**
 * A link at the `<slug>-resolve-<id8>` checkout a resolution makes when the
 * run's slot is gone, to a copy inside the mount and outside the store.
 */
function atAux(s: Scene): Plant {
  const aux = orchestrator.auxWorktreePath(s.repo, `resolve-${s.runId.slice(0, 8)}`);
  return {
    link: aux,
    target: path.join(ws, `${path.basename(aux)}-copy`),
    aside: path.join(ws, `${path.basename(aux)}-aside`),
  };
}

/**
 * A link at the `<slug>-resolve-<id8>` checkout to a directory outside the mount
 * that holds a copy of its `.git` file (`Plant.outside`).
 */
function atAuxToOutside(s: Scene): Plant {
  const aux = atAux(s);
  return { ...aux, target: path.join(root, `outside-${path.basename(aux.link)}`), outside: true };
}

/**
 * The first probe step `git()` spawns in `cwd` once `after` has been spawned:
 * the read that opens the filter probe of the next content call there, and so
 * the first child between the caller's last ask and that call.
 */
function theFirstProbeStepIn(cwd: string, after: (args: string[], cwd: string) => boolean) {
  let armed = false;
  return (args: string[], at: string) => {
    if (!armed) {
      armed = after(args, at);
      return false;
    }
    return at === cwd && args.includes("--show-cdup");
  };
}

/** A verify command that plants `p` and passes. */
function plantingCommand(p: Plant): string {
  const script = path.join(root, "plant.js");
  fs.writeFileSync(
    script,
    [
      'const fs = require("node:fs");',
      "const [link, target, aside] = process.argv.slice(2);",
      "fs.cpSync(link, target, { recursive: true, verbatimSymlinks: true });",
      "fs.renameSync(link, aside);",
      "fs.symlinkSync(target, link);",
      "",
    ].join("\n"),
  );
  return `${process.execPath} ${script} ${p.link} ${p.target} ${p.aside}`;
}

function landedAt(runId: string): number | null {
  const row = dbMod.db().prepare("SELECT landed_at FROM runs WHERE id = ?").get(runId) as {
    landed_at: number | null;
  };
  return row.landed_at;
}

function remoteHas(s: Scene): boolean {
  return git(s.remote, "for-each-ref", "--format=%(refname)").split("\n").includes(`refs/heads/${s.branch}`);
}

/** The second `rev-parse -q --verify MERGE_HEAD` in the folder: `mergeIntoCheckout`'s `checkoutStateOf`, after `landState`'s. */
function secondMergeHeadReadIn(folder: string): (args: string[], cwd: string) => boolean {
  let seen = 0;
  return (args, cwd) => cwd === folder && args.includes("MERGE_HEAD") && ++seen === 2;
}

describe("Land and Deliver re-prove the operator's checkout before writing in it", () => {
  it("lands nothing through a link the verify command planted, and runs no git through it", async () => {
    const s = scene("land-verify");
    const p = atRepo(s);
    const mainBefore = git(s.repo, "rev-parse", "main");
    watch = p;
    settings.saveSettings({ landVerifyCommand: plantingCommand(p) });

    const landed = await land.landRun(s.runId, "merge");

    assert.ok(isPlanted(p), "the verify command did not plant the link, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the check");
    assert.equal(git(p.target, "rev-parse", "main"), mainBefore, "the copy's main moved");
    assert.equal(git(p.aside, "rev-parse", "main"), mainBefore);
    assert.equal(landed.ok, false);
    assert.match(landed.ok ? "" : landed.reason, /is no longer the folder this run recorded .* so nothing was merged\./);
    assert.equal(landedAt(s.runId), null);
  });

  it("refuses a link planted in the read just before the merge", async () => {
    const s = scene("land-last-read");
    const p = atRepo(s);
    const mainBefore = git(s.repo, "rev-parse", "main");
    watch = { ...p, atExitOf: secondMergeHeadReadIn(s.repo) };

    const landed = await land.landRun(s.runId, "merge");

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the last read");
    assert.equal(git(p.target, "rev-parse", "main"), mainBefore, "the copy's main moved");
    assert.equal(git(p.aside, "rev-parse", "main"), mainBefore);
    assert.equal(landed.ok, false);
    assert.match(landed.ok ? "" : landed.reason, /so nothing was merged\./);
    assert.equal(landedAt(s.runId), null);
  });

  it("pushes nothing through a link the verify command planted, and runs no git through it", async () => {
    const s = scene("deliver-verify");
    const p = atRepo(s);
    watch = p;
    settings.saveSettings({ landVerifyCommand: plantingCommand(p) });

    const delivered = await land.deliverRun(s.runId);

    assert.ok(isPlanted(p), "the verify command did not plant the link, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the check");
    assert.equal(remoteHas(s), false, "the branch was pushed from the link's target");
    assert.deepEqual(opened, []);
    assert.equal(delivered.ok, false);
    assert.match(
      delivered.ok ? "" : delivered.reason,
      /is no longer the folder this run recorded .* so nothing was pushed and no pull request was opened\./,
    );
  });

  it("refuses a link planted in the read just before the push", async () => {
    const s = scene("deliver-last-read");
    const p = atRepo(s);
    const tip = git(s.repo, "rev-parse", s.branch);
    // `seededOnBranch`'s `log` from `pushAndOpen`: Deliver's is measured from
    // the remote's target, and only this one of the two is handed the SHA.
    watch = {
      ...p,
      atExitOf: (args, cwd) =>
        cwd === s.repo && args.includes("log") && args.includes(tip) && args.includes("refs/remotes/origin/main"),
    };

    const delivered = await land.deliverRun(s.runId);

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the last read");
    assert.equal(remoteHas(s), false, "the branch was pushed from the link's target");
    assert.deepEqual(opened, []);
    assert.equal(delivered.ok, false);
    assert.match(delivered.ok ? "" : delivered.reason, /so nothing was pushed and no pull request was opened\./);
  });
});

const configOf = (repo: string) => fs.readFileSync(path.join(repo, ".git", "config"), "utf8");

describe("Land and Deliver re-prove the operator's checkout before each write after the first", () => {
  it("commits nothing through a link planted as the squash merge exits", async () => {
    const s = scene("land-squash-commit");
    const p = atRepo(s);
    const mainBefore = git(s.repo, "rev-parse", "main");
    watch = { ...p, atExitOf: (args, cwd) => cwd === s.repo && args.includes("merge") && args.includes("--squash") };

    const landed = await land.landRun(s.runId, "squash");

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the squash merge");
    assert.equal(git(p.target, "rev-parse", "main"), mainBefore, "the squash was committed through the link");
    assert.equal(git(p.aside, "rev-parse", "main"), mainBefore);
    assert.equal(configOf(p.target), configOf(p.aside), "the link's target's config was written");
    assert.equal(landed.ok, false);
    const reason = landed.ok ? "" : landed.reason;
    assert.match(reason, /so the merge was neither committed nor rolled back, and no git was run through it\./);
    assert.ok(reason.includes(`${s.repo} may hold the half-made merge`), reason);
    assert.equal(landedAt(s.runId), null);
  });

  for (const [step, atExitOf] of [
    ["the refused merge", (args: string[]) => args.includes("merge") && args.includes("--no-edit")],
    ["the refused merge's conflict read", (args: string[]) => args.includes("--diff-filter=U")],
  ] as const) {
    it(`rolls nothing back through a link planted as ${step} exits`, async () => {
      const s = scene(`land-unwind-${step.includes("read") ? "read" : "merge"}`);
      // The branch adds a file the operator's checkout ignores, so the status
      // reads clean, `--no-overwrite-ignore` makes git refuse the merge, and
      // `unwind` follows it.
      fs.writeFileSync(path.join(s.slot, "new.txt"), "branch\n");
      git(s.slot, "add", "new.txt");
      git(s.slot, "commit", "-qm", "the run adds a file");
      fs.appendFileSync(path.join(s.repo, ".git", "info", "exclude"), "new.txt\n");
      fs.writeFileSync(path.join(s.repo, "new.txt"), "the operator's\n");
      const p = atRepo(s);
      const mainBefore = git(s.repo, "rev-parse", "main");
      watch = { ...p, atExitOf: (args, cwd) => cwd === s.repo && atExitOf(args) };

      const landed = await land.landRun(s.runId, "merge");

      assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(landed)}`);
      assert.deepEqual(through, [], `git ran through the link after ${step}`);
      assert.equal(git(p.target, "rev-parse", "main"), mainBefore);
      assert.equal(configOf(p.target), configOf(p.aside));
      assert.equal(landed.ok, false);
      assert.match(
        landed.ok ? "" : landed.reason,
        /so the merge was neither committed nor rolled back, and no git was run through it\./,
      );
    });
  }

  it("records no upstream through a link planted as the push exits, and still opens the pull request", async () => {
    const s = scene("deliver-set-upstream");
    const p = atRepo(s);
    const branchBefore = git(s.repo, "rev-parse", s.branch);
    watch = { ...p, atExitOf: (args, cwd) => cwd === s.repo && args.includes("push") };

    const delivered = await land.deliverRun(s.runId);

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the push");
    assert.equal(git(p.target, "rev-parse", s.branch), branchBefore);
    assert.equal(configOf(p.target), configOf(p.aside), "the upstream was written through the link");
    assert.ok(remoteHas(s), "the branch was not pushed before the link was planted");
    assert.equal(delivered.ok, true, delivered.ok ? "" : delivered.reason);
    assert.deepEqual(opened, [s.repo.split(path.sep).at(-1)]);
  });
});

describe("Land and Deliver ask before every child git spawns for a write, its probe steps included", () => {
  it("merges nothing through a link planted as the merge's first probe step exits", async () => {
    const s = scene("land-merge-probe");
    const p = atRepo(s);
    const mainBefore = git(s.repo, "rev-parse", "main");
    watch = { ...p, atExitOf: theFirstProbeStepIn(s.repo, secondMergeHeadReadIn(s.repo)) };

    const landed = await land.landRun(s.runId, "merge");

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(landed)}`);
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(git(p.target, "rev-parse", "main"), mainBefore, "the copy's main moved");
    assert.equal(git(p.aside, "rev-parse", "main"), mainBefore);
    assert.equal(landed.ok, false);
    assert.match(landed.ok ? "" : landed.reason, /so nothing was merged\.$/);
    assert.equal(landedAt(s.runId), null);
  });

  it("commits nothing through a link planted as the squash commit's first probe step exits", async () => {
    const s = scene("land-commit-probe");
    const p = atRepo(s);
    const mainBefore = git(s.repo, "rev-parse", "main");
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(
        s.repo,
        (args, cwd) => cwd === s.repo && args.includes("merge") && args.includes("--squash"),
      ),
    };

    const landed = await land.landRun(s.runId, "squash");

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(landed)}`);
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(git(p.target, "rev-parse", "main"), mainBefore, "the squash was committed through the link");
    assert.equal(git(p.aside, "rev-parse", "main"), mainBefore);
    assert.equal(landed.ok, false);
    assert.match(
      landed.ok ? "" : landed.reason,
      /so the merge was neither committed nor rolled back, and no git was run through it\./,
    );
    assert.equal(landedAt(s.runId), null);
  });

  it("pushes nothing through a link planted as the push's first probe step exits", async () => {
    const s = scene("deliver-push-probe");
    const p = atRepo(s);
    const tip = git(s.repo, "rev-parse", s.branch);
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(
        s.repo,
        (args, cwd) =>
          cwd === s.repo && args.includes("log") && args.includes(tip) && args.includes("refs/remotes/origin/main"),
      ),
    };

    const delivered = await land.deliverRun(s.runId);

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(delivered)}`);
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(remoteHas(s), false, "the branch was pushed from the link's target");
    assert.deepEqual(opened, []);
    assert.equal(delivered.ok, false);
    assert.match(delivered.ok ? "" : delivered.reason, /so nothing was pushed and no pull request was opened\./);
  });

  it("records no upstream through a link planted as the upstream's first probe step exits, and still opens the pull request", async () => {
    const s = scene("deliver-upstream-probe");
    const p = atRepo(s);
    const branchBefore = git(s.repo, "rev-parse", s.branch);
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(s.repo, (args, cwd) => cwd === s.repo && args.includes("push")),
    };

    const delivered = await land.deliverRun(s.runId);

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(git(p.target, "rev-parse", s.branch), branchBefore);
    assert.equal(configOf(p.target), configOf(p.aside), "the upstream was written through the link");
    assert.ok(remoteHas(s), "the branch was not pushed before the link was planted");
    assert.equal(delivered.ok, true, delivered.ok ? "" : delivered.reason);
    assert.deepEqual(opened, [s.repo.split(path.sep).at(-1)]);
  });
});

describe("Land's undo asks before every child git spawns for a write, its probe steps included", () => {
  const theUndoSentence = /so the merge was neither committed nor rolled back, and no git was run through it\./;

  /** What the target of a link holds, as the copy of the checkout it is. */
  const stateOf = (repo: string) => ({
    main: git(repo, "rev-parse", "main"),
    status: git(repo, "status", "--porcelain"),
    config: configOf(repo),
  });

  it("aborts nothing through a link planted as the abort's first probe step exits", async () => {
    const s = scene("land-abort-probe");
    // The branch adds a file the operator's checkout ignores, so the status
    // reads clean, `--no-overwrite-ignore` makes git refuse the merge, and
    // `unwind` follows it.
    fs.writeFileSync(path.join(s.slot, "new.txt"), "branch\n");
    git(s.slot, "add", "new.txt");
    git(s.slot, "commit", "-qm", "the run adds a file");
    fs.appendFileSync(path.join(s.repo, ".git", "info", "exclude"), "new.txt\n");
    fs.writeFileSync(path.join(s.repo, "new.txt"), "the operator's\n");
    const p = atRepo(s);
    // `conflictedFiles`' read is the last child before the abort.
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(s.repo, (args, cwd) => cwd === s.repo && args.includes("--diff-filter=U")),
    };

    const landed = await land.landRun(s.runId, "merge");

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(landed)}`);
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.deepEqual(stateOf(p.target), stateOf(p.aside), "the link's target changed");
    assert.equal(landed.ok, false);
    assert.match(landed.ok ? "" : landed.reason, theUndoSentence);
  });

  it("retries the abort through no link planted as the retry's first probe step exits", async () => {
    const s = scene("land-abort-retry-probe");
    // `main` has a commit of its own, so the merge is a real one. Held at the
    // index lock, git writes MERGE_HEAD and stops, and the abort needs the
    // lock too: it is refused, and `unwind` waits and asks again.
    fs.writeFileSync(path.join(s.repo, "main-only.txt"), "main\n");
    git(s.repo, "add", "main-only.txt");
    git(s.repo, "commit", "-qm", "main moves on");
    fs.writeFileSync(path.join(s.repo, ".git", "index.lock"), "");
    const p = atRepo(s);
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(s.repo, (args, cwd) => cwd === s.repo && args.includes("--abort")),
    };

    const landed = await land.landRun(s.runId, "merge");

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(landed)}`);
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.deepEqual(stateOf(p.target), stateOf(p.aside), "the link's target changed");
    assert.equal(landed.ok, false);
    assert.match(landed.ok ? "" : landed.reason, theUndoSentence);
  });

  it("resets nothing through a link planted as the reset's first probe step exits", async () => {
    const s = scene("land-reset-probe");
    // Another process holds `main`'s ref: the squash stages the branch's tree,
    // its commit is refused, and `reset --merge` takes the staging back out.
    fs.writeFileSync(path.join(s.repo, ".git", "refs", "heads", "main.lock"), "");
    const p = atRepo(s);
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(s.repo, (args, cwd) => cwd === s.repo && args.includes("commit")),
    };

    const landed = await land.landRun(s.runId, "squash");

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(landed)}`);
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.notEqual(git(p.target, "status", "--porcelain"), "", "the copy holds no squash to be reset");
    assert.deepEqual(stateOf(p.target), stateOf(p.aside), "the squash was reset in the link's target");
    assert.equal(landed.ok, false);
    assert.match(landed.ok ? "" : landed.reason, theUndoSentence);
  });

  it("takes a fast-forward back out through no link planted as the undo's first probe step exits", async () => {
    const s = scene("land-undo-ff-probe");
    // Another process holds `main`'s ref: git writes the branch's tree into
    // the checkout, then cannot move `main`, and leaves no merge to abort.
    fs.writeFileSync(path.join(s.repo, ".git", "refs", "heads", "main.lock"), "");
    const p = atRepo(s);
    // The abort finds no merge. After it, `unwind` reads MERGE_HEAD and then
    // `checkoutStateOf` does, which is the last child before the undo.
    const theCheckoutReadAfterTheAbort = () => {
      let aborted = false;
      let reads = 0;
      return (args: string[], cwd: string) => {
        aborted ||= cwd === s.repo && args.includes("--abort");
        return aborted && cwd === s.repo && args.includes("MERGE_HEAD") && ++reads === 2;
      };
    };
    watch = { ...p, atExitOf: theFirstProbeStepIn(s.repo, theCheckoutReadAfterTheAbort()) };

    const landed = await land.landRun(s.runId, "merge");

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(landed)}`);
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.notEqual(git(p.target, "status", "--porcelain"), "", "the copy holds no fast-forward to be taken back out");
    assert.deepEqual(stateOf(p.target), stateOf(p.aside), "the fast-forward was taken back out of the link's target");
    assert.equal(landed.ok, false);
    assert.match(landed.ok ? "" : landed.reason, theUndoSentence);
  });
});

/** The resolution's `run_reviews` row once it has settled, or null when none was written. */
async function settled(runId: string): Promise<{ status: string; error: string | null } | null> {
  const read = () =>
    dbMod.db().prepare("SELECT status, error FROM run_reviews WHERE run_id = ? AND kind = 'resolve'").get(runId) as
      | { status: string; error: string | null }
      | undefined;
  for (let i = 0; i < 1000 && read()?.status === "running"; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return read() ?? null;
}

/** The merge `startResolution` opens in the run's own slot. */
const theMergeIn = (slot: string) => (args: string[], cwd: string) =>
  cwd === slot && args.includes("merge") && args.includes("--no-edit");

/** `markerlessRefusal`'s read of the stages git left: the last git before the resolver is spawned. */
const theStagesReadIn = (checkout: string) => (args: string[], cwd: string) =>
  cwd === checkout && args.includes("ls-files") && args.includes("-u") && args.includes("-z");

/** The tip read `startResolution` takes after `resolveCheckout`, whose status read in the slot comes first. */
const theTipReadAfterTheCheckout = (s: Scene) => {
  let slotRead = false;
  return (args: string[], cwd: string) => {
    slotRead ||= cwd === s.slot && args.includes("status");
    return slotRead && cwd === s.repo && args.includes(`refs/heads/${s.branch}`);
  };
};

describe("a conflict resolution re-proves its checkout and repository before the resolver and its commit", () => {
  for (const where of ["slot", "repository root"] as const) {
    const moved =
      where === "slot"
        ? "the checkout this resolution works in, is no longer a directory in the checkout store"
        : "repository at .* is no longer the folder it recorded inside its workspace mount";

    it(`reads and starts nothing after a link at the ${where} planted as the merge ends`, async () => {
      const s = scene(`resolve-merge-${where === "slot" ? "slot" : "root"}`, { conflicting: true });
      const p = where === "slot" ? atSlot(s) : atRepo(s);
      const tip = git(s.repo, "rev-parse", s.branch);
      watch = { ...p, atExitOf: theMergeIn(s.slot) };

      const outcome = await land.resolveConflicts(s.runId);
      const row = await settled(s.runId);

      assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
      assert.deepEqual(resolvers, [], "a resolver was spawned after the link was planted");
      assert.deepEqual(through, [], "git ran through the link after the merge");
      assert.equal(outcome.ok, false);
      assert.match(
        outcome.ok ? "" : outcome.reason,
        new RegExp(`${moved}, so the merge was not rolled back and no git was run through it`),
      );
      assert.equal(row, null, "a resolution was recorded as started");
      assert.equal(git(p.target, "rev-parse", s.branch), tip, "the branch moved in the link's target");
    });

    it(`starts no resolver after a link at the ${where} planted as the last read before it ends`, async () => {
      const s = scene(`resolve-spawn-${where === "slot" ? "slot" : "root"}`, { conflicting: true });
      const p = where === "slot" ? atSlot(s) : atRepo(s);
      const tip = git(s.repo, "rev-parse", s.branch);
      watch = { ...p, atExitOf: theStagesReadIn(s.slot) };

      const outcome = await land.resolveConflicts(s.runId);
      const row = await settled(s.runId);

      assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
      assert.deepEqual(resolvers, [], "a resolver was spawned after the link was planted");
      assert.deepEqual(through, [], "git ran through the link after the last read");
      assert.equal(outcome.ok, false);
      assert.match(outcome.ok ? "" : outcome.reason, new RegExp(`${moved}, so no resolver was started`));
      assert.equal(row, null, "a resolution was recorded as started");
      assert.equal(git(p.target, "rev-parse", s.branch), tip, "the branch moved in the link's target");
    });

    it(`commits nothing after a link at the ${where} planted while the resolver ran`, async () => {
      const s = scene(`resolve-after-${where === "slot" ? "slot" : "root"}`, { conflicting: true });
      const p = where === "slot" ? atSlot(s) : atRepo(s);
      const tip = git(s.repo, "rev-parse", s.branch);
      watch = { ...p, inResolver: true };

      const outcome = await land.resolveConflicts(s.runId);
      const row = await settled(s.runId);

      assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.reason);
      assert.deepEqual(resolvers, [s.slot], "the resolver was not spawned in the run's slot");
      assert.ok(isPlanted(p), "the resolver did not plant the link, so the window was not exercised");
      assert.deepEqual(through, [], "git ran through the link after the resolver");
      assert.equal(git(p.target, "rev-parse", s.branch), tip, "the resolution was committed in the link's target");
      assert.equal(row?.status, "failed");
      assert.match(row?.error ?? "", /so the resolution was not committed and nothing was rolled back through it/);
    });
  }
});

describe("a conflict resolution re-proves its checkout and repository before every later write", () => {
  const places = ["slot", "repository root", "temporary checkout"] as const;
  type Place = (typeof places)[number];
  const label = (where: Place) => ({ slot: "slot", "repository root": "root", "temporary checkout": "aux" })[where];
  const plantFor = (where: Place, s: Scene) =>
    where === "slot" ? atSlot(s) : where === "repository root" ? atRepo(s) : atAux(s);
  /** Where the merge is opened: the run's slot, or the checkout made because it is gone. */
  const checkoutOf = (where: Place, s: Scene) => (where === "temporary checkout" ? atAux(s).link : s.slot);

  for (const where of places) {
    it(`commits nothing after a link at the ${where} planted as after's add exits`, async () => {
      const s = scene(`resolve-add-${label(where)}`, {
        conflicting: true,
        slotGone: where === "temporary checkout",
      });
      const p = plantFor(where, s);
      const checkout = checkoutOf(where, s);
      const tip = git(s.repo, "rev-parse", s.branch);
      watch = {
        ...p,
        atExitOf: (args, cwd) =>
          cwd === checkout && args.includes("add") && args.some((arg) => arg.startsWith(":(top,literal)")),
      };

      const outcome = await land.resolveConflicts(s.runId);
      const row = await settled(s.runId);

      assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.reason);
      assert.deepEqual(resolvers, [checkout], "the resolver was not spawned in the checkout expected");
      assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
      assert.deepEqual(through, [], "git ran through the link after the resolution's add");
      assert.ok(fs.existsSync(p.target), "the checkout the link points at was removed");
      assert.ok(fs.existsSync(p.aside), "the checkout moved aside was removed");
      assert.equal(git(p.target, "rev-parse", s.branch), tip, "the resolution was committed through the link");
      assert.equal(row?.status, "failed");
      assert.match(row?.error ?? "", /so the resolution was not committed and nothing was rolled back through it/);
    });

    it(`rolls nothing back through a link at the ${where} planted as the markerless read exits`, async () => {
      const s = scene(`resolve-markerless-${label(where)}`, {
        conflicting: true,
        markerless: true,
        slotGone: where === "temporary checkout",
      });
      const p = plantFor(where, s);
      const checkout = checkoutOf(where, s);
      const tip = git(s.repo, "rev-parse", s.branch);
      watch = { ...p, atExitOf: theStagesReadIn(checkout) };

      const outcome = await land.resolveConflicts(s.runId);

      assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
      assert.deepEqual(resolvers, [], "a resolver was spawned on a markerless conflict");
      assert.deepEqual(through, [], "git ran through the link after the markerless read");
      assert.ok(fs.existsSync(p.target), "the checkout the link points at was removed");
      assert.ok(fs.existsSync(p.aside), "the checkout moved aside was removed");
      assert.equal(git(p.target, "rev-parse", s.branch), tip, "the branch moved in the link's target");
      assert.equal(outcome.ok, false);
      const reason = outcome.ok ? "" : outcome.reason;
      assert.match(reason, /git left none in 1 file\./);
      assert.match(reason, /so the merge was not rolled back and no git was run through it/);
      assert.match(reason, new RegExp(`look at ${path.basename(checkout)} and at ${s.branch} before landing`));
      assert.equal(await settled(s.runId), null, "a resolution was recorded as started");
    });
  }

  for (const where of places) {
    it(`commits nothing after a link at the ${where} planted as after's unmerged read exits`, async () => {
      const s = scene(`resolve-unmerged-${label(where)}`, {
        conflicting: true,
        slotGone: where === "temporary checkout",
      });
      const p = plantFor(where, s);
      const checkout = checkoutOf(where, s);
      const tip = git(s.repo, "rev-parse", s.branch);
      watch = {
        ...p,
        atExitOf: (args, cwd) =>
          cwd === checkout && args.includes("ls-files") && args.includes("-u") && !args.includes("-z"),
      };

      const outcome = await land.resolveConflicts(s.runId);
      const row = await settled(s.runId);

      assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.reason);
      assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
      assert.deepEqual(through, [], "git ran through the link after the unmerged read");
      assert.ok(fs.existsSync(p.target), "the checkout the link points at was removed");
      assert.equal(git(p.target, "rev-parse", s.branch), tip, "the resolution was committed through the link");
      assert.equal(row?.status, "failed");
      assert.match(row?.error ?? "", /so the resolution was not committed and nothing was rolled back through it/);
    });
  }

  it("opens no merge through a link at the slot planted as the tip read before it exits", async () => {
    const s = scene("resolve-tip", { conflicting: true });
    const p = atSlot(s);
    const tip = git(s.repo, "rev-parse", s.branch);
    // The tip read `startResolution` takes after `resolveCheckout`, whose
    // status read in the slot comes first; `landState` reads the same ref.
    let slotRead = false;
    watch = {
      ...p,
      atExitOf: (args, cwd) => {
        slotRead ||= cwd === s.slot && args.includes("status");
        return slotRead && cwd === s.repo && args.includes(`refs/heads/${s.branch}`);
      },
    };

    const outcome = await land.resolveConflicts(s.runId);

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the tip read");
    assert.equal(git(p.target, "rev-parse", s.branch), tip);
    assert.equal(outcome.ok, false);
    assert.match(
      outcome.ok ? "" : outcome.reason,
      /is no longer a directory in the checkout store, so no merge was opened in it and no git was run through it\.$/,
    );
  });

  it("aborts nothing through a link at the slot planted as an unresolvable merge's conflict read exits", async () => {
    const s = scene("resolve-unresolvable", { conflicting: true });
    // An untracked file in the slot that `main` now tracks: the merge stops
    // before writing anything and leaves no conflict to resolve.
    fs.writeFileSync(path.join(s.repo, "new.txt"), "main\n");
    git(s.repo, "add", "new.txt");
    git(s.repo, "commit", "-qm", "main adds a file");
    fs.writeFileSync(path.join(s.slot, "new.txt"), "untracked\n");
    const p = atSlot(s);
    watch = {
      ...p,
      atExitOf: (args, cwd) => cwd === s.slot && args.includes("--diff-filter=U"),
    };

    const outcome = await land.resolveConflicts(s.runId);

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the conflict read");
    assert.equal(outcome.ok, false);
    const reason = outcome.ok ? "" : outcome.reason;
    assert.match(reason, /^git could not merge main into uf\/resolve-unresolvable: /);
    assert.match(reason, /so the merge was not rolled back and no git was run through it/);
  });

  it("removes nothing through a link at the temporary checkout planted as the rollback's abort exits", async () => {
    const s = scene("resolve-discard-rollback", { conflicting: true, markerless: true, slotGone: true });
    const p = atAux(s);
    watch = {
      ...p,
      atExitOf: (args, cwd) => cwd === p.link && args.includes("merge") && args.includes("--abort"),
    };

    const outcome = await land.resolveConflicts(s.runId);

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the abort");
    assert.ok(fs.existsSync(p.target), "the checkout the link points at was removed");
    assert.equal(outcome.ok, false);
    assert.match(
      outcome.ok ? "" : outcome.reason,
      /is no longer a directory in the checkout store, so it was not removed and no git was run through it\. The merge may still be open where it was made/,
    );
  });

  it("removes nothing through a link at the temporary checkout planted once the resolution is committed", async () => {
    const s = scene("resolve-discard-commit", { conflicting: true, slotGone: true });
    const p = atAux(s);
    let committed = false;
    watch = {
      ...p,
      atExitOf: (args, cwd) => {
        committed ||= cwd === p.link && args.includes("commit");
        return committed && cwd === p.link && args.at(-1) === "HEAD";
      },
    };

    const outcome = await land.resolveConflicts(s.runId);
    const row = await settled(s.runId);

    assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.reason);
    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the commit");
    assert.ok(fs.existsSync(p.target), "the checkout the link points at was removed");
    assert.equal(row?.status, "completed");
  });

  for (const [step, atExitOf] of [
    ["an earlier attempt's checkout is removed", (aux: string) => (args: string[]) => args.includes("remove") && args.includes(aux)],
    ["the registry is pruned", () => (args: string[]) => args.includes("prune")],
  ] as const) {
    it(`makes no checkout after a link at the repository root planted as ${step}`, async () => {
      const s = scene(`resolve-${step.includes("pruned") ? "prune" : "leftover"}`, { conflicting: true, slotGone: true });
      const aux = atAux(s).link;
      // Left behind by an earlier attempt, so `resolveCheckout` removes it first.
      fs.mkdirSync(aux);
      const p = atRepo(s);
      const matches = atExitOf(aux);
      watch = { ...p, atExitOf: (args, cwd) => cwd === s.repo && matches(args) };

      const outcome = await land.resolveConflicts(s.runId);

      assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
      assert.deepEqual(resolvers, []);
      assert.deepEqual(through, [], "git ran through the link");
      assert.equal(fs.existsSync(aux), false, "a checkout was made through the link");
      assert.equal(outcome.ok, false);
      assert.match(
        outcome.ok ? "" : outcome.reason,
        /repository at .* is no longer the folder it recorded inside its workspace mount, so no checkout was made to resolve in\.$/,
      );
    });
  }

  for (const step of ["worktree add", "its checkout"] as const) {
    it(`leaves the checkout locked after a link at the temporary checkout planted as ${step} exits`, async () => {
      const s = scene(`resolve-${step === "worktree add" ? "worktree-add" : "reset"}`, {
        conflicting: true,
        slotGone: true,
      });
      const p = atAux(s);
      watch = {
        ...p,
        atExitOf: (args, cwd) =>
          step === "worktree add"
            ? cwd === s.repo && args.includes("worktree") && args.includes("add")
            : cwd === p.link && args.includes("reset") && args.includes("--hard"),
      };

      const outcome = await land.resolveConflicts(s.runId);

      assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
      assert.deepEqual(resolvers, []);
      assert.deepEqual(through, [], `git ran through the link after ${step}`);
      assert.ok(fs.existsSync(p.target), "the checkout the link points at was removed");
      if (step === "worktree add") {
        assert.deepEqual(fs.readdirSync(p.target), [".git"], "files were checked out through the link");
      }
      assert.equal(outcome.ok, false);
      assert.match(
        outcome.ok ? "" : outcome.reason,
        /is no longer a directory in the checkout store, so no git was run through it and nothing was started\. Git still holds .* as a locked checkout of uf\//,
      );
      assert.equal(await settled(s.runId), null);
    });
  }

  it("at boot, closes nothing through a link at an interrupted resolution's checkout planted as its merge is read", async () => {
    const s = scene("resolve-boot", { conflicting: true, slotGone: true });
    const p = atAux(s);
    git(s.repo, "worktree", "add", "-q", p.link, s.branch);
    assert.throws(() => git(p.link, "merge", "-q", "main"), "the merge the boot cleanup closes did not conflict");
    watch = {
      ...p,
      atExitOf: (args, cwd) => cwd === p.link && args.includes("MERGE_HEAD"),
    };

    await land.abortInterruptedResolutions([s.runId]);

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link at boot");
    assert.ok(fs.existsSync(p.target), "the checkout the link points at was removed");
    assert.ok(fs.existsSync(p.aside), "the checkout moved aside was removed");
  });

  it("at boot, aborts nothing through a link planted as the abort's first probe step exits", async () => {
    const s = scene("resolve-boot-probe", { conflicting: true, slotGone: true });
    const p = atAux(s);
    git(s.repo, "worktree", "add", "-q", p.link, s.branch);
    assert.throws(() => git(p.link, "merge", "-q", "main"), "the merge the boot cleanup closes did not conflict");
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(p.link, (args, cwd) => cwd === p.link && args.includes("MERGE_HEAD")),
    };

    await land.abortInterruptedResolutions([s.runId]);

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "a probe step ran through the link at boot");
    assert.ok(fs.existsSync(p.target), "the checkout the link points at was removed");
    assert.match(git(p.target, "status", "--porcelain"), /^UU shared\.txt/m, "the merge in the link's target was aborted");
  });

  it("removes nothing through a link at an earlier attempt's checkout planted as the removal's first probe step exits", async () => {
    const s = scene("resolve-leftover-probe", { conflicting: true, slotGone: true });
    const p = atAuxToOutside(s);
    // Left behind by an earlier attempt and still registered, so `resolveCheckout`
    // removes it first. `--force` makes the repository root the removal's only
    // probe site, so nothing in the probe looks at this checkout again.
    git(s.repo, "worktree", "add", "-q", p.link, s.branch);
    // `landState`'s last read, which comes ahead of the removal's probe.
    watch = { ...p, atExitOf: theFirstProbeStepIn(s.repo, (args, cwd) => cwd === s.repo && args.includes("show")) };

    const outcome = await land.resolveConflicts(s.runId);

    // First, because a removal handed the link takes it away too.
    assert.deepEqual(through, [], "git ran through the link");
    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(outcome)}`);
    assert.deepEqual(resolvers, []);
    assert.ok(fs.existsSync(path.join(p.target, "precious.txt")), "the directory the link named was emptied");
    assert.equal(outcome.ok, false);
    assert.match(
      outcome.ok ? "" : outcome.reason,
      /is no longer a directory in the checkout store, so what an earlier resolution left there was not removed and nothing was started\.$/,
    );
    assert.equal(await settled(s.runId), null, "a resolution was recorded as started");
  });

  it("prunes nothing through a link at the repository root planted as the prune's first probe step exits", async () => {
    const s = scene("resolve-prune-probe", { conflicting: true, slotGone: true });
    const aux = atAux(s).link;
    // Left behind by an earlier attempt, so the removal comes first and the
    // prune's probe follows it.
    fs.mkdirSync(aux);
    const p = atRepo(s);
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(
        s.repo,
        (args, cwd) => cwd === s.repo && args.includes("remove") && args.includes(aux),
      ),
    };

    const outcome = await land.resolveConflicts(s.runId);

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(outcome)}`);
    assert.deepEqual(resolvers, []);
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(outcome.ok, false);
    assert.match(
      outcome.ok ? "" : outcome.reason,
      /repository at .* is no longer the folder it recorded inside its workspace mount, so no checkout was made to resolve in\.$/,
    );
  });

  it("removes nothing through a link at the temporary checkout planted as the removal's first probe step exits", async () => {
    const s = scene("resolve-discard-probe", { conflicting: true, markerless: true, slotGone: true });
    const p = atAuxToOutside(s);
    // The rollback's abort is the last git before the checkout is discarded,
    // and `--force` leaves the repository root as the removal's only probe site.
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(
        s.repo,
        (args, cwd) => cwd === p.link && args.includes("merge") && args.includes("--abort"),
      ),
    };

    const outcome = await land.resolveConflicts(s.runId);

    // First, because a removal handed the link takes it away too.
    assert.deepEqual(through, [], "git ran through the link after the abort");
    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(outcome)}`);
    assert.ok(fs.existsSync(path.join(p.target, "precious.txt")), "the directory the link named was emptied");
    assert.equal(outcome.ok, false);
    assert.match(
      outcome.ok ? "" : outcome.reason,
      /is no longer a directory in the checkout store, so it was not removed and no git was run through it\. The merge may still be open where it was made/,
    );
  });
});

describe("a conflict resolution asks before every child git spawns for a write, its probe steps included", () => {
  const noMergeOpened = /the checkout this resolution works in, is no longer a directory in the checkout store, so no merge was opened in it and no git was run through it\.$/;
  const notRolledBack = /the checkout this resolution works in, is no longer a directory in the checkout store, so the merge was not rolled back and no git was run through it/;
  const notCommitted = /so the resolution was not committed and nothing was rolled back through it/;

  it("opens no merge through a link at the slot planted as the merge's first probe step exits", async () => {
    const s = scene("resolve-merge-probe", { conflicting: true });
    const p = atSlot(s);
    const tip = git(s.repo, "rev-parse", s.branch);
    watch = { ...p, atExitOf: theFirstProbeStepIn(s.slot, theTipReadAfterTheCheckout(s)) };

    const outcome = await land.resolveConflicts(s.runId);

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(outcome)}`);
    assert.deepEqual(resolvers, []);
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(git(p.target, "rev-parse", s.branch), tip, "the branch moved in the link's target");
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok ? "" : outcome.reason, noMergeOpened);
    assert.equal(await settled(s.runId), null, "a resolution was recorded as started");
  });

  it("aborts nothing through a link at the slot planted as an unresolvable merge's abort's first probe step exits", async () => {
    const s = scene("resolve-unresolvable-probe", { conflicting: true });
    // An untracked file in the slot that `main` now tracks: the merge stops
    // before writing anything and leaves no conflict to resolve.
    fs.writeFileSync(path.join(s.repo, "new.txt"), "main\n");
    git(s.repo, "add", "new.txt");
    git(s.repo, "commit", "-qm", "main adds a file");
    fs.writeFileSync(path.join(s.slot, "new.txt"), "untracked\n");
    const p = atSlot(s);
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(s.slot, (args, cwd) => cwd === s.slot && args.includes("--diff-filter=U")),
    };

    const outcome = await land.resolveConflicts(s.runId);

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(outcome)}`);
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(outcome.ok, false);
    const reason = outcome.ok ? "" : outcome.reason;
    assert.match(reason, /^git could not merge main into uf\/resolve-unresolvable-probe: /);
    assert.match(reason, notRolledBack);
  });

  it("rolls nothing back through a link at the slot planted as the rollback's abort's first probe step exits", async () => {
    const s = scene("resolve-rollback-probe", { conflicting: true, markerless: true });
    const p = atSlot(s);
    const tip = git(s.repo, "rev-parse", s.branch);
    watch = { ...p, atExitOf: theFirstProbeStepIn(s.slot, theStagesReadIn(s.slot)) };

    const outcome = await land.resolveConflicts(s.runId);

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(outcome)}`);
    assert.deepEqual(resolvers, [], "a resolver was spawned on a markerless conflict");
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(git(p.target, "rev-parse", s.branch), tip, "the branch moved in the link's target");
    assert.equal(outcome.ok, false);
    const reason = outcome.ok ? "" : outcome.reason;
    assert.match(reason, /git left none in 1 file\./);
    assert.match(reason, notRolledBack);
    assert.equal(await settled(s.runId), null, "a resolution was recorded as started");
  });

  it("stages nothing through a link at the slot planted as after's add's first probe step exits", async () => {
    const s = scene("resolve-add-probe", { conflicting: true });
    const p = atSlot(s);
    const tip = git(s.repo, "rev-parse", s.branch);
    // The last child before the resolver is spawned, and `after`'s `add` is the next.
    watch = { ...p, atExitOf: theFirstProbeStepIn(s.slot, theStagesReadIn(s.slot)) };

    const outcome = await land.resolveConflicts(s.runId);
    const row = await settled(s.runId);

    assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.reason);
    assert.deepEqual(resolvers, [s.slot], "the resolver was not spawned in the checkout expected");
    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(git(p.target, "rev-parse", s.branch), tip, "the resolution was committed through the link");
    assert.equal(git(p.target, "status", "--porcelain"), git(p.aside, "status", "--porcelain"), "the link's target was staged");
    assert.equal(row?.status, "failed");
    assert.match(row?.error ?? "", notCommitted);
  });

  it("commits nothing through a link at the slot planted as after's commit's first probe step exits", async () => {
    const s = scene("resolve-commit-probe", { conflicting: true });
    const p = atSlot(s);
    const tip = git(s.repo, "rev-parse", s.branch);
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(
        s.slot,
        (args, cwd) => cwd === s.slot && args.includes("ls-files") && args.includes("-u") && !args.includes("-z"),
      ),
    };

    const outcome = await land.resolveConflicts(s.runId);
    const row = await settled(s.runId);

    assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.reason);
    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(git(p.target, "rev-parse", s.branch), tip, "the resolution was committed through the link");
    assert.equal(row?.status, "failed");
    const error = row?.error ?? "";
    assert.match(error, notCommitted);
    // The commit never ran, so the sentence is the ask's and not a failed commit's.
    assert.doesNotMatch(error, /could not be committed/);
  });
});

describe("Land and a conflict resolution past a squash re-prove before each write", () => {
  /**
   * `scene`'s run, squash-landed into `main`, and a second link of its chain
   * that commits on the same branch in the same slot, so that landing or
   * resolving it is measured from the squash: `applyMergedTree` and
   * `openMergePastSquash`, which no other scene in this file reaches. With
   * `conflicting`, `main` has changed the line the second link changes.
   */
  async function pastSquash(name: string, opts: { conflicting?: boolean } = {}): Promise<Scene> {
    const s = scene(name);
    const squashed = await land.landRun(s.runId, "squash");
    assert.equal(squashed.ok, true, squashed.ok ? "" : squashed.reason);
    if (opts.conflicting) {
      fs.writeFileSync(path.join(s.repo, "shared.txt"), "main again\n");
      git(s.repo, "commit", "-qam", "main moved on past the squash");
      fs.writeFileSync(path.join(s.slot, "shared.txt"), "the second link's\n");
    } else {
      fs.writeFileSync(path.join(s.slot, "second.txt"), "the second link's\n");
      git(s.slot, "add", "second.txt");
    }
    git(s.slot, "commit", "-qam", "the second link's work");
    const runId = `${s.runId}-b`;
    dbMod
      .db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations,
                           created_at, finished_at, isolation, repo_root, work_dir,
                           worktree_path, worktree_branch, worktree_base, worktree_base_branch, continues_run)
         SELECT ?, folder, prompt, status, budget, max_iterations, iterations,
                ?, ?, isolation, repo_root, work_dir,
                worktree_path, worktree_branch, worktree_base, worktree_base_branch, id
           FROM runs WHERE id = ?`,
      )
      .run(runId, Date.now() + 1, Date.now() + 1, s.runId);
    return { ...s, runId };
  }

  for (const [step, atExitOf] of [
    ["`update-ref --no-deref ORIG_HEAD` exits", (args: string[]) => args.includes("update-ref") && args.includes("ORIG_HEAD")],
    ["`merge -s ours` exits", (args: string[]) => args.includes("merge") && args.includes("ours")],
    ["`update-index --refresh` exits", (args: string[]) => args.includes("update-index") && args.includes("--refresh")],
  ] as const) {
    it(`lands nothing past a squash through a link at the operator's checkout planted as ${step}`, async () => {
      const s = await pastSquash(`land-past-squash-${step.split(" ")[0].replace(/\W/g, "")}`);
      const p = atRepo(s);
      const mainBefore = git(s.repo, "rev-parse", "main");
      watch = { ...p, atExitOf: (args, cwd) => cwd === s.repo && atExitOf(args) };

      const landed = await land.landRun(s.runId, "merge");

      assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(landed)}`);
      assert.deepEqual(through, [], `git ran through the link after ${step}`);
      assert.equal(git(p.target, "rev-parse", "main"), mainBefore, "main moved in the link's target");
      assert.equal(git(p.aside, "rev-parse", "main"), mainBefore);
      assert.equal(configOf(p.target), configOf(p.aside), "the link's target's config was written");
      assert.equal(landed.ok, false);
      assert.match(
        landed.ok ? "" : landed.reason,
        /so the merge was neither committed nor rolled back, and no git was run through it\./,
      );
      assert.equal(landedAt(s.runId), null);
    });
  }

  for (const [step, atExitOf] of [
    [
      "the merge tree is written",
      (s: Scene) => {
        let opened = false;
        return (args: string[], cwd: string) => {
          opened ||= cwd === s.slot && args.includes("merge") && args.includes("ours");
          return opened && cwd === s.repo && args.includes("merge-tree");
        };
      },
    ],
    [
      "`update-index --refresh` exits",
      (s: Scene) => (args: string[], cwd: string) =>
        cwd === s.slot && args.includes("update-index") && args.includes("--refresh"),
    ],
    [
      "`read-tree -m -u` exits",
      (s: Scene) => (args: string[], cwd: string) => cwd === s.slot && args.includes("read-tree"),
    ],
  ] as const) {
    it(`opens no merge past a squash through a link at the slot planted as ${step}`, async () => {
      const s = await pastSquash(`resolve-past-squash-${step.split(" ")[1].replace(/\W/g, "")}`, {
        conflicting: true,
      });
      const p = atSlot(s);
      const tip = git(s.repo, "rev-parse", s.branch);
      watch = { ...p, atExitOf: atExitOf(s) };

      const outcome = await land.resolveConflicts(s.runId);

      assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(outcome)}`);
      assert.deepEqual(resolvers, [], "a resolver was spawned after the link was planted");
      assert.deepEqual(through, [], `git ran through the link after ${step}`);
      assert.ok(fs.existsSync(p.target), "the checkout the link points at was removed");
      assert.ok(fs.existsSync(p.aside), "the checkout moved aside was removed");
      assert.equal(git(p.target, "rev-parse", s.branch), tip, "the branch moved in the link's target");
      assert.equal(outcome.ok, false);
      assert.match(
        outcome.ok ? "" : outcome.reason,
        /the checkout this resolution works in, is no longer a directory in the checkout store, so the merge was not rolled back and no git was run through it/,
      );
      assert.equal(await settled(s.runId), null, "a resolution was recorded as started");
    });
  }

  const slugOf = (step: string) => step.replace(/[^a-z]+/gi, "-").replace(/^-|-$/g, "").toLowerCase();

  const theMergeTreeAfterTheMergeIn = (s: Scene, checkout: string) => {
    let opened = false;
    return (args: string[], cwd: string) => {
      opened ||= cwd === checkout && args.includes("merge") && args.includes("ours");
      return opened && cwd === s.repo && args.includes("merge-tree");
    };
  };

  for (const [step, after] of [
    ["`update-ref --no-deref ORIG_HEAD`", (s: Scene) => secondMergeHeadReadIn(s.repo)],
    [
      "`merge -s ours`",
      (s: Scene) => (args: string[], cwd: string) =>
        cwd === s.repo && args.includes("update-ref") && args.includes("ORIG_HEAD"),
    ],
    [
      "`update-index --refresh`",
      (s: Scene) => (args: string[], cwd: string) =>
        cwd === s.repo && args.includes("merge") && args.includes("ours"),
    ],
    [
      "`read-tree -m -u`",
      (s: Scene) => (args: string[], cwd: string) =>
        cwd === s.repo && args.includes("update-index") && args.includes("--refresh"),
    ],
  ] as const) {
    it(`lands nothing past a squash through a link at the operator's checkout planted as ${step}'s first probe step exits`, async () => {
      const s = await pastSquash(`land-past-squash-probe-${slugOf(step)}`);
      const p = atRepo(s);
      const mainBefore = git(s.repo, "rev-parse", "main");
      watch = { ...p, atExitOf: theFirstProbeStepIn(s.repo, after(s)) };

      const landed = await land.landRun(s.runId, "merge");

      assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(landed)}`);
      assert.deepEqual(through, [], `a probe step ran through the link for ${step}`);
      assert.equal(git(p.target, "rev-parse", "main"), mainBefore, "main moved in the link's target");
      assert.equal(git(p.aside, "rev-parse", "main"), mainBefore);
      assert.equal(configOf(p.target), configOf(p.aside), "the link's target's config was written");
      assert.equal(landed.ok, false);
      assert.match(
        landed.ok ? "" : landed.reason,
        /so the merge was neither committed nor rolled back, and no git was run through it\./,
      );
      assert.equal(landedAt(s.runId), null);
    });
  }

  for (const [step, after] of [
    ["`update-index --refresh`", (s: Scene) => theMergeTreeAfterTheMergeIn(s, s.slot)],
    [
      "`read-tree -m -u`",
      (s: Scene) => (args: string[], cwd: string) =>
        cwd === s.slot && args.includes("update-index") && args.includes("--refresh"),
    ],
  ] as const) {
    it(`opens no merge past a squash through a link at the slot planted as ${step}'s first probe step exits`, async () => {
      const s = await pastSquash(`resolve-past-squash-probe-${slugOf(step)}`, { conflicting: true });
      const p = atSlot(s);
      const tip = git(s.repo, "rev-parse", s.branch);
      watch = { ...p, atExitOf: theFirstProbeStepIn(s.slot, after(s)) };

      const outcome = await land.resolveConflicts(s.runId);

      assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(outcome)}`);
      assert.deepEqual(resolvers, [], "a resolver was spawned after the link was planted");
      assert.deepEqual(through, [], `a probe step ran through the link for ${step}`);
      assert.equal(git(p.target, "rev-parse", s.branch), tip, "the branch moved in the link's target");
      assert.equal(outcome.ok, false);
      assert.match(
        outcome.ok ? "" : outcome.reason,
        /the checkout this resolution works in, is no longer a directory in the checkout store, so the merge was not rolled back and no git was run through it/,
      );
      assert.equal(await settled(s.runId), null, "a resolution was recorded as started");
    });
  }

  it("opens no merge past a squash through a link at the slot planted as the merge's first probe step exits", async () => {
    const s = await pastSquash("resolve-past-squash-probe-first-merge", { conflicting: true });
    const p = atSlot(s);
    const tip = git(s.repo, "rev-parse", s.branch);
    watch = { ...p, atExitOf: theFirstProbeStepIn(s.slot, theTipReadAfterTheCheckout(s)) };

    const outcome = await land.resolveConflicts(s.runId);

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(outcome)}`);
    assert.deepEqual(resolvers, [], "a resolver was spawned after the link was planted");
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(git(p.target, "rev-parse", s.branch), tip, "the branch moved in the link's target");
    assert.equal(outcome.ok, false);
    assert.match(
      outcome.ok ? "" : outcome.reason,
      /the checkout this resolution works in, is no longer a directory in the checkout store, so no merge was opened in it and no git was run through it\.$/,
    );
    assert.equal(await settled(s.runId), null, "a resolution was recorded as started");
  });

  it("stages no conflict past a squash through a link at the slot planted as the stages' first probe step exits", async () => {
    const s = await pastSquash("resolve-past-squash-probe-index-info", { conflicting: true });
    const p = atSlot(s);
    const tip = git(s.repo, "rev-parse", s.branch);
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(s.slot, (args, cwd) => cwd === s.slot && args.includes("read-tree")),
    };

    const outcome = await land.resolveConflicts(s.runId);

    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(outcome)}`);
    assert.deepEqual(resolvers, [], "a resolver was spawned after the link was planted");
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(git(p.target, "rev-parse", s.branch), tip, "the branch moved in the link's target");
    assert.equal(git(p.target, "status", "--porcelain"), git(p.aside, "status", "--porcelain"), "the link's target was staged");
    assert.equal(outcome.ok, false);
    assert.match(
      outcome.ok ? "" : outcome.reason,
      /the checkout this resolution works in, is no longer a directory in the checkout store, so the merge was not rolled back and no git was run through it/,
    );
    assert.equal(await settled(s.runId), null, "a resolution was recorded as started");
  });

  it("commits a clean merge past a squash through no link at the slot planted as the commit's first probe step exits", async () => {
    const s = await pastSquash("resolve-past-squash-probe-clean-commit", { conflicting: true });
    const p = atSlot(s);
    const tip = git(s.repo, "rev-parse", s.branch);
    // The preview this press took reads a conflict. Once the tip is read, `main`
    // takes the change the branch makes, so the merge opened next is clean and
    // `openMergePastSquash` commits it.
    const afterTheTipRead = theTipReadAfterTheCheckout(s);
    let agreed = false;
    watch = {
      ...p,
      atExitOf: theFirstProbeStepIn(s.slot, (args, cwd) => {
        if (!agreed && afterTheTipRead(args, cwd)) {
          agreed = true;
          fs.writeFileSync(path.join(s.repo, "shared.txt"), "the second link's\n");
          git(s.repo, "commit", "-qam", "main makes the branch's change");
        }
        return cwd === s.slot && args.includes("read-tree");
      }),
    };

    const outcome = await land.resolveConflicts(s.runId);

    assert.ok(agreed, "main was not changed, so the merge was not clean");
    assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(outcome)}`);
    assert.deepEqual(resolvers, [], "a resolver was spawned after the link was planted");
    assert.deepEqual(through, [], "a probe step ran through the link");
    assert.equal(git(p.target, "rev-parse", s.branch), tip, "the merge was committed in the link's target");
    assert.equal(outcome.ok, false);
    assert.match(
      outcome.ok ? "" : outcome.reason,
      /the checkout this resolution works in, is no longer a directory in the checkout store, so the merge was not rolled back and no git was run through it/,
    );
  });

  /** `git count-objects -v` in `repo`, which an object written into its store changes. */
  const objectsIn = (repo: string) => git(repo, "count-objects", "-v");

  /** The ids of the loose objects in `repo`'s store. */
  function looseObjects(repo: string): Set<string> {
    const store = path.join(repo, ".git", "objects");
    return new Set(
      fs
        .readdirSync(store)
        .filter((fan) => /^[0-9a-f]{2}$/.test(fan))
        .flatMap((fan) => fs.readdirSync(path.join(store, fan)).map((rest) => `${fan}${rest}`)),
    );
  }

  /**
   * Plant `p` as `planting` says, then take out of the copy's store each loose
   * object of `kinds` the press wrote, and answer `count-objects` in the copy
   * as it then stood. The card's preview, earlier in the same press, writes the
   * very commits and tree the write under test would, within the same second,
   * and git writes nothing for an object its store already holds: left in, a
   * write through the link would leave the count where it was. No ref names
   * them, and a case planted after the merge's commits keeps commits, which
   * the merge-tree reads.
   */
  function plantCounting(
    p: Plant,
    planting: { atExitOf: (args: string[], cwd: string) => boolean; exits?: number },
    kinds: readonly string[],
  ): () => string {
    const before = looseObjects(p.link);
    let atPlant = "";
    watch = {
      ...p,
      ...planting,
      planted: () => {
        for (const id of looseObjects(p.target)) {
          if (before.has(id) || !kinds.includes(git(p.target, "cat-file", "-t", id))) continue;
          fs.rmSync(path.join(p.target, ".git", "objects", id.slice(0, 2), id.slice(2)));
        }
        atPlant = objectsIn(p.target);
      },
    };
    return () => atPlant;
  }

  /**
   * The two commits `overBase` writes over its base for the merge, named by the
   * commits it was handed. The card's preview names the refs instead, so its
   * own `commit-tree`s, earlier in the same press, never match.
   */
  const mergeCommitsOf = (s: Scene, ours: string, theirs: string) => ({
    atExitOf: (args: string[], cwd: string) =>
      cwd === s.repo && args.includes("commit-tree") && [ours, theirs].some((c) => args.includes(`${c}^{tree}`)),
    exits: 2,
  });

  const everyKind = ["commit", "tree", "blob"];

  for (const { step, slug, kinds, planting } of [
    {
      step: "the read of the target before them exits",
      slug: "target-read",
      kinds: everyKind,
      planting: (s: Scene) => {
        let checked = false;
        return {
          atExitOf: (args: string[], cwd: string) => {
            if (cwd !== s.repo) return false;
            // `mergePastSquash`'s `isAncestor`, then its read of the target,
            // which the card's own read of it came before.
            checked ||= args.includes("merge-base") && args[args.length - 2] === "refs/heads/main";
            return checked && args.includes("rev-parse") && args.includes("refs/heads/main");
          },
        };
      },
    },
    {
      step: "the commits the merge-tree reads exit",
      slug: "commits",
      kinds: ["tree", "blob"],
      planting: (s: Scene) => mergeCommitsOf(s, git(s.repo, "rev-parse", "main"), git(s.repo, "rev-parse", s.branch)),
    },
  ]) {
    it(`writes no merge objects past a squash through a link at the operator's checkout planted as ${step}`, async () => {
      const s = await pastSquash(`land-past-squash-objects-${slug}`);
      // So that the merge comes to a tree no commit holds: with nothing on the
      // target past the squash it comes to the branch's own, already stored,
      // and the merge-tree has nothing to write anywhere.
      fs.writeFileSync(path.join(s.repo, "main.txt"), "the target's own\n");
      git(s.repo, "add", "main.txt");
      git(s.repo, "commit", "-qm", "main moved on past the squash");
      const p = atRepo(s);
      const mainBefore = git(s.repo, "rev-parse", "main");
      const atPlant = plantCounting(p, planting(s), kinds);

      const landed = await land.landRun(s.runId, "merge");

      assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(landed)}`);
      assert.deepEqual(
        through.filter((spawned) => /\b(commit-tree|merge-tree)\b/.test(spawned)),
        [],
        `objects were written through the link after ${step}`,
      );
      assert.deepEqual(through, [], `git ran through the link after ${step}`);
      assert.equal(objectsIn(p.target), atPlant(), "the link's target's object store was written");
      assert.equal(git(p.target, "rev-parse", "main"), mainBefore, "main moved in the link's target");
      assert.equal(landed.ok, false);
      assert.match(
        landed.ok ? "" : landed.reason,
        /is no longer the folder this run recorded inside its workspace mount — something moved or replaced it while the land was under way — so nothing was merged\.$/,
      );
      assert.equal(landedAt(s.runId), null);
    });
  }

  for (const { step, slug, kinds, planting } of [
    {
      step: "the read of the merge it opened exits",
      slug: "heads-read",
      kinds: everyKind,
      planting: (s: Scene) => ({
        atExitOf: (args: string[], cwd: string) =>
          cwd === s.slot && args.includes("rev-parse") && args.includes("HEAD") && args.includes("MERGE_HEAD"),
      }),
    },
    {
      step: "the commits the merge-tree reads exit",
      slug: "commits",
      kinds: ["tree", "blob"],
      planting: (s: Scene) => mergeCommitsOf(s, git(s.slot, "rev-parse", "HEAD"), git(s.repo, "rev-parse", "main")),
    },
  ]) {
    it(`writes no merge objects past a squash through a link at the repository root planted as ${step}`, async () => {
      const s = await pastSquash(`resolve-past-squash-objects-${slug}`, { conflicting: true });
      const p = atRepo(s);
      const tip = git(s.repo, "rev-parse", s.branch);
      const atPlant = plantCounting(p, planting(s), kinds);

      const outcome = await land.resolveConflicts(s.runId);

      assert.ok(isPlanted(p), `the link was never planted, so the window was not exercised: ${JSON.stringify(outcome)}`);
      assert.deepEqual(resolvers, [], "a resolver was spawned after the link was planted");
      assert.deepEqual(
        through.filter((spawned) => /\b(commit-tree|merge-tree)\b/.test(spawned)),
        [],
        `objects were written through the link after ${step}`,
      );
      assert.deepEqual(through, [], `git ran through the link after ${step}`);
      assert.equal(objectsIn(p.target), atPlant(), "the link's target's object store was written");
      assert.equal(git(p.target, "rev-parse", s.branch), tip, "the branch moved in the link's target");
      assert.equal(outcome.ok, false);
      assert.match(
        outcome.ok ? "" : outcome.reason,
        /This run's repository at \S+ is no longer the folder it recorded inside its workspace mount, so the merge was not rolled back and no git was run through it/,
      );
      assert.equal(await settled(s.runId), null, "a resolution was recorded as started");
    });
  }
});

describe("a conflict resolution re-proves what it removes after waiting its turn on the repository", () => {
  const repoLock = require("./repoLock") as typeof import("./repoLock");
  const queue = (globalThis as unknown as { __ufRepoAdminQueue: Map<string, Promise<void>> }).__ufRepoAdminQueue;

  /**
   * Every git child spawned with a cwd or an argument at or under the link or
   * its target once the link stands. The harness's own record compares an
   * argument with the link whole, and `worktree remove --force` is handed the
   * checkout inside the store, below a link at the store.
   */
  function recordUnder(p: Plant): { calls: string[]; restore: () => void } {
    const harnessSpawn = childProcess.spawn as (...args: unknown[]) => ChildProcess;
    const calls: string[] = [];
    const under = (at: string) =>
      [p.link, p.target].some((root) => at === root || at.startsWith(`${root}${path.sep}`));
    childProcess.spawn = (command: unknown, ...rest: unknown[]) => {
      const args = (rest[0] ?? []) as string[];
      const cwd = String((rest[1] as { cwd?: string } | undefined)?.cwd ?? "");
      if (command === config.GIT_BIN && isPlanted(p) && (under(cwd) || args.some(under))) {
        calls.push(`${cwd}: git ${args.filter((arg) => !arg.includes("=")).join(" ")}`);
      }
      return harnessSpawn(command, ...rest);
    };
    return { calls, restore: () => void (childProcess.spawn = harnessSpawn) };
  }

  for (const where of ["checkout store", "repository root"] as const) {
    it(`removes nothing through a link at the ${where} planted while the resolution waited`, async () => {
      const s = scene(`resolve-queued-${where === "checkout store" ? "store" : "root"}`, {
        conflicting: true,
        slotGone: true,
      });
      const aux = atAux(s).link;
      // Left behind by an earlier attempt, so `resolveCheckout` removes it first.
      fs.mkdirSync(aux);
      fs.writeFileSync(path.join(aux, "left.txt"), "an earlier attempt's\n");
      const store = path.dirname(aux);
      const p: Plant =
        where === "checkout store"
          ? { link: store, target: `${store}-copy`, aside: `${store}-aside` }
          : atRepo(s);
      watch = p;
      const recorded = recordUnder(p);

      let queued: () => void = () => {};
      const resolutionQueued = new Promise<void>((resolve) => {
        queued = resolve;
      });
      // Held from here, and the link planted from inside the holder once the
      // resolution has queued behind it: the wait itself, not a stand-in.
      const holder = repoLock.withRepoAdmin(s.repo, async () => {
        await resolutionQueued;
        plant(p);
      });
      const holderTail = queue.get(s.repo);
      try {
        const outcome = land.resolveConflicts(s.runId);
        for (let i = 0; i < 1_000 && queue.get(s.repo) === holderTail; i++) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.notEqual(queue.get(s.repo), holderTail, "the resolution never queued behind the holder");
        queued();
        await holder;
        const result = await outcome;

        assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
        assert.deepEqual(resolvers, []);
        assert.deepEqual(through, [], "git ran through the link");
        assert.deepEqual(recorded.calls, [], "git was handed a path through the link");
        const leftover = where === "checkout store" ? path.join(p.target, path.basename(aux)) : aux;
        assert.ok(fs.existsSync(path.join(leftover, "left.txt")), "what the earlier attempt left was removed");
        assert.equal(result.ok, false);
        assert.match(
          result.ok ? "" : result.reason,
          /, so what an earlier resolution left there was not removed and nothing was started\.$/,
        );
      } finally {
        recorded.restore();
        queued();
        // The store is every scene's, so it is put back for the cases after this one.
        if (where === "checkout store" && isPlanted(p)) {
          fs.rmSync(p.link);
          fs.renameSync(p.aside, p.link);
        }
      }
    });
  }
});

/**
 * `seededOnBranch` asks the `stands` it is handed before its `log` and before
 * each `ls-tree`, and each of its five callers hands it a proof of its own. The
 * callee's per-`ls-tree` ask is pinned where it is read directly
 * (`slotLinkAfterCycle.test.ts`); what is pinned here is the argument, which a
 * caller left as `() => true` would never show anywhere else. Each case plants
 * a link to a copy, so that anything read through it answers as the real one
 * would, where the caller has awaited since its own proof and the read has not
 * begun, and asserts that the read's own children were never spawned through it
 * and that the caller's own refusal comes back. The handoff's is planted as the
 * `log` exits instead: its caller asks its own proof right before the call, with
 * nothing awaited between, so no window is left ahead of the callee's first ask.
 */
describe("each caller of seededOnBranch hands it a proof that refuses a link", () => {
  /** What a read of the branch's files is made of: `seededOnBranch`'s own children. */
  const seededReadsThrough = () => through.filter((call) => / (log|ls-tree) /.test(call));

  /** `seededRefusal`'s sentence for a read that was refused because the folder was no longer the one recorded. */
  const unreadBecauseMoved = (exit: "landing" | "delivering") =>
    new RegExp(
      `^Could not read which files uf/\\S+ carries, so whether it holds one copied in from your checkout is ` +
        `unknown, and ${exit} it waits until that can be read: .* is no longer the folder this run recorded ` +
        `inside its workspace mount — something moved or replaced it — so no git was run through it$`,
    );

  it("is the Land card poll's, asked after the reads between its proof and its own", async () => {
    const s = scene("stands-card");
    const p = atRepo(s);
    // The last read `landState` makes before `seededOnBranch`, which is where
    // its proof of the checkout was last awaited on.
    watch = {
      ...p,
      atExitOf: (args, cwd) => cwd === s.repo && args.includes("rev-parse") && args.includes("refs/heads/main"),
    };

    const state = await land.landState(s.runId);

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    // Not `through` whole: the card's `rev-list` and `merge-base` follow the
    // seeded-file read and read through the link, which this ask was never for.
    assert.deepEqual(seededReadsThrough(), [], "the seeded-file read ran git through the link");
    assert.equal(state?.seeded?.ok, false, `the card read the branch's files through the link: ${JSON.stringify(state?.seeded)}`);
    assert.match(state?.blocked ?? "", unreadBecauseMoved("landing"));
  });

  it("is Land's own, asked of the tip it takes after the check has run", async () => {
    const s = scene("stands-land");
    const p = atRepo(s);
    // The second read of the branch: `landState`'s is the first, and the one
    // after it is `commitToLeave`'s, the last child before `landRun`'s own.
    watch = {
      ...p,
      atExitOf: (args, cwd) =>
        cwd === s.repo && args.includes("rev-parse") && args.includes("--verify") && args.includes(`refs/heads/${s.branch}`),
      exits: 2,
    };
    const mainBefore = git(s.repo, "rev-parse", "main");

    const landed = await land.landRun(s.runId, "merge");

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the last read");
    assert.equal(git(p.target, "rev-parse", "main"), mainBefore, "the copy's main moved");
    assert.equal(landed.ok, false);
    assert.match(landed.ok ? "" : landed.reason, unreadBecauseMoved("landing"));
    assert.equal(landedAt(s.runId), null);
  });

  it("is the Deliver card's, asked once the route has read the Land card", async () => {
    const s = scene("stands-delivery");
    const p = atRepo(s);
    const state = await land.landState(s.runId);
    assert.equal(
      (await land.deliveryState(s.runId, state))?.possible,
      true,
      "the card did not offer Deliver before any link, so this proves nothing",
    );
    // The route awaits between `landState` and `deliveryState`, with nothing
    // there for a git child to be planted from: it is planted between the two.
    watch = p;
    plant(p);

    const delivery = await land.deliveryState(s.runId, state);

    assert.deepEqual(through, [], "git ran through the link");
    assert.equal(delivery.possible, false, "the card offered Deliver off a repository it did not read");
    assert.match(delivery.reason ?? "", unreadBecauseMoved("delivering"));
  });

  it("is Deliver's own, asked of the commit it pushes after the reads before it", async () => {
    const s = scene("stands-deliver");
    const p = atRepo(s);
    // The second read of the branch, as for Land: `commitToLeave`'s, after the
    // second `originPushUrls` and ahead of `pushAndOpen`'s own `log`.
    watch = {
      ...p,
      atExitOf: (args, cwd) =>
        cwd === s.repo && args.includes("rev-parse") && args.includes("--verify") && args.includes(`refs/heads/${s.branch}`),
      exits: 2,
    };

    const delivered = await land.deliverRun(s.runId);

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the last read");
    assert.equal(remoteHas(s), false, "the branch was pushed from the link's target");
    assert.deepEqual(opened, []);
    assert.equal(delivered.ok, false);
    assert.match(delivered.ok ? "" : delivered.reason, unreadBecauseMoved("delivering"));
  });

  it("is the handoff card's, asked before the target's tree is listed", async () => {
    const s = scene("stands-handoff");
    // A seeded file on the branch, so that the read lists the target's tree
    // once its `log` has named it. Planted as that `log` exits: the caller's own
    // asks sit right beside the callee's first, with nothing awaited between,
    // so this is the one window the argument alone covers.
    fs.writeFileSync(path.join(s.slot, ".env"), "SECRET=operator\n");
    git(s.slot, "add", ".env");
    git(s.slot, "commit", "-qm", "the run carries .env");
    const p = atRepo(s);
    watch = {
      ...p,
      atExitOf: (args, cwd) => cwd === s.repo && args.includes("log") && args.includes("--name-only"),
    };

    await orchestrator.emitHandoff(s.runId, orchestrator.getRun(s.runId)!, s.slot);

    assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
    assert.deepEqual(through, [], "git ran through the link after the log");
    const cards = dbMod
      .db()
      .prepare("SELECT payload FROM run_events WHERE run_id = ? AND kind = 'handoff' ORDER BY id")
      .all(s.runId) as Array<{ payload: string }>;
    assert.equal(cards.length, 1, "the handoff wrote no card");
    const card = JSON.parse(cards[0].payload) as { merge: string | null; mergeBlocked: string | null };
    assert.equal(card.merge, null, "a merge command was offered off a repository that was not read");
    assert.match(card.mergeBlocked ?? "", unreadBecauseMoved("landing"));
  });

  /**
   * The cases above plant ahead of the callee's first ask, bar the handoff's.
   * The callee asks again before its first `ls-tree` and before its second, so a
   * caller whose argument held at the first and not at the later two (a proof
   * that answers once and is then cached) passes all of them, and is caught
   * here. Each case plants as a child of the read itself exits, on a branch that
   * carries `.env`, so that the read has a path to look up in the target's tree.
   *
   * Land's own and Deliver's own read the branch after the card did, and a
   * branch carrying `.env` at the card's read is refused there first; so `.env`
   * reaches the branch between the two, as the Commit button would put it there
   * while the check ran.
   */
  describe("and keeps refusing it once the read has begun", () => {
    type Spawned = (args: string[], cwd: string) => boolean;

    /** The two children of the read a link is planted after: its `log`, and the first of its two `ls-tree`s. */
    const READS = [
      { slug: "log", name: "its log", is: (args: string[]) => args.includes("log") && args.includes("--name-only") },
      { slug: "ls-tree", name: "its first ls-tree", is: (args: string[]) => args.includes("ls-tree") },
    ];
    type Read = (typeof READS)[number];

    /**
     * That child of the read in the operator's checkout, for the exit's own
     * measure: Land and the handoff list `main`, Deliver the remote's copy of it.
     */
    const childOf =
      (s: Scene, read: Read, exit: "land" | "deliver"): Spawned =>
      (args, cwd) =>
        cwd === s.repo && read.is(args) && args.includes(exit === "land" ? "refs/heads/main" : "refs/remotes/origin/main");

    /** What the Land card's Commit button does to a branch: it gains a file seeding copies in. */
    function carryEnv(s: Scene): void {
      fs.writeFileSync(path.join(s.slot, ".env"), "SECRET=operator\n");
      git(s.slot, "add", ".env");
      git(s.slot, "commit", "-qm", "the run carries .env");
    }

    /**
     * `.env` reaches the branch as `arrival` is spawned, and `planting` is asked
     * of every child after it. `arrival` is a child that does not read the
     * branch's files, so that it racing the commit changes nothing the press
     * answers, and it is spawned after the caller's first read and before its
     * second. Nothing before `arrival` can plant: those reads are the first
     * read's, which find no `.env` and so run no `ls-tree`.
     */
    function carryingEnvAt(s: Scene, arrival: Spawned, planting: Spawned): Spawned {
      let arrived = false;
      return (args, cwd) => {
        if (!arrived) {
          arrived = arrival(args, cwd);
          if (arrived) carryEnv(s);
          return false;
        }
        return planting(args, cwd);
      };
    }
    /** `landState`'s count of the commits each side has, the first child after its seeded-file read. */
    const afterTheCardsRead =
      (s: Scene): Spawned =>
      (args, cwd) =>
        cwd === s.repo && args.includes("rev-list");
    /** `pushAndOpen`'s first read of the remote, the first child after `seededForDeliver`'s. */
    const afterTheRoutesRead =
      (s: Scene): Spawned =>
      (args, cwd) =>
        cwd === s.repo && args.includes("remote");

    for (const read of READS) {
      it(`is the Land card poll's, with the link planted as ${read.name} exits`, async () => {
        const s = scene(`held-card-${read.slug}`);
        carryEnv(s);
        const p = atRepo(s);
        watch = { ...p, atExitOf: childOf(s, read, "land") };

        const state = await land.landState(s.runId);

        assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
        // Not `through` whole, for the reason the first case gives.
        assert.deepEqual(seededReadsThrough(), [], "the seeded-file read ran git through the link");
        assert.equal(state?.seeded?.ok, false, `the card read the branch's files through the link: ${JSON.stringify(state?.seeded)}`);
        assert.match(state?.blocked ?? "", unreadBecauseMoved("landing"));
      });

      it(`is Land's own, with the link planted as ${read.name} exits`, async () => {
        const s = scene(`held-land-${read.slug}`);
        const p = atRepo(s);
        watch = { ...p, atExitOf: carryingEnvAt(s, afterTheCardsRead(s), childOf(s, read, "land")) };
        const mainBefore = git(s.repo, "rev-parse", "main");

        const landed = await land.landRun(s.runId, "merge");

        assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
        assert.deepEqual(through, [], "git ran through the link after the read had begun");
        assert.equal(git(p.target, "rev-parse", "main"), mainBefore, "the copy's main moved");
        assert.equal(landed.ok, false);
        assert.match(landed.ok ? "" : landed.reason, unreadBecauseMoved("landing"));
        assert.equal(landedAt(s.runId), null);
      });

      it(`is the Deliver card's, with the link planted as ${read.name} exits`, async () => {
        const s = scene(`held-delivery-${read.slug}`);
        const p = atRepo(s);
        const state = await land.landState(s.runId);
        carryEnv(s);
        // The card refuses the branch for the file itself before any link, in the
        // sentence a read that worked gives: the one the link must not be mistaken for.
        const unlinked = await land.deliveryState(s.runId, state);
        assert.equal(unlinked.possible, false);
        assert.match(unlinked.reason ?? "", /\.env/);
        assert.doesNotMatch(unlinked.reason ?? "", unreadBecauseMoved("delivering"));
        watch = { ...p, atExitOf: childOf(s, read, "deliver") };

        const delivery = await land.deliveryState(s.runId, state);

        assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
        assert.deepEqual(through, [], "git ran through the link after the read had begun");
        assert.equal(delivery.possible, false, "the card offered Deliver off a repository it did not read");
        assert.match(delivery.reason ?? "", unreadBecauseMoved("delivering"));
      });

      it(`is Deliver's own, with the link planted as ${read.name} exits`, async () => {
        const s = scene(`held-deliver-${read.slug}`);
        const p = atRepo(s);
        watch = { ...p, atExitOf: carryingEnvAt(s, afterTheRoutesRead(s), childOf(s, read, "deliver")) };

        const delivered = await land.deliverRun(s.runId);

        assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
        assert.deepEqual(through, [], "git ran through the link after the read had begun");
        assert.equal(remoteHas(s), false, "the branch was pushed from the link's target");
        assert.deepEqual(opened, []);
        assert.equal(delivered.ok, false);
        assert.match(delivered.ok ? "" : delivered.reason, unreadBecauseMoved("delivering"));
      });
    }

    // Its `log` is the first case of the describe above: the handoff's own ask
    // sits beside the callee's first, so only this one is a window.
    it("is the handoff card's, with the link planted as its first ls-tree exits", async () => {
      const s = scene("held-handoff-ls-tree");
      carryEnv(s);
      const p = atRepo(s);
      watch = { ...p, atExitOf: childOf(s, READS[1], "land") };

      await orchestrator.emitHandoff(s.runId, orchestrator.getRun(s.runId)!, s.slot);

      assert.ok(isPlanted(p), "the link was never planted, so the window was not exercised");
      assert.deepEqual(through, [], "git ran through the link after the read had begun");
      const cards = dbMod
        .db()
        .prepare("SELECT payload FROM run_events WHERE run_id = ? AND kind = 'handoff' ORDER BY id")
        .all(s.runId) as Array<{ payload: string }>;
      assert.equal(cards.length, 1, "the handoff wrote no card");
      const card = JSON.parse(cards[0].payload) as { merge: string | null; mergeBlocked: string | null };
      assert.equal(card.merge, null, "a merge command was offered off a repository that was not read");
      assert.match(card.mergeBlocked ?? "", unreadBecauseMoved("landing"));
    });
  });
});
