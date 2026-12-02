import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  UpdateCheckDTO,
  UpdateCommitDTO,
  UpdateCurrentDTO,
  UpdateHistoryDTO,
  UpdateReadingDTO,
  UpdatesDTO,
} from "./apiTypes";
import { DATA_DIR } from "./config";
import { fleetState, setFleetPaused } from "./fleet";
import { workInFlight } from "./orchestrator";
import { privilegeSeparated } from "./privsep";
import { mayWriteDataDir, requireDataDir } from "./serverLock";

/**
 * The app's half of updating itself: what it asks the host's updater for, and
 * when it says the restart may happen.
 *
 * It asks and never does. Replacing this container takes the Docker daemon, and
 * the agents run in here, so the half that can reach it is
 * `scripts/updater/uf_updater.py` on the host. The two meet in one directory of
 * `DATA_DIR`: this process writes `request.json`, the updater writes
 * `status.json`, and the updater reaches both as root through `docker exec`.
 * `/data` is root's 0700, so an agent can read and write neither. That holds
 * only while the agents are another uid, which is why an install without that
 * split is refused here and again by the updater.
 */

/** A reading older than this is an updater that has stopped. It writes every 30 s. */
export const CONNECTED_MS = 2 * 60_000;
const TICK_MS = 5_000;
const MAX_STATUS_BYTES = 256 * 1024;

export interface UpdateRequest {
  id: string;
  kind: "check" | "update";
  commit: string | null;
  /** Restart without waiting for work in flight. */
  interrupt: boolean;
  requestedAt: number;
  /** The app's word that the restart may happen now. */
  go: boolean;
  cancelled: boolean;
  /** This update set the hold on new work, so this update takes it off. */
  heldByUpdate: boolean;
}

export interface UpdaterStatus {
  at: number;
  reading: UpdateReadingDTO | null;
  current: UpdateCurrentDTO | null;
  history: UpdateHistoryDTO[];
}

function text(value: unknown, max = 700): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function orNull(value: unknown, max?: number): string | null {
  return text(value, max) || null;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((v): v is Record<string, unknown> => typeof v === "object" && v !== null)
    : [];
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string").map((v) => text(v)) : [];
}

function parseChecks(value: unknown): UpdateCheckDTO | null {
  const [raw] = records([value]);
  const total = count(raw?.total);
  const pending = count(raw?.pending);
  // Null is "not known". A missing figure read as 0 would be "nothing failed".
  return total === null || pending === null ? null : { total, pending, failed: strings(raw.failed) };
}

function parseReading(raw: Record<string, unknown>): UpdateReadingDTO | null {
  const target = text(raw.target);
  const checkedAt = count(raw.checkedAt);
  if (checkedAt === null) return null;
  return {
    remote: text(raw.remote),
    branch: text(raw.branch),
    checkedAt,
    checkError: orNull(raw.checkError),
    running: orNull(raw.running),
    runningBuiltAt: orNull(raw.runningBuiltAt),
    target: target || null,
    behind: count(raw.behind),
    commits: records(raw.commits).map(
      (c): UpdateCommitDTO => ({
        commit: text(c.commit, 40),
        author: text(c.author, 120),
        date: text(c.date, 40),
        subject: text(c.subject, 300),
      }),
    ),
    checks: parseChecks(raw.checks),
    blocked: orNull(raw.blocked),
    approvals: strings(raw.approvals),
    approveCommand: text(raw.approveCommand),
  };
}

/** Read the updater's file. Null is one that cannot be read as it stands. */
export function parseStatus(raw: string): UpdaterStatus | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const [status] = records([value]);
  const at = count(status?.at);
  if (!status || status.v !== 1 || at === null) return null;
  const [current] = records([status.current]);
  return {
    at,
    reading: parseReading(status),
    current: current
      ? {
          id: text(current.id),
          commit: text(current.commit),
          phase: text(current.phase),
          detail: text(current.detail),
          startedAt: count(current.startedAt) ?? at,
        }
      : null,
    history: records(status.history).map((h) => ({
      id: text(h.id),
      commit: text(h.commit),
      outcome: text(h.outcome),
      detail: text(h.detail),
      backup: orNull(h.backup),
      at: count(h.at) ?? 0,
    })),
  };
}

function updateDir(): string {
  return path.join(DATA_DIR, "update");
}

