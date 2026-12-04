"use client";

import { DEFAULT_SECOND_GUESS_PROMPT, type SettingsDTO } from "@/lib/apiTypes";
import { ListGroup } from "@/components/ui/List";
import { Switch } from "@/components/ui/Field";
import { PromptFold, Section, SettingRow } from "../_components/FormPrimitives";

/**
 * Second Guessing: one more work cycle to look the run's own work over after the
 * agent reports done, per provider.
 *
 * Its own card rather than three rows among the Runs list and a fold among the
 * four prompts, which is where a reader would otherwise have to look for it. The
 * grouping rule allows a card for contents that answer one question a reader
 * could ask out loud, and this is one — "what does the app do when the agent
 * says it is finished?" — whose answer is a switch, a prompt and a cost, and
 * none of the three reads on its own. PromptsSection could not hold it: its lede
 * is about emptying a text field, which three switches are not.
 */
export function SecondGuessSection({ effective, patch, isEdited, movedCount, openAtLoad }: {
  effective: SettingsDTO;
  patch: (p: Partial<SettingsDTO>) => void;
  isEdited: (p: string) => boolean;
  movedCount: (paths: readonly string[]) => number | undefined;
  openAtLoad: (paths: readonly string[]) => boolean;
}) {
  return (
    <Section
      id="secondguess"
      title="Second guessing"
    >
      <ListGroup
        footnote={
          <>
            Each switch buys one extra work cycle on that provider&rsquo;s runs
            after the agent reports done &mdash; at most once per run, and never
            on a run set to carry on after <span className="mono">DONE</span>
          </>
        }
      >
        {/* Three rows rather than one switch and a provider picker: the three
            are three bills, not three settings of one thing, and a Codex run
            and a Claude run are started from different forms. The descriptions
            carry what differs between them — which of the three the extra cycle
            is priced — because what all three buy is in the footnote. */}
        <SettingRow
          htmlFor="sgclaude"
          edited={isEdited("secondGuessClaude")}
          label="Second guess on Claude Code runs"
          description="A Claude cycle reports what it cost, so this is the one of the three that adds a priced cycle"
        >
          <Switch
            id="sgclaude"
            checked={effective.secondGuessClaude}
            onChange={(v) => patch({ secondGuessClaude: v })}
          />
        </SettingRow>

        <SettingRow
          htmlFor="sgcodex"
          edited={isEdited("secondGuessCodex")}
          label="Second guess on Codex runs"
          description="A Codex cycle is billed on the operator&rsquo;s Codex plan and this app cannot price it, so the extra cycle&rsquo;s cost is unknown here rather than zero"
        >
          <Switch
            id="sgcodex"
            checked={effective.secondGuessCodex}
            onChange={(v) => patch({ secondGuessCodex: v })}
          />
        </SettingRow>

        <SettingRow
          htmlFor="sglocal"
          edited={isEdited("secondGuessLocal")}
          label="Second guess on local model runs"
          description="A local cycle is kept out of every meter, so this app cannot price the extra cycle"
        >
          <Switch
            id="sglocal"
            checked={effective.secondGuessLocal}
            onChange={(v) => patch({ secondGuessLocal: v })}
          />
        </SettingRow>
      </ListGroup>

      {/* Beside the toggles and not in PromptsSection, for the reason this card
          exists. `donePushbackPrompt` is its near neighbour — both are sent
          after a DONE, and a run set to carry on after DONE takes that one
          instead of this — so the hint says which is which. */}
      <PromptFold
        label="Second-guess prompt"
        id="sgprompt"
        edited={isEdited("secondGuessPrompt")}
        count={movedCount(["secondGuessPrompt"])}
        defaultOpen={openAtLoad(["secondGuessPrompt"])}
        className="min-h-[130px]"
        value={effective.secondGuessPrompt}
        onChange={(v) => patch({ secondGuessPrompt: v })}
        reset={{
          value: DEFAULT_SECOND_GUESS_PROMPT,
          onReset: () => patch({ secondGuessPrompt: DEFAULT_SECOND_GUESS_PROMPT }),
        }}
        hint={
          <>
            Sent to the extra cycle above. It must name <span className="mono">DONE</span> as
            the answer when the look finds nothing, or the run never ends
          </>
        }
      />
    </Section>
  );
}
