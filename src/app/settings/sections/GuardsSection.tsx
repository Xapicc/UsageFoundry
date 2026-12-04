"use client";

import type { BudgetPolicyDTO, RunGuardsDTO, SettingsDTO } from "@/lib/apiTypes";
import { SegmentedControl, type SegmentedOption } from "@/components/ui/SegmentedControl";
import { Input } from "@/components/ui/Field";
import { ListGroup } from "@/components/ui/List";
import { Toned } from "@/components/ui/Toned";
import { numOrEmpty, permissionNote } from "../_components/text";
import { PERMISSION_OPTIONS, Section, SettingRow } from "../_components/FormPrimitives";

/** Where an isolated run writes, in the run form's own words. */
type IsolationChoice = "worktree" | "direct";

const ISOLATION_OPTIONS: readonly SegmentedOption<IsolationChoice>[] = [
  { value: "worktree", label: "Own branch" },
  { value: "direct", label: "This folder" },
];

const ISOLATION_CONSEQUENCE: Record<IsolationChoice, string> = {
  worktree:
    "A separate checkout, so another run can use the same project meanwhile; you land it from Branches",
  direct:
    "Edits the folder in place, and no other run may touch that tree until it finishes",
};

/**
 * What a run's own spending limit can overshoot by. Every mode now carries the
 * remainder into the cycle as a cap of its own, so what the mode still decides
 * is when a *fresh* reading is taken — which is why these three differ only in
 * their first clause. "Cap" and not "ceiling", here and in the three strings:
 * a ceiling is a number set further up this same page that a *window*
 * percentage is measured against, and this is a limit on one run. Everything
 * else on this page that says "ceiling" means the windows, which is exactly why
 * the word may not also mean this one — the run form settled on "cap" for the
 * same sentence. Rendered from the stored mode rather than hardcoded: nothing
 * on this page can set it, but a guard set written by another build could carry
 * `live`, and a sentence describing the wrong mode is worse than no sentence.
 */
