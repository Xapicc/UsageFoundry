import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLAUDE_CONFIG_DIR } from "./config";
import { childCredentials, privilegeSeparated } from "./privsep";

/**
 * The empty files the CLI's sandbox needs to find, so that constructing one
 * does not fail.
 *
 * Claude Code's sandbox makes its own configuration surface unwritable by
 * bind-mounting `/dev/null` over a fixed list of paths **inside every tree it
 * exposes** — an agent that can rewrite `settings.json`, `hooks/` or `skills/`
 * can rewrite its own permission boundary, so the boundary is overmounted
 * rather than merely denied. bwrap needs a target inode for each of those
 * binds, and creates one where it finds nothing. When that create is refused it
 * aborts the whole sandbox, **before the command runs at all** — which reaches
 * this app as a `Bash` tool call that failed with bwrap's exit code and an
 * error naming a settings file the command never touched:
 *
 *     Exit code 1
 *     bwrap: Can't create file at /workspace/.uf-worktrees/x-1/.claude/skills: Permission denied
 *
 * Measured on this install: 255 such results over 2026-08-25 to 2026-09-04,
 * 15-56 a day, naming 261 paths between them, 252 of which are one of the
 * twelve names below inside a project tree. The commands were `cat`, `sed -n`,
 * `grep` and `git log`.
 *
 * Creating the mount points first removes the step that fails. It cannot make
 * the sandbox weaker: an empty file that gets `/dev/null` bound over it is
 * exactly what bwrap would have made itself, and the twelve paths are
 * unreadable inside any sandboxed session either way.
 *
 * Why *all twelve* rather than the ones seen failing: bwrap stops at the first
 * mount point it cannot create, so the name in the message is whichever it
 * reached first. Leaving one out moves the failure rather than removing it.
 *
 * The config directory is covered too, and by its own list rather than this one
 * — `SANDBOX_CONFIG_DIR_NAMES` below, which is also where the reasoning for
 * what is refused there now lives. This paragraph used to say that directory was
 * deliberately not covered, on the arithmetic that eight of 261 failures named
 * something under `$CLAUDE_CONFIG_DIR`. That premise stopped holding the day
 * this shipped: of the 460 mount-time failures between then and 2026-09-13,
 * **260 are in the config directory** and they are the only ones still arriving.
 * Not one of the twelve below has failed since 2026-09-04.
 *
 * Read out of the CLI's own sandbox construction at 2.1.260, and confirmed
 * against what a live sandboxed session leaves on disk: each of these paths is
 * a character device with `rdev=1,3` while a session holds it. The list is
 * therefore *this* CLI's, and a version that adds a name would start failing on
 * it again — visibly, as the same error, which is the direction that can be
 * noticed. `sandboxMountPoints.test.ts` reads the shipped binary and fails when
 * the names it binds are not the names these lists hold, so that noticing does
 * not depend on somebody reading a run log.
 */
export const SANDBOX_MOUNT_POINT_NAMES: readonly string[] = [
  "settings.json",
  "settings.local.json",
  "skills",
  "commands",
  "agents",
  "hooks",
  "launch.json",
  "workflows",
  "routines",
  "output-styles",
  "scheduled_tasks.json",
  "loop.md",
];

