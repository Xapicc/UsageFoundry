"use client";

import type { SettingsDTO } from "@/lib/apiTypes";
import { Disclosure } from "@/components/ui/Disclosure";
import { Input, Textarea } from "@/components/ui/Field";
import { ListGroup } from "@/components/ui/List";
import { SegmentedControl, type SegmentedOption } from "@/components/ui/SegmentedControl";
import { FOLD_BODY, FOLD_SUMMARY, FoldSummary, SettingRow } from "../_components/FormPrimitives";
import { formatGlobsByRepo, formatVerifyByRepo, parseGlobs, parseGlobsByRepo, parseVerifyByRepo } from "../_components/text";

type LandStrategy = "merge" | "squash";

const LAND_OPTIONS: readonly SegmentedOption<LandStrategy>[] = [
  { value: "merge", label: "Merge" },
  { value: "squash", label: "Squash" },
];

const LAND_CONSEQUENCE: Record<LandStrategy, string> = {
  merge:
    "The run’s own commits go onto your branch, so the diff on its page stays meaningful",
  squash:
    "One commit on your branch; the run’s commits are rewritten, so git can no longer see the merge",
};

const ISOLATED_RUN_KEYS = [
  "isolationCopyGlobs",
  "isolationCopyGlobsByRepo",
  "landStrategy",
  "landVerifyCommand",
  "landVerifyCommandByRepo",
  "resolveAllowedTools",
  "resolutionBudgetUSD",
];

