"use client";

import type { KnowledgeStatusDTO, SettingsDTO } from "@/lib/apiTypes";
import { ListGroup } from "@/components/ui/List";
import { Input, Switch } from "@/components/ui/Field";
import { Notice } from "@/components/ui/Notice";
import { Section, SettingRow } from "../_components/FormPrimitives";

export function DreamingSection({ effective, patch, isEdited, knowledge }: {
  effective: SettingsDTO;
  patch: (p: Partial<SettingsDTO>) => void;
  isEdited: (p: string) => boolean;
  knowledge: KnowledgeStatusDTO | null;
}) {
  return (
    <Section
      id="dreaming"
      title="Dreaming"
      lede="Once a night, writes the failures seen on more than one day into the vault above."
    >
      <Notice tone="warn" quiet>
        Nothing in a note marks it as machine-written. Where the vault is a git repository
        this app can branch, a night&rsquo;s notes are committed on a branch whose commits
        say <code>UF-Night: &lt;date&gt;</code>, so <code>git log --grep</code> finds them
        and a revert undoes them. Anywhere else the only way to find a wrong note to
        retract is the list of what this app wrote, on <a href="/dreaming">Dreaming</a>.
        Read that page before turning this on.
      </Notice>

      <ListGroup
        className="mt-4"
        label="The nightly pass"
        footnote="The Dreaming page's readout needs none of this, and writes nothing"
      >
        <SettingRow
          htmlFor="dreamon"
          edited={isEdited("dreamingEnabled")}
          label="Write notes into the vault"
          description="Starts one run a night in the vault folder, told to read the vault's own conventions before writing"
        >
          <Switch
            id="dreamon"
            checked={effective.dreamingEnabled}
            // Refused at the door too: a switch reading as on with no vault
            // behind it would fire nightly and refuse every time, silently.
            disabled={!knowledge?.configured}
            onChange={(v) => patch({ dreamingEnabled: v })}
          />
        </SettingRow>

        <SettingRow
          htmlFor="dreamtime"
          edited={isEdited("dreamingMinutes")}
          label="Run at"
          description="Minutes past local midnight, in the zone below. A boot never catches up on a time that passed while the server was down"
        >
          <div className="w-32">
            <Input
              id="dreamtime"
              type="number"
              min={0}
              max={1439}
              className="tabular-nums"
              unit="min"
              value={String(effective.dreamingMinutes)}
              onChange={(e) => patch({ dreamingMinutes: Number(e.target.value) })}
            />
          </div>
        </SettingRow>

        <SettingRow
          htmlFor="dreamtz"
          edited={isEdited("dreamingTimeZone")}
          label="Time zone"
          description="Sets when the pass fires and where a day begins, so a failure either side of midnight counts on two days"
        >
          <div className="w-64">
            <Input
              id="dreamtz"
              value={effective.dreamingTimeZone}
              onChange={(e) => patch({ dreamingTimeZone: e.target.value })}
            />
          </div>
        </SettingRow>
      </ListGroup>

      <ListGroup
        className="mt-4"
        label="What it may write"
        footnote="Measured on this install's own corpus: writing every failure the first time it is seen makes 93.5% of the notes about something that never happened again"
      >
        <SettingRow
          htmlFor="dreamdays"
          edited={isEdited("dreamingMinDays")}
          label="Write a failure after"
          description="Separate days it must have occurred on. At 2 it waits a median of three days, and writes only what is a standing property rather than an incident"
        >
          <div className="w-32">
            <Input
              id="dreamdays"
              type="number"
              min={1}
              max={30}
              className="tabular-nums"
              unit="days"
              value={String(effective.dreamingMinDays)}
              onChange={(e) => patch({ dreamingMinDays: Number(e.target.value) })}
            />
          </div>
        </SettingRow>

        <SettingRow
          htmlFor="dreammax"
          edited={isEdited("dreamingMaxPerNight")}
          label="Notes per night"
          description="Each is a note plus edits to what links to it, so dozens would be a long run inside a store you have open"
        >
          <div className="w-32">
            <Input
              id="dreammax"
              type="number"
              min={1}
              max={50}
              className="tabular-nums"
              value={String(effective.dreamingMaxPerNight)}
              onChange={(e) => patch({ dreamingMaxPerNight: Number(e.target.value) })}
            />
          </div>
        </SettingRow>

        <SettingRow
          htmlFor="dreamcost"
          edited={isEdited("dreamingMaxCostUSD")}
          label="Spend limit"
          description="Cannot be blank: this run starts with nobody there to see what the last one cost"
        >
          <div className="w-32">
            <Input
              id="dreamcost"
              type="number"
              min={0.01}
              step={0.5}
              className="tabular-nums"
              unit="USD"
              value={String(effective.dreamingMaxCostUSD)}
              onChange={(e) => patch({ dreamingMaxCostUSD: Number(e.target.value) })}
            />
          </div>
        </SettingRow>
      </ListGroup>
    </Section>
  );
}
