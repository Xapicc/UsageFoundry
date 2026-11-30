import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

/**
 * What a certifying review is handed and what it is held to, through
 * `startReview` and a real child: the run's last message, a diff past argv's 128
 * KiB, and the lines its own stream says it read.
 *
 * `reviewCoverage.test.ts` pins the arithmetic. What it cannot see is whether the
 * stream is ever put to it, and every way of not doing so leaves the Land button
 * working: an unread file would simply never be missed. Its own `DATA_DIR` before
 * the first import, `reviewBlockRun.test.ts`' reason.
 */

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-review-prompt-")));
const repo = path.join(root, "workspace", "repo");
const seen = path.join(root, "seen.json");
const reads = path.join(root, "reads.json");
const BRANCH = "uf/repo-1";
/** Past `REVIEW_DIFF_BYTES` on its own, and sorted ahead of the file after it. */
const LONG_LINES = 12_000;
const REPORT = "npm test: 12 pass, 0 fail. MARK-REPORT";

const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: repo, encoding: "utf8" }).trim();

const STUB = `#!/usr/bin/env node
const fs = require("node:fs");
const prompt = fs.readFileSync(0, "utf8");
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ argv: process.argv.slice(2), prompt }));
for (const file of JSON.parse(fs.readFileSync(${JSON.stringify(reads)}, "utf8"))) {
  console.log(JSON.stringify({ type: "user", parent_tool_use_id: null, tool_use_result: { type: "text", file } }));
}
const result = "## Summary\\nFine.\\n\\n## Verdict\\nAPPROVE\\n";
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result, total_cost_usd: 0.01, usage: {} }));
`;

let dbMod: typeof import("./db");
let review: typeof import("./review");
let landState: typeof import("./landState");
let orch: typeof import("./orchestrator");
let tip: string;

before(async () => {
  fs.mkdirSync(repo, { recursive: true });
  const stub = path.join(root, "claude-stub.js");
  fs.writeFileSync(stub, STUB, { mode: 0o755 });
  process.env.DATA_DIR = path.join(root, "data");
  process.env.CLAUDE_HOME = path.join(root, "claude");
  process.env.WORKSPACE_ROOT = path.join(root, "workspace");
  process.env.WORKSPACE_ROOTS = "";
  process.env.CLAUDE_BIN = stub;

  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "README"), "one\n");
  git("add", "-A");
  git("commit", "-q", "-m", "first");
  const base = git("rev-parse", "HEAD");
  git("switch", "-q", "-c", BRANCH);
  fs.writeFileSync(path.join(repo, "a-long.ts"), Array.from({ length: LONG_LINES }, (_, i) => `export const value${i} = ${i}; // padding`).join("\n") + "\n");
  fs.writeFileSync(path.join(repo, "b-mid.ts"), Array.from({ length: 4_000 }, (_, i) => `const b${i} = "MARK-MID padding padding padding";`).join("\n") + "\n");
  fs.writeFileSync(path.join(repo, "z-last.ts"), "MARK-LAST\n");
  git("add", "-A");
  git("commit", "-q", "-m", "work");
  tip = git("rev-parse", "HEAD");

  const config = await import("./config");
  assert.equal(config.DATA_DIR, process.env.DATA_DIR, "config was loaded before this file named its DATA_DIR");
  dbMod = await import("./db");
  review = await import("./review");
  landState = await import("./landState");
  orch = await import("./orchestrator");
  const settings = await import("./settings");
  settings.saveSettings({ planUsageFromApi: false, localAutoReview: false });

  dbMod.db()
    .prepare(
      `INSERT INTO runs (id, folder, prompt, status, budget, max_iterations, iterations, created_at, isolation,
         worktree_branch, worktree_base, worktree_base_branch, repo_root, provider, stop_reason)
       VALUES ('r1', ?, 'Split it.', 'completed', '{}', 1, 1, 1, 'worktree', ?, ?, 'main', ?, 'local', 'Agent reported the task complete.')`,
    )
    .run(repo, BRANCH, base, repo);
  const event = dbMod.db().prepare("INSERT INTO run_events (run_id, ts, kind, payload) VALUES ('r1', 1, ?, ?)");
  event.run("assistant", JSON.stringify({ text: "Earlier words." }));
  event.run("assistant", JSON.stringify({ text: REPORT }));
  event.run("assistant", JSON.stringify({ text: "A sub-agent's words.", parentToolUseId: "toolu_1" }));
});

