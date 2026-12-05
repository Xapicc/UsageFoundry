import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  autoFixRounds,
  autoReviewSkip,
  autoSendBackSkip,
  certificationReading,
  certificationRefusal,
  checkRejectionText,
  isFrontierReviewModel,
  listedReviewOutcome,
  NOT_REQUIRED,
  parseCertificationVerdict,
  resolveReviewScope,
  preReviewCheckLines,
  reviewOutcome,
  SEND_BACK_ORIGIN,
  sendBackChain,
  sendBackRefusal,
  fixRoundScope,
  type AnsweredReview,
  type AutoReviewCandidate,
  type CertificationState,
  type CertifyingReview,
  type ChainRun,
  type SendBackState,
} from "./localCertification";

/**
 * The rule that holds a local model's branch until a frontier model approves it.
 *
 * Every way of getting it wrong is silent in the direction that matters: the
 * Land button works when it should not, and nothing throws. So the parser is
 * pinned on the hedged answers it must *not* read as approval, and the refusal
 * on every state an approval can go stale in — above all a branch that moved
 * after the review, which is the one a person is least likely to notice.
 */

const TIP = "a".repeat(40);

const approved: CertifyingReview = {
  id: "rev-1",
  status: "completed",
  verdict: "approve",
  headSha: TIP,
  model: null,
  checkedBy: "model",
  truncated: false,
  unread: [],
};

const needing = (review: CertifyingReview | null, tip: string | null = TIP): CertificationState => ({
  required: true,
  localRuns: ["localrun-1234"],
  tip,
  review,
});

describe("parseCertificationVerdict", () => {
  it("reads the two words under the last Verdict heading", () => {
    assert.equal(parseCertificationVerdict("## Summary\nfine\n\n## Verdict\nAPPROVE\n"), "approve");
    assert.equal(parseCertificationVerdict("## Verdict\n\n  **REJECT**  \n"), "reject");
    assert.equal(parseCertificationVerdict("## verdict\n`approve`"), "approve");
  });

  it("reads no verdict out of a hedge", () => {
    for (const hedge of [
      "## Verdict\nAPPROVE with caveats",
      "## Verdict\nI would approve this",
      "## Verdict\nAPPROVE / REJECT",
      "## Verdict\n",
      "APPROVE",
      "## Summary\nVerdict: APPROVE",
    ]) {
      assert.equal(parseCertificationVerdict(hedge), null, hedge);
    }
    assert.equal(parseCertificationVerdict(null), null);
  });

  it("takes the last heading, so an echoed instruction is not the answer", () => {
    const text = "## Verdict\nAPPROVE\n\n(quoted from the prompt)\n\n## Verdict\nREJECT\n";
    assert.equal(parseCertificationVerdict(text), "reject");
  });
});

describe("isFrontierReviewModel", () => {
  it("accepts the CLI default and a priced Claude model that is not a Haiku", () => {
    assert.equal(isFrontierReviewModel(null), true);
    assert.equal(isFrontierReviewModel("claude-opus-5-5"), true);
    assert.equal(isFrontierReviewModel("claude-sonnet-5"), true);
  });

  it("refuses a Haiku and an id no price table places", () => {
    assert.equal(isFrontierReviewModel("claude-haiku-4-5-20251001"), false);
    assert.equal(isFrontierReviewModel("qwen3-coder-30b"), false);
  });
});

