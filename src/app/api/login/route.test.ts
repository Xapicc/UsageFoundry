import assert from "node:assert/strict";
import { before, test } from "node:test";
import {
  cookieValue,
  dbMod,
  logout,
  newSource,
  post,
  route,
  sessions,
  sessionToken,
  setCookie,
  TOKEN,
  uniformDelay,
} from "./routeHarness";

/**
 * What `POST /api/login` puts in the browser's jar, and what it does with a
 * wrong guess.
 *
 * Both defects behind this file are silent. The cookie *was* `UF_AUTH_TOKEN`
 * byte for byte, so a captured one was the master credential — replayable as a
 * bearer header against every route, good for thirty days, and revocable only
 * by changing the environment and restarting the container. And the handler
 * accepted unlimited guesses at that same secret with no counter, no lockout
 * and no record: the 400 ms sleep is an `await` on a timer, so it serialises
 * nothing and two hundred concurrent connections guess at the rate of the event
 * loop.
 *
 * It opens the database rather than calling a pure function because what it
 * pins is the *response* — a `Set-Cookie` value and a status code are the whole
 * of what a browser and an attacker respectively see, and neither is reachable
 * from the pure halves this suite otherwise prefers. `DATA_DIR` and
 * `UF_AUTH_TOKEN` are read into `config.ts` at module load, so they are set
 * before the first import and the assertion in `before` is what stops a change
 * to that writing into the operator's own database.
 */
test("the cookie is not the configured token", async () => {
  const res = await post(TOKEN);
  assert.equal(res.status, 200);

  const header = setCookie(res);
  const value = cookieValue(header);

  assert.notEqual(value, TOKEN);
  assert.equal(
    header.includes(TOKEN),
    false,
    "the master secret must not appear anywhere in the Set-Cookie header",
  );
  // And it is a real session rather than an opaque string nothing knows about:
  // the id inside it names a row that a sign-out can revoke.
  const claim = await sessionToken.readSessionCookie(value, TOKEN, Date.now());
  assert.ok(claim, "the cookie must verify against the server's own key");
  assert.ok(sessions.getSession(claim.id), "the session must be recorded");
});

test("two sign-ins are two sessions", async () => {
  const before = sessions.activeSessionCount();
  await post(TOKEN);
  await post(TOKEN);
  assert.equal(sessions.activeSessionCount(), before + 2);
});

test("a sign-out revokes the session it was given", async () => {
  const value = cookieValue(setCookie(await post(TOKEN)));
  const claim = await sessionToken.readSessionCookie(value, TOKEN, Date.now());
  assert.ok(claim);

  const res = await logout.POST(
    new Request("http://localhost/api/logout", {
      method: "POST",
      headers: { cookie: `uf_session=${value}` },
    }),
  );
  assert.equal(res.status, 200);
  assert.notEqual(
    sessions.getSession(claim.id)?.revokedAt ?? null,
    null,
    "signing out must end the session server-side, not only in the jar",
  );
  // The browser is told to drop it as well, with the path it was set with.
  const header = res.headers.get("set-cookie") ?? "";
  assert.match(header, /uf_session=/);
  assert.match(header, /Max-Age=0/i);
});

// `null` threw on the first property read, so an anonymous caller got a 500 and
// left a stack trace in the log; the sign-out it sent never cleared the cookie.
test("a sign-out whose body is not an object is still the ordinary sign-out", async () => {
  const value = cookieValue(setCookie(await post(TOKEN)));
  const claim = await sessionToken.readSessionCookie(value, TOKEN, Date.now());
  assert.ok(claim);

  const res = await logout.POST(
    new Request("http://localhost/api/logout", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `uf_session=${value}` },
      body: "null",
    }),
  );
  assert.equal(res.status, 200);
  assert.notEqual(sessions.getSession(claim.id)?.revokedAt ?? null, null);
  assert.match(res.headers.get("set-cookie") ?? "", /Max-Age=0/i);
});

test("signing out everywhere is refused to a caller holding no credential", async () => {
  const value = cookieValue(setCookie(await post(TOKEN)));
  const claim = await sessionToken.readSessionCookie(value, TOKEN, Date.now());
  assert.ok(claim);

  // The route is exempt from the edge gate, so this request reaches the handler
  // having proved nothing. It used to revoke every session in the install.
  const res = await logout.POST(
    new Request("http://localhost/api/logout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ all: true }),
    }),
  );
  assert.equal(res.status, 401);
  assert.equal(
    sessions.getSession(claim.id)?.revokedAt ?? null,
    null,
    "an unauthenticated caller must not end anybody's session",
  );
});

