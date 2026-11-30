"use client";

import type { StorageReportDTO } from "@/lib/apiTypes";
import { fmtBytes } from "@/lib/format";
import { Badge } from "@/components/ui/Badge";
import { Empty } from "@/components/ui/Card";
import { ListGroup, ListRow } from "@/components/ui/List";
import { Notice } from "@/components/ui/Notice";
import { ago } from "./text";

/**
 * What each store holds right now.
 *
 * Rows in a grouped list rather than `Stat` cards: the question an operator
 * brings to this is "which of these is filling my disk", which is a comparison
 * down a column rather than three headline figures. A failed read says so —
 * a store that could not be measured and a store with nothing in it must not
 * read alike, which is the same rule the hatched meter follows.
 */
export function StorageFigures({
  report,
  error,
}: {
  report: StorageReportDTO | null;
  error: string | null;
}) {
  if (error !== null) {
    return (
      <Notice tone="warn">
        <strong>Sizes could not be read.</strong> {error}. The horizons below
        still apply.
      </Notice>
    );
  }
  if (!report) return <Empty>Measuring…</Empty>;
  const { database, checkouts, transcripts, backups, lastSweep } = report;
  return (
    <ListGroup
      label="On disk now"
      footnote={
        <>
          The database file shrinks only after a{" "}
          <span className="mono">VACUUM</span>, which{" "}
          <span className="mono">README.md</span> gives beside the backup
          procedure
          {lastSweep && (
            <>
              . Last swept {ago(lastSweep.at)} — {lastSweep.events.toLocaleString()}{" "}
              log rows, {lastSweep.telemetry.toLocaleString()} telemetry rows,{" "}
              {/* Conditional rather than defaulted to 0: a sweep recorded
                  before this store was swept knew nothing about it, which is
                  not the same claim as having found none. */}
              {lastSweep.samples !== undefined && (
                <>{lastSweep.samples.toLocaleString()} context samples, </>
              )}
              {lastSweep.compositions !== undefined && (
                <>
                  {lastSweep.compositions.toLocaleString()} composition rows,{" "}
                </>
              )}
              {lastSweep.checkouts} checkout
              {lastSweep.checkouts === 1 ? "" : "s"} and{" "}
              {lastSweep.transcripts.toLocaleString()} transcript
              {lastSweep.transcripts === 1 ? "" : "s"} (
              {fmtBytes(lastSweep.transcriptBytes)}) discarded
            </>
          )}
        </>
      }
    >
      <ListRow
        label="Database"
        description={`${database.path} — ${database.runEvents.toLocaleString()} log rows, ${database.telemetryRows.toLocaleString()} telemetry rows`}
      >
        <span className="tabular-nums text-sm">
          {fmtBytes(database.bytes + database.walBytes)}
        </span>
      </ListRow>
      {checkouts.map((store) => (
        <ListRow
          key={store.path}
          label={`Checkouts — ${store.label}`}
          description={
            store.measured
              ? `${store.path} — ${store.count} checkout${store.count === 1 ? "" : "s"}`
              : `${store.path} — ${store.reason}`
          }
        >
          <span className="tabular-nums text-sm">
            {store.measured ? (
              <>
                {/* "at least", because the walk is bounded: a store of
                    installed dependency trees is millions of files, and a
                    figure that stopped counting has to say so rather than read
                    as the total. */}
                {store.partial ? "≥ " : ""}
                {fmtBytes(store.bytes)}
              </>
            ) : (
              // The backups row's rule: a store nobody looked inside is not an
              // empty one, and every run start on this mount refuses it.
              <Badge tone="warn">not measured</Badge>
            )}
          </span>
        </ListRow>
      ))}
      <ListRow
        label="Transcripts"
        description={
          transcripts.measured
            ? `${transcripts.path} — ${transcripts.files.toLocaleString()} session${transcripts.files === 1 ? "" : "s"}`
            : `${transcripts.path} — ${transcripts.reason}`
        }
      >
        <span className="tabular-nums text-sm">
          {transcripts.measured ? (
            <>
              {transcripts.partial ? "≥ " : ""}
              {fmtBytes(transcripts.bytes)}
            </>
          ) : (
            // The checkout rows' rule: a directory nobody could list is not an
            // empty one, and "0 sessions, 0 B" would read as confident.
            <Badge tone="warn">not measured</Badge>
          )}
        </span>
      </ListRow>
      {/* The one store here nothing in this app writes, and the one a recovery
          needs. It is last because it is the odd one out: the three above are
          read to find what is filling a disk, and this is read to find out
          whether there is a second copy of any of them. Three states, never
          two — unreadable is not the same claim as empty. */}
      <ListRow
        label="Backups"
        description={
          backups.readable
            ? `${backups.path} — ${backups.count} snapshot${backups.count === 1 ? "" : "s"}${
                backups.newestAt === null
                  ? ", none taken yet"
                  : `, newest ${ago(backups.newestAt)}`
              }`
            : `${backups.path} — this server cannot read the directory`
        }
      >
        <span className="tabular-nums text-sm">
          {backups.readable ? (
            <>
              {backups.partial ? "≥ " : ""}
              {fmtBytes(backups.bytes)}
            </>
          ) : (
            <Badge tone="warn">unreadable</Badge>
          )}
        </span>
      </ListRow>
    </ListGroup>
  );
}
