"use client";

import type { SettingsDTO } from "@/lib/apiTypes";
import { ListGroup } from "@/components/ui/List";
import { Input, Switch } from "@/components/ui/Field";
import { Section, SettingRow } from "../_components/FormPrimitives";

export function UnattendedSection({ effective, patch, isEdited }: {
  effective: SettingsDTO;
  patch: (p: Partial<SettingsDTO>) => void;
  isEdited: (p: string) => boolean;
}) {
  return (
    <Section
      id="unattended"
      title="Unattended runs"
    >
      {/* This was the kit's reference conversion and the rest of the page now
          follows it. The edited rail still lands in the card's gutter:
          `SettingRow` is the positioned ancestor and the group does not clip
          its overflow, which is why it can. */}
      <ListGroup>
        <SettingRow
          htmlFor="livechk"
          edited={isEdited("liveGuardIntervalSeconds")}
          label="Live limit check"
          description="How often a run set to stop mid-cycle re-reads usage; never faster than one model turn, because usage is written as each turn completes"
        >
          <div className="w-36">
            <Input
              id="livechk"
              type="number"
              min={15}
              className="tabular-nums"
              unit="seconds"
              value={effective.liveGuardIntervalSeconds}
              onChange={(e) =>
                patch({ liveGuardIntervalSeconds: Number(e.target.value) })
              }
            />
          </div>
        </SettingRow>

        <SettingRow
          htmlFor="silence"
          edited={isEdited("maxCycleSilenceMinutes")}
          label="Silent cycle limit"
          description="A work cycle silent this long is ended, giving its folder and slot back. Counted from the last line printed, and one tool call can be silent for a long time"
        >
          <div className="w-36">
            <Input
              id="silence"
              type="number"
              min={5}
              className="tabular-nums"
              unit="minutes"
              value={effective.maxCycleSilenceMinutes}
              onChange={(e) =>
                patch({ maxCycleSilenceMinutes: Number(e.target.value) })
              }
            />
          </div>
        </SettingRow>

        <SettingRow
          htmlFor="killgroup"
          edited={isEdited("killProcessGroup")}
          label="Stopping a run also stops everything it started"
          description="Off, builds, test runners and servers it launched keep writing into a folder the next run is about to use"
        >
          <Switch
            id="killgroup"
            checked={effective.killProcessGroup}
            onChange={(v) => patch({ killProcessGroup: v })}
          />
        </SettingRow>

        <SettingRow
          htmlFor="grace"
          edited={isEdited("resumeGraceHours")}
          label="Restart grace"
          description="A parked run older than this is closed out at boot rather than picked up, so a forgotten run cannot wake up days later and start spending"
        >
          <div className="w-32">
            <Input
              id="grace"
              type="number"
              min={1}
              className="tabular-nums"
              unit="hours"
              value={effective.resumeGraceHours}
              onChange={(e) =>
                patch({ resumeGraceHours: Number(e.target.value) })
              }
            />
          </div>
        </SettingRow>

        <SettingRow
          htmlFor="telemetry"
          edited={isEdited("telemetryForRuns")}
          label="Let agents report per-request cost over OpenTelemetry"
          description={
            <>
              The only record of what a work cycle killed mid-flight cost; it
              never feeds the meters. Off by default because it changes the
              child process&rsquo;s behaviour, though a run whose spending
              limit needs it turns it on for itself
            </>
          }
        >
          <Switch
            id="telemetry"
            checked={effective.telemetryForRuns}
            onChange={(v) => patch({ telemetryForRuns: v })}
          />
        </SettingRow>

        {/* The copy has one job the row above does not: saying what the run
            can and cannot do, because "reach the taskboard" reads as a much
            larger grant than it is. Eight tools, none of which starts work.
            The refusal is worth naming rather than implying — an operator
            weighing this is asking whether an unattended agent could close
            somebody else's item, and the answer is no. The stack request is
            named because it is the one tool here that is not about the board,
            and an operator switching this off is also switching it off. */}
        <SettingRow
          htmlFor="taskboard"
          edited={isEdited("taskboardForRuns")}
          label="Let runs use the taskboard"
          description={
            <>
              A run can read its own task and what is open in its folder,
              complete its own task, and file a new one for something it
              should not fix itself. It can also ask you for a stack it needs
              and wait for your answer; that installs nothing. It cannot
              complete a task it was not given, start anything, or see other
              folders. Off by default: it writes into this app&rsquo;s own
              database from an agent nobody is watching
            </>
          }
        >
          <Switch
            id="taskboard"
            checked={effective.taskboardForRuns}
            onChange={(v) => patch({ taskboardForRuns: v })}
          />
        </SettingRow>

        {/* Three rows rather than one, because this is the only thing in the
            app that spends money without being asked *and* can extend a
            limit the operator set. The copy has to say both. It deliberately
            does not promise the check is right: it says what happens when it
            cannot decide, which is the half an operator needs to predict the
            bill. */}
        <SettingRow
          htmlFor="validate"
          edited={isEdited("validateTaskCompletion")}
          label="Check a task before a run closes it"
          description={
            <>
              When a run marks its task complete, its branch is read against
              the task, which closes only if the work is found. If something
              is missing the task stays open and the run gets another work
              cycle. Anything else (no branch of its own, no free slot, a
              failed check, an unclear reading) closes the task as if this
              were off. Off by default: it is the one child this app starts
              without being asked
            </>
          }
        >
          <Switch
            id="validate"
            checked={effective.validateTaskCompletion}
            onChange={(v) => patch({ validateTaskCompletion: v })}
          />
        </SettingRow>

        <SettingRow
          htmlFor="validatebudget"
          edited={isEdited("validationBudgetUSD")}
          label="Limit per check"
          description="A hard stop, and the only money bound on a check, which starts by itself. Measured at about 12c a check as an upper bound. Blank removes it"
        >
          <div className="w-36">
            <Input
              id="validatebudget"
              type="number"
              inputMode="decimal"
              step="0.5"
              min={0}
              value={effective.validationBudgetUSD ?? ""}
              onChange={(e) =>
                patch({
                  validationBudgetUSD:
                    e.target.value === "" ? null : Number(e.target.value),
                })
              }
            />
          </div>
        </SettingRow>

        <SettingRow
          htmlFor="validatecycles"
          edited={isEdited("maxValidationCycles")}
          label="Extra work cycles a check may buy"
          description="Past the run's own work-cycle limit, when a check finds something missing. Its time and spend limits, both window guards and the install limit still end it. Zero still holds the task open and says why, but buys nothing"
        >
          <div className="w-36">
            <Input
              id="validatecycles"
              type="number"
              inputMode="numeric"
              step="1"
              min={0}
              value={effective.maxValidationCycles}
              onChange={(e) =>
                patch({ maxValidationCycles: Math.max(0, Number(e.target.value) || 0) })
              }
            />
          </div>
        </SettingRow>
      </ListGroup>
    </Section>
  );
}
