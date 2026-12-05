import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { buildArgs, buildCodexArgs, codexPromptPreamble, piSystemPrompt } from "./cycleInvocation";
import {
  FIRST_PORT,
  LAST_PORT,
  PORT_BLOCK_SIZE,
  allocatePortBase,
  listeningPortsFromProcNetTcp,
  renderPortNotice,
} from "./portRange";

/**
 * The per-run port block, and the two failures that make it worth a test file.
 *
 * **A repeated block is the silent one.** Two runs handed the same base bind
 * the same port, one of them fails to bind, and nothing anywhere says the
 * allocator is why — the run reads as a flaky dev server. The whole of the
 * allocation logic is therefore pure and pinned here: what counts as taken,
 * what a block covers, and what the walk does when the first blocks are held.
 *
 * **The sentence rides every sibling's command line**, so its digits are held
 * to the price list's property, with `tmpdirNotice.test.ts`'s own assertion:
 * nothing beside the range reads as a command.
 */

// A /proc/net/tcp table: the header, two listeners in the two address forms,
// an established connection and a time-wait, and a row with a short field
// count. 0x1F90 is 8080 and 0x0BB8 is 3000 — the two ports an agent reaches
// for from memory, which is the point of the fixture.
const TCP_TABLE = [
  "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
  "   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1234567    1 0000000000000000 100 0 0 10 0",
  "   1: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000        0 2345678    1 0000000000000000 100 0 0 10 0",
  "   2: 0100007F:1F90 0100007F:0BB8 01 00000000:00000000 00:00000000 00000000     0        0 3456789    1 0000000000000000 100 0 0 10 0",
  "   3: 0100007F:9C40 0100007F:0BB8 06 00000000:00000000 00:00000000 00000000     0        0 4567890    1 0000000000000000 100 0 0 10 0",
].join("\n");

const TCP6_TABLE = [
  "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
  "   0: 00000000000000000000000000000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 5678901    1 0000000000000000 100 0 0 10 0",
].join("\n");

describe("listeningPortsFromProcNetTcp", () => {
  it("counts listeners in both address forms and nothing else", () => {
    // 0BB8 and 1F90 are listeners; the 01 (established) and 06 (time-wait)
    // rows hold no port reservation, the header is not a row, and the tcp6
    // form parses the same way off its 32-hex-digit address.
    const ports = new Set([...listeningPortsFromProcNetTcp(TCP_TABLE), ...listeningPortsFromProcNetTcp(TCP6_TABLE)]);
    assert.deepEqual([...ports].sort((a, b) => a - b), [3000, 8080]);
  });

  it("reads nothing from an empty or absent table", () => {
    assert.equal(listeningPortsFromProcNetTcp("").size, 0);
    assert.equal(listeningPortsFromProcNetTcp("  sl  local_address rem_address   st\n").size, 0);
  });
});

describe("allocatePortBase", () => {
  it("hands out the first block when nothing is held", () => {
    assert.equal(allocatePortBase({}), FIRST_PORT);
  });

  it("skips a block a live run holds, whole", () => {
    // 20000 is held; the next answer is the next block, not the next port.
    assert.equal(allocatePortBase({ takenBases: [FIRST_PORT] }), FIRST_PORT + PORT_BLOCK_SIZE);
  });

  it("skips a block a listener sits in, even mid-block", () => {
    // A listening port inside 20000-20003 rules the whole block out: the run
    // that holds the block should find its own ports free.
    assert.equal(allocatePortBase({ listening: [FIRST_PORT + 2] }), FIRST_PORT + PORT_BLOCK_SIZE);
  });

  it("walks past held and listening blocks together", () => {
    const base = allocatePortBase({
      listening: [FIRST_PORT, FIRST_PORT + PORT_BLOCK_SIZE + 1],
      takenBases: [FIRST_PORT, FIRST_PORT + PORT_BLOCK_SIZE],
    });
    assert.equal(base, FIRST_PORT + 2 * PORT_BLOCK_SIZE);
  });

  it("answers null when the walk runs out of room", () => {
    // The last block must fit under `last`; a range that cannot hold one has
    // no answer, and `createRun` degrades that to no block rather than a guess.
    assert.equal(allocatePortBase({ first: LAST_PORT - 2, last: LAST_PORT }), null);
  });
});

