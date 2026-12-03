import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { GIT_SYNC_TIMEOUT_MS } from "./git";
import {
  STALE_MS,
  heartbeatVerdict,
  lockVerdict,
  ownershipRefusal,
  parseLock,
  stillBeating,
  type ServerLock,
} from "./serverLock";

/**
 * Covers the lock's decision, and only that.
 *
 * It earns a test on the same grounds `planItem` and `landRefusal` do: it is
 * pure, and both ways of getting it wrong are silent and expensive in opposite
 * directions. Claim while another server is alive and the four boot reconcilers
 * mark every in-flight run failed while its agent keeps working and keeps
 * billing — which is the incident this exists to prevent, and which typechecks,
 * throws nothing, and reads afterwards exactly like a server that restarted.
 * Refuse while nobody is there and the reconcilers never run at all, so a run
 * killed by a crash holds its folder for ever and every later run queues behind
 * an empty directory.
 */

const NOW = 1_700_000_000_000;

/** This container on this boot, as `os.hostname()` and the kernel name them. */
const HERE = { hostname: "3ebe2d68cb0d", bootId: "c8829d50-9d0c-4165-9a5c-48fa2585ee96" };

/** What the previous version wrote: everything but where the pid was read. */
const legacy = {
  pid: 7,
  ownerId: "owner-a",
  startedAt: NOW - 60_000,
  heartbeatAt: NOW - 500,
};

const held: ServerLock = { ...legacy, ...HERE };

describe("parseLock", () => {
  it("reads a well-formed record", () => {
    assert.deepEqual(parseLock(JSON.stringify(held)), held);
  });

  it("treats an unreadable lock as no lock", () => {
    // Each of these is reachable: a truncated write, a full disk, a file from a
    // build that recorded different fields. None is evidence of a live owner,
    // and reading one as an owner would strand every run behind it.
    for (const raw of ['{"pid":7', "", "null", "[]", '{"pid":"7","ownerId":"a"}']) {
      assert.equal(parseLock(raw), null, `expected null for ${JSON.stringify(raw)}`);
    }
  });

  it("rejects an empty ownerId, which would make every owner look identical", () => {
    assert.equal(parseLock(JSON.stringify({ ...held, ownerId: "" })), null);
  });

  it("reads the previous version's lock as a lock written somewhere unknown", () => {
    // Not as no lock: that is `claim` outright, and the one server it would
    // walk over is an old one still beating on the volume.
    assert.deepEqual(parseLock(JSON.stringify(legacy)), {
      ...legacy,
      hostname: null,
      bootId: null,
    });
  });
});

describe("lockVerdict", () => {
  const self = { pid: 7804, now: NOW, ...HERE };

  it("claims a directory nobody has locked", () => {
    assert.equal(lockVerdict(null, self, false), "claim");
  });

  it("claims when the last heartbeat is older than the stale window", () => {
    const old = { ...held, heartbeatAt: NOW - STALE_MS - 1 };
    assert.equal(lockVerdict(old, self, true), "claim");
  });

  it("holds off for a live owner on another pid", () => {
    // The incident: the server is pid 7 and still working, an agent's `npm run
    // dev` comes up as pid 7804 and inherits DATA_DIR.
    assert.equal(lockVerdict(held, self, true), "held");
  });

  it("claims its own pid back after a restart", () => {
    // A container restart lands the server on the same pid in a fresh
    // namespace, so the lock its predecessor left is fresh and names *us*. A
    // live stranger cannot be holding our pid — pids are unique among live
    // processes — so this is our own lock and reconciling is the whole point
    // of the boot. The container keeps its hostname across the restart and the
    // kernel its boot id, which is what says the pid was read where ours is.
    assert.equal(lockVerdict(held, { pid: 7, now: NOW, ...HERE }, true), "claim");
  });

  it("watches a lock carrying our pid that another container wrote", () => {
    // Audit M7. Every container from this image starts node under tini at
    // nearly the same pid, each in its own namespace, so the first server's
    // live lock names the second's pid. Claiming it ran the boot reconcilers
    // over live runs. `held` would be wrong the other way: the pid probe finds
    // *us* at that pid, so it says alive whether or not the writer is, and a
    // container recreated after a hard kill would be read-only for good. The
    // heartbeat decides instead.
    const self7 = { pid: 7, now: NOW, ...HERE };
    assert.equal(
      lockVerdict({ ...held, hostname: "9b1e0f4a7c22" }, self7, true),
      "observe",
    );
  });

  it("watches a lock carrying our pid from another boot of the kernel", () => {
    // Two hosts given one hostname and one volume, or a host that rebooted
    // inside the stale window.
    const self7 = { pid: 7, now: NOW, ...HERE };
    assert.equal(
      lockVerdict({ ...held, bootId: "0d6f3a8e-2b45-4c1d-9e07-5a3c8b1f6e90" }, self7, true),
      "observe",
    );
  });

  it("watches, and does not refuse, the previous version's lock carrying our pid", () => {
    // It recorded only the pid, which is the thing no longer trusted alone. An
    // upgrade stopped the server that wrote it, so the file does not move and
    // the observation claims four seconds later; `held` would strand the
    // upgrade read-only.
    const fromBefore = { ...legacy, hostname: null, bootId: null };
    assert.equal(lockVerdict(fromBefore, { pid: 7, now: NOW, ...HERE }, true), "observe");
    assert.equal(
      lockVerdict({ ...fromBefore, heartbeatAt: NOW - STALE_MS - 1 }, { pid: 7, now: NOW, ...HERE }, true),
      "claim",
    );
  });

  it("does not match two unknowns", () => {
    // A process with no boot id to read (no /proc) cannot say where its own
    // pid was read, so it cannot say the lock's was read there too.
    const unknown = { hostname: HERE.hostname, bootId: null };
    assert.equal(
      lockVerdict({ ...held, ...unknown }, { pid: 7, now: NOW, ...unknown }, true),
      "observe",
    );
  });

  it("watches a fresh lock whose pid has gone", () => {
    assert.equal(lockVerdict(held, self, false), "observe");
  });

  it("claims a stale lock whose pid has gone, rather than watching it", () => {
    // The one lock state where the order of the questions changes the verdict,
    // and it is the state a server killed without releasing leaves behind.
    // Staleness is asked before both pid comparisons, so this is `claim` and
    // not the `observe` above: a dead pid and a beat older than STALE_MS are
    // two independent readings of the same corpse. Asking staleness last —
    // which `STALE_MS`'s own docblock claimed for a while — reaches the same
    // claim four seconds later, and would spend those four seconds on every
    // boot after a kill.
    const old = { ...held, heartbeatAt: NOW - STALE_MS - 1 };
    assert.equal(lockVerdict(old, self, false), "claim");
  });
});

