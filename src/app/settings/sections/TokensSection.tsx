"use client";

import type { SettingsDTO, TokenEconomizerLoopguard, TokenEconomizerMicroskills, TokenEconomizerToolprune } from "@/lib/apiTypes";
import { SegmentedControl, type SegmentedOption } from "@/components/ui/SegmentedControl";
import { ListGroup } from "@/components/ui/List";
import { Input, Switch } from "@/components/ui/Field";
import { Section, SettingRow } from "../_components/FormPrimitives";

/**
 * Mirrors `readGuard.CLI_MAX_READ_TOKENS`, which the route clamps to.
 *
 * Copied rather than imported for the reason `FIVE_HOURS_MS` in
 * `_components/text.tsx` is: this file is `"use client"`, and `readGuard.ts`
 * reaches `node:fs` and the database. What it says is a fact about Claude
 * Code rather than about this app — the CLI's own file-reading limit, past
 * which a whole read is refused with the same advice — so the number moving
 * is the CLI's business and the route is where the two would be reconciled.
 */
const CLI_MAX_READ_TOKENS = 25_000;

const TE_TOOLPRUNE_OPTIONS: readonly SegmentedOption<TokenEconomizerToolprune>[] = [
  { value: "off", label: "Off" },
  { value: "propose", label: "Propose" },
  { value: "auto", label: "Apply" },
];

const TE_TOOLPRUNE_CONSEQUENCE: Record<TokenEconomizerToolprune, string> = {
  off: "Every tool stays in every session",
  propose: "Lists the tools a repository never uses and changes nothing",
  auto: "Denies a repository's never-used tools in .claude/settings.local.json, and copies the list into each worktree a new run starts in",
};

const TE_MICROSKILLS_OPTIONS: readonly SegmentedOption<TokenEconomizerMicroskills>[] = [
  { value: "off", label: "Off" },
  { value: "envfacts", label: "From failures" },
  { value: "on", label: "With a model" },
];

const TE_MICROSKILLS_CONSEQUENCE: Record<TokenEconomizerMicroskills, string> = {
  off: "Nothing is learned or injected",
  envfacts: "Learns facts from repeated failures, such as a command that has to run first, and states them at session start",
  on: "Also asks Haiku for facts every third session, billed to your plan outside every meter here",
};

const TE_LOOPGUARD_OPTIONS: readonly SegmentedOption<TokenEconomizerLoopguard>[] = [
  { value: "off", label: "Off" },
  { value: "nudge", label: "Redirect" },
];

const TE_LOOPGUARD_CONSEQUENCE: Record<TokenEconomizerLoopguard, string> = {
  off: "No turn is judged",
  nudge: "Asks Haiku whether a turn that looks stuck is, and redirects it once; billed to your plan outside every meter here",
};

