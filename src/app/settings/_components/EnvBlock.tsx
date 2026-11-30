"use client";

import { useState, type ReactNode } from "react";
import type { SandboxDTO, SandboxStateDTO } from "@/lib/apiTypes";
import { type BadgeTone } from "@/lib/format";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { githubScopeNote } from "./text";
import { ClaudeAccount } from "./ClaudeAccount";
import { CodexAccount } from "./CodexAccount";
import { LocalModelAccount } from "./LocalModelAccount";

/**
 * What confines a tool call, in the manner of the two rows above it: presence
 * rather than content, and the one fact that changes what an agent can reach.
 *
 * Four readings and not a switch, because two of them are the ways a sandbox
 * lies about itself. `empty` is the loudest of the four and is the only one
 * drawn as a fault: a policy switched on that names nothing runs every command
 * unwrapped, so it is an install that believes it is confined and is not.
 * `unknown` is a policy file this app could not read, and it is deliberately
 * neutral rather than reassuring — the same call the meters make against a
 * window with no figure in it, where a confident zero is the failure.
 *
 * The sentence is the server's, not this page's. It is the same one the boot
 * line prints, and a second copy written here is a second thing to keep honest.
 *
 * `failureNote` is the second sentence and the reason this row is not a switch
 * either: a policy can be `on`, correct and unreachable at the same time, and
 * for three weeks this install was exactly that — bubblewrap exiting before it
 * execed anything, 714 tool calls that did nothing, and a row here that said
 * `on` because the file it reads did say so. The note is drawn whenever the
 * detector has fired in the last day and it moves the badge to `warn`, because
 * an operator who reads one word off this row has to read the word that is
 * true *today*. `danger` stays reserved for `empty`, which is the state where
 * commands really do run unwrapped; a sandbox that stops work is expensive but
 * it is not that. The words are the server's for the reason above.
 */
export function SandboxRow({ sandbox }: { sandbox: unknown }) {
  const read =
    typeof sandbox === "object" && sandbox !== null
      ? (sandbox as Partial<SandboxDTO>)
      : null;
  // A payload with no sandbox key at all is a server older than this row, and
  // saying nothing beats inventing a reading for it.
  if (!read?.state) return null;

  const state = read.state;
  const TONE: Record<SandboxStateDTO, BadgeTone> = {
    none: "warn",
    on: "ok",
    empty: "danger",
    unknown: "neutral",
  };
  const WORD: Record<SandboxStateDTO, string> = {
    none: "none",
    on: "on",
    empty: "enabled but empty",
    unknown: "unknown",
  };

  const failureNote = typeof read.failureNote === "string" ? read.failureNote : null;

  return (
    <EnvRow label="Sandbox">
      <Badge tone={failureNote ? "warn" : TONE[state]}>{WORD[state]}</Badge>{" "}
      <span>{read.detail}</span>
      {failureNote ? (
        // Its own block rather than another clause on the sentence above: the
        // two disagree, and an operator has to be able to see that they do.
        <span className="mt-1 block text-warn">{failureNote}</span>
      ) : null}
    </EnvRow>
  );
}

/** One `label: value` line in the environment summary under the title. */
export function EnvRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    // The pair stacks below the breakpoint. 96px of label off a 358px pane
    // leaves the value 254px, which is where the two account rows put each of
    // their buttons on a line of its own and a mount path came out four lines
    // deep; the label above buys the value the whole pane. The 2px gap is
    // narrower than the 6px between rows, so a stacked pair still reads as one.
    <div className="flex max-md:flex-col gap-2 max-md:gap-0.5">
      <dt className="w-24 max-md:w-auto shrink-0 text-ink-faint">{label}</dt>
      {/* `overflow-wrap: anywhere` and neither `break-all` nor `break-words`.
          These values are operator paths, and a path is one unbreakable token,
          so the cell has to be able to break inside one. `break-word` does not
          do it where it counts: it lets a box break such a token only once it
          already has a width, and leaves the *min-content* contribution at the
          whole string, so the grid column above still sized itself to the path
          and the pair measured 433px in a 358px `dl` (against a `DATA_DIR`
          under `/private/var/…`; the container's own `/data` is short enough
          to have hidden it). `break-all` fixed that and broke the other half
          of the cell: the status prose that shares it ("a sandbox that cannot
          start stops the CLI") wrapped at whatever character fit, mid-word,
          because it breaks every line at the last character that fits.
          `anywhere` counts in min-content like `break-all` does, but a break
          inside a token is taken only when the token cannot fit a line of its
          own; `word-break: normal` hands prose its word boundaries back. */}
      <dd className="min-w-0 text-ink-muted [word-break:normal] [overflow-wrap:anywhere]">
        {children}
      </dd>
    </div>
  );
}

/** One `label: value` line in the environment summary under the title. */
/**
 * The one way to end a session from inside the app.
 *
 * It exists because a session now *is* something: the cookie used to be
 * `UF_AUTH_TOKEN` itself, so there was nothing to end short of changing the
 * environment and restarting the container — which kills every run in flight.
 * "All" is here rather than only "this browser" because the browser that needs
 * signing out is usually not this one.
 *
 * The line under the buttons is the correction, not decoration. This used to
 * say the case it was for was "a cookie that got out", which is the one case it
 * cannot answer: the edge gate cannot read a revocation, so a *captured* cookie
 * stays valid until its own signed expiry however many times this is pressed —
 * `sessionToken.ts` states the limitation. A control that quietly overstated
 * what it did was worse than one that does less, because the operator would
 * stop looking after pressing it.
 */
