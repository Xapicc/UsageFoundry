import { db } from "./db";
import { git } from "./git";

/**
 * Which run wrote a commit, recorded in the commit itself.
 *
 * ## The gap this closes
 *
 * Every commit on an isolated run's branch is authored by the one identity the
 * container is configured with, so the only trace of a run on the target is a
 * branch name in a merge subject — and a fast-forward land leaves not even
 * that. "Everything the run that wrote bad notes wrote" could not be listed.
 *
 * ## Trailers, not an identity
 *
 * The author stays what it was. A trailer is a line in the message that
 * `git log --format=%(trailers)` and `git log --grep` read, which is the whole
 * of what "which run" needs, and changing the author would break every
 * attribution the operator already reads (`git shortlog`, blame, a forge's
 * profile mapping).
 *
 * ## Two routes, and why neither is a hook
 *
 * The commits this app makes itself (`commitPending`, the land's merge and
 * squash, a resolution's merge) take their trailers where they are made, as
 * the last paragraph of the message handed to `git commit` or `git merge`.
 * The commits the agent makes on its own are stamped by `stampBranchCommits`,
 * after the cycle that made them, with the lines `addTrailers` adds.
 *
 * ## Never git's trailer machinery
 *
 * Neither route hands git `--trailer` or runs `git interpret-trailers`. Both
 * read the repository's `trailer.*` configuration, which a work cycle can
 * write, and `trailer.<x>.command` there is a program git runs on every such
 * call, and `trailer.<token>.cmd` one it runs for a trailer of that token:
 * the app's own git child, as this server, outside the sandbox (audit H1,
 * measured on 2.39.5). The lines are fixed, so the message is finished here
 * and git is handed it whole.
 *
 * A `prepare-commit-msg` hook would be the obvious route and cannot be this
 * app's: `git()` runs with `core.hooksPath=/dev/null`, so no hook of the
 * repository's reaches a commit the app makes; installing one for the agent's
 * means writing into `.git/hooks`, which `gitDirWatch` reports as an agent
 * tampering with the repository; pointing `core.hooksPath` at ours by
 * environment would shadow the repository's own hooks; and any of them can be
 * undone by the process whose commits they are meant to label. The stamp
 * is done by this server, after the agent's process has exited, and nothing
 * the agent does inside a cycle can prevent it.
 */
export type Trailer = readonly [token: string, value: string];

/** The trailer that marks a commit as stamped, and that `hasRunTrailer` reads. */
export const RUN_TRAILER = "UF-Run";

/** The trailer naming a board task a run was started for, one per task. */
export const TASK_TRAILER = "UF-Task";

/**
 * A model id as git can carry it on a trailer line: no whitespace, no control
 * characters. `[` and `]` are allowed because the CLI's own ids carry them
 * (`claude-sonnet-5-5[1m]`).
 */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]*$/;
const NIGHT = /^\d{4}-\d{2}-\d{2}$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * The trailers for one run, in the order they are written.
 *
 * Pure, and a value that could not sit on one trailer line is left out rather
 * than escaped: a trailer carrying a newline would start a second, forged one,
 * and a model id is typed by an operator.
 *
 * `model` is the id the run was *asked* to use. A run on the CLI's default has
 * none that this app knows, so it carries no `Model` trailer rather than a
 * guessed one. `night` is the Dreaming night the run was started for, and
 * `taskIds` are the board tasks it was started for, one trailer each.
 */
export function trailersFor(input: {
  runId: string;
  taskIds: readonly string[];
  model: string | null;
  night: string | null;
}): Trailer[] {
  // A run id is generated here, so one that is not a plain token is a bug and
  // not a value to leave out: a stamp without it would label nothing.
  if (!IDENTIFIER.test(input.runId)) {
    throw new Error(`run id ${JSON.stringify(input.runId)} cannot be written as a trailer`);
  }
  const out: Trailer[] = [[RUN_TRAILER, input.runId]];
  for (const id of input.taskIds) if (IDENTIFIER.test(id)) out.push([TASK_TRAILER, id]);
  if (input.night !== null && NIGHT.test(input.night)) out.push(["UF-Night", input.night]);
  if (input.model !== null && MODEL_ID.test(input.model)) out.push(["Model", input.model]);
  return out;
}

