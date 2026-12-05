import fs from "node:fs/promises";
import path from "node:path";
import { PROJECTS_DIR, TRANSCRIPT_CACHE_MAX_ENTRIES } from "./config";
import {
  type TokenCounts,
  cacheWriteTokens,
  costOf,
  guardCostOf,
  resolvePrice,
  totalTokens,
} from "./pricing";
import { type ToolCall, parseToolRecord } from "./toolComposition";

/**
 * Reads Claude Code's local session transcripts and turns them into billable
 * usage entries.
 *
 * There is no public API for Claude Code subscription usage, so the transcripts
 * under ~/.claude/projects are the only local source of truth. Two properties
 * of that format drive the design here:
 *
 *  1. The same assistant message is frequently written more than once (resumed
 *     sessions, sidechain replay, snapshot rewrites, and one line per content
 *     block within a single turn). Every duplicate carries an identical
 *     `message.id` + `requestId` pair, so that pair is the dedupe key. Summing
 *     without it roughly doubles reported usage. The duplicates are not all
 *     identical, though — see the resolution rule at the dedupe site, which is
 *     why it keeps the record with the most output rather than the first.
 *
 *  2. Files are append-only, so we track a byte offset per file and parse only
 *     the newly written bytes on each refresh. A full re-parse of a busy
 *     ~/.claude is slow enough to be noticeable in a polling dashboard.
 *
 *  3. What (2) buys is paid for in memory, so the retention is bounded. Holding
 *     every record ever parsed is what made the offset cheap, and it is also a
 *     heap that only grows: at ~153 bytes a record it reaches the ceiling
 *     `UF_NODE_HEAP_MB` states and aborts the process. Past
 *     `TRANSCRIPT_CACHE_MAX_ENTRIES` the coldest files are dropped whole —
 *     records *and* offset — so a later scan re-reads them and derives the same
 *     records again. Never the other way round:
 *     keeping the offset and discarding the records would be cheaper and would
 *     silently understate every window, which is the one direction a budget
 *     guard must not fail in.
 *
 *  4. Most of what a record holds is a string that thousands of other records
 *     hold too, so the repeated ones are interned — see `intern`. `JSON.parse`
 *     allocates a fresh string per occurrence, and a model id, a `cwd` and a
 *     session id are written on every turn of a session. It is a third of what
 *     the cache holds: 230.4 bytes a record before it, 153.1 after.
 */

export interface UsageEntry {
  /** Dedupe key: `${messageId}:${requestId}`. */
  key: string;
  /**
   * The API request this turn answered, or `""` when the record carried none.
   *
   * Half of `key` already, and exposed on its own because it is the identifier
   * a request is known by outside these files. Splitting `key` on a colon to
   * get it back would work until a message id contained one.
   */
  requestId: string;
  /** Epoch milliseconds. */
  ts: number;
  model: string;
  tokens: TokenCounts;
  costUSD: number;
  /**
   * Same cost, but every figure the record left ambiguous takes its dearest
   * reading: an unpriced model is charged the fallback rate instead of $0, and
   * a cache write with no declared lifetime is charged at the 1h rate rather
   * than the 5m one. What the budget guard spends against; the dashboard draws
   * it as the upper end of a meter's span, never as a dollar figure of its own.
   * Identical to `costUSD` only when neither of those is in play.
   */
  costGuardUSD: number;
  /** Absolute path of the project the session ran in. */
  project: string;
  sessionId: string;
  /** Sub-agent turns, which bill separately from the main thread. */
  isSidechain: boolean;
  speed?: string;
  serviceTier?: string;
  /**
   * Sub-agent that produced the turn (`Explore`, `workflow-subagent`, …), or
   * undefined for main-thread work. Claude Code records this itself; it is a
   * finer split than `isSidechain`, which only says "not the main thread".
   */
  agent?: string;
  /**
   * Which Claude Code surface produced the turn (`cli`, `sdk-cli`, …).
   *
   * Reported so the UI can state exactly what is covered. Only Claude Code
   * writes these transcripts — Cowork, Claude Desktop, web, and mobile consume
   * the same shared limits but leave nothing local to read.
   */
  entrypoint?: string;
  /** True when the model string had no known price — cost is a floor, not exact. */
  unpriced: boolean;
}

interface FileCacheEntry {
  /** Byte offset up to which we have parsed complete lines. */
  offset: number;
  /** Size at last read, used to detect truncation/rotation. */
  size: number;
  cwd: string;
  entries: UsageEntry[];
  /**
   * The composition reading's own records, retained for `entries`' reason.
   *
   * A second array rather than a field on `UsageEntry`, which is the invariant
   * `parseCompactionBoundary` states and this one is bound by: every consumer
   * of that array treats a member as a billable turn, and a `tool_result` is
   * not one. They are held here because the offset cache means a later scan
   * re-parses only the appended bytes, so a call parsed three passes ago has to
   * survive to be counted — and because the cross-file dedupe that makes the
   * total honest needs the call's own id, which only the record carries.
   */
  toolCalls: ToolCall[];
  /**
   * `tool_use.id` → index in `toolCalls`, for calls whose result has not
   * arrived yet.
   *
   * Only the *unanswered* ones, which is what keeps this from being a second
   * 60,000-entry map beside the array: a result is always written after the
   * call it answers, so within a pass this drains as it goes and what survives
   * to the next one is the tail of a live session plus whatever a kill left
   * unanswered. An entry is deleted the moment it is filled in, so a session
   * that ends cleanly leaves nothing here at all.
   */
  pendingToolCalls: Map<string, number>;
  /**
   * What the reader made of every line folded into `entries`, kept with them
   * for their reason: a later scan parses only the appended bytes, so a count
   * taken three passes ago has to survive to be summed. Reset with the entry
   * when the file is re-read from byte 0, so it never counts a line twice.
   */
  records: TranscriptRecordCounts;
  /**
   * Newest timestamp in `entries`, or 0 when it holds none.
   *
   * Only eviction reads it, and it is kept here rather than derived because the
   * array is the thing being measured: a scan that walked every entry of every
   * file to decide what to drop would be paying the cost the cache exists to
   * avoid.
   */
  lastTs: number;
}

/**
 * What the reader made of the records it was handed.
 *
 * The canary for a change in what Claude Code writes. Every field `parseLine`
 * reads defaults to nothing so that a half-flushed record cannot throw inside a
 * scan, and the price of that is a renamed field reading as a real figure: a
 * record whose `usage` moved is dropped, one whose token fields were renamed is
 * a turn of zero tokens at $0, and one without a `requestId` gets a key of its
 * own and is counted once per copy. Each looks like a quiet week, so these are
 * counted rather than inferred, per line written rather than per turn kept —
 * the dedupe would fold a renamed field's copies together and hide the share.
 */
export interface TranscriptRecordCounts {
  /**
   * Lines that were, or could have been, a turn: every `type: "assistant"`
   * record, and every complete line that did not parse as a JSON object.
   */
  seen: number;
  /** Of those, the ones that became a usage entry; the rest count as nothing. */
  accepted: number;
  /**
   * Accepted records the CLI wrote itself rather than received from the API
   * (model `<synthetic>`): zero tokens and no request id by construction. Kept
   * out of the two counts below and out of their denominators, because since
   * CLI 2.1.332 they are most of what it writes and would light the notice on
   * every install.
   */
  synthetic: number;
  /** Accepted, not synthetic, and zero in every token field. */
  zeroTokens: number;
  /** Accepted, not synthetic, and missing either half of the dedupe key. */
  unkeyed: number;
  /**
   * Records under a `type` other than `"assistant"` that carried a
   * `message.usage` object.
   *
   * The one format change none of the counts above can see, because they are
   * all shares of what the reader *recognised*: a CLI that renamed the `type`
   * value itself drops every turn into the uncounted, `seen` stops growing, no
   * share moves and the dashboard shows a quiet week. A token count on a record
   * of another type is the direct sign — a turn is the only thing that has one,
   * and a tool result is not read as carrying one — so it trips at any count and
   * carries no threshold.
   *
   * The zero it expects is **not measured**: the 2026-12-03 reading of this
   * install's transcripts classified every line and named only `assistant`
   * (`docs/verification/metering-and-cost.md`, under "Not yet verified by hand").
   */
  foreignUsage: number;
  /**
   * Every parsed line, tallied by its `type`: the vocabulary this disk's CLI is
   * writing right now, and the count whose *keys* move under a rename of the
   * `type` value itself — the mass moves to a new key and `"assistant"` shrinks.
   * Every share above is of what the reader *recognised* and so moves nowhere;
   * `foreignUsage` reports the same change, as a number rather than as a name.
   *
   * Lines that did not parse are not in it — `seen` already counts those — and a
   * parsed object whose `type` is missing, empty or not a string lands on
   * `UNTYPED_RECORD_KEY`, which is a format change of its own rather than a
   * type worth a key of its own.
   *
   * Read it off `/api/usage`'s `meta.records` beside `foreignUsage`: the tally
   * says which types exist, `foreignUsage` says whether any of them but
   * `"assistant"` carries token counts.
   */
  types: Record<string, number>;
}

