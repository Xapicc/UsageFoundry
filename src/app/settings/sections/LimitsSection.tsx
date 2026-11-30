"use client";

import { useState } from "react";
import type { SettingsDTO } from "@/lib/apiTypes";
import { fmtTokens, fmtUSD } from "@/lib/format";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Disclosure } from "@/components/ui/Disclosure";
import { Input, Select, Switch } from "@/components/ui/Field";
import { Hint } from "@/components/ui/Hint";
import { ListGroup, ListRow } from "@/components/ui/List";
import { Notice } from "@/components/ui/Notice";
import { Table, TableWrap, TBody, Td, Th, THead, Tr } from "@/components/ui/Table";
import { Toned } from "@/components/ui/Toned";
import { EnvRow } from "../_components/EnvBlock";
import { FOLD_BODY, FOLD_SUMMARY, FoldSummary, Section, SettingRow } from "../_components/FormPrimitives";
import { effectiveCeilings, numOrEmpty, toLocalInput } from "../_components/text";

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

const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

/**
 * What each fold holds, in the dotted spelling `GET /api/settings` answers
 * `nonDefaultKeys` with.
 *
 * A fold whose contents differ from their defaults opens by default and says
 * how many do, and that rule is the whole of what makes folding a control set
 * once per install safe rather than a way to hide a surprise. These lists are
 * what it is computed from, so a path missing from one is a setting that can
 * sit behind a closed summary at a value nobody on this install chose — which
 * is silent, because the fold looks exactly the same either way.
 *
 * The seventh fold — the calibration tool — holds no stored setting at all and
 * so takes neither, which is why it has no list here.
 */
