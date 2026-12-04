import assert from "node:assert/strict";
import { test } from "node:test";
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
} from "./routeHarness";

/**
 * The sign-in limiter's concurrent half, as `POST /api/login` answers it: a
 * burst from one source and from many, guesses nobody can tell apart, an
 * address a client writes for itself, and what the audit keeps of them. On
 * `routeHarness.ts`, split from `route.test.ts` so that these cases run in a
 * process of their own.
 */
/**
 * A burst rather than a sequence, which is the attack the limiter was added
 * for. The check and the charge used to sit either side of `await req.json()`,
 * so every request in a concurrent burst passed the check before any of them
 * had recorded a failure: three hundred wrong tokens at once were three hundred
 * comparisons, both lockouts fired *after* the last of them, and the budgets
 * bounded only a client polite enough to wait for each answer.
 *
 * Exact counts rather than "at most": a limiter that refused the whole burst
 * would pass an upper bound, and it would be locking the operator out early.
 */
const wrongFrom = (source: string) =>
  route.POST(
    new Request("http://localhost/api/login", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": source },
      body: JSON.stringify({ token: "f".repeat(TOKEN.length) }),
    }),
  );

const clearAllAttempts = () => dbMod.db().prepare("DELETE FROM login_attempts").run();

async function tally(responses: Response[]) {
  const statuses = new Map<number, number>();
  for (const r of responses) {
    statuses.set(r.status, (statuses.get(r.status) ?? 0) + 1);
    // Locked or wrong, the body is the same — that is the oracle rule.
    assert.deepEqual(await r.json(), { error: "Invalid token" });
  }
  return { compared: statuses.get(401) ?? 0, refused: statuses.get(429) ?? 0 };
}

test("one source sending a concurrent burst has only its budget compared", async () => {
  const { DEFAULT_LIMITER } = await import("../../../lib/loginLimiter");
  clearAllAttempts();
  const source = newSource();
  const burst = 3 * DEFAULT_LIMITER.maxSourceFailures + 7;

  const { compared, refused } = await tally(
    await Promise.all(Array.from({ length: burst }, () => wrongFrom(source))),
  );
  assert.equal(compared, DEFAULT_LIMITER.maxSourceFailures);
  assert.equal(refused, burst - DEFAULT_LIMITER.maxSourceFailures);
  clearAllAttempts();
});

test("a burst across rotating sources has only the install-wide budget compared, every lockout", async (t) => {
  const { DEFAULT_LIMITER } = await import("../../../lib/loginLimiter");
  clearAllAttempts();
  // Wound by hand rather than waited out: the global lock is a minute, and the
  // case is the burst that arrives the moment it lifts.
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);

  const burst = 2 * DEFAULT_LIMITER.maxGlobalFailures + 50;
  let rotation = 0;
  const rotating = () => {
    const n = ++rotation;
    return `10.200.${n >> 8}.${n & 255}`;
  };
  try {
    for (const round of ["first", "after the lockout lifts"]) {
      const { compared, refused } = await tally(
        await Promise.all(Array.from({ length: burst }, () => wrongFrom(rotating()))),
      );
      assert.equal(compared, DEFAULT_LIMITER.maxGlobalFailures, `${round} burst`);
      assert.equal(refused, burst - DEFAULT_LIMITER.maxGlobalFailures, `${round} burst`);
      clock += DEFAULT_LIMITER.globalLockoutMs + 1;
    }
  } finally {
    clearAllAttempts();
  }
});

/**
 * A request carrying neither `x-forwarded-for` nor `x-real-ip` cannot be told
 * apart from any other such request — which, behind compose's own port binding
 * with nothing in front, is every browser including the operator's. They used
 * to share one per-source bucket named "unknown", so ten wrong guesses from
 * anybody put the operator behind the fifteen-minute lockout, and ten more
 * every quarter hour kept them there.
 */