/** Past this share, records that yielded nothing — unread, or zero tokens — are reported. */
const RECORD_DRIFT_SHARE_UNREAD = 0.001;
/** Past this share, records with no dedupe key are reported. */
const RECORD_DRIFT_SHARE_UNKEYED = 0.01;

/** The tally key for a parsed record with no usable `type`: missing, empty, or not a string. */
const UNTYPED_RECORD_KEY = "(no type)";

/** One share that crossed its threshold: `count` records of `of`. */
export interface RecordDrift {
  kind: "rejected" | "zeroTokens" | "unkeyed" | "foreignUsage";
  count: number;
  of: number;
}

/**
 * Which shares of a scan's records look like a format the reader no longer
 * understands. Empty is the normal case.
 *
 * A notice and never a guard input: nothing a guard reads changes with it, and
 * it must not — a share is a symptom, and the records it counts are already
 * what the figures are made of.
 *
 * The thresholds come from every transcript in this app's development
 * container on 2026-12-03 (CLI 2.1.310–2.1.335, 4,013 files):
 * 0 of 184,509 records rejected, 0 of 123,186 non-synthetic records with zero
 * tokens, and 82 (0.067%) with no request id, all one local-model session's.
 * The two that understate a window — the direction a guard fails open in —
 * are 0 today, so they trip at 0.1%; the one that overstates trips at 1%,
 * fifteen times today's share. The shares are over every record on disk, so
 * a format change trips them after that fraction of the history has been
 * written in it — about 45 minutes and 7 hours of steady use against a 30-day
 * history — and not on its first record.
 */
export function recordDrift(c: TranscriptRecordCounts): RecordDrift[] {
  const requests = c.accepted - c.synthetic;
  const shares: (RecordDrift & { over: number })[] = [
    { kind: "rejected", count: c.seen - c.accepted, of: c.seen, over: RECORD_DRIFT_SHARE_UNREAD },
    { kind: "zeroTokens", count: c.zeroTokens, of: requests, over: RECORD_DRIFT_SHARE_UNREAD },
    { kind: "unkeyed", count: c.unkeyed, of: requests, over: RECORD_DRIFT_SHARE_UNKEYED },
    // `over: 0` is the whole of the rule — the filter below reports it as soon
    // as there is one — and no threshold belongs here, because the share is 0
    // today and near 1 under a renamed `type` with nothing meaningful in
    // between. `of` is every record that carried token counts at all, so the
    // notice reads "N of N" only once the whole history is in the new format;
    // until then it also counts the turns read before the change.
    { kind: "foreignUsage", count: c.foreignUsage, of: c.accepted + c.foreignUsage, over: 0 },
  ];
  return shares
    .filter((s) => s.of > 0 && s.count / s.of > s.over)
    .map(({ kind, count, of }) => ({ kind, count, of }));
}

function emptyRecordCounts(): TranscriptRecordCounts {
  return {
    seen: 0,
    accepted: 0,
    synthetic: 0,
    zeroTokens: 0,
    unkeyed: 0,
    foreignUsage: 0,
    types: {},
  };
}

// Persist across hot reloads in dev; a fresh Map per module evaluation would
// silently re-parse every transcript on each request.
//
// A **new key** each time the shape at it changes — `__ufTranscriptCache`, then
// `V2` for `toolCalls`, `V3` for `records`, `V4` for the count `records` gained
// on a renamed `type`, `V5` for the per-`type` tally it gained beside it —
// because `??=` only initialises when the key is absent, so a pre-upgrade entry
// would survive a dev hot reload and every pass over it would throw on a field
// that is not there. That is `__ufInterrupts`' rule, and the cost of obeying it
// is one full re-read of the tree after an upgrade — the same cost every
// container restart already pays.
const globalCache = globalThis as unknown as {
  __ufTranscriptCacheV5?: Map<string, FileCacheEntry>;
  __ufTranscriptCacheStats?: { evictions: number };
};
const cache: Map<string, FileCacheEntry> =
  globalCache.__ufTranscriptCacheV5 ??
  (globalCache.__ufTranscriptCacheV5 = new Map());
/** Pinned beside the cache it counts, for that Map's reason. */
const cacheStats =
  globalCache.__ufTranscriptCacheStats ??
  (globalCache.__ufTranscriptCacheStats = { evictions: 0 });

/**
 * One copy of each repeated string, shared by every record that holds it.
 *
 * `JSON.parse` allocates a fresh string per occurrence, so a cache holding a
 * quarter of a million turns held a quarter of a million separate copies of a
 * handful of distinct model ids, and one copy of a session id per turn of that
 * session. Measured on this install's corpus (2,291 files, 219,991 turns and
 * 135,701 tool calls): the ten repeated fields below hold **1,676** distinct
 * values between them — 1,313 session ids, 278 checkout paths and 85 everything
 * else — and interning them took the cache from 230.4 to 153.1 bytes a record.
 * A third of it, for a table holding 62,928 characters.
 *
 * **Only fields whose distinct values are few.** `key` and `requestId` are one
 * per turn, so a table of them would hold a reference per record for ever and
 * cost more than the duplicates it removed; they are deliberately not here.
 *
 * Pinned on `globalThis` for the cache's reason, and it is the same reason
 * rather than a habit: an unpinned table would be rebuilt on a dev hot reload
 * while the cache it serves survived, so every value re-interned to a *second*
 * copy that the surviving records do not share, and the saving would silently
 * halve on every reload.
 */
const globalIntern = globalThis as unknown as {
  __ufTranscriptIntern?: Map<string, string>;
};
const interned: Map<string, string> =
  globalIntern.__ufTranscriptIntern ??
  (globalIntern.__ufTranscriptIntern = new Map());

/**
 * Most distinct strings the table holds before it starts over.
 *
 * Two of the interned fields — `project` and `sessionId` — have a distinct
 * value per checkout and per session rather than a fixed vocabulary, so the
 * table is the one thing here that would otherwise grow for the life of the
 * process: a swept transcript's session id would stay in it after the records
 * that named it had been evicted. Twelve times the 1,676 this corpus needs, so
 * roughly 2 MB of table at the cap against the 27 MB interning saves at the
 * cache's own bound.
 *
 * Cleared rather than evicted from, because interning is an optimisation and
 * dropping the table costs nothing but a re-intern: every string already handed
 * out stays valid, and the records holding it go on sharing it with each other.
 */
export const INTERN_MAX_ENTRIES = 20_000;

/**
 * The shared copy of `value`, or `value` itself when it is the first seen.
 *
 * Exported for its own test and for no caller, `readTokens`' grounds: both of
 * its contracts fail silently. A table that returned a *different* string would
 * corrupt a model id or a session id with nothing anywhere throwing, and a
 * table that never started over would be the growth term this module exists to
 * bound, one level down.
 */
export function intern(value: string): string {
  const seen = interned.get(value);
  if (seen !== undefined) return seen;
  if (interned.size >= INTERN_MAX_ENTRIES) interned.clear();
  interned.set(value, value);
  return value;
}

/** `intern` for the fields a record may leave out entirely. */
function internOptional(value: string | undefined): string | undefined {
  return value === undefined ? undefined : intern(value);
}

/**
 * In-flight refreshes, keyed by file, so overlapping scans never parse the same
 * appended bytes twice.
 *
 * `readAppended` reads a file's byte offset and writes it back with four awaits
 * in between, pushing parsed records into the shared `entries` array. Two scans
 * that overlap — and they routinely do, since the run loop scans before every
 * work cycle while the dashboard polls every minute or two — both read the
 * same stale offset, read the same bytes, and append the same records.
 * Cross-file dedupe in `scanUsage` hides that from the totals, so it is
 * invisible in the UI, but the cached array grows without bound and every
 * later scan gets slower, which widens the window that caused it.
 *
 * Sharing one promise makes the second caller reuse the first one's parse. Its
 * view is at most one refresh stale, which is well inside the lag transcripts
 * already have against a live session.
 */
const globalInflight = globalThis as unknown as {
  __ufTranscriptInflight?: Map<string, Promise<FileCacheEntry>>;
  __ufScanInflight?: Promise<ScanResult> | null;
};
const inflight: Map<string, Promise<FileCacheEntry>> =
  globalInflight.__ufTranscriptInflight ??
  (globalInflight.__ufTranscriptInflight = new Map());