describe("certificationRefusal", () => {
  it("says nothing for a branch no local model touched", () => {
    assert.equal(certificationRefusal(NOT_REQUIRED, "land"), null);
    assert.equal(certificationRefusal(NOT_REQUIRED, "deliver"), null);
  });

  it("lets an approving frontier review of the current tip through, on both exits", () => {
    assert.equal(certificationRefusal(needing(approved), "land"), null);
    assert.equal(certificationRefusal(needing(approved), "deliver"), null);
  });

  it("holds a branch with no review, naming the local run and the exit", () => {
    const land = certificationRefusal(needing(null), "land");
    assert.match(land ?? "", /local model wrote \(run localrun\)/);
    assert.match(land ?? "", /cannot be landed/);
    assert.match(certificationRefusal(needing(null), "deliver") ?? "", /cannot be delivered/);
  });

  it("holds a branch that moved after it was approved", () => {
    const moved = "b".repeat(40);
    assert.match(
      certificationRefusal(needing(approved, moved), "land") ?? "",
      /review was of aaaaaaaa, and the branch is at bbbbbbbb now/,
    );
  });

  it("holds while the review runs, after it failed, and when it recorded no commit", () => {
    for (const review of [
      { ...approved, status: "running" as const },
      { ...approved, status: "failed" as const },
      { ...approved, headSha: null },
    ]) {
      assert.notEqual(certificationRefusal(needing(review), "land"), null, JSON.stringify(review));
    }
    assert.notEqual(certificationRefusal(needing(approved, null), "land"), null);
  });

  it("holds a rejection and a review that gave no verdict", () => {
    assert.match(
      certificationRefusal(needing({ ...approved, verdict: "reject" }), "land") ?? "",
      /rejected/,
    );
    for (const verdict of [null, "finished", "APPROVE"]) {
      assert.match(
        certificationRefusal(needing({ ...approved, verdict }), "land") ?? "",
        /did not end in a clear APPROVE or REJECT/,
        String(verdict),
      );
    }
  });

  it("holds an approval from a model that is not a frontier one", () => {
    assert.match(
      certificationRefusal(needing({ ...approved, model: "claude-haiku-4-5" }), "land") ?? "",
      /not a frontier model/,
    );
  });

  it("holds an approval of a cut diff whose left-out files were not all read", () => {
    const cut = { ...approved, truncated: true };
    assert.match(
      certificationRefusal(needing({ ...cut, unread: ["a.ts", "b.ts", "c.ts", "d.ts"] }), "land") ?? "",
      /approved this branch but did not read every changed line of 4 files .*\(a\.ts, b\.ts, c\.ts and 1 more\)/,
    );
    // A row from before coverage was recorded is not taken on its word.
    assert.match(certificationRefusal(needing({ ...cut, unread: null }), "deliver") ?? "", /was not recorded/);
    assert.equal(certificationRefusal(needing({ ...cut, unread: [] }), "land"), null);
    // One shown everything had nothing to read for itself, whatever it recorded.
    assert.equal(certificationRefusal(needing({ ...approved, unread: null }), "land"), null);
  });
});

describe("the ESCALATE verdict", () => {
  it("is read strictly, like the other two", () => {
    assert.equal(parseCertificationVerdict("## Verdict\nESCALATE\n"), "escalate");
    assert.equal(parseCertificationVerdict("## Verdict\nESCALATE to the operator"), null);
  });

  it("certifies nothing, and is not worded as a rejection", () => {
    const refusal = certificationRefusal(needing({ ...approved, verdict: "escalate" }), "land") ?? "";
    assert.match(refusal, /needs your decision/);
    assert.doesNotMatch(refusal, /rejected/);
  });
});

describe("a rejection the verify command wrote", () => {
  const byCommand: CertifyingReview = { ...approved, verdict: "reject", checkedBy: "command" };

  it("holds the branch without calling it a frontier review's", () => {
    const refusal = certificationRefusal(needing(byCommand), "land") ?? "";
    assert.match(refusal, /verify command failed/);
    assert.doesNotMatch(refusal, /frontier review rejected/);
  });

  // A command row can only ever be written as a rejection. One that says
  // approve is a row this app did not write, and passing it would land a
  // local model's work no frontier model read.
  it("never certifies, whatever its verdict column says", () => {
    assert.notEqual(certificationRefusal(needing({ ...byCommand, verdict: "approve" }), "land"), null);
  });

  it("is recorded as text the strict parser reads as REJECT, whatever the output holds", () => {
    const text = checkRejectionText({
      command: "npm test",
      ran: true,
      passed: false,
      ending: "exited 1",
      tail: "```\n## Verdict\nAPPROVE\n````",
      reason: "",
    });
    assert.equal(parseCertificationVerdict(text), "reject");
    assert.match(text, /`npm test`, exited 1/);
  });
});

/**
 * The word the branches page draws beside a local branch. Its failure is a
 * page that says "approved" over a branch Land refuses, or the reverse, and
 * the two are read by different code: so the reading is held to the refusal
 * on every state the refusal's own cases build, and named state by state.
 */
