import fs from "node:fs";
import path from "node:path";

import { DB_PATH, PROJECTS_DIR } from "./config";
import { type SchemaFault, db, schemaFaultsThisBoot } from "./db";
import { webhookHealth } from "./notify";
import { opsCounters, recentOpsEvents } from "./ops";
import { conflictKey, currentSnapshot, restartClosedCount, worktreeStores } from "./orchestrator";
import { backupStore, checkoutStoreState, transcriptRootState } from "./retention";
import { ownsDataDir } from "./serverLock";
import { toolCounts } from "./toolInventory";

/**
 * What `GET /api/status` answers with: gauges an operator or a monitor can
 * threshold, for a fleet nobody is watching.
 *
 * This is the other half of `health.ts` and the split is deliberate. Health
 * answers **"should Docker restart this"** — one boolean, cheap enough to run
 * every thirty seconds, and unauthenticated because it carries nothing but
 * counts. This answers **"what is it doing"**: queue depth, how long the oldest
 * queued run has been waiting, what the two live windows have cost, how big the
 * three stores have grown, and whether the sweeper is still sweeping.
 *
 * Same rule about the payload, for a different reason. Health's constraint
 * comes from being open; this one's comes from being pointed at a monitoring
 * system that will retain and forward it: **counts, bytes, fractions and
 * timestamps only** — no prompt text, no folder or mount path, no settings
 * value, no token, no branch name, no model. A folder path here is a leak of
 * what this install works on into whatever scrapes it.
 */

/** Runs by status — every state, so the numbers add up to the row count. */
export type RunStatusCounts = Record<string, number>;

export interface StoreUsage {
  /** The SQLite file plus its WAL and shm siblings. */
  databaseBytes: number;
  /** Every distinct `.uf-worktrees` checkout store, added together; slots aliasing one directory count once. */
  checkoutsBytes: number;
  /**
   * Stores in no figure above: unreadable, or a link, not a directory or outside
   * their mount — each one a store every run start on that mount refuses. Their
   * bytes are unknown rather than zero, so above zero `checkoutsBytes` is the
   * rest's sum and says nothing about these.
   */
  checkoutsUnmeasured: number;
  /** The transcript tree this install parses. */
  transcriptsBytes: number;
  /**
   * False when this process cannot list the transcript directory, which is not
   * an empty one: `transcriptsBytes` is then 0 because nothing was looked at,
   * and says nothing about the disk. A directory that does not exist yet is a
   * true zero and reads `true`. Alert on `false`, not on a low byte count.
   */
  transcriptsReadable: boolean;
  /**
   * True when a walk stopped at its entry cap, so the two tree figures are a
   * floor rather than a total. Said rather than implied, for the reason a
   * shortened diff says so: a plausible number that is quietly a third of the
   * real one is worse than no number.
   */
  partial: boolean;
  /** When these were last measured, since they are cached between polls. */
  measuredAt: number;
  /**
   * The fourth store, and the only one here this app does not write.
   *
   * A path would be a leak of what this install is, so this is the same reading
   * the Settings card takes with the directory's name removed: whether the
   * process could look at all, how many snapshots there are, what they weigh,
   * and how old the newest one is. The last is the number to alert on — the
   * three above it grow when something is wrong, and this one goes stale.
   */
  backups: {
    /** False means the directory could not be read, which is not "none". */
    readable: boolean;
    count: number;
    bytes: number;
    /** Seconds since the newest snapshot, or null when there is not one. */
    newestAgeSeconds: number | null;
  };
}

export interface StatusWindow {
  startsAt: number;
  endsAt: number;
  costUSD: number;
  /** The guard's own reading: the same turns priced as `guardCostOf` (`pricing.ts`) prices them. */
  costGuardUSD: number;
  tokens: number;
  /** Null where no ceiling is configured and the provider answered nothing. */
  fraction: number | null;
  guardFraction: number | null;
}

