import fs from "node:fs";
import path from "node:path";

import { getJSON, setJSON } from "./db";
import { STACKS_ROOT, readReceipts, type StackReceipt } from "./stacks";

/**
 * Pi extensions: code a stack installed, switched on here, and loaded into local
 * work cycles with `-e`.
 *
 * ## Why a stack installs them and this app never does
 *
 * Pi runs an extension inside its own process, with everything the cycle's
 * sandbox lets that process reach, which is why every local cycle passes `-ne`
 * and loads nothing it discovers (`docs/agent/local-provider/pi-harness.md`).
 * An extension taken from a workspace mount, a repository's `.pi/` or a
 * directory the agent uid owns is one a cycle could rewrite for the next. A
 * stack's `pkg/<name>` is none of those: the applier writes it at boot, when no
 * agent process is alive, and hands it to root before anything is linked. And
 * the install is a `stack.json` an operator can read and `rm -r`, which is the
 * whole of what the stacks mechanism promises (`docs/agent/security/stacks.md`).
 * So this module installs nothing: it lists what the receipts record and keeps a
 * switch per extension.
 *
 * ## Why a switch on top of the stack
 *
 * A stack is applied once per boot, so taking an extension away through the
 * stack is an edit and a restart. The switch is the way to stop one between two
 * work cycles. It is off until pressed, as a plugin is: switching one on is the
 * act that puts its code into every local cycle, and it is pressed on the page
 * that says which tools that adds.
 *
 * ## Its own settings row
 *
 * Not a key of `Settings`, for `plugins.ts`'s reason: Save sends the whole
 * object, so a stale tab's unrelated edit would silently clear a list that
 * decides what code an agent loads.
 */

const KEY = "piExtensions.enabled";

/** One extension a stack's receipt records. */
export interface PiExtension {
  /** Absolute, resolved by the applier; also the switch's key. */
  path: string;
  /** The stack that installed it. */
  stack: string;
  /** What it registers, each named on `--tools` when it loads. */
  tools: string[];
}

export interface PiExtensionProblem {
  message: string;
  /** The stored entry, when the problem is a switched-on extension the list has no row for. */
  enabledPath: string | null;
}

export interface PiExtensionsReport {
  extensions: (PiExtension & { enabled: boolean })[];
  problems: PiExtensionProblem[];
}

/** What one cycle loads, and each switched-on extension it does not, with why. */
export interface PiExtensionPlan {
  load: PiExtension[];
  notLoaded: { path: string; reason: string }[];
}

