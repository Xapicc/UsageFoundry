import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

/**
 * A mistyped limit on `POST /api/runs/[id]/reopen` is refused, and "off" stays off.
 *
 * The route's docblock says it refuses what `POST /api/runs` refuses, and for a
 * budget number it did not: `normalizePolicy` reads "5O", "$5" and -5 as no limit
 * and `true` as 1, so a finished run was put back in the queue under none of the
 * guards its operator had just retyped. Nothing throws and the run page looks
 * right; the only symptom is a bill. `runs/route.test.ts` pins the same refusal
 * for the start door off the same value table.
 *
 * The last describe is the fraction guard with nothing to read, which this door
 * refuses and nothing after it does (`RUN_ENFORCEABLE_CODES`). Only
 * `budget.test.ts` tested `windowGuardRefusal`, the pure function, so deleting
 * this route's call to it broke nothing and the run went back to work unwatched.
 *
 * Its own file with `DATA_DIR` named before the first import, for
 * `runOrigin.test.ts`'s reason: `config.ts` is read at module load. The fleet is
 * paused, so a run a regression lets through is never promoted to a spawn.
 */

let root: string;
let reopen: (runId: string, body: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;
let newStoppedRun: (provider?: "claude" | "codex" | "local") => string;
let statusOf: (runId: string) => string;
let storedBudget: (runId: string) => Record<string, unknown>;

before(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-reopen-route-")));
  fs.mkdirSync(path.join(root, "workspace"), { recursive: true });
  process.env.DATA_DIR = path.join(root, "data");
  process.env.CLAUDE_HOME = path.join(root, "claude");
  process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude");
  // An empty home, so a Codex run has no sign-in and therefore no reading,
  // whatever this machine's own `~/.codex` holds.
  process.env.CODEX_HOME = path.join(root, "codex");
  process.env.WORKSPACE_ROOTS = `Scratch=${path.join(root, "workspace")}`;
  process.env.CLAUDE_BIN = path.join(root, "no-such-claude");

  const config = await import("../../../../../lib/config");
  assert.equal(
    config.DATA_DIR,
    process.env.DATA_DIR,
    "config was already loaded by another test file in this process — refusing " +
      "to run against the real database",
  );
  (await import("../../../../../lib/fleet")).setFleetPaused(true);
  const { db } = await import("../../../../../lib/db");
  const { POST } = await import("./route");

  let serial = 0;
  newStoppedRun = (provider = "claude") => {
    const id = `run-reopen-${serial++}`;
    db()
      .prepare(
        "INSERT INTO runs (id, folder, prompt, status, budget, created_at, provider)" +
          " VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(id, path.join(root, "workspace"), "task", "stopped", "{}", Date.now(), provider);
    return id;
  };
  statusOf = (runId) =>
    (db().prepare("SELECT status FROM runs WHERE id = ?").get(runId) as { status: string }).status;
  storedBudget = (runId) =>
    JSON.parse(
      (db().prepare("SELECT budget FROM runs WHERE id = ?").get(runId) as { budget: string })
        .budget,
    ) as Record<string, unknown>;
  reopen = async (runId, body) => {
    const res = await POST(
      new Request(`http://localhost/api/runs/${runId}/reopen`, {
        method: "POST",
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ id: runId }) },
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
});

after(() => {
  delete process.env.WORKSPACE_ROOTS;
  fs.rmSync(root, { recursive: true, force: true });
});

describe("POST /api/runs/[id]/reopen — a budget number", () => {
  it("refuses a limit that is not a number, naming the field and the value, and leaves the run stopped", async () => {
    for (const [key, sent] of [
      ["maxRunCostUSD", "5O"],
      ["maxRunCostUSD", "$5"],
      ["maxRunCostUSD", -5],
      ["maxRunCostUSD", true],
      ["maxRunTokens", "lots"],
      ["maxDurationMinutes", "1h"],
      ["maxIterations", "5O"],
    ] as const) {
      const runId = newStoppedRun();
      const answer = await reopen(runId, { budget: { maxIterations: 1, [key]: sent } });
      const reason = `${key}: ${JSON.stringify(sent)} was answered ${answer.status} ${JSON.stringify(answer.body)}`;
      assert.equal(answer.status, 400, reason);
      const error = String(answer.body.error);
      assert.ok(
        error.startsWith(`budget.${key} must be a `) &&
          error.endsWith(`; got ${JSON.stringify(sent)}.`),
        reason,
      );
      assert.equal(statusOf(runId), "stopped", `${reason}: the refused run was reopened anyway`);
    }
  });

  it("still reads null, blank and 0 as a limit that is off", async () => {
    const runId = newStoppedRun();
    const answer = await reopen(runId, {
      budget: { maxIterations: 1, maxRunCostUSD: 0, maxRunTokens: "", maxRunCostFactor: null },
    });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    // A row that never started work goes back to `waiting`, not the queue; either
    // way it has left `stopped`, which is all this case needs to show.
    assert.equal(statusOf(runId), "waiting");
    const stored = storedBudget(runId);
    assert.equal(stored.maxRunCostUSD, null);
    assert.equal(stored.maxRunTokens, null);
    assert.equal(stored.maxRunCostFactor, null);
  });
});

describe("POST /api/runs/[id]/reopen — a fraction guard with nothing to read", () => {
  // No weekly ceiling, no 5-hour ceiling and an empty CLAUDE_HOME: nothing for
  // either window to be measured against. The value is a valid fraction, so
  // `policyNumberRefusal` lets it through and the only thing standing between
  // it and `reopenRun` is `windowGuardRefusal`.
  for (const [key, sentence] of [
    ["maxWeeklyFraction", /^A weekly-fraction guard is set but that window has no reading/],
    ["maxSessionFraction", /^A session-fraction guard is set but the 5-hour window has no reading/],
  ] as const) {
    it(`refuses ${key} and leaves the run stopped`, async () => {
      const runId = newStoppedRun();
      const answer = await reopen(runId, { budget: { maxIterations: 1, [key]: 0.5 } });
      const reason = `${key} was answered ${answer.status} ${JSON.stringify(answer.body)}`;
      assert.equal(answer.status, 400, reason);
      assert.match(String(answer.body.error), sentence, reason);
      assert.equal(statusOf(runId), "stopped", `${reason}: the run was reopened with its guard unread`);
      assert.deepEqual(storedBudget(runId), {}, `${reason}: the stored budget changed`);
    });
  }

  it("reads a Codex run against Codex's windows and answers in the Codex sentence", async () => {
    const { saveSettings } = await import("../../../../../lib/settings");
    // A reading for Claude's week and none for Codex's: a door that asked only
    // `currentSnapshot()` would admit this run.
    saveSettings({ weeklyCostLimit: 100 });
    try {
      const runId = newStoppedRun("codex");
      const answer = await reopen(runId, { budget: { maxIterations: 1, maxWeeklyFraction: 0.5 } });
      const reason = `answered ${answer.status} ${JSON.stringify(answer.body)}`;
      assert.equal(answer.status, 400, reason);
      assert.match(String(answer.body.error), /Codex's weekly window has no reading/, reason);
      assert.equal(statusOf(runId), "stopped", reason);
    } finally {
      saveSettings({ weeklyCostLimit: null });
    }
  });
});

/**
 * The install's ceiling on Claude's windows, at the single-run put-back.
 *
 * The third of the three put-back doors, and the one the task's note named: the
 * two bulk ones refuse per run and report it, where this one answers 400 with a
 * sentence, so the shape of the refusal is the route's own. Fabricated reading
 * through the seam `currentSnapshot` shares with the run loop, because the state
 * worth testing cannot be arranged from transcripts a test owns.
 *
 * The dollar limit is **not** asked here and stays unasked: `installBudgetRefusal`
 * sits inside `createRun`, which a put-back does not pass through. That is a
 * separate question about a separate limit and is left where it is.
 */
describe("POST /api/runs/[id]/reopen — the install's ceiling on Claude's windows", () => {
  const LIMIT = 0.6;
  const shared = globalThis as unknown as {
    __ufSnapshotInflight?: Promise<import("../../../../../lib/windows").UsageSnapshot> | null;
  };
  let over: import("../../../../../lib/windows").UsageSnapshot;

  before(async () => {
    const { currentSnapshot } = await import("../../../../../lib/orchestrator");
    const base = await currentSnapshot();
    over = {
      ...base,
      // `fraction` as well as `guardFraction`: a window with no `fraction` is a
      // window with no reading, which is *no ceiling* and not an over-limit one.
      session: { ...base.session, fraction: 0.9, guardFraction: 0.9 },
    };
  });

  const reopenOverLimit = async (runId: string) => {
    const { saveSettings } = await import("../../../../../lib/settings");
    saveSettings({ installSessionFractionLimit: LIMIT });
    shared.__ufSnapshotInflight = Promise.resolve(over);
    try {
      return await reopen(runId, { budget: { maxIterations: 1 } });
    } finally {
      shared.__ufSnapshotInflight = null;
      saveSettings({ installSessionFractionLimit: null });
    }
  };

  it("refuses the run and leaves it stopped, under a sentence naming the limit", async () => {
    // No fraction in the budget at all, which is the point: the limit is
    // install-wide and set on its own two settings, so nothing on the wire
    // announces it. The fetch below the budget checks used to be conditioned on
    // a fraction being set, so the route never read the window either.
    const runId = newStoppedRun();
    const answer = await reopenOverLimit(runId);
    const reason = `answered ${answer.status} ${JSON.stringify(answer.body)}`;
    assert.equal(answer.status, 400, reason);
    assert.match(
      String(answer.body.error),
      /at or past this install's 60\.0% limit/,
      reason,
    );
    assert.equal(statusOf(runId), "stopped", `${reason}: the run was reopened over the limit`);
    assert.deepEqual(storedBudget(runId), {}, `${reason}: the stored budget changed`);
  });

  it("admits a local run under the same limit", async () => {
    // The provider line, and the half that is silent when wrong: a local run
    // spends no part of a Claude subscription, so a door that asked the limit
    // without the provider gate would leave it stopped for a window it is not
    // in. The route holds that line in its fetch condition too, through
    // `spendsClaudeWindows`, so no scan is paid for a run the limit cannot
    // refuse; the gate itself is pinned in `budget.test.ts`.
    const runId = newStoppedRun("local");
    const answer = await reopenOverLimit(runId);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.notEqual(statusOf(runId), "stopped");
  });

  it("reopens the same run when the limit is off", async () => {
    // The control: the run above is refused for the limit and not for a fixture
    // that will not reopen anything.
    const runId = newStoppedRun();
    const { saveSettings } = await import("../../../../../lib/settings");
    saveSettings({ installSessionFractionLimit: null });
    shared.__ufSnapshotInflight = Promise.resolve(over);
    try {
      const answer = await reopen(runId, { budget: { maxIterations: 1 } });
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      assert.notEqual(statusOf(runId), "stopped");
    } finally {
      shared.__ufSnapshotInflight = null;
    }
  });
});