/** The Dreaming night a run was started for, from its `origin_ref`. */
export function nightOf(originRef: string | null): string | null {
  return originRef?.startsWith("dreaming:") ? originRef.slice("dreaming:".length) : null;
}

/**
 * The lines as one paragraph, for the last `-m` of a message this app writes:
 * `git commit -m a -m b -m <this>` and `git merge -m a -m <this>` write each
 * `-m` as its own paragraph, which is what `--trailer` would have made of a
 * message whose last paragraph is not already a trailer block. Every message
 * handed this has a fixed sentence or a subject as that paragraph.
 */
export function trailerParagraph(trailers: readonly Trailer[]): string {
  return trailers.map(([token, value]) => `${token}: ${value}`).join("\n");
}

// What follows is git 2.39.5's `trailer.c` and `ignore_non_trailer` under no
// configuration: `#` comments, `:` the one separator, the trailers added at
// the end, a trailer the last line already says not added again. It is a port
// rather than a call because the call honours the repository's `trailer.*`
// keys, and `trailer.<x>.command` is a program git runs on every
// `interpret-trailers` (audit H1). `addTrailers`' test holds it to git's own
// output, byte for byte.

const COMMENT = "#";
const SCISSORS = "\n# ------------------------ >8 ------------------------\n";
const GIT_GENERATED_PREFIXES = ["Signed-off-by: ", "(cherry picked from commit "];

/** git's `isspace`, which is narrower than C's: no vertical tab, no form feed. */
function isSpace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function isAlnum(ch: string | undefined): boolean {
  return ch !== undefined && /^[A-Za-z0-9]$/.test(ch);
}

/** `strbuf_trim`: git's `isspace` off both ends. */
function trimSpace(s: string): string {
  let start = 0;
  let end = s.length;
  while (end > start && isSpace(s[end - 1])) end--;
  while (start < end && isSpace(s[start])) start++;
  return s.slice(start, end);
}