function within(p: string, dir: string): boolean {
  const relative = path.relative(dir, p);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Every extension an `ok` receipt records, held inside that stack's own
 * `pkg/<name>`.
 *
 * Pure, and tested, because both of its failures are silent. An extension
 * offered from a failed receipt is code the install did not finish; and a
 * receipt is a file this app reads rather than writes, so an entry pointing out
 * of its own stack's directory — into another stack's, or anywhere — is refused
 * here by the path alone and reported, rather than drawn as installed.
 */
export function availablePiExtensions(
  receipts: readonly StackReceipt[],
  root: string = STACKS_ROOT,
): { extensions: PiExtension[]; problems: string[] } {
  const extensions: PiExtension[] = [];
  const problems: string[] = [];
  for (const receipt of receipts) {
    if (receipt.status !== "ok") continue;
    const pkg = path.join(root, "pkg", receipt.name);
    for (const entry of receipt.piExtensions) {
      if (!within(path.normalize(entry.path), pkg)) {
        problems.push(
          `Stack "${receipt.name}" records a Pi extension outside its own package directory, which is not offered: ${entry.path}`,
        );
        continue;
      }
      extensions.push({ path: entry.path, stack: receipt.name, tools: [...entry.tools] });
    }
  }
  extensions.sort((a, b) => a.path.localeCompare(b.path));
  return { extensions, problems };
}

/**
 * Which switched-on extensions a cycle loads, in a fixed order.
 *
 * Pure, and tested, because each way it goes wrong passes unnoticed: an
 * extension switched on whose stack has gone must be said rather than dropped,
 * since a cycle without it behaves exactly as one that never had it; and two
 * extensions declaring one tool name must not both load, because the cycle's
 * `--tools` can name the tool only once and which extension answers it would be
 * whichever Pi registered last. The first by path keeps it, and the order is the
 * path's so that it is the same every cycle and a resumed session's tools do
 * not move.
 *
 * `refused` carries the reason an extension failed a check made on disk, so the
 * plan reports that reason rather than "no stack records it".
 */
export function planPiExtensions(
  enabled: readonly string[],
  available: readonly PiExtension[],
  refused: ReadonlyMap<string, string> = new Map(),
): PiExtensionPlan {
  const byPath = new Map(available.map((extension) => [extension.path, extension]));
  const claimedBy = new Map<string, string>();
  const load: PiExtension[] = [];
  const notLoaded: PiExtensionPlan["notLoaded"] = [];
  for (const stored of [...new Set(enabled)].sort()) {
    const refusal = refused.get(stored);
    if (refusal !== undefined) {
      notLoaded.push({ path: stored, reason: refusal });
      continue;
    }
    const extension = byPath.get(stored);
    if (!extension) {
      notLoaded.push({ path: stored, reason: "no installed stack records it any more" });
      continue;
    }
    const clash = extension.tools.find((tool) => claimedBy.has(tool));
    if (clash !== undefined) {
      notLoaded.push({
        path: stored,
        reason: `its tool "${clash}" is also declared by ${claimedBy.get(clash)}, which loads first`,
      });
      continue;
    }
    for (const tool of extension.tools) claimedBy.set(tool, extension.path);
    load.push(extension);
  }
  return { load, notLoaded };
}

function storedPaths(): string[] {
  const raw = getJSON<unknown>(KEY, []);
  return Array.isArray(raw) ? raw.filter((entry): entry is string => typeof entry === "string") : [];
}

/**
 * Why an extension cannot be loaded as it stands on disk, or null when it can.
 *
 * Proved where it is used as well as by the applier, `enabledPluginDirs`'
 * reason: the receipt is what was true at boot, and only a check at use time
 * sees a path that has since gone or been replaced by a link out of the stack.
 */
function onDiskProblem(extension: PiExtension, root: string = STACKS_ROOT): string | null {
  try {
    const realPkg = fs.realpathSync(path.join(root, "pkg", extension.stack));
    const real = fs.realpathSync(extension.path);
    if (!within(real, realPkg)) {
      return `it resolves outside stack "${extension.stack}"'s package directory, to ${real}`;
    }
    return null;
  } catch (err) {
    return `it is not on disk (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`;
  }
}

function installed(): { extensions: PiExtension[]; problems: string[] } {
  const read = readReceipts();
  const { extensions, problems } = availablePiExtensions(read.receipts);
  return { extensions, problems: read.problem ? [read.problem, ...problems] : problems };
}

/**
 * What this cycle loads. Read per cycle, as the plugin list is, so a switch
 * reaches a run in flight at its next work cycle.
 */
export function piExtensionsForCycle(): PiExtensionPlan {
  const enabled = storedPaths();
  if (enabled.length === 0) return { load: [], notLoaded: [] };
  const { extensions } = installed();
  const refused = new Map<string, string>();
  for (const extension of extensions) {
    if (!enabled.includes(extension.path)) continue;
    const problem = onDiskProblem(extension);
    if (problem !== null) refused.set(extension.path, problem);
  }
  return planPiExtensions(enabled, extensions, refused);
}

/** The list Settings › Pi extensions draws. */
export function piExtensionsReport(): PiExtensionsReport {
  const enabled = new Set(storedPaths());
  const { extensions, problems } = installed();
  const listed = new Set(extensions.map((extension) => extension.path));
  return {
    extensions: extensions.map((extension) => ({ ...extension, enabled: enabled.has(extension.path) })),
    problems: [
      ...problems.map((message) => ({ message, enabledPath: null })),
      // A switched-on extension with no row has no switch either, so the
      // problem carries one: otherwise a stack removed and later re-added would
      // bring its extension back on without anyone pressing anything.
      ...[...enabled]
        .filter((stored) => !listed.has(stored))
        .sort()
        .map((stored) => ({
          message: `A switched-on Pi extension is not loaded, because no installed stack records it any more: ${stored}`,
          enabledPath: stored,
        })),
    ],
  };
}

/**
 * Switch one extension on or off.
 *
 * On proves the path is one an `ok` receipt records, is on disk inside its
 * stack, and declares no tool a switched-on extension already declares — each
 * refused here, by name, rather than left to show up as a line on some run's
 * log. Off proves nothing, `setPluginEnabled`'s reason: the entries most in
 * need of switching off are the ones whose stack has gone.
 */
export function setPiExtensionEnabled(input: string, enabled: boolean): void {
  const next = new Set(storedPaths());
  if (!enabled) {
    next.delete(input);
    setJSON(KEY, [...next].sort());
    return;
  }
  const { extensions } = installed();
  const extension = extensions.find((candidate) => candidate.path === input);
  if (!extension) throw new Error(`Not a Pi extension an installed stack records: ${input}`);
  const problem = onDiskProblem(extension);
  if (problem !== null) throw new Error(`Cannot switch on ${input}: ${problem}.`);
  for (const other of extensions) {
    if (other.path === input || !next.has(other.path)) continue;
    const clash = extension.tools.find((tool) => other.tools.includes(tool));
    if (clash !== undefined) {
      throw new Error(`Cannot switch on ${input}: its tool "${clash}" is also declared by ${other.path}, which is on.`);
    }
  }
  next.add(input);
  setJSON(KEY, [...next].sort());
}