/**
 * The previous scan's inputs beside the answer they produced, so a tree that
 * has not changed is not deduped and sorted a second time.
 *
 * The dedupe is two Maps over every record in the cache and the sort is an
 * `O(n log n)` over all of them; together they are 55% of the self time of a
 * warm scan on this operator's corpus (68,665 turns and 83,584 tool calls, 70 ms
 * a scan). Nothing else in `runScan` scales with the corpus that way, and the
 * dashboard polls every minute or two while the run loop scans before every
 * work cycle — so the same answer was being rebuilt from the same bytes
 * several times a second.
 *
 * **Keyed on byte size, per file, in walk order.** That is not an approximation
 * of freshness, it is the same test `readAppended` already makes: it returns the
 * cached `FileCacheEntry` untouched when `stat.size` has not moved past the
 * offset it holds. So an unchanged size means the entry the dedupe would read is
 * the identical object with the identical contents, and the dedupe and the sort
 * are pure functions of exactly those. This is therefore *exactly* as fresh as
 * the offset cache underneath it — a same-size in-place rewrite is invisible to
 * both, and to neither more than the other.
 *
 * Size rather than either array's length: a `tool_result` line arriving for a
 * call parsed on an earlier pass rewrites that call's `resultChars` in place,
 * changing what the dedupe sees while leaving both counts where they were. The
 * byte count is the only one of the three that cannot miss it.
 *
 * The file list is compared too, and in order — `runScan`'s tie-breaks resolve
 * against which file came first, so a reordered walk is a different answer even
 * when every size matches.
 */
// `V2` since `ScanResult` gained `records`, for the cache's reason above: a
// pre-upgrade memo matches an unchanged tree and would be served without them.
const globalScanMemo = globalThis as unknown as {
  __ufScanMemoV2?: {
    files: readonly string[];
    sizes: readonly number[];
    result: ScanResult;
  } | null;
};

/**
 * Something under the projects directory could not be read.
 *
 * Carried rather than swallowed because every one of these shortens the entry
 * list a scan answers with, and a short entry list understates every window —
 * which is the direction that lets `evaluateBudget` admit a run it should have
 * refused. A file with nothing new in it and a file that could not be opened
 * both used to look like the same `null`.
 */
export interface ScanReadFailure {
  /** Absolute path of the file or directory. */
  path: string;
  message: string;
}

function failureMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * One directory of the walk, holding its children in `readdir` order.
 *
 * A `.jsonl` file is its own path and a subdirectory is a node whose entries a
 * later level fills in, so walking this structure in order reproduces exactly
 * the sequence the depth-first walk emitted — see `listTranscriptFiles`.
 */
interface WalkNode {
  dir: string;
  entries: Array<string | WalkNode>;
  /** Set when this directory's own `readdir` failed; it then has no entries. */
  failure?: ScanReadFailure;
}

/** Read one directory, returning the subdirectories the next level must read. */
async function readWalkLevel(node: WalkNode): Promise<WalkNode[]> {
  let dirents;
  try {
    dirents = await fs.readdir(node.dir, { withFileTypes: true });
  } catch (err) {
    // A missing projects directory is the ordinary state of a fresh install
    // and says nothing; an unreadable one hides however many transcripts are
    // under it. Reported apart because only the second is a short history.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      node.failure = { path: node.dir, message: failureMessage(err) };
    }
    return [];
  }

  const children: WalkNode[] = [];
  for (const d of dirents) {
    const full = path.join(node.dir, d.name);
    if (d.isDirectory()) {
      const child: WalkNode = { dir: full, entries: [] };
      node.entries.push(child);
      children.push(child);
    } else if (d.isFile() && d.name.endsWith(".jsonl")) {
      node.entries.push(full);
    }
  }
  return children;
}

/** Depth-first over a walked tree, which is the order the serial walk emitted. */
function flattenWalk(
  node: WalkNode,
  files: string[],
  failures: ScanReadFailure[],
): void {
  // Before the entries, because the serial walk pushed a directory's failure at
  // the point it descended into it — where that subtree's files would have been.
  if (node.failure) failures.push(node.failure);
  for (const entry of node.entries) {
    if (typeof entry === "string") files.push(entry);
    else flattenWalk(entry, files, failures);
  }
}

/**
 * Collect *.jsonl paths under the projects directory, one directory level at a
 * time.
 *
 * This walk costs more than everything it feeds. Measured in the container
 * against this install's tree — 505 directories, 2,185 files, 1,174 transcripts
 * — recursing serially took 105-121 ms, where the 1,174 `fs.stat` it enables
 * take 9 ms, the cross-file dedupe 8 ms and the final sort 3 ms. It is on no
 * rare path: it is the bulk of `GET /api/usage` at 164-186 ms, the bulk of a
 * warm `/api/status` answering 950 bytes in 157-195 ms, and the live budget
 * guard walks it too. Running each level through `mapWithLimit` measured 49 ms.
 * `fs.readdir(recursive: true)` measured 103-106 ms — no better, because it
 * recurses serially inside libuv as well.
 *
 * **The order it answers with is the depth-first one, unchanged.** Only the
 * scheduling moved. `runScan` maps over this list and resolves a shared dedupe
 * key by keeping the record with the most output, so file order decides which
 * record survives a tie, and `Array.prototype.sort` is stable, so it also
 * decides where two turns sharing a millisecond land. None of that is a property
 * anybody chose — `readdir` order is the filesystem's — but it is one this
 * module's numbers move with, so the level walk keeps each directory's children
 * in `readdir` order and `flattenWalk` reassembles them rather than the walk
 * emitting files in whatever order the levels happen to finish.
 *
 * Exported for `transcriptWalk.test.ts`, which has no other way to see that
 * order.
 */
export async function listTranscriptFiles(
  root: string,
): Promise<{ files: string[]; failures: ScanReadFailure[] }> {
  const rootNode: WalkNode = { dir: root, entries: [] };
  let level: WalkNode[] = [rootNode];
  while (level.length > 0) {
    level = (await mapWithLimit(level, WALK_CONCURRENCY, readWalkLevel)).flat();
  }

  const files: string[] = [];
  const failures: ScanReadFailure[] = [];
  flattenWalk(rootNode, files, failures);
  return { files, failures };
}

/**
 * One `usage` block as this app counts tokens.
 *
 * Exported for `transcripts.test.ts` on the footing `listTranscriptFiles` has:
 * every caller reaches it through a directory walk, and the one decision worth
 * pinning — where cache creation with no declared TTL goes — is invisible from
 * the outside, since a record whose whole write volume was mispriced by a third
 * still parses, still totals and still renders.
 */
export function readTokens(usage: Record<string, unknown>): TokenCounts {
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const cacheCreation = (usage.cache_creation ?? {}) as Record<string, unknown>;

  const declared5m = num(cacheCreation.ephemeral_5m_input_tokens);
  const declared1h = num(cacheCreation.ephemeral_1h_input_tokens);
  const totalCreate = num(usage.cache_creation_input_tokens);

  // Older records carry only the aggregate `cache_creation_input_tokens` with
  // no TTL split, and so does any `~/.claude` tree copied from a machine whose
  // CLI predates it. That volume is carried in its own field rather than folded
  // into either class: 5m writes cost 1.25x input and 1h writes 2.00x, cache
  // writes are ~48% of the bill, and putting all of it in the cheaper bucket is
  // a distribution chosen for its direction, not the absence of one.
  //
  // `costOf` still prices it at 1.25x — the shown figure understates rather
  // than guesses — while `guardCostOf` prices it at 2.00x, so a ceiling is
  // bounded from above and the meters' hatched span draws the gap. The
  // dashboard names the volume in a banner beside the unpriced-models one,
  // which is what a hatch on its own cannot say. Said here because the previous
  // comment claimed that flag while no field carried the volume as far as a
  // page, and a comment asserting a safeguard that does not exist is how this
  // stayed invisible.
  const split = declared5m + declared1h;
  const unattributed = Math.max(0, totalCreate - split);

  return {
    input: num(usage.input_tokens),
    output: num(usage.output_tokens),
    cacheRead: num(usage.cache_read_input_tokens),
    cacheWrite5m: declared5m,
    cacheWrite1h: declared1h,
    cacheWriteUnattributed: unattributed,
  };
}

/** Whether a record carries both halves of the dedupe key `parseLine` builds. */
function hasDedupeKey(rec: Record<string, unknown>): boolean {
  const message = rec.message as Record<string, unknown> | undefined;
  return (
    typeof message?.id === "string" &&
    message.id !== "" &&
    typeof rec.requestId === "string" &&
    rec.requestId !== ""
  );
}

/** The model the CLI names on a turn it wrote itself rather than received. */
const SYNTHETIC_MODEL = "<synthetic>";

/**
 * Whether a parsed record carries a token-count block at all.
 *
 * `parseLine` reaches the same object through `rec.message.usage`; this is the
 * question asked of records it throws away, where "is there a usage block" is
 * the only evidence that the record was a turn.
 */
