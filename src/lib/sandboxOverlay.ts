/**
 * What one child may write, and what a sandboxed `Bash` may not read.
 *
 * Lifted out of `orchestrator.ts`: the per-child write set (`sandboxSettings`
 * and its overlay and argv), the read boundary a work cycle's sandboxed
 * `Bash` is given, and the Codex half of the same write set. It is a pure
 * decision over paths and the install's sandbox state, which is what makes it a
 * seam in that file.
 *
 * `orchestrator.ts` re-exports every name this module exported when it lived
 * there, so no importer of `./orchestrator` had to change.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CLAUDE_CONFIG_DIR } from "./config";
import { STACKS_STATE_DIR } from "./stacks";
import { childCredentials } from "./privsep";
import { currentSandbox } from "./sandbox";
import type { SandboxStateDTO } from "./apiTypes";

function within(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/* ------------------------------------------------------------------ */
/* What one child may write                                            */
/* ------------------------------------------------------------------ */

/**
 * A write set, or the reason there is not one.
 *
 * Two states rather than a `string[]`, because an overlay that named nothing
 * must not be able to reach an argv looking like a boundary. `10-validation.md`
 * read `if(!n&&!M&&!N&&!D&&!U) return t;` out of the pinned binary: a policy
 * with no network entry, no read or write restriction and no credential entry
 * hands the command back **unwrapped**, and `sandbox.failIfUnavailable` does not
 * catch it — a sandbox nothing was asked of is not one that failed. So a set
 * that resolved to nothing says so as its own state, the same rule
 * `sandboxArrangement`'s `empty` reading takes one door over.
 */
export type SandboxPolicy =
  | { kind: "confined"; allowWrite: string[] }
  | { kind: "unconfined"; reason: string };

/**
 * Which child is being confined, which is the whole of what differs between the
 * three sets.
 *
 * One union and one function rather than three, so the difference between them
 * is an argument a reader can see beside the others rather than a second code
 * path that drifted. There are four kinds of child (`docs/agent/architecture.md`)
 * and three of them spawn a `claude`; `git.ts`'s two spawn git, which reads no
 * settings file and takes no overlay.
 */
export type SandboxScope =
  /** A work cycle, in its own checkout. */
  | { kind: "run"; workDir: string; repoRoot: string | null }
  /** `review.ts`'s one spawn, which serves the reviewer and the resolver. */
  | { kind: "assist"; cwd: string; permissionMode: "plan" | "acceptEdits" }
  /**
   * `chat.ts`'s one spawn, which serves a chat turn and an orchestrator block.
   *
   * `denyRead` is the one thing the other two scopes cannot say: paths a
   * sandboxed `Bash` call may not read. It is the caller's to name because the
   * only path today is the chat's capability directory, and whether it applies
   * depends on a chat group, which is `chat.ts`'s to read: this stays a pure
   * function of its scope. Omitted means nothing is denied, which is also what
   * `chatCapabilityDenyRead` answers where there is no chat group.
   */
  | { kind: "chat"; dirs: readonly string[]; denyRead?: readonly string[] };

/**
 * Characters that make the CLI throw a `sandbox.filesystem` entry away.
 *
 * Glob patterns in that block are **silently dropped on Linux** — `"Skipping
 * glob pattern on Linux/WSL: ${n}"`, filtered out of `allowWrite` and
 * `denyWrite` both (`10-validation.md`). Nothing this app names is written as a
 * pattern, and `settings.isolationCopyGlobs` — `[".env", ".env.*",
 * "!.env.example"]` — never reaches here, because what it copies lands *inside*
 * the checkout that is already named as one literal path. What can still arrive
 * is a folder whose own name carries one of these characters: a literal path to
 * this app, a pattern to the CLI, and gone with a debug log.
 *
 * The entry that goes missing that way is the run's own checkout, so the whole
 * set is refused rather than emitted short — a boundary with a hole in exactly
 * the place the boundary exists for is the more expensive of the two ways this
 * is wrong, and the run still works without an overlay.
 */
const SANDBOX_GLOB_CHARS = /[*?[\]{}!]/;