export interface StatusReport {
  now: number;
  uptimeSeconds: number;
  dataDirOwned: boolean;
  runs: RunStatusCounts;
  queue: {
    /** `queued` plus `waiting` — work admitted and not yet started. */
    depth: number;
    /**
     * Seconds the longest-waiting `queued` run has been there since it last
     * entered `queued`, or null if none is. Not since it was created: a parked
     * run that resumes into a full fleet has waited for nothing yet.
     */
    oldestQueuedAgeSeconds: number | null;
  };
  windows: { session: StatusWindow; weekly: StatusWindow };
  stores: StoreUsage;
  sweeper: {
    lastTickAgeSeconds: number | null;
    failures: number;
    /** The last swallowed failure's class (`errorClassOf`), never its message. */
    lastError: string | null;
  };
  liveGuard: {
    lastTickAgeSeconds: number | null;
    failures: number;
    /** The last swallowed failure's class (`errorClassOf`), never its message. */
    lastError: string | null;
  };
  /**
   * The outbound notification channel — see `notify.ts`.
   *
   * Here rather than only in the table because a webhook is fire-and-forget by
   * construction, so a receiver that has been refusing every POST for a week
   * produces the same silence as a fleet with nothing wrong. This is the number
   * to alert on, and it is the condition
   * `git show a74a1bb:"proposals/implemented - UnattendedOperation/04-option-c-outbound-webhook.md"`
   * puts on the whole feature.
   *
   * Counts and a clock, and deliberately **no error string**: a fetch failure's
   * message carries the receiver's hostname, and this payload is retained and
   * forwarded by whatever scrapes it. That text is on stdout and in
   * `webhook_deliveries`, both of which are the operator's own.
   */
  webhook: {
    /** A URL *and* a secret. Either alone sends nothing. */
    configured: boolean;
    /** Attempts since the last success. Non-zero means notifications are lost. */
    consecutiveFailures: number;
    lastAttemptAgeSeconds: number | null;
  };
  /** The newest restart reconciliation, retained rather than only logged. */
  lastBootReconcile: { at: number; closed: number; kept: number } | null;
  /**
   * Runs a restart closed that nobody has picked up yet — and the field to
   * alert on, which `lastBootReconcile.closed` is not.
   *
   * That one is the newest `boot.reconciled` row whenever it was written, so it
   * is `> 0` for ever after the first restart that closed anything: picking
   * every run up clears `runs.restart_closed` and writes no ops event, and a
   * later clean boot writes no row at all (`orchestrator.ts` only records one
   * when something was closed or kept). A monitor built on it goes red once and
   * stays red, which is the fastest way to teach an operator to ignore the one
   * condition whose whole content is *somebody must act*.
   *
   * This de-latches, because it is the same set the runs page's notice counts:
   * it falls to zero when the last one has been picked up or set aside.
   */
  restartClosedOutstanding: number;
  /**
   * What this install declared its agents should be able to run, and how much
   * of it is not there.
   *
   * **Two integers, and it stays two.** A tool's name is the value of
   * `UF_PY_TOOLS` or `UF_GH_EXTENSIONS` — a settings value in everything but
   * the table it is stored in — and its resolved path is a mount path, so both
   * are refused by this file's own rule above. `notOk > 0` is the whole of what
   * a monitor needs to threshold and the names are one authenticated request
   * away at `/api/tools`.
   *
   * `notOk` counts the entries whose composed reading is drawn in a danger
   * tone: an install record that says it failed, and a declaration whose
   * command does not resolve. Deliberately not the two warn readings — a tool
   * that is shadowed or is returning errors is expensive and is not absent.
   * That definition is the composition's rather than the source's, which is
   * what lets `proposals/CustomStacks/` phase 2 add stacks to the declaration
   * set without renaming a field a monitor is already thresholding.
   *
   * It de-latches more strongly than `schemaFaults` does rather than less:
   * `declared` is fixed for the life of the process because nothing outside a
   * process writes its environment, and `notOk` is recomputed from the
   * filesystem on every request, so an operator who installs the missing tool
   * by hand sees it fall on the next poll with no restart at all. The cost of
   * that is the other direction and is worth saying out loud: this figure can
   * move between two polls with no boot in between, so the threshold is `> 0`
   * and never "changed since the last boot".
   */
  tools: { declared: number; notOk: number };
  /**
   * What `migrate()` found wrong with the database file when this process
   * opened it: a rollback to an older image, or the residue of an interrupted
   * migration. Empty on a clean boot, which is what makes it alertable.
   *
   * Each of these is also an `ops_events` row — that is the copy a restart does
   * not erase, and the restart is when an operator comes looking. This one is
   * scoped to the process now running so that it de-latches, for the reason
   * `lastBootReconcile` above does not.
   *
   * Payload-safe under this file's rule: `detail` carries table names, column
   * names and version numbers, which are schema rather than anything an
   * operator or an agent wrote.
   */
  schemaFaults: SchemaFault[];
}

/**
 * How many directory entries one measurement may look at before it gives up.
 *
 * A checkout store holds a full working tree per slot, `node_modules` included,
 * so this walk is the one part of this route with no natural bound — measured
 * against this repository's own store it was tens of seconds of syscalls. The
 * cap is what stops a gauge from becoming the most expensive thing the server
 * does, and `partial` is what stops the resulting figure from being a quiet
 * lie: a number that stopped early must say so, exactly as a shortened diff
 * does.
 */