test("signing out everywhere ends every session, for a caller holding one", async () => {
  const mine = cookieValue(setCookie(await post(TOKEN)));
  const other = cookieValue(setCookie(await post(TOKEN)));
  const claim = await sessionToken.readSessionCookie(other, TOKEN, Date.now());
  assert.ok(claim);

  const res = await logout.POST(
    new Request("http://localhost/api/logout", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `uf_session=${mine}` },
      body: JSON.stringify({ all: true }),
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(sessions.activeSessionCount(), 0);
  assert.notEqual(sessions.getSession(claim.id)?.revokedAt ?? null, null);
});

test("the bearer token is the other credential the all branch takes", async () => {
  const value = cookieValue(setCookie(await post(TOKEN)));
  const claim = await sessionToken.readSessionCookie(value, TOKEN, Date.now());
  assert.ok(claim);

  // A wrong one is still nothing, which is what makes the header a credential
  // rather than a flag.
  assert.equal(
    (
      await logout.POST(
        new Request("http://localhost/api/logout", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer wrong" },
          body: JSON.stringify({ all: true }),
        }),
      )
    ).status,
    401,
  );
  assert.equal(sessions.getSession(claim.id)?.revokedAt ?? null, null);

  const res = await logout.POST(
    new Request("http://localhost/api/logout", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({ all: true }),
    }),
  );
  assert.equal(res.status, 200);
  assert.notEqual(sessions.getSession(claim.id)?.revokedAt ?? null, null);
});

test("Secure is set when the request reached us over HTTPS", async () => {
  assert.equal(
    /;\s*Secure/i.test(setCookie(await post(TOKEN, { proto: "https" }))),
    true,
  );
  // …and not on the loopback HTTP case, where a Secure cookie would never come
  // back and sign-in would appear to work and then not.
  assert.equal(/;\s*Secure/i.test(setCookie(await post(TOKEN))), false);
});

test("the cookie is httpOnly and SameSite=Lax", async () => {
  const header = setCookie(await post(TOKEN));
  assert.match(header, /HttpOnly/i);
  assert.match(header, /SameSite=lax/i);
});

test("a wrong token is refused", async () => {
  const delays = uniformDelay.fired;
  const res = await post("wrong");
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("set-cookie"), null);
  assert.equal(uniformDelay.fired, delays + 1, "a 401 answered before its uniform delay ran out");
});

// Not a 400: every caller without the token gets the one answer, and a second
// refusal would be a second answer to learn from.
test("a body that is not an object is a wrong guess, counted as one", async () => {
  const attempts = await import("../../../lib/loginAttempts");
  const failures = attempts.loginFailureSummary().failures;

  const res = await route.POST(
    new Request("http://localhost/api/login", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": newSource() },
      body: "null",
    }),
  );
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: "Invalid token" });
  assert.equal(attempts.loginFailureSummary().failures, failures + 1);
});

/**
 * A JSON body `{…prefix, "pad": "aaa…"}` streamed in 16 KiB chunks, carrying
 * `padBytes` of padding, and a count of the chunks the reader pulled. A stream
 * rather than a string because that is how an oversized body arrives, and the
 * count is the only way to see whether the route read it whole.
 */
function paddedBody(prefix: Record<string, unknown>, padBytes: number) {
  const encoder = new TextEncoder();
  const chunk = new Uint8Array(16 * 1024).fill(0x61);
  const parts = [encoder.encode(`${JSON.stringify(prefix).slice(0, -1)},"pad":"`)];
  for (let sent = 0; sent < padBytes; sent += chunk.byteLength) parts.push(chunk);
  parts.push(encoder.encode(`"}`));
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = parts[pulled++];
      if (next) controller.enqueue(next);
      else controller.close();
    },
  });
  return { body, pulled: () => pulled, chunks: parts.length };
}

/** A POST with a streamed body; Node refuses one without `duplex`. */
const streamedPost = (url: string, headers: Record<string, string>, body: ReadableStream<Uint8Array>) =>
  new Request(url, { method: "POST", headers, body, duplex: "half" } as RequestInit);

// `req.json()` buffered whatever an unauthenticated caller sent, in the process
// that runs every agent. Past the cap is the one answer every other caller
// without the token gets — even carrying the token, because the route stops
// reading before it could find it.
test("a sign-in body past the cap is refused at the read, as a wrong guess", async () => {
  const { MAX_CREDENTIAL_BODY_BYTES } = await import("../../../lib/http");
  const big = paddedBody({ token: TOKEN }, 4 * MAX_CREDENTIAL_BODY_BYTES);

  const res = await route.POST(
    streamedPost(
      "http://localhost/api/login",
      { "content-type": "application/json", "x-forwarded-for": newSource() },
      big.body,
    ),
  );
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: "Invalid token" });
  assert.equal(res.headers.get("set-cookie"), null);
  // Stopped at the cap, give or take the stream's one chunk of read-ahead.
  assert.ok(
    big.pulled() <= MAX_CREDENTIAL_BODY_BYTES / (16 * 1024) + 3,
    `read ${big.pulled()} of ${big.chunks} chunks of a body it had already refused`,
  );

  // And a body under the cap still signs in, padding and all.
  const small = paddedBody({ token: TOKEN }, MAX_CREDENTIAL_BODY_BYTES / 2);
  const ok = await route.POST(
    streamedPost(
      "http://localhost/api/login",
      { "content-type": "application/json", "x-forwarded-for": newSource() },
      small.body,
    ),
  );
  assert.equal(ok.status, 200);
});

