import assert from "node:assert/strict";
import { execFileSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, beforeEach } from "node:test";

import { seedScene } from "./deliverSceneTemplate";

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
 * GitHub URL with, and the resolver answered in-process. Its own
 * files, and this their harness, because `config.ts` reads the environment at
 * load and `node --test` runs a file's cases one after another.
 */

for (const key of Object.keys(process.env)) {
  if (/^(GIT_|GH_|GITHUB_)/.test(key)) delete process.env[key];
}

export const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-land-resolver-rechecks-")));
export const ws = path.join(root, "ws");
export const remotes = path.join(root, "remotes");
fs.mkdirSync(ws, { recursive: true });
fs.mkdirSync(remotes);
fs.mkdirSync(path.join(root, "claude", "projects"), { recursive: true });

export const githubRemote = (name: string) => `https://github.com/acme/${name}.git`;
export const PULLS_ENDPOINT = /^https:\/\/api\.github\.com\/repos\/acme\/([^/]+)\/pulls$/;

/** `deliverRun.test.ts`' stand-in: a `git-remote-https` that serves `<remotes>/<name>.git`. */
export function standInTransport(): string {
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
export const config = require("./config") as typeof import("./config");
assert.equal(
  config.DATA_DIR,
  process.env.DATA_DIR,
  "config was already loaded by another test file in this process — refusing to run against the real database",
);
export const land = require("./land") as typeof import("./land");
export const orchestrator = require("./orchestrator") as typeof import("./orchestrator");
export const dbMod = require("./db") as typeof import("./db");
export const settings = require("./settings") as typeof import("./settings");

export const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/**
 * Where a link goes, what it points at, and where the real directory was moved to.
 * With `outside`, the target is not a copy of the directory but a directory that
 * holds only a copy of its `.git` file and a `precious.txt`: all git asks of a
 * registered checkout before `worktree remove --force` empties it.
 */
export interface Plant {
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
export function plant(p: Plant): void {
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

export const isPlanted = (p: Plant) => fs.lstatSync(p.link, { throwIfNoEntry: false })?.isSymbolicLink() === true;

/**
 * What the current case plants, and when: at the exit of the `exits`th git
 * child `atExitOf` matched, the first unless said, so that a window after two
 * children awaited together opens once both have exited. `planted` runs once
 * the link is there, before the call the child belongs to returns.
 */
export type Watch = Plant & {
  atExitOf?: (args: string[], cwd: string) => boolean;
  exits?: number;
  planted?: () => void;
  inResolver?: boolean;
};
/**
 * Where a file's cases keep what they are watching for: each file declares its
 * own `let watch` and points this at it, since an imported binding cannot be
 * assigned to and the cases assign `watch` as they set the window up.
 */
export const watching: { current: () => Watch | null } = { current: () => null };
/** How many children `watch.atExitOf` matched have exited. */
export let matchedExits = 0;
/** Every git child spawned in or naming the link or its target once the link was there. */
export let through: string[] = [];
/** The cwd of every resolver spawned. */
export let resolvers: string[] = [];

export const childProcess = require("node:child_process") as Record<string, unknown>;
const realSpawn = childProcess.spawn as (...args: unknown[]) => ChildProcess;

/** A child that prints `lines` and exits with `code` on the next turn of the loop. */
export function fakeChild(lines: string[], code: number): ChildProcess {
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
export function resolverChild(cwd: string): ChildProcess {
  const watch = watching.current();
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
  const w = watching.current();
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

export let opened: string[] = [];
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
  matchedExits = 0;
  through = [];
  resolvers = [];
  opened = [];
});

export interface Scene {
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
export function scene(
  name: string,
  opts: { conflicting?: boolean; markerless?: boolean; slotGone?: boolean } = {},
): Scene {
  const repo = path.join(ws, name);
  const remote = path.join(remotes, `${name}.git`);
  // Copied from the one template this file builds, the way `deliverRun.test.ts`
  // and its family take theirs: the init, add, commit and rev-parse of a scene
  // built in place, and the bare repository's init, were most of the git
  // children a scene spent, and there are close to fifty of these across the
  // three files. What the copy cannot carry is the scene's own history, which is
  // all of it below this line.
  const base = seedScene(root, git, repo, remote, opts.markerless ? { "gone.txt": "base\n" } : {});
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
export const atRepo = (s: Scene): Plant => ({
  link: s.repo,
  target: `${s.repo}-copy`,
  aside: `${s.repo}-aside`,
});

/** A link at the run's slot, to a copy of it inside the mount and outside the store. */
export const atSlot = (s: Scene): Plant => ({
  link: s.slot,
  target: path.join(ws, `${path.basename(s.slot)}-copy`),
  aside: path.join(ws, `${path.basename(s.slot)}-aside`),
});

/**
 * A link at the `<slug>-resolve-<id8>` checkout a resolution makes when the
 * run's slot is gone, to a copy inside the mount and outside the store.
 */
export function atAux(s: Scene): Plant {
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
export function atAuxToOutside(s: Scene): Plant {
  const aux = atAux(s);
  return { ...aux, target: path.join(root, `outside-${path.basename(aux.link)}`), outside: true };
}

/**
 * The first probe step `git()` spawns in `cwd` once `after` has been spawned:
 * the read that opens the filter probe of the next content call there, and so
 * the first child between the caller's last ask and that call.
 */
export function theFirstProbeStepIn(cwd: string, after: (args: string[], cwd: string) => boolean) {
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
export function plantingCommand(p: Plant): string {
  // A shell script and not a node one: the verify command is spawned without a
  // shell, and a node start costs more than the plant it makes.
  const script = path.join(root, "plant.sh");
  fs.writeFileSync(
    script,
    ['set -e', 'cp -R -P "$1" "$2"', 'mv "$1" "$3"', 'ln -s "$2" "$1"', ""].join("\n"),
  );
  return `sh ${script} ${p.link} ${p.target} ${p.aside}`;
}

export function landedAt(runId: string): number | null {
  const row = dbMod.db().prepare("SELECT landed_at FROM runs WHERE id = ?").get(runId) as {
    landed_at: number | null;
  };
  return row.landed_at;
}

export function remoteHas(s: Scene): boolean {
  return git(s.remote, "for-each-ref", "--format=%(refname)").split("\n").includes(`refs/heads/${s.branch}`);
}

/** The second `rev-parse -q --verify MERGE_HEAD` in the folder: `mergeIntoCheckout`'s `checkoutStateOf`, after `landState`'s. */
export function secondMergeHeadReadIn(folder: string): (args: string[], cwd: string) => boolean {
  let seen = 0;
  return (args, cwd) => cwd === folder && args.includes("MERGE_HEAD") && ++seen === 2;
}

export const configOf = (repo: string) => fs.readFileSync(path.join(repo, ".git", "config"), "utf8");

/** The resolution's `run_reviews` row once it has settled, or null when none was written. */
export async function settled(runId: string): Promise<{ status: string; error: string | null } | null> {
  const read = () =>
    dbMod.db().prepare("SELECT status, error FROM run_reviews WHERE run_id = ? AND kind = 'resolve'").get(runId) as
      | { status: string; error: string | null }
      | undefined;
  for (let i = 0; i < 1000 && read()?.status === "running"; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return read() ?? null;
}

/** The tip read `startResolution` takes after `resolveCheckout`, whose status read in the slot comes first. */
export const theTipReadAfterTheCheckout = (s: Scene) => {
  let slotRead = false;
  return (args: string[], cwd: string) => {
    slotRead ||= cwd === s.slot && args.includes("status");
    return slotRead && cwd === s.repo && args.includes(`refs/heads/${s.branch}`);
  };
};