function carriesUsageBlock(rec: Record<string, unknown>): boolean {
  const message = rec.message as Record<string, unknown> | undefined;
  const usage = message?.usage;
  return typeof usage === "object" && usage !== null && !Array.isArray(usage);
}

/**
 * Count one line into `counts`. `record` is the line parsed, or undefined when
 * it did not start with `{`; `entry` is what `parseLine` made of it.
 */
function countRecord(
  counts: TranscriptRecordCounts,
  record: Record<string, unknown> | undefined,
  entry: UsageEntry | null,
): void {
  // Every parsed line goes into the tally whatever its `type`, because the shares
  // below are all of what the reader recognised and a CLI that renamed the `type`
  // value itself moves none of them.
  if (record !== undefined) {
    const type =
      typeof record.type === "string" && record.type !== ""
        ? record.type
        : UNTYPED_RECORD_KEY;
    counts.types[type] = (counts.types[type] ?? 0) + 1;
  }

  // A JSON object of another type is a record that could not have been a turn;
  // a line that is not a JSON object could have been anything.
  if (record !== undefined && record.type !== "assistant") {
    // Except when it carries token counts, which is a turn under another name:
    // the one change to the format that leaves every share above untouched.
    if (carriesUsageBlock(record)) counts.foreignUsage += 1;
    return;
  }
  counts.seen += 1;
  if (!entry || !record) return;
  counts.accepted += 1;
  if (entry.model === SYNTHETIC_MODEL) {
    counts.synthetic += 1;
    return;
  }
  if (totalTokens(entry.tokens) === 0) counts.zeroTokens += 1;
  if (!hasDedupeKey(record)) counts.unkeyed += 1;
}

function parseLine(
  line: string,
  cwdRef: { value: string },
  parsed?: Record<string, unknown>,
): UsageEntry | null {
  let rec: Record<string, unknown>;
  if (parsed) {
    rec = parsed; // already parsed by the caller — see `readAppended`
  } else {
    if (!line.startsWith("{")) return null;
    try {
      rec = JSON.parse(line);
    } catch {
      return null; // partially flushed or corrupt line — skip, do not abort the file
    }
  }

  if (typeof rec.cwd === "string" && rec.cwd) cwdRef.value = intern(rec.cwd);
  if (rec.type !== "assistant") return null;

  const message = rec.message as Record<string, unknown> | undefined;
  const usage = message?.usage as Record<string, unknown> | undefined;
  if (!message || !usage) return null;

  const messageId = typeof message.id === "string" ? message.id : "";
  const requestId = typeof rec.requestId === "string" ? rec.requestId : "";
  // Without both identifiers we cannot prove this is not a duplicate, so fall
  // back to the record uuid, which is unique per written line. Every copy of
  // such a turn is then counted, which `TranscriptRecordCounts.unkeyed` reports.
  const key = hasDedupeKey(rec)
    ? `${messageId}:${requestId}`
    : `uuid:${String(rec.uuid ?? Math.random())}`;

  const ts = Date.parse(String(rec.timestamp ?? ""));
  if (!Number.isFinite(ts)) return null;

  const model = typeof message.model === "string" ? message.model : "";
  const speed = internOptional(
    typeof usage.speed === "string" ? usage.speed : undefined,
  );
  const tokens = readTokens(usage);
  const price = resolvePrice(model, { at: ts, speed });

  return {
    key,
    requestId,
    ts,
    model: intern(model || "unknown"),
    tokens,
    // One deduplicated API response, so its own prompt size is what picks the
    // tier of a model priced by prompt length. This is the only place the tier
    // is decided for transcript spend: `aggregate` adds these dollars up and
    // never re-prices the tokens it adds.
    costUSD: costOf(tokens, price, "request"),
    costGuardUSD: guardCostOf(tokens, price, "request"),
    project: cwdRef.value,
    sessionId: intern(typeof rec.sessionId === "string" ? rec.sessionId : ""),
    isSidechain: rec.isSidechain === true,
    speed,
    serviceTier: internOptional(
      typeof usage.service_tier === "string" ? usage.service_tier : undefined,
    ),
    agent: internOptional(
      typeof rec.attributionAgent === "string"
        ? rec.attributionAgent
        : undefined,
    ),
    entrypoint: internOptional(
      typeof rec.entrypoint === "string" ? rec.entrypoint : undefined,
    ),
    // A record that consumed no tokens cannot have cost anything, so it is not
    // evidence that the price table is missing a model. Claude Code writes at
    // least one such record per machine — `<synthetic>`, with an all-zero usage
    // block — and counting it would leave the "unpriced models" warning
    // permanently lit for a model that never spent a cent, blunting the signal
    // exactly where the budget guard now relies on it.
    unpriced: price === null && totalTokens(tokens) > 0,
  };
}

/**
 * Fold every complete line of an appended chunk into the file's cache entry.
 *
 * Mutates `base` and `cwdRef` rather than answering with what it parsed, which
 * is what `readAppended` did inline and is the point: the entry it is appending
 * to is the one the cache already holds, and rebuilding it here would make two
 * objects out of the one every offset in this module refers to.
 */
function consumeLines(
  base: FileCacheEntry,
  cwdRef: { value: string },
  complete: string,
): void {
  for (const line of complete.split("\n")) {
    if (!line) continue;

    // Two readers over one line, asking it different questions — but off one
    // parse, not two.
    //
    // They used to share nothing but the bytes, on the grounds that the tool
    // reader's substring test "skips the parse entirely on the three quarters of
    // lines that carry no tool block". That was the right trade when it was
    // written and the arithmetic behind it has since inverted: measured on this
    // store, 57.6% of lines now carry a tool block, so the gate skips 42% rather
    // than 75% — and `parseLine` below has no such gate and parses **every**
    // line regardless. The parse the gate was avoiding therefore already
    // happened, one statement later, and the second one bought nothing.
    //
    // Parsed here so that neither reader pays for it twice. Both still parse for
    // themselves when called with a line alone, which is how their unit tests
    // call them.
    let record: Record<string, unknown> | undefined;
    if (line.startsWith("{")) {
      try {
        record = JSON.parse(line) as Record<string, unknown>;
      } catch {
        // Partially flushed or corrupt. Both readers answer null for such a line
        // on their own, so skipping it here is the same outcome one statement
        // sooner. A line that does *not* open with `{` is left to them instead:
        // that is the test each makes first, and it is theirs to make.
        countRecord(base.records, undefined, null);
        continue;
      }
    }

    const tools = parseToolRecord(line, record);
    if (tools) {
      for (const call of tools.calls) {
        // Interned here rather than in `parseToolRecord`, which is a pure
        // function shared with its own tests and with callers that do not
        // retain what it returns. This is the one call site that keeps the
        // object for the life of the process, so it is the one that pays.
        call.name = intern(call.name);
        base.pendingToolCalls.set(call.id, base.toolCalls.length);
        base.toolCalls.push(call);
      }
      for (const result of tools.results) {
        const at = base.pendingToolCalls.get(result.toolUseId);
        if (at === undefined) continue; // a result whose call is in another file
        base.toolCalls[at].resultChars = result.chars;
        base.pendingToolCalls.delete(result.toolUseId);
      }
    }

    const entry = parseLine(line, cwdRef, record);
    countRecord(base.records, record, entry);
    if (!entry) continue;
    base.entries.push(entry);
    if (entry.ts > base.lastTs) base.lastTs = entry.ts;
  }
}

/**
 * Most bytes `readAppended` holds from one read of a transcript.
 *
 * `codexRollout.ts`'s figure. What a file costs to read is this plus its longest
 * line rather than its unread remainder, so `SCAN_CONCURRENCY` files at once is
 * a bound that no longer moves with the size of any one of them. Exported for
 * the test that places records across the boundary.
 */
export const TRANSCRIPT_READ_CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * Hand a file's bytes to `visit` in newline-delimited pieces, never asking one
 * read for more than `TRANSCRIPT_READ_CHUNK_BYTES`.
 *
 * The bounded read, shared by `readAppended` over a file's unread remainder and
 * `readCompactions` over a whole one. What it replaced — the remainder decoded
 * into one string — threw past V8's string limit (~512 MiB), on every scan for a
 * `readAppended` file and on every work cycle for a `readCompactions` one, and
 * below that the buffer, the string and the split lines coexisted at two to
 * three times the file.
 *
 * Only bytes up to a newline are ever decoded, and a newline byte never occurs
 * inside a UTF-8 sequence, so a character split across two reads is whole by the
 * time it is decoded. Decoding each read on its own, which `codexRollout.ts`
 * does, would turn that character into U+FFFD.
 *
 * `bytesConsumed` is the file offset the batch consumed — just past its last
 * newline, and past its last byte for the tail of a `"finished"` file, which has
 * no newline there — so the offset a reader commits can never run ahead of or
 * behind the records the batch holds. `readAppended` commits inside `visit`, per
 * batch, so a read that throws part way leaves it where the records it did parse
 * put it.
 *
 * Read failures propagate to the caller, which is the reader that decides what a
 * file it cannot read means.
 */
