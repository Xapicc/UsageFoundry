"use client";

import type { SettingsDTO, StorageReportDTO } from "@/lib/apiTypes";
import { ListGroup } from "@/components/ui/List";
import { Input } from "@/components/ui/Field";
import { numOrEmpty } from "../_components/text";
import { Section, SettingRow } from "../_components/FormPrimitives";
import { StorageFigures } from "../_components/StorageFigures";

export function StorageSection({ storage, storageError, effective, patch, isEdited }: {
  storage: StorageReportDTO | null;
  storageError: string | null;
  effective: SettingsDTO;
  patch: (p: Partial<SettingsDTO>) => void;
  isEdited: (p: string) => boolean;
}) {
  return (
    <Section
      id="storage"
      title="Storage"
    >
      <StorageFigures report={storage} error={storageError} />

      <ListGroup
        className="mt-4"
        label="Retention"
        footnote="Blank keeps everything for ever. A run that has not finished is never swept, whatever the horizon says"
      >
        <SettingRow
          htmlFor="evret"
          edited={isEdited("eventRetentionDays")}
          label="Keep a finished run's log for"
          description="Every tool call, reply and line of build output. The run stays on the list with its spend and stop reason"
        >
          <div className="w-32">
            <Input
              id="evret"
              type="number"
              min={1}
              className="tabular-nums"
              unit="days"
              value={numOrEmpty(effective.eventRetentionDays)}
              onChange={(e) =>
                patch({
                  eventRetentionDays:
                    e.target.value === "" ? null : Number(e.target.value),
                })
              }
            />
          </div>
        </SettingRow>

        <SettingRow
          htmlFor="coret"
          edited={isEdited("checkoutRetentionDays")}
          label="Reclaim an idle checkout after"
          description="A finished run's worktree, once its branch is landed or has no commits of its own. The branch stays; the directory and its installed dependencies go, and git rebuilds it in seconds"
        >
          <div className="w-32">
            <Input
              id="coret"
              type="number"
              min={1}
              className="tabular-nums"
              unit="days"
              value={numOrEmpty(effective.checkoutRetentionDays)}
              onChange={(e) =>
                patch({
                  checkoutRetentionDays:
                    e.target.value === "" ? null : Number(e.target.value),
                })
              }
            />
          </div>
        </SettingRow>

        <SettingRow
          htmlFor="trret"
          edited={isEdited("transcriptRetentionDays")}
          label="Keep session transcripts for"
          description="Nothing else prunes the ones Claude Code writes to your home directory. Pruning one ends any chance of resuming it, and shortens the calendar history on the Usage page. The last 7 days are always kept, because the weekly window is counted from them"
        >
          <div className="w-32">
            <Input
              id="trret"
              type="number"
              min={1}
              className="tabular-nums"
              unit="days"
              value={numOrEmpty(effective.transcriptRetentionDays)}
              onChange={(e) =>
                patch({
                  transcriptRetentionDays:
                    e.target.value === "" ? null : Number(e.target.value),
                })
              }
            />
          </div>
        </SettingRow>
      </ListGroup>
    </Section>
  );
}
