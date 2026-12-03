/**
 * The `uf_session` cookie: what it is, and what the gate may conclude from it.
 *
 * It used to be `UF_AUTH_TOKEN` itself, set for thirty days. So the browser jar
 * held the master credential — the same string that opens every route as a
 * bearer header, that `telemetryEnv` hands a spawned agent, and that the
 * operator would have to change (and restart the container, killing every run
 * in flight) to invalidate. Anything that ever read that cookie held the app
 * for a month.
 *
 * What replaces it is a *handle*: 32 random bytes naming a row in
 * `auth_sessions`, an absolute expiry, and an HMAC over both keyed by a
 * subkey derived from `UF_AUTH_TOKEN` (see `sessionKey` for why derived and
 * why slowly). Three properties follow, and each answers one half of the old
 * shape:
 *
 * - the value is not the token, so a captured cookie is not a bearer credential
 *   and opens nothing that keys on the token itself;
 * - the expiry is *inside* the signature, so a cookie that outlives its window
 *   is refused by the server rather than merely deleted by a browser that may
 *   never be asked;
 * - the id names a row, so a sign-out is a revocation somebody can see and
 *   count, rather than an operation with no server-side referent at all.
 *
 * It is signed rather than looked up because of where the check happens.
 * `middleware.ts` runs in the edge runtime and cannot reach SQLite — the same
 * constraint that produced the `/api/mcp` exemption — so the gate has to be
 * able to decide from the cookie alone. Everything here is therefore Web
 * Crypto and string handling and imports nothing: no `node:crypto`, no
 * `lib/config`, nothing that would pull `node:fs` into the edge bundle.
 *
 * What that costs is written down rather than absorbed: a revoked session's
 * cookie, if it was *captured*, is still signature-valid at the edge until its
 * own expiry, because the gate that admits it cannot read the revocation. The
 * window is `SESSION_TTL_MS` rather than the thirty days it was, revocation is
 * recorded and visible, and closing the gap properly means moving the gate off
 * the edge runtime — a change to what `middleware.ts` *is*, not to this file.
 */

/** How long an issued session is good for, absolutely — no sliding renewal. */
export const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

export const SESSION_COOKIE = "uf_session";

/**
 * The format marker, and it is inside the signed payload rather than beside it.
 * A version that could be edited without invalidating the signature would be a
 * downgrade path to whatever the next format's weakest predecessor was.
 *
 * `v1` was signed with the token itself as the HMAC key; `v2` is signed with
 * `sessionKey`'s subkey. The key change alone would refuse a `v1` cookie, so
 * the bump is for whoever reads one: the marker says which key it was under.
 */
const VERSION = "v2";