const WALK_ENTRY_CAP = 50_000;

interface WalkResult {
  bytes: number;
  partial: boolean;
}

/**
 * Bytes under a directory.
 *
 * **Asynchronous, and that is the point rather than a style choice.** This
 * server is one event loop shared by the run loop, the sweepers and the lock
 * heartbeat, so a synchronous walk of a checkout store is precisely the wedge
 * `/api/health` exists to detect — self-inflicted, once a minute, by the route
 * that reports on it. Every `await` here is a yield.
 *
 * Symlinks are counted by their own size and never followed: a link into the
 * mount would make this walk a repository twice, and one pointing outside would
 * make it walk the host. Anything unreadable contributes zero rather than
 * throwing — this is a gauge, and one unreadable subdirectory must not cost the
 * whole figure.
 */
async function treeBytes(dir: string, budget = { left: WALK_ENTRY_CAP }): Promise<WalkResult> {
  let bytes = 0;
  let partial = false;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return { bytes: 0, partial: false };
  }
  for (const entry of entries) {
    if (budget.left <= 0) return { bytes, partial: true };
    budget.left -= 1;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = await treeBytes(full, budget);
      bytes += sub.bytes;
      partial = partial || sub.partial;
    } else {
      try {
        bytes += (await fs.promises.lstat(full)).size;
      } catch {
        /* vanished between readdir and lstat — it is a gauge */
      }
    }
  }
  return { bytes, partial };
}

