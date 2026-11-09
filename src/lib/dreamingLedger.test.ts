import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import type { SignatureRollup } from "./dreaming";

/**
 * The ledger's two bookkeeping rules, both of which were wrong until a smoke
 * test against the real corpus caught them, and both of which fail silently.
 *
 * A night that wrote six notes read back as `quiet`, so the one surface that
 * shows this feature reported a night that touched somebody's vault as a night
 * that did nothing. And a second pass in the same calendar night had its
 * report's item numbers mapped onto the *first* pass's signatures, attaching a
 * real file path to a row about a different failure — two rows that both look
 * right, with only the pairing wrong.
 *
 * Its own file with `DATA_DIR` named before the first import, for
 * `runOrigin.test.ts`'s reason: `config.ts` is read at module load, so a file
 * that imported the ledger at the top would already be bound to the
 * repository's own `.data` — which on a developer's machine is the real one.
 */

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "uf-dreaming-ledger-"));
process.env.DATA_DIR = DATA_DIR;

after(() => {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

type Ledger = typeof import("./dreamingLedger");
type Db = typeof import("./db");

let ledger: Ledger;
let dbMod: Db;

before(async () => {
  ledger = await import("./dreamingLedger");
  dbMod = await import("./db");
});

beforeEach(() => {
  dbMod.db().exec("DELETE FROM dreaming_notes; DELETE FROM dreaming_nights; DELETE FROM runs;");
});

/** Just the NOT NULL columns of `runs`; every other column has a default. */
function insertRun(id: string, status: string): void {
  dbMod
    .db()
    .prepare(
      "INSERT INTO runs (id, folder, prompt, status, budget, created_at) VALUES (?,?,?,?,?,?)",
    )
    .run(id, "/tmp/vault", "dream", status, "{}", 1_700_000_000_000);
}

const rollup = (signature: string, days: number): SignatureRollup => ({
  signature,
  sample: `${signature} said this`,
  days: Array.from({ length: days }, (_, i) => `2026-08-${String(10 + i).padStart(2, "0")}`),
  instances: days * 2,
  sessions: ["s1"],
});

describe("claimSignatures", () => {
  it("claims before the run writes, so a crash cannot re-hand them to tomorrow", () => {
    const claimed = ledger.claimSignatures("2026-09-02", "run-1", [
      rollup("a", 2),
      rollup("b", 3),
    ]);
    assert.equal(claimed, 2);
    assert.deepEqual([...ledger.writtenSignatures()].sort(), ["a", "b"]);
    // No path yet: claimed is not written, and the pane draws the difference.
    assert.deepEqual(
      ledger.listNotes().map((n) => n.notePath),
      [null, null],
    );
  });

  it("is idempotent, so a retried night does not double-claim", () => {
    ledger.claimSignatures("2026-09-02", "run-1", [rollup("a", 2)]);
    assert.equal(ledger.claimSignatures("2026-09-02", "run-2", [rollup("a", 2)]), 0);
    assert.equal(ledger.listNotes().length, 1);
    // And the first run keeps it — the row names who actually claimed it.
    assert.equal(ledger.listNotes()[0].runId, "run-1");
  });

  it("freezes the readings at the moment of writing", () => {
    // The note in the vault says "seen on 3 days"; re-deriving that later would
    // leave the row disagreeing with the file it points at.
    ledger.claimSignatures("2026-09-02", "run-1", [rollup("a", 3)]);
    const [row] = ledger.listNotes();
    assert.equal(row.daysSeen, 3);
    assert.equal(row.instances, 6);
  });
});

describe("forgetNote", () => {
  it("stops suppressing the signature so a later night may write it again", () => {
    ledger.claimSignatures("2026-09-02", "run-1", [rollup("a", 2)]);
    assert.ok(ledger.writtenSignatures().has("a"));
    assert.equal(ledger.forgetNote("a"), true);
    assert.equal(ledger.writtenSignatures().has("a"), false);
  });

  it("reports a signature it does not hold rather than claiming success", () => {
    assert.equal(ledger.forgetNote("never-claimed"), false);
  });
});

describe("recordNight", () => {
  const night = (outcome: "selected" | "quiet" | "refused", extra = {}) => ({
    night: "2026-09-02",
    startedAt: 1_700_000_000_000,
    outcome,
    reason: null,
    runId: null,
    selected: 0,
    ...extra,
  });

  it("does not let a later quiet pass erase a night that wrote", () => {
    // The bug: a press at noon that selected three, then the 03:04 timer
    // finding nothing left, read back as "nothing recurred" — about a night
    // that had started a run against the operator's vault.
    ledger.recordNight(night("selected", { runId: "run-1", selected: 3 }));
    ledger.recordNight(night("quiet"));

    const [row] = ledger.listNights();
    assert.equal(row.outcome, "selected");
    assert.equal(row.selected, 3);
    assert.equal(row.runId, "run-1");
  });

  it("does not let a refusal erase one either", () => {
    ledger.recordNight(night("selected", { runId: "run-1", selected: 2 }));
    ledger.recordNight(night("refused", { reason: "Dreaming is off." }));
    assert.equal(ledger.listNights()[0].outcome, "selected");
  });

  it("moves to the newer run when a second pass also selects", () => {
    // The reconciler reads the run's own report, so the row has to name the run
    // whose report is worth reading — and the counts add up rather than replace.
    ledger.recordNight(night("selected", { runId: "run-1", selected: 2 }));
    ledger.recordNight(night("selected", { runId: "run-2", selected: 3 }));

    const [row] = ledger.listNights();
    assert.equal(row.runId, "run-2");
    assert.equal(row.selected, 5);
  });

  it("still records a night that only ever refused", () => {
    // "Never ran" and "ran and refused" are two of the three kinds of nothing
    // the pane must keep apart, so a refusal has to leave a row behind.
    ledger.recordNight(night("refused", { reason: "No knowledge base is configured." }));
    const [row] = ledger.listNights();
    assert.equal(row.outcome, "refused");
    assert.equal(row.reason, "No knowledge base is configured.");
  });
});

describe("listNights run status", () => {
  const night = (extra = {}) => ({
    night: "2026-09-02",
    startedAt: 1_700_000_000_000,
    outcome: "selected" as const,
    reason: null,
    runId: null,
    selected: 3,
    ...extra,
  });

  it("reports a failed run on a night still recorded as selected", () => {
    // The row is never rewritten from the run, so 'selected' is all the night
    // says about a run that was created and then failed. The status has to come
    // from the run's own row.
    insertRun("run-1", "failed");
    ledger.recordNight(night({ runId: "run-1" }));

    const [row] = ledger.listNights();
    assert.equal(row.outcome, "selected");
    assert.equal(row.runStatus, "failed");
  });

  it("says nothing about a night that never created a run", () => {
    ledger.recordNight(night({ outcome: "quiet", selected: 0 }));
    assert.equal(ledger.listNights()[0].runStatus, null);
  });

  it("keeps a night whose run row has been deleted", () => {
    // Retention deletes old runs. An inner join would drop the night from the
    // list along with the run; the night happened either way.
    ledger.recordNight(night({ runId: "run-gone" }));

    const rows = ledger.listNights();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].runId, "run-gone");
    assert.equal(rows[0].runStatus, null);
  });

  it("reads the newer run's status when a second pass also selected", () => {
    // `recordNight` moves run_id to the newer run, so the first run's failure is
    // no longer reachable from this row and must not be the one shown.
    insertRun("run-1", "failed");
    insertRun("run-2", "completed");
    ledger.recordNight(night({ runId: "run-1" }));
    ledger.recordNight(night({ runId: "run-2" }));

    assert.equal(ledger.listNights()[0].runStatus, "completed");
  });

  it("keeps the run's status through a later quiet pass", () => {
    // A quiet pass does not downgrade the night and does not clear run_id, so
    // the failed run is still the night's run.
    insertRun("run-1", "failed");
    ledger.recordNight(night({ runId: "run-1" }));
    ledger.recordNight(night({ outcome: "quiet", selected: 0 }));

    const [row] = ledger.listNights();
    assert.equal(row.outcome, "selected");
    assert.equal(row.runStatus, "failed");
  });
});