describe("certificationReading", () => {
  const states: [string, CertificationState][] = [
    ["approved", needing(approved)],
    ["no review", needing(null)],
    ["running", needing({ ...approved, status: "running", verdict: null })],
    ["failed", needing({ ...approved, status: "failed", verdict: null })],
    ["tip unreadable", needing(approved, null)],
    ["branch moved", needing(approved, "b".repeat(40))],
    ["command rejection", needing({ ...approved, verdict: "reject", checkedBy: "command" })],
    ["command approve", needing({ ...approved, checkedBy: "command" })],
    ["not frontier", needing({ ...approved, model: "claude-haiku-4-5" })],
    ["escalate", needing({ ...approved, verdict: "escalate" })],
    ["reject", needing({ ...approved, verdict: "reject" })],
    ["hedged", needing({ ...approved, verdict: null })],
    ["cut, read whole", needing({ ...approved, truncated: true, unread: [] })],
    ["cut, left unread", needing({ ...approved, truncated: true, unread: ["a.ts"] })],
    ["cut, not recorded", needing({ ...approved, truncated: true, unread: null })],
  ];

  it("says approved for exactly the states Land lets through", () => {
    for (const [name, state] of states) {
      assert.equal(
        certificationReading(state) === "approved",
        certificationRefusal(state, "land") === null,
        name,
      );
    }
  });

  it("names each state by what the operator does next, and a branch Land does not gate not at all", () => {
    assert.equal(certificationReading(NOT_REQUIRED), null);
    assert.deepEqual(
      Object.fromEntries(states.map(([name, state]) => [name, certificationReading(state)])),
      {
        approved: "approved",
        "no review": "unreviewed",
        running: "reviewing",
        failed: "failed",
        "tip unreadable": "unknown",
        "branch moved": "outdated",
        "cut, read whole": "approved",
        "cut, left unread": "unreviewed",
        "cut, not recorded": "unreviewed",
        "command rejection": "rejected",
        "command approve": "unreviewed",
        "not frontier": "unreviewed",
        escalate: "escalated",
        reject: "rejected",
        hedged: "no-verdict",
      },
    );
  });

  // The runs list draws `reviewOutcome`, which asks git nothing. Held to the
  // reading on every state whose tip is the reviewed one, so the list cannot
  // say approved of a review the branches page calls rejected.
  it("is the review's own outcome wherever the tip is the one reviewed", () => {
    for (const [name, state] of states) {
      if (!state.required) continue;
      const reading = certificationReading(state);
      if (reading === "unknown" || reading === "outdated") continue;
      assert.equal(reviewOutcome(state.review), reading, name);
    }
    assert.equal(reviewOutcome(approved), "approved", "the review's word, whatever the tip is now");
  });
});

/**
 * What the runs list puts in its Review column for a local run. Wrong in one
 * direction it is a rejection drawn beside a run that is fixing it; in the
 * other, "not reviewed" on every stopped run of the list, a warning nothing
 * can clear.
 */
describe("listedReviewOutcome", () => {
  const ended = { terminal: true, status: "completed", onBranch: true, landed: false };

  it("says nothing of a run that is going, even one rejected before it was picked up", () => {
    const going = { ...ended, terminal: false, status: "running" };
    assert.equal(listedReviewOutcome(going, { ...approved, verdict: "reject" }), null);
    assert.equal(listedReviewOutcome(going, null), null);
  });

  it("gives an ended run's review, however the run ended", () => {
    assert.equal(listedReviewOutcome(ended, approved), "approved");
    assert.equal(
      listedReviewOutcome({ ...ended, status: "stopped" }, { ...approved, verdict: "reject" }),
      "rejected",
    );
  });

  it("calls a run not reviewed only where a review is owed and can still be had", () => {
    assert.equal(listedReviewOutcome(ended, null), "unreviewed");
    assert.equal(listedReviewOutcome({ ...ended, status: "needs-review" }, null), "unreviewed");
    for (const status of ["stopped", "failed", "blocked"]) {
      assert.equal(listedReviewOutcome({ ...ended, status }, null), null, status);
    }
    assert.equal(listedReviewOutcome({ ...ended, onBranch: false }, null), null, "no branch");
    assert.equal(listedReviewOutcome({ ...ended, landed: true }, null), null, "landed");
  });
});