describe("heartbeatVerdict", () => {
  // The owner never asked this question. `beat()` wrote the file every second
  // and compared nothing, so a stall past `STALE_MS` handed the directory to a
  // second process — which ran all six boot reconcilers over live runs — and
  // then the first process's next beat overwrote that lock with its own owner
  // id and carried on. Both then held the directory permanently, with the
  // folder claim's guarantee void and nothing anywhere reporting it.

  it("keeps beating on its own lock", () => {
    assert.equal(heartbeatVerdict(held, held.ownerId), "beat");
  });

  it("stands down when the lock names a different owner", () => {
    assert.equal(heartbeatVerdict({ ...held, ownerId: "owner-b" }, held.ownerId), "lost");
  });

  it("takes an absent lock back rather than treating it as a loss", () => {
    // Absence is the clean-shutdown signal, as `stillBeating` reads it: the
    // owner releases by unlinking, so nobody holds the directory and restamping
    // it takes back something no other process has claimed. Reading this as a
    // loss would make any wiped or rotated data directory permanently
    // read-only.
    assert.equal(heartbeatVerdict(null, held.ownerId), "beat");
  });

  it("does not decide on the pid or the timestamp", () => {
    // Only the owner id is evidence that it changed hands — the same test
    // `releaseDataDir` makes before it deletes the file. A pid is reused across
    // a restart by design, and a heartbeat this process wrote is naturally
    // older than now.
    assert.equal(
      heartbeatVerdict({ ...held, pid: 999, heartbeatAt: 0 }, held.ownerId),
      "beat",
    );
  });
});

describe("STALE_MS", () => {
  it("is longer than a single synchronous git call", () => {
    // The arithmetic the whole margin turns on: `gitSync` is a `spawnSync` with
    // git's own ceiling on it, and one `git status --porcelain` on the
    // admission path can reach it. At the old 15s a working server missed the
    // window on one call with no other load at all, and a second process was
    // then entitled to close out every run in flight.
    assert.ok(
      STALE_MS > GIT_SYNC_TIMEOUT_MS,
      `STALE_MS (${STALE_MS}) must exceed one gitSync ceiling (${GIT_SYNC_TIMEOUT_MS})`,
    );
  });
});

describe("ownershipRefusal", () => {
  // The sentence every writer in the app answers with, so both directions are
  // silent and expensive. Refuse when we do own the directory and the server
  // refuses its own operator; permit when we do not and two processes admit
  // runs against one SQLite file, which is the collision the folder claim
  // exists to prevent and which nothing afterwards reports.
  it("permits the owner", () => {
    assert.equal(ownershipRefusal("owned", null), null);
  });

  it("permits a process that has never asked", () => {
    // The claim is made once, at boot. Refusing here would refuse every caller
    // that reaches this module without a boot in front of it.
    assert.equal(ownershipRefusal("unclaimed", null), null);
  });

  it("refuses a second server, naming the pid that holds the directory", () => {
    const refusal = ownershipRefusal("held", { pid: 4231 });
    assert.match(refusal ?? "", /process 4231/);
    assert.match(refusal ?? "", /does not own its data directory/);
  });

  it("refuses an owner that lost the directory, in different words", () => {
    // Same answer, different diagnosis: this one is *this* server having
    // stalled, and telling the operator it was never the owner would send them
    // looking for a second server that does not exist.
    const refusal = ownershipRefusal("lost", { pid: 4231 });
    assert.match(refusal ?? "", /lost its claim/);
    assert.match(refusal ?? "", /process 4231/);
  });

  it("still refuses when there is no lock to name", () => {
    // Reachable: the heartbeat gives ownership up when it cannot write the file
    // at all, so there is no owner to point at — and that is the case where
    // carrying on writing would be worst.
    assert.match(ownershipRefusal("lost", null) ?? "", /another server process/);
  });
});

describe("stillBeating", () => {
  it("sees a heartbeat advance", () => {
    assert.equal(stillBeating(held, { ...held, heartbeatAt: held.heartbeatAt + 1 }), true);
  });

  it("sees the lock change hands even without a later timestamp", () => {
    assert.equal(stillBeating(held, { ...held, ownerId: "owner-b" }), true);
  });

  it("reports silence when nothing moved", () => {
    assert.equal(stillBeating(held, { ...held }), false);
  });

  it("treats a released lock as silence", () => {
    // Absence is the clean-shutdown signal, not a reason to wait longer.
    assert.equal(stillBeating(held, null), false);
  });
});