describe("noteStillPresent", () => {
  it("says null for a row with no path, which is not the same as gone", () => {
    assert.equal(ledger.noteStillPresent(DATA_DIR, null), null);
  });

  it("says false for a path the vault no longer holds", () => {
    assert.equal(ledger.noteStillPresent(DATA_DIR, "not/there.md"), false);
  });

  it("says true for a file that is there", () => {
    fs.writeFileSync(path.join(DATA_DIR, "there.md"), "# hi");
    assert.equal(ledger.noteStillPresent(DATA_DIR, "there.md"), true);
  });

  it("refuses a path that escapes the vault rather than reporting on it", () => {
    // A stored path is not evidence about the filesystem it is read back into.
    assert.equal(ledger.noteStillPresent(DATA_DIR, "../escaped.md"), false);
    assert.equal(ledger.noteStillPresent(DATA_DIR, "/etc/hosts"), false);
  });

  it("says null when the vault itself is unreachable", () => {
    // Distinct from "the note is gone": a mount that has gone must not report
    // every note this app ever wrote as deleted.
    assert.equal(ledger.noteStillPresent(path.join(DATA_DIR, "no-such-mount"), "x.md"), null);
  });
});

/**
 * A report's `NOTE n` names the n-th item of that run's prompt, and nothing
 * else. The rows were matched on their position among the run's rows, which
 * held only until `forgetNote` removed one: every later row moved up a place,
 * and the next reconcile attached a real path to the row about a different
 * failure. The Dreaming pane's retraction list would then send a person to
 * delete the wrong file from their vault.
 */
