import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { landVerdict, parseVerifyCommand, runVerify, verifyCommandFor, verifyEnv } from "./landGate";
import { verifyTreeVerdict } from "./land";

/**
 * The gate in front of Land, and the two ways it could fail quietly.
 *
 * Both halves decide whether somebody's work merges, and both fail silently if
 * they are wrong: a parser that dropped a metacharacter would run a different
 * command from the one the operator read back in Settings, and a verdict that
 * treated "could not run" as "passed" would hand back an open door to an
 * operator who had asked for a gate. Neither throws, neither fails to
 * typecheck, and the button looks the same.
 *
 * So these assert the enumeration in BOTH directions — the shapes that must be
 * refused and the shapes that must be allowed — because a refusal that admits
 * everything measures nothing and one that refuses everything is not a feature.
 */
describe("parseVerifyCommand takes argv and refuses a shell line", () => {
  it("splits an ordinary command into argv", () => {
    assert.deepEqual(parseVerifyCommand("npm test"), { ok: true, argv: ["npm", "test"] });
    assert.deepEqual(parseVerifyCommand("  npx  tsc --noEmit "), {
      ok: true,
      argv: ["npx", "tsc", "--noEmit"],
    });
  });

  it("treats an empty command as unconfigured rather than as a pass", () => {
    for (const raw of ["", "   ", "\t"]) {
      const parsed = parseVerifyCommand(raw);
      assert.equal(parsed.ok, false);
      assert.match(parsed.ok === false ? parsed.reason : "", /no verify command/);
    }
  });

  it("refuses every shell metacharacter rather than escaping it", () => {
    // One per character class that changes what runs. `a && b` is the honest
    // case — an operator wanting it is asking for a shell — and the backtick
    // one is the reason refusing beats escaping: a repository whose name
    // carries it would otherwise be executed.
    for (const raw of [
      "npm test && npm run build",
      "npm test; rm -rf /",
      "echo `whoami`",
      "npm test | tee out",
      "npm test > out",
      "sh -c $(cat cmd)",
      "npm test\nrm -rf /",
    ]) {
      const parsed = parseVerifyCommand(raw);
      assert.equal(parsed.ok, false, `should have refused: ${raw}`);
      assert.match(parsed.ok === false ? parsed.reason : "", /argv, never a shell/);
    }
  });

  it("refuses a quote, because nothing would take it off", () => {
    // Split on whitespace and spawned with no shell, `npm run "unit tests"`
    // ran npm with `"unit` and `tests"` as two arguments, quotes and all — a
    // different command from the one the operator read back, which the gate
    // then passed or failed on.
    for (const raw of [
      'npm run "unit tests"',
      "npm run 'lint'",
      'npm test -- --grep="slow path"',
    ]) {
      const parsed = parseVerifyCommand(raw);
      assert.equal(parsed.ok, false, `should have refused: ${raw}`);
      assert.match(parsed.ok === false ? parsed.reason : "", /no shell/);
    }
  });
});

describe("landVerdict never turns 'could not check' into 'passed'", () => {
  const parsed = parseVerifyCommand("npm test");

  it("is a pass, and did not run, when nothing is configured", () => {
    const v = landVerdict({
      configured: false,
      parse: parseVerifyCommand(""),
      exitCode: null,
      timedOut: false,
      tail: "",
    });
    assert.deepEqual(v, { ran: false, passed: true, reason: "", ending: "", tail: "" });
  });

  it("passes on exit 0", () => {
    const v = landVerdict({ configured: true, parse: parsed, exitCode: 0, timedOut: false, tail: "" });
    assert.equal(v.passed, true);
    assert.equal(v.ran, true);
  });

  it("refuses on a non-zero exit and carries the output", () => {
    const v = landVerdict({
      configured: true,
      parse: parsed,
      exitCode: 1,
      timedOut: false,
      tail: "2 tests failed",
    });
    assert.equal(v.passed, false);
    assert.match(v.reason, /exited 1/);
    assert.match(v.reason, /2 tests failed/);
  });

  it("refuses a timeout rather than guessing", () => {
    const v = landVerdict({ configured: true, parse: parsed, exitCode: null, timedOut: true, tail: "" });
    assert.equal(v.passed, false);
    assert.match(v.reason, /did not finish in time/);
  });

  it("refuses a command it could not parse — the door does not open on a typo", () => {
    // The case that decides whether this module is worth having. An operator
    // configured a gate; their string was malformed; the answer is not to land.
    const v = landVerdict({
      configured: true,
      parse: parseVerifyCommand("npm test && npm run build"),
      exitCode: null,
      timedOut: false,
      tail: "",
    });
    assert.equal(v.passed, false);
    assert.match(v.reason, /not runnable/);
  });
});

