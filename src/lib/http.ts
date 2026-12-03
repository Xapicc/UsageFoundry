import { gzip } from "node:zlib";
import { promisify } from "node:util";

/**
 * JSON responses for the routes a page polls.
 *
 * `export const dynamic = "force-dynamic"` governs Next's *own* server-side
 * caching and puts nothing on the wire, so a polled route answers with no
 * freshness information and no validator — which leaves every cache between
 * the browser and the app free to decide for itself. That is only ever
 * noticed as a page that stopped updating, and on the chat page the state it
 * can freeze on is `thinking`, which disables the composer: a spinner that
 * never clears and a thread that cannot be typed into.
 *
 * `no-store` rather than `no-cache` because there is nothing here worth
 * revalidating — every one of these bodies describes a row that may have
 * changed since the last poll, which is the reason it is being polled.
 */
export function jsonNoStore(body: unknown, init?: ResponseInit): Response {
  const headers = new Headers(init?.headers);
  headers.set("Cache-Control", "no-store");
  return Response.json(body, { ...init, headers });
}

/** A parsed JSON value that fields can be read off: not null, not an array. */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What a value that is not the expected JSON shape is, for a refusal's sentence. */
export function jsonKind(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  if (typeof value === "object") return "an object";
  return `a ${typeof value}`;
}

/**
 * Why a value that has to be text when it is given is not, or null when it is
 * text or absent (`null` counts as absent).
 *
 * The one sentence for it, asked by `optionalStringField` for a request body
 * and by the board's and the chat's doors for a value that never was a body
 * field — a tool argument, a note — so a wrong type reads the same whichever
 * door it came through. It describes the value rather than echoing it, since
 * the object a model sent as a prompt can be a brief's length.
 */
export function notStringRefusal(key: string, value: unknown): string | null {
  if (value === undefined || value === null || typeof value === "string") return null;
  return `"${key}" has to be a string when it is given; got ${jsonKind(value)}.`;
}

/**
 * A text field that may be absent, or the sentence refusing it. Absent and
 * `null` both read as not given.
 *
 * `readJsonObject` checks the top level only, and the line this replaces,
 * `String(body.x ?? "")`, turned an object into "[object Object]" and an array
 * into "a,b" — on `POST /api/runs`, a billed run whose task was exactly that.
 */
export function optionalStringField(
  body: Record<string, unknown>,
  key: string,
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  const value = body[key];
  const refusal = notStringRefusal(key, value);
  if (refusal) return { ok: false, error: refusal };
  return { ok: true, value: typeof value === "string" ? value : undefined };
}

/**
 * An object field that may be absent, or the sentence refusing it. Absent and
 * `null` both read as not given.
 *
 * The line this replaces, `(body.x ?? {}) as Record<string, unknown>`, let a
 * string or a number through to code that tests it with `in`, which throws: a
 * 500, audited as one, for the caller's mistake.
 */
export function optionalObjectField(
  body: Record<string, unknown>,
  key: string,
): { ok: true; value: Record<string, unknown> | undefined } | { ok: false; error: string } {
  const value = body[key];
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (!isJsonObject(value)) {
    return { ok: false, error: `"${key}" has to be an object when it is given; got ${jsonKind(value)}.` };
  }
  return { ok: true, value };
}

/**
 * A request body that is a JSON object, or the 400 refusing it.
 *
 * The pattern this replaces, `(await req.json().catch(() => ({}))) as
 * Record<string, unknown>`, covered a body that does not parse and not one
 * that parses to something other than an object. The literal body `null`
 * resolves to `null`, the next property read throws, and the route answers —
 * and audits — a 500 for what was the caller's mistake. A body that does not
 * parse is refused here too rather than read as `{}`, because `{}` is a real
 * request on some routes: on `PATCH /api/tasks/[id]` it is "change nothing",
 * so a garbled body there answered 200 as though the edit had landed.
 */
export async function readJsonObject(
  request: Request,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    return {
      ok: false,
      response: Response.json(
        { error: "The body has to be a JSON object; this one did not parse as JSON." },
        { status: 400 },
      ),
    };
  }
  if (!isJsonObject(parsed)) {
    return {
      ok: false,
      response: Response.json(
        { error: `The body has to be a JSON object; got ${jsonKind(parsed)}.` },
        { status: 400 },
      ),
    };
  }
  return { ok: true, body: parsed };
}

/**
 * The most `/api/login` and `/api/logout` will hold of a body.
 *
 * Both are exempt from the edge gate, so whoever reaches them has proved
 * nothing, and both used to `req.json()` whatever arrived. What either is ever
 * sent is a few dozen bytes — `{"token":"…"}` with a token `openssl rand -hex 32`
 * printed, or `{"all":true}` — so 64 KiB is room for any token anybody would
 * put in `.env` and nothing like room for a body meant to exhaust the process.
 */