describe("reconcileDreamingNotes", () => {
  let runs: typeof import("./dreamingRun");

  before(async () => {
    runs = await import("./dreamingRun");
  });

  beforeEach(() => {
    dbMod.db().exec("DELETE FROM run_events; DELETE FROM runs;");
  });

  /** A finished dreaming run whose last assistant turn is `report`. */
  const finishedRun = (id: string, report: string) => {
    const at = Date.now();
    dbMod
      .db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, created_at, origin, origin_ref)
         VALUES (?, '/vault', 'p', 'completed', '{}', ?, 'form', 'dreaming:2026-09-02')`,
      )
      .run(id, at);
    dbMod
      .db()
      .prepare("INSERT INTO run_events (run_id, ts, kind, payload) VALUES (?, ?, 'assistant', ?)")
      .run(id, at, JSON.stringify({ text: report }));
  };

  const paths = () =>
    Object.fromEntries(ledger.listNotes().map((n) => [n.signature, n.notePath]));

  it("keeps each path on its own item after an earlier row is forgotten", () => {
    finishedRun("run-1", "Done.\nNOTE 1 notes/a.md\nNOTE 3 notes/c.md");
    ledger.claimSignatures("2026-09-02", "run-1", [
      rollup("sig-a", 2),
      rollup("sig-b", 2),
      rollup("sig-c", 2),
    ]);

    runs.reconcileDreamingNotes();
    assert.deepEqual(paths(), { "sig-a": "notes/a.md", "sig-b": null, "sig-c": "notes/c.md" });

    // sig-b has no path, so the run is still pending and is read again.
    assert.equal(ledger.forgetNote("sig-a"), true);
    runs.reconcileDreamingNotes();
    assert.deepEqual(
      paths(),
      { "sig-b": null, "sig-c": "notes/c.md" },
      "item 1's path must not move onto item 2 once item 1's row is gone",
    );
  });

  it("records the note an item created rather than the hub it edited to link it", () => {
    finishedRun(
      "run-hub",
      [
        "Done.",
        "NOTE 1 created notes/new.md",
        "NOTE 1 edited notes/Hub.md",
        "NOTE 2 edited notes/Existing.md",
        "NOTE 2 edited notes/Hub.md",
      ].join("\n"),
    );
    ledger.claimSignatures("2026-09-02", "run-hub", [rollup("sig-a", 2), rollup("sig-b", 2)]);

    runs.reconcileDreamingNotes();
    assert.deepEqual(paths(), { "sig-a": "notes/new.md", "sig-b": "notes/Existing.md" });
  });

  it("falls back to claim order for rows that predate the item number", () => {
    // Rows claimed before `prompt_item` existed carry null there, and they must
    // still reconcile the way they always did rather than stop attaching at all.
    finishedRun("run-old", "NOTE 2 notes/b.md");
    ledger.claimSignatures("2026-09-02", "run-old", [rollup("sig-a", 2), rollup("sig-b", 2)]);
    dbMod.db().exec("UPDATE dreaming_notes SET prompt_item = NULL");

    runs.reconcileDreamingNotes();
    assert.deepEqual(paths(), { "sig-a": null, "sig-b": "notes/b.md" });
  });
});

/**
 * The one-off that repairs rows attached while the parser kept an item's last
 * line, which is a hub. Its decision is pinned purely in `dreaming.test.ts`;
 * these are the parts only a database shows: that it reads the run's final
 * report, that it never runs a second time, and that a run that has not
 * finished is not read.
 */
describe("repairDreamingNotePaths", () => {
  let runs: typeof import("./dreamingRun");

  before(async () => {
    runs = await import("./dreamingRun");
  });

  beforeEach(() => {
    dbMod
      .db()
      .exec(
        "DELETE FROM run_events; DELETE FROM runs; DELETE FROM settings WHERE key = 'dreaming.notePathsRederivedAt';",
      );
  });

  const runWithReport = (id: string, status: string, report: string | null) => {
    const at = Date.now();
    dbMod
      .db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, created_at, origin, origin_ref)
         VALUES (?, '/vault', 'p', ?, '{}', ?, 'form', 'dreaming:2026-09-02')`,
      )
      .run(id, status, at);
    if (report === null) return;
    dbMod
      .db()
      .prepare("INSERT INTO run_events (run_id, ts, kind, payload) VALUES (?, ?, 'assistant', ?)")
      .run(id, at, JSON.stringify({ text: report }));
  };

  const paths = () =>
    Object.fromEntries(ledger.listNotes().map((n) => [n.signature, n.notePath]));

  const HUB = "Hubs/Standing Failures.md";
  const report = `NOTE 1 created Notes/New.md\nNOTE 1 edited ${HUB}`;

  it("points a row holding the hub at the note, and does it once", () => {
    runWithReport("run-1", "completed", report);
    ledger.claimSignatures("2026-09-02", "run-1", [rollup("sig-a", 2)]);
    ledger.recordNotePath("sig-a", HUB);

    assert.equal(runs.repairDreamingNotePaths(), 1);
    assert.deepEqual(paths(), { "sig-a": "Notes/New.md" });

    // A second boot must not read the run again: put the hub back and it stays.
    ledger.recordNotePath("sig-a", HUB);
    assert.equal(runs.repairDreamingNotePaths(), 0);
    assert.deepEqual(paths(), { "sig-a": HUB });
  });

  it("leaves rows alone whose run is gone, unfinished or silent", () => {
    runWithReport("run-live", "running", report);
    runWithReport("run-silent", "completed", null);
    ledger.claimSignatures("2026-09-02", "run-live", [rollup("sig-live", 2)]);
    ledger.claimSignatures("2026-09-03", "run-silent", [rollup("sig-silent", 2)]);
    ledger.claimSignatures("2026-09-04", "run-gone", [rollup("sig-gone", 2)]);
    for (const signature of ["sig-live", "sig-silent", "sig-gone"]) {
      ledger.recordNotePath(signature, HUB);
    }

    assert.equal(runs.repairDreamingNotePaths(), 0);
    assert.deepEqual(paths(), { "sig-live": HUB, "sig-silent": HUB, "sig-gone": HUB });
  });
});

