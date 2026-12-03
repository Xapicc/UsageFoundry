import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
// Relative, not "@/…" — see the note in the login route.
import { AUTH_TOKEN, COOKIE_SECURE, authEnabled } from "../../../lib/config";
import { MAX_CREDENTIAL_BODY_BYTES, isJsonObject, readCappedBody } from "../../../lib/http";
import { bearerGuessMatches } from "../../../lib/loginAttempts";
import { recordDurableMutation } from "../../../lib/requestLog";
import { revokeAllSessions, revokeSession } from "../../../lib/sessions";
import {
  SESSION_COOKIE,
  cookieIsSecure,
  readSessionCookie,
} from "../../../lib/sessionToken";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * End a session.
 *
 * There was nothing to end before: the cookie *was* `UF_AUTH_TOKEN`, so the
 * only way to invalidate an issued one was to change the environment variable
 * and restart the container — which kills every run in flight for a credential
 * that leaked. Now a sign-in is a row, and this is what closes it.
 *
 * `all: true` closes every outstanding one, which is the operator action for a
 * cookie that got out rather than for the browser in front of you.
 *
 * Exempt from `middleware.ts` on purpose: signing out must not require a valid
 * session, or the one state you can never leave is the one where your cookie
 * has gone stale. That exemption is the whole reason the two branches take
 * different credentials, and the difference is not symmetry for its own sake:
 *
 *  - the ordinary branch revokes **the id inside the cookie it is handed**, so
 *    a caller with no cookie asks for nothing and gets nothing. That is the
 *    clause `docs/agent/security.md` gives as the exemption's justification;
 *  - `all: true` is an install-wide action against sessions the caller was
 *    never handed, so it is not covered by that clause and takes a credential
 *    of its own. Without one, anybody who can reach the port could sign every
 *    browser out — and, worse, zero the `activeSessions` figure an operator
 *    reads to check whether anyone else is signed in.
 *
 * The refusal is answered **before** any audit or rate-limit machinery, for
 * `/api/mcp`'s reason: this path is reachable without a credential, so a
 * refusal that wrote a row would let an unauthenticated caller evict
 * `request_log`'s 20,000-line window at will. This is also why the handler is
 * **not** wrapped in `auditMutation` the way every gated mutating route is —
 * a `grep` for that name lists this file, and the answer is this paragraph
 * rather than the wrapper. A revocation that *happened* is worth a durable
 * line, and gets one on `ops_events` instead: both branches below record only
 * after something has actually been revoked, so what an anonymous caller can
 * write here is nothing at all, and what a replayed cookie can write is one row
 * for the one session it ends.
 *
 * **What this does not close.** A revoked session's cookie stays
 * signature-valid at the edge gate until its own `SESSION_TTL_MS` expiry,
 * because that gate runs in the edge runtime and cannot read the revocation —
 * `sessionToken.ts` states the limitation and what closing it would cost. So
 * `all: true` ends every session this server will *issue against* and does not
 * eject a captured cookie mid-window. It is the right button for "revoke the
 * browsers"; it is not yet the right button for "a cookie got out".
 */
export async function POST(req: Request) {
  // Capped at the read, before anything else is looked at: this path is exempt
  // from the edge gate, and `req.json()` buffered whatever an anonymous caller
  // sent. Past the cap is refused rather than read as no options, because no
  // page of this app sends one and answering it as a sign-out would tell a
  // caller who asked for `all` that it had happened. Nothing durable is written
  // above this line, for the exempted-path rule below.
  const read = await readCappedBody(req, MAX_CREDENTIAL_BODY_BYTES);
  if (!read.ok) {
    return NextResponse.json(
      { error: "Payload too large", limitBytes: MAX_CREDENTIAL_BODY_BYTES },
      { status: 413 },
    );
  }

  // No body is the ordinary sign-out, not a malformed one, so this does not go
  // through `readJsonObject`. A body that is not an object asks for no options
  // either: only `all: true` widens what this does, and `null` used to throw
  // before the cookie was cleared — a 500 and a stack trace for anyone who can
  // reach the port, and a sign-out that never happened.
  let parsed: unknown = {};
  try {
    if (read.text) parsed = JSON.parse(read.text);
  } catch {
    // Not JSON is no options, as above.
  }
  const body = isJsonObject(parsed) ? parsed : {};

  if (authEnabled()) {
    const cookie = readCookie(req);
    const claim = cookie
      ? await readSessionCookie(cookie, AUTH_TOKEN, Date.now())
      : null;
    if (body.all === true) {
      if (!claim && !bearerMatches(req)) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      }
      const closed = revokeAllSessions();
      // Durable, because this is the one action here that changes what somebody
      // else can do, and nothing else in the app would say it happened. Written
      // after the 401 above, so the caller of this line has presented either a
      // signature-valid cookie or the master bearer.
      //
      // Guarded on `closed` for the other branch's reason. The 401 checks the
      // cookie's signature and not its `revoked_at`, so the cookie whose own
      // session the first press ended passes it on every replay after, and each
      // replay closes nothing.
      if (closed > 0) {
        recordDurableMutation(req, "warn", "auth.sessions_revoked", { closed });
      }
    } else if (claim && revokeSession(claim.id)) {
      // The session id is the whole of "which object", and on this install it is
      // also the whole of "who": one credential, no user model, so a name here
      // would be invented rather than recorded.
      //
      // Guarded on the revocation having happened rather than on the press.
      // `claim` means a signature-valid cookie, so this is never an anonymous
      // caller — but a captured cookie can be replayed, and `revokeSession` is
      // true exactly once per session, which is what bounds a replay to a single
      // row on a 500-row table.
      recordDurableMutation(req, "info", "auth.session_revoked", {
        session: claim.id,
      });
    }
  }

  const res = NextResponse.json({ ok: true });
  // Cleared with the same attributes it was set with: a browser matches a
  // deletion on name, path and domain, so a `path` that disagreed would leave
  // the cookie in the jar and the sign-out silently half done.
  res.cookies.set(SESSION_COOKIE, "", {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: 0,
    secure: cookieIsSecure({
      forwardedProto: req.headers.get("x-forwarded-proto"),
      protocol: new URL(req.url).protocol,
      override: COOKIE_SECURE,
    }),
  });
  return res;
}

/**
 * The master token, presented as a bearer header.
 *
 * Constant-time against a single configured value, for `middleware.ts`'s
 * reason. Compared over bytes rather than code units because that is what
 * `node:crypto` takes and this route runs in Node. Charged to the sign-in
 * budget, because the gate exempts this path and so never counted the guess.
 */
function bearerMatches(req: Request): boolean {
  if (!AUTH_TOKEN) return false;
  const header = req.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer ")) return false;
  const offered = Buffer.from(header.slice(7));
  const known = Buffer.from(AUTH_TOKEN);
  // Length is not secret, and `timingSafeEqual` throws on a mismatch.
  return bearerGuessMatches(
    () => offered.length === known.length && timingSafeEqual(offered, known),
  );
}

/** A plain `Request` has no cookie jar, only the header. */
function readCookie(req: Request): string {
  const header = req.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === SESSION_COOKIE) {
      return part.slice(eq + 1).trim();
    }
  }
  return "";
}
