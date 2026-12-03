import assert from "node:assert/strict";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

/**
 * Covers one thing: that a transcript is read in bounded pieces, and that
 * reading it that way changes no figure and none of the offset cache's rules.
 *
 * `readAppended` used to read a file's whole unread remainder into one buffer
 * and decode it into one string. Past V8's string limit (~512 MiB) the decode
 * threw on every scan, so one large session was missing from every window for
 * as long as it stayed on disk — under-reporting, the direction a budget guard
 * fails open in — and below the limit the buffer, the string and the split lines
 * coexisted at two to three times the file. A 512 MiB fixture is too large for
 * this suite, so what is pinned is the cause: no single read asks for more than
 * `TRANSCRIPT_READ_CHUNK_BYTES`, against a file of more than three of them.
 *
 * The rest is what splitting a read puts at risk, and every way of getting it
 * wrong is silent: a record cut by a read boundary dropped or parsed twice, a
 * multi-byte character cut by one decoded as U+FFFD into a project path, a line
 * longer than a whole read lost, a partial last line consumed, a shrunk file not
 * re-read. Each is asserted against the figures the fixture was written with.
 * Run against the whole-remainder reader (2026-12-03), every one of those
 * assertions passed and only the read-size one failed — which is the claim that
 * the totals are the old reader's on the same input.
 *
 * Its own file because `config.ts` reads `CLAUDE_HOME` at module load, and
 * because `fs.open` is replaced module-wide to see each read's length — the
 * device `transcriptScan.test.ts` uses to count descriptors.
 */

let transcripts: typeof import("./transcripts");
let root: string;
let file: string;
let chunk: number;

/** The longest read any handle was asked for. */
let largestRead = 0;
const realOpen = fsPromises.open;

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
/** Three bytes in UTF-8, so a read boundary can fall inside it. */
const WIDE = "日";
const PLAIN_CWD = "/work/plain";
/** The cwd whose character is cut by the first read boundary. */
const SPLIT_CWD = `/work/${WIDE}-split`;
/** The cwd of the record longer than a whole read. */
const LONG_CWD = `/work/${WIDE}-long`;

interface Written {
  line: Buffer;
  input: number;
  output: number;
  cacheRead: number;
  cwd: string;
}

let serial = 0;
function record(padChars: number, cwd: string): Written {
  const i = serial++;
  const input = 10 + (i % 7);
  const output = 100 + i;
  const cacheRead = 1_000 + 3 * i;
  // `cwd` after `message`, so the padding decides where its characters land.
  const json = JSON.stringify({
    type: "assistant",
    uuid: `u-${i}`,
    requestId: `req_${i}`,
    timestamp: new Date(NOW - 60_000 + i).toISOString(),
    sessionId: "chunked",
    message: {
      id: `msg_${i}`,
      model: "claude-opus-4-5-20251101",
      usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: cacheRead },
      content: [{ type: "text", text: "x".repeat(padChars) }],
    },
    cwd,
  });
  return { line: Buffer.from(`${json}\n`, "utf8"), input, output, cacheRead, cwd };
}

/** A record whose line is exactly `bytes` long, newline included. */
function recordOfLength(bytes: number, cwd: string): Written {
  const probe = record(0, cwd);
  serial--; // the probe only measured the frame
  const made = record(bytes - probe.line.length, cwd);
  assert.equal(made.line.length, bytes, "a record's frame changed length with its padding");
  return made;
}

/**
 * Records up to `end`, where the last one stops exactly at `end` so the next
 * line can be placed against a boundary.
 */
function fillTo(lines: Written[], at: number, end: number): number {
  const typical = 2_000;
  while (end - at > typical * 2) {
    const r = record(typical, PLAIN_CWD);
    lines.push(r);
    at += r.line.length;
  }
  const last = recordOfLength(end - at, PLAIN_CWD);
  lines.push(last);
  return at + last.line.length;
}

function totals(lines: readonly Written[]) {
  return {
    count: lines.length,
    input: lines.reduce((n, r) => n + r.input, 0),
    output: lines.reduce((n, r) => n + r.output, 0),
    cacheRead: lines.reduce((n, r) => n + r.cacheRead, 0),
  };
}

function scanned(entries: readonly import("./transcripts").UsageEntry[]) {
  return {
    count: entries.length,
    input: entries.reduce((n, e) => n + e.tokens.input, 0),
    output: entries.reduce((n, e) => n + e.tokens.output, 0),
    cacheRead: entries.reduce((n, e) => n + e.tokens.cacheRead, 0),
  };
}

