import fs from "node:fs";
import path from "node:path";
import { WORKSPACE_MOUNTS, mountById, type WorkspaceMount } from "./config";

/**
 * Folder validation: which mount a folder is in, proved, and which mount a
 * stored folder came from.
 *
 * Lifted out of `orchestrator.ts`, which re-exports `resolveWorkspaceFolder`
 * and `describeFolder` so no importer of `@/lib/orchestrator` had to change.
 * `tasks.ts` needs nothing else of the run loop, and importing it for these two
 * put `tasks.ts`, `taskComments.ts` and `taskRelease.ts` inside the run loop's
 * import cycle. `taskRelease.ts` reads `MAX_TASK_COMMENT` as it loads, so a
 * page-data worker that entered the cycle through `/api/tasks/[id]/comments`
 * reached that read before `taskComments.ts` had set the constant, and
 * `next build` died on `Cannot access 'i' before initialization` whenever a
 * worker happened to be handed that route first (audit finding H3).
 *
 * So this module imports nothing of this app's but `config.ts`, and has to stay
 * that way: an import that reaches back to the run loop closes the cycle again,
 * and `importCycles.test.ts` fails the suite when one does.
 */

/* ------------------------------------------------------------------ */
/* Folder validation                                                   */
/* ------------------------------------------------------------------ */

/**
 * Confine a run to one workspace mount.
 *
 * The folder arrives from an HTTP request and is handed to a process that can
 * write files and run shell commands, so it is resolved to canonical form and
 * checked for containment rather than string-prefixed. `..`, symlinks out of
 * the tree, and absolute escapes all fail this check.
 *
 * Containment is per mount, never against the union: a path being inside *some*
 * mount is checked explicitly by the caller below, and each check still runs
 * both phases against that mount's own root.
 */
function resolveInMount(
  mount: WorkspaceMount,
  input: string,
): { path: string } | { error: string } {
  let root: string;
  try {
    root = fs.realpathSync(mount.path);
  } catch {
    return { error: `Mount "${mount.label}" is not available at ${mount.path}.` };
  }

  const contained = (p: string) => {
    const rel = path.relative(root, p);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };

  // Check containment on the lexically resolved path first. Doing this before
  // touching the filesystem means an escape attempt reports "outside the
  // workspace" rather than whatever ENOENT the bogus path happens to produce.
  const candidate = path.resolve(root, input);
  if (!contained(candidate)) {
    return { error: `Folder is outside the "${mount.label}" mount: ${input}` };
  }

  let real: string;
  try {
    real = fs.realpathSync(candidate);
  } catch (error) {
    // Only these two mean nothing is there. A directory on the path that this
    // server may not search is a folder that may well exist, and "No such
    // folder" sent the operator looking for one that was where they left it.
    // The sentences name the input and the errno and never the path the error
    // carries, which past a link inside the mount is somewhere outside it.
    const code = error instanceof Error && "code" in error ? String(error.code) : "no errno";
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { error: `No such folder in the "${mount.label}" mount: ${input}` };
    }
    if (code === "EACCES") {
      return {
        error:
          `Folder in the "${mount.label}" mount cannot be read by this server: ${input} ` +
          "(permission denied on a directory along its path)",
      };
    }
    return {
      error: `Folder in the "${mount.label}" mount could not be resolved: ${input} (${code})`,
    };
  }

  // Re-check after resolving symlinks: a symlink inside the root can still
  // point outside it, and only the resolved path reveals that.
  if (!contained(real)) {
    return {
      error: `Folder resolves outside the "${mount.label}" mount: ${input}`,
    };
  }

  if (!fs.statSync(real).isDirectory()) {
    return { error: `Not a directory: ${input}` };
  }
  return { path: real };
}

/**
 * Resolve a folder the UI selected, optionally scoped to a named mount.
 *
 * With a `mountId` the folder must live in that mount and nowhere else. Without
 * one — an absolute path, or a caller that predates mounts — the folder is
 * accepted if any single mount contains it; the per-mount check is unchanged,
 * so this widens *which* roots are legal, not what counts as contained.
 */
export function resolveWorkspaceFolder(
  input: string,
  mountId?: string | null,
): string {
  if (mountId) {
    const mount = mountById(mountId);
    if (!mount) throw new Error(`No such workspace mount: ${mountId}`);
    const res = resolveInMount(mount, input);
    if ("error" in res) throw new Error(res.error);
    return res.path;
  }

  let firstError = "";
  for (const mount of WORKSPACE_MOUNTS) {
    const res = resolveInMount(mount, input);
    if (!("error" in res)) return res.path;
    if (!firstError) firstError = res.error;
  }
  throw new Error(firstError || `No such folder in the workspace: ${input}`);
}

// Mount paths are compared against stored run folders, which were canonicalised
// at creation time — so the mount side has to be canonical too or a mount
// reached through a symlink never matches. Only successes are cached: a mount
// that is temporarily absent should resolve once it appears.
const realMountPaths = new Map<string, string>();

export function realMountPath(mount: WorkspaceMount): string {
  const cached = realMountPaths.get(mount.id);
  if (cached !== undefined) return cached;
  try {
    const real = fs.realpathSync(mount.path);
    realMountPaths.set(mount.id, real);
    return real;
  } catch {
    return mount.path;
  }
}

/** Split a stored absolute run folder back into (mount, path within it). */
export function describeFolder(folder: string): {
  mountId: string | null;
  mountLabel: string | null;
  relPath: string;
} {
  for (const mount of WORKSPACE_MOUNTS) {
    const rel = path.relative(realMountPath(mount), folder);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      return { mountId: mount.id, mountLabel: mount.label, relPath: rel };
    }
  }
  // A run from a mount that has since been removed or renamed.
  return { mountId: null, mountLabel: null, relPath: folder };
}
