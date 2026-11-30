"use client";

import { Section } from "../_components/FormPrimitives";
import type { ToolInventoryDTO } from "@/lib/apiTypes";
import { ToolFigures } from "../_components/ToolFigures";

export function ToolsSection({ tools, toolsError, onAnswered }: {
  tools: ToolInventoryDTO | null;
  toolsError: string | null;
  onAnswered: () => Promise<void>;
}) {
  return (
    <Section
      id="tools"
      title="Tools"
      lede={
        <>
          What agents can run beyond the image. <em>Installed</em> means
          declared, installed, on a run&rsquo;s PATH and actually invoked.
          {tools?.observedWindowDays != null && (
            <>
              {" "}
              Invocations are counted over the last {tools.observedWindowDays}{" "}
              days, and for a stack only since the boot that installed it.
            </>
          )}
        </>
      }
    >
      <ToolFigures report={tools} error={toolsError} onAnswered={onAnswered} />
    </Section>
  );
}
