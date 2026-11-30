"use client";

import type { CodexModelDiscoveryDTO, ModelCatalogueEntryDTO, SettingsDTO } from "@/lib/apiTypes";
import { Button } from "@/components/ui/Button";
import { Disclosure } from "@/components/ui/Disclosure";
import { Field, Input, Switch } from "@/components/ui/Field";
import { Hint } from "@/components/ui/Hint";
import { ListGroup, ListRow } from "@/components/ui/List";
import { FOLD_BODY, FOLD_SUMMARY, FLUSH, EditedRail, SettingName } from "../_components/FormPrimitives";
import { ModelDiscoveryPanel, codexDiscoveryView } from "../_components/ModelDiscoveryPanel";
export function CodexCatalogueFold({ patch, isEdited, movedKeys, movedCount, codexDiscovery, codexDiscoveryError, codexDiscoveryBusy, codexCatalogueEdited, codexCatalogue, enabledCodexModels, codexModelDraft, setCodexModelDraft, onAdd, onCheck }: {
  patch: (p: Partial<SettingsDTO>) => void;
  isEdited: (p: string) => boolean;
  movedKeys: string[];
  movedCount: (paths: readonly string[]) => number | undefined;
  codexDiscovery: CodexModelDiscoveryDTO | null;
  codexDiscoveryError: string | null;
  codexDiscoveryBusy: boolean;
  codexCatalogueEdited: boolean;
  codexCatalogue: ModelCatalogueEntryDTO[];
  enabledCodexModels: ModelCatalogueEntryDTO[];
  codexModelDraft: string;
  setCodexModelDraft: (v: string) => void;
  onAdd: () => void;
  onCheck: () => void;
}) {
  return (
    <>
      {/* The Codex list, folded for the Claude list's reason. Every row has
              Remove: nothing here is seeded, and discovery offers an id once, so
              a removed model stays removed. No Unpriced badge either — no Codex
              model is priced, and every Codex run already reads its spend as
              unknown. */}
          <Disclosure
            className="mb-3.5 last:mb-0"
            summaryClassName={`relative ${FOLD_SUMMARY}`}
            summary={
              <>
                <EditedRail on={isEdited("codexModelCatalogue")} />
                <SettingName
                  label="Codex models this install may use"
                  edited={isEdited("codexModelCatalogue")}
                />
              </>
            }
            count={movedCount(["codexModelCatalogue"])}
            defaultOpen={false}
          >
            <div className={`${FOLD_BODY} ${FLUSH}`}>
              <ModelDiscoveryPanel
                status={codexDiscoveryView(codexDiscovery)}
                error={codexDiscoveryError}
                busy={codexDiscoveryBusy}
                catalogueEdited={codexCatalogueEdited}
                // Empty-and-stored is the operator's "no list"; empty and still
                // following the default only means nothing has been listed yet.
                catalogueEmpty={
                  codexCatalogue.length === 0 && movedKeys.includes("codexModelCatalogue")
                }
                onCheck={onCheck}
              />
    
              {codexCatalogue.length > 0 ? (
                <ListGroup label="Show on Codex model pickers">
                  {codexCatalogue.map((entry) => (
                    <ListRow
                      key={entry.id}
                      label={entry.label}
                      description={
                        entry.label === entry.id ? undefined : (
                          <span className="mono">{entry.id}</span>
                        )
                      }
                    >
                      <Switch
                        checked={entry.enabled}
                        disabled={entry.enabled && enabledCodexModels.length === 1}
                        onChange={(on) =>
                          patch({
                            codexModelCatalogue: codexCatalogue.map((e) =>
                              e.id === entry.id ? { ...e, enabled: on } : e,
                            ),
                          })
                        }
                        label={entry.label}
                      />
                      <Button
                        variant="ghost"
                        size="compact"
                        onClick={() =>
                          patch({
                            codexModelCatalogue: codexCatalogue.filter((e) => e.id !== entry.id),
                          })
                        }
                      >
                        Remove
                      </Button>
                    </ListRow>
                  ))}
                </ListGroup>
              ) : (
                <Hint className="mb-3">
                  No list yet, so a Codex run&rsquo;s model is free text
                </Hint>
              )}
    
              <Field label="Add a Codex model" htmlFor="codex-model-add">
                <div className="flex flex-wrap items-start gap-2">
                  <div className="w-64">
                    <Input
                      id="codex-model-add"
                      type="text"
                      placeholder="gpt-6-astra"
                      value={codexModelDraft}
                      onChange={(e) => setCodexModelDraft(e.target.value)}
                    />
                  </div>
                  <Button variant="secondary" onClick={onAdd}>
                    Add
                  </Button>
                </div>
                <Hint>Exactly as <span className="mono">codex exec -m</span> takes it</Hint>
              </Field>
            </div>
          </Disclosure>
    </>
  );
}