/**
 * Where a toolchain writes that is neither the checkout nor this app's.
 *
 * A write config of any kind makes the CLI bind `/` read-only and rw-bind only
 * the allow set (`10-validation.md`), so every path a build touches has to be
 * named or the build fails inside a tool call the run loop does not read —
 * `docs/verification.md` names these two by name as the ones the set left out.
 * npm's cache is `$HOME/.npm` and Go's is under `GOPATH`, which the image points
 * at a named volume so it survives a container it is meant to outlive. The XDG
 * cache has no volume and lives in the writable layer, so a rebuild empties it:
 * that costs a re-download, and a directory the sandbox refuses costs the build.
 *
 * Read off the *environment* rather than written as literals, because the uid
 * that owns them is not the one asking: the server runs as root under compose
 * and the children run as `UF_AGENT_UID`, while `HOME` is `/home/node` for both
 * — which is what makes `os.homedir()` the right answer here and would make
 * `/root/.npm` the silent wrong one.
 *
 * Given to the two children that build. The reviewer installs nothing and the
 * chat is told to look rather than work, so neither is handed a cache it would
 * only fill.
 */
const BUILD_CACHE_DIRS = [
  path.join(os.homedir(), ".npm"),
  process.env.GOPATH || path.join(os.homedir(), "go"),
  // The XDG cache, which is where the toolchains that are neither npm nor Go
  // default to — uv, pip, node-gyp, and the clang module cache every `swiftc`
  // has to populate before it compiles anything. Left out, each of those fails
  // on EROFS inside a tool call: measured over this install's `run_events` to
  // 2026-09-27, 20 runs hit it, and a `swiftc` of a two-line file cannot build
  // `SwiftShims`. One entry for the directory rather than one per tool, for
  // the reason `state/` below is one tree: the next tool that caches here is
  // otherwise the next silent failure.
  process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"),
  // Where every stack's tool keeps its own cache, plugins and config. One
  // entry for the mechanism and not one per stack, which is the reason
  // `state/` is one tree rather than a path each stack chooses. Reading and
  // executing a stack's binaries needs nothing here — the write config binds
  // `/` read-only and read-only is not unreadable — so this is the only path
  // the sandbox has to learn about, and without it a tool pointed at its own
  // cache by `stack.json` fails on a directory it cannot write, inside a tool
  // call nothing here reads.
  STACKS_STATE_DIR,
];

/**
 * The overlay this child gets, on top of a managed policy it cannot weaken.
 *
 * `/etc/claude-code/managed-settings.json` is what enables the sandbox at all —
 * written by `docker-entrypoint.sh` under `UF_SANDBOX=1`, root-owned, and the
 * one policy surface an agent's uid cannot rewrite. This is the per-child half:
 * `--settings` is an honored source for `filesystem.allowWrite` where a
 * repository's own `.claude/settings.json` is ignored for these keys, so the
 * install-wide policy says what nobody may do and this says what *this* child
 * may write.
 *
 * **It is decorative until `~/.claude` stops being agent-writable, and nobody
 * should read it as a boundary before that lands.** `~/.claude/settings.json`
 * is an honored source for `sandbox.filesystem` too and is writable by
 * `UF_AGENT_UID` today (`10-validation.md`, finding 1): a run appends
 * `{"sandbox":{"filesystem":{"allowWrite":["/"]}}}` and the next session — its
 * own and every sibling's — is confined to nothing. Closing it means root-owning
 * the directory itself and handing back the entries the CLI writes, which is a
 * separate piece of work, deliberately after this one because it runs against a
 * bind-mounted host directory the operator also uses and every entry missed
 * shows up as a dashboard of zeros rather than an error. `docs/verification.md`
 * carries it as the dependency it is.
 *
 * **And it confines `Bash` and nothing else**, measured
 * (`docs/agent/security/vault-write-boundary.md`): `Write` and `Edit` wrote
 * where bwrap refused. What holds the file tools to a run's checkout is the
 * CLI's `blockWritesOutsideWorkingDirectories` in the same overlay, which
 * `buildArgs` sets and which reads the working directories rather than this
 * set (`docs/agent/security/file-tool-write-boundary.md`).
 *
 * Pure, and unit-tested on `CLAUDE.md`'s rule: both ways of being wrong are
 * silent. Too narrow fails inside a tool call the run loop does not read, which
 * is a cycle that spends money and writes nothing; too wide is a boundary that
 * is not there, which is the thing this exists to be. Reading what the install
 * is configured with is `currentSandbox()`, and emitting the argv is
 * `sandboxArgs` — both kept out of here so the decision can be asked without a
 * filesystem.
 */
