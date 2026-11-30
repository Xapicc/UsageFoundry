"use client";

import Link from "next/link";
import type { PluginDTO, PluginsReportDTO } from "@/lib/apiTypes";
import { toolCount } from "@/lib/mcpStatus";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { ListGroup, ListRow } from "@/components/ui/List";
import { Notice } from "@/components/ui/Notice";
import { Switch } from "@/components/ui/Field";
import { Toned } from "@/components/ui/Toned";
import { Empty } from "@/components/ui/Card";
import { Section, SettingRow } from "../_components/FormPrimitives";
import { ago } from "../_components/text";

/**
 * What an enabled plugin's MCP servers did in the newest work cycle that loaded
 * it. Switched on is not the same as started: the CLI can fail to start a
 * plugin's server, or start one that lists no tools, and says so only in that
 * cycle's `system:init`.
 */
function PluginMcpStatus({ plugin }: { plugin: PluginDTO }) {
  if (!plugin.components.includes("mcp")) return null;
  if (!plugin.mcp) {
    return plugin.enabled ? (
      <span className="block">No recent work cycle has loaded it yet.</span>
    ) : null;
  }
  const { servers, ts, runId } = plugin.mcp;
  const prefix = `plugin:${plugin.name}:`;
  const tone = servers.some((s) => s.status !== "connected")
    ? "danger"
    : servers.some((s) => s.tools === 0)
      ? "warn"
      : "neutral";
  const said =
    servers.length === 0
      ? "no MCP server started"
      : servers
          .map((s) => {
            const name = s.name.startsWith(prefix) ? s.name.slice(prefix.length) : s.name;
            return s.status === "connected" ? `${name} connected, ${toolCount(s.tools)}` : `${name} ${s.status}`;
          })
          .join("; ");
  return (
    <span className="block">
      <Toned tone={tone}>{said}</Toned> in the newest cycle that loaded it, {ago(ts)} (
      <Link href={`/runs/${runId}`} className="underline">
        run {runId.slice(0, 8)}
      </Link>
      ).
    </span>
  );
}
export function PluginsSection({ plugins, pluginsError, pluginBusy, onToggle }: {
  plugins: PluginsReportDTO | null;
  pluginsError: string | null;
  pluginBusy: string | null;
  onToggle: (path: string, enabled: boolean) => void;
}) {
  return (
    <Section
      id="plugins"
      title="Plugins"
      lede="Switching one on adds it to every work cycle from the next one, including runs already in flight. Saved as you press it, not on Save."
    >
      {pluginsError && (
        <Notice tone="danger" className="mb-4">
          {pluginsError}
        </Notice>
      )}

      {plugins && plugins.problems.length > 0 && (
        <Notice tone="warn" className="mb-4">
          <ul className="list-disc space-y-1.5 pl-4">
            {plugins.problems.map(({ message, enabledPath }) => (
              <li key={message}>
                {/* `anywhere` rather than `break-all`: a
                    message is prose around a path, and `break-all` splits
                    the prose mid-word too. `anywhere` still counts the
                    path's break points in the min-content width, which is
                    the half `break-words` misses. */}
                <span className="[overflow-wrap:anywhere]">{message}</span>
                {/* An enabled plugin the list cannot show has no row, so
                    without this it has no switch at all. */}
                {enabledPath !== null && (
                  <Button
                    variant="secondary"
                    size="compact"
                    className="ml-2"
                    busy={pluginBusy === enabledPath}
                    onClick={() => void onToggle(enabledPath, false)}
                  >
                    Switch off
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </Notice>
      )}

      {plugins === null && !pluginsError ? (
        <Empty>Looking for plugins in the mounted folders…</Empty>
      ) : plugins && plugins.plugins.length === 0 ? (
        <Empty>
          No plugins in the mounted folders. Any directory holding a{" "}
          <code>.claude-plugin/plugin.json</code> is one.
        </Empty>
      ) : (
        <ListGroup
          label="Found in your mounts"
          footnote="A plugin's hooks run inside the container with the same access an agent has. Enable ones you would run yourself"
        >
          {plugins?.plugins.map((p) => (
            <SettingRow
              key={p.path}
              htmlFor={`plugin-${p.path}`}
              label={
                <span className="flex flex-wrap items-baseline gap-x-2">
                  {p.name}
                  {p.version && <Badge tone="neutral">{p.version}</Badge>}
                  {p.components.map((c) => (
                    <Badge key={c} tone="neutral">
                      {c}
                    </Badge>
                  ))}
                </span>
              }
              description={
                <>
                  {p.description && <span className="block">{p.description}</span>}
                  <span className="block font-mono text-2xs text-ink-muted">
                    {p.mountLabel} / {p.relPath}
                  </span>
                  <PluginMcpStatus plugin={p} />
                </>
              }
            >
              <Switch
                id={`plugin-${p.path}`}
                checked={p.enabled}
                disabled={pluginBusy === p.path}
                onChange={(v) => void onToggle(p.path, v)}
              />
            </SettingRow>
          ))}
        </ListGroup>
      )}
    </Section>
  );
}