describe("liveDreamingRun", () => {
  let runs: typeof import("./dreamingRun");

  before(async () => {
    runs = await import("./dreamingRun");
  });

  const insertRun = (id: string, status: string, ref: string | null) =>
    dbMod
      .db()
      .prepare(
        `INSERT INTO runs (id, folder, prompt, status, budget, created_at, origin, origin_ref)
         VALUES (?, '/w', 'p', ?, '{}', ?, 'schedule', ?)`,
      )
      .run(id, status, Date.now(), ref);

  beforeEach(() => {
    dbMod.db().exec("DELETE FROM runs");
  });

  it("finds a night still in flight, so a second one cannot start", () => {
    // Two agents editing one vault is the hazard `knowledge.ts:39` refuses a
    // background writer over, arrived at from inside the app instead of outside
    // it. Nothing else in this feature would stop it.
    insertRun("r-live", "running", "dreaming:2026-09-02");
    const live = runs.liveDreamingRun();
    assert.equal(live?.runId, "r-live");
    assert.equal(live?.night, "2026-09-02");
  });

  it("ignores a night that has settled", () => {
    insertRun("r-done", "completed", "dreaming:2026-09-01");
    assert.equal(runs.liveDreamingRun(), null);
  });

  it("ignores a live run that is not Dreaming's", () => {
    // The origin column cannot carry this: `schedule` and `form` are used by
    // every other run in the app, so the ref prefix is the only marker.
    insertRun("r-other", "running", null);
    insertRun("r-wf", "running", "instance-123");
    assert.equal(runs.liveDreamingRun(), null);
  });

  it("treats every non-terminal status as in flight, queued and paused included", () => {
    // A queued night holds no agent yet but will, and a paused one is coming
    // back to the same vault. Both are reasons not to start a second.
    for (const status of ["queued", "paused", "waiting"]) {
      dbMod.db().exec("DELETE FROM runs");
      insertRun(`r-${status}`, status, "dreaming:2026-09-02");
      assert.ok(runs.liveDreamingRun(), `${status} must count as in flight`);
    }
  });
});

