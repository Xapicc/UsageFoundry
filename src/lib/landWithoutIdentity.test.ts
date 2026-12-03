import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

/**
 * What a land does in a repository git has no identity for (audit L56).
 *
 * The commits a land makes are written under the operator's own identity —
 * whatever git resolves for the repository — and never under one this app
 * names, so a machine with none cannot squash or make a merge commit. That is
 * the design (`missingIdentityLine` says why); what is pinned here is that the
 * refusal says so and leaves the checkout as it was, that a fast-forward, which
 * makes no commit, still lands, and that a land in a repository that does set
 * one commits under it rather than under anything of this app's. Before this,
 * the refusal read "Committer identity unknown" and nothing more.
 *
 * The process has no global or system git config and an empty HOME, so the
 * only identity in reach is one a case sets. `user.useConfigOnly` stops git
 * guessing one from the host's name, which it does wherever the hostname
 * carries a domain, so the refusal does not depend on the machine. Its own
 * file because `config.ts` binds `DATA_DIR` at import.
 */

let land: typeof import("./land");
let dbMod: typeof import("./db");
let orchestrator: typeof import("./orchestrator");
let root: string;

const MOUNT_DIR = "land-without-identity-mount";

/** For this file's own fixture commits: the identity is the test's, not the operator's. */
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.com",
      GIT_COMMITTER_NAME: "fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.com",
    },
  });

before(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-land-without-identity-")));
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("GIT_CONFIG") || /^GIT_(AUTHOR|COMMITTER)_/.test(key) || key === "EMAIL") {
      delete process.env[key];
    }
  }
  process.env.HOME = path.join(root, "home");
  fs.mkdirSync(process.env.HOME);
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_CONFIG_COUNT = "1";
  process.env.GIT_CONFIG_KEY_0 = "user.useConfigOnly";
  process.env.GIT_CONFIG_VALUE_0 = "true";

  process.env.DATA_DIR = path.join(root, "data");
  process.env.CLAUDE_HOME = path.join(root, "claude");
  process.env.WORKSPACE_ROOT = path.join(root, MOUNT_DIR);
  process.env.WORKSPACE_ROOTS = "";
  process.env.CLAUDE_BIN = path.join(root, "no-such-claude");
  fs.mkdirSync(path.join(root, MOUNT_DIR), { recursive: true });

  const config = await import("./config");
  assert.equal(
    config.DATA_DIR,
    process.env.DATA_DIR,
    "config was already loaded by another test file in this process — refusing " +
      "to run against the real database",
  );
  dbMod = await import("./db");
  land = await import("./land");
  orchestrator = await import("./orchestrator");
});

after(() => {
  const open = (globalThis as { __ufDb?: { close(): void } }).__ufDb;
  open?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  dbMod.db().prepare("DELETE FROM runs").run();
});

/**
 * A finished run whose branch adds `work.txt` to `main`, and the operator's
 * checkout on `main`, clean. With `targetMoves`, `main` has a commit of its own
 * since the branch was cut, so the land cannot be a fast-forward.
 */
function finishedRun(name: string, targetMoves: boolean): { id: string; repo: string } {
  const repo = path.join(root, MOUNT_DIR, name);
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "base.txt"), "base\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const base = git(repo, "rev-parse", "main").trim();

  const branch = `uf/${name}`;
  const slot = path.join(orchestrator.worktreeStore(repo)!, `${orchestrator.repoSlug(repo)}-1`);
  git(repo, "worktree", "add", "-q", "-b", branch, slot);
  fs.writeFileSync(path.join(slot, "work.txt"), "the run's work\n");
  git(slot, "add", "work.txt");
  git(slot, "commit", "-q", "-m", "the run's work");
  if (targetMoves) {
    fs.writeFileSync(path.join(repo, "later.txt"), "main moved on\n");
    git(repo, "add", "later.txt");
    git(repo, "commit", "-q", "-m", "main moves on");
  }

  const id = `${name}-run`;
  dbMod
    .db()
    .prepare(
      `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations,
                         created_at, finished_at, isolation, repo_root, worktree_path,
                         worktree_branch, worktree_base, worktree_base_branch)
       VALUES (?, ?, 'do the thing', 'completed', '{}', 1, 1, ?, ?, 'worktree', ?, ?, ?, ?, 'main')`,
    )
    .run(id, repo, Date.now(), Date.now(), repo, slot, branch, base);
  return { id, repo };
}

describe("a land in a repository git has no identity for", () => {
  for (const strategy of ["squash", "merge"] as const) {
    it(`refuses a ${strategy}, saying which identity to set, and leaves the checkout as it was`, async () => {
      const { id, repo } = finishedRun(`no-identity-${strategy}`, true);
      const head = git(repo, "rev-parse", "HEAD").trim();

      const landed = await land.landRun(id, strategy);

      assert.equal(landed.ok, false, `a ${strategy} landed with no identity to commit under`);
      // Before the fix: "git refused the merge, and your checkout is as it
      // was: Committer identity unknown".
      assert.match(landed.reason, /user\.name and user\.email/);
      assert.match(landed.reason, /never makes one up/);
      assert.match(landed.reason, /your checkout is as it was/);
      assert.equal(git(repo, "rev-parse", "HEAD").trim(), head, "the target moved");
      assert.equal(git(repo, "status", "--porcelain").trim(), "", "the checkout was left dirty");
      assert.equal(fs.existsSync(path.join(repo, "work.txt")), false, "the run's work reached the checkout");
    });
  }

  it("still lands a fast-forward, which makes no commit", async () => {
    const { id, repo } = finishedRun("no-identity-fast-forward", false);

    const landed = await land.landRun(id, "merge");

    assert.equal(landed.ok, true, landed.ok ? "" : landed.reason);
    assert.equal(fs.readFileSync(path.join(repo, "work.txt"), "utf8"), "the run's work\n");
  });

  it("commits under the identity the repository sets once it sets one, and no other", async () => {
    const { id, repo } = finishedRun("repository-identity", true);
    git(repo, "config", "user.name", "The Operator");
    git(repo, "config", "user.email", "operator@example.com");

    const landed = await land.landRun(id, "squash");

    assert.equal(landed.ok, true, landed.ok ? "" : landed.reason);
    assert.equal(
      git(repo, "log", "-1", "--format=%an <%ae>|%cn <%ce>", "HEAD").trim(),
      "The Operator <operator@example.com>|The Operator <operator@example.com>",
    );
  });
});