/**
 * The same problem one directory over, where the failures now are.
 *
 * `$CLAUDE_CONFIG_DIR` gets a **third** list, longer than the twelve above and
 * overlapping them by name only. It is the same mechanism — `/dev/null` bound
 * over the CLI's own configuration surface — with one difference that decides
 * everything here: for a path that exists the CLI emits `--ro-bind <path>
 * <path>`, and only for a path that is **missing** does it emit `--ro-bind
 * /dev/null <path>`, which is the form that makes bwrap create a target. So the
 * names that fail are exactly the names a given install does not have, and they
 * are stable per install rather than per run.
 *
 * Measured on this install over 2026-09-04 to 2026-09-13, counting tool calls
 * rather than paths: 260 of the 460 failures since the twelve above shipped are
 * here, and after 2026-09-04 they are the only kind still arriving — 20 of them
 * on the last day counted. Every one names a member of this list or of
 * `SANDBOX_CONFIG_DIR_REFUSED`.
 *
 * **Three messages and one defect, and the second two are a limit on this
 * fix rather than a part of it.** `Can't create file at` is the create being
 * refused, and is 119 of the 260 — the whole of what pre-creating removes. The
 * other 16 are `Can't get type of source` and `Can't find source path`, which
 * are the race the other way round: the CLI saw the path when it built the argv,
 * emitted `--ro-bind <path> <path>` for it, and bwrap found it gone. Something
 * deletes these between the two, and **what was not established.** It is not the
 * sandbox's own scrub, which covers planted bare-repo files and nothing else;
 * the CLI does unlink both `policy-limits.json` signatures, but only on a policy
 * fetch that returns none, which is not obviously happening here. So this fix
 * runs immediately before every spawn, which is the most it can do against a
 * deleter it cannot name: it narrows that window rather than closing it, and if
 * the 16 do not go to zero after this ships, that is the thing still to find.
 * Do not read a residual `Can't find source path` as this list being wrong.
 *
 * **Only the names the CLI itself treats as files, and not all of those.** Its
 * list marks each entry file or directory (the two are built from the same
 * array and told apart by a set declared beside it, which is the file half),
 * and an empty file where a directory belongs is the `skills` harm the list
 * above names, one directory over. `SANDBOX_CONFIG_DIR_REFUSED` holds
 * everything left out, each kind with its reason, and the two lists together are
 * the CLI's whole list: the test asserts that, so a name a later version adds
 * belongs to neither and fails rather than arriving as a dead tool call nobody
 * attributes to an upgrade.
 *
 * **What this does not cover, stated because it is nearly half the failures.**
 * Of the 260, these ten account for 135. The 77 in directories stopped on
 * 2026-09-07 without this app doing anything, because the CLI creates its own
 * caches the first time it wants them. The remaining 48 are `policy-limits.json`
 * (38, last 2026-09-11) and `remote-settings.json` (10, last 2026-09-11), and
 * `SANDBOX_CONFIG_DIR_REFUSED` says why those two stay. What is left after this
 * is therefore the two policy documents and nothing else — every one of the 26
 * failures recorded on 2026-09-12 and 2026-09-13 is one of these ten names.
 *
 * **`remote-settings.json.synced-at` joined in 2.1.310, and it is a
 * placeholder rather than a refusal.** It is the CLI's record of when it last
 * synced remote settings, bound beside the two signatures in the same loop.
 * Unlike the policy stamp, an empty one reads exactly as none: the reader takes
 * the file only if its trimmed contents match `/^\d{1,16}$/` and otherwise
 * answers `undefined`, the same as for a missing file, so the cache's age reads
 * as unknown either way (read from the 2.1.310 bundle, not run). No failure of
 * it has been seen, because no run has been on 2.1.310 yet.
 */
export const SANDBOX_CONFIG_DIR_NAMES: readonly string[] = [
  "daemon.json",
  "launch.json",
  "loop.md",
  "policy-limits.json.signature-iat.json",
  "policy-limits.json.signature.json",
  "remote-settings-helper-consent",
  "remote-settings-consent.json",
  "remote-settings.json.signature-iat.json",
  "remote-settings.json.signature.json",
  "remote-settings.json.synced-at",
  "scheduled_tasks.json",
];

/**
 * The rest of the CLI's config-directory list, and why each kind stays missing.
 *
 * Exported to be asserted against, not to be read at runtime: nothing creates
 * these and nothing should. It exists so that the CLI's list is accounted for
 * name by name in one place or the other, which is what lets the test fail on a
 * name a later version adds instead of letting it arrive as a dead tool call.
 *
 * Four reasons, and the first covers twenty-two of the twenty-six:
 *
 *   - **a directory.** These are the operator's real `~/.claude` through a bind
 *     mount: `projects` is their transcripts, `plugins` what they installed,
 *     `rules`, `skills` and `agents` what they wrote. An empty file at one of
 *     those names is not a mount point, it is that directory gone — and this
 *     install already carries one, a zero-byte `local` that something else
 *     created, to show it is not hypothetical. `mkdir` would be the safe verb
 *     and is still not this app's to call here: the CLI makes each of these the
 *     first time it wants it, which is why all 77 of their failures stopped on
 *     2026-09-07 with nothing done about them.
 *   - **the two documents a signature attests.** `policy-limits.json` and
 *     `remote-settings.json` are what a managed install's policy *is*. An empty
 *     target for the *signature* beside one is a file carrying no decision, and
 *     is created above; the policy itself is not, even empty, because what an
 *     unparseable policy means is the CLI's to decide and this app inventing the
 *     document it decides against is not a trade available here. This is the one
 *     part of the defect the fix leaves in place: 48 failures, last seen
 *     2026-09-11. Anyone reaching for it again needs the CLI's answer to "what
 *     does a zero-byte `policy-limits.json` mean" first, and that answer is not
 *     in this repository.
 *   - **`policy-limits.json.stamp.json`**, bound since 2.1.280: not a
 *     signature but the CLI's own voucher for the policy it has cached (an
 *     identity hash, the policy's `sha`, `confirmed_at` and a `hipaa_seen`
 *     history), written beside `policy-limits.json` on a fetch. An empty one is
 *     not the same as none. A missing stamp reads as `absent`; an empty one
 *     fails its schema and reads as `unusable`, which the CLI turns into that
 *     history marked incomplete and the cache treated as unvouched. That is a
 *     policy decision taken against a file this app would have invented, so it
 *     is refused for the policy documents' reason. It has never failed here: the
 *     CLI wrote it on this install, 339 bytes, the same instant as the policy.
 *   - **`CLAUDE.md`**, the operator's global memory: a file, otherwise
 *     qualifying, and content a person wrote or will write. It has never failed
 *     here — it exists on any install that has ever used it — and inventing an
 *     empty one would be this app writing into somebody's memory to save a tool
 *     call.
 */
