"use client";

import { useCallback, useEffect, useState } from "react";
import type { ClaudeAuthChangeDTO, ClaudeAuthStateDTO } from "@/lib/apiTypes";
import { actionFailureMessage, jsonRequest } from "@/lib/jsonRequest";
import { loginExpiry, loginExpiryText } from "@/lib/loginExpiry";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Field, Input } from "@/components/ui/Field";
import { Sheet } from "@/components/ui/Sheet";
import { EnvRow } from "./EnvBlock";

/**
 * The container's own Claude Code login, and the two buttons that move it.
 *
 * This is the step every install has to take before a single run can work, and
 * until now the only way to take it was `docker compose exec -it usagefoundry
 * claude` and `/login` — a terminal on the host, for an app whose whole point
 * is not needing one. Signing *out* had no procedure at all short of deleting a
 * file inside the mounted directory.
 *
 * It sits beside "Sign-in" rather than replacing it because the two are
 * different credentials that fail in different directions: that row is this
 * app's own session, and losing it locks you out of the page. This one is the
 * account the agents bill against, and losing it leaves the page working
 * perfectly while every run ends on `Not logged in`.
 *
 * The pending sign-in is server state, not component state — the child holding
 * the PKCE verifier outlives this tab. That is why a reload offers to *finish*
 * a sign-in rather than silently starting a second one whose link would
 * invalidate the code already sitting in somebody's clipboard.
 */
