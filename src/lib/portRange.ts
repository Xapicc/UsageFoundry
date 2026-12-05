import fs from "node:fs";

/**
 * A per-run port block: the ports a run's servers may bind, and nothing else's.
 *
 * ## The interference this removes
 *
 * Every child of every run shares this container's network namespace and its
 * uid, so two runs that each reach for the same default port — 3000, 5173,
 * 8080 — collide, and the collision has a sharp edge: `SELF_HOSTING_NOTICE`
 * tells an agent whose bind failed to select on "the port you chose" with
 * `pgrep -f "$port"`, and a run that tried a port a *sibling* holds would
 * match the sibling's server and kill it. The notice can warn against
 * literals that match the whole fleet; it cannot know which port is another
 * run's, because nothing told the runs about each other's ports.
 *
 * A block per run does. Allocated once in `createRun` — frozen on
 * `runs.port_base` for `fileCostNotice`'s cached-prefix reason, and because a
 * claim re-taken between two cycles could collide with a claim taken in
 * between — handed to the cycle twice: as `UF_PORT_BASE` in its environment,
 * so the tooling it runs can default to it, and as a per-run sentence on the
 * appended prompt, so the model binds inside the block and the port-variable
 * recipe above it can only ever match processes this run started.
 *
 * ## What it does not do
 *
 * It is coordination, not a boundary. Nothing stops a run from binding
 * outside its block or from killing a sibling by some other pattern; the
 * codebase's own words for that residual are in `cycleInvocation.ts`'s
 * `PROCESS_KILLERS` doc, and a real boundary is a uid per slot or a namespace,
 * neither of which this container can grant (measured EPERM on `unshare`, and
 * a per-run uid breaks the commits that must land as the mount owner's). What
 * the block removes is the *accidental* half of run-to-run interference —
 * every default port two runs reach for from memory — which is the half that
 * was happening.
 *
 * ## The figures
 *
 * The block starts at 20000, above the ports an agent reaches for from memory
 * and below Linux's default ephemeral range (32768–60999), so the kernel never
 * picks one of these as an outbound connection's local port. Four ports is
 * deliberate — a run starts a dev server and perhaps a preview; a wide block
 * would be a wide surface for the same accident. The allocator walks blocks in
 * order and skips any port already listening (`/proc/net/tcp`, read by this
 * server, which needs no `ss` — the image deliberately lacks it) or held by a
 * run that has not settled, so a block is never handed out twice while both
 * runs live.
 *
 * ## Why the digits are safe on the argv
 *
 * The sentence is per-run text in the `tmpdirNotice` category: it names no
 * command, no verb beside the range is `kill`, and it tells the agent to bind
 * *to* the ports, never to match on them. `portRange.test.ts` holds that with
 * the same assertion `tmpdirNotice.test.ts` uses.
 */

/** Ports per run. Small on purpose — see the header. */
export const PORT_BLOCK_SIZE = 4;

/** First allocatable port. Above the defaults agents reach for; see the header. */
export const FIRST_PORT = 20000;

/** Last allocatable port, inclusive. Linux's ephemeral range starts at 32768. */
export const LAST_PORT = 32767;

/**
 * The listening ports named in one `/proc/net/tcp{,6}` table, or an empty set
 * for text that names none.
 *
 * Pure over the file's text so the parse is testable without a Linux procfs:
 * the header line (`sl local_address rem_address st …`) is skipped by its
 * first field, only state `0A` (`TCP_LISTEN`) counts, and the port is the hex
 * after the last colon of `local_address`. Established connections in other
 * states are not listening and do not reserve anything.
 */
export function listeningPortsFromProcNetTcp(text: string): Set<number> {
  const ports = new Set<number>();
  for (const line of text.split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4 || cols[0] === "sl") continue;
    if (cols[3] !== "0A") continue;
    const port = Number.parseInt(cols[1].slice(cols[1].lastIndexOf(":") + 1), 16);
    if (Number.isFinite(port)) ports.add(port);
  }
  return ports;
}

/**
 * What is listening on this machine right now, or nothing when that cannot be
 * read.
 *
 * Degradation is deliberate and one-directional: no procfs (a laptop running
 * `npm run dev`, the test suite) or an unreadable table yields an empty set,
 * and the allocator still avoids every live run's block — the listener check
 * only adds ports held by things *outside* this app. A miss here costs one
 * bind failure to something external, which the run's own fallback sentence
 * covers; refusing to allocate at all would cost every run its block.
 */
export function readListeningPorts(): Set<number> {
  if (process.platform !== "linux") return new Set();
  const ports = new Set<number>();
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    try {
      for (const port of listeningPortsFromProcNetTcp(fs.readFileSync(file, "utf8"))) {
        ports.add(port);
      }
    } catch {
      // No procfs, or no read of it: the other table may still have answered.
    }
  }
  return ports;
}

/**
 * The next free block's base port, or null when every block in the walk is
 * taken.
 *
 * Pure — the caller reads the procfs and the database — and unit-tested for
 * the failure the whole feature exists to prevent, which is silent: two runs
 * handed the same block collide on a port and neither one's log says why.
 *
 * @param o.listening ports already bound on this machine, skipped over.
 * @param o.takenBases bases of blocks live runs hold; each occupies
 *   `blockSize` ports from its base, the constant `createRun` allocated them
 *   at. A changed `PORT_BLOCK_SIZE` redefines what old bases cover, which is
 *   why the size is a module constant and not per-install configuration.
 */
export function allocatePortBase(o: {
  listening?: Iterable<number>;
  takenBases?: Iterable<number>;
  blockSize?: number;
  first?: number;
  last?: number;
}): number | null {
  const size = o.blockSize ?? PORT_BLOCK_SIZE;
  const first = o.first ?? FIRST_PORT;
  const last = o.last ?? LAST_PORT;
  const taken = new Set<number>(o.listening ?? []);
  for (const base of o.takenBases ?? []) {
    for (let port = base; port < base + size; port++) taken.add(port);
  }
  for (let base = first; base + size - 1 <= last; base += size) {
    let free = true;
    for (let port = base; port < base + size; port++) {
      if (taken.has(port)) {
        free = false;
        break;
      }
    }
    if (free) return base;
  }
  return null;
}

/**
 * The sentence a run with this block is told.
 *
 * One line, no command, no verb beside the range that could read as one —
 * the property `tmpdirNotice`'s digits share, asserted beside them. It ends
 * on the fallback deliberately: a block every port of which something outside
 * this app holds would otherwise leave the agent with a range it cannot use
 * and no instruction, which is the bind-failed-then-guess failure this
 * feature exists to remove.
 */
export function renderPortNotice(base: number, blockSize: number = PORT_BLOCK_SIZE): string {
  return (
    `Bind any server you start — a dev server, a preview, a test harness — to a port in this run's ` +
    `reserved range, ${base} through ${base + blockSize - 1}. No other run uses ports in this range, ` +
    `so anything listening on one of them is a process you started yourself. If something outside ` +
    `this app holds every port in the range, choose a free port elsewhere and record its pid before ` +
    `starting the server.`
  );
}