export const SANDBOX_CONFIG_DIR_REFUSED: readonly string[] = [
  "CLAUDE.md",
  "agents",
  "backups",
  "commands",
  "cowork_plugins",
  "daemon",
  "hooks",
  "jobs",
  "local",
  "mcp-discovery-cache",
  "mcp-skill-archives",
  "output-styles",
  "plugins",
  "policy-limits.json",
  "policy-limits.json.stamp.json",
  "projects",
  "remote-settings.json",
  "routines",
  "rules",
  "seed-admin",
  "session-env",
  "shares",
  "shell-snapshots",
  "skills",
  "state",
  "workflows",
];

/**
 * What keeps the placeholders out of the run's own commits.
 *
 * An isolated run is ordered to commit, and `git add -A` stages whatever is
 * untracked: without this, twelve empty files would land on the run's branch in
 * the eleven of fourteen repositories here whose `.gitignore` says nothing
 * about `.claude/`. Worse than noise — an empty file named `skills` is a
 * directory that no longer works for whoever checks that branch out.
 *
 * A `.gitignore` *inside* `.claude/` rather than a line in the repository's own
 * or in `.git/info/exclude`: the first is a tracked file this app must not
 * edit, and the second is shared with the operator's checkout by every linked
 * worktree (git reads `info/exclude` from the common directory, not the
 * worktree's). This file is confined to the directory the placeholders are in.
 *
 * The entries are anchored and named one by one rather than written as `*`, so
 * that a repository which genuinely tracks something under `.claude/` keeps
 * seeing it. Ignoring cannot hide a *tracked* file in any case; what it hides
 * is a new untracked one at exactly one of the twelve paths, and at those paths
 * a placeholder is already in the way.
 */
const GITIGNORE_BODY = [
  "# Written by UsageFoundry, and safe to delete when nothing here is a run's",
  "# checkout. These are the paths Claude Code's sandbox binds /dev/null over;",
  "# they exist as empty files only so constructing the sandbox does not fail on",
  "# creating them. Ignored so that a run's `git add -A` cannot commit them.",
  "/.gitignore",
  "/.cc-writes/",
  ...SANDBOX_MOUNT_POINT_NAMES.map((name) => `/${name}`),
  "",
].join("\n");

/**
 * Which trees the sandbox will neutralise, given one the child is spawned with.
 *
 * The CLI walks from the working directory to the filesystem root and applies
 * the list at every level, which is why a run in `.uf-worktrees/x-1` fails on
 * `/workspace/.claude/settings.local.json` — the mounts' parent, and the single
 * most frequent path in the measurement above.
 *
 * The ancestor half is **guarded on `.claude` already existing**, and that is
 * this function's whole containment argument rather than an optimisation: the
 * CLI guards it the same way, so an ancestor without one is not a tree the
 * sandbox touches, and creating a `.claude` there would be this app inventing a
 * configuration directory in somebody's home or at `/`. Only the directory the
 * child actually runs in gets one made for it, and the CLI makes that one
 * anyway for its own atomic-write staging.
 *
 * Pure, with the filesystem passed in, because both ways of being wrong are
 * silent: too few directories and the failures continue with nothing saying
 * why, too many and this app writes into trees nobody asked it to.
 */
export function sandboxMountPointDirs(
  cwd: string,
  hasClaudeDir: (dir: string) => boolean,
): string[] {
  const dirs = [cwd];
  for (let dir = path.dirname(cwd); ; dir = path.dirname(dir)) {
    if (hasClaudeDir(dir)) dirs.push(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
  }
  return dirs;
}

/** What one pass did, for the run's log. */
export interface MountPointResult {
  /** Absolute paths created, empty when there was nothing left to create. */
  created: string[];
  /** What could not be created, as `<path>: <reason>`. */
  problems: string[];
}

/**
 * Who the fill hands what it makes to: `childCredentials()`, which is empty
 * when every child is this process's own uid and there is nobody to hand
 * anything to.
 */
type PlaceholderOwner = ReturnType<typeof childCredentials>;

/**
 * A directory the fill creates in. `at` is what each create resolves and
 * `shown` is what the log names, and the two differ wherever `at` reaches the
 * directory through a descriptor (`throughDescriptor`).
 */
interface FillDirectory {
  at: string;
  shown: string;
}

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_DIRECTORY, O_NOFOLLOW } = fs.constants;

/** A file at a name nothing stands at, a link included, or `EEXIST`. */
const CREATE_NEW = O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW;

/** The directory at a name itself, never one that a link there names. */
const OPEN_DIRECTORY = O_RDONLY | O_DIRECTORY | O_NOFOLLOW;

/**
 * What `<dir>/.claude` is, asked of that name and never of what it points at.
 *
 * The walk in `ensureSandboxMountPoints` uses it to pick the ancestors to visit,
 * and a link counts as there, so that the line saying nothing was made in that
 * tree reaches the log. It decides nothing about where anything is created: an
 * answer about a path is stale by the next call that resolves it, so
 * `openClaudeDir` asks again through the descriptor the fill then creates in.
 * `ensureTreeMountPoints` used to act on this answer, and under the `stat` it
 * replaced a `.claude` linked to any directory answered "directory" and had the
 * twelve creates and their chowns land in the link's target.
 *
 * `none` for everything else: a missing name, or a file.
 */