function readSmall(name: string): string | null {
  const file = path.join(updateDir(), name);
  try {
    return fs.statSync(file).size > MAX_STATUS_BYTES ? null : fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function readStatus(): UpdaterStatus | null {
  const raw = readSmall("status.json");
  return raw === null ? null : parseStatus(raw);
}

function readRequest(): UpdateRequest | null {
  const raw = readSmall("request.json");
  // This process is the one writer, and it renames into place, so a file that
  // does not parse is a fault to hear about rather than no request, and one
  // that does is the object written below.
  return raw === null ? null : (JSON.parse(raw) as UpdateRequest);
}

function writeRequest(request: UpdateRequest): void {
  fs.mkdirSync(updateDir(), { recursive: true, mode: 0o700 });
  const file = path.join(updateDir(), "request.json");
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(request), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

/** An update that was asked for and has not ended. */
export function outstanding(request: UpdateRequest | null, status: UpdaterStatus | null): UpdateRequest | null {
  if (!request || request.kind !== "update") return null;
  if (status?.history.some((entry) => entry.id === request.id)) return null;
  // A cancelled one the updater is already on has not ended until it says so.
  if (request.cancelled && status?.current?.id !== request.id) return null;
  return request;
}

export interface UpdateTick {
  hold: boolean;
  go: boolean;
  release: boolean;
}

/**
 * What the app does about an update on this pass.
 *
 * Work is held only once the build is ready, because a build takes minutes and
 * holding through it would idle the fleet for an update that may yet fail. The
 * hold comes before the first count of work in flight and both are in one
 * synchronous pass, so nothing starts between the count and the go.
 */
export function decideUpdateTick(o: {
  request: UpdateRequest | null;
  status: UpdaterStatus | null;
  held: boolean;
  inFlight: number;
}): UpdateTick {
  const { request, status } = o;
  const nothing = { hold: false, go: false, release: false };
  if (!request || request.kind !== "update") return nothing;
  const ended = request.cancelled || outstanding(request, status) === null;
  if (ended) return { ...nothing, release: request.heldByUpdate };
  if (status?.current?.id !== request.id || status.current.phase !== "ready" || request.go) return nothing;
  return { hold: !o.held, go: request.interrupt || o.inFlight === 0, release: false };
}

function inFlightCount(): number {
  const work = workInFlight();
  return work.cycles + work.assists + work.lands;
}

export function tickUpdates(): void {
  if (!mayWriteDataDir()) return;
  const request = readRequest();
  if (!request) return;
  const tick = decideUpdateTick({
    request,
    status: readStatus(),
    held: fleetState().newWorkPaused,
    inFlight: inFlightCount(),
  });
  if (tick.release) {
    // The record first: a restart between the two leaves work held, which the
    // dashboard shows, where the other order would lift a hold set later.
    writeRequest({ ...request, heldByUpdate: false });
    setFleetPaused(false);
    return;
  }
  if (!tick.hold && !tick.go) return;
  writeRequest({ ...request, heldByUpdate: request.heldByUpdate || tick.hold, go: tick.go });
  if (tick.hold) setFleetPaused(true);
}

const timer = ((globalThis as unknown as {
  __ufUpdateTimer?: { handle: NodeJS.Timeout | null };
}).__ufUpdateTimer ??= { handle: null });

export function startUpdates(): void {
  if (timer.handle) return;
  timer.handle = setInterval(() => {
    try {
      tickUpdates();
    } catch (err) {
      console.error("[usagefoundry] the update tick failed", err);
    }
  }, TICK_MS);
  timer.handle.unref?.();
}

export function updatesReport(now = Date.now()): UpdatesDTO {
  const status = readStatus();
  const request = readRequest();
  const pending = outstanding(request, status);
  const fleet = fleetState();
  return {
    unavailable: privilegeSeparated()
      ? null
      : "The agents run as the server's own user here, so an agent could forge an update request.",
    connected: status !== null && now - status.at < CONNECTED_MS,
    lastSeen: status?.at ?? null,
    reading: status?.reading ?? null,
    current: status?.current ?? null,
    history: status?.history ?? [],
    pending: pending
      ? { commit: pending.commit ?? "", interrupt: pending.interrupt, go: pending.go, cancelled: pending.cancelled }
      : null,
    inFlight: workInFlight(),
    queued: fleet.counts.queued,
  };
}

export type UpdateAnswer = { ok: true; id: string } | { ok: false; error: string };

function refuse(error: string): UpdateAnswer {
  return { ok: false, error };
}

/** Why an update of `commit` cannot be asked for, or null. Pure over the report. */
export function updateRefusal(report: UpdatesDTO, commit: string): string | null {
  if (report.unavailable) return report.unavailable;
  if (!report.connected) return "The updater on the host is not answering.";
  if (report.pending || report.current) return "An update is already under way.";
  const { reading } = report;
  if (!reading?.target) return "The updater has not read GitHub yet.";
  // What is installed is what the page showed, never whatever is newest by now.
  if (reading.target !== commit) return "GitHub has a newer commit than the one on this page. Reload it first.";
  if (reading.running === commit) return "This version is already running.";
  if (reading.blocked) return reading.blocked;
  if (reading.approvals.length > 0) {
    return `This update has to be approved on the host first: ${reading.approvals.join("; ")}.`;
  }
  return null;
}

function newRequest(kind: UpdateRequest["kind"], commit: string | null, interrupt: boolean): UpdateRequest {
  return {
    id: randomBytes(8).toString("hex"),
    kind,
    commit,
    interrupt,
    requestedAt: Date.now(),
    go: false,
    cancelled: false,
    heldByUpdate: false,
  };
}

export function requestUpdate(commit: string, interrupt: boolean): UpdateAnswer {
  requireDataDir();
  const refusal = updateRefusal(updatesReport(), commit);
  if (refusal) return refuse(refusal);
  // A finished update whose hold is not lifted yet would lose that fact here.
  tickUpdates();
  const request = newRequest("update", commit, interrupt);
  writeRequest(request);
  return { ok: true, id: request.id };
}

export function requestUpdateCheck(): UpdateAnswer {
  requireDataDir();
  const report = updatesReport();
  if (report.unavailable) return refuse(report.unavailable);
  if (!report.connected) return refuse("The updater on the host is not answering.");
  if (report.pending || report.current) return refuse("An update is already under way.");
  tickUpdates();
  const request = newRequest("check", null, false);
  writeRequest(request);
  return { ok: true, id: request.id };
}

export function cancelUpdate(): UpdateAnswer {
  requireDataDir();
  const request = outstanding(readRequest(), readStatus());
  if (!request) return refuse("No update is under way.");
  // Past the go the updater may already be replacing this process.
  if (request.go) return refuse("The restart has begun and can no longer be cancelled.");
  writeRequest({ ...request, cancelled: true });
  tickUpdates();
  return { ok: true, id: request.id };
}