export function sandboxSettings(scope: SandboxScope): SandboxPolicy {
  switch (scope.kind) {
    case "run":
      return writeSet(
        [
          // This cycle's own checkout — the worktree when isolated, the folder
          // the operator picked when not. The path the loop re-proved inside
          // its mount immediately before the spawn, not the row it was read
          // from hours earlier.
          scope.workDir,
          // **And the repository's real git directory, which widens the
          // boundary past this checkout.** A worktree's `.git` is a file
          // holding `gitdir: <repo>/.git/worktrees/<slug>`
          // (`01-constraints.md`), so an isolated run cannot commit — the thing
          // the isolation preamble orders it to do — unless the repository's
          // own `.git` is writable. The set is therefore "this repository", not
          // "this checkout": two runs on one repository can still rewrite each
          // other's refs, and confining the checkout does not confine the
          // branch. Only a per-run clone would, and that is a different
          // proposal. Named as it is rather than pretended narrower.
          scope.repoRoot === null ? null : path.join(scope.repoRoot, ".git"),
          // And the toolchain caches, which are not this run's work and are
          // where a first `npm install` or `go build` writes. Named for the
          // two children that build; the reviewer never installs anything and
          // the chat is told not to.
          ...BUILD_CACHE_DIRS,
        ],
        "a run with no working directory",
      );

    case "assist":
      // Two children through one spawn, and the difference is the mode. The
      // reviewer runs `--permission-mode plan` and has nothing of its own to
      // write, so its set is the transcript directory below and nothing else.
      // Its `Bash` can still redirect a read into that set, an accepted reach
      // (`docs/agent/security/assist-bash-writes.md`). The conflict resolver runs
      // `acceptEdits` and edits conflict markers in a throwaway checkout
      // (`land.ts`), so that checkout is named and the repository's `.git` is
      // deliberately **not**: it is not asked to run git, and the merge commit
      // is made by this server afterwards once the result has been checked —
      // and, for the resolver only, the toolchain caches, since
      // `settings.resolveAllowedTools` is the operator naming a build command
      // for it to run against the merge it wrote.
      return writeSet(
        scope.permissionMode === "plan" ? [] : [scope.cwd, ...BUILD_CACHE_DIRS],
        "an assist with no working directory",
      );

    case "chat":
      // Deliberately much wider, and the reason is not this function's to
      // narrow. The chat already passes `--add-dir` for every mount that exists
      // and runs `--permission-mode bypassPermissions` (`chat.ts`), because an
      // orchestrator has to be able to look at what an operator has before it
      // proposes work against it. What bounds that child is its MCP tool
      // surface, a capability token that dies with the turn and
      // `chatTurnBudgetUSD` — not its filesystem. A write set narrower than its
      // `--add-dir` list would be this app quietly disagreeing with itself, so
      // the same array is handed to both.
      return writeSet(scope.dirs, "a chat turn with no mounts");
  }
}