export const MAX_CREDENTIAL_BODY_BYTES = 64 * 1024;

/** What `readCappedBody` answers: the whole body, or a refusal to hold it. */
export type CappedBody = { ok: true; text: string } | { ok: false };

/**
 * Read a request body, refusing rather than buffering past `maxBytes`.
 *
 * The count runs over the bytes as they arrive, because a limit checked after
 * `req.json()` has already paid for the thing it exists to refuse — the body
 * is in memory and parsed by the time such a check could read a length.
 *
 * `Content-Length` is deliberately not the check. It is absent under
 * `Transfer-Encoding: chunked` and it is the sender's own claim either way, so
 * the running count has to exist regardless and a header test could only ever
 * be an optimisation on top of it.
 *
 * Only the size refusal is a return value. A read that fails for any other
 * reason — a connection that died mid-body — still throws, so the caller's
 * existing handling of a body it could not read is unchanged.
 *
 * The limit is the caller's, because it is a statement about one route: how
 * much this process — which also runs every agent, the run loop and SQLite —
 * will hold for that route's caller. Each one names its number where it calls.
 *
 * It bounds the route and nothing upstream of it. Because `middleware.ts`
 * exists, Next tees every request body for it and buffers up to its
 * `middlewareClientMaxBodySize`, 10 MB by default, before a handler reads a
 * byte, and logs a warning past that: measured on the standalone build
 * (2026-12-03). So a body this refuses at 64 KiB has still been read to 10 MB
 * by the time it is refused; what this saves is the parse and the route's own
 * copy, not that.
 */
export async function readCappedBody(req: Request, maxBytes: number): Promise<CappedBody> {
  if (!req.body) return { ok: true, text: "" };

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      // Drop the remainder rather than draining it: reading what has already
      // been refused is the cost this cap was put here to avoid.
      await reader.cancel();
      return { ok: false };
    }
    chunks.push(value);
  }

  return { ok: true, text: Buffer.concat(chunks).toString("utf8") };
}

const gzipAsync = promisify(gzip);

/**
 * The floor below which gzip is refused.
 *
 * Two measurements, not a guess. Against the running container, the small
 * bodies round-trip through `gzip -6` as 111→120, 169→178, 283→215, 374→264,
 * 586→336: below roughly 250 bytes the deflate header and the trailer cost
 * more than the redundancy they buy, and the answer comes back *larger*. That
 * puts the break-even near 250, which would be the floor if bytes were the
 * only thing being spent.
 *
 * They are not, and the second measurement is the one that sets the number. A
 * body under one TCP segment — an Ethernet MSS is about 1460 bytes — already
 * crosses the wire in a single packet, so compressing it saves no round trip
 * at all; what it costs is a threadpool hop, a second allocation of the whole
 * body, and a `Vary` that splits any cache entry in front of the app in two.
 * 1400 is one segment with room for the headers, and every route this is
 * wired into answers either far below it (`/api/knowledge/note` on a missing
 * path, 59 bytes) or far above it (`/api/runs`, 175 KB after the list trim, and
 * `/api/usage`, measured at 54,512 bytes against a live build). Nothing here
 * sits near the line, which is why the exact value is not delicate.
 */
const GZIP_FLOOR_BYTES = 1400;

/**
 * Whether a body of this size may be gzipped for a client sending this
 * `Accept-Encoding`.
 *
 * Split out from the response builder because it is the whole of the decision
 * and its failure mode is silent in both directions: refusing gzip where it
 * was wanted just makes responses large again, and *offering* it to a client
 * that asked for `identity` — or spelled `gzip;q=0`, which is the documented
 * way to refuse a coding it nonetheless has to name — hands back a body that
 * client will not decode. Both look like a working server.
 *
 * `q=0` means "not acceptable", and an explicit `gzip` entry outranks a `*`
 * however the two are ordered, per RFC 9110 §12.5.3. An absent header is not
 * a wildcard here: it means the client never said, and a client that never
 * said gets the bytes it can certainly read.
 */
export function acceptsGzip(acceptEncoding: string | null | undefined): boolean {
  if (!acceptEncoding) return false;

  let wildcard: boolean | null = null;
  for (const part of acceptEncoding.split(",")) {
    const [token, ...params] = part.split(";");
    const coding = token.trim().toLowerCase();
    if (coding !== "gzip" && coding !== "*") continue;

    const q = params
      .map((p) => p.trim().toLowerCase())
      .find((p) => p.startsWith("q="));
    // A malformed weight is treated as a refusal rather than as absent: the
    // client wrote something about this coding and it could not be read.
    const weight = q === undefined ? 1 : Number(q.slice(2));
    const acceptable = Number.isFinite(weight) && weight > 0;

    if (coding === "gzip") return acceptable;
    wildcard = acceptable;
  }
  return wildcard === true;
}

