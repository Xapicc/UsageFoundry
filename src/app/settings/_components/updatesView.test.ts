import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { UpdatesDTO } from "../../../lib/apiTypes";
import { checksText, updateState } from "./updatesView";

/**
 * The Updates section's one sentence. The failure it guards is "Up to date"
 * over a build whose version nobody knows: it reads as an answer.
 */
const A = "a".repeat(40);
const report = (over: Partial<UpdatesDTO> = {}, reading: Partial<NonNullable<UpdatesDTO["reading"]>> = {}): UpdatesDTO => ({
  unavailable: null, connected: true, lastSeen: 1, current: null, history: [], pending: null,
  inFlight: { cycles: 0, assists: 0, lands: 0 }, queued: 0,
  reading: {
    remote: "", branch: "main", checkedAt: 1, checkError: null, running: A, runningBuiltAt: null,
    target: A, behind: 0, commits: [], checks: null, blocked: null, approvals: [], approveCommand: "cmd", ...reading,
  },
  ...over,
});

describe("updateState", () => {
  it("says up to date only for two known and equal commits", () => {
    assert.equal(updateState(report()).title, "Up to date.");
    assert.notEqual(updateState(report({}, { running: null, behind: null })).title, "Up to date.");
    assert.notEqual(updateState(report({ connected: false })).title, "Up to date.");
    assert.notEqual(updateState(report({}, { checkError: "offline" })).title, "Up to date.");
    assert.notEqual(updateState(report({}, { running: null, target: null })).title, "Up to date.");
  });

  it("offers the button only when nothing stands in the way", () => {
    const b = { running: "b".repeat(40), behind: 2 };
    assert.equal(updateState(report({}, b)).canUpdate, true);
    assert.equal(updateState(report({}, { ...b, blocked: "x" })).canUpdate, false);
    assert.equal(updateState(report({}, { ...b, approvals: ["x"] })).canUpdate, false);
    assert.equal(updateState(report({ connected: false }, b)).canUpdate, false);
  });

  it("gives the command where a terminal is the answer", () => {
    assert.equal(updateState(report({}, { running: null, behind: null, approvals: ["x"] })).command, "cmd");
    assert.match(updateState(report({ connected: false, lastSeen: null })).command ?? "", / install$/);
  });
});

describe("checksText", () => {
  it("never words an unknown or empty result as passing", () => {
    assert.match(checksText(null), /could not be read/);
    assert.match(checksText({ total: 0, pending: 0, failed: [] }), /no checks/);
    assert.match(checksText({ total: 2, pending: 0, failed: ["x"] }), /failing: x/);
  });
});
