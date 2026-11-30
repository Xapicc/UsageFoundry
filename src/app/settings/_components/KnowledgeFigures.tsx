"use client";

import type { KnowledgeStatusDTO } from "@/lib/apiTypes";
import { fmtRelative } from "@/lib/format";
import { Badge } from "@/components/ui/Badge";
import { Empty } from "@/components/ui/Card";
import { ListGroup, ListRow } from "@/components/ui/List";
import { Notice } from "@/components/ui/Notice";
import { ago } from "./text";

/**
 * What the last scan of the vault found.
 *
 * `StorageFigures`' rule, and for a sharper reason: a knowledge base that
 * cannot be read has no notes, no orphans and no broken links, and rendering
 * that as three zeroes says "your vault is in perfect health" about a directory
 * this container cannot open. So an unavailable vault gets a sentence and no
 * figures at all, and the counts are `null` on the wire precisely so this
 * cannot be got wrong by accident.
 */

export function KnowledgeFigures({
  report,
  error,
}: {
  report: KnowledgeStatusDTO | null;
  error: string | null;
}) {
  if (error !== null) {
    return (
      <Notice tone="warn">
        <strong>The knowledge base could not be read.</strong> {error}
      </Notice>
    );
  }
  if (!report) return <Empty>Scanning…</Empty>;
  if (!report.configured) {
    return (
      <Empty>
        No knowledge base yet. Pick a mounted folder below.
      </Empty>
    );
  }
  if (!report.available) {
    return (
      <Notice tone="warn">
        <strong>Nothing was scanned.</strong> {report.error}
      </Notice>
    );
  }
  const where = report.subpath
    ? `${report.mountLabel} / ${report.subpath}`
    : report.mountLabel;
  return (
    <ListGroup
      label="Found in the vault"
      footnote={
        <>
          Rescanned when a file&rsquo;s size or timestamp moves
          {report.scannedAt !== null && <> — last scan {ago(report.scannedAt)}</>}
        </>
      }
    >
      <ListRow
        label="Vault"
        description="Choosing it adds no access an agent did not already have"
      >
        <span className="text-sm">{where}</span>
      </ListRow>
      <ListRow
        label="Notes"
        description="Markdown files, excluding the vault's own configuration folders"
      >
        <span className="tabular-nums text-sm">
          {/* "at least", for `StorageFigures`' reason: a walk that stopped at
              its cap must not read as a total. */}
          {report.truncated ? "≥ " : ""}
          {(report.noteCount ?? 0).toLocaleString()}
        </span>
      </ListRow>
      <ListRow
        label="Orphans"
        description="Notes with no link to another note and none from one. Tags do not count as a connection"
      >
        <span className="tabular-nums text-sm">
          {(report.orphanCount ?? 0).toLocaleString()}
        </span>
      </ListRow>
      <ListRow
        label="Broken links"
        description="Links naming a note that does not exist, usually intentions rather than mistakes"
      >
        <span className="tabular-nums text-sm">
          {(report.brokenLinkCount ?? 0).toLocaleString()}
        </span>
      </ListRow>
      <ListRow label="Tags" description="Distinct tags, from frontmatter and from the body">
        <span className="tabular-nums text-sm">
          {(report.tagCount ?? 0).toLocaleString()}
        </span>
      </ListRow>
      {(report.pendingCount ?? 0) > 0 && (
        <ListRow
          label="Still downloading"
          description="Notes not on disk yet, read in the background; the figures above settle once this reaches 0"
        >
          <span className="tabular-nums text-sm">
            {(report.pendingCount ?? 0).toLocaleString()}
          </span>
        </ListRow>
      )}
      {report.truncated && (
        <ListRow
          label="The scan stopped early"
          description="Every figure above is a floor rather than a total; narrow the folder below"
        >
          <Badge tone="warn">Truncated</Badge>
        </ListRow>
      )}
    </ListGroup>
  );
}