async function visitWholeLines(
  file: string,
  /** Where to start, which is 0 for a reader with no offset of its own. */
  start: number,
  size: number,
  visit: (text: string, bytesConsumed: number) => void,
  /**
   * What the bytes after the file's final newline are, which is the one thing
   * the two readers disagree on and the reason this takes an argument rather
   * than always doing one or the other.
   *
   * `"being-written"` — `readAppended`'s file is live, so that tail is a line
   * the CLI is still writing and must stay unconsumed until the next pass finds
   * it finished. `"finished"` — `readCompactions`' file is a completed
   * transcript whose last line has no newline after it, and stopping at the last
   * newline would drop a compaction that happened, silently, off a run log.
   */
  tail: "being-written" | "finished",
): Promise<void> {
  const handle = await fs.open(file, "r");
  try {
    let position = start;
    let pending: Buffer[] = [];
    while (position < size) {
      const length = Math.min(TRANSCRIPT_READ_CHUNK_BYTES, size - position);
      const chunk = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(chunk, 0, length, position);
      // Shorter than the stat said: truncated under the read. The caller's size
      // is still the stat's, so a reader that re-stats next pass sees the file
      // shrink and starts over from byte 0.
      if (bytesRead === 0) break;
      const read = chunk.subarray(0, bytesRead);
      const readAt = position;
      position += bytesRead;

      // The final newline marks the last complete record. Anything after it is
      // a partially written line; while this pass is still reading, carry it
      // into the next read.
      const lastNewline = read.lastIndexOf(0x0a);
      if (lastNewline === -1) {
        pending.push(read);
        continue;
      }
      pending.push(read.subarray(0, lastNewline));
      visit(Buffer.concat(pending).toString("utf8"), readAt + lastNewline + 1);
      pending = [read.subarray(lastNewline + 1)];
    }

    if (tail === "finished" && pending.length > 0) {
      const rest = Buffer.concat(pending);
      if (rest.length > 0) visit(rest.toString("utf8"), size);
    }
  } finally {
    await handle.close();
  }
}

/**
 * Parse only the bytes appended since the last scan of this file.
 *
 * Never call this directly — go through `refreshFile`, which serialises
 * concurrent callers. Running two of these against one file double-appends.
 */
async function readAppended(file: string): Promise<FileCacheEntry> {
  const stat = await fs.stat(file);
  const prev = cache.get(file);

  // Truncated or replaced: the cached offset no longer refers to the same
  // content, so start over rather than reading from a meaningless position.
  const rotated = prev !== undefined && stat.size < prev.size;
  const start = prev && !rotated ? prev.offset : 0;
  const base: FileCacheEntry =
    prev && !rotated
      ? prev
      : {
          offset: 0,
          size: 0,
          cwd: "",
          entries: [],
          toolCalls: [],
          pendingToolCalls: new Map(),
          records: emptyRecordCounts(),
          lastTs: 0,
        };

  if (stat.size === start) {
    base.size = stat.size;
    cache.set(file, base);
    return base;
  }

  const cwdRef = { value: base.cwd };
  await visitWholeLines(
    file,
    start,
    stat.size,
    (text, bytesConsumed) => {
      consumeLines(base, cwdRef, text);
      // Committed with the records just consumed, so the offset never runs ahead
      // of or behind what the entry holds even if a later read throws.
      commitCwd(base, cwdRef);
      base.offset = bytesConsumed;
    },
    // A live file: the tail is a line still being written, left for the next pass.
    "being-written",
  );

  base.size = stat.size;
  cache.set(file, base);
  return base;
}

/**
 * Record the session's cwd on the entry, backfilling it onto entries parsed
 * before the first record that carried it.
 */
function commitCwd(base: FileCacheEntry, cwdRef: { value: string }): void {
  if (cwdRef.value && !base.cwd) {
    for (const e of base.entries) if (!e.project) e.project = cwdRef.value;
  }
  base.cwd = cwdRef.value;
}

/** Refresh one file, joining an already-running refresh of the same file. */
function refreshFile(file: string): Promise<FileCacheEntry> {
  const running = inflight.get(file);
  if (running) return running;

  const started = readAppended(file).finally(() => {
    // Guard the identity check: a refresh queued after this one settled owns
    // the slot now, and clearing it blindly would let a third caller start a
    // parallel parse of the same file.
    if (inflight.get(file) === started) inflight.delete(file);
  });

  inflight.set(file, started);
  return started;
}

export interface ScanResult {
  entries: UsageEntry[];
  /**
   * The composition reading's records, deduplicated the same way `entries` are
   * and never mixed with them.
   *
   * These are not turns and carry no usage, no model and no price — see
   * `toolComposition.ts`. Nothing that consumes `entries` may consume these, and
   * `buildSnapshot` keeps them on their own field of the snapshot for the same
   * reason.
   */
  toolCalls: ToolCall[];
  fileCount: number;
  /** Distinct model strings seen that we have no price for. */
  unpricedModels: string[];
  scannedAt: number;
  /**
   * What this scan could not read. Empty is the normal case; anything in it
   * means `entries` is short by an unknown amount and every figure derived from
   * it is a floor.
   */
  readFailures: ScanReadFailure[];
  /**
   * What the reader made of every line of every file it read — the canary for
   * a format it no longer understands; `recordDrift` judges it. A notice only:
   * nothing a guard reads is derived from it.
   */
  records: TranscriptRecordCounts;
}

/** Pinned across hot reloads for the reason the cache is. */
const globalScanHealth = globalThis as unknown as {
  __ufScanHealth?: { readFailures: ScanReadFailure[] };
};
const scanHealth =
  globalScanHealth.__ufScanHealth ??
  (globalScanHealth.__ufScanHealth = { readFailures: [] });

/**
 * What the most recently completed scan could not read.
 *
 * A second way to reach the same field `ScanResult` already carries, for the
 * callers that are handed a `UsageSnapshot` instead of a scan —
 * `currentSnapshot()`, and through it the pre-cycle budget guard, which is the
 * one caller that most needs to know its history was short. Threading a second
 * return value through that function and its eight call sites would be a wider
 * change than the fact deserves. Scans are coalesced, so what this answers with
 * is the scan the caller just awaited or a newer one.
 */
export function lastScanReadFailures(): ScanReadFailure[] {
  return scanHealth.readFailures;
}

/**
 * Scan all transcripts and return deduplicated usage entries, sorted by time.
 *
 * Concurrent callers share one scan. Per-file locking already makes overlapping
 * scans correct; coalescing here also makes them cheap, which matters because
 * every concurrent run evaluates its budget against a fresh scan and they tend
 * to arrive together.
 */
export function scanUsage(): Promise<ScanResult> {
  const running = globalInflight.__ufScanInflight;
  if (running) return running;

  const started = runScan().finally(() => {
    if (globalInflight.__ufScanInflight === started) {
      globalInflight.__ufScanInflight = null;
    }
  });

  globalInflight.__ufScanInflight = started;
  return started;
}

/** Parsed turns currently held across every cached file. */
function retainedEntries(): number {
  let n = 0;
  for (const e of cache.values()) n += e.entries.length;
  return n;
}

/** Tool calls currently held across every cached file. */
function retainedToolCalls(): number {
  let n = 0;
  for (const e of cache.values()) n += e.toolCalls.length;
  return n;
}

/**
 * What the bound is actually applied to: turns **and** tool calls together.
 *
 * `TRANSCRIPT_CACHE_MAX_ENTRIES` exists to bound a heap, not to count a
 * particular kind of record, and the composition reading put a second array in
 * every cache entry — about 60% as many records as the first on this install's
 * corpus. Measuring only turns would have left the bound reading the same
 * number while the memory behind it grew, which is precisely the silent
 * loosening the bound was introduced to prevent. The two stats stay separate on
 * `TranscriptCacheStats` so an operator can still see which array is growing.
 */
function retainedRecords(): number {
  return retainedEntries() + retainedToolCalls();
}

