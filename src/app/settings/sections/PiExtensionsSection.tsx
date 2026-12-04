"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { PiExtensionsReportDTO } from "@/lib/apiTypes";
import { actionFailureMessage, jsonRequest } from "@/lib/jsonRequest";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Empty } from "@/components/ui/Card";
import { Switch } from "@/components/ui/Field";
import { ListGroup } from "@/components/ui/List";
import { Notice } from "@/components/ui/Notice";
import { Section, SettingRow } from "../_components/FormPrimitives";

/** What the empty state shows a stack author: placeholders, never a real package. */
const EXAMPLE_STACK = `{
  "schema": 1,
  "name": "example-pi-extension",
  "summary": "What it adds to local runs.",
  "install": [{ "kind": "npm-global", "spec": "example-pi-extension@1.0.0" }],
  "piExtensions": [
    { "path": "lib/node_modules/example-pi-extension", "tools": ["example_tool"] }
  ]
}`;

/**
 * The package's own name where npm put it, else the last segment: the absolute
 * path is the key, and it is drawn under the name for whoever needs it.
 */
function displayName(extensionPath: string): string {
  const afterModules = extensionPath.split("/node_modules/").pop() ?? extensionPath;
  return afterModules.includes("/") && !afterModules.startsWith("@")
    ? (afterModules.split("/").pop() ?? afterModules)
    : afterModules;
}

/**
 * Settings › Pi extensions. Reads and writes its own route, as Plugins does:
 * a switch is saved as it is pressed, so nothing here goes through the page's
 * form and Save never touches it. Read once and never polled — what it lists
 * changes only when the stacks are applied, which is at a restart.
 */
export function PiExtensionsSection() {
  const [report, setReport] = useState<PiExtensionsReportDTO | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const res = await jsonRequest<PiExtensionsReportDTO>("/api/pi-extensions");
      if (!alive) return;
      if (res.ok) setReport(res.data);
      else setError(actionFailureMessage(res, "The Pi extension list could not be read."));
    })();
    return () => {
      alive = false;
    };
  }, []);

  const toggle = useCallback(async (extensionPath: string, enabled: boolean) => {
    setBusy(extensionPath);
    const res = await jsonRequest<PiExtensionsReportDTO>("/api/pi-extensions", {
      method: "POST",
      body: { path: extensionPath, enabled },
    });
    setBusy(null);
    if (!res.ok) {
      // The refusal names the extension and the reason, which is what the
      // operator has to act on: a stack that has gone, or a tool two declare.
      setError(actionFailureMessage(res, `${enabled ? "Switching on" : "Switching off"} the extension failed.`));
      return;
    }
    setError(null);
    setReport(res.data);
  }, []);

  return (
    <Section
      id="pi-extensions"
      title="Pi extensions"
      lede="Extensions a stack installed, for local runs' work cycles. Switching one on reaches runs in flight at their next work cycle. Saved as you press it, not on Save."
    >
      {error && (
        <Notice tone="danger" className="mb-4">
          {error}
        </Notice>
      )}

      {report && report.problems.length > 0 && (
        <Notice tone="warn" className="mb-4">
          <ul className="list-disc space-y-1.5 pl-4">
            {report.problems.map(({ message, enabledPath }) => (
              <li key={message}>
                <span className="[overflow-wrap:anywhere]">{message}</span>
                {/* A switched-on extension with no row has no switch but this one. */}
                {enabledPath !== null && (
                  <Button
                    variant="secondary"
                    size="compact"
                    className="ml-2"
                    busy={busy === enabledPath}
                    onClick={() => void toggle(enabledPath, false)}
                  >
                    Switch off
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </Notice>
      )}

      {report === null && !error ? (
        <Empty>Reading the stack receipts…</Empty>
      ) : report && report.extensions.length === 0 ? (
        <Empty>
          <span className="block">
            No installed stack provides a Pi extension. A stack declares one in its{" "}
            <code>stack.json</code> under <code>./stacks</code> on the host, and the next restart
            installs it:
          </span>
          <pre className="mono mt-2 overflow-auto whitespace-pre-wrap break-words rounded-sm border border-line bg-inset p-2.5 text-left text-2xs leading-relaxed text-ink-muted">
            {EXAMPLE_STACK}
          </pre>
        </Empty>
      ) : (
        <ListGroup
          label="Installed by stacks"
          footnote="Loaded into local runs in Edit files and Anything, after this app's own extensions. An extension's code runs inside Pi with the reach a command has there, so Plan only and Ask first cycles load none. Switch on only what you would run yourself"
        >
          {report?.extensions.map((extension) => (
            <SettingRow
              key={extension.path}
              htmlFor={`pi-extension-${extension.path}`}
              label={
                <span className="flex flex-wrap items-baseline gap-x-2">
                  {displayName(extension.path)}
                  <Badge tone="neutral">{extension.stack}</Badge>
                </span>
              }
              description={
                <>
                  <span className="block">
                    {extension.tools.length === 0
                      ? "Registers no tools; it only hooks Pi's events."
                      : `Adds ${extension.tools.join(", ")} to the cycle's tools.`}
                  </span>
                  <span className="block font-mono text-2xs text-ink-muted [overflow-wrap:anywhere]">
                    {extension.path}
                  </span>
                  <Link href={`/settings/stacks/${encodeURIComponent(extension.stack)}`} className="text-2xs underline">
                    The stack's receipt
                  </Link>
                </>
              }
            >
              <Switch
                id={`pi-extension-${extension.path}`}
                checked={extension.enabled}
                disabled={busy === extension.path}
                onChange={(next) => void toggle(extension.path, next)}
              />
            </SettingRow>
          ))}
        </ListGroup>
      )}
    </Section>
  );
}