const SPEND_READ_AT: Record<BudgetPolicyDTO["enforcement"], string> = {
  "between-cycles":
    "Checked before each work cycle and passed into it as a cap, so a run stops near it.",
  live: "Checked on a ticker during a cycle and passed into it as a cap, so a run stops near it.",
  "live-resume":
    "Checked on a ticker during a cycle and passed into it as a cap, so a run stops near it.",
};
export function GuardsSection({ effective, patch, isEdited, noTerminus }: {
  effective: SettingsDTO;
  patch: (p: Partial<SettingsDTO>) => void;
  isEdited: (p: string) => boolean;
  noTerminus: boolean;
}) {
    const guards = effective.chatDefaultGuards;
  const patchGuards = (p: Partial<RunGuardsDTO>) =>
    patch({ chatDefaultGuards: { ...guards, ...p } });
  const patchGuardBudget = (p: Partial<BudgetPolicyDTO>) =>
    patchGuards({ budget: { ...guards.budget, ...p } });

    const modeNote = permissionNote(guards.permissionMode, guards.isolate);

  return (
    <Section
      id="guards"
      title="Default guard set"
      lede="For work the orchestrator chat proposes without a template, and for templates the chat saves. The chat cannot change it; runs you start use the new-run form's."
    >
      <ListGroup>
        <SettingRow
          edited={isEdited("chatDefaultGuards.permissionMode")}
          label="What it may do without asking"
          description={<Toned tone={modeNote.tone}>{modeNote.text}</Toned>}
        >
          <SegmentedControl
            options={PERMISSION_OPTIONS}
            value={guards.permissionMode}
            onChange={(v) => patchGuards({ permissionMode: v })}
            label="What the chat's runs may do without asking"
          />
        </SettingRow>

        <SettingRow
          edited={isEdited("chatDefaultGuards.isolate")}
          label="Where Claude writes"
          description={
            <Toned tone={guards.isolate ? "neutral" : "warn"}>
              {ISOLATION_CONSEQUENCE[guards.isolate ? "worktree" : "direct"]}
            </Toned>
          }
        >
          <SegmentedControl
            options={ISOLATION_OPTIONS}
            value={guards.isolate ? "worktree" : "direct"}
            onChange={(v) => patchGuards({ isolate: v === "worktree" })}
            label="Where Claude writes"
          />
        </SettingRow>
      </ListGroup>

      <ListGroup className="mt-4" label="Stop conditions">
        <SettingRow
          htmlFor="cgcost"
          edited={isEdited("chatDefaultGuards.budget.maxRunCostUSD")}
          label="Spend limit"
          description={
            <>
              {SPEND_READ_AT[guards.budget.enforcement] ??
                SPEND_READ_AT["between-cycles"]}{" "}
              Per run, so three at once can spend three times it
            </>
          }
        >
          <div className="w-36">
            <Input
              id="cgcost"
              type="number"
              min={0}
              step="0.5"
              className="tabular-nums"
              unit="USD"
              placeholder="No limit"
              value={numOrEmpty(guards.budget.maxRunCostUSD)}
              onChange={(e) =>
                patchGuardBudget({
                  maxRunCostUSD:
                    e.target.value === "" ? null : Number(e.target.value),
                })
              }
            />
          </div>
        </SettingRow>

        <SettingRow
          htmlFor="cgcycles"
          edited={isEdited("chatDefaultGuards.budget.maxIterations")}
          label="Work cycles"
          description={
            <Toned tone={noTerminus ? "danger" : "neutral"}>
              {noTerminus
                ? "Set this or a time limit — a run with neither would never have to end"
                : "Blank is allowed only alongside a time limit"}
            </Toned>
          }
        >
          <div className="w-36">
            <Input
              id="cgcycles"
              type="number"
              min={1}
              className="tabular-nums"
              unit="cycles"
              placeholder="No limit"
              aria-invalid={noTerminus || undefined}
              value={numOrEmpty(guards.budget.maxIterations)}
              onChange={(e) =>
                patchGuardBudget({
                  maxIterations:
                    e.target.value === "" ? null : Number(e.target.value),
                })
              }
            />
          </div>
        </SettingRow>

        <SettingRow
          htmlFor="cgmins"
          edited={isEdited("chatDefaultGuards.budget.maxDurationMinutes")}
          label="Time limit"
          description={
            <Toned tone={noTerminus ? "danger" : "neutral"}>
              {noTerminus
                ? "Set this or a work-cycle limit — a run with neither would never have to end"
                : "Minutes worked, not parked; the only limit that moves whether or not a cycle reports what it spent"}
            </Toned>
          }
        >
          <div className="w-40">
            <Input
              id="cgmins"
              type="number"
              min={1}
              className="tabular-nums"
              unit="minutes"
              placeholder="No limit"
              aria-invalid={noTerminus || undefined}
              value={numOrEmpty(guards.budget.maxDurationMinutes)}
              onChange={(e) =>
                patchGuardBudget({
                  maxDurationMinutes:
                    e.target.value === "" ? null : Number(e.target.value),
                })
              }
            />
          </div>
        </SettingRow>
      </ListGroup>

      {/* One group of two rather than two groups of one, each labelled with a
          longer spelling of the row inside it. `limits` and not `ceilings`:
          both rows are a dollar cap on a unit of work — a chat turn and this
          install — which is what a limit is here, where a ceiling is an
          estimate of a subscription window and a guard is a threshold on one. */}
      <ListGroup className="mt-4" label="Spending limits">
        <SettingRow
          htmlFor="chatbudget"
          edited={isEdited("chatTurnBudgetUSD")}
          label="Orchestrator chat limit"
          description="The only bound on one chat message: a turn runs as long as it keeps working and is stopped only after 15 minutes of producing nothing. Never added to a run's spend"
        >
          <div className="w-36">
            <Input
              id="chatbudget"
              type="number"
              min={0}
              step="0.5"
              className="tabular-nums"
              unit="USD"
              placeholder="No limit"
              value={effective.chatTurnBudgetUSD ?? ""}
              onChange={(e) =>
                patch({
                  chatTurnBudgetUSD:
                    e.target.value === "" ? null : Number(e.target.value),
                })
              }
            />
          </div>
        </SettingRow>

        <SettingRow
          htmlFor="installbudget"
          edited={isEdited("installDailyCostLimitUSD")}
          label="Install limit, rolling 24 hours"
          description="Once reached, no new run, workflow, orchestrator turn or chat message starts until spend ages out of the window. A run still going, or one that finished inside it, counts its whole spend"
        >
          <div className="w-36">
            <Input
              id="installbudget"
              type="number"
              min={0}
              step="10"
              className="tabular-nums"
              unit="USD"
              placeholder="No limit"
              value={effective.installDailyCostLimitUSD ?? ""}
              onChange={(e) =>
                patch({
                  installDailyCostLimitUSD:
                    e.target.value === "" ? null : Number(e.target.value),
                })
              }
            />
          </div>
        </SettingRow>

        {/* Two fields rather than one, because they are two windows an install
            can well want bounded separately. `max` and the division by 100 are
            what makes the stored 0–1 fraction a percentage a person types; a
            value past 100 is refused by the route rather than folded, for
            `fractionAboveOneRefusal`'s reason, so the ceiling here is a promise
            about the wire and not only about the box.

            "Guard" and not "limit", per `design-language-and-grouping.md`: a
            percentage stepped in front of a window is a guard however wide the
            thing it steps aside is, and the field names keep "Limit" because
            they name the setting rather than the word. */}
        <SettingRow
          htmlFor="installsesswin"
          edited={isEdited("installSessionFractionLimit")}
          label="Install 5-hour guard"
          description="Once reached, no new Claude run, review, conflict resolution, validation or chat turn starts until the window falls back under it. A local or Codex run spends none of it and is never stopped. Measured against Anthropic's own usage percentage when it has one, and your ceiling otherwise"
        >
          <div className="w-36">
            <Input
              id="installsesswin"
              type="number"
              min={0}
              max={100}
              step="5"
              className="tabular-nums"
              unit="%"
              placeholder="No limit"
              value={
                effective.installSessionFractionLimit === null
                  ? ""
                  : String(Math.round(effective.installSessionFractionLimit * 100))
              }
              onChange={(e) =>
                patch({
                  installSessionFractionLimit:
                    e.target.value === ""
                      ? null
                      : Number(e.target.value) / 100,
                })
              }
            />
          </div>
        </SettingRow>

        <SettingRow
          htmlFor="installwkwin"
          edited={isEdited("installWeeklyFractionLimit")}
          label="Install weekly guard"
          description="The same over the weekly window, which has no reset instant in its rolling mode — the total decays over days rather than reopening, so nothing waits it out"
        >
          <div className="w-36">
            <Input
              id="installwkwin"
              type="number"
              min={0}
              max={100}
              step="5"
              className="tabular-nums"
              unit="%"
              placeholder="No limit"
              value={
                effective.installWeeklyFractionLimit === null
                  ? ""
                  : String(Math.round(effective.installWeeklyFractionLimit * 100))
              }
              onChange={(e) =>
                patch({
                  installWeeklyFractionLimit:
                    e.target.value === ""
                      ? null
                      : Number(e.target.value) / 100,
                })
              }
            />
          </div>
        </SettingRow>
      </ListGroup>
    </Section>
  );
}
