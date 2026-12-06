import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

/**
 * Covers what `allocateSlotPath` asks of git's worktree registry before it
 * hands a slot out, and only that.
 *
 * The fault is the 2026-12-06 RbbOverlays night: eight review-fix runs failed
 * at setup with git's "already checked out" or "already exists", because every
 * checkout git still holds keeps its registration, and neither SQLite nor the
 * slot probes (`slotIsDirty`, `foreignSlotOwner`) see it. `git worktree add`
 * refuses a directory it already holds *before* it reads the branch — so a
 * slot handed out with a registration fails the run at setup whatever branch
 * the admission meant to put there, deterministically, on every retry, because
 * a failed add leaves the branch behind and the next admission is handed the
 * same slot again (`uf-local-bench-winnow`'s two are the same fault with the
 * other half of git's sentence). The walk now reads `git worktree list
 * --porcelain` once per admission, lazily, and skips a registered slot — the
 * one exception being the predecessor's own, whose registration *is* the
 * hand-over and which `ensureWorktree` adopts.
 *
 * It is a unit of the walk rather than of `createRun` because the question is
 * about the slot the walk *returns*, and driving it through admission would
 * make every case pay for the whole door. `slotProbes.test.ts` keeps the count
 * side of the same walk; this file is the decision side.
 */

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-slot-held-")));
const ws = path.join(tmp, "ws");
const store = path.join(ws, ".uf-worktrees");
fs.mkdirSync(store, { recursive: true });
fs.mkdirSync(path.join(tmp, "claude", "projects"), { recursive: true });

process.env.WORKSPACE_ROOTS = `Main=${ws}`;
process.env.DATA_DIR = path.join(tmp, "data");
process.env.CLAUDE_HOME = path.join(tmp, "claude");
// `planUsage` looks for an OAuth token here, and a unit test must not send a
// request on the operator's own credential.
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, "claude");
// A path that cannot be executed, so a run that got past setup is a failed
// test rather than a billed one.
process.env.CLAUDE_BIN = path.join(tmp, "no-such-claude");

// `require`, not `import`: imports are hoisted above the environment above, and
// these modules read `WORKSPACE_ROOTS` and `DATA_DIR` once at load.
const config = require("./config") as typeof import("./config");
assert.equal(
  config.DATA_DIR,
  process.env.DATA_DIR,
  "config was already loaded by another test file in this process — refusing to run against the real database",
);

const { allocateSlotPath, forgetSlotVerdict, worktreeSlug } = require("./orchestrator") as typeof import("./orchestrator");

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** git for the fixture, with an identity of its own so a commit cannot refuse. */
function fixtureGit(cwd: string, args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.email=test@example.invalid", "-c", "user.name=Test", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

/**
 * A committed repository and the path of its first slot, as
 * `slotLeafLink.test.ts`'s fixture is — this file's own copy because the two
 * files run in separate processes and share nothing but the mount layout.
 */
function makeRepo(name: string): { repo: string; slot1: string } {
  const repo = path.join(ws, name);
  fs.mkdirSync(repo, { recursive: true });
  fixtureGit(repo, ["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(repo, "README.md"), "seed\n");
  fixtureGit(repo, ["add", "-A"]);
  fixtureGit(repo, ["commit", "-q", "-m", "seed"]);
  return { repo, slot1: path.join(store, `${worktreeSlug(name)}-1`) };
}

/** A real, clean, registered checkout at `slot` on `branch`. */
function registerSlot(repo: string, slot: string, branch: string): void {
  fixtureGit(repo, ["worktree", "add", "-q", "-b", branch, slot, "HEAD"]);
}

const fresh = { exemptSlot: null };

describe("a slot git still holds", () => {
  it("is never handed to a fresh run, whatever branch it holds", () => {
    const { repo, slot1 } = makeRepo("fresh-skips");
    registerSlot(repo, slot1, "uf/fresh-skips-1-deadbeef");

    const allocation = allocateSlotPath(repo, fresh);
    assert.notEqual(allocation.slot, null, "the walk should have found a free slot");
    assert.notEqual(
      allocation.slot,
      slot1,
      "a slot git holds was handed out; `worktree add` refuses the registration before it reads the branch",
    );
    assert.equal(
      allocation.slot,
      slot1.replace(/-1$/, "-2"),
      "the next number is the answer, not a refusal",
    );
  });

  it("is never handed to a fresh run when it holds a branch no run of this app minted", () => {
    const { repo, slot1 } = makeRepo("foreign-skips");
    registerSlot(repo, slot1, "operator-own-branch");

    const allocation = allocateSlotPath(repo, fresh);
    assert.notEqual(allocation.slot, null);
    assert.notEqual(allocation.slot, slot1, "git holds the directory; `worktree add` refuses it for any branch");
  });

  it("is handed to the continuation whose hand-over it is — the adoption case", () => {
    const { repo, slot1 } = makeRepo("cont-adopts");
    registerSlot(repo, slot1, "uf/cont-adopts-2-ccccdddd");

    const allocation = allocateSlotPath(repo, { exemptSlot: slot1 });
    assert.equal(
      allocation.slot,
      slot1,
      "a continuation offered the predecessor's own checkout must get it back, or the chain forks onto a second slot",
    );
  });

  it("is still skipped for a continuation whose hand-over is another slot", () => {
    const { repo, slot1 } = makeRepo("cont-skips");
    registerSlot(repo, slot1, "uf/cont-skips-1-aaaabbbb");

    const allocation = allocateSlotPath(repo, { exemptSlot: path.join(store, `${worktreeSlug("cont-skips")}-2`) });
    assert.notEqual(allocation.slot, null);
    assert.notEqual(allocation.slot, slot1);
  });

  it("remembers the verdict, and the operator's door clears it", () => {
    const { repo, slot1 } = makeRepo("memo");
    registerSlot(repo, slot1, "uf/memo-1-deadbeef");

    const first = allocateSlotPath(repo, fresh);
    assert.notEqual(first.slot, slot1);

    // The memo is what keeps the skip from costing a listing per admission.
    const second = allocateSlotPath(repo, fresh);
    assert.notEqual(second.slot, slot1);
    assert.equal(second.slot, first.slot);

    // And the branch that is gone must not stay skipped for the memo's
    // lifetime: the two doors that free a slot say so through
    // `forgetSlotVerdict`.
    forgetSlotVerdict(slot1);
    fixtureGit(repo, ["worktree", "remove", "--force", slot1]);
    fixtureGit(repo, ["branch", "-D", "uf/memo-1-deadbeef"]);
    const third = allocateSlotPath(repo, fresh);
    assert.equal(third.slot, slot1, "a freed slot should be handed out again once the memo is cleared");
  });
});