/**
 * One set, spelled as absolute literal paths and never as anything else.
 *
 * `CLAUDE_CONFIG_DIR` is added here rather than at the three call sites, so that
 * no call site can leave it out. **It is the metering path.** Every window,
 * every meter and every budget guard but one is derived from the transcripts the
 * CLI writes under it (`scanUsage`, `transcripts.ts`), and a write set that
 * forgets it produces a dashboard of zeros rather than an error —
 * `01-constraints.md` names that as the sharpest way to get this wrong, because
 * nothing throws, nothing fails to typecheck and every page still renders.
 *
 * It is also the directory the hole in `sandboxSettings`' note lives in, which
 * is the constraint pointing both ways at once: metering needs it writable by
 * the agent's uid, policy integrity needs the settings file inside it not to be.
 * The resolution is per-entry ownership, and it is not this function's.
 *
 * The temporary directory is here for the same "no call site can leave it out"
 * reason, and it is not this app's path at all — it is the **sandbox's own**.
 * Measured inside a container running a live policy: a sandboxed session
 * creates `cc-socks/` and `srt-mux-<pid>-0.sock` there, plus `claude-<uid>/`
 * for its own state, all owned by the agent's uid. So a child that cannot write
 * it has a `Bash` tool that fails for a reason with nothing to do with what it
 * was asked to do — which is why `scripts/sandbox-probe/probe.sh` names it in
 * all six of its allowlists, and why it is given even to the reviewer, whose
 * set is otherwise empty and which still runs read-only shell under `plan`.
 * (Shell *snapshots* are not the reason: those go to
 * `$CLAUDE_CONFIG_DIR/shell-snapshots`, which is already named.)
 *
 * `os.tmpdir()` rather than the literal, because the child inherits this
 * process's `TMPDIR` and the CLI resolves its own paths the same way: an
 * install that sets one would otherwise have a write set naming a directory
 * nothing uses.
 */
function writeSet(paths: readonly (string | null)[], empty: string): SandboxPolicy {
  const allowWrite: string[] = [];

  for (const candidate of [...paths, CLAUDE_CONFIG_DIR, os.tmpdir()]) {
    if (candidate === null || candidate === "") continue;
    // A relative entry is not a path the CLI can bind either, and this app's
    // own paths are absolute — one arriving here means a caller passed
    // something it had not resolved, which is a set that would confine the
    // wrong tree rather than one that fails.
    if (!path.isAbsolute(candidate)) {
      return { kind: "unconfined", reason: `${candidate} is not an absolute path` };
    }
    if (SANDBOX_GLOB_CHARS.test(candidate)) {
      return {
        kind: "unconfined",
        reason: `${candidate} reads as a glob pattern, which this CLI drops from a write set on Linux`,
      };
    }
    if (!allowWrite.includes(candidate)) allowWrite.push(candidate);
  }

  return allowWrite.length > 0
    ? { kind: "confined", allowWrite }
    : { kind: "unconfined", reason: empty };
}

/**
 * The overlay as argv, or nothing at all.
 *
 * Withheld on two readings, and they are different failures. An `unconfined`
 * policy is a set this app could not spell, and an empty `sandbox.filesystem`
 * would be worse than no flag: it is the short-circuit above, a policy that
 * resolves to nothing and runs every command unwrapped while an operator reads
 * a boot line saying the sandbox is on. A `none` arrangement is an install with
 * no managed policy at all — the stock one, and every install today — where
 * naming paths configures a sandbox that is not enabled. Withholding it there
 * keeps a stock install's argv byte-identical to what it was, which is what
 * confines the risk of this change to the operators who asked for a sandbox.
 *
 * Emitted for every other reading, `unknown` included: a policy file that cannot
 * be read is not evidence that there is no policy, and naming paths against a
 * sandbox that turns out not to exist costs nothing where withholding them from
 * one that does is the boundary going missing.
 *
 * **It never carries `sandbox.enabled`.** Switching a sandbox on belongs to the
 * managed file the entrypoint writes from `UF_SANDBOX`, because the binary
 * rewrites an enabled policy that omits `failIfUnavailable` to `true`
 * (`10-validation.md`, finding 16) — so an `enabled` on this argv would make
 * every `claude` invocation on an install without bubblewrap exit non-zero,
 * fleet-wide, from a flag no operator can edit. This names paths and nothing
 * else.
 *
 * JSON on the argv rather than a file: `--settings` takes `<file-or-json>`, a
 * file would be a per-child lifecycle to write, chown and remove for something
 * that carries no secret, and nothing here goes through a shell.
 */
export function sandboxArgs(policy: SandboxPolicy, arrangement: SandboxStateDTO): string[] {
  const overlay = sandboxOverlay(policy, arrangement);
  if (!overlay) return [];
  return ["--settings", JSON.stringify(overlay)];
}

/** The settings overlay `sandboxArgs` writes onto the argv, or null for no flag. */
export interface SandboxOverlay {
  sandbox: {
    filesystem: {
      allowWrite: readonly string[];
      /** Present only when something is denied, so an overlay that denies nothing is byte-identical to one from before this key existed. */
      denyRead?: readonly string[];
    };
  };
}