test("a sign-out body past the cap is refused at the read, and ends nothing", async () => {
  const { MAX_CREDENTIAL_BODY_BYTES } = await import("../../../lib/http");
  const value = cookieValue(setCookie(await post(TOKEN)));
  const claim = await sessionToken.readSessionCookie(value, TOKEN, Date.now());
  assert.ok(claim);

  const big = paddedBody({ all: true }, 4 * MAX_CREDENTIAL_BODY_BYTES);
  const res = await logout.POST(
    streamedPost(
      "http://localhost/api/logout",
      { "content-type": "application/json", cookie: `uf_session=${value}` },
      big.body,
    ),
  );
  // Not read as "no options": that would be a 200 telling a caller who asked
  // for `all` that every session had ended.
  assert.equal(res.status, 413);
  assert.equal(sessions.getSession(claim.id)?.revokedAt ?? null, null, "a refused sign-out ended a session");
  assert.ok(
    big.pulled() <= MAX_CREDENTIAL_BODY_BYTES / (16 * 1024) + 3,
    `read ${big.pulled()} of ${big.chunks} chunks of a body it had already refused`,
  );
});

test("consecutive failures from one source lock it out", async () => {
  const { DEFAULT_LIMITER } = await import("../../../lib/loginLimiter");
  const source = newSource();
  const max = DEFAULT_LIMITER.maxSourceFailures;

  for (let i = 1; i < max; i++) {
    assert.equal(
      (await post("wrong", { source })).status,
      401,
      `attempt ${i} is still merely wrong`,
    );
  }
  // The one that reaches the threshold is still answered as a wrong token; the
  // lockout applies to what comes *after* it.
  assert.equal((await post("wrong", { source })).status, 401);

  const delays = uniformDelay.fired;
  const locked = await post("wrong", { source });
  assert.equal(locked.status, 429);
  assert.equal(uniformDelay.fired, delays + 1, "a 429 answered before its uniform delay ran out");
  assert.ok(Number(locked.headers.get("retry-after")) > 0);
  // Indistinguishable from a wrong token by body — the status is for the
  // operator, who can wait; the body must tell an attacker nothing.
  assert.deepEqual(await locked.json(), { error: "Invalid token" });

  // And the correct token is refused too while the lock stands, or the limiter
  // would be an oracle telling the guesser when they had got it right.
  const correct = await post(TOKEN, { source });
  assert.equal(correct.status, 429);
  assert.equal(correct.headers.get("set-cookie"), null);
});

test("a lockout does not reach a different source", async () => {
  const { DEFAULT_LIMITER } = await import("../../../lib/loginLimiter");
  const locked = newSource();
  for (let i = 0; i <= DEFAULT_LIMITER.maxSourceFailures; i++) {
    await post("wrong", { source: locked });
  }
  assert.equal((await post("wrong", { source: locked })).status, 429);
  assert.equal((await post(TOKEN, { source: newSource() })).status, 200);
});

test("the correct token succeeds once the window has passed", async () => {
  const { DEFAULT_LIMITER } = await import("../../../lib/loginLimiter");
  const attempts = await import("../../../lib/loginAttempts");
  const source = newSource();

  for (let i = 0; i <= DEFAULT_LIMITER.maxSourceFailures; i++) {
    await post("wrong", { source });
  }
  assert.equal((await post(TOKEN, { source })).status, 429);

  // Wind the clock rather than wait fifteen minutes: `checkLoginAllowed` takes
  // `now`, which is exactly so the expiry is testable.
  const past = Date.now() + DEFAULT_LIMITER.sourceLockoutMs + 1;
  assert.equal(attempts.checkLoginAllowed(source, past).allow, true);

  // Clear the recorded lock the way a successful sign-in does, then check the
  // handler really does let the correct token through again.
  attempts.clearLoginFailures(source);
  const res = await post(TOKEN, { source });
  assert.equal(res.status, 200);
  assert.ok(res.headers.get("set-cookie"));
});