export function ClaudeAccount() {
  const [state, setState] = useState<ClaudeAuthStateDTO | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  /**
   * The link being shown, and the sign-in it belongs to, which a code from it
   * is sent beside. Non-null is the sign-in sheet being open.
   */
  const [link, setLink] = useState<{ url: string; loginId: string } | null>(
    null,
  );
  const [code, setCode] = useState("");
  const [confirmOut, setConfirmOut] = useState(false);
  const [busy, setBusy] = useState(false);
  const [flowError, setFlowError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await jsonRequest<ClaudeAuthStateDTO>("/api/claude-auth");
    if (!res.ok) {
      setLoadError(
        actionFailureMessage(res, "Could not read the Claude sign-in."),
      );
      return;
    }
    setLoadError(null);
    setState(res.data);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function begin() {
    setBusy(true);
    setFlowError(null);
    const res = await jsonRequest<{ url: string; loginId: string }>(
      "/api/claude-auth/login",
      { method: "POST", body: {} },
    );
    setBusy(false);
    if (!res.ok) {
      setLoadError(actionFailureMessage(res, "Could not start the sign-in."));
      return;
    }
    setCode("");
    setLink(res.data);
  }

  async function finish() {
    setBusy(true);
    setFlowError(null);
    const res = await jsonRequest<ClaudeAuthChangeDTO>(
      "/api/claude-auth/login/code",
      { method: "POST", body: { code, loginId: link?.loginId } },
    );
    if (res.ok) {
      setBusy(false);
      setLink(null);
      setCode("");
      // `error` set is a credential written that no status read could confirm,
      // shown where an unreadable status is rather than as a failed sign-in.
      setState({ ...res.data, pending: null });
      return;
    }

    // A refused code leaves two very different situations, and the difference
    // decides whether this sheet should stay open: the CLI rejects a truncated
    // paste locally and keeps the same prompt — and the same link — alive,
    // whereas a spent or expired one ends the child. Re-reading the server's
    // own state is what tells them apart; inferring it from the message would
    // put the operator in front of a dead link that still looks usable.
    const message = actionFailureMessage(res, "That code was not accepted.");
    const fresh = await jsonRequest<ClaudeAuthStateDTO>("/api/claude-auth");
    setBusy(false);
    if (fresh.ok) {
      setState(fresh.data);
      const live = fresh.data.pending;
      if (!live) {
        setLink(null);
        setCode("");
        setLoadError(message);
        return;
      }
      // The code was from a link a newer start replaced, and was refused before
      // any child read it. The sheet moves to the link that can still redeem one.
      if (live.loginId !== link?.loginId) {
        setLink({ url: live.url, loginId: live.loginId });
        setCode("");
      }
    }
    setFlowError(message);
  }

  /** Closing the sheet abandons the child too, or it waits ten minutes alone. */
  async function abandon() {
    setLink(null);
    setCode("");
    setFlowError(null);
    await jsonRequest("/api/claude-auth/login", { method: "DELETE" });
    void load();
  }

  async function out() {
    setBusy(true);
    const res = await jsonRequest<ClaudeAuthChangeDTO>(
      "/api/claude-auth/logout",
      { method: "POST", body: {} },
    );
    setBusy(false);
    setConfirmOut(false);
    if (!res.ok) {
      setLoadError(actionFailureMessage(res, "Could not sign out."));
      return;
    }
    setState({ ...res.data, pending: null });
  }

  const auth = state?.auth ?? null;
  const pending = state?.pending ?? null;
  const expiry = loginExpiry(auth?.loginExpiresAt ?? null, Date.now());

  return (
    <EnvRow label="Claude account">
      {state === null && loadError === null ? (
        <span>reading…</span>
      ) : loadError ? (
        <>
          <Badge tone="danger">unavailable</Badge> <span>{loadError}</span>{" "}
          <Button variant="secondary" onClick={() => void load()}>
            Retry
          </Button>
        </>
      ) : auth === null ? (
        // The CLI answered something we cannot read. Distinct from signed
        // out, and not fixed by signing in — so no Sign in button here.
        <>
          <Badge tone="danger">unreadable</Badge>{" "}
          <span>{state?.error ?? "the CLI did not answer"}</span>
        </>
      ) : (
        <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1.5">
          {auth.loggedIn ? (
            <>
              <Badge tone="ok">signed in</Badge>
              <span>
                {[auth.email, auth.organization, auth.plan]
                  .filter(Boolean)
                  .join(" · ") || auth.method || "no identity reported"}
              </span>
              {/* Nothing when the CLI reports no date, which is every
                  credential but a stored claude.ai login and is not a fault.
                  A badge from ten days out because this is the date after
                  which every run stops authenticating, with nobody looking. */}
              {expiry &&
                (expiry.state === "ok" ? (
                  <span>sign-in {loginExpiryText(expiry)}</span>
                ) : (
                  <Badge tone={expiry.state === "ended" ? "danger" : "warn"}>
                    sign-in {loginExpiryText(expiry)}
                  </Badge>
                ))}
            </>
          ) : (
            <>
              <Badge tone="danger">signed out</Badge>
              <span>runs fail until this is signed in</span>
            </>
          )}
          {/* Stated wherever it is true, because it silently outranks
              everything to its left: with a key set, that key is what a work
              cycle bills, and the subscription beside it is decoration. */}
          {auth.apiKeySource && (
            <>
              <Badge tone="warn">{auth.apiKeySource}</Badge>
              <span>this key is what runs bill, not the subscription</span>
            </>
          )}
          {pending ? (
            <Button
              variant="secondary"
              onClick={() => {
                setFlowError(null);
                setCode("");
                setLink({ url: pending.url, loginId: pending.loginId });
              }}
            >
              Finish sign-in
            </Button>
          ) : auth.loggedIn ? (
            <Button variant="secondary" onClick={() => setConfirmOut(true)}>
              Sign out
            </Button>
          ) : (
            <Button variant="secondary" busy={busy} onClick={() => void begin()}>
              Sign in
            </Button>
          )}
        </span>
      )}

      {/* Inside the row rather than beside it. `EnvRow` renders a `<dd>`, which
          takes flow content and so takes a `<dialog>`; as siblings these two
          would be direct children of the `<dl>` above, which may hold only
          `dt`, `dd` and `div`. Nothing moves visually — a closed `<dialog>` is
          `display: none` and an open one is in the top layer — which is exactly
          why the wrong version would never have announced itself. */}
      <Sheet
        open={link !== null}
        onDismiss={() => void abandon()}
        title="Sign in to Claude"
        confirmLabel="Finish"
        confirmDisabled={code.trim() === ""}
        busy={busy}
        onConfirm={() => void finish()}
      >
        <p>
          Open this page, approve access, then paste the code it gives you
          back. The link works from any device.
        </p>
        <p className="mt-3">
          <a href={link?.url ?? "#"} target="_blank" rel="noopener noreferrer">
            Open the Anthropic sign-in page
          </a>
        </p>
        {/* The full URL as text as well as a link: the browser showing this
            page is often not the one signed in to Anthropic, and on a remote
            container it may not be able to reach the page at all. */}
        <p className="mono mt-2 break-all text-xs text-ink-faint">{link?.url}</p>
        <Field
          className="mt-4"
          label="Code"
          htmlFor="claude-auth-code"
          error={flowError}
        >
          <Input
            id="claude-auth-code"
            value={code}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setCode(e.target.value)}
          />
        </Field>
      </Sheet>

      <Sheet
        open={confirmOut}
        onDismiss={() => setConfirmOut(false)}
        title="Sign out of Claude?"
        confirmLabel="Sign out"
        confirmVariant="danger"
        busy={busy}
        onConfirm={() => void out()}
      >
        <p>
          Every run still working will end on{" "}
          <span className="mono">Not logged in</span>, and no new run can start
          until this is signed in again. This does not end your session on this
          page.
        </p>
      </Sheet>
    </EnvRow>
  );
}
