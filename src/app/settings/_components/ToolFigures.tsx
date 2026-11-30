"use client";

import { useState } from "react";
import Link from "next/link";
import type { StackRequestDTO, ToolInventoryDTO, ToolRowDTO, ToolStateDTO } from "@/lib/apiTypes";
import { actionFailureMessage, jsonRequest } from "@/lib/jsonRequest";
import { toolCount } from "@/lib/mcpStatus";
import { type BadgeTone } from "@/lib/format";
import { Badge } from "@/components/ui/Badge";
import { Empty } from "@/components/ui/Card";
import { ListGroup, ListRow } from "@/components/ui/List";
import { Notice } from "@/components/ui/Notice";
import { StackRequestDetail } from "@/components/StackRequestDetail";
import { ago } from "./text";

/**
 * What an agent on this install can actually run.
 *
 * Seven readings and not a switch, which is `SandboxRow`'s argument one subject
 * over: three of the seven — `broken`, `failing`, `shadowed` — are the ways an
 * install lies about itself, because in every one of them the install step
 * reported success. `danger` is reserved for the two where an agent is certain
 * to call something that is not on disk, for the same reason `SandboxRow`
 * reserves it for `empty`; a tool that is shadowed or returning errors is
 * expensive and it is not absent.
 *
 * The sentence beside each badge is the server's. A second copy written here is
 * a second thing to keep honest, and this one has to name what was counted and
 * over what window — a count cannot tell a missing binary from a tool that ran
 * and did not like its arguments.
 */
const TOOL_TONE: Record<ToolStateDTO, BadgeTone> = {
  installed: "ok",
  unverified: "neutral",
  shadowed: "warn",
  failing: "warn",
  broken: "danger",
  failed: "danger",
  unknown: "neutral",
};

const TOOL_WORD: Record<ToolStateDTO, string> = {
  installed: "installed",
  unverified: "unverified",
  shadowed: "shadowed",
  failing: "failing",
  broken: "broken",
  failed: "failed",
  unknown: "unknown",
};

const TOOL_GROUP: Record<ToolRowDTO["source"], { label: string; footnote: string }> = {
  python: {
    label: "Python tools",
    footnote:
      "From UF_PY_TOOLS in your .env, installed at boot. A plugin hook whose command is missing exits 0 having done nothing",
  },
  "gh-extension": {
    label: "gh extensions",
    footnote:
      "From UF_GH_EXTENSIONS in your .env, installed at boot. A moved @tag is not reinstalled, so a bumped pin beside an unchanged binary is expected",
  },
  stack: {
    label: "Stacks",
    footnote:
      "From the stacks directory beside your docker-compose.yml, one folder per stack holding a stack.json, and one row per binary it links. Add or remove a folder and restart; open a stack for what its install said",
  },
};

function ToolRow({ tool }: { tool: ToolRowDTO }) {
  const pinned = tool.installedPin && tool.installedPin !== tool.pin;
  return (
    <ListRow
      label={
        // Only a stack has anywhere to go: the two `.env` lists have no receipt
        // behind them and never will, so a link on one of those rows would lead
        // to a page that could only repeat the row.
        tool.source === "stack" ? (
          <Link className="font-mono text-xs" href={`/settings/stacks/${encodeURIComponent(tool.spec)}`}>
            {tool.spec}
          </Link>
        ) : (
          <span className="font-mono text-xs">{tool.spec}</span>
        )
      }
      description={
        <>
          <span className="block">{tool.detail}</span>
          {tool.command && (
            <span className="block font-mono text-2xs text-ink-muted">
              {tool.command}
              {pinned ? ` — declared ${tool.pin ?? "unpinned"}, installed ${tool.installedPin}` : ""}
            </span>
          )}
        </>
      }
    >
      <Badge tone={TOOL_TONE[tool.state]}>{TOOL_WORD[tool.state]}</Badge>
    </ListRow>
  );
}

/**
 * What runs have asked for and nobody has answered.
 *
 * First in the section because it is the only thing in it that needs doing.
 * It stays mounted when the list empties, so the note a Decline leaves is
 * still there once the re-read has taken the request it was about away.
 */
