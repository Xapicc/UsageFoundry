"use client";

import Link from "next/link";
// Relative rather than `@/`: the unit tests run the plain CommonJS emits, and
// nothing there rewrites the path alias at runtime.
import { Card, CardTitle } from "./ui/Card";

/**
 * A machine with nothing to measure yet.
 *
 * The meters would all read $0.00 against a hatched bar, which is accurate and
 * useless: it is bit-for-bit what a wrongly mounted `~/.claude` looks like.
 * So say which of the two it is, and what to do about either.
 *
 * The second item names compose's own knobs rather than `CLAUDE_HOME`, which
 * compose pins to `/home/node/.claude`: what is mounted there is decided by
 * `UF_CLAUDE_DIR` or by the `HOME` of whoever ran compose, and sending a
 * container operator to `CLAUDE_HOME` sent them to a line they cannot change.
 */
export function FirstRun({
  transcriptDir,
  fileCount,
}: {
  transcriptDir: string;
  fileCount: number;
}) {
  return (
    <Card emphasis="primary">
      <CardTitle>Nothing to measure yet</CardTitle>
      <p className="max-w-[64ch] text-sm text-ink-muted">
        {fileCount > 0 ? (
          <>
            <span className="tabular-nums">{fileCount.toLocaleString()}</span>{" "}
            session {fileCount === 1 ? "file" : "files"} were read from{" "}
            <span className="mono">{transcriptDir}</span>, and none of them
            contains a billable turn yet.
          </>
        ) : (
          <>
            No Claude Code session files under{" "}
            <span className="mono">{transcriptDir}</span>.
          </>
        )}
      </p>
      <ul className="mt-3 max-w-[64ch] list-disc space-y-1.5 pl-5 text-sm text-ink-muted marker:text-ink-faint">
        <li>Use Claude Code once in any project.</li>
        <li>
          If you have already used it, this is a different{" "}
          <span className="mono">.claude</span>. Under Docker, set{" "}
          <span className="mono">UF_CLAUDE_DIR</span> in{" "}
          <span className="mono">.env</span> to the folder that holds yours,
          then run <span className="mono">docker compose up -d</span>; without
          it, compose mounts the one in the home of whoever ran it. Outside
          Docker, set <span className="mono">CLAUDE_HOME</span>.
        </li>
        <li>
          <Link href="/settings">Set a ceiling</Link> for the meters to measure
          against.
        </li>
      </ul>
    </Card>
  );
}