/**
 * The same overlay as an object, for a caller with settings of its own to put
 * beside it. The pinned CLI keeps only the **last** `--settings` it is given
 * (measured 2026-10-06 on 2.1.280: a `disableAllHooks` followed by a sandbox
 * overlay ran every hook), so a second flag would silently drop the first.
 *
 * `denyRead` rides on the write set rather than standing alone: it is withheld
 * with it, wherever the write set is withheld. That is deliberate. An overlay
 * naming a read restriction and no write set is a different policy from the one
 * `sandboxArgs` documents, and it was not measured, so a chat whose mounts
 * could not be spelled gets no deny rather than a policy nobody has seen run.
 */
export function sandboxOverlay(
  policy: SandboxPolicy,
  arrangement: SandboxStateDTO,
  denyRead: readonly string[] = [],
): SandboxOverlay | null {
  const allowWrite = sandboxWritableRoots(policy, arrangement);
  if (!allowWrite) return null;
  return {
    sandbox: {
      filesystem: denyRead.length > 0 ? { allowWrite, denyRead } : { allowWrite },
    },
  };
}

/**
 * The same two readings as the paths themselves, for a caller that has to spell
 * them in some other CLI's vocabulary.
 *
 * Split out of `sandboxArgs` when a second provider arrived, and the split is
 * where the boundary belongs: *which* paths a cycle may write is this app's
 * decision and is identical for every provider, while the flag that carries them
 * is the provider's. A work cycle's write set now goes through `buildArgs` and
 * `buildCodexArgs` — one emits a `--settings` overlay, the other a repeated
 * `--add-dir` — rather than being appended to a finished argv by the run loop,
 * which is what used to put a Claude-only flag on every Codex spawn.
 *
 * `null` rather than an empty array for "nothing confines this", because the two
 * are opposite instructions: an empty write set is a confinement permitting no
 * writes at all, and every reading withheld above is the *absence* of a
 * confinement. The doc on `sandboxArgs` carries which readings those are and
 * why each is withheld.
 */
export function sandboxWritableRoots(
  policy: SandboxPolicy,
  arrangement: SandboxStateDTO,
): readonly string[] | null {
  if (arrangement === "none") return null;
  if (policy.kind !== "confined") return null;
  return policy.allowWrite;
}

/**
 * What a work cycle's sandboxed `Bash` may not read: every workspace slot,
 * with this run's own checkout read back inside it.
 *
 * **Under a managed sandbox, the sandbox is the only thing between a cycle's
 * `Bash` and the rest of the mount.** The CLI's auto-allow, on by default,
 * approves a command because the sandbox would contain it, before the path
 * checks a stock install applies, and the sandbox binds `/` readable. Measured
 * on 2.1.319 through `createRun` (`docs/agent/security/cycle-bash-reads.md`):
 * an isolated `acceptEdits` cycle's `cat` printed another repository on the
 * mount, a sibling run's worktree and the main checkout's untracked file.
 * Turning the auto-allow off instead would refuse every command no allow rule
 * names and the CLI does not read as read-only, in a `-p` child with nobody to
 * approve it, and that is most of what a cycle runs.
 *
 * So the slots are denied, and `allowRead`, which the CLI ranks above
 * `denyRead`, gives back what the cycle works in: its checkout; an isolated
 * run's repository's `.git`, which git in a linked worktree reads, and never
 * the main checkout, which is where the operator's uncommitted work is; and the
 * vault, which a mount holds and the vault skill searches with `python3` and
 * `grep` through `Bash`. Every slot `WORKSPACE_ROOTS` names is denied,
 * including a switched-off one, which compose still mounts as a second path to
 * the first workspace (`workspaceSlotPaths`). A slot inside what is given back
 * denies nothing and is left out.
 *
 * **An entry given back that holds a path the cycle writes cannot be given
 * back, so its slot is denied sibling by sibling instead.** After the deny's
 * tmpfs the CLI re-binds the write set first and then read-only binds each
 * `allowRead` entry, so one that holds a writable path lands on top of it:
 * measured, a run on a repository's subdirectory given its repository back had
 * its own folder made read-only, and bwrap failed every command on the stub it
 * could not create there. Given its folder alone, its builds would lose the
 * rest of the repository and git would answer "not a git repository". So that
 * slot is not denied at all: every entry of every directory from the slot down
 * to what would have been given back is, except the one leading there, and the
 * entries given back in it are dropped, since nothing above them is denied.
 * That covers a run on a repository's subdirectory and a vault writer whose
 * checkout or `.git` is inside the vault. The listing is `listDirectory`'s, read
 * at spawn; without it, or when it is longer than `SIBLING_DENY_BUDGET`, the
 * boundary is withheld, which is the reach every cycle had before it.
 *
 * A symlink among those entries is not denied, because the CLI denies what a
 * link resolves to: a link to the repository would hide the cycle's own
 * checkout. What it reaches is a sibling denied in its own right, the path
 * kept, or somewhere outside the slots.
 *
 * A path the CLI would read as a glob withholds the boundary too, for
 * `SANDBOX_GLOB_CHARS`' reason: an `allowRead` entry expanded as a pattern
 * hides the cycle's own checkout from it.
 *
 * Pure, for `sandboxSettings`' reason: too wide is a boundary that is not
 * there, too narrow is a build failing inside a tool call the run loop does
 * not read, and both are silent.
 */