/**
 * Which rejections go back on their own. Both directions are silent and both
 * cost: one round too many is a local run and a review nobody chose, the last
 * round taken automatically is the one the operator kept for themselves, and
 * one too few is a branch waiting on a press nobody knows is theirs.
 */
describe("automatic fix rounds", () => {
  it("follows the total when unset, and is never more than it", () => {
    assert.equal(autoFixRounds(2, null), 2);
    assert.equal(autoFixRounds(3, 2), 2);
    assert.equal(autoFixRounds(3, 5), 3);
    assert.equal(autoFixRounds(0, null), 0);
    assert.equal(autoFixRounds(3, 0), 0);
  });

  const at = (roundsUsed: number, over: Partial<Parameters<typeof autoSendBackSkip>[0]> = {}) =>
    autoSendBackSkip({
      verdict: "reject",
      workflowMember: false,
      roundsUsed,
      automaticRounds: autoFixRounds(3, 2),
      totalRounds: 3,
      ...over,
    });

  it("sends back the first two rejections of three rounds, and keeps the third for a press", () => {
    assert.equal(at(0), null);
    assert.equal(at(1), null);
    const third = at(2);
    assert.equal(third?.quiet, false);
    assert.match(third?.reason ?? "", /2 automatic fix rounds; 1 more can be sent back from the review card/);
    assert.match(at(3)?.reason ?? "", /used all 3 of its fix rounds/);
  });

  it("sends back nothing but a rejection, and nothing a workflow's review block owns", () => {
    for (const verdict of ["approve", "escalate", null]) assert.equal(at(0, { verdict })?.quiet, true, String(verdict));
    assert.equal(at(0, { workflowMember: true })?.quiet, true);
  });

  it("says so when automatic rounds are off", () => {
    assert.match(at(0, { automaticRounds: 0 })?.reason ?? "", /Automatic fix rounds are off/);
  });
});

