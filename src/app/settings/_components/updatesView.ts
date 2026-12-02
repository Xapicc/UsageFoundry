import type { UpdateCheckDTO, UpdatesDTO } from "@/lib/apiTypes";
import type { BadgeTone, NoticeTone } from "@/lib/format";

export interface UpdateStateView {
  tone: NoticeTone;
  title: string;
  detail: string;
  /** A line for the operator's own terminal, where one is the answer. */
  command: string | null;
  canUpdate: boolean;
}

const INSTALL_COMMAND = "python3 scripts/updater/uf_updater.py install";

export function shortCommit(commit: string | null): string {
  return commit ? commit.slice(0, 12) : "unknown";
}

/**
 * The one sentence over the section, most blocking reading first.
 *
 * "Up to date" is said only where both commits are known and equal. A running
 * build whose commit is unknown never reads as current, and neither does one
 * the updater has stopped reporting on.
 */
export function updateState(report: UpdatesDTO): UpdateStateView {
  const { reading } = report;
  const view = (tone: NoticeTone, title: string, detail = "", more: Partial<UpdateStateView> = {}): UpdateStateView => ({
    tone,
    title,
    detail,
    command: null,
    canUpdate: false,
    ...more,
  });
  if (report.unavailable) return view("warn", "This install cannot update itself.", report.unavailable);
  if (!report.connected) {
    return report.lastSeen === null
      ? view("info", "The updater is not installed.", "On the machine this container runs on, from the repository:", {
          command: INSTALL_COMMAND,
        })
      : view("warn", "The updater is not answering.", "Nothing can be updated until it runs again on this machine.");
  }
  if (report.pending || report.current) return view("info", "An update is under way.");
  if (reading?.checkError) return view("warn", "The last check failed.", reading.checkError);
  if (!reading?.target) return view("info", "GitHub has not been read yet.");
  if (reading.blocked) return view("warn", "This version cannot be installed.", reading.blocked);
  if (reading.running === reading.target) return view("neutral", "Up to date.");
  if (reading.approvals.length > 0) {
    return view(
      "warn",
      "The next update needs your approval on this machine",
      `because ${reading.approvals.join(", and ")}. In a terminal there:`,
      { command: reading.approveCommand },
    );
  }
  const what =
    reading.behind === null
      ? "A version from GitHub can be installed."
      : `${reading.behind} new commit${reading.behind === 1 ? "" : "s"} on GitHub.`;
  return view("info", what, "", { canUpdate: true });
}

const PHASES: Record<string, string> = {
  checking: "Checking",
  building: "Building the new version",
  ready: "Built, waiting to restart",
  "backing-up": "Backing up the database",
  restarting: "Restarting into the new version",
  "rolling-back": "Going back to the earlier version",
};

export function phaseText(phase: string): string {
  return PHASES[phase] ?? phase;
}

const OUTCOMES: Record<string, { label: string; tone: BadgeTone }> = {
  done: { label: "Installed", tone: "ok" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  failed: { label: "Not installed", tone: "warn" },
  "rolled-back": { label: "Rolled back", tone: "warn" },
  broken: { label: "Failed", tone: "danger" },
};

export function outcomeBadge(outcome: string): { label: string; tone: BadgeTone } {
  return OUTCOMES[outcome] ?? { label: outcome, tone: "neutral" };
}

/** Absent and empty are both said: neither is a commit whose checks passed. */
export function checksText(checks: UpdateCheckDTO | null): string {
  if (!checks) return "GitHub's checks could not be read";
  if (checks.total === 0) return "GitHub ran no checks on it";
  const parts: string[] = [];
  if (checks.failed.length > 0) parts.push(`failing: ${checks.failed.join(", ")}`);
  if (checks.pending > 0) parts.push(`${checks.pending} still running`);
  return `GitHub's checks: ${parts.length > 0 ? parts.join("; ") : `all ${checks.total} finished, none failing`}`;
}

export function workText(work: UpdatesDTO["inFlight"]): string {
  const part = (n: number, one: string, many: string) => (n === 0 ? [] : [`${n} ${n === 1 ? one : many}`]);
  return [
    ...part(work.cycles, "run", "runs"),
    ...part(work.assists, "review or chat turn", "reviews or chat turns"),
    ...part(work.lands, "merge", "merges"),
  ].join(", ");
}