export function cycleReadBoundary(o: {
  workspaceRoots: readonly string[];
  /** `sandboxWritableRoots`' answer. Null withholds the boundary with it. */
  writableRoots: readonly string[] | null;
  workDir: string;
  /** The repository an isolated run's checkout was cut from; null for a run in its folder. */
  repoRoot: string | null;
  /** The repository a folder run's folder is in, when git could say. */
  folderRepo: string | null;
  /** The vault, when this cycle carries the vault skill. */
  vaultPath: string | null;
  /** A directory's entries, for a slot denied sibling by sibling. */
  listDirectory?: (dir: string) => readonly MountEntry[];
}): { denyRead: string[]; allowRead: string[] } | null {
  const writable = o.writableRoots;
  if (!writable || writable.length === 0) return null;
  const allowRead = [
    ...new Set([
      o.workDir,
      ...(o.repoRoot !== null ? [path.join(o.repoRoot, ".git")] : o.folderRepo !== null ? [o.folderRepo] : []),
      ...(o.vaultPath !== null ? [o.vaultPath] : []),
    ]),
  ];
  const within = (p: string, dir: string) => {
    const rel = path.relative(dir, p);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };
  const denyRead = [...new Set(o.workspaceRoots)].filter(
    (root) => !allowRead.some((dir) => within(root, dir)),
  );
  if (denyRead.length === 0) return null;
  // What the CLI re-binds over a deny's tmpfs is the write set inside it, and
  // it skips an entry read back inside one of those, so only an entry it binds
  // read-only can land on a writable path.
  const rebound = writable.filter((w) => denyRead.some((root) => within(w, root)));
  const boundReadOnly = allowRead.filter((dir) => !rebound.some((w) => within(dir, w)));
  const landsOnWrite = boundReadOnly.filter((dir) => rebound.some((w) => within(w, dir)));
  const boundary =
    landsOnWrite.length === 0
      ? { denyRead, allowRead }
      : o.listDirectory
        ? splitSlots(denyRead, allowRead, landsOnWrite, o.listDirectory)
        : null;
  if (boundary === null) return null;
  if ([...boundary.denyRead, ...boundary.allowRead].some((p) => SANDBOX_GLOB_CHARS.test(p))) return null;
  return boundary;
}

/** What `cycleReadBoundary` reads off a directory entry: `fs.Dirent`'s shape. */
export interface MountEntry {
  name: string;
  isSymbolicLink(): boolean;
}

/**
 * The most the sibling denies may add to the bwrap command line the CLI builds
 * for each `Bash` call, in bytes: each deny is its path and a `--tmpfs`.
 * Measured on 2.1.319, a cycle's profile was 16,190 bytes with none, 103,834
 * with 1,000 denies of 80-byte paths, and with 1,400 it passed 126,975 bytes,
 * where the CLI moves bwrap's arguments into a file read back through
 * `/proc/<pid>/fd`; that failed in the rig, whose `/proc` is not its pid
 * namespace's, and was not driven anywhere else. A quarter of that threshold leaves the rest of the profile
 * room to grow, and bounds the denies under the CLI's 9,000 bwrap arguments.
 */