export function IsolatedRunsFold({ effective, patch, isEdited, movedCount, openAtLoad, anyEdited, copyGlobsText, setCopyGlobsText, copyGlobsByRepoText, setCopyGlobsByRepoText, verifyToolsText, setVerifyToolsText, verifyByRepoText, setVerifyByRepoText, landVerifyParse, landVerifyByRepoRefusals }: {
  effective: SettingsDTO;
  patch: (p: Partial<SettingsDTO>) => void;
  isEdited: (p: string) => boolean;
  movedCount: (paths: readonly string[]) => number | undefined;
  openAtLoad: (paths: readonly string[]) => boolean;
  anyEdited: (paths: readonly string[]) => boolean;
  copyGlobsText: string | null;
  setCopyGlobsText: (v: string | null) => void;
  copyGlobsByRepoText: string | null;
  setCopyGlobsByRepoText: (v: string | null) => void;
  verifyToolsText: string | null;
  setVerifyToolsText: (v: string | null) => void;
  verifyByRepoText: string | null;
  setVerifyByRepoText: (v: string | null) => void;
  landVerifyParse: string | null;
  landVerifyByRepoRefusals: string[];
}) {
  return (
    <>
      {/* Folded: four settings decided once per repository. The group's label
              is gone rather than repeated under a summary that is the same two
              words. */}
          <Disclosure
            className="mt-4"
            summaryClassName={`relative ${FOLD_SUMMARY}`}
            summary={
              <FoldSummary
                label="Isolated runs"
                edited={anyEdited(ISOLATED_RUN_KEYS)}
              />
            }
            count={movedCount(ISOLATED_RUN_KEYS)}
            defaultOpen={openAtLoad(ISOLATED_RUN_KEYS)}
          >
            <ListGroup className={FOLD_BODY}>
              <SettingRow
                htmlFor="copyglobs"
                edited={isEdited("isolationCopyGlobs")}
                label="Files copied into a new checkout"
                description={
                  <>
                    Prefix a pattern with <span className="mono">!</span> to
                    exclude it, and write a path (
                    <span className="mono">apps/web/.env</span>) to reach one below
                    the repository root. Dependencies are not copied; the agent
                    installs them
                  </>
                }
              >
                {/* Held as raw text while editing. Splitting on every keystroke
                    drops the separator the moment it is typed, which makes a
                    second pattern impossible to enter. */}
                <div className="w-72">
                  <Input
                    id="copyglobs"
                    value={copyGlobsText ?? effective.isolationCopyGlobs.join(", ")}
                    onChange={(e) => setCopyGlobsText(e.target.value)}
                    onBlur={() => {
                      if (copyGlobsText === null) return;
                      patch({ isolationCopyGlobs: parseGlobs(copyGlobsText) });
                      setCopyGlobsText(null);
                    }}
                  />
                </div>
              </SettingRow>
    
              <SettingRow
                htmlFor="copyglobsbyrepo"
                edited={isEdited("isolationCopyGlobsByRepo")}
                label="Per-repository overrides"
                description={
                  <>
                    One <span className="mono">folder: patterns</span> line per
                    repository, replacing the list above for everything under that
                    folder. Write the folder as the picker shows it (
                    <span className="mono">acme/web</span>) or absolute; a line with
                    no patterns copies nothing
                  </>
                }
              >
                <div className="w-72">
                  <Textarea
                    id="copyglobsbyrepo"
                    rows={3}
                    placeholder={"acme/web: apps/web/.env.local\nacme/api: local.settings.json"}
                    value={
                      copyGlobsByRepoText ??
                      formatGlobsByRepo(effective.isolationCopyGlobsByRepo)
                    }
                    onChange={(e) => setCopyGlobsByRepoText(e.target.value)}
                    onBlur={() => {
                      if (copyGlobsByRepoText === null) return;
                      patch({
                        isolationCopyGlobsByRepo: parseGlobsByRepo(copyGlobsByRepoText),
                      });
                      setCopyGlobsByRepoText(null);
                    }}
                  />
                </div>
              </SettingRow>
    
              <SettingRow
                edited={isEdited("landStrategy")}
                label="Landing a branch"
                description={LAND_CONSEQUENCE[effective.landStrategy]}
              >
                <SegmentedControl
                  options={LAND_OPTIONS}
                  value={effective.landStrategy}
                  onChange={(v) => patch({ landStrategy: v })}
                  label="Landing a branch"
                />
              </SettingRow>
    
              <SettingRow
                htmlFor="landverify"
                edited={isEdited("landVerifyCommand")}
                label="Check that must pass before Land merges"
                description={
                  <>
                    <span className="block">
                      Runs in the run&rsquo;s own worktree as the child uid, and a
                      non-zero exit refuses the merge. Blank is no check, not a
                      check that passes
                    </span>
                    <span className="block text-2xs text-ink-muted">
                      argv, never a shell line — for <span className="mono">a &amp;&amp; b</span>{" "}
                      put the two in a script and name the script
                    </span>
                  </>
                }
              >
                <div className="w-72">
                  <Input
                    id="landverify"
                    placeholder="npm test"
                    value={effective.landVerifyCommand}
                    onChange={(e) => patch({ landVerifyCommand: e.target.value })}
                  />
                  {/* Said here rather than at the click: an operator who types the
                      obvious `npm test && npm run typecheck` would otherwise learn
                      it is refused only when a finished branch is waiting on it. */}
                  {landVerifyParse !== null && (
                    <p className="mt-1.5 text-2xs text-danger">{landVerifyParse}</p>
                  )}
                </div>
              </SettingRow>
    
              <SettingRow
                htmlFor="landverifybyrepo"
                edited={isEdited("landVerifyCommandByRepo")}
                label="Per-repository checks"
                description={
                  <>
                    <span className="block">
                      One <span className="mono">folder: command</span> line per
                      repository, replacing the check above for every branch landed
                      into that folder, a Dreaming night&rsquo;s included. Write the
                      folder absolute (<span className="mono">/workspace2</span>) or
                      relative to a mount (<span className="mono">acme/web</span>).
                      A line with no command is not kept: that repository takes the
                      check above
                    </span>
                    <span className="block text-2xs text-ink-muted">
                      Same rules as the check above: argv, run in the branch&rsquo;s
                      worktree, and a non-zero exit refuses the merge
                    </span>
                  </>
                }
              >
                <div className="w-72">
                  <Textarea
                    id="landverifybyrepo"
                    rows={3}
                    placeholder={"/workspace2: python3 _Meta/qc.py\nacme/web: npm run typecheck"}
                    value={
                      verifyByRepoText ??
                      formatVerifyByRepo(effective.landVerifyCommandByRepo)
                    }
                    onChange={(e) => setVerifyByRepoText(e.target.value)}
                    onBlur={() => {
                      if (verifyByRepoText === null) return;
                      patch({
                        landVerifyCommandByRepo: parseVerifyByRepo(verifyByRepoText),
                      });
                      setVerifyByRepoText(null);
                    }}
                  />
                  {landVerifyByRepoRefusals.map((why) => (
                    <p key={why} className="mt-1.5 text-2xs text-danger">
                      {why}
                    </p>
                  ))}
                </div>
              </SettingRow>
    
              <SettingRow
                htmlFor="verifytools"
                edited={isEdited("resolveAllowedTools")}
                label="Checks a conflict resolution may run"
                description={
                  <>
                    Tool patterns, such as{" "}
                    <span className="mono">Bash(npm run typecheck:*)</span>. Blank
                    runs none and the merge is judged by reading it, the safe answer
                    where checks need a dependency tree the resolver does not have
                  </>
                }
              >
                {/* Raw text while editing, for the reason the globs field is. */}
                <div className="w-72">
                  <Input
                    id="verifytools"
                    value={verifyToolsText ?? effective.resolveAllowedTools.join(", ")}
                    onChange={(e) => setVerifyToolsText(e.target.value)}
                    onBlur={() => {
                      if (verifyToolsText === null) return;
                      patch({ resolveAllowedTools: parseGlobs(verifyToolsText) });
                      setVerifyToolsText(null);
                    }}
                  />
                </div>
              </SettingRow>
    
              <SettingRow
                htmlFor="resolvebudget"
                edited={isEdited("resolutionBudgetUSD")}
                label="Limit per conflict resolution"
                description="A hard stop, and the only bound on a resolution: it has no time limit. One that reaches it is rolled back; blank removes it"
              >
                <div className="w-36">
                  <Input
                    id="resolvebudget"
                    type="number"
                    inputMode="decimal"
                    step="1"
                    min={0}
                    value={effective.resolutionBudgetUSD ?? ""}
                    onChange={(e) =>
                      patch({
                        resolutionBudgetUSD:
                          e.target.value === "" ? null : Number(e.target.value),
                      })
                    }
                  />
                </div>
              </SettingRow>
            </ListGroup>
          </Disclosure>
    </>
  );
}