export function shouldGzip(
  byteLength: number,
  acceptEncoding: string | null | undefined,
): boolean {
  if (byteLength < GZIP_FLOOR_BYTES) return false;
  return acceptsGzip(acceptEncoding);
}

/**
 * A JSON response, gzipped when the client accepts it and the body is worth
 * the pass. Otherwise byte-identical to what `NextResponse.json` would have
 * sent, minus the encoding headers.
 *
 * ## Why this exists at all
 *
 * Next installs its `compression` hook on **every** request — `router-server.js`
 * calls it unconditionally unless `config.compress === false`, which this app
 * does not set — and HTML from this same server does come back gzipped. No
 * `/api` response ever did, and the tell was the absent `Vary: Accept-Encoding`
 * rather than the absent `Content-Encoding`: the hook sets `Vary` *before* it
 * checks the size threshold, so a response missing `Vary` never reached the
 * threshold check.
 *
 * The reason is not that route handlers flush their own headers — they do, in
 * `pipe-readable.js`, but that happens through the patched `writeHead` and the
 * hook fires normally. It is that `sendResponse` copies a route handler's
 * headers across with `NodeNextResponse.appendHeader`, which stores **every**
 * value as an array (`base-http/node.js`): the raw response then holds
 * `content-type: ['application/json']`, `compression`'s default filter asks
 * `compressible()` about it, and `compressible()` returns false for anything
 * that is not a string. Every app-router route handler in this version is
 * filtered out of compression by a one-element array. Reproduced against
 * Next 15.5.23's own `sendResponse` and its own bundled `compression`, with
 * `DEBUG=compression` printing `not compressible` then `no compression:
 * filtered` for the handler path and `gzip compression` for a plain
 * `res.end()` on the same server.
 *
 * That also means this helper cannot be double-compressed: the hook bails on
 * the array before it looks at anything else, and were a future Next to fix
 * `appendHeader`, the next thing it checks is `Content-Encoding !== identity`,
 * which this sets. Both roads end in `nocompress`.
 *
 * ## Why the async zlib
 *
 * `gzipSync` would be one line shorter and is refused. This process runs the
 * fleet: twenty-five agents' worth of guards, the SSE bus, and the run loop's
 * own budget checks all live on this event loop, and a guard that evaluates
 * late is a run that spends past its limit. Measured here, `gzipSync` on an
 * 8.8 MB body blocks for 30.6 ms and fires **zero** timer callbacks while it
 * does, against 43 in an idle 50 ms; a 698 KB body blocks for 10 ms. The
 * promisified form costs the same wall clock (28.7 ms and 10.3 ms) and spends it
 * on the libuv threadpool instead. Those two bodies were `/api/knowledge/graph`
 * and `/api/runs` as they stood before the payload trims landed in the same
 * pass; they are cited as sizes rather than as routes, because neither route
 * answers with that many bytes any more. Note
 * that the threadpool is four wide by default and shared with every `fs` call
 * this app makes, which is the reason for the size floor above as much as the
 * byte count is.
 *
 * ## Vary
 *
 * Set on the uncompressed branch too. Nothing caches in front of a stock
 * install — compose binds 127.0.0.1 and the browser is the only client — but
 * an operator terminating TLS in front of this app is exactly the deployment
 * `next.config.ts` already sends HSTS for, and a shared cache that stored one
 * client's gzipped `/api/runs` and served it to a client that did not ask for
 * gzip would hand over a body that client cannot read. Announcing it on one
 * branch only is the version of that bug that survives testing, because the
 * response you test with is the compressed one.
 */
export async function jsonMaybeGzipped(
  request: Request,
  body: unknown,
  init?: ResponseInit,
): Promise<Response> {
  const raw = Buffer.from(JSON.stringify(body), "utf8");

  const headers = new Headers(init?.headers);
  headers.set("Content-Type", "application/json");
  headers.append("Vary", "Accept-Encoding");

  if (!shouldGzip(raw.byteLength, request.headers.get("accept-encoding"))) {
    return new Response(raw, { ...init, headers });
  }

  const packed = await gzipAsync(raw);
  headers.set("Content-Encoding", "gzip");
  // Safe to state because the whole body is in hand: a Content-Length that
  // disagreed with what is written would break the connection rather than the
  // page. Route handlers otherwise answer chunked, so this is also what lets
  // a browser draw a progress bar on the 494 KB graph.
  headers.set("Content-Length", String(packed.byteLength));
  return new Response(packed, { ...init, headers });
}