/**
 * The project pass's ledger, on the signatures' rule: a night on a branch holds
 * the runs it was shown until the branch lands, so a refused land does not lose
 * them, and a land claims them so no later night is shown them again. Both
 * failures are silent — a lost run is a report nobody reads, a run shown twice
 * is one finding appended twice to the same note.
 */
describe("project runs", () => {
  beforeEach(() => {
    dbMod.db().exec("DELETE FROM dreaming_project_runs; DELETE FROM dreaming_pending;");
  });

  const shown = [
    { runId: "work-1", repository: "/workspace/UsageFoundry" },
    { runId: "work-2", repository: "/workspace/Dockrac" },
  ];

  it("holds a branch night's runs until it lands, then claims them once", () => {
    ledger.recordPendingLanding("2026-11-10", "night-run", [rollup("sig-a", 2)], 1, shown);
    assert.deepEqual([...ledger.learnedProjectRuns()], [], "nothing is read until the notes are in the vault");
    assert.deepEqual(ledger.pendingLandings()[0].projectRuns, shown);

    ledger.claimPendingLanding("night-run", 2);
    assert.deepEqual([...ledger.learnedProjectRuns()].sort(), ["work-1", "work-2"]);
    assert.equal(ledger.pendingLandings().length, 0);
    assert.equal(ledger.claimPendingLanding("night-run", 3), 0, "a second settle is harmless");
    assert.equal(ledger.claimProjectRuns("2026-11-11", "later", shown), 0, "a run is claimed by one night");
  });

  it("lets a purged night's runs go, so a later night reads them", () => {
    ledger.recordPendingLanding("2026-11-10", "night-run", [], 1, shown);
    ledger.dropPendingLanding("night-run");
    assert.deepEqual([...ledger.learnedProjectRuns()], []);
  });

  it("reads finished work runs with their last report, and nothing a night should not read", async () => {
    const { finishedProjectRuns, LOOKBACK_DAYS } = await import("./dreamingProjects");
    const now = 1_800_000_000_000;
    const add = (id: string, status: string, finishedAt: number | null, repo: string | null, originRef: string | null = null) =>
      dbMod
        .db()
        .prepare(
          "INSERT INTO runs (id, folder, prompt, status, budget, created_at, finished_at, folder_repo, origin_ref) VALUES (?,?,?,?,?,?,?,?,?)",
        )
        .run(id, repo ?? "/tmp/plain", `task of ${id}`, status, "{}", 1, finishedAt, repo, originRef);
    add("done", "completed", now - 1_000, "/workspace/UsageFoundry");
    add("live", "running", null, "/workspace/UsageFoundry");
    add("dream", "completed", now - 1_000, "/workspace2", "dreaming:2026-11-09");
    add("stale", "completed", now - (LOOKBACK_DAYS + 1) * 86_400_000, "/workspace/UsageFoundry");
    add("plain", "completed", now - 1_000, null);
    const event = dbMod.db().prepare("INSERT INTO run_events (run_id, ts, kind, payload) VALUES (?,?,?,?)");
    event.run("done", 1, "assistant", JSON.stringify({ text: "a plan" }));
    event.run("done", 2, "assistant", JSON.stringify({ text: "the report" }));
    event.run("done", 3, "log", JSON.stringify({ message: "ended" }));

    const runs = finishedProjectRuns(now);
    assert.deepEqual(runs.map((r) => [r.runId, r.repository, r.report]), [["done", "/workspace/UsageFoundry", "the report"]]);
  });

  it("reads a pending row written before the project pass as holding no runs", () => {
    dbMod
      .db()
      .prepare("INSERT INTO dreaming_pending (run_id, night, selected, created_at) VALUES (?, ?, ?, ?)")
      .run("old-night", "2026-11-01", JSON.stringify([rollup("sig-b", 2)]), 1);
    assert.deepEqual(ledger.pendingLandings()[0].projectRuns, []);
    assert.equal(ledger.claimPendingLanding("old-night", 2), 1);
  });
});