function StackRequestGroup({
  requests,
  onAnswered,
}: {
  requests: StackRequestDTO[];
  /** Re-reads the inventory, so an answered request leaves the list. */
  onAnswered: () => Promise<void>;
}) {
  const [declining, setDeclining] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function decline(id: string) {
    setNote(null);
    setError(null);
    setDeclining(id);
    const res = await jsonRequest<{ declined?: boolean }>(
      `/api/stack-requests/${encodeURIComponent(id)}/decline`,
      { method: "POST" },
    );
    if (!res.ok) {
      setDeclining(null);
      setError(actionFailureMessage(res, "Could not decline that stack."));
      return;
    }
    // `declined: false` is a 200: it was answered first, from here or from a
    // run's page, and the re-read below is what takes it off the list.
    setNote(
      res.data.declined
        ? "Declined — every run waiting on it rejoins the queue and is told to carry on without it."
        : "That request was already answered.",
    );
    await onAnswered();
    setDeclining(null);
  }
  if (requests.length === 0 && note === null && error === null) return null;
  return (
    <div className="mb-4">
      {requests.length > 0 && (
        <ListGroup
          label="Asked for by runs"
          footnote="Nothing here installs anything: a stack is installed by putting its stack.json under ./stacks and restarting the container"
        >
          {requests.map((request) => (
            // Not a `ListRow`: a request is a block of prose and a draft, with
            // no right edge for a control to align against.
            <div key={request.id} className="px-3.5 py-3">
              <StackRequestDetail
                request={request}
                declining={declining === request.id}
                onDecline={() => void decline(request.id)}
              />
            </div>
          ))}
        </ListGroup>
      )}
      <div aria-live="polite">
        {note && <p className="mt-1.5 px-1 text-xs text-accent">{note}</p>}
        {error && (
          <Notice tone="danger" className="mt-2">
            {error}
          </Notice>
        )}
      </div>
    </div>
  );
}

export function ToolFigures({
  report,
  error,
  onAnswered,
}: {
  report: ToolInventoryDTO | null;
  error: string | null;
  onAnswered: () => Promise<void>;
}) {
  if (error !== null) {
    return (
      <Notice tone="danger">
        <strong>The tool inventory could not be read.</strong> {error}
      </Notice>
    );
  }
  if (!report) return <Empty>Reading what is installed…</Empty>;
  const sources: ToolRowDTO["source"][] = ["python", "gh-extension", "stack"];
  const groups = sources
    .map((source) => ({ source, tools: report.tools.filter((t) => t.source === source) }))
    .filter((group) => group.tools.length > 0);
  return (
    <>
      <StackRequestGroup requests={report.stackRequests} onAnswered={onAnswered} />
      {report.problems.length > 0 && (
        <Notice tone="warn" className="mb-4">
          <ul className="list-disc pl-4">
            {report.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </Notice>
      )}
      {groups.length === 0 && report.unclaimed.length === 0 ? (
        <Empty>
          No tools declared. List one requirement or <code>owner/repo</code> per entry
          in <code>UF_PY_TOOLS</code> or <code>UF_GH_EXTENSIONS</code> in your{" "}
          <code>.env</code>, or add a folder under <code>stacks/</code> beside your{" "}
          <code>docker-compose.yml</code>; all three install on the next{" "}
          <code>docker compose up</code>.
        </Empty>
      ) : (
        groups.map((group, i) => (
          <ListGroup
            key={group.source}
            className={i === 0 ? "" : "mt-4"}
            label={TOOL_GROUP[group.source].label}
            footnote={TOOL_GROUP[group.source].footnote}
          >
            {group.tools.map((tool) => (
              <ToolRow key={`${tool.source}:${tool.spec}:${tool.command ?? ""}`} tool={tool} />
            ))}
          </ListGroup>
        ))
      )}
      {report.unclaimed.length > 0 && (
        <ListGroup
          className="mt-4"
          label="Claimed by no entry"
          footnote="Usually installed by hand, or a Python package whose console script has another name. They outlive every restart and go only with docker compose down -v"
        >
          {report.unclaimed.map((name) => (
            <ListRow key={name} label={<span className="font-mono text-xs">{name}</span>}>
              <Badge tone="neutral">unclaimed</Badge>
            </ListRow>
          ))}
        </ListGroup>
      )}
    </>
  );
}