let complete: Written[] = [];
/** The record the file ends partway through, unterminated. */
let partial: Written;
let partialCut: number;

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "uf-transcript-chunked-"));
  const projects = path.join(root, "claude", "projects", "chunked");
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

  (fsPromises as unknown as { open: unknown }).open = async (...args: unknown[]) => {
    const handle = await (
      realOpen as unknown as (...a: unknown[]) => Promise<
        Awaited<ReturnType<typeof realOpen>>
      >
    )(...args);
    return {
      read: (...a: unknown[]) => {
        const length = a[2];
        if (typeof length === "number" && length > largestRead) largestRead = length;
        return (handle.read as unknown as (...x: unknown[]) => unknown)(...a);
      },
      close: () => handle.close(),
    };
  };

  transcripts = await import("./transcripts");
  chunk = transcripts.TRANSCRIPT_READ_CHUNK_BYTES;

  // Laid out against the reader's own boundaries:
  //   1st boundary — falls one byte into a three-byte character of a cwd;
  //   2nd boundary — the last byte of the read before it is a newline;
  //   3rd boundary — inside a record longer than a whole read, so one read
  //                  carries no newline at all;
  // and the file ends partway through a record.
  const lines: Written[] = [];
  let at = 0;

  at = fillTo(lines, at, chunk - 10_000);
  const wide = Buffer.from(WIDE, "utf8");
  const probe = record(0, SPLIT_CWD);
  serial--; // the probe only measured where the character sits unpadded
  const straddling = record(chunk - 1 - at - probe.line.indexOf(wide), SPLIT_CWD);
  assert.equal(at + straddling.line.indexOf(wide), chunk - 1);
  lines.push(straddling);
  at += straddling.line.length;

  at = fillTo(lines, at, 2 * chunk);

  const long = record(chunk + chunk / 4, LONG_CWD);
  lines.push(long);
  at += long.line.length;
  assert.ok(at > 3 * chunk, "the long record does not reach past the third boundary");

  at = fillTo(lines, at, at + 200_000);
  complete = lines;

  partial = record(1_000, PLAIN_CWD);
  partialCut = Math.floor(partial.line.length / 2);
  file = path.join(projects, "chunked.jsonl");
  fs.writeFileSync(
    file,
    Buffer.concat([...lines.map((r) => r.line), partial.line.subarray(0, partialCut)]),
  );
});

after(() => {
  (fsPromises as unknown as { open: unknown }).open = realOpen;
  fs.rmSync(root, { recursive: true, force: true });
});

describe("a transcript larger than one read", () => {
  it("is read in pieces no larger than the chunk", async () => {
    const size = fs.statSync(file).size;
    assert.ok(size > 3 * chunk, "the fixture no longer spans three boundaries");

    await transcripts.scanUsage();

    assert.ok(largestRead > 0, "the reads were not observed");
    assert.ok(
      largestRead <= chunk,
      `one read asked for ${largestRead} bytes of a ${size}-byte file — the buffer ` +
        "is still sized to the file rather than bounded",
    );
  });

  it("totals what was written, across every boundary", async () => {
    const scan = await transcripts.scanUsage();
    assert.deepEqual(scanned(scan.entries), totals(complete));
    assert.deepEqual(scan.readFailures, []);
  });

  it("decodes a character cut by a read boundary whole", async () => {
    const scan = await transcripts.scanUsage();
    const projects = new Set(scan.entries.map((e) => e.project));
    assert.ok(projects.has(SPLIT_CWD), `no entry carries ${SPLIT_CWD}`);
    assert.ok(projects.has(LONG_CWD), `no entry carries ${LONG_CWD}`);
    for (const p of projects) assert.ok(!p.includes("�"), `${p} was decoded in halves`);
  });

  it("leaves a partial last line for the next pass, and reads it once it is whole", async () => {
    fs.appendFileSync(file, partial.line.subarray(partialCut));
    const scan = await transcripts.scanUsage();
    assert.deepEqual(scanned(scan.entries), totals([...complete, partial]));
  });

  it("starts over when the file shrinks", async () => {
    const kept = complete.slice(0, 10);
    fs.writeFileSync(file, Buffer.concat(kept.map((r) => r.line)));
    const scan = await transcripts.scanUsage();
    assert.deepEqual(scanned(scan.entries), totals(kept));
  });
});