function SignOut({ sessions }: { sessions: number }) {
  const [busy, setBusy] = useState(false);

  async function signOut(all: boolean) {
    setBusy(true);
    try {
      await fetch("/api/logout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ all }),
      });
    } finally {
      // Whatever happened, the credential this page was loaded with may no
      // longer be good, and the gate is the authority on that.
      window.location.href = "/login";
    }
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Badge tone="ok">{sessions === 1 ? "1 session" : `${sessions} sessions`}</Badge>
      <Button variant="secondary" busy={busy} onClick={() => void signOut(false)}>
        Sign out
      </Button>
      <Button variant="secondary" busy={busy} onClick={() => void signOut(true)}>
        Sign out everywhere
      </Button>
      <span className="block w-full text-2xs text-ink-muted">
        A cookie already copied elsewhere keeps working until it expires, within
        24 hours of the sign-in that issued it
      </span>
    </span>
  );
}

/**
 * Failed sign-ins, and the row is absent while there have been none.
 *
 * It is here because the limiter's record has to be readable by a person: a
 * burst against the one unauthenticated route in this app used to leave no
 * trace at all — no counter, no log line, nothing to find afterwards. A row
 * that said "0" every day is a row nobody would still be reading on the day it
 * said something else.
 */
function FailedSignIns({ summary }: { summary: unknown }) {
  if (typeof summary !== "object" || summary === null) return null;
  const s = summary as {
    failures?: number;
    firstAt?: number | null;
    lastAt?: number | null;
    lockedSources?: number;
    lockedGlobally?: boolean;
  };
  const failures = Number(s.failures ?? 0);
  if (failures === 0) return null;

  const when = (t: number | null | undefined) =>
    typeof t === "number" ? new Date(t).toLocaleString() : "—";

  return (
    <EnvRow label="Failed sign-ins">
      <Badge tone={s.lockedGlobally ? "danger" : "warn"}>{failures}</Badge>{" "}
      <span>
        {when(s.firstAt)} → {when(s.lastAt)}
        {Number(s.lockedSources ?? 0) > 0 &&
          ` · ${s.lockedSources} source(s) locked out`}
        {s.lockedGlobally && " · sign-in locked install-wide"}
      </span>
    </EnvRow>
  );
}

export function EnvBlock({ env }: { env: Record<string, unknown> }) {
  const workspaceMounts = Array.isArray(env.workspaceMounts)
    ? (env.workspaceMounts as Array<{ id: string; label: string; path: string }>)
    : [];

  return (
    <>
      {/* Presence, never content: the API answers with booleans for the admin
          key and the GitHub token, and nothing here asks for the values.

          The measure is stated per *column* rather than for the box: 70ch is
          one readable line, and at `sm` this is two columns each carrying a
          96px label beside its value, so the same figure left 152px for the
          value and broke "the API / account page stays / empty" over three
          lines with 1700px of empty pane beside it. */}
      <dl className="mb-5 grid max-w-[70ch] gap-x-8 gap-y-1.5 text-xs sm:max-w-[104ch] sm:grid-cols-2">
        <EnvRow label="Transcripts">
          <span className="mono">{String(env.claudeHome ?? "—")}</span>
        </EnvRow>
        <EnvRow label="Workspaces">
          {workspaceMounts.length === 0 ? (
            <span className="mono">{String(env.workspaceRoot ?? "—")}</span>
          ) : (
            workspaceMounts.map((m, i) => (
              <span key={m.id}>
                {i > 0 && <span aria-hidden> · </span>}
                {m.label} <span className="mono">{m.path}</span>
              </span>
            ))
          )}
        </EnvRow>
        <EnvRow label="Admin key">
          {env.adminKeyConfigured ? (
            <Badge tone="ok">configured</Badge>
          ) : (
            <>
              <Badge>not set</Badge>{" "}
              <span>the API account page stays empty</span>
            </>
          )}
        </EnvRow>
        <EnvRow label="GitHub token">
          {env.githubTokenConfigured ? (
            <>
              <Badge tone="ok">configured</Badge>{" "}
              {/* How wide it is, which is the fact that changes with the number
                  of repositories: one install-wide token authenticates an
                  unattended agent against every repository it reaches, not
                  only the one it was started in. */}
              <span>{githubScopeNote(env.githubTokens)}</span>
            </>
          ) : (
            <>
              <Badge tone="warn">not set</Badge>{" "}
              <span>runs cannot push or use gh</span>
            </>
          )}
        </EnvRow>
        <SandboxRow sandbox={env.sandbox} />
        <EnvRow label="Sign-in">
          {env.authEnabled ? (
            <SignOut sessions={Number(env.activeSessions ?? 0)} />
          ) : (
            <>
              <Badge tone="danger">no token</Badge>{" "}
              <span>every route is open</span>
            </>
          )}
        </EnvRow>
        <ClaudeAccount />
        <CodexAccount />
        <LocalModelAccount />
        <FailedSignIns summary={env.signIn} />
      </dl>
    </>
  );
}
