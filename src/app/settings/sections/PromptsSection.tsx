"use client";

import type { SettingsDTO } from "@/lib/apiTypes";
import { PromptFold, Section } from "../_components/FormPrimitives";

export function PromptsSection({ effective, patch, isEdited, movedCount, openAtLoad }: {
  effective: SettingsDTO;
  patch: (p: Partial<SettingsDTO>) => void;
  isEdited: (p: string) => boolean;
  movedCount: (paths: readonly string[]) => number | undefined;
  openAtLoad: (paths: readonly string[]) => boolean;
}) {
  return (
    <Section
      id="prompts"
      title="Prompts"
      lede="Emptying one keeps the stored text rather than clearing it."
    >
      <PromptFold
        label="Continuation prompt"
        id="cont"
        edited={isEdited("continuationPrompt")}
        count={movedCount(["continuationPrompt"])}
        defaultOpen={openAtLoad(["continuationPrompt"])}
        className="min-h-[130px]"
        value={effective.continuationPrompt}
        onChange={(v) => patch({ continuationPrompt: v })}
        hint={
          <>
            Sent at the start of every work cycle after the first. The run ends
            when the reply contains <span className="mono">DONE</span> on its
            own line, so keep that instruction
          </>
        }
      />

      <PromptFold
        label="Carry-on prompt"
        id="pushback"
        edited={isEdited("donePushbackPrompt")}
        count={movedCount(["donePushbackPrompt"])}
        defaultOpen={openAtLoad(["donePushbackPrompt"])}
        className="min-h-[130px]"
        value={effective.donePushbackPrompt}
        onChange={(v) => patch({ donePushbackPrompt: v })}
        hint={
          <>
            Sent when the agent reports <span className="mono">DONE</span> on a
            run set to carry on. It must not be the continuation prompt, which
            asks for <span className="mono">DONE</span> — that buys an immediate
            second one and a billed spin
          </>
        }
      />

      <PromptFold
        label="Isolated-run preamble"
        id="isopre"
        edited={isEdited("isolationPreamble")}
        count={movedCount(["isolationPreamble"])}
        defaultOpen={openAtLoad(["isolationPreamble"])}
        className="min-h-[110px]"
        value={effective.isolationPreamble}
        onChange={(v) => patch({ isolationPreamble: v })}
        hint={
          <>
            Prepended to the first prompt of an isolated run. Keep the
            instruction to commit: a worktree holds committed work only, so
            anything left uncommitted never reaches your branch
          </>
        }
      />

      <PromptFold
        label="Continued-branch preamble"
        id="contwork"
        edited={isEdited("continuedWorkPrompt")}
        count={movedCount(["continuedWorkPrompt"])}
        defaultOpen={openAtLoad(["continuedWorkPrompt"])}
        className="min-h-[110px]"
        value={effective.continuedWorkPrompt}
        onChange={(v) => patch({ continuedWorkPrompt: v })}
        hint={
          <>
            Sent when a run picks up the previous run&rsquo;s branch. The
            branch, that run and how to read it are added around this, so write
            only what to <em>do</em> with it
          </>
        }
      />
    </Section>
  );
}