const WINDOW_TURNOVER_KEYS = ["weeklyAnchor", "sessionResetOverrideAt"];
export function LimitsSection({ effective, patch, isEdited, resetTooFarAhead, movedCount, openAtLoad, anyEdited }: {
  effective: SettingsDTO;
  patch: (p: Partial<SettingsDTO>) => void;
  isEdited: (p: string) => boolean;
  resetTooFarAhead: boolean;
  movedCount: (paths: readonly string[]) => number | undefined;
  openAtLoad: (paths: readonly string[]) => boolean;
  anyEdited: (paths: readonly string[]) => boolean;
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
    <Section
      id="limits"
      lead
      title="Subscription limits"
    >
      <ListGroup className="mb-4">
        <SettingRow
          htmlFor="planusage"
          edited={isEdited("planUsageFromApi")}
          label="Read plan usage from Anthropic"
          description={
            <>
              The account-wide figure Claude Code&rsquo;s{" "}
              <span className="mono">/usage</span> shows, read with the credential the CLI already keeps here; the
              only percentage on the dashboard that is measured rather than
              estimated
            </>
          }
        >
          <Switch
            id="planusage"
            checked={effective.planUsageFromApi}
            onChange={(v) => patch({ planUsageFromApi: v })}
          />
        </SettingRow>

        <SettingRow
          htmlFor="side"
          edited={isEdited("includeSidechains")}
          label="Count sub-agent turns in usage totals"
          description="Sub-agent turns bill normally, so excluding them understates the dashboard meters and the scan below"
        >
          <Switch
            id="side"
            checked={effective.includeSidechains}
            onChange={(v) => patch({ includeSidechains: v })}
          />
        </SettingRow>
      </ListGroup>

      {/* Permanently on screen, so the tint rather than full alarm strength —
          a standing banner drawn as loudly as a conditional one is a banner
          the eye learns to skip, and it takes the real warnings with it. */}
      <Notice tone="warn" quiet>
        Anthropic publishes no numeric value for a Pro/Max limit, so anything
        you enter below is an <strong>estimate</strong>. It is what the meters
        and guards fall back to when the reading above is off or unavailable.
      </Notice>

      <ListGroup
        label="Cost ceilings"
        footnote={
          <>
            Blank leaves that meter hatched, and refuses any guard written as
            a fraction of it
          </>
        }
      >
        <SettingRow
          htmlFor="sessc"
          edited={isEdited("sessionCostLimit")}
          label="5-hour ceiling"
        >
          {/* The width is on a wrapper, never on the control: `Input` already
              states `w-full`, and two width utilities on one element resolve
              by stylesheet order rather than class order.

              One width and no `max-md:` beside it. Every narrow field on this
              page used to carry a `max-md:w-40` that was a stacking rule
              rather than a size — 160px was the first step past the width at
              which `ListRow` would send the control to a line of its own.
              `ListRow` now takes a 176px floor for any row carrying a
              description, so a field this size wraps on its own account and
              a width here is only a width again. */}
          <div className="w-36">
            <Input
              id="sessc"
              type="number"
              min={0}
              step="0.5"
              className="tabular-nums"
              unit="USD"
              placeholder="No ceiling"
              value={numOrEmpty(effective.sessionCostLimit)}
              onChange={(e) =>
                patch({
                  sessionCostLimit: e.target.value
                    ? Number(e.target.value)
                    : null,
                })
              }
            />
          </div>
        </SettingRow>

        <SettingRow
          htmlFor="wkc"
          edited={isEdited("weeklyCostLimit")}
          label="Weekly ceiling"
        >
          <div className="w-36">
            <Input
              id="wkc"
              type="number"
              min={0}
              step="1"
              className="tabular-nums"
              unit="USD"
              placeholder="No ceiling"
              value={numOrEmpty(effective.weeklyCostLimit)}
              onChange={(e) =>
                patch({
                  weeklyCostLimit: e.target.value
                    ? Number(e.target.value)
                    : null,
                })
              }
            />
          </div>
        </SettingRow>

        <SettingRow
          htmlFor="head"
          edited={isEdited("reservedHeadroomFraction")}
          label="Reserved headroom"
          description={
            <>
              {effective.planUsageFromApi
                ? "Applies to the estimated ceilings only; the reading above already counts Cowork, Desktop and the web app"
                : "Cowork, Desktop and the web app share your limits but write no transcripts here; this shrinks every ceiling so guards trip early"}
              {effectiveCeilings(
                effective.reservedHeadroomFraction,
                effective.sessionCostLimit,
                effective.weeklyCostLimit,
              ).map((c, i) => (
                <span key={c.label}>
                  {i === 0 ? " · effective " : ", "}
                  {c.label} ceiling{" "}
                  <strong className="text-ink tabular-nums">
                    {fmtUSD(c.effective)}
                  </strong>{" "}
                  <span className="tabular-nums">of {fmtUSD(c.raw)}</span>
                </span>
              ))}
            </>
          }
        >
          <div className="w-28">
            <Input
              id="head"
              type="number"
              min={0}
              max={95}
              className="tabular-nums"
              unit="%"
              placeholder="None"
              value={
                effective.reservedHeadroomFraction === null
                  ? ""
                  : String(
                      Math.round(effective.reservedHeadroomFraction * 100),
                    )
              }
              onChange={(e) =>
                patch({
                  reservedHeadroomFraction: e.target.value
                    ? Math.min(Number(e.target.value) / 100, 0.95)
                    : null,
                })
              }
            />
          </div>
        </SettingRow>
      </ListGroup>

      {/* On screen rather than behind the disclosure this used to be: the two
          fields are what a scan writes into, and an unsaved edit the operator
          cannot see is worse than one they did not ask for. */}
      <ListGroup
        className="mt-4"
        label="Raw-token ceilings"
        footnote="Used only while the matching cost ceiling above is blank"
      >
        <SettingRow
          htmlFor="sess"
          edited={isEdited("sessionTokenLimit")}
          // The group label was the only thing telling these two apart from
          // the cost ceilings above, and a group label is not on screen from
          // inside the field it names.
          label="5-hour token ceiling"
        >
          <div className="w-40">
            <Input
              id="sess"
              type="number"
              min={0}
              className="tabular-nums"
              unit="tokens"
              placeholder="Unused"
              value={numOrEmpty(effective.sessionTokenLimit)}
              onChange={(e) =>
                patch({
                  sessionTokenLimit: e.target.value
                    ? Number(e.target.value)
                    : null,
                })
              }
            />
          </div>
        </SettingRow>

        <SettingRow
          htmlFor="wk"
          edited={isEdited("weeklyTokenLimit")}
          label="Weekly token ceiling"
        >
          <div className="w-40">
            <Input
              id="wk"
              type="number"
              min={0}
              className="tabular-nums"
              unit="tokens"
              placeholder="Unused"
              value={numOrEmpty(effective.weeklyTokenLimit)}
              onChange={(e) =>
                patch({
                  weeklyTokenLimit: e.target.value
                    ? Number(e.target.value)
                    : null,
                })
              }
            />
          </div>
        </SettingRow>
      </ListGroup>

      {/* Folded: three hand-corrections for a boundary that could not be
          observed, typed once if ever. The group's own label is gone rather
          than repeated under a summary that is the same three words — the
          summary is where that label now is. */}
      <Disclosure
        className="mt-4"
        summaryClassName={`relative ${FOLD_SUMMARY}`}
        summary={
          <FoldSummary
            label="When a window turns over"
            edited={anyEdited(WINDOW_TURNOVER_KEYS)}
          />
        }
        count={movedCount(WINDOW_TURNOVER_KEYS)}
        defaultOpen={openAtLoad(WINDOW_TURNOVER_KEYS)}
      >
        <ListGroup className={FOLD_BODY}>
          <SettingRow
            htmlFor="anchor"
            edited={isEdited("weeklyAnchor")}
            label="Weekly reset"
            description="Rolling means the weekly total decays over days rather than resetting, so no run can wait it out"
          >
            <div className="w-52">
              <Select
                id="anchor"
                value={
                  effective.weeklyAnchor
                    ? String(effective.weeklyAnchor.weekday)
                    : ""
                }
                onChange={(e) =>
                  patch({
                    weeklyAnchor: e.target.value
                      ? {
                          weekday: Number(e.target.value),
                          hourUTC: effective.weeklyAnchor?.hourUTC ?? 0,
                        }
                      : null,
                  })
                }
              >
                <option value="">Rolling 7 days</option>
                {WEEKDAYS.map((d, i) => (
                  <option key={d} value={i}>
                    Resets {d}
                  </option>
                ))}
              </Select>
            </div>
            {effective.weeklyAnchor && (
              <div className="w-28">
                <Input
                  type="number"
                  min={0}
                  max={23}
                  className="tabular-nums"
                  unit="UTC"
                  aria-label="Reset hour, UTC"
                  value={effective.weeklyAnchor.hourUTC}
                  onChange={(e) =>
                    patch({
                      weeklyAnchor: {
                        weekday: effective.weeklyAnchor!.weekday,
                        hourUTC: Number(e.target.value),
                      },
                    })
                  }
                />
              </div>
            )}
          </SettingRow>

          <SettingRow
            htmlFor="sessreset"
            edited={isEdited("sessionResetOverrideAt")}
            label="5-hour window reset"
            description={
              <Toned
                tone={
                  resetTooFarAhead
                    ? "danger"
                    : effective.sessionResetOverrideAt !== null &&
                        Date.now() < effective.sessionResetOverrideAt
                      ? "warn"
                      : "neutral"
                }
              >
                {resetTooFarAhead ? (
                  "No window can reset more than five hours from now — check the date"
                ) : effective.planUsageFromApi ? (
                  "Ignored while the reading above is on: Anthropic's own reset time wins"
                ) : effective.sessionResetOverrideAt === null ? (
                  "Only needed after a tier change, which restarts the window with no trace in any transcript"
                ) : Date.now() < effective.sessionResetOverrideAt ? (
                  <>
                    In force until{" "}
                    {new Date(
                      effective.sessionResetOverrideAt,
                    ).toLocaleString()}{" "}
                    — work before it stays in history but leaves the current
                    window and the budget guard
                  </>
                ) : (
                  <>
                    Expired: that window ended{" "}
                    {new Date(effective.sessionResetOverrideAt).toLocaleString()}
                    . Clear the field to drop the split
                  </>
                )}
              </Toned>
            }
          >
            <div className="w-56">
              <Input
                id="sessreset"
                type="datetime-local"
                className="tabular-nums"
                aria-invalid={resetTooFarAhead || undefined}
                value={toLocalInput(effective.sessionResetOverrideAt)}
                onChange={(e) => {
                  const at = e.target.value
                    ? new Date(e.target.value).getTime()
                    : null;
                  patch({
                    sessionResetOverrideAt:
                      at !== null && Number.isFinite(at) ? at : null,
                  });
                }}
              />
            </div>
          </SettingRow>
        </ListGroup>
      </Disclosure>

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
    </Section>
  );
}