const headerless = (token: string) =>
  route.POST(
    new Request("http://localhost/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    }),
  );

test("guesses nobody can be told apart from do not lock out the operator", async () => {
  const { DEFAULT_LIMITER } = await import("../../../lib/loginLimiter");
  clearAllAttempts();
  for (let i = 0; i < DEFAULT_LIMITER.maxSourceFailures; i++) {
    assert.equal((await headerless("wrong")).status, 401);
  }
  const operator = await headerless(TOKEN);
  assert.equal(operator.status, 200, "somebody else's guesses locked the operator out");
  assert.ok(operator.headers.get("set-cookie"));
});

test("an unattributable guesser is still held to the install-wide budget", async () => {
  const { DEFAULT_LIMITER } = await import("../../../lib/loginLimiter");
  clearAllAttempts();
  try {
    const { compared, refused } = await tally(
      await Promise.all(
        Array.from({ length: DEFAULT_LIMITER.maxGlobalFailures + 20 }, () => headerless("wrong")),
      ),
    );
    assert.equal(compared, DEFAULT_LIMITER.maxGlobalFailures);
    assert.equal(refused, 20);
  } finally {
    clearAllAttempts();
  }
});

/**
 * Behind a proxy that appends (`$proxy_add_x_forwarded_for`), the left of the
 * header is the client's own writing. Read from the left, it let anybody who
 * knew the operator's address name it on ten wrong guesses and lock it out of
 * sign-in for a quarter of an hour, again every quarter of an hour.
 */
test("a client cannot charge its guesses to an address it writes in front of the proxy's", async () => {
  const { DEFAULT_LIMITER } = await import("../../../lib/loginLimiter");
  clearAllAttempts();
  const operator = "192.0.2.10";
  const attacker = newSource();
  for (let i = 0; i < DEFAULT_LIMITER.maxSourceFailures; i++) {
    // What the proxy forwards when the client sent `x-forwarded-for: <operator>`.
    assert.equal((await post("wrong", { source: `${operator}, ${attacker}` })).status, 401);
  }
  // The guesses were charged to the address the proxy saw, which is locked now.
  assert.equal((await post("wrong", { source: attacker })).status, 429);

  const signIn = await post(TOKEN, { source: operator });
  assert.equal(signIn.status, 200, "the attacker's guesses locked the operator out");
  assert.ok(signIn.headers.get("set-cookie"));
  clearAllAttempts();
});

/**
 * What a refusal may write, on the one write path anybody can reach. Every
 * answer this route gave used to go through `auditMutation` into `request_log`,
 * which is trimmed to its newest 20,000 rows on every insert, so twenty
 * thousand junk sign-ins — eighteen thousand of them 429s answered to an address
 * already locked out — pushed out every line an authenticated request had
 * written, in about six seconds and with no credential. `/api/mcp` and
 * `/api/logout` had already been taken out of that table for the same lever.
 */
test("refused sign-ins cannot evict an audited mutation, and leave their trace on stdout", async () => {
  const { recordRequest } = await import("../../../lib/requestLog");
  clearAllAttempts();
  dbMod.db().prepare("DELETE FROM request_log").run();
  recordRequest({
    ts: Date.now(),
    method: "POST",
    path: "/api/runs",
    status: 201,
    subject: "run-that-matters",
    actor: "session",
    address: "10.0.0.250",
    durationMs: 5,
  });

  const refusals: string[] = [];
  const warn = console.warn;
  console.warn = (line: unknown) => {
    if (typeof line === "string" && line.includes('"login.refused"')) refusals.push(line);
  };

  const source = "198.51.100.9";
  let sent = 0;
  try {
    for (let batch = 0; batch < 10; batch++) {
      const answers = await Promise.all(Array.from({ length: 2_001 }, () => wrongFrom(source)));
      sent += answers.length;
      assert.ok(answers.every((r) => r.status === 401 || r.status === 429));
    }
  } finally {
    console.warn = warn;
    clearAllAttempts();
  }

  // Counted rather than compared whole: on a failure `deepEqual` diffs twenty
  // thousand rows against one, and on the unfixed route that diff took this
  // container past its memory limit and was killed.
  const { n } = dbMod.db().prepare("SELECT COUNT(*) AS n FROM request_log").get() as {
    n: number;
  };
  const kept = dbMod
    .db()
    .prepare("SELECT 1 FROM request_log WHERE subject = 'run-that-matters'")
    .get();
  assert.ok(kept, `${sent} refused sign-ins evicted an authenticated mutation's audit row`);
  assert.equal(n, 1, `${sent} credential-free refusals must add nothing to the capped audit table`);
  // Visible without being able to push anything out: one line per refusal on
  // stdout, which nothing caps, naming the address and never the token.
  assert.equal(refusals.length, sent);
  assert.equal(refusals.some((line) => line.includes("f".repeat(TOKEN.length))), false);
  assert.ok(refusals.every((line) => line.includes(source)));
});

test("a sign-in that succeeds is still audited", async () => {
  dbMod.db().prepare("DELETE FROM request_log").run();
  assert.equal((await post(TOKEN)).status, 200);
  assert.deepEqual(
    dbMod.db().prepare("SELECT method, path, status, actor FROM request_log").all(),
    [{ method: "POST", path: "/api/login", status: 200, actor: "open" }],
  );
});

// `/api/logout`'s all branch takes the master bearer on a path the gate exempts,
// so it answered a wrong guess 401 and the right one 200 with no budget at all.
test("signing out everywhere with the master bearer is charged like a sign-in", async () => {
  const attempts = await import("../../../lib/loginAttempts");
  const { DEFAULT_LIMITER } = await import("../../../lib/loginLimiter");
  clearAllAttempts();
  const value = cookieValue(setCookie(await post(TOKEN)));
  const claim = await sessionToken.readSessionCookie(value, TOKEN, Date.now());
  assert.ok(claim);

  const everywhere = (bearerValue: string) =>
    logout.POST(
      new Request("http://localhost/api/logout", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${bearerValue}` },
        body: JSON.stringify({ all: true }),
      }),
    );
  try {
    for (let i = 0; i < DEFAULT_LIMITER.maxGlobalFailures; i++) {
      assert.equal((await everywhere(`wrong-${i}`)).status, 401);
    }
    assert.equal(attempts.loginFailureSummary().lockedGlobally, true);

    // Inside the lock the right token gets the wrong token's answer, and
    // revokes nothing.
    assert.equal((await everywhere(TOKEN)).status, 401);
    assert.equal(sessions.getSession(claim.id)?.revokedAt ?? null, null);
  } finally {
    clearAllAttempts();
  }
});
