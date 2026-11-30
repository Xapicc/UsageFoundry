"use client";

import { useMemo } from "react";
import type {
  AgentDTO,
  AmbientAgentDTO,
  CodexEffortLevel,
  CodexModelDiscoveryDTO,
  EffortLevel,
  ModelDiscoveryDTO,
  ModelCatalogueEntryDTO,
  SettingsDTO,
} from "@/lib/apiTypes";
import { parseVerifyCommand } from "@/lib/verifyCommand";
import { describeAmbientAgents } from "@/lib/format";
import { Field, Input, Select, Switch } from "@/components/ui/Field";
import { ListGroup } from "@/components/ui/List";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { PERMISSION_OPTIONS, Section, SettingRow } from "../_components/FormPrimitives";
import { ModelCatalogueFold } from "./ModelCatalogueFold";
import { CodexCatalogueFold } from "./CodexCatalogueFold";
import { IsolatedRunsFold } from "./IsolatedRunsFold";

const EFFORT_OPTIONS: readonly { value: EffortLevel; label: string }[] = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra high" },
  { value: "max", label: "Max" },
];

// Codex's own scale, which runs one rung past Claude's: `ultra` lets the model
// start sub-agents, so it is named for what it does rather than only how high.
const CODEX_EFFORT_OPTIONS: readonly { value: CodexEffortLevel; label: string }[] = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra high" },
  { value: "max", label: "Max" },
  { value: "ultra", label: "Ultra — delegates to sub-agents" },
];
export function RunsSection({ effective, patch, isEdited, ambientAgents, agents, agentsLoaded, movedKeys, movedCount, openAtLoad, anyEdited, discovery, discoveryError, discoveryBusy, codexDiscovery, codexDiscoveryError, codexDiscoveryBusy, modelDraft, setModelDraft, codexModelDraft, setCodexModelDraft, catalogueEdited, codexCatalogueEdited, onCheckModels, onCheckCodexModels, copyGlobsText, setCopyGlobsText, copyGlobsByRepoText, setCopyGlobsByRepoText, verifyToolsText, setVerifyToolsText, verifyByRepoText, setVerifyByRepoText }: {
  effective: SettingsDTO;
  patch: (p: Partial<SettingsDTO>) => void;
  isEdited: (p: string) => boolean;
  ambientAgents: AmbientAgentDTO[];
  agents: AgentDTO[];
  agentsLoaded: boolean;
  movedKeys: string[];
  movedCount: (paths: readonly string[]) => number | undefined;
  openAtLoad: (paths: readonly string[]) => boolean;
  anyEdited: (paths: readonly string[]) => boolean;
  discovery: ModelDiscoveryDTO | null;
  discoveryError: string | null;
  discoveryBusy: boolean;
  codexDiscovery: CodexModelDiscoveryDTO | null;
  codexDiscoveryError: string | null;
  codexDiscoveryBusy: boolean;
  modelDraft: string;
  setModelDraft: (v: string) => void;
  codexModelDraft: string;
  setCodexModelDraft: (v: string) => void;
  catalogueEdited: boolean;
  codexCatalogueEdited: boolean;
  onCheckModels: () => void;
  onCheckCodexModels: () => void;
  copyGlobsText: string | null;
  setCopyGlobsText: (v: string | null) => void;
  copyGlobsByRepoText: string | null;
  setCopyGlobsByRepoText: (v: string | null) => void;
  verifyToolsText: string | null;
  setVerifyToolsText: (v: string | null) => void;
  verifyByRepoText: string | null;
  setVerifyByRepoText: (v: string | null) => void;
}) {
  // Bound once per render rather than read through `effective` inside the
  // handler below, which TypeScript will not narrow across a closure.
  const catalogue = effective.modelCatalogue;
  const enabledModels = catalogue.filter((e) => e.enabled);

  /**
   * Add a typed id to the list, enabled, and clear the box.
   *
   * Nothing is stored until Save, like every other control on this page — so a
   * duplicate is silently the row that is already there rather than an error to
   * dismiss, and the label is the id itself because that is the only true thing
   * known about a model this build has never heard of.
   */
  function addModel() {
    const id = modelDraft.trim();
    if (!id) return;
    setModelDraft("");
    if (catalogue.some((e) => e.id === id)) return;
    patch({ modelCatalogue: [...catalogue, { id, label: id, enabled: true }] });
  }

  const codexCatalogue = effective.codexModelCatalogue;
  const enabledCodexModels = codexCatalogue.filter((e) => e.enabled);

  /** `addModel` for the Codex list. */
  function addCodexModel() {
    const id = codexModelDraft.trim();
    if (!id) return;
    setCodexModelDraft("");
    if (codexCatalogue.some((e) => e.id === id)) return;
    patch({ codexModelCatalogue: [...codexCatalogue, { id, label: id, enabled: true }] });
  }

  // Blank is off rather than broken, so an empty field says nothing; anything
  // the gate's own parser refuses is said here, in the parser's words.
  const landVerifyParse = useMemo(() => {
    const raw = effective?.landVerifyCommand ?? "";
    if (!raw.trim()) return null;
    const parse = parseVerifyCommand(raw);
    return parse.ok ? null : parse.reason;
  }, [effective]);

  // The same, per folder, so a line the gate would refuse is named while it is
  // being typed and not when a finished branch is waiting on it.
  const landVerifyByRepoRefusals = useMemo(() => {
    const out: string[] = [];
    for (const [folder, command] of Object.entries(effective?.landVerifyCommandByRepo ?? {})) {
      const parse = parseVerifyCommand(command);
      if (!parse.ok) out.push(`${folder}: ${parse.reason}`);
    }
    return out;
  }, [effective]);

  return (
    <Section
      id="runs"
      title="Runs"
    >
      <ListGroup>
        <SettingRow
          htmlFor="model"
          edited={isEdited("defaultModel")}
          label="Default model"
          description="Used when neither the run, its template nor its agent names one"
        >
          <div className="w-64">
            <Select
              id="model"
              value={effective.defaultModel ?? ""}
              onChange={(e) => patch({ defaultModel: e.target.value || null })}
            >
              <option value="">Claude Code&apos;s own default</option>
              {enabledModels.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.label}
                </option>
              ))}
              {/* A default naming a model this install has since switched
                  off. Kept as an option rather than reverting the picker,
                  which would look like the setting had never been made — and
                  Save then refuses it by name. `defaultAgentId`'s rule, and
                  the same cost: until the picker is changed, this refuses any
                  settings edit, because one Save commits every field. */}
              {effective.defaultModel !== null &&
                !enabledModels.some((e) => e.id === effective.defaultModel) && (
                  <option value={effective.defaultModel}>
                    {effective.defaultModel} — no longer enabled
                  </option>
                )}
            </Select>
          </div>
        </SettingRow>

        {/* The Codex provider's own default, beside the Claude one and never
            a fallback for it: a Codex run that names no model gets this, then
            the Codex CLI's own. Over the Codex list only, which is what the
            CLI's `model/list` named. */}
        <SettingRow
          htmlFor="codexmodel"
          edited={isEdited("codexDefaultModel")}
          label="Default Codex model"
          description="Used when a Codex run names none"
        >
          <div className="w-64">
            <Select
              id="codexmodel"
              value={effective.codexDefaultModel ?? ""}
              onChange={(e) => patch({ codexDefaultModel: e.target.value || null })}
            >
              <option value="">
                {codexDiscovery?.cliDefault
                  ? `Codex's own — ${codexDiscovery.cliDefault.label}`
                  : "Codex's own default"}
              </option>
              {enabledCodexModels.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.label}
                </option>
              ))}
              {effective.codexDefaultModel !== null &&
                !enabledCodexModels.some((e) => e.id === effective.codexDefaultModel) && (
                  <option value={effective.codexDefaultModel}>
                    {effective.codexDefaultModel} — no longer enabled
                  </option>
                )}
            </Select>
          </div>
        </SettingRow>

        {/* Beside the Codex model because it is about Codex runs alone, and
            a widening: off, an `acceptEdits` Codex run's commands have no
            network at all, where a Claude run's do. */}
        <SettingRow
          edited={isEdited("codexNetworkAccess")}
          label="Network for Codex runs"
          description="Lets an accept-edits Codex run's commands reach the internet, to install packages or push. Plan and default stay offline"
        >
          <Switch
            checked={effective.codexNetworkAccess}
            onChange={(v) => patch({ codexNetworkAccess: v })}
            label="Network for Codex runs"
          />
        </SettingRow>

        <SettingRow
          htmlFor="codexeffort"
          edited={isEdited("codexRunEffort")}
          label="Codex reasoning effort"
          description="Every Codex work cycle runs at this level. A model that does not list it still runs"
        >
          <div className="w-56">
            <Select
              id="codexeffort"
              value={effective.codexRunEffort ?? ""}
              onChange={(e) =>
                patch({
                  codexRunEffort: (e.target.value || null) as CodexEffortLevel | null,
                })
              }
            >
              <option value="">Each model&apos;s own default</option>
              {CODEX_EFFORT_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
          </div>
        </SettingRow>

        {/* Beside the model and deliberately not among the guards below. An
            agent carries a description and a prompt — the registry refuses a
            tool list at the door and has no column for a permission mode — so
            this decides who a run *is* and never what it is allowed to do.
            Beside the model for a second reason since `--agent`: a saved
            agent's model is the session's, and `createRun` freezes it ahead
            of the field above, which it only fills in for a run whose agent
            names none. It is an id, so an operator who fixes their
            reviewer's prompt gets the fixed one on the next run. */}
        <SettingRow
          htmlFor="agent"
          edited={isEdited("defaultAgentId")}
          label="Default agent"
          description={describeAmbientAgents(ambientAgents)}
        >
          <div className="w-64">
            <Select
              id="agent"
              value={effective.defaultAgentId ?? ""}
              onChange={(e) =>
                patch({ defaultAgentId: e.target.value || null })
              }
            >
              <option value="">No agent</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id} disabled={!a.usable}>
                  {a.name}
                  {a.usable ? "" : " — incomplete"}
                </option>
              ))}
              {/* A default whose agent has been deleted since it was saved.
                  Kept as an option rather than silently reverting the picker
                  to "No agent", which would look like the setting had never
                  been made — and Save then refuses it by name. */}
              {agentsLoaded &&
                effective.defaultAgentId !== null &&
                !agents.some((a) => a.id === effective.defaultAgentId) && (
                  <option value={effective.defaultAgentId}>
                    Agent no longer in the registry
                  </option>
                )}
            </Select>
          </div>
        </SettingRow>

        {/* Here and nowhere else: the new-run form, a template, an agent, a
            workflow node and a chat proposal have no effort field, so the
            orchestrator — which may pick a run's model and agent — cannot
            move it. */}
        <SettingRow
          htmlFor="effort"
          edited={isEdited("runEffort")}
          label="Reasoning effort"
          description="Every work cycle of every run starts at this level, and the orchestrator cannot change it. CLI default runs Opus 5.5 at medium whatever Claude Code's own settings file asks for"
        >
          <div className="w-48">
            <Select
              id="effort"
              value={effective.runEffort ?? ""}
              onChange={(e) =>
                patch({
                  runEffort: (e.target.value || null) as EffortLevel | null,
                })
              }
            >
              <option value="">CLI default</option>
              {EFFORT_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
          </div>
        </SettingRow>

        <SettingRow
          htmlFor="localeffort"
          edited={isEdited("localRunEffort")}
          label="Local model reasoning effort"
          description="Local-model work cycles run at this level instead of the one above"
        >
          <div className="w-48">
            <Select
              id="localeffort"
              value={effective.localRunEffort ?? ""}
              onChange={(e) =>
                patch({
                  localRunEffort: (e.target.value || null) as EffortLevel | null,
                })
              }
            >
              <option value="">CLI default</option>
              {EFFORT_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
          </div>
        </SettingRow>

        <SettingRow
          edited={isEdited("localAutoReview")}
          label="Review local model work when it ends"
          description="A local model's branch cannot land without a frontier review. Each review is billed"
        >
          <Switch
            checked={effective.localAutoReview}
            onChange={(v) => patch({ localAutoReview: v })}
            label="Review local model work when it ends"
          />
        </SettingRow>

        <SettingRow
          htmlFor="localfixrounds"
          edited={isEdited("localFixRounds")}
          label="Fix rounds per local branch"
          description="How often a rejected branch can be sent back. Each round is a local run and another review"
        >
          <div className="w-32">
            <Input
              id="localfixrounds"
              type="number"
              min={0}
              max={5}
              step={1}
              className="tabular-nums"
              unit="rounds"
              value={effective.localFixRounds}
              onChange={(e) => patch({ localFixRounds: Number(e.target.value || 0) })}
            />
          </div>
        </SettingRow>

        <SettingRow
          htmlFor="localautofixrounds"
          edited={isEdited("localAutoFixRounds")}
          label="Automatic fix rounds"
          description="Sent back without a press when a review rejects. The rest wait for you; blank is all of them"
        >
          <div className="w-32">
            <Input
              id="localautofixrounds"
              type="number"
              min={0}
              max={5}
              step={1}
              className="tabular-nums"
              unit="rounds"
              // Blank is null, which follows the total above
              // (`settings.localAutoFixRounds`), so the total shows through
              // as the placeholder rather than as a value that stops following.
              placeholder={String(effective.localFixRounds)}
              value={effective.localAutoFixRounds ?? ""}
              onChange={(e) =>
                patch({ localAutoFixRounds: e.target.value === "" ? null : Number(e.target.value) })
              }
            />
          </div>
        </SettingRow>

        <SettingRow
          edited={isEdited("forwardSubAgentText")}
          label="Sub-agent output in the run log"
          description="Off, a delegation shows as silence until it returns. Sub-agent text is set apart and never becomes the run's report"
        >
          <Switch
            checked={effective.forwardSubAgentText}
            onChange={(v) => patch({ forwardSubAgentText: v })}
            label="Sub-agent output in the run log"
          />
        </SettingRow>

        <SettingRow
          edited={isEdited("defaultPermissionMode")}
          label="What a new run may do without asking"
          description="Does not reach the default guard set below"
        >
          <SegmentedControl
            options={PERMISSION_OPTIONS}
            value={effective.defaultPermissionMode}
            onChange={(v) => patch({ defaultPermissionMode: v })}
            label="What a new run may do without asking"
          />
        </SettingRow>

        <SettingRow
          htmlFor="conc"
          edited={isEdited("maxConcurrentRuns")}
          label="Runs at the same time"
          description="Each run has its own spending limit, so this multiplies the worst case: three runs at $5 can spend $15. Extra runs wait rather than being refused, and queued or parked runs do not count"
        >
          <div className="w-32">
            <Input
              id="conc"
              type="number"
              min={1}
              className="tabular-nums"
              unit="runs"
              placeholder="No limit"
              value={effective.maxConcurrentRuns ?? ""}
              onChange={(e) =>
                patch({
                  maxConcurrentRuns: e.target.value
                    ? Number(e.target.value)
                    : null,
                })
              }
            />
          </div>
        </SettingRow>

        <SettingRow
          htmlFor="conclocal"
          edited={isEdited("maxConcurrentLocalRuns")}
          label="Local model runs at the same time"
          description="Runs on the local model also take a slot above. Extra ones wait, and the Claude runs behind them still start"
        >
          <div className="w-32">
            <Input
              id="conclocal"
              type="number"
              min={1}
              className="tabular-nums"
              unit="runs"
              placeholder="No limit"
              value={effective.maxConcurrentLocalRuns ?? ""}
              onChange={(e) =>
                patch({
                  maxConcurrentLocalRuns: e.target.value
                    ? Number(e.target.value)
                    : null,
                })
              }
            />
          </div>
        </SettingRow>

        <SettingRow
          htmlFor="concassist"
          edited={isEdited("maxConcurrentAssists")}
          label="Other Claude processes at the same time"
          description="Reviews, merge-conflict resolutions, task completion checks, orchestrator chat turns and a workflow orchestrator block's deciding turn share this. All but the workflow block are refused while it is full; a workflow block waits for a slot"
        >
          <div className="w-32">
            <Input
              id="concassist"
              type="number"
              min={1}
              className="tabular-nums"
              unit="at once"
              placeholder="No limit"
              value={effective.maxConcurrentAssists ?? ""}
              onChange={(e) =>
                patch({
                  maxConcurrentAssists: e.target.value
                    ? Number(e.target.value)
                    : null,
                })
              }
            />
          </div>
        </SettingRow>
      </ListGroup>

      <ModelCatalogueFold
        patch={patch} isEdited={isEdited} movedCount={movedCount}
        discovery={discovery} discoveryError={discoveryError} discoveryBusy={discoveryBusy}
        catalogueEdited={catalogueEdited}
        catalogue={catalogue} enabledModels={enabledModels}
        modelDraft={modelDraft} setModelDraft={setModelDraft} onAdd={addModel}
        onCheck={onCheckModels}
      />
      <CodexCatalogueFold
        patch={patch} isEdited={isEdited} movedKeys={movedKeys} movedCount={movedCount}
        codexDiscovery={codexDiscovery} codexDiscoveryError={codexDiscoveryError} codexDiscoveryBusy={codexDiscoveryBusy}
        codexCatalogueEdited={codexCatalogueEdited}
        codexCatalogue={codexCatalogue} enabledCodexModels={enabledCodexModels}
        codexModelDraft={codexModelDraft} setCodexModelDraft={setCodexModelDraft} onAdd={addCodexModel}
        onCheck={onCheckCodexModels}
      />
      <IsolatedRunsFold
        effective={effective} patch={patch} isEdited={isEdited}
        movedCount={movedCount} openAtLoad={openAtLoad} anyEdited={anyEdited}
        copyGlobsText={copyGlobsText} setCopyGlobsText={setCopyGlobsText}
        copyGlobsByRepoText={copyGlobsByRepoText} setCopyGlobsByRepoText={setCopyGlobsByRepoText}
        verifyToolsText={verifyToolsText} setVerifyToolsText={setVerifyToolsText}
        verifyByRepoText={verifyByRepoText} setVerifyByRepoText={setVerifyByRepoText}
        landVerifyParse={landVerifyParse}
        landVerifyByRepoRefusals={landVerifyByRepoRefusals}
      />
      </Section>
  );
}