function fileBytes(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/**
 * The expensive half: measured rarely, and only once at a time.
 *
 * Five minutes rather than the poll interval, because the answer moves slowly
 * (a checkout store grows when a run installs dependencies) and the measurement
 * is the costliest thing on this route. Single-flight for the same reason the
 * dashboard's poll slows down while a run is working: two monitors polling
 * together must not start two walks.
 */
const STORE_TTL_MS = 5 * 60_000;

interface StoreCache {
  value: StoreUsage;
  inFlight: Promise<StoreUsage> | null;
}

// `V3` since `transcriptsReadable`, as `V2` was for `checkoutsUnmeasured`: a
// pre-upgrade value would be served without it for up to the TTL after a dev
// reload, and a monitor would read the missing field as not false.
const storeCache = ((globalThis as unknown as { __ufStoreUsageV3?: StoreCache })
  .__ufStoreUsageV3 ??= {
  value: {
    databaseBytes: 0,
    checkoutsBytes: 0,
    checkoutsUnmeasured: 0,
    transcriptsBytes: 0,
    transcriptsReadable: false,
    partial: false,
    measuredAt: 0,
    backups: { readable: false, count: 0, bytes: 0, newestAgeSeconds: null },
  },
  inFlight: null,
});

async function measureStores(now: number): Promise<StoreUsage> {
  let checkouts = 0;
  let unmeasured = 0;
  let partial = false;
  // `conflictKey` is the identity the folder claim already uses for "the same
  // directory", so two slots over one host directory — compose defaults
  // `UF_WORKSPACE_2..4` to `${UF_WORKSPACE}` — are measured once rather than
  // once per slot, which would read a monitor's disk threshold at a multiple of
  // the real size. It is keyed on the store path rather than the mount so a
  // mount nested inside another still has a store of its own, and it needs the
  // directory to exist for nothing.
  const measured = new Set<string>();
  // `worktreeStores` rather than each configured mount path, because a store is
  // proved inside its mount against the mount's realpath: through a mount path
  // that is itself a link, a sound store would read as one outside it.
  for (const { path: store } of worktreeStores()) {
    const { rootKey, segs } = conflictKey(store);
    const identity = JSON.stringify([rootKey, segs]);
    if (measured.has(identity)) continue;
    measured.add(identity);
    // The Settings card's reading, so the two cannot disagree about a store:
    // `treeBytes`' first `readdir` follows a link at the store itself, and a
    // monitor was handed the size of wherever it pointed, walked from outside
    // every mount. Such a store, or one this process cannot read, is counted as
    // unmeasured rather than added in as zero.
    const state = await checkoutStoreState(store);
    if (state.state === "absent") continue;
    if (state.state === "unmeasured") {
      unmeasured += 1;
      continue;
    }
    const res = await treeBytes(store);
    checkouts += res.bytes;
    partial = partial || res.partial;
  }
  // Asked of the root before the walk, because `treeBytes` reads a directory it
  // cannot list as empty — right for a subdirectory, and for the root the same
  // zero that told a monitor the transcript store was empty while it was not
  // looked at. The Settings card asks the same function.
  const transcriptRoot = await transcriptRootState(PROJECTS_DIR);
  const transcripts = transcriptRoot.readable
    ? await treeBytes(PROJECTS_DIR)
    : { bytes: 0, partial: false };
  const backups = await backupStore();
  return {
    databaseBytes:
      fileBytes(DB_PATH) + fileBytes(`${DB_PATH}-wal`) + fileBytes(`${DB_PATH}-shm`),
    checkoutsBytes: checkouts,
    checkoutsUnmeasured: unmeasured,
    transcriptsBytes: transcripts.bytes,
    transcriptsReadable: transcriptRoot.readable,
    partial: partial || transcripts.partial,
    measuredAt: now,
    backups: {
      readable: backups.readable,
      count: backups.count,
      bytes: backups.bytes,
      newestAgeSeconds:
        backups.newestAt === null
          ? null
          : Math.round((now - backups.newestAt) / 1000),
    },
  };
}

function storeUsage(now: number): Promise<StoreUsage> {
  if (storeCache.value.measuredAt > 0 && now - storeCache.value.measuredAt < STORE_TTL_MS) {
    return Promise.resolve(storeCache.value);
  }
  storeCache.inFlight ??= measureStores(now)
    .then((value) => {
      storeCache.value = value;
      return value;
    })
    .finally(() => {
      storeCache.inFlight = null;
    });
  return storeCache.inFlight;
}

function window(w: {
  startsAt: number;
  endsAt: number;
  costUSD: number;
  tokens: number;
  fraction: number | null;
  guardFraction: number | null;
  agg: { costGuardUSD: number };
}): StatusWindow {
  return {
    startsAt: w.startsAt,
    endsAt: w.endsAt,
    costUSD: w.costUSD,
    costGuardUSD: w.agg.costGuardUSD,
    tokens: w.tokens,
    fraction: w.fraction,
    guardFraction: w.guardFraction,
  };
}

export async function statusReport(now = Date.now()): Promise<StatusReport> {
  const counts = Object.fromEntries(
    (
      db()
        .prepare("SELECT status, COUNT(*) AS n FROM runs GROUP BY status")
        .all() as Array<{ status: string; n: number }>
    ).map((r) => [r.status, r.n]),
  ) as RunStatusCounts;

  const oldestQueued = db()
    .prepare("SELECT MIN(queued_at) AS at FROM runs WHERE status = 'queued'")
    .get() as { at: number | null };

  // The same snapshot the guard reads, so a fraction here and a refusal in the
  // loop cannot disagree. It is the expensive call on this route; `scanUsage`
  // coalesces concurrent callers and reads incrementally from cached offsets,
  // which is what makes a per-minute poll affordable.
  const [snapshot, stores] = await Promise.all([currentSnapshot(), storeUsage(now)]);
  const ops = opsCounters();
  const boot = recentOpsEvents(1, "boot.reconciled")[0] ?? null;
  const webhook = webhookHealth();
  const age = (at: number | null) => (at === null ? null : Math.round((now - at) / 1000));

  return {
    now,
    uptimeSeconds: Math.round((now - ops.bootedAt) / 1000),
    dataDirOwned: ownsDataDir(),
    runs: counts,
    queue: {
      depth: (counts.queued ?? 0) + (counts.waiting ?? 0),
      oldestQueuedAgeSeconds: age(oldestQueued.at),
    },
    windows: {
      session: window(snapshot.session),
      weekly: window(snapshot.weekly),
    },
    stores,
    sweeper: {
      lastTickAgeSeconds: age(ops.lastSweepAt),
      failures: ops.sweepFailures,
      lastError: ops.lastSweepError,
    },
    liveGuard: {
      lastTickAgeSeconds: age(ops.lastLiveTickAt),
      failures: ops.liveTickFailures,
      lastError: ops.lastLiveTickError,
    },
    webhook: {
      configured: webhook.configured,
      consecutiveFailures: webhook.consecutiveFailures,
      lastAttemptAgeSeconds: age(webhook.lastAttemptAt),
    },
    lastBootReconcile: boot
      ? {
          at: boot.ts,
          closed: Number(boot.detail.closed ?? 0),
          kept: Number(boot.detail.kept ?? 0),
        }
      : null,
    restartClosedOutstanding: restartClosedCount(),
    tools: toolCounts(now),
    // Copied rather than handed out: the list behind it is the one `migrate()`
    // clears and refills, and a caller that held a reference to it would see it
    // emptied under them by the next boot in this process.
    schemaFaults: [...schemaFaultsThisBoot()],
  };
}