export function TokensSection({ effective, patch, isEdited, env }: {
  effective: SettingsDTO;
  patch: (p: Partial<SettingsDTO>) => void;
  isEdited: (p: string) => boolean;
  env: Record<string, unknown>;
}) {
  return (
    <Section
      id="tokens"
      title="Token use"
    >
      <ListGroup>
        <SettingRow
          htmlFor="tokeneconomizer"
          edited={isEdited("tokenEconomizer")}
          label="TokenEconomizer"
          description={
            env.tokenEconomizerAvailable === false
              ? "Not in this image: it was built with TOKENECONOMIZER_REF empty"
              : "Loaded into Claude work cycles; learns from each repository's finished sessions"
          }
        >
          <Switch
            id="tokeneconomizer"
            checked={effective.tokenEconomizer}
            onChange={(v) => patch({ tokenEconomizer: v })}
          />
        </SettingRow>

        {/* Shown only while it is on: three controls that do nothing where
            they sit would be set and waited on. */}
        {effective.tokenEconomizer && (
          <>
            <SettingRow
              edited={isEdited("tokenEconomizerToolprune")}
              label="Unused tools"
              description={TE_TOOLPRUNE_CONSEQUENCE[effective.tokenEconomizerToolprune]}
            >
              <SegmentedControl
                options={TE_TOOLPRUNE_OPTIONS}
                value={effective.tokenEconomizerToolprune}
                onChange={(v) => patch({ tokenEconomizerToolprune: v })}
                label="Unused tools"
              />
            </SettingRow>

            {effective.tokenEconomizerToolprune === "auto" && (
              <SettingRow
                htmlFor="tequiet"
                edited={isEdited("tokenEconomizerQuietMinutes")}
                label="Quiet before the first list"
                description="Below 60, a run paused for under an hour pays to re-send its whole conversation when it resumes"
              >
                <div className="w-36">
                  <Input
                    id="tequiet"
                    type="number"
                    min={0}
                    max={1440}
                    step="1"
                    className="tabular-nums"
                    unit="min"
                    value={effective.tokenEconomizerQuietMinutes}
                    onChange={(e) =>
                      patch({ tokenEconomizerQuietMinutes: Math.max(0, Math.round(Number(e.target.value) || 0)) })
                    }
                  />
                </div>
              </SettingRow>
            )}

            <SettingRow
              edited={isEdited("tokenEconomizerMicroskills")}
              label="Repository facts"
              description={TE_MICROSKILLS_CONSEQUENCE[effective.tokenEconomizerMicroskills]}
            >
              <SegmentedControl
                options={TE_MICROSKILLS_OPTIONS}
                value={effective.tokenEconomizerMicroskills}
                onChange={(v) => patch({ tokenEconomizerMicroskills: v })}
                label="Repository facts"
              />
            </SettingRow>

            <SettingRow
              edited={isEdited("tokenEconomizerLoopguard")}
              label="Stuck turns"
              description={TE_LOOPGUARD_CONSEQUENCE[effective.tokenEconomizerLoopguard]}
            >
              <SegmentedControl
                options={TE_LOOPGUARD_OPTIONS}
                value={effective.tokenEconomizerLoopguard}
                onChange={(v) => patch({ tokenEconomizerLoopguard: v })}
                label="Stuck turns"
              />
            </SettingRow>
          </>
        )}

        <SettingRow
          htmlFor="readguard"
          edited={isEdited("readGuard")}
          label="Refuse a file the agent has already read"
          description="Only an identical re-read of an unchanged file, which would be paid for again on every later turn. Reading part of a file is never refused"
        >
          <Switch
            id="readguard"
            checked={effective.readGuard}
            onChange={(v) => patch({ readGuard: v })}
          />
        </SettingRow>

        <SettingRow
          htmlFor="readcap"
          edited={isEdited("readGuardMaxTokens")}
          label="Largest file an agent may read whole"
          description={
            <>
              Past this, the agent is told to search the file or read part of
              it. Needs the setting above, and only a value under about{" "}
              {CLI_MAX_READ_TOKENS / 1000}k does anything: Claude Code refuses
              larger whole reads itself. Blank keeps only the repeat check
            </>
          }
        >
          <div className="w-36">
            <Input
              id="readcap"
              type="number"
              min={500}
              max={CLI_MAX_READ_TOKENS - 1}
              className="tabular-nums"
              unit="tokens"
              placeholder="No limit"
              value={effective.readGuardMaxTokens ?? ""}
              onChange={(e) =>
                patch({
                  readGuardMaxTokens: e.target.value
                    ? Number(e.target.value)
                    : null,
                })
              }
            />
          </div>
        </SettingRow>

        <SettingRow
          htmlFor="freshstart"
          edited={isEdited("freshStartContextTokens")}
          label="Start a work cycle over once the conversation gets this long"
          description="The next cycle gets a new conversation holding the task and a pointer to the work on disk. It stops paying for the old conversation, at the cost of the agent re-deciding what it had just decided, and this app cannot tell you which is bigger. Blank never starts over"
        >
          <div className="w-36">
            <Input
              id="freshstart"
              type="number"
              min={20000}
              step={10000}
              className="tabular-nums"
              unit="tokens"
              placeholder="Never"
              value={effective.freshStartContextTokens ?? ""}
              onChange={(e) =>
                patch({
                  freshStartContextTokens: e.target.value
                    ? Number(e.target.value)
                    : null,
                })
              }
            />
          </div>
        </SettingRow>
      </ListGroup>
    </Section>
  );
}
