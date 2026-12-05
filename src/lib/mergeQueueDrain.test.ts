import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { assertEntered, shortenSleep, type ShortenedSleep } from "./timerHarness";

import type Database from "better-sqlite3";

/**
 * That the worker always answers the row it took, and only that.
 *
 * `setStatus` is reachable from `drainRepo` and from nowhere else: `cancelBatch`
 * and `cancelQueuedFor` write `cancelled` over a `queued` row and record a request
 * against one the worker has taken, and `reconcileMergeQueueOnBoot` needs a
 * restart. So this loop is the only thing in the process that can move a row off
 * `landing` or `resolving`, and a throw escaping it stranded that row
 * for the life of the container — while `queuedRunIds` went on counting the run
 * as queued, so `enqueue` refused it by name and the operator's only retry was
 * the manual Land button, which worked, on a branch whose queue row still said
 * `landing`. Nothing crashes: Next's own `unhandledRejection` handler logs the
 * rejection and the server keeps serving the frozen panel.
 *
 * It earns a database and a real repository for the reason the parked sweeper's
 * writes do — no pure function reaches the transition, and a second copy of the
 * loop in a test would be the copy that stayed right.
 *
 * The failure is provoked where it does the most damage and where it is a real
 * shape rather than an invented one: a database error on the `land` event
 * `landRun` emits **after** it has merged into the operator's checkout and
 * written `runs.landed_at` (`land.ts`). The merge is on disk and has
 * succeeded; only this app's own bookkeeping broke. That is what the row has to
 * be honest about, and it is why the answer is `failed` with "it is not known
 * whether the merge went through" rather than a retry. The trigger stands in for
 * the reachable causes — `SQLITE_BUSY` or `IOERR` on any of the four statements
 * that path runs, and, before `git()` was made total, an `EMFILE` rejection out
 * of any of a dozen git children.
 *
 * Its own file for `mergeQueueOrder.test.ts`'s reason: `config.ts` reads
 * `DATA_DIR` at module load, so a file that imports `./mergeQueue` statically
 * would bind the path to the repository's own `.data` directory, which on a
 * developer's machine is the real one.
 */

let mergeQueue: typeof import("./mergeQueue");
let land: typeof import("./land");
let dbMod: typeof import("./db");
let orchestrator: typeof import("./orchestrator");
let workflows: typeof import("./workflows");
let root: string;
let repo: string;
/** A second repository, so a second worker can be mid-land beside the first. */
let otherRepo: string;
/** One line per `claude` the app spawned, naming the directory it ran in. */
let spawned: string;
/**
 * Where a case holds the app's own git at one subcommand. A file named `merge`,
 * `status` or `remote` here makes that call write `<name>.started` and wait for
 * `<name>.release` before it runs.
 */
let holds: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });

let heldPoll: ShortenedSleep;
let resolvePoll: ShortenedSleep;

