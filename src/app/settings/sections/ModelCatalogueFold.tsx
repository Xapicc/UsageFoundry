"use client";

import type { ModelDiscoveryDTO, ModelCatalogueEntryDTO } from "@/lib/apiTypes";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Disclosure } from "@/components/ui/Disclosure";
import { Field, Input, Switch } from "@/components/ui/Field";
import { Hint } from "@/components/ui/Hint";
import { ListGroup, ListRow } from "@/components/ui/List";
import { FOLD_BODY, FOLD_SUMMARY, FLUSH, EditedRail, SettingName } from "../_components/FormPrimitives";
import { ModelDiscoveryPanel, claudeDiscoveryView } from "../_components/ModelDiscoveryPanel";
// Safe from a client file: `modelCatalogue.ts` imports only `pricing.ts`, which
// imports nothing — no route back to `node:fs`.
import { SEEDED_MODEL_CATALOGUE } from "@/lib/modelCatalogue";
import { isKnownModel } from "@/lib/pricing";
import type { SettingsDTO } from "@/lib/apiTypes";
export function ModelCatalogueFold({ patch, isEdited, movedCount, discovery, discoveryError, discoveryBusy, catalogueEdited, catalogue, enabledModels, modelDraft, setModelDraft, onAdd, onCheck }: {
  patch: (p: Partial<SettingsDTO>) => void;
  isEdited: (p: string) => boolean;
  movedCount: (paths: readonly string[]) => number | undefined;
  discovery: ModelDiscoveryDTO | null;
  discoveryError: string | null;
  discoveryBusy: boolean;
  catalogueEdited: boolean;
  catalogue: ModelCatalogueEntryDTO[];
  enabledModels: ModelCatalogueEntryDTO[];
  modelDraft: string;
  setModelDraft: (v: string) => void;
  onAdd: () => void;
  onCheck: () => void;
}) {
  return (
    <>
      {/* Folded, because the shipped list is right for nearly everyone and
              what is behind it is thirty rows. It is *not* a fact any decision
              on this page is approved against — the picker above spells out
              what it offers — so folding it is the ordinary move rather than
              hiding something load-bearing.
    
              What this list is and is not: it decides which model ids may be
              typed, picked or proposed anywhere in this app, and nothing else.
              A model moves what a run costs, never what it may do, so there is
              no row here that touches a budget, a work-cycle limit, a
              permission mode or an isolation choice, and there must never be
              one. */}
          <Disclosure
            className="mb-3.5 last:mb-0"
            // `relative` so the rail is drawn against this line rather than
            // against whichever positioned ancestor sits further up the page.
            summaryClassName={`relative ${FOLD_SUMMARY}`}
            summary={
              <>
                <EditedRail on={isEdited("modelCatalogue")} />
                <SettingName
                  label="Models this install may use"
                  edited={isEdited("modelCatalogue")}
                />
              </>
            }
            count={movedCount(["modelCatalogue"])}
            defaultOpen={false}
          >
            <div className={`${FOLD_BODY} ${FLUSH}`}>
              <ModelDiscoveryPanel
                status={claudeDiscoveryView(discovery)}
                error={discoveryError}
                busy={discoveryBusy}
                catalogueEdited={catalogueEdited}
                catalogueEmpty={catalogue.length === 0}
                onCheck={onCheck}
              />
    
              {/* Longer than the seven-row rule of thumb, and the length is the
                  price table's rather than a choice: this is one list of one
                  kind of thing, and splitting it by whether the switch is on
                  would move a row every time somebody flipped one. */}
              <ListGroup label="Show on model pickers">
                {/* `ListRow` and not `SettingRow`: the fold's summary already
                    carries this setting's one searchable name, and thirty rows
                    each planting another would put every model id into the
                    field search and move the "n of m" count the header reads,
                    for one setting. The rail and the unsaved-edit suffix belong
                    to the summary for the same reason. */}
                {catalogue.map((entry) => (
                  <ListRow
                    key={entry.id}
                    label={entry.label}
                    // Nothing when the two are the same string, which is every
                    // entry an operator typed: the id under the id is the shipped
                    // rows' second fact, not a second copy of their first.
                    // Unpriced is said here because discovery can add a model the
                    // price table has never heard of, enabled, and a run on it is
                    // charged the fallback rate — a fact this row is the first
                    // place anybody sees the model.
                    description={
                      entry.label === entry.id && isKnownModel(entry.id) ? undefined : (
                        <span className="inline-flex flex-wrap items-center gap-2">
                          {entry.label !== entry.id && (
                            <span className="mono">{entry.id}</span>
                          )}
                          {!isKnownModel(entry.id) && <Badge tone="warn">Unpriced</Badge>}
                        </span>
                      )
                    }
                  >
                    <Switch
                      checked={entry.enabled}
                      // Disabled on the last one standing rather than refused
                      // at Save: the route refuses a list with nothing enabled,
                      // and a switch that flips and then loses the whole page's
                      // Save is a worse way to learn that than a switch that
                      // will not flip.
                      disabled={entry.enabled && enabledModels.length === 1}
                      onChange={(on) =>
                        patch({
                          modelCatalogue: catalogue.map((e) =>
                            e.id === entry.id ? { ...e, enabled: on } : e,
                          ),
                        })
                      }
                      label={entry.label}
                    />
                    {/* Only on a row this build did not seed. An id typed into
                        the box below and saved with a typo would otherwise be
                        on every picker for ever with no way to take it off,
                        where a seeded one is retired with the switch — which is
                        the difference: the seed comes back on the next release
                        and an operator's own entry never does. */}
                    {!SEEDED_MODEL_CATALOGUE.some((e) => e.id === entry.id) && (
                      <Button
                        variant="ghost"
                        size="compact"
                        onClick={() =>
                          patch({
                            modelCatalogue: catalogue.filter(
                              (e) => e.id !== entry.id,
                            ),
                          })
                        }
                      >
                        Remove
                      </Button>
                    )}
                  </ListRow>
                ))}
              </ListGroup>
    
              <Field label="Add a model" htmlFor="model-add">
                <div className="flex flex-wrap items-start gap-2">
                  <div className="w-64">
                    <Input
                      id="model-add"
                      type="text"
                      placeholder="claude-opus-6[1m]"
                      value={modelDraft}
                      onChange={(e) => setModelDraft(e.target.value)}
                    />
                  </div>
                  <Button variant="secondary" onClick={onAdd}>
                    Add
                  </Button>
                </div>
                <Hint>Exactly as the CLI takes it, square brackets included</Hint>
              </Field>
            </div>
          </Disclosure>
    </>
  );
}