/**
 * Drop whole files until the retained turn count is back under the bound.
 *
 * Coldest first, where cold is "newest turn is oldest": a transcript is written
 * while its session is live and never touched again, so the file whose last turn
 * is furthest back is both the least likely to gain bytes and the least likely
 * to be inside the 5-hour or weekly window a guard reads. A file with nothing
 * parsed out of it frees nothing and is skipped, and one with a refresh in
 * flight is left alone — that refresh is holding the offset it read and would
 * write the record straight back.
 *
 * A dropped file loses its byte offset along with its records, which is what
 * makes this lossless: the next scan reads it from byte 0 and parses exactly the
 * same turns out of it. The cost is a re-read, so an install whose live history
 * sits permanently over the bound re-parses the excess on every scan — slow, and
 * the answer to it is a larger bound or fewer transcripts on disk, not a cache
 * that quietly reports less than it was asked about.
 *
 * Called after a scan has taken its result, never during one: what it evicts is
 * retention, and the entries the caller is holding are unaffected.
 *
 * Answers whether it dropped anything, which is what tells `runScan` not to
 * memoise the result it just built: the memo holds that result's arrays, and
 * those point at the very records this just released. Keeping it would pin the
 * heap eviction had already decided to give back, so an install permanently over
 * the bound would carry both copies for the sake of a saving it cannot make
 * anyway — a re-read from byte 0 changes no size and would otherwise read as an
 * unchanged tree.
 */
function evictToBound(): boolean {
  let retained = retainedRecords();
  if (retained <= TRANSCRIPT_CACHE_MAX_ENTRIES) return false;

  const candidates = [...cache.entries()]
    .filter(
      ([file, e]) =>
        e.entries.length + e.toolCalls.length > 0 && !inflight.has(file),
    )
    .sort((a, b) => a[1].lastTs - b[1].lastTs);

  let evicted = false;
  for (const [file, e] of candidates) {
    if (retained <= TRANSCRIPT_CACHE_MAX_ENTRIES) return evicted;
    cache.delete(file);
    retained -= e.entries.length + e.toolCalls.length;
    cacheStats.evictions += 1;
    evicted = true;
  }
  return evicted;
}

/** What the cache is holding, so an operator can read it off `/api/usage`. */
export interface TranscriptCacheStats {
  /** Transcript files with a cached byte offset. */
  files: number;
  /** Parsed turns held across those files. */
  entries: number;
  /** Tool calls held across those files — the composition reading's records. */
  toolCalls: number;
  /** The bound `entries` **plus** `toolCalls` is kept at or below. */
  maxEntries: number;
  /** Files dropped to stay under that bound since this process started. */
  evictions: number;
  /**
   * Distinct strings the intern table holds, which those records share rather
   * than each holding a copy of.
   *
   * Its own figure because it is the one retention here that is not a function
   * of the bound above: it grows with how many *distinct* checkouts and
   * sessions this process has seen, not with how many records it is holding,
   * and `INTERN_MAX_ENTRIES` is what stops that being for ever.
   */
  internedStrings: number;
}

/**
 * A reading of the retention this module holds.
 *
 * Exported because the heap it bounds is otherwise only visible by attaching a
 * debugger to a container, which is not a thing an operator does before the
 * process has already died.
 */
export function transcriptCacheStats(): TranscriptCacheStats {
  return {
    files: cache.size,
    entries: retainedEntries(),
    toolCalls: retainedToolCalls(),
    maxEntries: TRANSCRIPT_CACHE_MAX_ENTRIES,
    evictions: cacheStats.evictions,
    internedStrings: interned.size,
  };
}

/**
 * Transcript files read at once.
 *
 * `readAppended` holds one file descriptor and its read buffers for the
 * duration of its read, and libuv services the threadpool roughly FIFO — so
 * every `open` in an unbounded fan-out completes before the first `close` runs,
 * and both the buffers and the descriptors coexist. When each buffer was sized
 * to its file's whole unread remainder, peak memory was therefore the size of
 * the tree and peak descriptors its file count, which is what every restart
 * pays: the cache is process-local, so the first scan after one reads every
 * file from byte 0. Twelve puts the ceiling at twelve descriptors and twelve
 * times `TRANSCRIPT_READ_CHUNK_BYTES` plus a longest line, none of which is a
 * function of how much history is on disk.
 *
 * Bounding this is also what stops the failure being silent. Past a 1024-fd
 * `nofile` — a common container default, and `docker-compose.yml` sets no
 * `ulimits:` — the opens past the limit simply failed, and the scan answered
 * with a short entry list that understated every window the guard reads.
 */
export const SCAN_CONCURRENCY = 12;

/**
 * Directories read at once by `listTranscriptFiles`.
 *
 * Its own number rather than `SCAN_CONCURRENCY`'s, because it bounds a different
 * resource. A `readdir` holds one directory handle for the length of one
 * `scandir` and nothing else — no descriptor per file under it, and no buffer
 * sized to anything on disk — where the bound one constant up exists because
 * each `readAppended` holds a file descriptor *and* a read buffer. Twelve is
 * the answer to "how many transcripts may be open and buffered at once"; it is
 * not the answer to a question about directory
 * handles, and reusing it would tie two unrelated ceilings together so that
 * moving either one silently moves the other's failure mode.
 *
 * The two must still be read together, because they can overlap: `runScan` walks
 * before it reads, so those never coincide, but `readCompactions` walks once per
 * work cycle while a scan is in flight. Sixteen plus twelve is 28 descriptors
 * for one of each, and a fleet is bounded by `maxConcurrentRuns` walks — at 25
 * runs, 400 — which stays well inside the 1024-fd `nofile` past which the opens
 * begin to fail and the scan silently understates every window the guard reads.
 * Raising it much further was not measured and is not expected to buy anything:
 * the tree is two levels deep, so there are only ever two levels to overlap, and
 * a `scandir` is libuv threadpool work whose default width is four.
 */
export const WALK_CONCURRENCY = 16;

/**
 * Run `fn` over `items` with at most `limit` in flight, results in input order.
 *
 * A worker pool rather than chunked `Promise.all` batches: a batch runs at the
 * speed of its slowest member and leaves the other eleven slots idle, and
 * transcript sizes vary by three orders of magnitude. Directory sizes vary the
 * same way, which is why `listTranscriptFiles` runs each of its levels through
 * this too, under its own limit — the results coming back in input order is what
 * lets that walk answer in the same order the serial one did.
 */
async function mapWithLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => worker()),
  );
  return out;
}

/**
 * Fold every file's records into one deduplicated set.
 *
 * Its own function at the seam `runScan` already had: everything before this
 * reads the filesystem and everything after it shapes a result, and the rules
 * for which copy of a record written into two files wins are the part carrying
 * the reasoning. `entryFile` and `toolCallFile` are scan-local bookkeeping that
 * nothing outside the fold ever read, and now cannot.
 */