before(async () => {
  // The worker's two looks (`HELD_POLL_MS`, one second behind a held checkout,
  // and `RESOLVE_POLL_MS`, two on a running resolution) are what most of this
  // file's time was; the cases wait on the row they are about, so a look every
  // 20 ms costs them nothing.
  heldPoll = shortenSleep({ ms: 1_000, calledBy: "waitForCheckout" });
  resolvePoll = shortenSleep({ ms: 2_000, calledBy: "resolveWithClaude" });
  // `realpathSync` around the temp root, which eight sibling test files already
  // do and this one did not. On macOS `os.tmpdir()` is `/var/folders/…`, a
  // symlink to `/private/var/folders/…`, and `resolveInMount` checks
  // containment on the resolved path *and again* after `realpathSync` —
  // `security.md` says both are load-bearing. So a mount registered at the
  // unresolved path refuses its own checkout, and all three tests in this file
  // failed off Linux with "This run's repository is no longer inside a
  // workspace mount." A fixture bug, not a landing bug: the assertion it broke
  // is the one proving a clean branch lands.
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-merge-drain-")));
  // What this app commits — a land's squash or merge, a resolution's merge —
  // carries the operator's own identity and never one it names
  // (`missingIdentityLine`), so the suite supplies one rather than borrowing
  // the machine's, which may have none (audit L56).
  Object.assign(process.env, {
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  });
  process.env.DATA_DIR = path.join(root, "data");
  process.env.CLAUDE_HOME = path.join(root, "claude");
  // `planUsage` looks for an OAuth token here, and a unit test must not send a
  // request on the operator's own credential — which one that reaches a
  // resolution's door would, with this unset.
  process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude");
  fs.mkdirSync(path.join(root, "claude", "projects"), { recursive: true });
  // Nothing here should be resolved, so nothing here should reach a spawn. A
  // stand-in rather than a missing binary, so that a regression which gets that
  // far is a line in `spawned` a case can assert on — and is still not billed.
  // It reports what a resolution costs and resolves nothing, so a resolution
  // that does start is rolled back by its own `after`.
  spawned = path.join(root, "claude-spawned");
  const stub = path.join(root, "claude-stub.js");
  fs.writeFileSync(
    stub,
    `#!/usr/bin/env node
require("node:fs").appendFileSync(${JSON.stringify(spawned)}, process.cwd() + "\\n");
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "left it", total_cost_usd: 0.37 }) + "\\n");
`,
    { mode: 0o755 },
  );
  process.env.CLAUDE_BIN = stub;
  process.env.WORKSPACE_ROOTS = path.join(root, "ws");
  fs.mkdirSync(path.join(root, "ws"), { recursive: true });

  // The app's git, able to be held at one step long enough for a shutdown to
  // begin inside it, and a pass-through for every call no case holds. The real
  // binary by absolute path, because `gitEnv()` decides what the child's PATH
  // is. The wait gives up after twenty seconds so a failed case cannot keep the
  // runner alive behind a child nobody will release.
  holds = path.join(root, "holds");
  fs.mkdirSync(holds);
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const gitStub = path.join(root, "git");
  fs.writeFileSync(
    gitStub,
    [
      "#!/bin/sh",
      'for arg in "$@"; do',
      '  case "$arg" in',
      "    merge|status|remote)",
      `      if [ -e '${holds}'/"$arg" ]; then`,
      `        : > '${holds}'/"$arg".started`,
      "        i=0",
      `        while [ ! -e '${holds}'/"$arg".release ] && [ $i -lt 200 ]; do`,
      "          sleep 0.1; i=$((i + 1))",
      "        done",
      "      fi",
      "      break ;;",
      "  esac",
      "done",
      `exec '${realGit}' "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  process.env.GIT_BIN = gitStub;

  const config = await import("./config");
  assert.equal(
    config.DATA_DIR,
    process.env.DATA_DIR,
    "config was already loaded by another test file in this process — refusing " +
      "to run against the real database",
  );

  repo = path.join(root, "ws", "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "first");

  otherRepo = path.join(root, "ws", "other");
  fs.mkdirSync(otherRepo);
  git(otherRepo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(otherRepo, "a.txt"), "one\n");
  git(otherRepo, "add", "-A");
  git(otherRepo, "commit", "-q", "-m", "first");

  mergeQueue = await import("./mergeQueue");
  land = await import("./land");
  dbMod = await import("./db");
  orchestrator = await import("./orchestrator");
  workflows = await import("./workflows");
});

after(() => {
  heldPoll.restore();
  resolvePoll.restore();
  const open = (globalThis as { __ufDb?: Database.Database }).__ufDb;
  open?.close();
  fs.rmSync(root, { recursive: true, force: true });
});
after(() => {
  assertEntered(heldPoll, "mergeQueue.ts's waitForCheckout (HELD_POLL_MS, 1 s)");
  assertEntered(resolvePoll, "mergeQueue.ts's resolveWithClaude (RESOLVE_POLL_MS, 2 s)");
});

/**
 * Break the `land` event `landRun` emits once the merge is already committed.
 *
 * Narrow on purpose: everything up to and including the merge is real, and what
 * fails is one statement inside `emit()`, which is the shape a `SQLITE_BUSY`
 * takes. Returns the undo.
 */
function breakLandEvent(): () => void {
  dbMod
    .db()
    .prepare(
      `CREATE TRIGGER uf_test_break_land BEFORE INSERT ON run_events
         WHEN NEW.kind = 'land'
         BEGIN SELECT RAISE(ABORT, 'the disk went away'); END`,
    )
    .run();
  return () => {
    dbMod.db().prepare("DROP TRIGGER uf_test_break_land").run();
  };
}

/** A completed isolated run whose branch is one commit ahead of `from`, `main` unless told. */
function makeRun(id: string, file: string, repoRoot = repo, from = "main"): string {
  const branch = `uf/repo-${id}`;
  git(repoRoot, "checkout", "-q", "-b", branch, from);
  fs.writeFileSync(path.join(repoRoot, file), `${file}\n`);
  git(repoRoot, "add", "-A");
  git(repoRoot, "commit", "-q", "-m", `work ${id}`);
  const base = git(repoRoot, "rev-parse", "main").trim();
  git(repoRoot, "checkout", "-q", "main");

  dbMod
    .db()
    .prepare(
      `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations,
                         created_at, isolation, repo_root, worktree_branch, worktree_base,
                         worktree_base_branch)
       VALUES (?, ?, 'task', 'completed', '{}', 1, 1, ?, 'worktree', ?, ?, ?, 'main')`,
    )
    .run(id, repoRoot, Date.now(), repoRoot, branch, base);
  return branch;
}

/**
 * A completed run carrying `of`'s branch on with one commit of its own — or
 * none, when `file` is null — the way `continueBranch` leaves it: the same
 * ref, the chain's base, and `continues_run` naming the link before it.
 */
function continueRun(id: string, of: string, file: string | null): void {
  const { worktree_branch: branch, worktree_base: base } = dbMod
    .db()
    .prepare("SELECT worktree_branch, worktree_base FROM runs WHERE id = ?")
    .get(of) as { worktree_branch: string; worktree_base: string };
  if (file !== null) {
    git(repo, "checkout", "-q", branch);
    fs.writeFileSync(path.join(repo, file), `${file}\n`);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", `work ${id}`);
    git(repo, "checkout", "-q", "main");
  }

  dbMod
    .db()
    .prepare(
      `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations,
                         created_at, isolation, repo_root, worktree_branch, worktree_base,
                         worktree_base_branch, continues_run)
       VALUES (?, ?, 'task', 'completed', '{}', 1, 1, ?, 'worktree', ?, ?, ?, 'main', ?)`,
    )
    .run(id, repo, Date.now() + 1, repo, branch, base, of);
}

/** Wait for the worker to owe the batch nothing, or give up and report. */
async function settle(batchId: string, ms = 30_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const rows = mergeQueue.batchRows(batchId);
    if (rows.length > 0 && !rows.some((r) => mergeQueue.isQueueActive(r.status))) {
      return rows;
    }
    if (Date.now() > deadline) return rows;
    await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * Wait until the head row says what it waits on, then until the worker has
 * looked again twice and gone back to waiting, and answer the rows as they
 * are. Both conditions are events rather than stretches of the clock, so a
 * starved machine only makes them take longer; the looks after the message are
 * what a worker that went on to fail or land the rows would have used.
 */
async function settleWaiting(batchId: string, waiting: RegExp) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const rows = mergeQueue.batchRows(batchId);
    if (waiting.test(rows[0]?.message ?? "") || rows.some((r) => !mergeQueue.isQueueActive(r.status))) break;
    if (Date.now() > deadline) return rows;
    await new Promise((r) => setTimeout(r, 10));
  }
  const seen = heldPoll.entered;
  while (heldPoll.entered < seen + 2 && mergeQueue.isWorking() && Date.now() <= deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  return mergeQueue.batchRows(batchId);
}

describe("the merge worker", () => {
  it("lands a clean branch and says so on the row", async () => {
    makeRun("aaaaaaaa", "b.txt");
    const queued = mergeQueue.enqueue(["aaaaaaaa"], {
      strategy: "merge",
      autoResolve: false,
    });
    assert.ok(queued.ok, JSON.stringify(queued));

    const rows = await settle(queued.batchId);
    assert.equal(rows[0].status, "landed", rows[0].message ?? "");
  });

  it("answers the row it was on when this server itself breaks", async () => {
    makeRun("bbbbbbbb", "c.txt");
    makeRun("cccccccc", "d.txt");
    const undo = breakLandEvent();

    try {
      const queued = mergeQueue.enqueue(["bbbbbbbb", "cccccccc"], {
        strategy: "merge",
        autoResolve: false,
      });
      assert.ok(queued.ok, JSON.stringify(queued));

      const rows = await settle(queued.batchId, 10_000);

      // The row it was holding. `landing` here is the whole defect: nothing in
      // the process can move it afterwards, `enqueue` refuses the run by name
      // for as long as it stands, and the panel shows it in flight for ever.
      assert.equal(rows[0].status, "failed", `left on ${rows[0].status}`);
      assert.match(rows[0].message ?? "", /not known whether the merge went through/);

      // And the branch behind it, which must not be left waiting on a loop that
      // has gone. `skipped` for the same reason a dirty checkout skips the rest:
      // this fault will meet it identically, and each attempt is another merge
      // into a directory a person owns.
      assert.equal(rows[1].status, "skipped", `left on ${rows[1].status}`);
    } finally {
      undo();
    }
  });

  it("takes the next branch after that, rather than waiting for a restart", async () => {
    // A drain that answered a broken row still reaches its own tail and hands
    // the queue on. Before the row-level catch the throw went past the loop
    // entirely, so the `startWorker()` after it never ran and every repository
    // the `MAX_MERGE_WORKERS` cap was holding back waited for the next enqueue
    // — which, for the runs in the stranded rows, `enqueue` refused by name.
    makeRun("dddddddd", "e.txt");
    const queued = mergeQueue.enqueue(["dddddddd"], {
      strategy: "merge",
      autoResolve: false,
    });
    assert.ok(queued.ok, JSON.stringify(queued));

    const rows = await settle(queued.batchId);
    assert.equal(rows[0].status, "landed", rows[0].message ?? "");
  });

  it("records a branch already on its target at its turn as already landed, not failed", async () => {
    // The second row's commit is under the first row's branch, so landing the
    // first puts the second on `main` before its turn: the shape of a chain
    // link whose successor landed first, or of a branch merged by hand. It was
    // failed, and a workflow merge block over the batch failed with it.
    const inner = makeRun("hhhhhhhh", "i.txt");
    makeRun("iiiiiiii", "j.txt", repo, inner);
    const queued = mergeQueue.enqueue(["iiiiiiii", "hhhhhhhh"], {
      strategy: "merge",
      autoResolve: false,
    });
    assert.ok(queued.ok, JSON.stringify(queued));

    const rows = await settle(queued.batchId);
    assert.equal(rows[0].status, "landed", rows[0].message ?? "");
    assert.equal(rows[1].status, "already-landed", rows[1].message ?? "");
    assert.match(rows[1].message ?? "", /Already in main/);

    // Read back the way the merge block reads its own batch.
    const outcomes = rows.map((row) => workflows.queuedBranchOutcome(row, row.run_id));
    assert.deepEqual(
      outcomes.filter((o) => o.result === "failed"),
      [],
      "a merge block over this batch records a failed landing",
    );
    assert.equal(workflows.mergeBlockOutcome(outcomes).ok, true);
  });

  // Two links of one `continueBranch` chain in one batch, which a workflow
  // merge block wired to both ends of the link queues. Only the later link may
  // land the branch, so the earlier one was failed with the owner refusal —
  // ahead of the owner because nothing had landed yet, and behind it under a
  // squash because `landed_tip` is written on the owner alone — and the block
  // counted a failed landing over work that reached its target.
  for (const [n, order, strategy] of [
    [1, "first link first", "merge"],
    [2, "owner first", "merge"],
    [3, "first link first", "squash"],
    [4, "owner first", "squash"],
  ] as const) {
    it(`lands a two-link chain once and fails neither link (${order}, ${strategy})`, async () => {
      const first = `chain${n}a0`;
      const owner = `chain${n}b0`;
      const branch = makeRun(first, `chain${n}-a.txt`);
      continueRun(owner, first, `chain${n}-b.txt`);

      const queued = mergeQueue.enqueue(
        order === "first link first" ? [first, owner] : [owner, first],
        { strategy, autoResolve: false },
      );
      assert.ok(queued.ok, JSON.stringify(queued));

      const rows = await settle(queued.batchId);
      assert.deepEqual(
        rows.filter((r) => r.status === "failed").map((r) => `${r.run_id}: ${r.message}`),
        [],
        "a link was failed for a branch its owner landed",
      );
      assert.deepEqual(
        rows.filter((r) => r.status === "landed").map((r) => r.run_id),
        [owner],
        "the branch was not landed exactly once, by the run that owns it",
      );
      // Both links' work is on the target, whichever strategy took it there.
      assert.equal(git(repo, "show", `main:chain${n}-a.txt`), `chain${n}-a.txt\n`);
      assert.equal(git(repo, "show", `main:chain${n}-b.txt`), `chain${n}-b.txt\n`);
      if (strategy === "merge") {
        git(repo, "merge-base", "--is-ancestor", branch, "main");
      }

      const outcomes = rows.map((row) => workflows.queuedBranchOutcome(row, row.run_id));
      assert.equal(
        workflows.mergeBlockOutcome(outcomes).ok,
        true,
        "a merge block over this batch records a failed landing",
      );
    });
  }

  // The same pair a batch apart, which `enqueue`'s same-batch drop cannot see:
  // the owner squash-lands in one batch and the first link is queued alone in
  // the next, as a POST naming it does. `landed_tip` is on the owner alone, so
  // a link reading only its own read the branch as never landed and was failed
  // with the owner refusal, over work that is on the target.
  it("records a link queued after its owner squash-landed as already landed, not failed", async () => {
    const first = "chain5a0";
    const owner = "chain5b0";
    makeRun(first, "chain5-a.txt");
    continueRun(owner, first, "chain5-b.txt");

    const landing = mergeQueue.enqueue([owner], { strategy: "squash", autoResolve: false });
    assert.ok(landing.ok, JSON.stringify(landing));
    const [landed] = await settle(landing.batchId);
    assert.equal(landed.status, "landed", landed.message ?? "");

    const queued = mergeQueue.enqueue([first], { strategy: "squash", autoResolve: false });
    assert.ok(queued.ok, JSON.stringify(queued));
    const rows = await settle(queued.batchId);
    assert.equal(rows[0].status, "already-landed", rows[0].message ?? "");
    assert.match(rows[0].message ?? "", /Already squashed into main/);

    const outcomes = rows.map((row) => workflows.queuedBranchOutcome(row, row.run_id));
    assert.equal(
      workflows.mergeBlockOutcome(outcomes).ok,
      true,
      "a merge block over this batch records a failed landing",
    );
  });

  // The other side of that reading: a link that put nothing on a branch an
  // earlier link squash-landed is the branch's owner now, and the tip is the
  // one that landed. Read per run, it was offered for landing again — on its
  // Land card, on the branches page and by the queue — which squashes the same
  // change into the target a second time.
  it("does not offer a branch an earlier link squash-landed for landing again", async () => {
    const first = "chain6a0";
    const owner = "chain6b0";
    makeRun(first, "chain6-a.txt");

    const landing = mergeQueue.enqueue([first], { strategy: "squash", autoResolve: false });
    assert.ok(landing.ok, JSON.stringify(landing));
    const [landed] = await settle(landing.batchId);
    assert.equal(landed.status, "landed", landed.message ?? "");

    continueRun(owner, first, null);

    const state = await land.landState(owner);
    assert.ok(state, "the owner has no land state");
    assert.equal(state.landedUnchanged, true, `offered for landing, blocked: ${state.blocked}`);
    assert.match(state.blocked ?? "", /Already squashed into main/);

    const inventory = await land.branchInventory();
    const row = inventory.branches.find((b) => b.runId === owner);
    assert.ok(row, "the branch's owner is not on the branches page");
    assert.equal(row.landedUnchanged, true, "the branches page offers it for landing again");

    const queued = mergeQueue.enqueue([owner], { strategy: "squash", autoResolve: false });
    assert.ok(queued.ok, JSON.stringify(queued));
    const rows = await settle(queued.batchId);
    assert.equal(rows[0].status, "already-landed", rows[0].message ?? "");
  });

  // A first link queued without its owner, as a merge block wired to that link
  // queues it, and conflicting with its target, in a batch with auto-resolve
  // on. `landRefusal` names the owner before it asks about the conflict, so the
  // land is refused whatever a resolution does — and the queue paid for one
  // anyway, waited for it, and then failed the row with the owner refusal and
  // the resolution's cost beside it.
  it("pays for no resolution on a chain link its owner lands, and fails it with the owner refusal", async () => {
    const first = "chain7a0";
    const owner = "chain7b0";
    makeRun(first, "chain7-a.txt");
    continueRun(owner, first, "chain7-b.txt");
    // Added on both sides with different contents, so the branch conflicts.
    fs.writeFileSync(path.join(repo, "chain7-a.txt"), "main's own\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "main adds chain7-a.txt");

    const state = await land.landState(first);
    assert.equal(state?.preview.outcome, "conflict", "the fixture branch does not conflict");
    assert.match(state?.blocked ?? "", /carries this branch on from here/);

    const queued = mergeQueue.enqueue([first], { strategy: "merge", autoResolve: true });
    assert.ok(queued.ok, JSON.stringify(queued));
    const rows = await settle(queued.batchId);

    assert.equal(rows[0].status, "failed", rows[0].message ?? "");
    assert.match(rows[0].message ?? "", /chain7b0 carries this branch on from here/);
    assert.equal(rows[0].resolve_cost, 0, "the row was charged for a resolution");
    assert.deepEqual(
      dbMod
        .db()
        .prepare("SELECT run_id FROM run_reviews WHERE kind = 'resolve' AND run_id IN (?, ?)")
        .all(first, owner),
      [],
      "a resolution was started for a row whose land is refused regardless",
    );
    assert.equal(
      fs.existsSync(spawned) ? fs.readFileSync(spawned, "utf8") : "",
      "",
      "a billed resolution was spawned",
    );
  });

  // A branch a local model wrote on lands only once a frontier review approves
  // its tip, and a resolution is a commit that moves the tip past any review.
  // So the land after it is refused whatever the resolution does, and the
  // queue paid for one anyway and failed the row with its cost beside it.
  it("pays for no resolution on a local model's branch, and says it needs a review", async () => {
    const id = "local8a0";
    makeRun(id, "local8.txt");
    dbMod.db().prepare("UPDATE runs SET provider = 'local' WHERE id = ?").run(id);
    fs.writeFileSync(path.join(repo, "local8.txt"), "main's own\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "main adds local8.txt");

    const state = await land.landState(id);
    assert.equal(state?.preview.outcome, "conflict", "the fixture branch does not conflict");
    assert.equal(state?.certification.required, true);

    const queued = mergeQueue.enqueue([id], { strategy: "merge", autoResolve: true });
    assert.ok(queued.ok, JSON.stringify(queued));
    const rows = await settle(queued.batchId);

    assert.equal(rows[0].status, "failed", rows[0].message ?? "");
    assert.match(rows[0].message ?? "", /conflicts in 1 file/);
    assert.match(rows[0].message ?? "", /local model wrote \(run local8a0\)/);
    assert.match(rows[0].message ?? "", /frontier review/);
    assert.equal(rows[0].resolve_cost, 0, "the row was charged for a resolution");
    assert.deepEqual(
      dbMod.db().prepare("SELECT run_id FROM run_reviews WHERE kind = 'resolve' AND run_id = ?").all(id),
      [],
      "a resolution was started for a row whose land is refused regardless",
    );
    assert.equal(
      fs.existsSync(spawned) ? fs.readFileSync(spawned, "utf8") : "",
      "",
      "a billed resolution was spawned",
    );
  });

  // A resolution is a billed child nobody is watching, which is what the hold
  // on new work is pressed to stop. A clean branch costs nothing and still
  // lands; only the resolution is refused.
  it("pays for no resolution while new work is held, and says so", async () => {
    const settings = await import("./settings");
    const id = "held9a00";
    makeRun(id, "held9a.txt");
    fs.writeFileSync(path.join(repo, "held9a.txt"), "main's own\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "main adds held9a.txt");
    const state = await land.landState(id);
    assert.equal(state?.preview.outcome, "conflict", "the fixture branch does not conflict");

    settings.setNewWorkPaused(true);
    try {
      const queued = mergeQueue.enqueue([id], { strategy: "merge", autoResolve: true });
      assert.ok(queued.ok, JSON.stringify(queued));
      const rows = await settle(queued.batchId);

      assert.equal(rows[0].status, "failed", rows[0].message ?? "");
      assert.match(rows[0].message ?? "", /no resolution was attempted: New work is held/);
      assert.equal(rows[0].resolve_cost, 0, "the row was charged for a resolution");
      assert.deepEqual(
        dbMod.db().prepare("SELECT run_id FROM run_reviews WHERE kind = 'resolve' AND run_id = ?").all(id),
        [],
        "a resolution was started under the hold",
      );
      assert.equal(
        fs.existsSync(spawned) ? fs.readFileSync(spawned, "utf8") : "",
        "",
        "a billed resolution was spawned",
      );
    } finally {
      settings.setNewWorkPaused(false);
    }
  });

  // The queue asks before `resolveConflicts` does any of its awaits, and a hold
  // pressed during them is not in that answer, so the resolution asks again at
  // its spawn. Pressed from inside the window scan, the one await that door
  // always reaches.
  it("pays for no resolution when the hold is pressed while it is being prepared", async () => {
    const settings = await import("./settings");
    const review = await import("./review");
    const id = "held9b00";
    const branch = makeRun(id, "held9b.txt");
    fs.writeFileSync(path.join(repo, "held9b.txt"), "main's own\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "main adds held9b.txt");
    const tip = git(repo, "rev-parse", branch).trim();

    const real = review.assistRefusal;
    (review as { assistRefusal: typeof real }).assistRefusal = async () => {
      settings.setNewWorkPaused(true);
      return real();
    };
    try {
      const queued = mergeQueue.enqueue([id], { strategy: "merge", autoResolve: true });
      assert.ok(queued.ok, JSON.stringify(queued));
      const rows = await settle(queued.batchId);

      assert.equal(rows[0].status, "failed", rows[0].message ?? "");
      assert.match(rows[0].message ?? "", /New work is held/);
      assert.equal(git(repo, "rev-parse", branch).trim(), tip, "the branch was left mid-merge");
      assert.deepEqual(
        dbMod.db().prepare("SELECT run_id FROM run_reviews WHERE kind = 'resolve' AND run_id = ?").all(id),
        [],
        "a resolution was started under the hold",
      );
      assert.equal(
        fs.existsSync(spawned) ? fs.readFileSync(spawned, "utf8") : "",
        "",
        "a billed resolution was spawned",
      );
    } finally {
      (review as { assistRefusal: typeof real }).assistRefusal = real;
      settings.setNewWorkPaused(false);
    }
  });
});

/**
 * A completed run in its own repository, on a branch that conflicts with `main`,
 * and standing in the checkout the allocator would have given it — the slot the
 * verify gate reads. The shared `makeRun` records no slot at all, which the gate
 * refuses for a different reason than the ones below.
 */
function conflictingRunInSlot(name: string) {
  const dir = path.join(root, "ws", name);
  fs.mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "a.txt"), "base\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  const base = git(dir, "rev-parse", "main").trim();
  const slot = path.join(orchestrator.worktreeStore(dir)!, `${orchestrator.repoSlug(dir)}-1`);
  const branch = `uf/${name}`;
  git(dir, "worktree", "add", "-q", "-b", branch, slot);
  fs.writeFileSync(path.join(slot, "a.txt"), "branch side\n");
  git(slot, "commit", "-qam", "branch side");
  fs.writeFileSync(path.join(dir, "a.txt"), "main side\n");
  git(dir, "commit", "-qam", "main side");
  const id = `run-${name}`;
  dbMod
    .db()
    .prepare(
      `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations,
                         created_at, finished_at, isolation, repo_root, worktree_path,
                         worktree_branch, worktree_base, worktree_base_branch)
       VALUES (?, ?, 'task', 'completed', '{}', 1, 1, ?, ?, 'worktree', ?, ?, ?, ?, 'main')`,
    )
    .run(id, dir, Date.now(), Date.now(), dir, slot, branch, base);
  return { id, name, dir, slot, branch };
}

/** The spawns of a `claude` in a checkout of the repository `name`, one line each. */
function spawnsIn(name: string): string[] {
  if (!fs.existsSync(spawned)) return [];
  return fs
    .readFileSync(spawned, "utf8")
    .split("\n")
    .filter((line) => line.includes(name));
}

/**
 * `landVerifyCommand` is set, and the verify gate refuses a land without running
 * anything in several ordinary slot states. `landRun` asks the gate only after a
 * resolution has been paid for and committed onto the branch, so an auto-resolve
 * batch bought one for a land the gate then refused — the sibling of the owner,
 * seeded and certification refusals above, and the queue's rule is the same: it
 * resolves only when the conflict is why the land is refused.
 */
describe("auto-resolve with a verify command set", () => {
  const command = () => `${process.execPath} -e 0`;

  it("pays for no resolution of a branch the verify gate refuses whatever a resolution does", async () => {
    const settings = await import("./settings");
    const s = conflictingRunInSlot("gate-untracked");
    // The gate counts every uncommitted path; `resolveCheckout` lets untracked
    // files through, so a resolution would open its merge in this slot.
    fs.writeFileSync(path.join(s.slot, "notes.txt"), "agent scratch\n");
    const tip = git(s.dir, "rev-parse", s.branch).trim();
    settings.saveSettings({ landVerifyCommand: command() });
    try {
      const state = await land.landState(s.id);
      assert.equal(state?.preview.outcome, "conflict", "the fixture branch does not conflict");

      const queued = mergeQueue.enqueue([s.id], { strategy: "merge", autoResolve: true });
      assert.ok(queued.ok, JSON.stringify(queued));
      const [row] = await settle(queued.batchId);

      assert.equal(row.status, "failed", row.message ?? "");
      assert.match(row.message ?? "", /conflicts in 1 file/);
      assert.match(row.message ?? "", /notes\.txt/);
      assert.equal(row.resolve_cost, 0, "the row was charged for a resolution");
      assert.deepEqual(spawnsIn(s.name), [], "a billed resolution was spawned");
      assert.equal(git(s.dir, "rev-parse", s.branch).trim(), tip, "the branch gained a commit");
    } finally {
      settings.saveSettings({ landVerifyCommand: "" });
    }
  });

  // The other half of the rule: a slot the gate accepts is not refused, or an
  // install with a command set would never auto-resolve anything.
  it("still buys the resolution when the gate would let the land through", async () => {
    const settings = await import("./settings");
    const s = conflictingRunInSlot("gate-clean");
    settings.saveSettings({ landVerifyCommand: command() });
    try {
      const queued = mergeQueue.enqueue([s.id], { strategy: "merge", autoResolve: true });
      assert.ok(queued.ok, JSON.stringify(queued));
      await settle(queued.batchId);

      assert.equal(spawnsIn(s.name).length, 1, "no resolution was bought for a branch the gate accepts");
    } finally {
      settings.saveSettings({ landVerifyCommand: "" });
    }
  });

  // `planItem` refuses first on the queue's path, so this is the only thing that
  // reaches the door itself: the state it reads may be a poll newer than the
  // plan's. A person pressing Resolve is not asked, so the refusal is the
  // batch's alone: they can commit the file afterwards.
  it("refuses the same at the resolution door for a batch", async () => {
    const settings = await import("./settings");
    const s = conflictingRunInSlot("gate-door");
    fs.writeFileSync(path.join(s.slot, "notes.txt"), "agent scratch\n");
    settings.saveSettings({ landVerifyCommand: command() });
    try {
      const refused = await land.resolveConflicts(s.id, { batchId: "no-such-batch" });
      assert.equal(refused.ok, false);
      assert.match(refused.ok ? "" : refused.reason, /notes\.txt/);
      assert.deepEqual(spawnsIn(s.name), [], "a billed resolution was spawned");

      const state = await land.landState(s.id, { batchId: "no-such-batch" });
      assert.match(state?.blocked ?? "", /conflicts in 1 file/, "the card's sentence is the conflict");
      assert.match(state?.resolveGateRefusal ?? "", /notes\.txt/);
    } finally {
      settings.saveSettings({ landVerifyCommand: "" });
    }
  });
});

/**
 * A restart that cut off a conflict resolution in the run's own checkout.
 *
 * `after` is the only thing that closes a resolution's merge, and it died with
 * the process, so the slot came back mid-merge: `MERGE_HEAD` present and the
 * conflicted file `UU` with its markers in it. Both boot reconcilers rewrote
 * rows and nothing else, the Land card listed the marked file under
 * "Uncommitted in the checkout", and Commit followed by Land (each passing
 * every check it had) put the markers on `main` as a fast-forward. Executed
 * end to end before the fix, which is why this is one case through the app's
 * own doors rather than three assertions about their refusals.
 *
 * The stranded state is built by hand rather than by killing a resolution:
 * what a restart leaves is a queue row saying `resolving` and a checkout
 * mid-merge, and nothing about how the process died is visible to the boot.
 */
describe("the boot after a resolution was cut off", () => {
  it("closes its merge in the run's checkout, and nothing lands the markers", async () => {
    const runId = "kkkkkkkk";
    const branch = `uf/repo-${runId}`;
    const base = git(repo, "rev-parse", "main").trim();
    git(repo, "checkout", "-q", "-b", branch);
    fs.writeFileSync(path.join(repo, "a.txt"), "branch side\n");
    git(repo, "commit", "-q", "-am", "branch side");
    git(repo, "checkout", "-q", "main");
    fs.writeFileSync(path.join(repo, "a.txt"), "main side\n");
    git(repo, "commit", "-q", "-am", "main side");
    const mainBefore = git(repo, "rev-parse", "main").trim();
    const branchBefore = git(repo, "rev-parse", branch).trim();

    // The run's own slot, where `resolveCheckout` merges when the slot still
    // holds the branch, left exactly as the merge left it.
    const store = orchestrator.worktreeStore(repo);
    assert.ok(store, "the fixture repository is not inside a mount");
    fs.mkdirSync(store, { recursive: true });
    const slot = path.join(store, `repo-${runId}`);
    git(repo, "worktree", "add", "-q", slot, branch);
    assert.throws(() => git(slot, "merge", "--no-edit", "main"), "the fixture merge did not conflict");
    assert.match(git(slot, "status", "--porcelain"), /^UU a\.txt/m);

    dbMod
      .db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations,
                           created_at, isolation, repo_root, worktree_branch, worktree_base,
                           worktree_base_branch, worktree_path)
         VALUES (?, ?, 'task', 'completed', '{}', 1, 1, ?, 'worktree', ?, ?, ?, 'main', ?)`,
      )
      .run(runId, repo, Date.now(), repo, branch, base, slot);
    dbMod
      .db()
      .prepare(
        `INSERT INTO merge_queue (id, batch_id, run_id, position, strategy, auto_resolve,
                                  status, created_at, started_at)
         VALUES ('stranded-row', 'stranded-batch', ?, 0, 'merge', 1, 'resolving', ?, ?)`,
      )
      .run(runId, Date.now(), Date.now());

    await mergeQueue.reconcileMergeQueueOnBoot();

    const [row] = mergeQueue.batchRows("stranded-batch");
    assert.equal(row.status, "failed", `left on ${row.status}`);
    // The half this case is for: without it, the markers wait in the slot for
    // the next press of Commit.
    assert.throws(
      () => git(slot, "rev-parse", "-q", "--verify", "MERGE_HEAD"),
      "the boot left the resolution's merge open in the run's checkout",
    );
    assert.equal(fs.readFileSync(path.join(slot, "a.txt"), "utf8"), "branch side\n");
    assert.equal(git(slot, "status", "--porcelain"), "");
    assert.equal(git(repo, "rev-parse", branch).trim(), branchBefore);

    // And every door the card offers after it: nothing to commit, and a land
    // that is still the conflict it was.
    const committed = await land.commitPending(runId);
    assert.equal(committed.ok, false, "Commit made a commit out of the resolution's leftovers");
    const landed = await land.landRun(runId, "merge");
    assert.equal(landed.ok, false, "the branch landed as if the conflict were resolved");

    assert.equal(git(repo, "rev-parse", "main").trim(), mainBefore);
    assert.doesNotMatch(git(repo, "show", "main:a.txt"), /^(<<<<<<<|>>>>>>>)/m);
    assert.doesNotMatch(git(repo, "show", `${branch}:a.txt`), /^(<<<<<<<|>>>>>>>)/m);
    // The operator's checkout was never the one the boot touched.
    assert.equal(git(repo, "symbolic-ref", "--short", "HEAD").trim(), "main");
    assert.equal(git(repo, "status", "--porcelain"), "");
  });
});