export interface SessionClaim {
  /** The `auth_sessions` row this cookie names. */
  id: string;
  /** Epoch ms. Signed, so it is the server's statement rather than the jar's. */
  expiresAt: number;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * The HMAC key: a subkey derived from the token, never the token itself.
 *
 * Keyed by the token directly, one captured cookie was an offline oracle for
 * it — a payload and its HMAC let anyone test candidate tokens at the speed of
 * one HMAC each, with no limiter in the loop, and a short token is only a boot
 * warning. Two things answer that, and they are why this is PBKDF2 rather than
 * HKDF. The salt is a label naming this one use, so the key that signs cookies
 * is not the key anything else derived from the token would be. And the
 * iteration count is the cost of each offline guess: 600,000 rounds of
 * PBKDF2-HMAC-SHA256, OWASP's figure for the hash, measured at about 50 ms on
 * the development container (2026-12-03) — paid once per process, since the
 * key is cached, and paid on every guess by somebody holding a cookie. HKDF
 * would separate the domains and leave the guess as cheap as it was.
 *
 * A long token is out of reach either way; this is for the short one the boot
 * check warns about and deliberately does not refuse.
 */
const SESSION_KEY_SALT = "usagefoundry uf_session hmac-sha256 v2";
const SESSION_KEY_ITERATIONS = 600_000;

/**
 * The derived key, kept for as long as the token it came from is the same one.
 *
 * Deriving on every request would put the guess's whole cost on every page and
 * every poll. The promise is what is kept, so a burst of first requests after a
 * boot waits on one derivation rather than starting one each. On `globalThis`
 * for the reason every long-lived module state here is: a dev reload re-runs
 * this module, and each re-run would pay the derivation again. The comparison
 * is against a process-level configuration value rather than anything a caller
 * supplies, so there is nothing here for a timing attack to learn.
 */
const store = globalThis as unknown as {
  __ufSessionKey?: { material: string; key: Promise<CryptoKey> };
};

function sessionKey(material: string): Promise<CryptoKey> {
  const cached = store.__ufSessionKey;
  if (cached && cached.material === material) return cached.key;
  const key = deriveSessionKey(material);
  store.__ufSessionKey = { material, key };
  // A rejected derivation must not be what every later request is handed.
  key.catch(() => {
    if (store.__ufSessionKey?.key === key) store.__ufSessionKey = undefined;
  });
  return key;
}

async function deriveSessionKey(material: string): Promise<CryptoKey> {
  const encoder = new TextEncoder();
  const base = await crypto.subtle.importKey(
    "raw",
    encoder.encode(material),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: encoder.encode(SESSION_KEY_SALT),
      iterations: SESSION_KEY_ITERATIONS,
    },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
}

async function sign(payload: string, material: string): Promise<string> {
  const signature = await crypto.subtle.sign(
    "HMAC",
    await sessionKey(material),
    new TextEncoder().encode(payload),
  );
  return toBase64Url(new Uint8Array(signature));
}

/** 32 random bytes, `mintCapability`'s size and for its reason. */
export function newSessionId(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

/**
 * The cookie value for a session. Never the token, and never something the
 * token can be read back out of, or cheaply tested against.
 */
export async function mintSessionCookie(
  id: string,
  expiresAt: number,
  material: string,
): Promise<string> {
  // PBKDF2 takes an empty password where an HMAC key import refused one, so
  // without this a cookie would be minted under a key anybody can derive.
  if (!material) {
    throw new Error("mintSessionCookie: refusing to sign a session with an empty key; UF_AUTH_TOKEN is unset.");
  }
  const payload = `${VERSION}.${id}.${Math.floor(expiresAt / 1000)}`;
  return `${payload}.${await sign(payload, material)}`;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * What a cookie value proves, or null.
 *
 * Null for every reason there is — wrong shape, wrong version, unparseable
 * expiry, bad signature, expired — because the caller's only useful question is
 * whether to let the request through, and a gate that distinguished "forged"
 * from "stale" in its return type would be a gate with two ways to be wrong.
 */
export async function readSessionCookie(
  value: string,
  material: string,
  now: number,
): Promise<SessionClaim | null> {
  // An empty token derives a key like any other, which anybody can derive too.
  // Unreachable today — the gate returns before this on an empty token — and
  // cheap to make unreachable by construction.
  if (!value || !material) return null;

  const parts = value.split(".");
  if (parts.length !== 4) return null;
  const [version, id, exp, signature] = parts;
  if (version !== VERSION || !id || !exp || !signature) return null;

  const expiresAt = Number(exp);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) return null;

  // Signature before expiry, so an attacker learns nothing from how long the
  // answer took about whether the id they guessed was ever a real one.
  const expected = await sign(`${version}.${id}.${exp}`, material);
  if (!constantTimeEqual(signature, expected)) return null;

  if (expiresAt * 1000 <= now) return null;
  return { id, expiresAt: expiresAt * 1000 };
}

/**
 * Whether to set `Secure` on the cookie being issued.
 *
 * It was unconditionally off, under a comment whose reasoning is right for a
 * laptop on `http://localhost` and wrong for the deployment this app is for: a
 * cookie without `Secure` is sent over any plain-HTTP request to the same host,
 * which is exactly the downgrade the flag exists to stop. Behind a TLS
 * terminator the request reaching this process is plain HTTP, so the protocol
 * on the URL cannot answer on its own and `x-forwarded-proto` is what does.
 *
 * The override is both ways round on purpose. `"1"` is for a terminator that
 * does not set the header; `"0"` is for the one case where getting this wrong
 * locks the operator out — a browser will not send a `Secure` cookie back over
 * HTTP, so a false positive is an install where signing in appears to work and
 * every subsequent request is unauthenticated.
 */
export function cookieIsSecure(o: {
  forwardedProto: string | null;
  protocol: string;
  override: string;
}): boolean {
  if (o.override === "1") return true;
  if (o.override === "0") return false;
  // A proxy chain appends, so the client-facing hop is the first entry.
  const hop = (o.forwardedProto ?? "").split(",")[0].trim().toLowerCase();
  if (hop) return hop === "https";
  return o.protocol === "https:";
}
