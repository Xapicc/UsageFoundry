"use client";

import { useState } from "react";
import type { SettingsDTO } from "@/lib/apiTypes";
import { fmtTokens, fmtUSD } from "@/lib/format";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Disclosure } from "@/components/ui/Disclosure";
import { Hint } from "@/components/ui/Hint";
import { ListGroup } from "@/components/ui/List";
import { Notice } from "@/components/ui/Notice";
import { Table, TableWrap, TBody, Td, Th, THead, Tr } from "@/components/ui/Table";
import { EnvRow } from "../_components/EnvBlock";
import { FOLD_BODY, FOLD_SUMMARY, SettingRow } from "../_components/FormPrimitives";

interface CalibrateResponse {
  ok: boolean;
  reason?: string;
  suggestion?: {
    sessionCostLimit: number | null;
    weeklyCostLimit: number | null;
    sessionTokenLimit: number | null;
    weeklyTokenLimit: number | null;
  };
  evidence?: Record<string, number>;
  caveat?: string;
  confidence?: string;
}

export function CalibrationFold({ effective, patch }: {
  effective: SettingsDTO;
  patch: (p: Partial<SettingsDTO>) => void;
}) {
  const [cal, setCal] = useState<CalibrateResponse | null>(null);
  const [calBusy, setCalBusy] = useState(false);
  const [calError, setCalError] = useState<string | null>(null);

  async function calibrate() {
    setCalBusy(true);
    setCalError(null);
    try {
      const res = await fetch("/api/calibrate", { cache: "no-store" });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json) {
        setCalError(`The scan failed — the server answered ${res.status}.`);
        return;
      }
      setCal(json);
    } catch (err) {
      setCalError(
        `The scan failed — ${err instanceof Error ? err.message : String(err)}.`,
      );
    } finally {
      setCalBusy(false);
    }
  }

  const applySuggestion = () => {
    if (!cal?.suggestion) return;
    patch({
      sessionCostLimit: cal.suggestion.sessionCostLimit,
      weeklyCostLimit: cal.suggestion.weeklyCostLimit,
      sessionTokenLimit: cal.suggestion.sessionTokenLimit,
      weeklyTokenLimit: cal.suggestion.weeklyTokenLimit,
    });
  };

  const evidence = cal?.evidence ?? {};
  const ev = (k: string): number | null =>
    typeof evidence[k] === "number" ? evidence[k] : null;
  const evCount = (k: string, unit: string) => {
    const n = ev(k);
    return n === null ? "—" : `${n} ${unit}`;
  };

  return (
    <>
    {/* Folded as evidence rather than as settings: this holds a tool and
        what it found, and not one stored key — so it takes neither the
        open-by-default rule nor a count, which would be permanently 0 and
        say there is nothing behind it.

        The group keeps its own label, unlike the two folds that are
        settings: `Where a ceiling can come from` says something the
        summary does not, and deleting redundancy is not deleting a
        second fact. */}
    <Disclosure
      className="mt-4"
      summaryClassName={FOLD_SUMMARY}
      summary="Estimate a ceiling from your own history"
    >
      <ListGroup
        className={FOLD_BODY}
        label="Where a ceiling can come from"
        footnote="A 5-hour block that reached a figure without being cut off proves the ceiling is at least that"
      >
        <SettingRow
          label="Peak usage"
          description={
            calBusy
              ? "Reading every transcript on this disk…"
              : "Highest 5-hour block and 7-day window on this disk"
          }
        >
          <Button
            variant="secondary"
            onClick={() => void calibrate()}
            busy={calBusy}
          >
            Scan history
          </Button>
        </SettingRow>
      </ListGroup>

      {calError && (
        <Notice tone="danger" className="mt-3.5">
          {calError}
        </Notice>
      )}

      {cal && !cal.ok && (
        <Notice tone="warn" className="mt-3.5">
          {cal.reason}
        </Notice>
      )}

      {cal?.ok && cal.suggestion && (
        <div className="mt-3.5">
          {/* Stacked below the breakpoint, and the labels are the other
              half of it: the two figures are both dollar amounts, so with
              the column heads gone `Set now` and `Observed peak` are the
              only thing telling them apart. The window is what the record
              is identified by and carries no label. */}
          <TableWrap>
            <Table stack>
              <THead>
                <tr>
                  <Th>Ceiling</Th>
                  <Th num>Set now</Th>
                  <Th num>Observed peak</Th>
                </tr>
              </THead>
              <TBody>
                <Tr>
                  <Td>
                    5-hour
                    <div className="text-xs text-ink-faint">
                      {cal.suggestion.sessionTokenLimit === null
                        ? "no completed block"
                        : `${fmtTokens(cal.suggestion.sessionTokenLimit)} raw tokens`}
                    </div>
                  </Td>
                  <Td num label="Set now" className="mono">
                    {effective.sessionCostLimit === null
                      ? "—"
                      : fmtUSD(effective.sessionCostLimit)}
                  </Td>
                  <Td num label="Observed peak" className="mono">
                    {cal.suggestion.sessionCostLimit === null
                      ? "—"
                      : fmtUSD(cal.suggestion.sessionCostLimit)}
                  </Td>
                </Tr>
                <Tr>
                  <Td>
                    Weekly
                    <div className="text-xs text-ink-faint">
                      {cal.suggestion.weeklyTokenLimit === null
                        ? "no full week yet"
                        : `${fmtTokens(cal.suggestion.weeklyTokenLimit)} raw tokens`}
                    </div>
                  </Td>
                  <Td num label="Set now" className="mono">
                    {effective.weeklyCostLimit === null
                      ? "—"
                      : fmtUSD(effective.weeklyCostLimit)}
                  </Td>
                  <Td num label="Observed peak" className="mono">
                    {cal.suggestion.weeklyCostLimit === null
                      ? "—"
                      : fmtUSD(cal.suggestion.weeklyCostLimit)}
                  </Td>
                </Tr>
              </TBody>
            </Table>
          </TableWrap>

          <dl className="mt-3.5 grid max-w-[70ch] gap-x-8 gap-y-1.5 text-xs sm:max-w-[104ch] sm:grid-cols-2">
            <EnvRow label="History">
              <span className="tabular-nums">
                {evCount("historyDays", "days")}
              </span>
            </EnvRow>
            <EnvRow label="Confidence">
              <Badge
                tone={
                  cal.confidence === "reasonable"
                    ? "ok"
                    : cal.confidence === "moderate"
                      ? "warn"
                      : "danger"
                }
              >
                {cal.confidence ?? "unknown"}
              </Badge>
            </EnvRow>
            <EnvRow label="5-hour blocks">
              <span className="tabular-nums">
                {evCount("closedBlocks", "completed")}
              </span>
              {ev("blockCostP50") !== null && ev("blockCostP95") !== null && (
                <span className="tabular-nums">
                  {" "}
                  · median {fmtUSD(ev("blockCostP50") as number)}, 95th{" "}
                  {fmtUSD(ev("blockCostP95") as number)}
                </span>
              )}
            </EnvRow>
            <EnvRow label="7-day windows">
              <span className="tabular-nums">
                {evCount("weeklyWindowsSampled", "sampled")}
              </span>
            </EnvRow>
          </dl>

          <Notice tone="warn" className="mt-3.5">
            {cal.caveat}
          </Notice>

          <Button variant="secondary" onClick={applySuggestion}>
            Copy peaks
          </Button>
          <Hint>
            Into the cost and token ceilings above; nothing is stored until
            you save
          </Hint>
        </div>
      )}
    </Disclosure>
    </>
  );
}