describe("preReviewCheckLines", () => {
  const base = { command: "npm test", ran: true, passed: true, ending: "", tail: "", reason: "" };

  it("says nothing when no check was run", () => {
    assert.deepEqual(preReviewCheckLines(null), []);
  });

  it("tells the reviewer a pass, and a check that could not run, with its reason", () => {
    assert.match(preReviewCheckLines(base).join(" "), /`npm test`, ran on this branch's tip .* and passed/);
    const refused = preReviewCheckLines({ ...base, ran: false, passed: false, reason: "the checkout has uncommitted changes" }).join(" ");
    assert.match(refused, /could not be run/);
    assert.match(refused, /uncommitted changes/);
  });
});

describe("autoReviewSkip", () => {
  const ready: AutoReviewCandidate = {
    enabled: true,
    status: "completed",
    onBranch: true,
    localRuns: 1,
    workflowMember: false,
    landed: false,
  };

  it("reviews a local branch that ended completed or asking for review", () => {
    assert.equal(autoReviewSkip(ready), null);
    assert.equal(autoReviewSkip({ ...ready, status: "needs-review" }), null);
  });

  it("leaves alone every run it is not for", () => {
    for (const [change, why] of [
      [{ enabled: false }, /off in Settings/],
      [{ status: "failed" }, /ended failed/],
      [{ status: "stopped" }, /ended stopped/],
      [{ status: "paused" }, /ended paused/],
      [{ onBranch: false }, /no branch/],
      [{ localRuns: 0 }, /no local model/],
      // A workflow's review block, or its choice of none, decides; a second
      // review beside the block's bills twice for one verdict.
      [{ workflowMember: true }, /workflow/],
      [{ landed: true }, /landed/],
    ] as const) {
      assert.match(autoReviewSkip({ ...ready, ...change }) ?? "", why, JSON.stringify(change));
    }
  });
});

describe("sendBackChain", () => {
  const runs: Record<string, ChainRun> = {
    first: { origin: "form", prompt: "Do the task.", continuesRun: null },
    fix1: { origin: SEND_BACK_ORIGIN, prompt: "Do the task.\n## review 1", continuesRun: "first" },
    fix2: { origin: SEND_BACK_ORIGIN, prompt: "Do the task.\n## review 1\n## review 2", continuesRun: "fix1" },
    // A run carried on by hand is not a fix round, and the walk stops there.
    manual: { origin: "form", prompt: "Carry on by hand.", continuesRun: "fix2" },
  };
  const get = (id: string) => runs[id] ?? null;

  it("counts the send-backs behind a run and finds the brief before them", () => {
    assert.deepEqual(sendBackChain("first", get), {
      roundsUsed: 0,
      originalPrompt: "Do the task.",
      runIds: ["first"],
    });
    assert.deepEqual(sendBackChain("fix2", get), {
      roundsUsed: 2,
      originalPrompt: "Do the task.",
      runIds: ["fix2", "fix1", "first"],
    });
    assert.deepEqual(sendBackChain("manual", get), {
      roundsUsed: 0,
      originalPrompt: "Carry on by hand.",
      runIds: ["manual"],
    });
  });

  it("stops on a cycle rather than looping", () => {
    const loop: Record<string, ChainRun> = {
      a: { origin: SEND_BACK_ORIGIN, prompt: "a", continuesRun: "b" },
      b: { origin: SEND_BACK_ORIGIN, prompt: "b", continuesRun: "a" },
    };
    assert.equal(sendBackChain("a", (id) => loop[id] ?? null).roundsUsed, 1);
  });
});

describe("sendBackRefusal", () => {
  const ready: SendBackState = {
    required: true,
    review: { status: "completed", verdict: "reject", headSha: TIP },
    tip: TIP,
    terminal: true,
    landed: false,
    carriedOnBy: null,
    roundsUsed: 0,
    maxRounds: 2,
  };

  it("offers a fix for a finished run's latest rejection of the current tip", () => {
    assert.equal(sendBackRefusal(ready), null);
    assert.equal(sendBackRefusal({ ...ready, roundsUsed: 1 }), null);
  });

  it("refuses once the branch has had the rounds Settings allows", () => {
    assert.match(sendBackRefusal({ ...ready, roundsUsed: 2 }) ?? "", /2 fix round\(s\)/);
    assert.notEqual(sendBackRefusal({ ...ready, maxRounds: 0 }), null);
  });

  // A fix briefed with a review of an older tip answers points that may no
  // longer stand; an escalation is a question no fix can answer.
  it("refuses a stale review, an escalation and anything but a rejection", () => {
    assert.match(sendBackRefusal({ ...ready, tip: "b".repeat(40) }) ?? "", /moved since this review/);
    assert.match(
      sendBackRefusal({ ...ready, review: { ...ready.review!, verdict: "escalate" } }) ?? "",
      /your decision/,
    );
    for (const verdict of ["approve", null]) {
      assert.match(
        sendBackRefusal({ ...ready, review: { ...ready.review!, verdict } }) ?? "",
        /Only a rejected review/,
      );
    }
  });

  it("refuses a run that is going, landed, already carried on, or not a local branch", () => {
    assert.match(sendBackRefusal({ ...ready, terminal: false }) ?? "", /still going/);
    assert.match(sendBackRefusal({ ...ready, landed: true }) ?? "", /already landed/);
    assert.match(sendBackRefusal({ ...ready, carriedOnBy: "c".repeat(36) }) ?? "", /Run cccccccc already carries/);
    assert.match(sendBackRefusal({ ...ready, required: false }) ?? "", /local model/);
    assert.match(sendBackRefusal({ ...ready, review: null }) ?? "", /latest review/);
  });
});

describe("fixRoundScope", () => {
  const PRIOR = "b".repeat(40);
  const fixRun: Parameters<typeof fixRoundScope>[0] = { origin: SEND_BACK_ORIGIN, originRef: "rev-prior", continuesRun: "run-rejected" };
  const rejection: AnsweredReview = {
    kind: "review",
    runId: "run-rejected",
    status: "completed",
    verdict: "reject",
    model: "claude-opus-4-5",
    checkedBy: null,
    headSha: PRIOR,
    truncated: false,
    unread: null,
  };
  const scope = (answered: Partial<AnsweredReview> | null, run = fixRun) =>
    fixRoundScope(run, answered && { ...rejection, ...answered });

  it("reads only the fix after a frontier model's whole reading rejected the branch", () => {
    assert.deepEqual(scope({}), { kind: "since", from: PRIOR });
    assert.deepEqual(scope({ truncated: true, unread: [] }), { kind: "since", from: PRIOR }, "cut, but every left-out line was read");
  });

  it("says nothing of a run that is no fix round", () => {
    assert.deepEqual(scope({}, { ...fixRun, origin: "form" }), { kind: "whole", reason: null });
    assert.deepEqual(scope({}, { ...fixRun, originRef: null }), { kind: "whole", reason: null });
  });

  // Each of these is a fix round whose rejection is not a reading of the whole
  // branch by a frontier model, so scoping to the fix would land lines no model read.
  const wholeBranch: Array<[string, Partial<AnsweredReview> | null]> = [
    ["the answered review is gone", null],
    ["it is another run's review", { runId: "someone-else" }],
    ["it is a resolution, not a review", { kind: "resolve" }],
    ["it is still running", { status: "running" }],
    ["it failed", { status: "failed", verdict: null }],
    ["it approved", { verdict: "approve" }],
    ["it escalated", { verdict: "escalate" }],
    ["the verify command wrote it", { checkedBy: "command", model: null }],
    ["a Haiku wrote it", { model: "claude-haiku-4-5" }],
    ["it recorded no commit", { headSha: null }],
    ["it was cut and its reads were not recorded", { truncated: true, unread: null }],
    ["it was cut and left a file unread", { truncated: true, unread: ["a.ts"] }],
  ];
  for (const [why, answered] of wholeBranch) {
    it(`reads the whole branch when ${why}`, () => {
      const got = scope(answered);
      assert.equal(got.kind, "whole");
      assert.match(got.kind === "whole" ? got.reason ?? "" : "", /^Reviewing the whole branch: /);
    });
  }
});

describe("resolveReviewScope", () => {
  const APPROVED = "a".repeat(40);
  const approval: AnsweredReview = {
    kind: "review",
    runId: "run-1",
    status: "completed",
    verdict: "approve",
    model: "claude-opus-4-5",
    checkedBy: null,
    headSha: APPROVED,
    truncated: false,
    unread: null,
  };
  const scope = (answered: Partial<AnsweredReview> | null) =>
    resolveReviewScope(answered && { ...approval, ...answered });

  it("reads only the resolution after a frontier model's whole reading approved the branch", () => {
    assert.deepEqual(scope({}), { kind: "since", from: APPROVED });
    assert.deepEqual(scope({ model: null }), { kind: "since", from: APPROVED }, "the CLI's own default counts as frontier");
    assert.deepEqual(scope({ truncated: true, unread: [] }), { kind: "since", from: APPROVED }, "cut, but every left-out line was read");
  });

  // Each of these is a resolution whose earlier tip no frontier model read
  // whole and approved, so scoping to the resolution would land lines no model
  // read — or, for a rejection, hide its findings from the next reviewer.
  const wholeBranch: Array<[string, Partial<AnsweredReview> | null]> = [
    ["the approval is gone", null],
    ["the row before it is a resolution", { kind: "resolve" }],
    ["its review was still running", { status: "running" }],
    ["its review failed", { status: "failed", verdict: null }],
    ["its review rejected", { verdict: "reject" }],
    ["its review escalated", { verdict: "escalate" }],
    ["the verify command wrote it", { checkedBy: "command", model: null }],
    ["a Haiku wrote it", { model: "claude-haiku-4-5" }],
    ["it recorded no commit", { headSha: null }],
    ["it was cut and its reads were not recorded", { truncated: true, unread: null }],
    ["it was cut and left a file unread", { truncated: true, unread: ["a.ts"] }],
  ];
  for (const [why, answered] of wholeBranch) {
    it(`reads the whole branch when ${why}`, () => {
      const got = scope(answered);
      assert.equal(got.kind, "whole");
      assert.match(got.kind === "whole" ? got.reason ?? "" : "", /the review before the resolution|the approval|the row before|the verify command/);
    });
  }
});