/** Hold the app's git at `step` from its next call on; resolves once one is held. */
async function holdAt(step: HeldStep): Promise<void> {
  fs.writeFileSync(path.join(holds, step), "");
  const started = path.join(holds, `${step}.started`);
  for (let i = 0; i < 500 && !fs.existsSync(started); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(fs.existsSync(started), `no git ${step} was reached`);
}

function release(...steps: HeldStep[]): void {
  for (const step of steps) fs.writeFileSync(path.join(holds, `${step}.release`), "");
}

/**
 * Take a hold away entirely, once whatever it held has finished, so a later
 * case's `holdAt` is not answered by this one's `.started` or let straight
 * through by its `.release`.
 */
function clearHold(step: HeldStep): void {
  for (const suffix of ["", ".started", ".release"]) {
    fs.rmSync(path.join(holds, `${step}${suffix}`), { force: true });
  }
}

type HeldStep = "merge" | "status" | "remote";

/**
 * A person's Land or Deliver holding the checkout a batch drains into.
 *
 * Both take `landing`'s claim on the folder for as long as they run — a land
 * through the operator's check and its merge, a delivery through its push and
 * its pull request — and the worker's `landRun` meeting that claim was refused
 * with "Another branch is being landed into this folder." The drain recorded
 * that as the branch's own failure and took the next row, which met the same
 * claim, so a repository's whole queue failed in about fifty milliseconds and
 * a merge block over it counted failed landings for branches nobody had tried
 * to merge. A run working in the checkout is the same refusal by `landRun`'s
 * other folder-level door. Each is about the checkout and clears by itself,
 * so the rows must wait for it in line and then land.
 *
 * The doors are held inside their claim by the git stub: the land at its
 * `git merge`, the delivery at the `git remote` it reads first. The run is
 * held by its row alone, which is all `landRun` reads of it.
 */
describe("the merge worker behind a checkout somebody else holds", () => {
  /** Every row of a batch on `status`, naming the first that is not. */
  function assertEvery(rows: ReturnType<typeof mergeQueue.batchRows>, status: string): void {
    for (const row of rows) {
      assert.equal(row.status, status, `${row.run_id} is ${row.status}: ${row.message ?? ""}`);
    }
  }

  const doors = [
    {
      door: "a manual Land",
      step: "merge",
      ids: ["llllllll", "mmmmmmmm", "nnnnnnnn"],
      press: (id: string) => land.landRun(id, "merge", null),
      waiting: /Another branch is being landed into this folder/,
    },
    {
      door: "a Deliver",
      step: "remote",
      ids: ["pppppppp", "qqqqqqqq", "rrrrrrrr"],
      press: (id: string) => land.deliverRun(id),
      waiting: /Another branch is being landed into this folder/,
    },
  ] as const;

  for (const { door, step, ids, press, waiting } of doors) {
    it(`waits for ${door} in the same checkout, then lands the batch`, async () => {
      const [manual, ...queuedIds] = ids;
      for (const id of ids) makeRun(id, `${id}.txt`);

      const pressed = press(manual);
      try {
        await holdAt(step);
        const queued = mergeQueue.enqueue([...queuedIds], {
          strategy: "merge",
          autoResolve: false,
        });
        assert.ok(queued.ok, JSON.stringify(queued));

        // Two looks after the row said what it waits on: the worker that used
        // to fail both rows did it at its first.
        const held = await settleWaiting(queued.batchId, waiting);
        assertEvery(held, "queued");
        assert.match(held[0].message ?? "", waiting);

        release(step);
        await pressed;
        const rows = await settle(queued.batchId);
        assertEvery(rows, "landed");
      } finally {
        release(step);
        await pressed;
        clearHold(step);
      }
    });
  }

  /**
   * The Cancel pressed while the worker is deciding about the row it took.
   *
   * A row the worker has taken is `landing`, and `cancelBatch` reaches `queued`
   * alone — interrupting a merge or a resolution part-way is worse than the
   * second it takes to finish — so the Cancel is recorded on the row instead and
   * the worker reads it at the one place that would undo it: `drainRepo`'s answer
   * to `landRun` refusing the held checkout. Without that read the row went back
   * to the head of the line and merged as soon as the hold cleared, with nothing
   * on it to say the Cancel had been undone.
   *
   * **The window needs no machinery to reach, and nothing here waits for it.**
   * `enqueue` ends in `startWorker`, which claims the repository and runs
   * `drainRepo` synchronously up to its first `await`; `setStatus(row.id,
   * "landing")` is before that await, so the row is already `landing` when
   * `enqueue` returns and this Cancel — no `await` between the two — is inside
   * the window on every run. Everything below it waits on a condition rather
   * than the clock, per `docs/agent/testing/waits-and-scene-templates.md`.
   *
   * The hold is the Deliver's `git remote` rather than the Land's `git merge`,
   * so the row is refused at `landRun`'s folder claim and never merges.
   */
  it("keeps a Cancel pressed while the row is landing, cancelled", async () => {
    makeRun("xxxxxxxx", "xxxxxxxx.txt");
    makeRun("yyyyyyyy", "yyyyyyyy.txt");

    const pressed = land.deliverRun("yyyyyyyy");
    // Out here rather than in the `try`, so the `finally` can cancel the batch
    // this case queued before it failed.
    let batchId: string | undefined;
    try {
      await holdAt("remote");
      const queued = mergeQueue.enqueue(["xxxxxxxx"], { strategy: "merge", autoResolve: false });
      assert.ok(queued.ok, JSON.stringify(queued));
      batchId = queued.batchId;

      // No `await` between the two, and that is the whole of the case: the row is
      // the worker's to answer whatever Cancel does to it, and the operator is
      // told so on the row itself rather than left to press twice.
      mergeQueue.cancelBatch(queued.batchId);
      const [taken] = mergeQueue.batchRows(queued.batchId);
      assert.equal(taken.status, "landing", `${taken.status}: ${taken.message ?? ""}`);
      assert.match(
        taken.message ?? "",
        /Cancellation recorded/,
        "the Cancel left nothing on the row it reached",
      );

      // Wait for the worker to read the flag and answer the row `cancelled` before
      // releasing the Deliver's hold. Without this, the Deliver and the worker race:
      // if the Deliver drops its claim first, `landRun` finds the folder free and
      // the merge proceeds on correct code, producing a false failure.
      for (let i = 0; i < 3_000; i++) {
        const [poll] = mergeQueue.batchRows(queued.batchId);
        if (poll.status !== "landing") break;
        await new Promise((r) => setTimeout(r, 10));
      }

      release("remote");
      await pressed;

      // Until the worker owes the batch nothing, for one that went on to land it.
      const [row] = await settle(queued.batchId);
      assert.equal(row.status, "cancelled", `${row.status}: ${row.message ?? ""}`);
      // No merge ran for it. Read after the Deliver has finished, so this is not
      // a repository whose merge is still in flight.
      assert.throws(() => git(repo, "cat-file", "-e", "main:xxxxxxxx.txt"));
    } finally {
      // The Cancel first and before the release, and then the worker out of the
      // way, for the same reasons the case above gives.
      if (batchId !== undefined) mergeQueue.cancelBatch(batchId);
      release("remote");
      await pressed;
      clearHold("remote");
      for (const deadline = Date.now() + 5_000; mergeQueue.isWorking(); ) {
        if (Date.now() > deadline) break;
        await new Promise((r) => setTimeout(r, 10));
      }
    }
  });

  /**
   * The same window through the other door into it: a workflow's halt rather than
   * the operator's Cancel button. `cancelQueuedFor` selects by run id and carries
   * the same recording, because a halted instance's branch behind a held checkout
   * merged the moment the hold cleared exactly as a cancelled one did. Its
   * statement is `cancelBatch`'s with a different `WHERE`, and nothing else in
   * this file reaches it — so a clause wrong in it is a defect with no case and no
   * error, one row merging into a checkout somebody had stopped.
   */
  it("keeps a halt that reached the row landing from merging its branch", async () => {
    makeRun("zzzzzzzz", "zzzzzzzz.txt");
    makeRun("oooooooo", "oooooooo.txt");

    const pressed = land.deliverRun("oooooooo");
    let batchId: string | undefined;
    try {
      await holdAt("remote");
      const queued = mergeQueue.enqueue(["zzzzzzzz"], { strategy: "merge", autoResolve: false });
      assert.ok(queued.ok, JSON.stringify(queued));
      batchId = queued.batchId;

      mergeQueue.cancelQueuedFor(["zzzzzzzz"], "Workflow instance stopped.");
      const [taken] = mergeQueue.batchRows(queued.batchId);
      assert.equal(taken.status, "landing", `${taken.status}: ${taken.message ?? ""}`);
      assert.match(
        taken.message ?? "",
        /Cancellation recorded/,
        "the halt left nothing on the row it reached",
      );

      // Wait for the worker to read the flag and answer the row `cancelled` before
      // releasing the Deliver's hold (same race as the case above).
      for (let i = 0; i < 3_000; i++) {
        const [poll] = mergeQueue.batchRows(queued.batchId);
        if (poll.status !== "landing") break;
        await new Promise((r) => setTimeout(r, 10));
      }

      release("remote");
      await pressed;
      const [row] = await settle(queued.batchId);
      assert.equal(row.status, "cancelled", `${row.status}: ${row.message ?? ""}`);
      assert.throws(() => git(repo, "cat-file", "-e", "main:zzzzzzzz.txt"));
    } finally {
      // A row still `queued` here — this case failing before the worker answered
      // it — is the one thing `cancelQueuedFor` does reach, so this is the Cancel
      // that hands the repository back rather than the one the case is about.
      mergeQueue.cancelQueuedFor(["zzzzzzzz"], "Workflow instance stopped.");
      release("remote");
      await pressed;
      clearHold("remote");
      for (const deadline = Date.now() + 5_000; mergeQueue.isWorking(); ) {
        if (Date.now() > deadline) break;
        await new Promise((r) => setTimeout(r, 10));
      }
    }
  });

  it("leaves a batch waiting on the checkout to Cancel, which a row held `landing` would not", async () => {
    makeRun("vvvvvvvv", "vvvvvvvv.txt");
    makeRun("wwwwwwww", "wwwwwwww.txt");

    const pressed = land.landRun("vvvvvvvv", "merge", null);
    // Out here rather than in the `try`, so the `finally` can cancel the batch
    // this case queued before it failed.
    let batchId: string | undefined;
    try {
      await holdAt("merge");
      const queued = mergeQueue.enqueue(["wwwwwwww"], { strategy: "merge", autoResolve: false });
      assert.ok(queued.ok, JSON.stringify(queued));
      batchId = queued.batchId;
      const [waiting] = await settleWaiting(queued.batchId, /^Waiting — /);
      assert.match(waiting.message ?? "", /^Waiting — /, `${waiting.status}: ${waiting.message ?? ""}`);

      assert.equal(mergeQueue.cancelBatch(queued.batchId), 1);
      release("merge");
      await pressed;
      // Until the worker has nothing left to look at, for one that went on to
      // land it anyway.
      for (const deadline = Date.now() + 30_000; mergeQueue.isWorking(); ) {
        assert.ok(Date.now() <= deadline, "the worker was still working 30 s after the Cancel");
        await new Promise((r) => setTimeout(r, 10));
      }
      const [row] = mergeQueue.batchRows(queued.batchId);
      assert.equal(row.status, "cancelled", `${row.status}: ${row.message ?? ""}`);
      assert.throws(() => git(repo, "cat-file", "-e", "main:wwwwwwww.txt"));
    } finally {
      // The cancel first, and before the release: the worker waits the hold out
      // rather than taking the branch, so a failure anywhere above leaves this
      // branch `queued` for the next case's rows to queue behind — and `queued`
      // is the only status `cancelBatch` reaches, which is what the hold being
      // up is worth. A batch this case already cancelled answers 0 here, which
      // is the outcome the case wanted anyway.
      if (batchId !== undefined) mergeQueue.cancelBatch(batchId);
      release("merge");
      await pressed;
      clearHold("merge");
      // And then the worker out of the way, which the cancel alone does not do:
      // it is inside `waitForCheckout` on this batch's row, and reads the queue
      // again only when that wait ends. A case that ends with one still in it
      // hands the next case a repository whose worker is already claimed, and
      // `startWorker` skips a claimed repository — so nothing drains the next
      // case's rows, none of them ever says what it waits on, and it runs out
      // its own 30 s deadline. One defect then reads as three failures and a
      // minute and a half.
      //
      // This one asserts nothing, unlike the case body's: it runs after a
      // failure, and an assertion here would report itself in place of the
      // assertion that broke.
      for (const deadline = Date.now() + 5_000; mergeQueue.isWorking(); ) {
        if (Date.now() > deadline) break;
        await new Promise((r) => setTimeout(r, 10));
      }
    }
  });

  it("waits for a run working in the checkout, then lands the batch", async () => {
    makeRun("ssssssss", "ssssssss.txt");
    makeRun("tttttttt", "tttttttt.txt");
    dbMod
      .db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations,
                           created_at, isolation)
         VALUES ('uuuuuuuu', ?, 'task', 'running', '{}', 1, 0, ?, 'none')`,
      )
      .run(repo, Date.now());

    try {
      const queued = mergeQueue.enqueue(["ssssssss", "tttttttt"], {
        strategy: "merge",
        autoResolve: false,
      });
      assert.ok(queued.ok, JSON.stringify(queued));

      // The one waiting case that keeps its two seconds of clock as well as its
      // looks: a hundred shortened looks pass in them, and a worker that gave up
      // on a clock of its own, which `HELD_POLL_MS`'s comment says there is not,
      // would be seen by nothing that only counts looks.
      await settleWaiting(queued.batchId, /Run uuuuuuuu is working in this folder/);
      const held = await settle(queued.batchId, 2_000);
      assertEvery(held, "queued");
      assert.match(held[0].message ?? "", /Run uuuuuuuu is working in this folder/);

      dbMod.db().prepare("UPDATE runs SET status = 'completed' WHERE id = 'uuuuuuuu'").run();
      const rows = await settle(queued.batchId);
      assertEvery(rows, "landed");
    } finally {
      dbMod.db().prepare("UPDATE runs SET status = 'completed' WHERE id = 'uuuuuuuu'").run();
    }
  });
});

/**
 * A SIGTERM that arrives while two workers are part-way through a land.
 *
 * Nothing waited for either. `shutdownRuns` waited for work cycles and for the
 * children in `trackAssistChild`'s set, and a land is neither: its `git merge`
 * is a plain `git()` child. So the process exited with the merge running under
 * it, which under Docker takes it down with PID 1 part-way, and the next boot
 * failed both rows with "The server restarted while this was landing".
 *
 * Held with release files rather than timed with sleeps, so the shutdown is
 * certain to begin inside both. Last in the file because `shutdownRuns` sets a
 * flag nothing clears, and every case after it would run in a process that is
 * going down.
 */
describe("the merge worker at a shutdown", () => {
  it("finishes the merge it is in, refuses the one it has not begun, and takes no other", async () => {
    makeRun("eeeeeeee", "f.txt");
    makeRun("ffffffff", "g.txt");
    makeRun("gggggggg", "h.txt", otherRepo);
    const otherHead = git(otherRepo, "rev-parse", "HEAD").trim();

    try {
      // Mid-merge in one repository: the first branch's `git merge` is running.
      const merging = mergeQueue.enqueue(["eeeeeeee", "ffffffff"], {
        strategy: "merge",
        autoResolve: false,
      });
      assert.ok(merging.ok, JSON.stringify(merging));
      await holdAt("merge");

      // Taken but not yet merging in the other: its row is `landing` while
      // `landState` reads the operator's checkout.
      const reading = mergeQueue.enqueue(["gggggggg"], {
        strategy: "merge",
        autoResolve: false,
      });
      assert.ok(reading.ok, JSON.stringify(reading));
      await holdAt("status");

      let returned = false;
      const shutdown = orchestrator.shutdownRuns("SIGTERM").finally(() => {
        returned = true;
      });
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(returned, false, "the shutdown returned with a merge still running");

      // The merge first and the read well after it, so a wait that held only
      // `landRun` returns here with the other row still `landing`.
      release("merge");
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(returned, false, "the shutdown returned with a row it had taken still unanswered");

      release("status");
      await shutdown;

      // Read the moment it returns, which is when the server exits.
      const [landed, behind] = mergeQueue.batchRows(merging.batchId);
      assert.equal(landed.status, "landed", `left on ${landed.status}: ${landed.message ?? ""}`);
      // The drain does not reach for the next branch on the way out: that row
      // is the boot's to cancel, and a merge begun now is one the exit could
      // cut off.
      assert.equal(behind.status, "queued", `left on ${behind.status}`);

      // And the row whose merge had not begun is refused at `landRun`'s door
      // rather than merged during the grace, with the operator's checkout as
      // it was.
      const [refused] = mergeQueue.batchRows(reading.batchId);
      assert.equal(refused.status, "failed", `left on ${refused.status}: ${refused.message ?? ""}`);
      assert.match(refused.message ?? "", /shutting down, so nothing was merged/);
      assert.equal(git(otherRepo, "rev-parse", "HEAD").trim(), otherHead);
    } finally {
      release("merge", "status");
    }
  });
});