const SIBLING_DENY_BUDGET = 32 * 1024;
const TMPFS_ARGUMENT_BYTES = "--tmpfs".length + 2;

/**
 * `cycleReadBoundary`'s denies for a slot that holds an entry it cannot give
 * back: each slot holding one is replaced by every entry of each directory
 * on the way down to what it gives back there, less the entries on that way.
 * Null over `SIBLING_DENY_BUDGET`.
 */
function splitSlots(
  denyRead: readonly string[],
  allowRead: readonly string[],
  landsOnWrite: readonly string[],
  listDirectory: (dir: string) => readonly MountEntry[],
): { denyRead: string[]; allowRead: string[] } | null {
  const split = denyRead.filter((root) => landsOnWrite.some((dir) => within(root, dir)));
  const kept = allowRead.filter((dir) => split.some((root) => within(root, dir)));
  const outermost = kept.filter((dir) => !kept.some((other) => other !== dir && within(other, dir)));
  const onTheWay = new Set<string>();
  for (const dir of outermost) {
    const root = split.find((r) => within(r, dir));
    for (let d = path.dirname(dir); root !== undefined && within(root, d); d = path.dirname(d)) {
      onTheWay.add(d);
      if (d === root) break;
    }
  }
  const passed = [...outermost, ...onTheWay];
  const siblings = [...onTheWay]
    .flatMap((dir) =>
      listDirectory(dir)
        .filter((entry) => !entry.isSymbolicLink())
        .map((entry) => path.join(dir, entry.name)),
    )
    .filter((p) => !passed.some((q) => path.relative(p, q) === ""))
    .sort();
  const added = siblings.reduce((bytes, p) => bytes + Buffer.byteLength(p) + TMPFS_ARGUMENT_BYTES, 0);
  if (added > SIBLING_DENY_BUDGET) return null;
  return {
    denyRead: [...denyRead.filter((root) => !split.includes(root)), ...siblings],
    allowRead: allowRead.filter((dir) => !kept.includes(dir)),
  };
}

/**
 * The same run's write set as a Codex cycle's `--add-dir` list, which is not the
 * list Claude Code's overlay takes.
 *
 * **Codex's sandbox has to create three mount points in every root it is given,
 * and one root it cannot create them in fails every command of the cycle.**
 * Recorded in a real cycle's session file (`codex-cli 0.153.4`, 2026-10-07):
 * each writable root carries a read-only `<root>/.git`, `<root>/.agents` and
 * `<root>/.codex` entry with `missing_path_behavior: "skip"`, and bwrap still
 * `mkdir`s each one before the command runs. `STACKS_STATE_DIR` is root-owned
 * 0755 by design (`docker-compose.yml`'s stacks volume: the agents own the
 * per-stack directories inside it and never the directory itself), so every
 * sandboxed command of that cycle died with `bwrap: Can't mkdir
 * /var/lib/uf-stacks/state/.git: Permission denied` — `apply_patch` included,
 * so the cycle could not write a single file. On a root the agent uid can
 * write, the three directories exist only while a command runs and are removed
 * after it, and after a SIGTERM; a SIGKILL leaves them behind, empty.
 *
 * So three kinds of entry are not handed over as they are, and none of the
 * three widens anything:
 *
 * - **`STACKS_STATE_DIR` becomes the stack directories inside it** the agent
 *   uid can write (`agentWritableStackStateDirs`). The agent could never
 *   create anything in the directory itself, so naming its children instead
 *   is the same write set spelled in a way bwrap can build.
 * - **`CLAUDE_CONFIG_DIR` is dropped.** It is in every write set because it is
 *   where Claude Code writes the transcripts this app meters (`writeSet`), and
 *   a Codex cycle writes none. Handed over, it was a write grant to the
 *   operator's own bind-mounted `~/.claude` that nothing used, and every
 *   command flashed `.git`, `.agents` and `.codex` into it.
 * - **The temporary directory is dropped**, because Codex already grants it:
 *   the same session file lists `slash_tmp` and `tmpdir` as write entries of
 *   its own, so naming it again only added a fourth place for the mount points.
 *
 * **Read regardless of whether the install has a managed sandbox**, which is
 * the one place this departs from `sandboxWritableRoots`. That function answers
 * null on an install with no managed policy because Claude Code is then
 * unconfined and naming paths configures nothing; Codex is never unconfined
 * under `workspace-write`, so on that install a null left a Codex cycle able to
 * write its checkout and `/tmp` and nothing else — no npm or Go cache, and on
 * an isolated run not the repository's `.git` it is told to commit into. What
 * this names is the write set `sandboxSettings` defines for every run, so it
 * brings a Codex cycle up to that set and never past it. An `unconfined` policy
 * — a path the CLI would read as a glob — still names nothing extra, and the
 * cycle keeps Codex's own checkout-and-tmp confinement.
 *
 * Pure for `sandboxSettings`' reason: too narrow fails inside a tool call and
 * too wide is a boundary that is not there, and both are silent.
 */
