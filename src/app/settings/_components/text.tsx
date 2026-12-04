import { type ReactNode } from "react";
import { type HintTone } from "@/components/ui/Hint";

/**
 * What the selected permission mode lets an agent nobody is watching do.
 *
 * A switch rather than a lookup map, and the unknown case is named rather than
 * falling through to `acceptEdits`: the control beside this shows the four
 * modes this app offers, so a fifth arriving from another build selects none of
 * them and the sentence under it has to be the one that says why.
 */
function permissionNote(
  mode: string,
  isolate: boolean,
): { text: ReactNode; tone: HintTone } {
  switch (mode) {
    case "plan":
      return { text: "Reads and reports; it cannot write a file", tone: "neutral" };
    case "default":
      return {
        text: "Every edit needs an approval nobody is there to give, so tool calls come back refused",
        tone: "warn",
      };
    case "bypassPermissions":
      return {
        text: (
          <>
            No approval for anything — the agent also gets the network and{" "}
            <span className="mono">rm</span>. Only{" "}
            <span className="mono">pkill</span>,{" "}
            <span className="mono">killall</span> and{" "}
            <span className="mono">git worktree prune</span> stay refused
          </>
        ),
        tone: "danger",
      };
    case "acceptEdits":
      return {
        text: isolate ? (
          <>
            Edits files and runs read-only shell without asking.{" "}
            <span className="mono">git add</span> and{" "}
            <span className="mono">git commit</span> are allowed too, because
            the run has its own checkout
          </>
        ) : (
          <>
            Edits files and runs read-only shell without asking.{" "}
            <span className="mono">git add</span> and{" "}
            <span className="mono">git commit</span> come back refused — only a
            run with its own checkout is granted those
          </>
        ),
        tone: "neutral",
      };
    default:
      return {
        text: `“${mode}” is not one of the four modes this app offers — choose one, or the chat's runs are held to whichever it turns out to be`,
        tone: "danger",
      };
  }
}

/**
 * The cost ceilings as the meters and guards actually see them, once reserved
 * headroom is off.
 *
 * Both windows, not just the weekly one. The 5-hour meter is what an operator
 * watches while a run is going, and with only the weekly figure named here
 * nothing anywhere stated the effective session ceiling — so a session bar
 * sitting at 25% of $552.50 reads as a miscalculation of the $650 typed above
 * it, which is the one reading on this page a person acts on.
 */
function effectiveCeilings(
  reserve: number | null,
  sessionCost: number | null,
  weeklyCost: number | null,
): Array<{ label: string; raw: number; effective: number }> {
  if (!reserve) return [];
  return [
    { label: "5-hour", raw: sessionCost },
    { label: "weekly", raw: weeklyCost },
  ]
    .filter((c): c is { label: string; raw: number } => !!c.raw && c.raw > 0)
    .map((c) => ({ ...c, effective: c.raw * (1 - reserve) }));
}

/** Epoch ms → the `YYYY-MM-DDTHH:mm` a datetime-local input wants, in local time. */
function toLocalInput(ms: number | null): string {
  if (ms === null) return "";
  const d = new Date(ms);
  const local = new Date(ms - d.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

/** Comma-separated globs, as the field holds them while being typed. */
function parseGlobs(text: string): string[] {
  return text
    .split(",")
    .map((g) => g.trim())
    .filter(Boolean);
}

/**
 * One `folder: pattern, pattern` line per repository.
 *
 * A line with a folder and nothing after the colon is kept as an empty list,
 * because "copy nothing into this repository's checkouts" is the one thing the
 * global list cannot express and the reason this field exists.
 */
function parseGlobsByRepo(text: string): Record<string, string[]> {
  const map: Record<string, string[]> = {};
  for (const line of text.split("\n")) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const folder = line.slice(0, colon).trim().replace(/\/+$/, "");
    if (!folder) continue;
    map[folder] = parseGlobs(line.slice(colon + 1));
  }
  return map;
}

/**
 * How wide the GitHub credential is, in words, beside the badge saying there is
 * one.
 *
 * The header could already say a token exists and nothing said what it reached.
 * At one repository those are the same sentence; at fifteen they are not, and
 * the difference is what an unattended agent can do to the other fourteen.
 */
function githubScopeNote(summary: unknown): string {
  const s = (summary ?? {}) as { install?: unknown; repositories?: unknown };
  const repositories = Array.isArray(s.repositories) ? (s.repositories as string[]) : [];
  if (repositories.length === 0) return "one token, every repository";
  const scoped = `${repositories.length} folder${repositories.length === 1 ? "" : "s"} scoped`;
  return s.install ? `${scoped}, the rest share one token` : `${scoped}, the rest get none`;
}

function formatGlobsByRepo(map: Record<string, string[]>): string {
  return Object.entries(map)
    .map(([folder, globs]) => `${folder}: ${globs.join(", ")}`)
    .join("\n");
}

/**
 * One `folder: command` line per repository. Split at the first colon, so a
 * command with its own (`npm run test:unit`) survives; a line with a folder and
 * no command is dropped, because a blank command falls back to the install-wide
 * check and an entry that does nothing would read as a gate that is set.
 */
function parseVerifyByRepo(text: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const folder = line.slice(0, colon).trim().replace(/\/+$/, "");
    const command = line.slice(colon + 1).trim();
    if (folder && command) map[folder] = command;
  }
  return map;
}

function formatVerifyByRepo(map: Record<string, string>): string {
  return Object.entries(map)
    .map(([folder, command]) => `${folder}: ${command}`)
    .join("\n");
}

/** How long ago, in the coarsest unit that still says something. */
function ago(ms: number): string {
  const mins = Math.max(0, Math.round((Date.now() - ms) / 60_000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}
export const numOrEmpty = (v: number | null) => (v === null ? "" : String(v));

export {
  FIVE_HOURS_MS,
  ago,
  effectiveCeilings,
  formatGlobsByRepo,
  formatVerifyByRepo,
  githubScopeNote,
  parseGlobs,
  parseGlobsByRepo,
  parseVerifyByRepo,
  permissionNote,
  toLocalInput,
};

/** Mirrors the ceiling `PUT /api/settings` refuses a reset override past. */
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
