import type { LineRange } from "./diff";

/**
 * Which of the files a reviewer was not shown it went on to read.
 *
 * A change larger than the prompt is cut, the files left out are named, and the
 * reviewer is told to read them before approving. Telling it was all there was:
 * on 2026-11-30 a branch was approved with 5 of 12 files shown by a review that
 * said in its own text it had not seen the other seven. This reads the
 * reviewer's own stream instead of its word.
 *
 * Only `Read` counts, and only by the lines its result says it returned. A
 * `git diff` through `Bash` shows the same lines, but its output is cut at a
 * length the stream does not state, so counting one would count what was not
 * seen. Erring that way costs a second review; erring the other lands work
 * nobody read.
 *
 * Pure, and with no `node:` import: the review card draws `unreadClause` too, so
 * this reaches a browser bundle.
 */

export interface ReadSpan extends LineRange {
  /** Relative to the checkout, `/`-separated, as git names it. */
  path: string;
}

/**
 * The file and lines one `stream-json` line shows the reviewer reading, or null.
 *
 * From the tool's *result*, never the call: a `Read` of a missing or over-long
 * file is a call like any other, and the range asked for is not the range
 * given. Measured on 2.1.319: a successful text read carries `tool_use_result.file`
 * with `filePath`, `startLine` and `numLines`, and a failed one carries a string
 * there. A sub-agent's reads are left out (`parent_tool_use_id`): its findings
 * reach the reviewer as a summary, and the verdict is the reviewer's.
 */
export function readSpan(line: string, root: string): ReadSpan | null {
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(event) || event.type !== "user" || event.parent_tool_use_id) return null;
  const result = event.tool_use_result;
  if (!isRecord(result) || result.type !== "text" || !isRecord(result.file)) return null;
  const { filePath, startLine, numLines } = result.file;
  if (typeof filePath !== "string" || typeof startLine !== "number" || typeof numLines !== "number") return null;
  if (startLine < 1 || numLines < 1) return null;
  const relative = pathUnder(root, filePath);
  return relative === null ? null : { path: relative, start: startLine, end: startLine + numLines - 1 };
}

/**
 * `file` as git names it from `root`, or null where it is not plainly under it.
 * A spelling with a `.` or `..` part in it counts for nothing rather than being
 * resolved: `a/../b` through a link is not `b`.
 */
function pathUnder(root: string, file: string): string | null {
  const prefix = root.endsWith("/") ? root : `${root}/`;
  if (!file.startsWith(prefix)) return null;
  const parts = file.slice(prefix.length).split("/");
  return parts.some((p) => p === "" || p === "." || p === "..") ? null : parts.join("/");
}

/**
 * The files whose changed lines were not all read, in the order given.
 *
 * `required` is each file's changed lines, or null when git could not say, which
 * leaves every file unread: an approval held to an unknown is not an approval.
 * A file with no line to read — a deletion, a binary — asks for nothing.
 */
export function unreadPaths(
  paths: readonly string[],
  required: ReadonlyMap<string, readonly LineRange[]> | null,
  spans: readonly ReadSpan[],
): string[] {
  if (required === null) return [...paths];
  return paths.filter((p) => {
    const read = spans.filter((s) => s.path === p).sort((a, b) => a.start - b.start);
    return !(required.get(p) ?? []).every((range) => isCovered(range, read));
  });
}

/** Whether `read`, sorted by start, leaves no line of `range` out. */
function isCovered(range: LineRange, read: readonly LineRange[]): boolean {
  let next = range.start;
  for (const span of read) {
    if (span.start > next) break;
    next = Math.max(next, span.end + 1);
    if (next > range.end) return true;
  }
  return next > range.end;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** The stored `run_reviews.unread_paths`: null is a review nothing measured, which is not "none". */
export function parseUnreadPaths(stored: string | null): string[] | null {
  if (stored === null) return null;
  try {
    const parsed: unknown = JSON.parse(stored);
    return Array.isArray(parsed) && parsed.every((p) => typeof p === "string") ? (parsed as string[]) : null;
  } catch {
    return null;
  }
}

/** How many files a sentence names before it counts the rest. */
const NAMED_PATHS = 3;

/**
 * Why an approval is not enough to act on, as a clause, or null when it is.
 *
 * One definition for the land gate, the branches page and a workflow's review
 * block, so none of them can call a review approved that another refuses. A
 * review that was shown everything asks for nothing, whatever it recorded; a cut
 * one that recorded nothing is from before this was measured and is not taken
 * on its word.
 */
export function unreadClause(review: { truncated: boolean; unread: readonly string[] | null }): string | null {
  if (!review.truncated) return null;
  if (review.unread === null) {
    return "was shown only part of the change, and which of the rest it read was not recorded";
  }
  if (review.unread.length === 0) return null;
  const named = review.unread.slice(0, NAMED_PATHS).join(", ");
  const more = review.unread.length - NAMED_PATHS;
  const files = review.unread.length === 1 ? "file" : "files";
  return (
    `did not read every changed line of ${review.unread.length} ${files} it was not shown ` +
    `(${named}${more > 0 ? ` and ${more} more` : ""})`
  );
}