/** ASCII-only lower case, as `strcasecmp` folds in git's C locale. */
function foldCase(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** Where the line after the one at `at` starts, or the end. */
function nextLine(s: string, at: number): number {
  const nl = s.indexOf("\n", at);
  return nl === -1 ? s.length : nl + 1;
}

/** Where the last line of the first `len` characters starts, or -1 when there are none. */
function lastLine(s: string, len: number): number {
  if (len === 0) return -1;
  if (len === 1) return 0;
  for (let i = len - 2; i >= 0; i--) if (s[i] === "\n") return i + 1;
  return 0;
}

/** Whether the line at `at` holds nothing but spaces; the end of the text counts as one. */
function isBlankLine(s: string, at: number): boolean {
  let i = at;
  while (i < s.length && s[i] !== "\n" && isSpace(s[i])) i++;
  return i >= s.length || s[i] === "\n";
}

/** Where the `:` of a `<token>: <value>` line at `at` is, relative to `at`, or -1. */
function findSeparator(s: string, at: number): number {
  let whitespaceFound = false;
  for (let c = at; c < s.length; c++) {
    const ch = s[c];
    if (ch === ":") return c - at;
    if (!whitespaceFound && (isAlnum(ch) || ch === "-")) continue;
    if (c !== at && (ch === " " || ch === "\t")) {
      whitespaceFound = true;
      continue;
    }
    break;
  }
  return -1;
}

/** `ignore_non_trailer`: where the message ends once trailing comments, blank lines and an old `Conflicts:` block are left off. */
function trailerEnd(s: string): number {
  let cutoff = s.length;
  if (s.startsWith(SCISSORS.slice(1))) cutoff = 0;
  else if (s.includes(SCISSORS)) cutoff = s.indexOf(SCISSORS) + 1;
  // 0 is git's "none" here as well as an offset, which is why a comment on
  // the very first line does not start the run it would anywhere else.
  let boc = 0;
  let inOldConflicts = false;
  for (let bol = 0; bol < cutoff; bol = nextLine(s, bol)) {
    if (s[bol] === COMMENT || s[bol] === "\n") {
      if (!boc) boc = bol;
    } else if (s.startsWith("Conflicts:\n", bol)) {
      inOldConflicts = true;
      if (!boc) boc = bol;
    } else if (inOldConflicts && s[bol] === "\t") {
      // A path in the old conflicts block.
    } else if (boc) {
      boc = 0;
      inOldConflicts = false;
    }
  }
  return boc ? boc : cutoff;
}

/** `find_trailer_start`: where the last paragraph starts if it is a trailer block, else `len`. */
function trailerStart(s: string, len: number): number {
  let title = 0;
  for (; title < len; title = nextLine(s, title)) {
    if (s[title] === COMMENT) continue;
    if (isBlankLine(s, title)) break;
  }
  let onlySpaces = true;
  let recognizedPrefix = false;
  let trailerLines = 0;
  let nonTrailerLines = 0;
  let possibleContinuationLines = 0;
  for (let bol = lastLine(s, len); bol >= title; bol = lastLine(s, bol)) {
    if (s[bol] === COMMENT) {
      nonTrailerLines += possibleContinuationLines;
      possibleContinuationLines = 0;
      continue;
    }
    if (isBlankLine(s, bol)) {
      if (onlySpaces) continue;
      nonTrailerLines += possibleContinuationLines;
      if (recognizedPrefix && trailerLines * 3 >= nonTrailerLines) return nextLine(s, bol);
      if (trailerLines && !nonTrailerLines) return nextLine(s, bol);
      return len;
    }
    onlySpaces = false;
    if (GIT_GENERATED_PREFIXES.some((prefix) => s.startsWith(prefix, bol))) {
      trailerLines++;
      possibleContinuationLines = 0;
      recognizedPrefix = true;
      continue;
    }
    if (findSeparator(s, bol) >= 1 && !isSpace(s[bol])) {
      trailerLines++;
      possibleContinuationLines = 0;
    } else if (isSpace(s[bol])) {
      possibleContinuationLines++;
    } else {
      nonTrailerLines += 1 + possibleContinuationLines;
      possibleContinuationLines = 0;
    }
  }
  return len;
}

/** A line of the trailer block: a trailer, or a line git keeps as it is (`token` null). */
interface BlockItem {
  token: string | null;
  value: string;
}

/** The block's lines as `trailer_info_get` and `process_input_file` read them. */
function blockItems(block: string): BlockItem[] {
  const lines: string[] = [];
  let continues = -1;
  for (let at = 0; at < block.length; ) {
    const end = nextLine(block, at);
    const line = block.slice(at, end);
    at = end;
    if (continues !== -1 && isSpace(line[0])) {
      lines[continues] += line;
      continue;
    }
    lines.push(line);
    continues = findSeparator(line, 0) >= 1 ? lines.length - 1 : -1;
  }
  const items: BlockItem[] = [];
  for (const line of lines) {
    if (line[0] === COMMENT) continue;
    const separator = findSeparator(line, 0);
    if (separator >= 1) {
      items.push({ token: trimSpace(line.slice(0, separator)), value: trimSpace(line.slice(separator + 1)) });
    } else {
      items.push({ token: null, value: line.endsWith("\n") ? line.slice(0, -1) : line });
    }
  }
  return items;
}

/** A token's length without the non-alphanumerics at its end. */
function tokenLength(token: string): number {
  let len = token.length;
  while (len > 0 && !isAlnum(token[len - 1])) len--;
  return len;
}

/** `same_token` and `same_value`: tokens compared over the shorter one, both without case. */
function sameTrailer(item: BlockItem, token: string, value: string): boolean {
  if (item.token === null) return false;
  const len = Math.min(tokenLength(item.token), tokenLength(token));
  return (
    foldCase(item.token.slice(0, len)) === foldCase(token.slice(0, len)) &&
    foldCase(item.value) === foldCase(value)
  );
}

/**
 * `message` with `trailers` added, exactly as `git interpret-trailers
 * --no-divider --trailer <t>...` adds them in a repository with no `trailer.*`
 * configuration: into the message's own trailer block when its last paragraph
 * is one (git re-writes that block's lines as `<token>: <value>`), else as a
 * new paragraph; and a trailer the block's last line already is, compared
 * without case, is not added a second time.
 *
 * The stamp needs git's placement and not a paragraph of its own, because an
 * agent's commit usually ends in a trailer block already (`Co-Authored-By`),
 * and a second paragraph under it would leave the agent's lines out of what
 * `git log --format=%(trailers)` and a forge read.
 *
 * Text after a NUL is carried over and not read, as git's C strings do.
 */
export function addTrailers(message: string, trailers: readonly Trailer[]): string {
  for (const [token, value] of trailers) {
    // `trailersFor` builds every one of these, so a token git would split
    // elsewhere, or a value that would start a second line, is a bug here.
    if (!/^[A-Za-z0-9-]+$/.test(token) || value !== trimSpace(value) || value.includes("\n")) {
      throw new Error(`${JSON.stringify(`${token}: ${value}`)} cannot be added as one trailer line`);
    }
  }
  const nul = message.indexOf("\0");
  const read = nul === -1 ? message : message.slice(0, nul);
  const end = trailerEnd(read);
  const start = trailerStart(read, end);
  const items = blockItems(read.slice(start, end));
  for (const [token, value] of trailers) {
    const last = items[items.length - 1];
    if (last && sameTrailer(last, token, value)) continue;
    items.push({ token, value });
  }
  const lastBefore = lastLine(read, start);
  const blankBefore = lastBefore >= 0 && isBlankLine(read, lastBefore);
  const block = items.map((item) => (item.token === null ? item.value : `${item.token}: ${item.value}`) + "\n");
  return read.slice(0, start) + (blankBefore ? "" : "\n") + block.join("") + message.slice(end);
}

/**
 * The tasks a run was started for, from the table that records them.
 *
 * `runs.task_id` is no longer written (`db.ts`), and a run can hold several
 * tasks, so this reads `run_tasks` in the order the proposal named them.
 */
function taskIdsOf(runId: string): string[] {
  return (
    db()
      .prepare("SELECT task_id AS id FROM run_tasks WHERE run_id = ? ORDER BY position")
      .all(runId) as Array<{ id: string }>
  ).map((row) => row.id);
}

/**
 * The trailers for a run row.
 *
 * `withModel` is false for a commit whose content the run's own model did not
 * write — a merge the app made, a resolution — because `Model` there would
 * name a model that wrote none of it.
 */
export function runTrailers(
  run: { id: string; model: string | null; origin_ref: string | null },
  opts: { withModel: boolean; model?: string | null },
): Trailer[] {
  return trailersFor({
    runId: run.id,
    taskIds: taskIdsOf(run.id),
    model: opts.withModel ? (opts.model ?? run.model) : null,
    night: nightOf(run.origin_ref),
  });
}

/**
 * Whether a message already carries a run's trailer, read off its last
 * paragraph as git reads a trailer block. A commit that does is somebody's
 * already — stamped by the cycle that made it — and is never stamped again, so
 * a continuation's commits are not relabelled with the continuation's run.
 */
export function hasRunTrailer(message: string): boolean {
  const paragraphs = message.replace(/\s+$/, "").split(/\n\s*\n/);
  const last = paragraphs[paragraphs.length - 1] ?? "";
  return last.split("\n").some((line) => line.startsWith(`${RUN_TRAILER}: `));
}

/** A commit as `git cat-file commit` writes it, with what stamping needs. */
export interface RawCommit {
  tree: string;
  parents: string[];
  author: string;
  committer: string;
  message: string;
}

/**
 * Split a commit object, or null for one that cannot be re-made without
 * changing more than its message.
 *
 * Any header besides the four — `gpgsig`, `mergetag`, `encoding` — is refused:
 * a signature cannot survive a new parent or message, and re-making it without
 * the header would drop it silently, which is worse than leaving the commit as
 * it was.
 */
export function parseCommitObject(raw: string): RawCommit | null {
  const split = raw.indexOf("\n\n");
  if (split === -1) return null;
  const headers = raw.slice(0, split).split("\n");
  const message = raw.slice(split + 2);
  let tree: string | null = null;
  const parents: string[] = [];
  let author: string | null = null;
  let committer: string | null = null;
  for (const line of headers) {
    const space = line.indexOf(" ");
    const key = space === -1 ? line : line.slice(0, space);
    const value = space === -1 ? "" : line.slice(space + 1);
    if (key === "tree" && tree === null) tree = value;
    else if (key === "parent") parents.push(value);
    else if (key === "author" && author === null) author = value;
    else if (key === "committer" && committer === null) committer = value;
    else return null;
  }
  if (tree === null || author === null || committer === null) return null;
  return { tree, parents, author, committer, message };
}

/**
 * The environment that makes `git commit-tree` write a commit under the same
 * name, address and time as the one it replaces.
 *
 * The author is kept exactly; this is a trailer and not an identity change.
 * Null for a header it cannot read, or for an empty name or address, which
 * `commit-tree` would refuse.
 */
export function identityEnv(
  kind: "AUTHOR" | "COMMITTER",
  header: string,
): Record<string, string> | null {
  const match = /^(.+) <([^<>]*)> (\d+ [+-]\d{4})$/.exec(header);
  if (!match || !match[2]) return null;
  return {
    [`GIT_${kind}_NAME`]: match[1],
    [`GIT_${kind}_EMAIL`]: match[2],
    [`GIT_${kind}_DATE`]: match[3],
  };
}

/** More commits than this in one stamp is a branch nobody should be rewriting in a cycle's tail. */
export const STAMP_MAX_COMMITS = 500;

export type StampOutcome =
  | { ok: true; stamped: number }
  | { ok: false; reason: string };

/**
 * Add `trailers` to every commit on `branch` that has none of a run's, and move
 * the branch to the result — or change nothing.
 *
 * ## What is rewritten, and what never is
 *
 * The commits reachable from `branch` and not from `target` or from any of
 * `landedTips`. The target's own commits are not the run's and a branch that
 * merged the target in carries them; rewriting one would fork the target's
 * history. A tip an earlier run on this chain landed is where `squashBase`
 * measures the next land from, and it must stay an ancestor of the branch
 * (`land.ts`), so nothing at or below one is touched — which also keeps the
 * commits of a chain that landed before this existed exactly as they were.
 *
 * ## Why it is safe to do this here
 *
 * Only the *message* changes. Each commit is re-made with `commit-tree` over
 * the same tree, under the same author, committer and dates, so what any
 * review, verification or diff reads is identical; only the SHAs differ. That
 * is why it runs at the end of a cycle and not at land: a review's `head_sha`
 * certifies a SHA (`db.ts`), a verify command's proof is one, and a land that
 * rewrote the tip after either would invalidate both. At the end of a cycle
 * nothing has read the tip yet.
 *
 * All or nothing. Every new commit is written before the branch moves, and the
 * move is a compare-and-swap against the tip that was read, so a commit that
 * arrived meanwhile — the card's Commit button, a second tab — leaves the
 * branch where it was with nothing half-stamped. A commit that cannot be
 * re-made faithfully (`parseCommitObject`) stops the whole stamp for the same
 * reason.
 */
export async function stampBranchCommits(opts: {
  /** A checkout of the repository; the run's slot. */
  cwd: string;
  branch: string;
  target: string;
  landedTips: readonly string[];
  trailers: readonly Trailer[];
  /**
   * Why `cwd` may no longer be written, or null while it still stands as it
   * was proved. Asked before each commit's children and again, with nothing
   * awaited between it and the call, before each `commit-tree` and before the
   * `update-ref` that moves the branch, because the children between are tens
   * of git calls over however many commits there are, and `cwd` is a run's
   * slot: a link planted there in that stretch makes `commit-tree` write
   * objects into, and `update-ref` rewrite the branch of, whichever repository
   * it points at. Required, so that a caller cannot drop the check by leaving
   * it out.
   */
  refuseWrite: () => string | null;
}): Promise<StampOutcome> {
  const { cwd, branch, target, trailers } = opts;
  const branchRef = `refs/heads/${branch}`;
  const tip = await git(cwd, ["rev-parse", "--verify", branchRef]);
  if (!tip.ok || !tip.stdout) return { ok: false, reason: `could not read ${branch}` };
  const targetTip = await git(cwd, ["rev-parse", "--verify", `refs/heads/${target}`]);
  if (!targetTip.ok || !targetTip.stdout) {
    return { ok: false, reason: `the target ${target} is not a local branch` };
  }

  const not = [targetTip.stdout];
  for (const landed of opts.landedTips) {
    // A landed tip the repository no longer has excludes nothing.
    const known = await git(cwd, ["rev-parse", "--verify", "--quiet", `${landed}^{commit}`]);
    if (known.ok && known.stdout) not.push(known.stdout);
  }
  const listed = await git(cwd, ["rev-list", "--topo-order", "--reverse", tip.stdout, "--not", ...not]);
  if (!listed.ok) return { ok: false, reason: `could not list the commits on ${branch}` };
  const order = listed.stdout.split("\n").filter(Boolean);
  if (order.length === 0) return { ok: true, stamped: 0 };
  if (order.length > STAMP_MAX_COMMITS) {
    return { ok: false, reason: `${order.length} commits are ahead of ${target}, more than ${STAMP_MAX_COMMITS}` };
  }

  const remade = new Map<string, string>();
  let stamped = 0;
  for (const sha of order) {
    // Ahead of the children rather than only ahead of `commit-tree`: a link
    // planted while the previous commit was being made would otherwise have
    // `cat-file` read through it first.
    const goneBeforeRead = opts.refuseWrite();
    if (goneBeforeRead !== null) return { ok: false, reason: goneBeforeRead };
    const object = await git(cwd, ["cat-file", "commit", sha], { trim: false });
    const commit = object.ok ? parseCommitObject(object.stdout) : null;
    if (!commit) {
      return { ok: false, reason: `commit ${sha.slice(0, 12)} cannot be re-made with only its message changed` };
    }
    const parents = commit.parents.map((p) => remade.get(p) ?? p);
    const moved = parents.some((p, i) => p !== commit.parents[i]);

    const needsStamp = !hasRunTrailer(commit.message);
    if (!needsStamp && !moved) continue;
    // Added here and not by `git interpret-trailers`, which runs every
    // `trailer.<x>.command` the repository's config names (`addTrailers`).
    const message = needsStamp ? addTrailers(commit.message, trailers) : commit.message;
    if (needsStamp) stamped += 1;

    const author = identityEnv("AUTHOR", commit.author);
    const committer = identityEnv("COMMITTER", commit.committer);
    if (!author || !committer) {
      return { ok: false, reason: `commit ${sha.slice(0, 12)} has an identity that cannot be carried over` };
    }
    // `cat-file` was awaited since the check at the top of the loop, and
    // `commit-tree` writes its object into whatever repository `cwd` names.
    const goneBeforeWrite = opts.refuseWrite();
    if (goneBeforeWrite !== null) return { ok: false, reason: goneBeforeWrite };
    const made = await git(
      cwd,
      ["commit-tree", commit.tree, ...parents.flatMap((p) => ["-p", p])],
      { input: message, env: { ...author, ...committer } },
    );
    if (!made.ok || !made.stdout) {
      return { ok: false, reason: `git commit-tree failed: ${made.stderr.split("\n")[0]}` };
    }
    remade.set(sha, made.stdout);
  }

  const newTip = remade.get(tip.stdout);
  if (newTip === undefined || stamped === 0) return { ok: true, stamped: 0 };
  const refused = opts.refuseWrite();
  if (refused !== null) return { ok: false, reason: refused };
  const moved = await git(cwd, ["update-ref", "-m", "usagefoundry: add run trailers", branchRef, newTip, tip.stdout]);
  if (!moved.ok) {
    return { ok: false, reason: `${branch} moved while it was being stamped, so nothing was changed` };
  }
  return { ok: true, stamped };
}

/** Hashes of this many characters or more, as a run quotes them in prose. */
const QUOTED_HASH = /\b[0-9a-f]{7,40}\b/g;

/** Distinct tokens looked up per report, so a report full of hex is not a loop of git children. */
const REHASH_MAX_TOKENS = 20;

/** The first distinct hash-shaped tokens of a report, at most `REHASH_MAX_TOKENS`. */
export function quotedHashes(report: string): string[] {
  return [...new Set(report.match(QUOTED_HASH) ?? [])].slice(0, REHASH_MAX_TOKENS);
}

/**
 * The report with a note after each hash `resolve` knows a new value for.
 *
 * Added after the token, never in place of it, so the reviewer still reads what
 * the run claimed. The stamp at a cycle's end gives every commit a new hash
 * (see `stampBranchCommits`), so a hash a run quoted from its own `git log`
 * is one the branch no longer has, and a reviewer told nothing calls the
 * mismatch a defect.
 */
export function translateQuotedHashes(report: string, resolve: (token: string) => string | null): string {
  const looked = new Set(quotedHashes(report));
  return report.replace(QUOTED_HASH, (token) => {
    const now = looked.has(token) ? resolve(token) : null;
    return now ? `${token} [now ${now.slice(0, 7)}: the app re-hashed it when it added the UF-Run trailer]` : token;
  });
}

const COMMIT_FACTS = "--format=%H%x1f%T%x1f%at%x1f%s";

function commitFacts(line: string): { sha: string; tree: string; authored: string; subject: string } | null {
  const [sha, tree, authored, ...subject] = line.split("\x1f");
  return sha && tree && authored ? { sha, tree, authored, subject: subject.join("\x1f") } : null;
}

/**
 * For each commit a report quotes that the stamp has since replaced, the commit
 * on the branch that took its place: same tree, same author time, same subject.
 *
 * The stamp changes only a commit's message, so those three survive it and a
 * match is not a guess. Anything that does not resolve — an object git has
 * pruned, an ambiguous prefix, a hash that is a number — is left out, which
 * leaves the report as the run wrote it.
 */
export async function rehashedCommits(
  cwd: string,
  report: string,
  range: { base: string; tip: string },
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const tokens = quotedHashes(report);
  if (tokens.length === 0) return found;
  const listed = await git(cwd, ["log", COMMIT_FACTS, "-n", String(STAMP_MAX_COMMITS), range.tip, "--not", range.base]);
  if (!listed.ok) return found;
  const onBranch = listed.stdout.split("\n").map(commitFacts).filter((c) => c !== null);
  const bySha = new Set(onBranch.map((c) => c.sha));
  for (const token of tokens) {
    const known = await git(cwd, ["rev-parse", "--verify", "--quiet", `${token}^{commit}`]);
    if (!known.ok || !known.stdout || bySha.has(known.stdout)) continue;
    const ancestor = await git(cwd, ["merge-base", "--is-ancestor", known.stdout, range.tip]);
    if (ancestor.code === 0) continue;
    const old = await git(cwd, ["log", "-1", COMMIT_FACTS, known.stdout]);
    const was = old.ok ? commitFacts(old.stdout) : null;
    const now = was && onBranch.find((c) => c.tree === was.tree && c.authored === was.authored && c.subject === was.subject);
    if (now) found.set(token, now.sha);
  }
  return found;
}