function claudeDirAt(dir: string): "directory" | "link" | "none" {
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(path.join(dir, ".claude"));
  } catch {
    return "none";
  }
  if (stats.isSymbolicLink()) return "link";
  return stats.isDirectory() ? "directory" : "none";
}

/**
 * Give what `fd` holds open to the child's uid.
 *
 * Through the descriptor and never by a path, because every name this module
 * creates is in a directory an agent-uid process can write, and a path's
 * `chown` follows whatever link stands at the name by the time it runs. The
 * server is root under compose, so that is root handing the agent the link's
 * target. `copySeedFile` in `orchestrator.ts` re-owns its copies the same way
 * for the same reason; `chownForChild` takes a path and is not used here.
 */
function handOver(fd: number, owner: PlaceholderOwner): void {
  if (owner.uid !== undefined && owner.gid !== undefined) fs.fchownSync(fd, owner.uid, owner.gid);
}

/**
 * Create one placeholder, hand it to the child, and say what happened.
 *
 * `O_EXCL` rather than a check and a write: two cycles can be spawned against
 * neighbouring trees at once, and an existence test followed by a truncating
 * write is how a placeholder becomes a way to empty a file somebody else just
 * put there. `EEXIST` is the ordinary answer here and is not a problem. It is
 * also the answer for a link at the name, dangling or not, which is how a link
 * an agent leaves there is treated as already there rather than followed.
 *
 * Re-owned through the descriptor that created it, for `handOver`'s reason, and
 * the window is real: between this create and a path's `chown` an agent-uid
 * process can unlink the new file and leave a link in its place. In
 * `$CLAUDE_CONFIG_DIR`, which the agent uid owns and every live run shares, any
 * run's agent can delete a placeholder so that the next spawn of any run makes
 * it again, and try the swap on every one.
 *
 * Owned by the child's uid for `chownForChild`'s reason at every other write
 * this server makes into a bind mount: the server is root under compose and the
 * agent is not, and a root-owned file in the tree an agent works in is a
 * surprise waiting for whoever hits it. It is not load-bearing for the mount
 * itself — bwrap binds over a file it does not own — so a chown that fails is
 * reported and the placeholder kept, rather than thrown the way `seedWorktree`
 * throws for a checkout the agent must be able to write.
 */
