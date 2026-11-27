/**
 * Where the browser says a request came from: this app's own pages, a page
 * somewhere else, or nothing said at all.
 *
 * The session cookie cannot answer this on its own. `SameSite=Lax` is decided
 * by *site*, and a site ignores the port, so a page on `localhost:5173` — an
 * agent's dev server, which the operator opens — gets the cookie attached to a
 * `no-cors` POST whose `text/plain` body needs no preflight.
 *
 * `Sec-Fetch-Site` comes first because the browser computes it from the URLs
 * it actually holds, so no proxy in between can make it wrong. It is only sent
 * to a trustworthy origin, though, so a LAN install over plain http never sees
 * it and falls through to `Origin`. That is compared against the host the
 * browser addressed — `Host`, or a proxy's `x-forwarded-host`, as Next's own
 * server-action check does — and not against the request URL, which in
 * production is the server's bind address rather than anything a browser typed.
 * Trusting those headers costs nothing: a page cannot set either one without a
 * preflight this app never answers, and a client that can is not borrowing
 * anybody's cookie. `UF_PUBLIC_URL` covers a proxy that rewrites `Host` and
 * forwards nothing.
 *
 * The rule the sign-in gate in `src/middleware.ts` applies to a cookie. Do not
 * point `/api/mcp` at it: that route guards a capability, not a cookie, and its
 * threat is a DNS-rebound page, whose `Origin` and `Host` are the attacker's —
 * so the `Host` comparison here lets it through, where the gate's own origin
 * check needs exactly that comparison to find the app's pages behind a proxy.
 * The route answers its origin with a fixed loopback-and-public list of its own
 * (`MCP_ORIGIN_HOSTS` in `route.ts`); the two rules stay apart on purpose.
 *
 * Edge-safe by construction — string and URL handling, no imports — so the
 * middleware's edge runtime may import it the way it imports `lib/sessionToken`.
 * A plain `Request` is the whole of what the function needs, and a
 * `NextRequest` is a `Request`.
 */

function hostOf(url: string): string | null {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

export function requestSource(req: Request): "own" | "elsewhere" | "unstated" {
  const site = req.headers.get("sec-fetch-site");
  if (site !== null) return site === "same-origin" || site === "none" ? "own" : "elsewhere";

  const origin = req.headers.get("origin");
  if (origin === null) return "unstated";
  // `req.url`'s host rather than `req.nextUrl`'s: the same value, and it keeps
  // the function on a plain `Request`, which the gate's `NextRequest` is.
  const ownHosts = [
    hostOf(req.url),
    req.headers.get("host"),
    req.headers.get("x-forwarded-host")?.split(",")[0].trim(),
    hostOf(process.env.UF_PUBLIC_URL ?? ""),
  ].filter((host): host is string => !!host).map((host) => host.toLowerCase());
  const host = hostOf(origin);
  return host !== null && ownHosts.includes(host) ? "own" : "elsewhere";
}
