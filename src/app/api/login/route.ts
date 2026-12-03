import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
// Relative, not "@/…": tsconfig.test.json emits plain CommonJS and nothing
// rewrites the path alias at runtime, so a module a test loads has to import
// the way src/lib and the chat route already do.
import { AUTH_TOKEN, COOKIE_SECURE, authEnabled } from "../../../lib/config";
import { MAX_CREDENTIAL_BODY_BYTES, isJsonObject, readCappedBody } from "../../../lib/http";
import { clearLoginFailures, reserveLoginAttempt } from "../../../lib/loginAttempts";
import { opsLog } from "../../../lib/ops";
import { auditMutation, sourceAddress } from "../../../lib/requestLog";
import { createSession } from "../../../lib/sessions";
import {
  SESSION_COOKIE,
  SESSION_TTL_MS,
  cookieIsSecure,
  mintSessionCookie,
  newSessionId,
} from "../../../lib/sessionToken";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const uniformDelay = () => new Promise((r) => setTimeout(r, 400));

/**
 * Constant-time, because `middleware.ts` goes to the trouble for the same
 * secret and two paths comparing one token should not differ in how.
 *
 * The 400 ms sleep does mask the difference in practice — this is nanoseconds
 * against that floor — so the reason to fix it is that the app already owns the
 * primitive, and a `!==` beside a hand-written constant-time helper is an
 * invitation to copy the wrong one next time.
 */
function tokenMatches(offered: unknown): boolean {
  if (typeof offered !== "string") return false;
  const a = Buffer.from(offered);
  const b = Buffer.from(AUTH_TOKEN);
  // Length is not secret, and `timingSafeEqual` throws on a mismatch.
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Only a sign-in that worked is audited, and every other answer goes to stdout.
 *
 * The path is exempt from the edge gate, so whoever reaches it has proved
 * nothing, and it used to be wrapped in `auditMutation` whole — for the
 * failures, as the earliest evidence of somebody trying tokens. But
 * `request_log` is trimmed to its newest 20,000 rows on every insert, so that
 * made every refusal a lever on the audit trail: twenty thousand junk sign-ins,
 * most of them 429s answered to an address already locked out, pushed out every
 * line an authenticated request had written, in seconds. That is the lever
 * `/api/mcp` and `/api/logout` were already closed against, and the rule is the
 * same: an exempted path's own refusal must not be written into a capped table.
 * Bounding the 401s by the limiter would not do, because the budget refills
 * every minute, and the evidence they were kept for is in `login_attempts`
 * already, which is what the Settings page reports.
 */
export async function POST(req: Request): Promise<Response> {
  if (!authEnabled()) {
    // Deliberately not a success. This used to answer `{ ok: true }` with an
    // `authDisabled` flag nothing read, so signing in with any string at all
    // looked exactly like signing in — the one screen in this app whose whole
    // subject is the credential said nothing about there not being one. There
    // is no session to issue either: with no token there is nothing to sign a
    // cookie with, so a cookie here would be theatre.
    return refused(
      req,
      NextResponse.json(
        {
          authDisabled: true,
          error:
            "Authentication is disabled on this server: UF_AUTH_TOKEN is unset, " +
            "so no token is required and none is being checked.",
        },
        { status: 409 },
      ),
    );
  }

  // Before the body is even read, and long before the token is compared: a
  // caller inside a lockout must learn nothing at all about their guess. And
  // charged as a failure in the same step, with nothing awaited between the two,
  // because the body read below is an `await` and a check that the charge
  // trailed across it let a concurrent burst through whole. A success refunds it.
  //
  // Who is guessing is `sourceAddress`'s answer, read from the right of
  // `x-forwarded-for` as far as `UF_TRUSTED_PROXY_HOPS` says proxies vouch for,
  // because the left of it is the client's own writing. A client holding many
  // addresses, or one that reaches this port past the declared proxies, still
  // gets a fresh bucket per source; the install-wide budget bounds that. With
  // nothing declared in front the answer is `null`, not a name: the literal
  // "unknown" was one bucket shared by every client nothing had named, the
  // operator's browser among them, so anybody's ten guesses locked the
  // operator out for the source lockout's fifteen minutes.
  const source = sourceAddress(req.headers);
  const verdict = reserveLoginAttempt(source);
  if (!verdict.allow) {
    await uniformDelay();
    // The same body as a wrong token, on purpose — the two must not be
    // distinguishable by what an attacker can read out of the response. The
    // status differs because a caller who *is* the operator needs to know that
    // waiting will help, and Retry-After is what says how long.
    return refused(
      req,
      NextResponse.json(
        { error: "Invalid token" },
        {
          status: 429,
          headers: { "retry-after": String(Math.ceil(verdict.retryAfterMs / 1000)) },
        },
      ),
    );
  }

  // A body that is not an object carries no token, so it is a wrong guess —
  // already counted above, and delayed like one — rather than a 400. This door
  // answers every caller without the token the same way, and a second refusal
  // would be a second answer to learn from. `null` used to throw here, which
  // was a 500 and a stack trace in the log for anyone who can reach the port.
  // A body past the cap is the same wrong guess, refused at the read: this was
  // `req.json()`, which buffered whatever an unauthenticated caller sent.
  const body = await readCappedBody(req, MAX_CREDENTIAL_BODY_BYTES);
  const parsed: unknown = body.ok ? parseOrNothing(body.text) : undefined;
  const offered = isJsonObject(parsed) ? parsed.token : undefined;
  if (!tokenMatches(offered)) {
    // Uniform delay keeps a wrong token from being distinguishable by timing.
    // It is not the rate limit and never was: it is an `await` on a timer, so
    // it delays one request and serialises nothing.
    await uniformDelay();
    return refused(req, NextResponse.json({ error: "Invalid token" }, { status: 401 }));
  }

  clearLoginFailures(source);
  return auditMutation(signIn)(req);
}

/** A body's JSON value, or undefined for text that does not parse. */
function parseOrNothing(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The refusal's trace, on the one channel nothing caps. Never the body. */
function refused(req: Request, res: Response): Response {
  opsLog("warn", "login.refused", {
    status: res.status,
    address: sourceAddress(req.headers),
  });
  return res;
}

async function signIn(req: Request): Promise<Response> {
  // A handle, not the secret. The cookie used to be UF_AUTH_TOKEN byte for
  // byte, so the browser jar held a thirty-day copy of the credential that
  // opens every route as a bearer header — and the only way to invalidate it
  // was to change the environment variable and restart, killing every run in
  // flight. See sessionToken.ts for what the value is and what it proves.
  const expiresAt = Date.now() + SESSION_TTL_MS;
  const session = createSession(newSessionId(), expiresAt);
  const value = await mintSessionCookie(session.id, expiresAt, AUTH_TOKEN);

  const res = NextResponse.json({ ok: true });
  res.cookies.set(SESSION_COOKIE, value, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
    // Conditional rather than off. Off was right for `http://localhost`, where
    // a Secure cookie is never sent back, and wrong everywhere else: without it
    // the cookie rides any plain-HTTP request to a host that also serves TLS,
    // which is the downgrade the flag exists to prevent. Behind a terminator
    // this process sees plain HTTP, so the forwarded protocol is what answers.
    secure: cookieIsSecure({
      forwardedProto: req.headers.get("x-forwarded-proto"),
      protocol: new URL(req.url).protocol,
      override: COOKIE_SECURE,
    }),
  });
  return res;
}