function dedupeAcrossFiles(results: readonly (FileCacheEntry | null)[]): {
  entries: UsageEntry[];
  toolCalls: ToolCall[];
  unpriced: Set<string>;
} {
  // Dedupe across files: a resumed session copies earlier turns into the new
  // transcript, so the same key legitimately appears in more than one file.
  //
  // Highest `output` wins rather than first-seen, because the records sharing a
  // key are not all complete. Claude Code writes one line per content block and
  // repeats the whole usage object on each, but every line before the last
  // carries a streaming placeholder in the output field alone — a turn that
  // emitted 40,199 output tokens is written three times, twice as
  // `output_tokens: 4`. Input, cache read and cache creation are identical on
  // every line of the turn, so the record with the most output is the finished
  // one. Taking the first understated corpus output by 16% on CLI 2.1.226 and
  // 75% on 2.1.238 — silently, and worse with each release.
  const indexOfKey = new Map<string, number>();
  const entries: UsageEntry[] = [];
  /** Which file each kept entry came from — `toolCallFile`'s reason, verbatim. */
  const entryFile: number[] = [];
  const unpriced = new Set<string>();

  // The composition reading's own dedupe, over its own key and in its own
  // array. Same problem as above — a resumed session copies the conversation
  // forward, so the same call is written into more than one file — and the
  // resolution rule is the same shape for the same kind of reason: the copy
  // that was written before the tool answered carries a null `resultChars`, so
  // the record that saw the most is the complete one. Taking the first would
  // report a call with no result whenever a session was resumed across it.
  const indexOfToolId = new Map<string, number>();
  const toolCalls: ToolCall[] = [];
  // Which file each kept tool call came from, so the recency rule above can
  // compare them. A parallel array rather than a field on `ToolCall`, because
  // this is scan-local bookkeeping and every consumer of that type would
  // otherwise carry an index into an array it cannot see.
  const toolCallFile: number[] = [];
  const lastTsOfFile: number[] = results.map((r) =>
    r ? r.entries.reduce((m, e) => (e.ts > m ? e.ts : m), 0) : 0,
  );

  for (let fileIndex = 0; fileIndex < results.length; fileIndex++) {
    const r = results[fileIndex];
    if (!r) continue;
    const fileLastTs = lastTsOfFile[fileIndex];
    for (const e of r.entries) {
      const kept = indexOfKey.get(e.key);
      if (kept !== undefined) {
        if (e.tokens.output > entries[kept].tokens.output) {
          entries[kept] = e;
          entryFile[kept] = fileIndex;
        } else if (
          e.tokens.output === entries[kept].tokens.output &&
          fileLastTs > (lastTsOfFile[entryFile[kept]] ?? 0)
        ) {
          // A tie used to keep whichever file the filesystem listed first, and
          // for a resumed session that is harmless — both copies carry the same
          // numbers *and* the same `sessionId`. A **fork** breaks the second
          // half of that: `winnow fork`, which this app ran until 2026-11-08 and
          // whose transcripts are still on disk until retention takes them,
          // rewrote `sessionId` on every copied line, so the two records are
          // identical except for the one field every session-scoped reader keys
          // on. Measured on this operator's corpus: 6,657 keys appear in more
          // than one file, all 6,657 carry more than one session id, and all
          // 6,657 tie on output — so readdir order alone decided which half of a
          // forked run the agent-cost card counted.
          //
          // Recency breaks the tie the same way it does for tool calls below:
          // the transcript still being appended to is the conversation the run
          // is carrying. Cost is identical either way — the copies are verbatim
          // — so this moves attribution and never a total.
          entries[kept] = e;
          entryFile[kept] = fileIndex;
        }
        continue;
      }
      indexOfKey.set(e.key, entries.length);
      entryFile.push(fileIndex);
      entries.push(e);
      if (e.unpriced) unpriced.add(e.model);
    }
    for (const c of r.toolCalls) {
      const kept = indexOfToolId.get(c.id);
      if (kept !== undefined) {
        // Which copy is the *live* one, before which copy saw the most.
        //
        // The rule below — most characters wins — reads two copies of a call as
        // one complete and one unfinished, which is what a streaming write
        // produces. A **fork** produces something else: `winnow fork` (see the
        // entry dedupe above) wrote a second transcript whose tool results are
        // deliberately replaced by short pointers, and there the shorter record
        // is the newer truth. Most characters would always pick the original's
        // full result, for as long as the original is on disk. Measured on
        // one real fork: 92,498 characters against the fork's own 69,773, a gap
        // of exactly the 22,725 bytes it removed.
        //
        // A transcript that is still being appended to is the conversation the
        // run is actually carrying. That is true after a fork is adopted (new
        // turns land in the fork), true after a fork is rolled back (they land
        // back in the original), and true of an ordinary resume — where both
        // copies hold the same full result anyway, so this changes nothing.
        // Equal recency falls through to the rule below, which is the state
        // before a fork has done any work: nothing has happened yet, and the
        // original is the honest answer.
        const keptAt = lastTsOfFile[toolCallFile[kept]] ?? 0;
        if (fileLastTs > keptAt) {
          toolCalls[kept] = c;
          toolCallFile[kept] = fileIndex;
        } else if (
          fileLastTs === keptAt &&
          (c.resultChars ?? -1) > (toolCalls[kept].resultChars ?? -1)
        ) {
          toolCalls[kept] = c;
          toolCallFile[kept] = fileIndex;
        }
        continue;
      }
      indexOfToolId.set(c.id, toolCalls.length);
      toolCallFile.push(fileIndex);
      toolCalls.push(c);
    }
  }

  return { entries, toolCalls, unpriced };
}

async function runScan(): Promise<ScanResult> {
  const { files, failures: walkFailures } = await listTranscriptFiles(PROJECTS_DIR);

  // A transcript that is no longer on disk will never be read again, so its
  // records are retention with nothing behind them. Dropped here rather than in
  // `evictToBound`, which is about the bound: this one is free whatever the
  // cache is holding.
  //
  // Only when the walk itself was clean, though: a directory that could not be
  // read is not an empty directory, and pruning against a partial listing would
  // throw away the records of every file under it — costing a full re-read of
  // the tree the moment the directory came back.
  if (walkFailures.length === 0) {
    const present = new Set(files);
    for (const file of cache.keys()) if (!present.has(file)) cache.delete(file);
  }

  const readFailures: ScanReadFailure[] = [...walkFailures];
  const results = await mapWithLimit(files, SCAN_CONCURRENCY, (f) =>
    refreshFile(f).catch((err) => {
      readFailures.push({ path: f, message: failureMessage(err) });
      return null;
    }),
  );

  // Nothing below this line reads the filesystem: the dedupe and the sort are
  // pure functions of the `FileCacheEntry` objects `refreshFile` just returned,
  // and an unchanged byte size means each of those is the same object holding
  // the same records the last scan folded. See `__ufScanMemoV2` for why size is
  // the right question and why this is no staler than the offset cache.
  //
  // Skipped whole when anything failed to read, in either scan: a short answer
  // and a full one are different results, and the cheap comparison below cannot
  // tell which failures produced the one being held.
  const sizes = results.map((r) => (r ? r.size : -1));
  const memo = globalScanMemo.__ufScanMemoV2;
  if (
    readFailures.length === 0 &&
    memo &&
    memo.files.length === files.length &&
    memo.files.every((f, i) => f === files[i]) &&
    memo.sizes.every((s, i) => s === sizes[i])
  ) {
    evictToBound();
    scanHealth.readFailures = readFailures;
    // A fresh instant on a shared body: the records are current as of now — that
    // is what an unchanged tree proves — and the arrays are the ones every
    // caller already only reads. `scannedAt` is the one field that would be a
    // lie if it were shared.
    return { ...memo.result, scannedAt: Date.now() };
  }

  const { entries, toolCalls, unpriced } = dedupeAcrossFiles(results);

  entries.sort((a, b) => a.ts - b.ts);

  // After the result is built, never before it: this scan answers with
  // everything it read, and what eviction decides is only how much of that is
  // still in memory when the next one starts.
  const evicted = evictToBound();

  scanHealth.readFailures = readFailures;

  const records = emptyRecordCounts();
  for (const r of results) {
    if (!r) continue;
    records.seen += r.records.seen;
    records.accepted += r.records.accepted;
    records.synthetic += r.records.synthetic;
    records.zeroTokens += r.records.zeroTokens;
    records.unkeyed += r.records.unkeyed;
    records.foreignUsage += r.records.foreignUsage;
    for (const [type, count] of Object.entries(r.records.types)) {
      records.types[type] = (records.types[type] ?? 0) + count;
    }
  }

  const result: ScanResult = {
    entries,
    toolCalls,
    fileCount: files.length,
    unpricedModels: [...unpriced],
    scannedAt: Date.now(),
    readFailures,
    records,
  };

  globalScanMemo.__ufScanMemoV2 =
    readFailures.length === 0 && !evicted ? { files, sizes, result } : null;

  return result;
}

/* ------------------------------------------------------------------ */
/* Compaction boundaries — a reading of composition, never of cost      */
/* ------------------------------------------------------------------ */

/**
 * One compaction the CLI performed on a conversation.
 *
 * **Not a cost source and never summed with one.** `01-constraints.md` names
 * three cost sources and this is a fourth *reading* of one of them: the same
 * files `scanUsage` walks, read for what happened to the conversation rather
 * than for what it billed. Nothing here reaches `buildSnapshot`,
 * `runs.spent_usd` or a `BudgetVerdict`, and `preTokens`/`postTokens` are the
 * summariser's own accounting of a window rather than tokens anybody was
 * charged for — adding them to a bill would double-count the turns
 * `scanUsage` has already priced.
 *
 * `cliVersion` is carried because it is the only thing that makes the survival
 * classification honest. Anthropic's table of what survives a compaction pins
 * itself at one CLI version, and every row of it is documentation rather than
 * measurement; a record that says which version compacted *this* conversation
 * is what lets the copy read as a hypothesis where the two disagree instead of
 * as a fact about this install.
 */
export interface CompactionBoundary {
  sessionId: string;
  /** Epoch milliseconds, from the record's own timestamp. */
  ts: number;
  /** `auto` on every one of the 21 records this install has produced. */
  trigger: string;
  /** What the window held going in, per the summariser. */
  preTokens: number;
  /** What it held coming out. */
  postTokens: number;
  /** Wall-clock the compaction itself took, which a duration guard is counting. */
  durationMs: number;
  /** CLI version that wrote the record, verbatim. */
  cliVersion: string;
}

/**
 * A `compact_boundary` record, or null for every other line.
 *
 * Separate from `parseLine` rather than folded into it, and the reason is the
 * shape of `UsageEntry`: every consumer of that array treats a member as a
 * billable turn, so a `type: "system"` record reaching it would be counted as
 * one by `buildSnapshot`, by `agentSpend` and by the guard. The two parsers read
 * the same lines for different questions and share nothing but the file.
 *
 * Every field is read defensively and defaults to zero or the empty string,
 * because a partially-flushed or renamed record must not throw inside a scan.
 * That makes a field rename **silent** — the log line would read "180,694
 * tokens down to 0" — which is what `compaction.test.ts` pins against a real
 * captured record, and what `docs/verification.md` records as unverified on any
 * CLI other than the pinned one.
 */
