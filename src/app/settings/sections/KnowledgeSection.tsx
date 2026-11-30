"use client";

import type { KnowledgeStatusDTO, SettingsDTO } from "@/lib/apiTypes";
import { ListGroup } from "@/components/ui/List";
import { Input, Select, Switch } from "@/components/ui/Field";
import { Notice } from "@/components/ui/Notice";
import { Section, SettingRow } from "../_components/FormPrimitives";
import { KnowledgeFigures } from "../_components/KnowledgeFigures";

export function KnowledgeSection({ knowledge, knowledgeError, effective, patch, isEdited, workspaceMounts, skillBusy, skillError, onToggleSkill }: {
  knowledge: KnowledgeStatusDTO | null;
  knowledgeError: string | null;
  effective: SettingsDTO;
  patch: (p: Partial<SettingsDTO>) => void;
  isEdited: (p: string) => boolean;
  workspaceMounts: Array<{ id: string; label: string; path: string }>;
  skillBusy: boolean;
  skillError: string | null;
  onToggleSkill: (enabled: boolean) => void;
}) {
  return (
    <Section
      id="knowledge"
      title="Knowledge base"
      lede="A folder of markdown notes, read as a graph of their links. Only Dreaming, below, writes to it."
    >
      <KnowledgeFigures report={knowledge} error={knowledgeError} />

      <ListGroup
        className="mt-4"
        label="Where the vault is"
        footnote="Mounted folders come from your .env and are fixed when the container starts"
      >
        <SettingRow
          htmlFor="kbmount"
          edited={isEdited("knowledgeBaseMountId")}
          label="Folder"
        >
          <div className="w-64">
            <Select
              id="kbmount"
              value={effective.knowledgeBaseMountId ?? ""}
              onChange={(e) =>
                patch({ knowledgeBaseMountId: e.target.value || null })
              }
            >
              <option value="">No knowledge base</option>
              {workspaceMounts.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
              {/* A mount that has gone since this was saved. Kept as an
                  option rather than reverting the picker to "No knowledge
                  base", which would read as a setting nobody ever made —
                  and Save then refuses it by id. */}
              {effective.knowledgeBaseMountId !== null &&
                !workspaceMounts.some((m) => m.id === effective.knowledgeBaseMountId) && (
                  <option value={effective.knowledgeBaseMountId}>
                    Folder no longer mounted
                  </option>
                )}
            </Select>
          </div>
        </SettingRow>

        <SettingRow
          htmlFor="kbsub"
          edited={isEdited("knowledgeBaseSubpath")}
          label="Folder inside it"
          description="Blank is the whole folder, which counts every unrelated note beside the vault as an orphan"
        >
          <div className="w-64">
            <Input
              id="kbsub"
              placeholder="Knowledge Vault"
              value={effective.knowledgeBaseSubpath}
              onChange={(e) => patch({ knowledgeBaseSubpath: e.target.value })}
            />
          </div>
        </SettingRow>
      </ListGroup>

      {skillError && (
        <Notice tone="danger" className="mt-4">
          {skillError}
        </Notice>
      )}

      <ListGroup
        className="mt-4"
        label="What runs may do with it"
        footnote="Reaches runs already in flight from their next work cycle. Saved as you press it, not on Save"
      >
        <SettingRow
          htmlFor="kbskill"
          label="Vault lookup skill"
          description={
            <>
              <span className="block">
                Every run can search these notes instead of answering from its own
                knowledge, citing each claim&rsquo;s note and confidence grade. It
                grants no write access.
              </span>
              <span className="block text-2xs text-ink-muted">
                {!knowledge?.configured
                  ? "Pick a folder above first"
                  : knowledge.skillSearchScript
                    ? `Ranked search: ${knowledge.skillSearchScript}`
                    : "No ranked search in this vault, so the skill greps and says so"}
              </span>
            </>
          }
        >
          <Switch
            id="kbskill"
            checked={knowledge?.skillEnabled ?? false}
            // Refused at the door as well as here: a switch reading as on
            // with no vault behind it would hand every cycle nothing at all,
            // silently.
            disabled={skillBusy || knowledge === null || !knowledge.configured}
            onChange={(v) => void onToggleSkill(v)}
          />
        </SettingRow>
      </ListGroup>
    </Section>
  );
}