function fillOnePlaceholder(
  into: FillDirectory,
  name: string,
  owner: PlaceholderOwner,
  result: MountPointResult,
): boolean {
  const shown = path.join(into.shown, name);
  let fd: number;
  try {
    fd = fs.openSync(path.join(into.at, name), CREATE_NEW, 0o666);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "EEXIST") result.problems.push(`${shown}: ${(err as Error).message}`);
    return false;
  }
  result.created.push(shown);
  try {
    handOver(fd, owner);
  } catch (err) {
    result.problems.push(`${shown}: created, but ${(err as Error).message}`);
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

function fillOneTree(claude: FillDirectory, owner: PlaceholderOwner, result: MountPointResult): void {
  let madeSomething = false;
  for (const name of SANDBOX_MOUNT_POINT_NAMES) {
    if (fillOnePlaceholder(claude, name, owner, result)) madeSomething = true;
  }

  // This tree's own count, not the run's: a second tree that needed nothing
  // must not get a `.gitignore` because the first one did.
  if (!madeSomething) return;
  const shown = path.join(claude.shown, ".gitignore");
  let fd: number;
  try {
    fd = fs.openSync(path.join(claude.at, ".gitignore"), CREATE_NEW, 0o666);
  } catch (err) {
    // EEXIST is the second run in the same tree and means the file this would
    // have written is already there. Anything else leaves the placeholders in
    // place and visible to git, which is worth a line on the log.
    if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
      result.problems.push(`${shown}: ${(err as Error).message}`);
    }
    return;
  }
  try {
    handOver(fd, owner);
    fs.writeFileSync(fd, GITIGNORE_BODY);
  } catch (err) {
    result.problems.push(`${shown}: ${(err as Error).message}`);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Give the sandbox its mount points: in every tree a child is about to be handed,
 * and in the config directory those trees have nothing to do with.
 *
 * Called immediately before the spawn rather than once when a checkout is made:
 * what has to be true is the state of the tree at the moment bwrap constructs
 * the sandbox, and between two cycles a session can remove what the last one
 * left. It costs a dozen `open(O_CREAT|O_EXCL)` calls per tree on the first
 * cycle and a dozen `EEXIST`s afterwards.
 *
 * The config directory is done once per call and not per tree — it is one
 * directory however many trees a child is handed — and it is done here rather
 * than at boot for the same reason as everything else in this module: what
 * matters is the state at the spawn, and this is the only place that runs then.
 *
 * Two callers, and the second is not a work cycle: `runOrchestratorChild` in
 * `chat.ts` prepares its turn's working directory and every `--add-dir` the same
 * way, because the failure this prevents is a property of the sandbox rather
 * than of the run loop. Its docblock carries what that child gets and what it
 * deliberately does not.
 *
 * Never throws. Every failure here leaves the install exactly where it was —
 * bwrap tries the create itself and the run behaves as it did before — so
 * refusing to spawn over one would trade a recoverable tool-call failure for an
 * unrecoverable run.
 */
export function ensureSandboxMountPoints(cwds: readonly string[]): MountPointResult {
  const result: MountPointResult = { created: [], problems: [] };
  let owner: PlaceholderOwner;
  try {
    owner = childCredentials();
  } catch (err) {
    // A misconfigured separation, which the spawn this precedes refuses on the
    // same error. Nothing made is better than placeholders left root-owned in
    // the agent's trees.
    result.problems.push(`${CLAUDE_CONFIG_DIR} and every tree: ${(err as Error).message}`);
    return result;
  }
  const seen = new Set<string>();

  // First, because it is the one that is still failing and it is independent of
  // every tree below: a child handed no `--add-dir` at all still builds it.
  // Reached by its path rather than through a descriptor, unlike a tree's
  // `.claude`, because under compose it is a bind mount's target and nothing in
  // the container can rename it or put a link in its place. The names inside it
  // can be swapped, and `fillOnePlaceholder` is what holds against that.
  const configDir: FillDirectory = { at: CLAUDE_CONFIG_DIR, shown: CLAUDE_CONFIG_DIR };
  for (const name of SANDBOX_CONFIG_DIR_NAMES) {
    fillOnePlaceholder(configDir, name, owner, result);
  }

  for (const cwd of cwds) {
    // An ancestor whose `.claude` is a link is walked to rather than skipped,
    // so that the line saying nothing was made there reaches the log: the CLI
    // follows that link and applies its list there, so it is a tree bwrap
    // will try to create in.
    for (const dir of sandboxMountPointDirs(cwd, (d) => claudeDirAt(d) !== "none")) {
      if (seen.has(dir)) continue;
      seen.add(dir);
      ensureTreeMountPoints(dir, owner, result);
    }
  }

  return result;
}

/**
 * The path that reaches the directory `fd` holds open, whatever `shown` names
 * by now.
 *
 * Node has no `openat`, and on Linux `/proc/self/fd/<fd>` is the way to one:
 * the kernel resolves that entry to the open directory itself rather than to
 * its name, so a create beneath it lands there even after the name has been
 * renamed away and a link left in its place (measured, Node 22.23.4). Off Linux
 * there is no such entry and the name is resolved again, which leaves that
 * window open. Privilege separation is arranged by the compose file, whose
 * image is Linux, so off it there is no second uid for the window to help.
 */
function throughDescriptor(fd: number, shown: string): string {
  return process.platform === "linux" ? `/proc/self/fd/${fd}` : shown;
}

type OpenedClaudeDir = { ok: true; fd: number } | { ok: false; problem: string };

/**
 * `<dir>/.claude` as a descriptor the fill can create through: made when
 * nothing is at the name, handed to the child when this call made it, and
 * refused when the name is not a directory itself.
 *
 * The open is what refuses a link: `O_DIRECTORY|O_NOFOLLOW` fails whatever the
 * link names. On Linux it answers `ENOTDIR` for a link exactly as for a regular
 * file (measured), so `claudeDirAt` tells the two apart, and only for the log.
 *
 * `mkdir` without `recursive`, so that `made` means this call made a directory.
 * A plain `mkdir` answers `EEXIST` for anything at the name, a link included,
 * and leaves the decision to the open. A recursive one returns without error
 * over a link to a directory (measured, Node 22.23.4), and with an `lstat`
 * before it and a path's chown after it, that was how a link planted between
 * the two got its target re-owned and filled.
 *
 * Only the working directory ever gets a `.claude` made: `sandboxMountPointDirs`
 * returns an ancestor only when it has one, and an existing directory is the
 * operator's or the CLI's, not this app's to re-own. The one window left is
 * between the `mkdir` and the open, and what can be put in place there is a
 * real directory rather than a link. Moving a directory to a new parent needs
 * write access to that directory, so it is either one the agent can already
 * write or one already at the root of the tree being filled.
 */
function openClaudeDir(dir: string, owner: PlaceholderOwner): OpenedClaudeDir {
  const claude = path.join(dir, ".claude");
  let made = false;
  try {
    fs.mkdirSync(claude);
    made = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
      return { ok: false, problem: `${claude}: ${(err as Error).message}` };
    }
  }
  let fd: number;
  try {
    fd = fs.openSync(claude, OPEN_DIRECTORY);
  } catch (err) {
    return {
      ok: false,
      problem:
        claudeDirAt(dir) === "link"
          ? `${claude}: is a symbolic link, so no mount points were made in it`
          : `${claude}: ${(err as Error).message}`,
    };
  }
  if (!made) return { ok: true, fd };
  try {
    handOver(fd, owner);
  } catch (err) {
    fs.closeSync(fd);
    return { ok: false, problem: `${claude}: ${(err as Error).message}` };
  }
  return { ok: true, fd };
}

/**
 * One tree's share of `ensureSandboxMountPoints`, and where its containment
 * lives: whatever list of trees reaches here, a `.claude` that is a link is
 * reported and never followed, and one swapped for a link while the fill runs
 * is not followed either.
 *
 * Run anyway rather than refused, on `ensureSandboxMountPoints`' terms: the
 * cycle spawns, its log says why this tree got nothing, and whatever bwrap
 * then creates there it creates with the agent's own authority, which is all a
 * link the agent planted should ever be worth.
 *
 * Every create goes through the descriptor `openClaudeDir` returns, never
 * through `<dir>/.claude` again. Each call that takes a path resolves it
 * afresh, and an agent-uid process alive during the fill can rename the
 * directory and leave a link at its name between any two of them.
 *
 * Exported so a test can reach one tree. The whole pass walks every ancestor to
 * `/` and fills the real config directory, so no scratch tree can be driven
 * through it without writing outside the scratch. `owner` is a parameter for the
 * test as well: a suite running as one uid has nobody else to hand a file to,
 * so it passes its own and watches where each chown lands.
 */
export function ensureTreeMountPoints(
  dir: string,
  owner: PlaceholderOwner,
  result: MountPointResult,
): void {
  const opened = openClaudeDir(dir, owner);
  if (!opened.ok) {
    result.problems.push(opened.problem);
    return;
  }
  const shown = path.join(dir, ".claude");
  try {
    fillOneTree({ at: throughDescriptor(opened.fd, shown), shown }, owner, result);
  } finally {
    fs.closeSync(opened.fd);
  }
}

/**
 * The *other* list the same sandbox applies, and the one it leaves behind.
 *
 * `SANDBOX_MOUNT_POINT_NAMES` above is what gets bound inside `.claude/`. At
 * the **root of the working directory itself** the CLI binds `/dev/null` over a
 * second list: the shell profiles, the git and editor configuration and the MCP
 * and ripgrep files a repository could otherwise use to steer a command running
 * inside the sandbox. bwrap creates a missing bind target the same way it does
 * for the twelve above, `create_file(path, 0444)`, and that empty file outlives
 * the sandbox — the mount is in a namespace, the inode is on the disk.
 *
 * Measured on this install 2026-09-09: in a live session all eleven are
 * character devices with `rdev=1,3` at the root of the checkout and `git status`
 * lists all eleven as untracked, and six of the 47 checkouts under
 * `.uf-worktrees` with no session holding them carried all eleven as regular
 * empty `0444` files. `.idea` and `.vscode` are left as *files* where a checkout
 * wants directories, which is the harm the `skills` placeholder above names.
 *
 * Unlike the `.claude` list this one is **not** created ahead of time, and the
 * reason is narrower than it was first written. It used to read "there is no
 * failure to prevent — the working directory is writable, so bwrap's create
 * succeeds". That is true of a work cycle and false in general, so it was the
 * wrong shape of reason: what holds is that for a **run**, whose cwd is a
 * checkout this app seeded and chowned to the agent, bwrap's create succeeds
 * and creating the files ourselves would only be making the mess earlier. What
 * this app owes a run here is the clearing away, which is `sweepSandboxTreeRoot`
 * below.
 *
 * **The case it did not cover was the orchestrator chat**, and it was fixed by
 * moving the child rather than by anything here. `chatCwd()` returned
 * `WORKSPACE_ROOT`, the mount root itself, which on this image is `/workspace`
 * — `nobody:nogroup` at 0755, with the agent uid outside it. bwrap's create was
 * refused there and the turn died before its command ran, with the same message
 * a run used to get: measured over 2026-09-04 to 2026-09-13, 18 such failures at
 * `/workspace` and 8 at `/workspace2`, last seen 2026-09-11, out of the 200 in
 * that window that fall outside the config directory. Pre-creating was never the
 * fix available, and not because of a trade — the server cannot write
 * `/workspace` either, so there is nothing this module could do there that would
 * not fail the same way. `chatCwd()` now stands the child in a scratch directory
 * it owns, where bwrap's create is the ordinary path; its own docblock carries
 * why that is a scratch directory and not a mount.
 *
 * The working directory only, and that is measured rather than assumed: a
 * session whose cwd was `.uf-worktrees/usagefoundry-721638d11c0b-7` had all
 * eleven bound there, none at `/workspace` — an exposed ancestor that does get
 * the `.claude` list — and none at `/workspace2`, an added directory. The CLI
 * resolves this list against `process.cwd()` and nothing else, which is why
 * moving that one cwd was the whole of the fix.
 */
export const SANDBOX_TREE_ROOT_NAMES: readonly string[] = [
  ".bash_profile",
  ".bashrc",
  ".gitconfig",
  ".gitmodules",
  ".idea",
  ".mcp.json",
  ".profile",
  ".ripgreprc",
  ".vscode",
  ".zprofile",
  ".zshrc",
];

/** The three things the decision below reads off an `fs.Stats`. */
export interface PlaceholderStats {
  isFile(): boolean;
  size: number;
  mode: number;
}

/**
 * Is this bwrap's abandoned bind target, or a file somebody meant to have?
 *
 * All three conditions together, because deleting the wrong file is the failure
 * here that cannot be taken back. bwrap creates a missing target with
 * `create_file(path, 0444)` and never writes to it, so the signature is exactly
 * a regular file, zero bytes, mode `0444`. A real `.bashrc` or `.gitconfig` is
 * neither empty nor read-only, and `.idea`/`.vscode` in a checkout that has
 * them are directories, which `isFile` refuses.
 *
 * `lstat` at the call site rather than `stat`: a symlink named `.bashrc` is
 * somebody's, and following one would let a repository aim this at a file
 * outside the tree.
 *
 * The one way this can still be wrong is a repository that *tracks* an empty
 * `0444` file at one of the eleven names — and that is a loud way to be wrong,
 * because git then reports a deletion in the checkout the operator reviews,
 * rather than the silent kind this module's other half guards against.
 */
export function isAbandonedMountPoint(stats: PlaceholderStats | null): boolean {
  if (!stats) return false;
  return stats.isFile() && stats.size === 0 && (stats.mode & 0o777) === 0o444;
}

/** What one sweep did, for the run's log. */
export interface SweptMountPoints {
  /** Absolute paths removed, empty when the sandbox left nothing behind. */
  removed: string[];
  /** What could not be removed, as `<path>: <reason>`. */
  problems: string[];
}

/**
 * Take the working directory back once a cycle's sandboxes are gone.
 *
 * Pure, with the two filesystem calls passed in, for `sandboxMountPointDirs`'
 * reason: both ways of being wrong are silent. Sweep too little and the run
 * hands back a checkout holding eleven files no agent wrote, which is what a
 * reviewer sees and what the next `git add -A` trips over; sweep too much and
 * this app deletes a file out of somebody's repository.
 */
export function sweepAbandonedMountPoints(
  dir: string,
  lstat: (target: string) => PlaceholderStats | null,
  unlink: (target: string) => void,
): SweptMountPoints {
  const swept: SweptMountPoints = { removed: [], problems: [] };

  for (const name of SANDBOX_TREE_ROOT_NAMES) {
    const target = path.join(dir, name);
    if (!isAbandonedMountPoint(lstat(target))) continue;
    try {
      unlink(target);
      swept.removed.push(target);
    } catch (err) {
      swept.problems.push(`${target}: ${(err as Error).message}`);
    }
  }

  return swept;
}

/**
 * `sweepAbandonedMountPoints` against the real filesystem.
 *
 * Called when the cycle's child has exited rather than before the next spawn,
 * which is the opposite of `ensureSandboxMountPoints` and for the opposite
 * reason: the last cycle of a run has no next spawn, and the state that has to
 * be right is the checkout the operator reviews and the merge queue lands.
 *
 * The chat and workflow-block child in `chat.ts` calls it on the same terms and
 * gets more out of it: a cycle leaves these in a checkout under `.uf-worktrees`
 * that is about to be thrown away, where that child roams every mount by design
 * and leaves them in the operator's own.
 *
 * A grandchild that outlived the child can still hold one of these mounted, and
 * the unlink then answers `EBUSY`. That is recorded and left alone rather than
 * retried — fighting a live sandbox for an empty file is not worth a cycle's
 * settling, and the next cycle's sweep gets it.
 *
 * Never throws, for `ensureSandboxMountPoints`' reason: a cycle that already
 * produced its result must not be lost to tidying up after it.
 */
export function sweepSandboxTreeRoot(dir: string): SweptMountPoints {
  return sweepAbandonedMountPoints(
    dir,
    (target) => {
      try {
        return fs.lstatSync(target);
      } catch {
        return null;
      }
    },
    (target) => fs.unlinkSync(target),
  );
}

/**
 * What keeps the sandbox's *root* binds out of a work cycle's `git add -A`.
 *
 * The sweep above takes them once the child is gone. While the child is alive
 * the eleven names are character devices at the root of its checkout, and git
 * refuses to stage one:
 *
 *     error: .bash_profile: can only add regular files, symbolic links or
 *     git-directories
 *     fatal: adding files failed
 *
 * Every run is told to commit its work and `git add -A` is the obvious way to do
 * it, so that is fatal, in a way whose message names a file the agent never
 * touched — and an agent that does not read it carefully ends its run with
 * everything uncommitted, which is then discarded with the worktree. The sweep
 * cannot reach this: it runs after the child has exited, and the mounts are in
 * that child's namespace rather than on the disk.
 *
 * So the rule is handed to the *child* instead of written anywhere, through
 * `core.excludesFile` in its environment (`agentGitEnv` in `orchestrator.ts`),
 * and nothing goes into any repository. The two ordinary places are both closed
 * here for `GITIGNORE_BODY`'s reasons one list up: the repository's own
 * `.gitignore` is a tracked file this app must not edit — and would have to be
 * edited in every repository an operator points a run at — and `info/exclude` is
 * read from `$GIT_COMMON_DIR`, which every linked worktree shares with the
 * operator's own checkout.
 *
 * Root-anchored and named one by one for `GITIGNORE_BODY`'s reason too: a
 * repository that genuinely tracks `docs/.gitconfig` keeps seeing it, and only a
 * path at the top of the working tree is hidden — which is the only place bwrap
 * put one. Derived from the list rather than restated, so a name added there is
 * covered here without a second edit.
 */
export const SANDBOX_TREE_ROOT_EXCLUDES = [
  "# Written by UsageFoundry, outside every repository, and read only by the git",
  "# of one spawned agent through core.excludesFile in its environment. These are",
  "# the paths Claude Code's sandbox bind-mounts /dev/null over at the root of the",
  "# working directory; git cannot stage a character device, so `git add -A` dies",
  "# on the first of them unless they are ignored.",
  ...SANDBOX_TREE_ROOT_NAMES.map((name) => `/${name}`),
  "",
].join("\n");

/**
 * Where that file goes when children are a different uid.
 *
 * `vaultSkill.ts`'s `VAULT_SKILL_BASE` one door over, and the same argument:
 * this is not a secret and has to reach every agent, so it is root-owned and
 * world-readable — 0755 on the directory, 0644 on the file — and `chownForChild`
 * is deliberately **not** applied, unlike the placeholders above. The asymmetry
 * is the point. A placeholder sits in the tree the agent works in and is the
 * agent's to delete; this file decides what every agent's `git add -A` can see,
 * install-wide, so an agent able to rewrite it could hide an untracked file from
 * another run's commit.
 *
 * Never under the checkout, which is the whole reason it is out here: a file
 * there would be one more untracked path in the tree the operator reviews, and
 * this exists to remove those rather than add one.
 *
 * Without separation there is no boundary to build and no point pretending
 * otherwise, so it falls back to a directory of this app's own under
 * `os.tmpdir()` — one uid means a sibling can write whatever this process can
 * write, wherever it is put. A directory of its own rather than `os.tmpdir()`
 * itself, so the mode below is never applied to a directory this app does not
 * own.
 */
export const SANDBOX_EXCLUDES_BASE = "/run/uf-git";

/** What one attempt at the excludes file did, for the run's log. */
export interface SandboxExcludesFile {
  /** Absolute path to hand git, or null when it could not be written. */
  path: string | null;
  /** Why not, as `<path>: <reason>`, or null when it was written. */
  problem: string | null;
}

/**
 * Materialise the excludes file and answer with its path.
 *
 * One file for the install rather than one per run, `writeVaultSkill`'s reason:
 * the content is a function of a compile-time list, so two cycles spawning
 * together write identical bytes. Temp-then-rename anyway, because they can be
 * spawning *while a third cycle's git is reading it*, and a truncating write is
 * how that git comes to see four of the eleven names and die on the fifth —
 * intermittently, which is the expensive way to be wrong here. Not cleaned up
 * when a run ends: git opens it when the agent runs a command, so a file removed
 * after the spawn is a rule that exists until the moment it is needed.
 *
 * Never throws, for `ensureSandboxMountPoints`' reason: a cycle must not be lost
 * to preparing for it. A failure comes back as `problem`, the caller says so on
 * the run's log and spawns without `core.excludesFile` — which is the behaviour
 * before this existed, stated out loud rather than defaulted past.
 */
export function ensureSandboxExcludesFile(): SandboxExcludesFile {
  const dir = privilegeSeparated()
    ? SANDBOX_EXCLUDES_BASE
    : path.join(os.tmpdir(), "uf-git");
  const file = path.join(dir, "sandbox-root-excludes");
  const tmp = `${file}.tmp-${randomBytes(6).toString("hex")}`;
  try {
    try {
      fs.mkdirSync(dir, { recursive: false, mode: 0o755 });
    } catch (err) {
      // Every cycle after the first finds it already there, which is the
      // ordinary answer and not a problem. Not `recursive`, because the only
      // parent this would ever create is a missing `/run` or a `TMPDIR` naming
      // a directory that is not there — a misconfiguration to report rather
      // than one to quietly invent a directory for.
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
    }
    // `mkdir` masks the mode through the umask and does nothing at all when the
    // directory already exists, so both modes are set rather than requested — a
    // directory the agent's uid cannot enter, or a file it cannot read, is a
    // `core.excludesFile` that silently is not there.
    fs.chmodSync(dir, 0o755);
    fs.writeFileSync(tmp, SANDBOX_TREE_ROOT_EXCLUDES);
    fs.chmodSync(tmp, 0o644);
    fs.renameSync(tmp, file);
    return { path: file, problem: null };
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // The rename is what matters; a leftover temp file is not worth masking
      // the error that caused it.
    }
    return { path: null, problem: `${file}: ${(err as Error).message}` };
  }
}