export function parseCompactionBoundary(line: string): CompactionBoundary | null {
  // The substring test before the parse, not after: a scan reads whole
  // transcripts and JSON-parsing every line of one to find the few system
  // records in it is the cost this reader exists inside a run loop to avoid.
  if (!line.startsWith("{") || !line.includes('"compact_boundary"')) return null;

  let rec: Record<string, unknown>;
  try {
    rec = JSON.parse(line);
  } catch {
    return null;
  }

  if (rec.type !== "system" || rec.subtype !== "compact_boundary") return null;

  const ts = Date.parse(String(rec.timestamp ?? ""));
  if (!Number.isFinite(ts)) return null;

  const meta = (rec.compactMetadata ?? {}) as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

  return {
    sessionId: typeof rec.sessionId === "string" ? rec.sessionId : "",
    ts,
    trigger: typeof meta.trigger === "string" ? meta.trigger : "",
    preTokens: num(meta.preTokens),
    postTokens: num(meta.postTokens),
    durationMs: num(meta.durationMs),
    cliVersion: typeof rec.version === "string" ? rec.version : "",
  };
}

/**
 * Compactions inside one session and one time window.
 *
 * Bounded by session id **and** by time, for `reconcileKilledCycle`'s reason: a
 * resumed session copies earlier records forward into the new transcript
 * carrying their original timestamps, so the id alone would re-report every
 * boundary of every earlier cycle at the end of each new one.
 *
 * The transcript is read from byte 0 rather than from a cached offset. The
 * offset cache is `scanUsage`'s and holds only assistant entries, and a second
 * offset over the same file would be a second thing to keep honest across
 * truncation and rotation for a read that happens once per work cycle, beside a
 * full `currentSnapshot()` scan of every transcript on the machine. The bytes
 * themselves go through the same bounded reader, at `TRANSCRIPT_READ_CHUNK_BYTES`
 * a read: a whole-session file is not bounded in size by anything here, and the
 * one-buffer read threw past V8's string limit rather than answer with a
 * short history. Its last line is read whether or not a newline follows it, which
 * the whole-file read did and a reader that stops at the last newline would not.
 */
export async function readCompactions(
  sessionId: string | null,
  window: { from: number; to: number },
): Promise<CompactionBoundary[]> {
  if (!sessionId) return [];

  const { files } = await listTranscriptFiles(PROJECTS_DIR);
  const name = `${sessionId}.jsonl`;
  const mine = files.filter((f) => path.basename(f) === name);

  const found: CompactionBoundary[] = [];
  for (const file of mine) {
    // Read failures propagate. This is not the metering path, where a short
    // history understates a window a guard reads and so is carried rather than
    // thrown — here the caller has one run's log to say so on, and a reader
    // that silently answered "no compactions" would be indistinguishable from a
    // conversation that was never compacted.
    const { size } = await fs.stat(file);
    await visitWholeLines(
      file,
      0,
      size,
      (text) => {
        for (const line of text.split("\n")) {
          const boundary = parseCompactionBoundary(line);
          if (!boundary) continue;
          if (boundary.sessionId !== sessionId) continue;
          if (boundary.ts < window.from || boundary.ts > window.to) continue;
          found.push(boundary);
        }
      },
      // A completed transcript: its last line has no newline to stop at.
      "finished",
    );
  }

  found.sort((a, b) => a.ts - b.ts);
  return found;
}

/**
 * Where a session's transcript is, or null.
 *
 * Resolved by walking the projects tree rather than by building
 * `<PROJECTS_DIR>/<slug>/<id>.jsonl` from the working directory, because the
 * slug is the CLI's encoding of a path and this app does not own the rule that
 * produces it — an isolated run's checkout, a worktree and a plain folder each
 * slugify differently, and a mapping that was wrong would silently prune
 * nothing rather than fail.
 *
 * A session id is a uuid and a basename match on it is exact, so the ambiguity
 * `readCompactions` handles by filtering entries does not arise: if two projects
 * somehow hold the same id, neither is safe to rewrite and this answers null.
 */
export async function resolveSessionTranscript(
  sessionId: string,
): Promise<string | null> {
  const { files } = await listTranscriptFiles(PROJECTS_DIR);
  return resolveIn(files, sessionId);
}

/** The rule above, against a file list the caller already has. */
function resolveIn(files: readonly string[], sessionId: string): string | null {
  const name = `${sessionId}.jsonl`;
  const mine = files.filter((f) => path.basename(f) === name);
  return mine.length === 1 ? mine[0] : null;
}

export type TranscriptPresence = "present" | "absent" | "unknown";

/**
 * Whether a session's transcript is still on disk, for deciding to resume it.
 *
 * Not `resolveSessionTranscript`, whose null means two things that must be kept
 * apart here: no file, and two files. Two projects holding one id is refused
 * as a file to rewrite, which is that function's question, and is still a
 * conversation the CLI can resume, which is this one's — answering "gone" for
 * it would throw that conversation away.
 *
 * `unknown` whenever the walk cannot vouch for an absence: a directory it could
 * not read may be the one holding the file, and a tree with no transcripts at
 * all is a fresh install or a `CLAUDE_HOME` that is not where the CLI writes,
 * neither of which says anything about this session. Only `absent` should
 * change what a caller does.
 */
export async function sessionTranscriptPresence(
  sessionId: string,
): Promise<TranscriptPresence> {
  const { files, failures } = await listTranscriptFiles(PROJECTS_DIR);
  return transcriptPresence(files, failures.length > 0, sessionId);
}

/** The rule above, against a walk already taken. Exported for its test. */
export function transcriptPresence(
  files: readonly string[],
  walkFailed: boolean,
  sessionId: string,
): TranscriptPresence {
  const name = `${sessionId}.jsonl`;
  if (files.some((f) => path.basename(f) === name)) return "present";
  if (walkFailed || files.length === 0) return "unknown";
  return "absent";
}

/**
 * Resolve several sessions against **one** walk of the projects tree.
 *
 * `checkContextCeilings` asks this question once per watched run on every guard
 * tick, and each ask was a full walk for a tree every one of them was reading
 * identically — 288 ms a tick at the default four concurrent runs on this
 * operator's store, 1.7 s at the twenty-five an operator can opt into, all of it
 * on the same event loop that is supposed to be guarding those runs.
 *
 * This is the hoist the loop already performs within a single run — "resolving
 * the session twice on the same tick would be a second directory walk for an
 * answer already in hand" — carried across the runs of one tick, which is the
 * same argument about the same tree.
 *
 * The **rule is unchanged**, which is the whole point of sharing a file list
 * rather than caching a resolved path: a session still answers null unless
 * exactly one basename matches, so two projects holding the same id are still
 * refused rather than one of them being rewritten. A per-session path cache
 * could not keep that promise — it would have to re-walk to notice the second
 * file, which is the cost being removed.
 *
 * Lazy, so a tick whose every watch is interrupted or session-less still walks
 * nothing, and single-flight, so the first two callers of a tick share one walk
 * rather than racing two. Scoped to the tick the caller creates it for: a longer
 * life would be a cache with a staleness nobody had chosen.
 */
export function sessionTranscriptResolver(): (
  sessionId: string,
) => Promise<string | null> {
  let walk: Promise<{ files: string[] }> | null = null;
  return async (sessionId: string) => {
    walk ??= listTranscriptFiles(PROJECTS_DIR);
    const { files } = await walk;
    return resolveIn(files, sessionId);
  };
}

/**
 * Forget files that are no longer on disk, without touching the rest.
 *
 * The retention sweep's counterpart, and deliberately not a whole-cache clear:
 * dropping every offset makes the next scan re-read the whole tree from byte 0,
 * which is the expensive pass this cache exists to avoid. A removed file would
 * otherwise keep its parsed entries for the life of the process — `runScan`
 * re-derives the file list every time, so nothing would ever revisit them — and
 * `/` and `/usage` would go on showing spend from transcripts that are gone
 * until the next restart, disagreeing with the very cutoff the period card on
 * `/usage` had just been told about.
 *
 * In-flight refreshes are dropped alongside the cached entry, rather than left
 * to write a pre-removal offset back over it.
 *
 * The memoised scan result goes with them. A swept file is usually gone from
 * disk too, which the next walk sees on its own — but this is called with paths
 * the caller chose, and a file still present would be re-read from byte 0 to the
 * same byte size, which reads as an unchanged tree. Dropping the memo costs one
 * dedupe and removes the need to reason about which of the two it was.
 */
export function forgetTranscriptFiles(files: readonly string[]): void {
  for (const file of files) {
    cache.delete(file);
    inflight.delete(file);
  }
  globalScanMemo.__ufScanMemoV2 = null;
}
