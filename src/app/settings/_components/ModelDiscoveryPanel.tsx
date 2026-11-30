"use client";

import type { CodexModelDiscoveryDTO, ModelDiscoveryDTO } from "@/lib/apiTypes";
import { fmtRelative } from "@/lib/format";
import { Button } from "@/components/ui/Button";
import { Hint } from "@/components/ui/Hint";
import { Notice } from "@/components/ui/Notice";

const DISCOVERY_CREDENTIAL: Record<NonNullable<ModelDiscoveryDTO["credential"]>, string> = {
  api_key: "the API key",
  claude_code: "the Claude Code sign-in",
};

/**
 * What either list's discovery last did, in the one shape the panel reads.
 * `source` names what the listing was read with, or null when nothing has
 * succeeded.
 */
type DiscoveryStatusView = Pick<
  ModelDiscoveryDTO,
  "lastSuccessAt" | "listed" | "added" | "refused" | "error" | "errorAt"
> & { source: string | null };

export function claudeDiscoveryView(status: ModelDiscoveryDTO | null): DiscoveryStatusView | null {
  if (!status) return null;
  return {
    ...status,
    source: status.credential ? DISCOVERY_CREDENTIAL[status.credential] : null,
  };
}

export function codexDiscoveryView(status: CodexModelDiscoveryDTO | null): DiscoveryStatusView | null {
  if (!status) return null;
  return { ...status, source: status.lastSuccessAt ? "the Codex sign-in" : null };
}

/**
 * What model discovery last did, beside the list it writes to.
 *
 * A failure is a warning in words and never only a missing timestamp: the one
 * thing this must not look like is a check that has stopped working reading as
 * a list with nothing new on it. The button stands down while the list has
 * unsaved edits, because a check writes to the stored list and Save would then
 * put the edited copy — without what the check added — back over it.
 */
export function ModelDiscoveryPanel({
  status,
  error,
  busy,
  catalogueEdited,
  catalogueEmpty,
  onCheck,
}: {
  status: DiscoveryStatusView | null;
  error: string | null;
  busy: boolean;
  catalogueEdited: boolean;
  catalogueEmpty: boolean;
  onCheck: () => void;
}) {
  // Only this page's own press. A check already in flight elsewhere is shared
  // by a press rather than doubled, so there is nothing to wait out first.
  const checking = busy;
  const success =
    status?.lastSuccessAt && status.source
      ? {
          age: fmtRelative(Date.parse(status.lastSuccessAt)),
          credential: status.source,
          listed: status.listed ?? 0,
          added: status.added,
        }
      : null;
  return (
    <div className="mb-3">
      {error !== null && (
        <Notice tone="danger" live>
          {error}
        </Notice>
      )}
      {status?.error && (
        <Notice tone="warn">
          <strong>
            The last check failed
            {status.errorAt ? ` ${fmtRelative(Date.parse(status.errorAt))}` : ""}.
          </strong>{" "}
          {status.error.replace(/\.$/, "")}. Nothing on the list changed.
        </Notice>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button
          variant="secondary"
          onClick={onCheck}
          disabled={checking || catalogueEdited}
        >
          {checking ? "Checking…" : "Check for models"}
        </Button>
        <span className="text-xs text-ink-faint">
          {success
            ? `Listed ${success.listed} ${success.listed === 1 ? "model" : "models"} ${success.age} with ${success.credential}, ${
                success.added.length === 0
                  ? "nothing new"
                  : `added ${success.added.length}: ${success.added.join(", ")}`
              }`
            : status
              ? "No check has succeeded yet"
              : "Reading the last check…"}
        </span>
      </div>
      {catalogueEdited && <Hint>Save or discard the list first</Hint>}
      {catalogueEmpty && <Hint>Nothing is added while the list is empty</Hint>}
      {status && status.refused.length > 0 && (
        <Hint tone="warn">
          Refused {status.refused.length === 1 ? "an id" : `${status.refused.length} ids`}{" "}
          that {status.refused.length === 1 ? "is" : "are"} not shaped like a model id:{" "}
          <span className="mono">{status.refused.join(", ")}</span>
        </Hint>
      )}
    </div>
  );
}