describe("renderPortNotice", () => {
  it("names the run's own block", () => {
    const notice = renderPortNotice(20004);
    assert.ok(notice.includes("20004 through 20007"));
    assert.ok(!notice.includes("20000"), "the sentence carries this run's block and no other");
  });

  it("offers an agent nothing to match a process on", () => {
    // The same assertion `tmpdirNotice.test.ts` makes of its sentence: the
    // digits are inert while nothing beside them reads as a command, and the
    // verb near the range is `bind`, never a selector.
    const notice = renderPortNotice(FIRST_PORT);
    assert.doesNotMatch(notice, /\bp?kill(all)?\b|\bpgrep\b|\bps -|\$\(|\s-f\b/);
    assert.equal(notice.includes("\n"), false, "one sentence-group, not a block");
    assert.ok(notice.length < 420, "every character is re-read on every turn");
  });
});

describe("the notice on a cycle's argv", () => {
  const base = {
    prompt: "do the thing",
    model: null,
    permissionMode: "acceptEdits" as const,
    resumeSessionId: null,
    maxRunCostUSD: null,
    maxRunCostFactor: null,
    spentGuardUSD: 0,
    headroomUSD: null,
  };
  const stored = renderPortNotice(FIRST_PORT);

  function appended(args: string[]): string {
    return args[args.indexOf("--append-system-prompt") + 1] ?? "";
  }

  it("is the same bytes on every cycle of a run, resumed or not", () => {
    // Rendered from the stored base, so nothing that varies across a run —
    // the resume id, the guard figure — may reach it.
    const opening = appended(buildArgs({ ...base, isolated: true, portNotice: stored }));
    const later = appended(
      buildArgs({ ...base, isolated: true, resumeSessionId: "sess-1", spentGuardUSD: 3.5, portNotice: stored }),
    );
    assert.equal(later, opening);
    assert.ok(opening.endsWith(stored), "the notice must reach the flag");
  });

  it("rides after the $TMPDIR notice and never displaces it", () => {
    const tmpdir = "In sandboxed Bash commands $TMPDIR is /tmp/claude-1000.";
    const said = appended(
      buildArgs({ ...base, isolated: true, tmpdirNotice: tmpdir, portNotice: stored }),
    );
    assert.ok(said.endsWith(`${tmpdir}\n\n${stored}`));
    const without = appended(buildArgs({ ...base, isolated: true, tmpdirNotice: tmpdir }));
    assert.ok(said.startsWith(without), "the stored $TMPDIR notice keeps its bytes and its place");
  });

  it("leaves the prompt byte-identical for a run with no block", () => {
    // Every run created before `runs.port_base` reads null here, and so does a
    // run whose block could not be allocated. The prompt for those has to be
    // the exact string this app sent before the feature — trailing blank lines
    // included — or a run mid-flight across a deploy pays a cold prefix.
    const without = appended(buildArgs({ ...base, isolated: true }));
    for (const portNotice of [undefined, null, "", "   \n  "]) {
      assert.equal(
        appended(buildArgs({ ...base, isolated: true, portNotice })),
        without,
      );
    }
  });

  it("rides a Codex cycle's in-band preamble too", () => {
    // The block is provider-independent: a Codex run starts servers as well.
    const prompt = buildCodexArgs({
      ...base,
      isolated: true,
      permissionMode: "acceptEdits",
      portNotice: stored,
      prompt: "do the thing",
    }) as unknown as string[];
    // The prompt is the last argument and carries the preamble in-band.
    const inBand = prompt[prompt.length - 1] ?? "";
    assert.ok(inBand.includes(stored));
    assert.ok(inBand.startsWith("You are running inside a long-lived server process"));
  });

  it("rides a Pi cycle's appended prompt, ahead of the local notices", () => {
    // `piSystemPrompt` holds the rest of its set byte for byte to
    // `codexPromptPreamble`; the port notice joins both sides, so the identity
    // survives it.
    assert.ok(piSystemPrompt({ portNotice: stored }, false, "/w").includes(stored));
    assert.equal(
      piSystemPrompt({ portNotice: stored }, false, "/w"),
      `${codexPromptPreamble(null, false, stored)}${piSystemPrompt({}, false, "/w").slice(codexPromptPreamble(null, false).length)}`,
    );
  });
});