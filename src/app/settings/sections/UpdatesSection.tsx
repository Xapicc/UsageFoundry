"use client";

import { useCallback, useEffect, useState } from "react";
import type { UpdateReadingDTO, UpdatesDTO } from "@/lib/apiTypes";
import { fmtDateTime, fmtRelative } from "@/lib/format";
import { actionFailureMessage, jsonRequest } from "@/lib/jsonRequest";
import { startPoll } from "@/lib/poll";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Empty } from "@/components/ui/Card";
import { Toggle } from "@/components/ui/Field";
import { ListGroup, ListRow } from "@/components/ui/List";
import { Notice } from "@/components/ui/Notice";
import { Sheet } from "@/components/ui/Sheet";
import { Section } from "../_components/FormPrimitives";
import {
  checksText,
  outcomeBadge,
  phaseText,
  shortCommit,
  updateState,
  workText,
} from "../_components/updatesView";

const BUSY_POLL_MS = 3_000;
const IDLE_POLL_MS = 30_000;

/**
 * Settings › Updates. Reads its own route rather than riding the page's load,
 * because it has to keep reading while an update runs and through the restart.
 */
export function UpdatesSection() {
  const [report, setReport] = useState<UpdatesDTO | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [interrupt, setInterrupt] = useState(false);
  const working = report !== null && (report.pending !== null || report.current !== null);

  useEffect(() => {
    let alive = true;
    const stop = startPoll(async () => {
      const res = await jsonRequest<UpdatesDTO>("/api/updates");
      if (!alive) return;
      // A failed read keeps the last answer: the restart this page is watching
      // is a stretch of failed reads, and blanking would look like a lost update.
      if (res.ok) setReport(res.data);
    }, working ? BUSY_POLL_MS : IDLE_POLL_MS);
    return () => {
      alive = false;
      stop();
    };
  }, [working]);

  const act = useCallback(async (body: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    const res = await jsonRequest<UpdatesDTO>("/api/updates", {
      method: "POST",
      body,
    });
    setBusy(false);
    setConfirming(false);
    if (res.ok) setReport(res.data);
    else setError(actionFailureMessage(res, "The request did not go through."));
  }, []);

  const state = report ? updateState(report) : null;
  const target = report?.reading?.target ?? null;

  return (
    <Section id="updates" title="Updates">
      {error && (
        <Notice tone="danger" live>
          {error}
        </Notice>
      )}
      {!report || !state ? (
        <Empty>Reading…</Empty>
      ) : (
        <>
          <Notice tone={state.tone}>
            <strong>{state.title}</strong> {state.detail}
            {state.command && <pre className="mono mt-2 whitespace-pre-wrap break-all text-xs">{state.command}</pre>}
          </Notice>
          {report.current && (
            <ListGroup label="In progress">
              <ListRow
                label={phaseText(report.current.phase)}
                description={
                  report.current.phase === "ready" && !report.pending?.go
                    ? `New work is held. Waiting for ${workText(report.inFlight) || "the restart"}`
                    : report.current.detail || undefined
                }
              >
                <span className="mono text-xs">{shortCommit(report.current.commit)}</span>
              </ListRow>
            </ListGroup>
          )}
          <div className="mb-4 mt-4 flex flex-wrap gap-2">
            <Button
              variant="primary"
              disabled={busy || !state.canUpdate}
              onClick={() => {
                setInterrupt(false);
                setConfirming(true);
              }}
            >
              Update…
            </Button>
            <Button
              variant="secondary"
              disabled={busy || working || !report.connected}
              onClick={() => void act({ action: "check" })}
            >
              Check now
            </Button>
            {report.pending && !report.pending.go && !report.pending.cancelled && (
              <Button variant="secondary" disabled={busy} onClick={() => void act({ action: "cancel" })}>
                Cancel update
              </Button>
            )}
          </div>
          {report.reading && <Reading reading={report.reading} />}
          {report.history.length > 0 && (
            <ListGroup className="mt-4" label="Earlier updates">
              {report.history.map((entry) => (
                <ListRow
                  key={entry.id}
                  label={<span className="mono">{shortCommit(entry.commit)}</span>}
                  description={[entry.detail, entry.backup && `Backup: ${entry.backup}`].filter(Boolean).join(" ")}
                >
                  <span className="flex items-center gap-2 text-xs text-ink-muted">
                    {fmtDateTime(entry.at)}
                    <Badge tone={outcomeBadge(entry.outcome).tone}>{outcomeBadge(entry.outcome).label}</Badge>
                  </span>
                </ListRow>
              ))}
            </ListGroup>
          )}
          <Sheet
            open={confirming}
            onDismiss={() => setConfirming(false)}
            title={`Update to ${shortCommit(target)}`}
            confirmLabel="Update"
            confirmVariant={interrupt ? "danger" : "primary"}
            onConfirm={() => void act({ action: "update", commit: target, interrupt })}
            confirmDisabled={!state.canUpdate}
            busy={busy}
          >
            <p>
              Once built, new work is held, the database is backed up and the app restarts. A version that does not
              come up healthy is replaced by the one running now; the database is not.
            </p>
            <p className="mt-2">
              The restart closes queued runs ({report.queued} now). Pick them up again from the runs page.
            </p>
            <div className="mt-3">
              <Toggle
                id="update-interrupt"
                checked={interrupt}
                onChange={setInterrupt}
                label={`Stop work in flight instead of waiting (${workText(report.inFlight) || "none now"})`}
              />
            </div>
          </Sheet>
        </>
      )}
    </Section>
  );
}

function Reading({ reading }: { reading: UpdateReadingDTO }) {
  return (
    <>
      <ListGroup label="Version" footnote={`${reading.remote}, branch ${reading.branch}. Checked ${fmtRelative(reading.checkedAt)}`}>
        <ListRow
          label="Running"
          description={
            reading.running === null && reading.runningBuiltAt
              ? `Built on this machine, ${fmtDateTime(Date.parse(reading.runningBuiltAt))}. Its commit is not known`
              : undefined
          }
        >
          <span className="mono text-xs">{shortCommit(reading.running)}</span>
        </ListRow>
        <ListRow label="On GitHub" description={checksText(reading.checks)}>
          <span className="mono text-xs">{shortCommit(reading.target)}</span>
        </ListRow>
      </ListGroup>
      {reading.commits.length > 0 && (
        <ListGroup
          className="mt-4"
          label={reading.behind === null ? "Newest commits on GitHub" : "New on GitHub"}
          footnote={
            reading.behind !== null && reading.behind > reading.commits.length
              ? `The newest ${reading.commits.length} of ${reading.behind}`
              : undefined
          }
        >
          {reading.commits.slice(0, 15).map((c) => (
            <ListRow key={c.commit} label={c.subject} description={`${c.author}, ${fmtDateTime(Date.parse(c.date))}`}>
              <span className="mono text-xs">{shortCommit(c.commit)}</span>
            </ListRow>
          ))}
        </ListGroup>
      )}
    </>
  );
}