test("failures are recorded durably: count, first and last", async () => {
  const attempts = await import("../../../lib/loginAttempts");
  const source = newSource();

  const before = attempts.loginFailureSummary().failures;
  await post("wrong", { source });
  await post("wrong", { source });

  const summary = attempts.loginFailureSummary();
  assert.equal(summary.failures, before + 2);
  assert.ok(summary.firstAt !== null && summary.lastAt !== null);
  assert.ok(summary.lastAt >= summary.firstAt);
});

/**
 * What a sign-out records, and — the half this route exists to get right — what
 * a caller who proved nothing can make it record.
 *
 * `/api/logout` is exempt from the edge gate, so an anonymous request reaches
 * the handler. That is why it is the one mutating route deliberately *not*
 * wrapped in `auditMutation`: a refusal that wrote a row would hand anyone who
 * can reach the port a lever on the audit tables, and `ops_events` keeps 500
 * rows against `request_log`'s 20,000, so a durable row on a refusal is the
 * sharper version of the same lever. Both assertions below are about absence,
 * which is the direction nothing else would catch.
 */
function opsEvents(): Array<{ event: string; detail: Record<string, unknown> }> {
  const rows = dbMod
    .db()
    .prepare("SELECT event, detail FROM ops_events ORDER BY id")
    .all() as Array<{ event: string; detail: string }>;
  return rows.map((r) => ({
    event: r.event,
    detail: JSON.parse(r.detail) as Record<string, unknown>,
  }));
}

test("a sign-out names the session it ended, once", async () => {
  dbMod.db().prepare("DELETE FROM ops_events").run();
  const value = cookieValue(setCookie(await post(TOKEN)));
  const claim = await sessionToken.readSessionCookie(value, TOKEN, Date.now());
  assert.ok(claim);

  const send = () =>
    logout.POST(
      new Request("http://localhost/api/logout", {
        method: "POST",
        headers: { cookie: `uf_session=${value}` },
      }),
    );

  assert.equal((await send()).status, 200);
  assert.deepEqual(
    opsEvents().map((e) => e.event),
    ["auth.session_revoked"],
  );
  // The session id is the whole of "which object", and on this install it is
  // also the whole of "who": one credential and no user model.
  assert.equal(opsEvents()[0].detail.session, claim.id);

  // The same cookie again revokes nothing, so it writes nothing. A captured
  // cookie is replayable until its own expiry, and one row per replay would be
  // a way to spend a 500-row table.
  assert.equal((await send()).status, 200);
  assert.equal(opsEvents().length, 1);
});

test("signing out everywhere is one row for the press that ended something", async () => {
  dbMod.db().prepare("DELETE FROM ops_events").run();
  const value = cookieValue(setCookie(await post(TOKEN)));

  // The all branch checks the cookie's signature and never its `revoked_at`,
  // so the cookie whose session the first press ended passes it every time
  // after. Each of those used to write a `closed: 0` warning, and five hundred
  // of them empty the durable trail.
  for (let i = 0; i < 5; i++) {
    const res = await logout.POST(
      new Request("http://localhost/api/logout", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: `uf_session=${value}` },
        body: JSON.stringify({ all: true }),
      }),
    );
    assert.equal(res.status, 200);
  }

  const rows = opsEvents();
  assert.deepEqual(
    rows.map((e) => e.event),
    ["auth.sessions_revoked"],
  );
  assert.ok(
    (rows[0].detail.closed as number) >= 1,
    `the row is the press that revoked, not a replay: ${JSON.stringify(rows[0].detail)}`,
  );
});

test("a caller who proved nothing writes no row at all", async () => {
  dbMod.db().prepare("DELETE FROM ops_events").run();
  dbMod.db().prepare("DELETE FROM request_log").run();

  for (let i = 0; i < 3; i++) {
    // No cookie and no bearer: the `all: true` branch refuses, and the ordinary
    // branch has no id to revoke. Neither may leave anything behind.
    const res = await logout.POST(
      new Request("http://localhost/api/logout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ all: i % 2 === 0 }),
      }),
    );
    assert.equal(res.status, i % 2 === 0 ? 401 : 200);
  }

  assert.deepEqual(opsEvents(), []);
  assert.deepEqual(
    dbMod.db().prepare("SELECT * FROM request_log").all(),
    [],
    "an exempt path's refusal must not spend the audit window",
  );
});

test("a successful sign-in clears the install-wide budget", async () => {
  const attempts = await import("../../../lib/loginAttempts");
  await post("wrong", { source: newSource() });
  assert.ok(attempts.loginFailureSummary().failures > 0);

  // The global bucket refuses the operator as well, so somebody who has just
  // presented the token must not be left standing behind it.
  assert.equal((await post(TOKEN, { source: newSource() })).status, 200);
  assert.equal(attempts.loginFailureSummary().failures, 0);
});