beforeEach(() => fs.writeFileSync(reads, "[]"));

after(() => {
  (globalThis as { __ufDb?: { close(): void } }).__ufDb?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const line = (file: string, startLine: number, numLines: number) => ({
  filePath: path.join(repo, file),
  startLine,
  numLines,
});

/** Run one review to its end with the stub reading `files`, and what it left. */
async function reviewed(files: object[]) {
  fs.writeFileSync(reads, JSON.stringify(files));
  const started = await review.startReview("r1");
  assert.ok(started.ok, started.ok ? "" : started.reason);
  for (let i = 0; i < 400; i++) {
    const row = review.getAssist(started.id);
    if (row && row.status !== "running") {
      return { row, sent: JSON.parse(fs.readFileSync(seen, "utf8")) as { argv: string[]; prompt: string } };
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("the review had not settled after 10 s");
}

const landRefusal = async () => (await import("./localCertification")).certificationRefusal(
  landState.certificationOf(orch.getRun("r1")!, tip),
  "land",
);

describe("what a certifying review is handed", () => {
  it("carries the run's own last message, fenced as a claim, and no sub-agent's", async () => {
    const { sent } = await reviewed([]);
    assert.match(sent.prompt, /<(report-[0-9a-f]{8})>\nnpm test: 12 pass, 0 fail\. MARK-REPORT\n<\/\1>/);
    assert.match(sent.prompt, /nothing\nhere has checked it/);
    assert.doesNotMatch(sent.prompt, /Earlier words|A sub-agent's words/);
  });

  it("is sent on stdin, past what one argv element may hold, and packs past the file that does not fit", async () => {
    const { row, sent } = await reviewed([]);
    assert.ok(sent.prompt.length > 128 * 1024, `the prompt was ${sent.prompt.length} characters`);
    assert.ok(!sent.argv.some((a) => a.includes("MARK-REPORT")), "the prompt is not on the argv as well");
    // 4,000 lines: the page's own limits cut a file at 600.
    assert.equal(sent.prompt.match(/MARK-MID/g)?.length, 4_000);
    assert.match(sent.prompt, /MARK-LAST/);
    assert.equal(row.diff_shown, 2);
    assert.match(sent.prompt, /1 changed file\(s\) did not fit above/);
    assert.match(sent.prompt, new RegExp(`git diff [0-9a-f]{40}\\.\\.\\.${tip} -- <path>`));
  });
});

describe("what a certifying review is held to", () => {
  it("does not land on an approval that never opened the file left out", async () => {
    const { row } = await reviewed([]);
    assert.equal(row.verdict, "approve");
    assert.equal(row.unread_paths, '["a-long.ts"]');
    assert.match((await landRefusal()) ?? "", /did not read every changed line of 1 file .*a-long\.ts/);
  });

  it("does not land on the head of it, nor on another checkout's copy", async () => {
    const outside = { ...line("a-long.ts", 1, LONG_LINES), filePath: path.join(root, "elsewhere", "a-long.ts") };
    const { row } = await reviewed([line("a-long.ts", 1, 45), outside]);
    assert.equal(row.unread_paths, '["a-long.ts"]');
    assert.notEqual(await landRefusal(), null);
  });

  it("lands once every changed line of it was read, in as many reads as that took", async () => {
    const { row } = await reviewed([line("a-long.ts", 6_001, 6_001), line("a-long.ts", 1, 6_000)]);
    assert.equal(row.unread_paths, "[]");
    assert.equal(await landRefusal(), null);
  });

  it("counts nothing read in a checkout that is not at the commit under review", async () => {
    git("switch", "-q", "main");
    try {
      const { row } = await reviewed([line("a-long.ts", 1, LONG_LINES + 1)]);
      assert.equal(row.unread_paths, '["a-long.ts"]');
    } finally {
      git("switch", "-q", BRANCH);
    }
  });

  it("does not take a cut review from before this was recorded on its word", async () => {
    await reviewed([line("a-long.ts", 1, LONG_LINES + 1)]);
    assert.equal(await landRefusal(), null);
    dbMod.db().prepare("UPDATE run_reviews SET unread_paths = NULL").run();
    assert.match((await landRefusal()) ?? "", /was not recorded/);
  });
});
