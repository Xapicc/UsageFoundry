import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { UpdatesDTO } from "./apiTypes";
import type { UpdateRequest, UpdaterStatus } from "./updates";

/**
 * The app's half of an update. Each failure here is silent: a go given with work
 * in flight cuts cycles off, a hold nobody lifts is a fleet that never starts
 * again, and an unreadable status read as a fresh one offers a button for a
 * version nobody has seen. `DATA_DIR` is named before the first import, for
 * `runOrigin.test.ts`'s reason.
 */
let root: string;
let updates: typeof import("./updates");

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "uf-updates-"));
  process.env.DATA_DIR = root;
  process.env.CLAUDE_HOME = path.join(root, "claude");
  updates = await import("./updates");
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

const ID = "0123456789abcdef";
const COMMIT = "a".repeat(40);

function request(over: Partial<UpdateRequest> = {}): UpdateRequest {
  return {
    id: ID, kind: "update", commit: COMMIT, interrupt: false, requestedAt: 1,
    go: false, cancelled: false, heldByUpdate: false, ...over,
  };
}

function status(phase: string | null, ended = false): UpdaterStatus {
  return {
    at: 1,
    reading: null,
    current: phase ? { id: ID, commit: COMMIT, phase, detail: "", startedAt: 1 } : null,
    history: ended ? [{ id: ID, commit: COMMIT, outcome: "done", detail: "", backup: null, at: 1 }] : [],
  };
}

describe("decideUpdateTick", () => {
  const decide = (
    r: UpdateRequest | null, s: UpdaterStatus | null, o: { held?: boolean; inFlight?: number } = {},
  ) => updates.decideUpdateTick({ request: r, status: s, held: o.held ?? false, inFlight: o.inFlight ?? 0 });
  const nothing = { hold: false, go: false, release: false };

  it("leaves the fleet working until the build is ready", () => {
    for (const phase of ["checking", "building"]) assert.deepEqual(decide(request(), status(phase)), nothing);
    assert.deepEqual(decide(request(), null), nothing);
  });

  it("holds new work and waits while something is in flight", () => {
    assert.deepEqual(decide(request(), status("ready"), { inFlight: 2 }), { hold: true, go: false, release: false });
    assert.deepEqual(decide(request({ heldByUpdate: true }), status("ready"), { held: true, inFlight: 1 }), nothing);
  });

  it("gives the go when nothing is in flight, or at once when told to interrupt", () => {
    assert.equal(decide(request({ heldByUpdate: true }), status("ready"), { held: true }).go, true);
    assert.equal(decide(request({ interrupt: true }), status("ready"), { inFlight: 3 }).go, true);
  });

  it("does not answer for another update's build", () => {
    const other = status("ready");
    other.current!.id = "fedcba9876543210";
    assert.deepEqual(decide(request(), other), nothing);
  });

  it("lifts the hold it set once the update has ended or was cancelled", () => {
    assert.equal(decide(request({ go: true, heldByUpdate: true }), status(null, true), { held: true }).release, true);
    assert.equal(decide(request({ cancelled: true, heldByUpdate: true }), status("ready"), { held: true }).release, true);
  });

  it("never lifts a hold the operator set", () => {
    assert.deepEqual(decide(request({ go: true }), status(null, true), { held: true }), nothing);
  });

  it("keeps the hold through the restart, when neither side says it has ended", () => {
    assert.deepEqual(decide(request({ go: true, heldByUpdate: true }), status("restarting"), { held: true }), nothing);
  });
});

describe("parseStatus", () => {
  it("answers null for what it cannot read, never an empty reading", () => {
    for (const raw of ["", "{", "null", "[]", '{"v":2,"at":1}', '{"v":1}']) {
      assert.equal(updates.parseStatus(raw), null, raw);
    }
  });

  it("keeps an unknown check result unknown", () => {
    const parsed = updates.parseStatus(JSON.stringify({ v: 1, at: 5, checkedAt: 4, checks: { failed: [] } }));
    assert.equal(parsed?.reading?.checks, null);
    assert.equal(parsed?.reading?.behind, null);
    assert.equal(parsed?.reading?.running, null);
  });
});

describe("updateRefusal", () => {
  const report = (over: Partial<UpdatesDTO> = {}, reading: Partial<NonNullable<UpdatesDTO["reading"]>> = {}): UpdatesDTO => ({
    unavailable: null, connected: true, lastSeen: 1, current: null, history: [], pending: null,
    inFlight: { cycles: 0, assists: 0, lands: 0 }, queued: 0,
    reading: {
      remote: "", branch: "main", checkedAt: 1, checkError: null, running: "b".repeat(40), runningBuiltAt: null,
      target: COMMIT, behind: 1, commits: [], checks: null, blocked: null, approvals: [], approveCommand: "", ...reading,
    },
    ...over,
  });

  it("allows the commit the page showed and no other", () => {
    assert.equal(updates.updateRefusal(report(), COMMIT), null);
    assert.match(updates.updateRefusal(report(), "c".repeat(40)) ?? "", /newer commit/);
  });

  it("refuses every state the updater would refuse too", () => {
    assert.ok(updates.updateRefusal(report({ unavailable: "x" }), COMMIT));
    assert.ok(updates.updateRefusal(report({ connected: false }), COMMIT));
    assert.ok(updates.updateRefusal(report({ reading: null }), COMMIT));
    assert.ok(updates.updateRefusal(report({}, { blocked: "x" }), COMMIT));
    assert.ok(updates.updateRefusal(report({}, { approvals: ["x"] }), COMMIT));
    assert.ok(updates.updateRefusal(report({}, { running: COMMIT }), COMMIT));
    const pending = { commit: COMMIT, interrupt: false, go: false, cancelled: false };
    assert.ok(updates.updateRefusal(report({ pending }), COMMIT));
  });
});
