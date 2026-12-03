import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

/**
 * Covers the canary for a transcript format this reader no longer understands:
 * that a scan counts what it made of every line, and that `recordDrift` reports
 * a share only past its threshold.
 *
 * Both failures are silent, which is the whole reason the counts exist. Every
 * field `parseLine` reads defaults to nothing so that a half-flushed record
 * cannot throw inside a scan, so a CLI that renamed `usage` drops the turn, one
 * that renamed the token fields reads it as zero tokens at $0, and one that
 * dropped `requestId` counts each copy — and every one of those looks like a
 * quiet week on the dashboard and to the budget guard. A count that missed a
 * kind, counted a line twice across the offset cache's passes, or let the
 * CLI's own `<synthetic>` records into a denominator (most of what CLI 2.1.332
 * and later writes) would leave the notice dark through a real change or lit
 * on every install.
 *
 * Its own file because `config.ts` reads `CLAUDE_HOME` at module load.
 */

let transcripts: typeof import("./transcripts");
let root: string;
let projects: string;

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
let serial = 0;

/** An assistant record as the CLI writes it today, with overrides applied. */
function turn(overrides: {
  usage?: Record<string, unknown> | null;
  requestId?: string | null;
  model?: string;
  usageKey?: string;
} = {}): string {
  const i = serial++;
  const usage =
    overrides.usage === undefined
      ? { input_tokens: 12, output_tokens: 340, cache_read_input_tokens: 4_821 }
      : overrides.usage;
  const message: Record<string, unknown> = {
    id: `msg_${i}`,
    model: overrides.model ?? "claude-opus-4-5-20251101",
  };
  if (usage !== null) message[overrides.usageKey ?? "usage"] = usage;
  const rec: Record<string, unknown> = {
    type: "assistant",
    uuid: `u-${i}`,
    timestamp: new Date(NOW - 60_000 + i).toISOString(),
    sessionId: "counts",
    cwd: "/work/counts",
    message,
  };
  if (overrides.requestId !== null) rec.requestId = overrides.requestId ?? `req_${i}`;
  return JSON.stringify(rec);
}

function user(): string {
  return JSON.stringify({
    type: "user",
    uuid: `u-${serial++}`,
    timestamp: new Date(NOW).toISOString(),
    message: { role: "user", content: "go on" },
  });
}

function write(name: string, lines: string[], trailing = ""): string {
  const file = path.join(projects, `${name}.jsonl`);
  fs.writeFileSync(file, `${lines.join("\n")}\n${trailing}`);
  return file;
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "uf-transcript-counts-"));
  projects = path.join(root, "claude", "projects", "counts");
  fs.mkdirSync(projects, { recursive: true });
  process.env.CLAUDE_HOME = path.join(root, "claude");
  process.env.DATA_DIR = path.join(root, "data");

  const config = await import("./config");
  assert.equal(
    config.CLAUDE_HOME,
    process.env.CLAUDE_HOME,
    "config was already loaded by another test file in this process — refusing " +
      "to scan the real transcript tree",
  );
  transcripts = await import("./transcripts");
});

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("a scan counts what it made of each record", () => {
  let first: string;
  /** Written in two halves: a partially flushed line, then its rest. */
  let flushing: string;

  it("tells each kind apart, and ignores records that could never be a turn", async () => {
    flushing = turn();
    first = write(
      "first",
      [
        turn(),
        turn(),
        user(),
        "{\"type\":\"assistant\",\"message\":", // complete but corrupt
        turn({ usage: null }), // no usage at all
        turn({ usageKey: "usageInfo" }), // usage renamed
        turn({ usage: { inputTokens: 12, outputTokens: 340 } }), // token fields renamed
        turn({ requestId: null }), // no request id
        turn({
          model: "<synthetic>",
          requestId: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        }),
      ],
      flushing.slice(0, 40), // partially flushed: not a line yet
    );

    const scan = await transcripts.scanUsage();
    assert.deepEqual(scan.records, {
      seen: 8,
      accepted: 5,
      synthetic: 1,
      zeroTokens: 1,
      unkeyed: 1,
    });
    // The counts describe the entries, never adjust them.
    assert.equal(scan.entries.length, 5);
  });

  it("counts a line once across passes, and sums across files", async () => {
    fs.appendFileSync(first, `${flushing.slice(40)}\n`);
    write("second", [turn(), turn({ usage: { input_tokens: 0, output_tokens: 0 } })]);

    const scan = await transcripts.scanUsage();
    // The finished line counted once, and nothing read on the first pass again.
    assert.equal(scan.records.seen, 8 + 1 + 2);
    assert.equal(scan.records.accepted, 5 + 1 + 2);
    assert.equal(scan.records.zeroTokens, 1 + 1);
    assert.equal(scan.records.synthetic, 1);
    assert.equal(scan.records.unkeyed, 1);

    const again = await transcripts.scanUsage();
    assert.deepEqual(again.records, scan.records, "an unchanged tree counted differently");
  });

  it("starts a shrunk file's counts over with its records", async () => {
    write("first", [turn()]);
    const scan = await transcripts.scanUsage();
    assert.deepEqual(scan.records, {
      seen: 1 + 2,
      accepted: 1 + 2,
      synthetic: 0,
      zeroTokens: 1,
      unkeyed: 0,
    });
  });
});

describe("recordDrift", () => {
  const counts = (c: Partial<import("./transcripts").TranscriptRecordCounts>) => ({
    seen: 0,
    accepted: 0,
    synthetic: 0,
    zeroTokens: 0,
    unkeyed: 0,
    ...c,
  });

  it("reports nothing for the records this container's transcripts held", () => {
    // 2026-12-03: 184,509 assistant records, none rejected; 61,323 synthetic;
    // none of the rest with zero tokens; 82 with no request id.
    assert.deepEqual(
      transcripts.recordDrift(
        counts({ seen: 184_509, accepted: 184_509, synthetic: 61_323, unkeyed: 82 }),
      ),
      [],
    );
    assert.deepEqual(transcripts.recordDrift(counts({})), []);
  });

  it("reports a share only once it is past its threshold", () => {
    // 10 of 10,000 is 0.1% exactly: at the threshold, not past it.
    const at = counts({ seen: 10_000, accepted: 9_990 });
    assert.deepEqual(transcripts.recordDrift(at), []);
    const over = counts({ seen: 10_000, accepted: 9_989 });
    assert.deepEqual(transcripts.recordDrift(over), [
      { kind: "rejected", count: 11, of: 10_000 },
    ]);

    const unkeyedAt = counts({ seen: 10_000, accepted: 10_000, unkeyed: 100 });
    assert.deepEqual(transcripts.recordDrift(unkeyedAt), []);
    const unkeyedOver = counts({ seen: 10_000, accepted: 10_000, unkeyed: 101 });
    assert.deepEqual(transcripts.recordDrift(unkeyedOver), [
      { kind: "unkeyed", count: 101, of: 10_000 },
    ]);
  });

  it("leaves the CLI's own synthetic records out of the denominator", () => {
    // 2 of 1,000 requests is 0.2%; over all 2,000 accepted it would be 0.1% and
    // stay dark, which is how a third of today's records would hide a change.
    const c = counts({ seen: 2_000, accepted: 2_000, synthetic: 1_000, zeroTokens: 2 });
    assert.deepEqual(transcripts.recordDrift(c), [
      { kind: "zeroTokens", count: 2, of: 1_000 },
    ]);
  });
});