/**
 * WHAT THE CHECK CAN READ, which nothing else in this app would report.
 *
 * The spawn used to pass no `env` at all, so the child took `process.env`
 * whole. Nothing about that was visible: the gate ran, the exit code meant what
 * it always meant, and the only thing that changed was that a command whose
 * script body lives in the tree an agent just wrote could read this app's
 * master token. These are the four names the shared strip exists for, and they
 * are asserted on the same grounds as `childEnv`'s four describes — no page, no
 * log and no other test would notice if one came back.
 *
 * The planted values are set on this process rather than passed in, for the
 * reason those describes give: reading `process.env` is the whole of what the
 * builder does.
 */
describe("verifyEnv — what a command an agent's tree defines may read", () => {
  const planted = {
    UF_AUTH_TOKEN: "master-token-that-opens-every-run",
    ANTHROPIC_ADMIN_KEY: "sk-ant-admin-that-nothing-here-bills-against",
    DATA_DIR: "/data",
    __NEXT_PRIVATE_STANDALONE_CONFIG: JSON.stringify({
      output: "standalone",
      outputFileTracingRoot: "/app",
    }),
  };
  const previous = Object.fromEntries(
    Object.keys(planted).map((k) => [k, process.env[k]]),
  );
  after(() => {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("withholds the app's own credentials and DATA_DIR from the verify child", () => {
    for (const [k, v] of Object.entries(planted)) process.env[k] = v;
    const env = verifyEnv();
    for (const [k, v] of Object.entries(planted)) {
      assert.equal(env[k], undefined, `${k} reached the verify command`);
      for (const [key, value] of Object.entries(env)) {
        assert.equal(
          value?.includes(v),
          false,
          `${key} carries ${k}'s value under another name`,
        );
      }
    }
  });

  it("passes PATH through, because the command is resolved on it", () => {
    // The strip is three prefixes and six names and PATH is in none of them,
    // and the PATH it starts from is the agents' (`UF_AGENT_PATH`), not this
    // server's, which is root's and carries no toolbox. A copy that took
    // either would not fail visibly — it would refuse every land with "could
    // not start", or fail one whose toolchain a stack installed, which reads as
    // the operator's command being wrong. The assertion is over a *planted*
    // directory rather than equality alone, for the reason `childEnv`'s is:
    // what `proposals/CustomStacks/01c-reach-and-permission.md` §2 claims is
    // that a directory on the agents' PATH arrives, in the position it was put
    // at.
    const before = { PATH: process.env.PATH, UF_AGENT_PATH: process.env.UF_AGENT_PATH };
    const TOOLBOX = "/var/lib/uf-stacks/bin";
    const ROOT_PATH = "/usr/local/bin:/usr/bin:/bin";
    try {
      process.env.PATH = ROOT_PATH;
      process.env.UF_AGENT_PATH = `${TOOLBOX}:${ROOT_PATH}`;
      const env = verifyEnv();
      assert.equal(env.PATH, process.env.UF_AGENT_PATH, "the verify child got the server's PATH rather than the agents'");
      assert.equal(
        env.PATH?.split(path.delimiter)[0],
        TOOLBOX,
        "a directory first on the agents' PATH did not reach the verify child first",
      );
    } finally {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

/**
 * And the same question asked of the child rather than of the builder.
 *
 * `verifyEnv` above is a pure function, so every assertion in it still holds if
 * the `env:` option is dropped from the spawn — which is precisely the defect
 * that was there. This one runs the gate for real and lets the child report its
 * own environment, so the two halves cannot drift apart silently.
 *
 * It is the only subprocess in this file and it costs one `node` start. The
 * script is written to a temp file rather than passed with `-e` because
 * `parseVerifyCommand` refuses every shell metacharacter, quotes included.
 */
describe("runVerify hands the child that environment and not this process's", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-landgate-env-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const previous = {
    UF_AUTH_TOKEN: process.env.UF_AUTH_TOKEN,
    DATA_DIR: process.env.DATA_DIR,
  };
  after(() => {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("exits 0 only because the stripped names are absent and PATH is not", async () => {
    process.env.UF_AUTH_TOKEN = "master-token-that-opens-every-run";
    process.env.DATA_DIR = "/data";

    // Exits non-zero, and says which name, if the child can see any of them —
    // so a regression arrives as a named failure rather than as a missing
    // assertion. PATH is checked in the same breath: a strip that took it
    // would otherwise look identical to one that works.
    const probe = path.join(dir, "probe.cjs");
    fs.writeFileSync(
      probe,
      [
        "const leaked = ['UF_AUTH_TOKEN', 'ANTHROPIC_ADMIN_KEY', 'DATA_DIR',",
        "  '__NEXT_PRIVATE_STANDALONE_CONFIG'].filter((k) => process.env[k]);",
        "if (leaked.length) { console.log('leaked ' + leaked.join(',')); process.exit(1); }",
        "if (!process.env.PATH) { console.log('no PATH'); process.exit(2); }",
        "process.exit(0);",
      ].join("\n"),
    );

    const outcome = await runVerify(dir, `${process.execPath} ${probe}`);
    assert.equal(outcome.ran, true);
    assert.equal(outcome.passed, true, outcome.reason);
  });
});

/**
 * WHETHER THE CHECK EVER ENDS, which decides whether Land ever answers.
 *
 * `landRun` and `deliverRun` await this inside the folder's `landing` claim, so
 * a promise that never settles is a Land button that never answers and a folder
 * nothing can land into until a restart. It used to settle on `close` alone and
 * kill only the direct child at the timeout, and `close` waits for every
 * process holding the pipes: a wrapper whose grandchild hung outlived the
 * timeout by as long as the grandchild did, and a check that passed but left a
 * process behind held the land until that process exited. Measured before the
 * fix at 8008ms and 6005ms against the one-second timeouts below.
 *
 * Subprocesses and a clock, on `settleOnExit`'s grounds: the shape is a process
 * tree, and nothing short of one reaches it. The bound is the timeout plus the
 * drain with a second of slack, well short of either measurement.
 */
describe("runVerify stops waiting when the timeout says so", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-landgate-tree-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const BOUND_MS = 1_000 + 2_000 + 1_000;
  const timed = async (script: string, body: string, timeoutMs = 1_000) => {
    fs.writeFileSync(path.join(dir, script), body);
    const started = Date.now();
    const outcome = await runVerify(dir, `sh ${script}`, { timeoutMs });
    return { outcome, took: Date.now() - started };
  };

  it("refuses a check whose grandchild hangs, and says it timed out", async () => {
    const { outcome, took } = await timed("hang.sh", "sleep 8\n");
    assert.ok(took < BOUND_MS, `a hung check held Land for ${took}ms`);
    assert.equal(outcome.passed, false);
    assert.match(outcome.reason, /did not finish in time/);
    assert.match(outcome.reason, /killed after 1 second/);
  });

  it("does not wait on a process a passing check left behind", async () => {
    const { outcome, took } = await timed("leave.sh", "sleep 6 &\nexit 0\n");
    assert.ok(took < BOUND_MS, `a leftover process held Land for ${took}ms`);
    assert.equal(outcome.passed, true, outcome.reason);
  });

  it("ends everything the check started, on a timeout and after a pass", async () => {
    // Each leaves a process that writes a file once `go` exists, if it is
    // still alive. Settling on time is not enough on its own: a land that
    // answered while the check's daemon carried on running would leave it
    // writing into the tree that was just merged. It waits for `go`, which the
    // test makes once both have settled, rather than for a clock, so that it
    // cannot write before the check ended however long the kill took; it writes
    // `up-` first, so that a check killed before it started is not a pass. The
    // wait is bounded at twenty seconds, for a survivor whose test process was
    // killed before it could make `go`: it then ends without writing.
    // The passing check's timeout is a minute, far past the drain, as a real
    // one's is: at one second the timeout's own kill landed inside the drain and
    // ended the survivor, so a missing kill at the exit went unnoticed.
    const survivor = (name: string) =>
      `{ touch up-${name}; n=0; while [ ! -e go ] && [ $n -lt 400 ]; do sleep 0.05; n=$((n + 1)); done; ` +
      `[ -e go ] && touch ${name}; } &\n` +
      `i=0; while [ ! -e up-${name} ] && [ $i -lt 500 ]; do sleep 0.01; i=$((i + 1)); done\n`;
    fs.rmSync(path.join(dir, "go"), { force: true });
    await Promise.all([
      timed("hang-and-spawn.sh", survivor("after-timeout") + "sleep 8\n"),
      timed("pass-and-spawn.sh", survivor("after-pass") + "exit 0\n", 60_000),
    ]);
    fs.writeFileSync(path.join(dir, "go"), "");
    await new Promise((r) => setTimeout(r, 500));
    for (const name of ["after-timeout", "after-pass"]) {
      assert.equal(fs.existsSync(path.join(dir, `up-${name}`)), true, `${name}: the check was over before it started the process`);
      assert.equal(fs.existsSync(path.join(dir, name)), false, `${name}: a process outlived the check`);
    }
  });
});

/**
 * WHICH TREE THE CHECK RUNS IN, which is the whole of whether it checks
 * anything.
 *
 * The first version of the gate handed `runVerify` the operator's checkout —
 * `state.checkout.path` — which `landRefusal` has already required to be clean
 * and standing on the *target*. The command therefore ran against the branch
 * the work was about to be merged into and never saw the work: it passed or
 * failed identically whatever the agent had written, and nothing on either side
 * could tell. A gate set to `/bin/false` still refused; one set to `/bin/true`
 * still allowed. That is the failure these pin, and no subprocess-driven test
 * can catch it, because the subprocess behaves the same in either tree.
 */
describe("verifyTreeVerdict answers the run's own tree or refuses", () => {
  it("answers the run's slot while it still holds the run's branch", () => {
    assert.deepEqual(
      verifyTreeVerdict({
        slotPath: "/workspace/.uf-worktrees/acme-1",
        checkedOutBranch: "uf/task-a",
        runBranch: "uf/task-a",
        operation: null,
        detached: false,
        uncommitted: [],
      }),
      { ok: true, path: "/workspace/.uf-worktrees/acme-1" },
    );
  });

  it("refuses when a later run has taken the slot over", () => {
    // The expensive wrong answer is falling back to the operator's checkout,
    // which is clean and on the target and would sail through any check that
    // the target itself passes.
    const v = verifyTreeVerdict({
      slotPath: "/workspace/.uf-worktrees/acme-1",
      checkedOutBranch: "uf/task-b",
      runBranch: "uf/task-a",
      operation: null,
      detached: false,
      uncommitted: [],
    });
    assert.equal(v.ok, false);
    assert.match(v.ok ? "" : v.reason, /no longer holds uf\/task-a/);
    assert.match(v.ok ? "" : v.reason, /Nothing was landed/);
  });

  it("names a rebase the slot is stopped in rather than calling it taken over", () => {
    // A rebase detaches HEAD, so the slot holds no branch, and nobody took it
    // over: the way out is in that checkout, not in Settings.
    const v = verifyTreeVerdict({
      slotPath: "/workspace/.uf-worktrees/acme-1",
      checkedOutBranch: null,
      runBranch: "uf/task-a",
      operation: "rebase",
      detached: true,
      uncommitted: [],
    });
    assert.equal(v.ok, false);
    const reason = v.ok ? "" : v.reason;
    assert.match(reason, /rebase of uf\/task-a/);
    assert.match(reason, /git rebase --abort/);
    assert.doesNotMatch(reason, /taken that checkout over|Settings/);
  });

  it("names a plain detached HEAD rather than calling it taken over", () => {
    // `git checkout <commit>` detaches the slot with nothing in progress, and
    // nobody else has it: the way out is in that checkout, not in Settings.
    const v = verifyTreeVerdict({
      slotPath: "/workspace/.uf-worktrees/acme-1",
      checkedOutBranch: null,
      runBranch: "uf/task-a",
      operation: null,
      detached: true,
      uncommitted: [],
    });
    assert.equal(v.ok, false);
    const reason = v.ok ? "" : v.reason;
    assert.match(reason, /detached HEAD rather than on uf\/task-a/);
    assert.match(reason, /Nothing was landed/);
    assert.doesNotMatch(reason, /taken that checkout over|Settings/);
  });

  it("refuses when the run never had a checkout", () => {
    const v = verifyTreeVerdict({
      slotPath: null,
      checkedOutBranch: null,
      runBranch: "uf/task-a",
      operation: null,
      detached: false,
      uncommitted: [],
    });
    assert.equal(v.ok, false);
    assert.match(v.ok ? "" : v.reason, /no checkout of its own/);
  });

  it("refuses a detached slot rather than reading null as a match", () => {
    // `slotState` answers null for a detached HEAD and for a `rev-parse` that
    // failed. A comparison written as `!==` against a null run branch would
    // make those two nulls agree and hand back a tree holding no known branch.
    const v = verifyTreeVerdict({
      slotPath: "/workspace/.uf-worktrees/acme-1",
      checkedOutBranch: null,
      runBranch: null,
      operation: null,
      detached: false,
      uncommitted: [],
    });
    assert.equal(v.ok, false);
  });

  it("refuses a slot with uncommitted work, naming it", () => {
    // The command runs against the files on disk and the land carries only the
    // commits, so it can pass *because of* what is not on the branch — an
    // agent's fix to a failing test that never got committed. `landRefusal`
    // lets this through whenever the branch has commits of its own.
    const v = verifyTreeVerdict({
      slotPath: "/workspace/.uf-worktrees/acme-1",
      checkedOutBranch: "uf/task-a",
      runBranch: "uf/task-a",
      operation: null,
      detached: false,
      uncommitted: ["src/fix.ts", "test/fix.test.ts"],
    });
    assert.equal(v.ok, false);
    const reason = v.ok ? "" : v.reason;
    assert.match(reason, /2 path\(s\)/);
    assert.match(reason, /src\/fix\.ts, test\/fix\.test\.ts/);
    assert.match(reason, /Commit 2/);
    assert.match(reason, /nothing was landed/);
  });

  it("names five uncommitted paths and counts the rest", () => {
    const uncommitted = Array.from({ length: 7 }, (_, i) => `f${i}.txt`);
    const v = verifyTreeVerdict({
      slotPath: "/workspace/.uf-worktrees/acme-1",
      checkedOutBranch: "uf/task-a",
      runBranch: "uf/task-a",
      operation: null,
      detached: false,
      uncommitted,
    });
    const reason = v.ok ? "" : v.reason;
    assert.match(reason, /f0\.txt, f1\.txt, f2\.txt, f3\.txt, f4\.txt, and 2 more/);
    assert.doesNotMatch(reason, /f5\.txt/);
  });

  it("refuses a slot whose status could not be read rather than reading it as clean", () => {
    const v = verifyTreeVerdict({
      slotPath: "/workspace/.uf-worktrees/acme-1",
      checkedOutBranch: "uf/task-a",
      runBranch: "uf/task-a",
      operation: null,
      detached: false,
      uncommitted: null,
    });
    assert.equal(v.ok, false);
    assert.match(v.ok ? "" : v.reason, /could not read the status/);
  });
});

/**
 * Which command a repository gets, which decides whether the vault is gated by
 * its own check or by none, or by a web app's. A wrong answer here throws
 * nothing: the land runs a command, it is the wrong one, and the card says the
 * branch was checked.
 */
describe("verifyCommandFor picks a repository's own check over the install-wide one", () => {
  const mounts = [{ id: "ws", label: "Workspace", path: "/workspace" }];
  const QC = "python3 _Meta/qc.py";

  it("takes the repository's entry over the install-wide command", () => {
    const got = verifyCommandFor("/workspace2", "npm test", { "/workspace2": QC }, mounts);
    assert.deepEqual(got, { command: QC, key: "/workspace2" });
  });

  it("falls back to the install-wide command for a folder no entry names", () => {
    const got = verifyCommandFor("/workspace/acme/web", "npm test", { "/workspace2": QC }, mounts);
    assert.deepEqual(got, { command: "npm test", key: null });
  });

  it("returns a blank command when neither is set, which is no check", () => {
    assert.deepEqual(verifyCommandFor("/workspace/acme", "", {}, mounts), { command: "", key: null });
  });

  it("treats a blank entry as no entry, not as 'no check here'", () => {
    for (const blank of ["", "   "]) {
      const got = verifyCommandFor("/workspace2", "npm test", { "/workspace2": blank }, mounts);
      assert.deepEqual(got, { command: "npm test", key: null }, `blank ${JSON.stringify(blank)}`);
    }
  });

  it("lets a blank entry fall through to a parent's non-blank one", () => {
    const got = verifyCommandFor(
      "/workspace/acme/web",
      "npm test",
      { acme: "make check", "acme/web": "" },
      mounts,
    );
    assert.deepEqual(got, { command: "make check", key: "acme" });
  });

  it("matches the longest key, whether written absolute or relative to a mount", () => {
    const byRepo = { acme: "make check", "/workspace/acme/web": "npm run typecheck" };
    assert.equal(verifyCommandFor("/workspace/acme/web", "", byRepo, mounts).command, "npm run typecheck");
    assert.equal(verifyCommandFor("/workspace/acme/api", "", byRepo, mounts).command, "make check");
  });

  it("does not match a sibling that merely shares a prefix", () => {
    const got = verifyCommandFor("/workspace2-old", "npm test", { "/workspace2": QC }, mounts);
    assert.deepEqual(got, { command: "npm test", key: null });
  });

  it("trims the entry, and returns the install-wide command as it was given", () => {
    assert.equal(verifyCommandFor("/workspace2", "x", { "/workspace2": `  ${QC} \n` }, mounts).command, QC);
    assert.equal(verifyCommandFor("/elsewhere", "  npm test  ", {}, mounts).command, "  npm test  ");
  });

  it("hands an entry the gate cannot parse through, so the land refuses rather than falls back", () => {
    const got = verifyCommandFor("/workspace2", "npm test", { "/workspace2": "a && b" }, mounts);
    assert.equal(got.command, "a && b");
    assert.equal(parseVerifyCommand(got.command).ok, false);
  });
});