export function codexWritableRoots(
  policy: SandboxPolicy,
  stacksStateDirs: readonly string[],
): string[] {
  if (policy.kind !== "confined") return [];
  const roots: string[] = [];
  const add = (dir: string) => {
    if (!roots.includes(dir)) roots.push(dir);
  };
  for (const root of policy.allowWrite) {
    if (root === CLAUDE_CONFIG_DIR || root === os.tmpdir()) continue;
    if (root === STACKS_STATE_DIR) {
      stacksStateDirs.forEach(add);
      continue;
    }
    add(root);
  }
  return roots;
}

/** The fields of an `fs.Stats` that decide whether a uid may create entries. */
export interface CreatableStats {
  isDirectory(): boolean;
  uid: number;
  gid: number;
  mode: number;
}

/**
 * Whether the agent uid can make a directory inside this one.
 *
 * Asked by a server running as root, where `fs.access` answers for root and so
 * says yes to everything. Owner, then group, then other, as the kernel checks
 * them — the first class that matches is the only one consulted, so an owner
 * without the write bit is refused even where "other" has it. Without privilege
 * separation the children are this process's own uid and any directory will do.
 */
export function agentCanCreateIn(
  stats: CreatableStats,
  agent: { uid?: number; gid?: number },
): boolean {
  if (!stats.isDirectory()) return false;
  if (agent.uid === undefined) return true;
  const bits =
    stats.uid === agent.uid
      ? (stats.mode >> 6) & 0o7
      : stats.gid === agent.gid
        ? (stats.mode >> 3) & 0o7
        : stats.mode & 0o7;
  return (bits & 0o3) === 0o3;
}

/**
 * The stack directories under `STACKS_STATE_DIR` a Codex cycle may be handed.
 *
 * `lstat`, so a link is never followed out of the volume, and dot-entries are
 * skipped: no stack is named with one, and they are where a SIGKILLed sandbox
 * leaves its empty mount points. A stack whose directory the applier failed to
 * hand over is left out rather than allowed to fail every command of the cycle;
 * its tool then fails on its own cache, which is the narrower failure. Stat on
 * this path is trustworthy as root because it is a named volume, not a bind
 * mount a VM layer re-owns per caller.
 */
function agentWritableStackStateDirs(): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(STACKS_STATE_DIR);
  } catch {
    return [];
  }
  const agent = childCredentials();
  const dirs: string[] = [];
  for (const name of names) {
    if (name.startsWith(".")) continue;
    const dir = path.join(STACKS_STATE_DIR, name);
    try {
      if (agentCanCreateIn(fs.lstatSync(dir), agent)) dirs.push(dir);
    } catch {
      // Gone between the listing and the stat: nothing to hand over.
    }
  }
  return dirs.sort();
}

/** The overlay as an object, for a child spawned right now. */
export function sandboxOverlayFor(scope: SandboxScope): SandboxOverlay | null {
  return sandboxOverlay(
    sandboxSettings(scope),
    currentSandbox().state,
    scope.kind === "chat" ? scope.denyRead : undefined,
  );
}

export { agentWritableStackStateDirs, within };
