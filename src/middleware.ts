import { NextResponse, type NextRequest } from "next/server";
// Edge-safe by construction: Web Crypto and string handling, no node builtins
// and no lib/config. That is what lets the gate below decide about a cookie
// without a database it cannot reach — see the note in that file.
import { SESSION_COOKIE, readSessionCookie } from "./lib/sessionToken";
// Edge-safe for the same reason: the limiter's decision is pure, and the state
// it decides from lives in this runtime's own memory.
import { checkBearerAllowed, recordBearerFailure } from "./lib/bearerLimiter";

/**
 * Shared-secret gate.
 *
 * This app holds Claude credentials and can execute an agent with write access
 * to mounted code, so it is not something to leave open on a LAN. Auth is on
 * whenever UF_AUTH_TOKEN is set; leaving it unset makes the server refuse to
 * boot unless UF_ALLOW_NO_AUTH=1 says the operator meant it, so an unset token
 * reaching this function is a state somebody chose and every page announces.
 * Chosen or not, it does not switch off the cross-origin check below: that one
 * decides where a change came from rather than who sent it, and needs no token.
 *
 * Two credentials, and they are deliberately different things. The bearer
 * header is UF_AUTH_TOKEN itself — what a script presents. The cookie is a
 * signed session handle that is *not* the token and cannot be replayed as one,
 * which is the whole of what changed: it used to be a thirty-day plaintext copy
 * of the master secret sitting in a browser jar.
 *
 * The per-turn and per-run capabilities two of the exempted paths below take
 * are neither of those, which is why each of those is checked in its own route.
 * The read-only credential a third one takes is a third thing again, and is
 * what makes that exemption conditional on it existing at all.
 *
 * Runs in the edge runtime, so it reads process.env directly rather than
 * importing lib/config (which pulls in node:os / node:path).
 */

function timingSafeEqual(a: string, b: string): boolean {
  // Length is not secret here, but keep the comparison constant-time over the
  // shorter of the two to avoid leaking a prefix match.
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function changesState(req: NextRequest): boolean {
  return req.method !== "GET" && req.method !== "HEAD";
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

/**
 * Where the browser says a request came from: this app's own pages, a page
 * somewhere else, or nothing said at all.
 *
 * The cookie cannot answer this. `SameSite=Lax` is decided by *site*, and a
 * site ignores the port, so a page on `localhost:5173` — an agent's dev server
 * the operator opened — gets the cookie attached to its `no-cors` POST, and a
 * `text/plain` body needs no preflight to be sent.
 *
 * `Sec-Fetch-Site` comes first because the browser computes it from the URLs
 * it actually holds, so no proxy in between can make it wrong. It is only sent
 * to a trustworthy origin, though, so a LAN install over plain http never sees
 * it and falls through to `Origin`. That is compared against the host the
 * browser addressed — `Host`, or a proxy's `x-forwarded-host`, as Next's own
 * server-action check does — and not against `nextUrl`, which in production is
 * the server's bind address rather than anything a browser typed. Trusting
 * those headers costs nothing here: a page cannot set either one without a
 * preflight this app never answers, and a client that can is not borrowing
 * anybody's cookie. `UF_PUBLIC_URL` covers a proxy that rewrites `Host` and
 * forwards nothing.
 */
function requestSource(req: NextRequest): "own" | "elsewhere" | "unstated" {
  const site = req.headers.get("sec-fetch-site");
  if (site !== null) return site === "same-origin" || site === "none" ? "own" : "elsewhere";

  const origin = req.headers.get("origin");
  if (origin === null) return "unstated";
  const ownHosts = [
    req.nextUrl.host,
    req.headers.get("host"),
    req.headers.get("x-forwarded-host")?.split(",")[0].trim(),
    hostOf(process.env.UF_PUBLIC_URL ?? ""),
  ].filter((host): host is string => !!host).map((host) => host.toLowerCase());
  const host = hostOf(origin);
  return host !== null && ownHosts.includes(host) ? "own" : "elsewhere";
}

/**
 * Whether a `Host` names somewhere this install can actually be reached.
 *
 * This is the DNS-rebinding defence, and it is here rather than in
 * `requestSource` because the two answer different questions. There, the
 * origin is compared against the host the browser addressed — which a page
 * that rebound its own name onto this machine passes, since `Origin` and
 * `Host` then carry the same name and plain http sends no `Sec-Fetch-Site`.
 * Here nothing from the request is trusted as a match: the name has to be one
 * of the four kinds below, and a name invented for the attack is none of them.
 *
 * The port is deliberately not compared. A hostname is what a rebinding attack
 * has to invent; a port is not, and refusing on one would break the install a
 * proxy fronts on another.
 *
 * Only the no-token branch asks this, and that is the decision. With a token
 * set the rebound origin never holds the session cookie, so it reaches nothing,
 * and a refusal by `Host` would buy nothing while locking out every install a
 * reverse proxy rewrites `Host` on.
 */
function hostServedByThisInstall(host: string): boolean {
  let hostname: string;
  try {
    // The scheme is a placeholder: a bare `evil.example:3000` would parse as a
    // non-special scheme with an empty hostname. `URL` lowercases and
    // IDNA-encodes, so the configured names below are read the same way.
    hostname = new URL(`http://${host}`).hostname;
  } catch {
    return false;
  }

  // Loopback by any name: `localhost` and its subdomains (`*.localhost` is
  // resolved locally by every mainstream resolver), and the two literal forms.
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "127.0.0.1" ||
    hostname === "::1"
  ) {
    return true;
  }
  // Any IP literal. A rebinding attack needs a DNS name — the whole point is
  // that the name resolves to this machine and does not belong to it — so a
  // request addressed to an address is not one, and this is what keeps a LAN
  // install bound to `0.0.0.0` and reached by address working.
  const labels = hostname.split(".");
  if (labels.length === 4 && labels.every((label) => /^\d{1,3}$/.test(label))) return true;
  // An IPv6 literal, which `URL` keeps in brackets; nothing else has them.
  if (hostname.startsWith("[") && hostname.endsWith("]")) return true;

  // The names the operator says this install is reached by, for the DNS names
  // that are genuinely theirs: a Tailscale MagicDNS name, an `/etc/hosts`
  // entry, a reverse proxy's public hostname. `MCP_SELF_URL` is left out when
  // unset because its default is `127.0.0.1`, already allowed above.
  for (const url of [process.env.UF_PUBLIC_URL ?? "", process.env.MCP_SELF_URL ?? ""]) {
    try {
      if (new URL(url).hostname === hostname) return true;
    } catch {
      // Unparseable or unset. A configured address that cannot be read is not
      // a name this install serves, and guessing one would be worse.
    }
  }
  return false;
}

function hostRefusal(seen: string) {
  return NextResponse.json(
    {
      error: `Request refused: it arrived at ${seen}, which is not a name this install serves, and with no UF_AUTH_TOKEN set nothing else tells it apart from a page that rebinds its own hostname to this machine. Reach the app by loopback or by its IP address, or set UF_PUBLIC_URL to the address you use.`,
    },
    { status: 403 },
  );
}

function crossOriginRefusal(req: NextRequest) {
  const site = req.headers.get("sec-fetch-site");
  const origin = req.headers.get("origin");
  const seen =
    site !== null ? `Sec-Fetch-Site: ${site}` : origin !== null ? `Origin: ${origin}` : "no Origin header";
  return NextResponse.json(
    { error: `Cross-origin request refused: a change has to come from this app's own pages, and this one came with ${seen}.` },
    { status: 403 },
  );
}

export async function middleware(req: NextRequest) {
  const token = process.env.UF_AUTH_TOKEN ?? "";
  // No token is no credential, so nothing here can tell the operator from
  // anything else that reaches the port — the agents this app runs included,
  // which share its loopback. What is still knowable is what the browser says
  // about where a change came from, and that is what used to be skipped: this
  // line returned before the check below ever ran, so a page on another port or
  // another site could post `text/plain` to `/api/runs` with no preflight and
  // start a billed run on an install bound to loopback. A change the browser
  // marks as from elsewhere is refused, on every path, as it is with a token.
  // One naming no origin at all is let by, unlike on the cookie branch below:
  // that is the operator's MCP client, a script or a curl, and with no token
  // there is nothing better for any of them to present.
  if (!token) {
    // What the origin check below cannot see: a page that rebound its own name
    // onto this machine's address is same-origin to the browser, so `Origin`
    // and `Host` agree, and over plain http no `Sec-Fetch-Site` contradicts
    // them. With no cookie there is nothing for such a page to be missing
    // either, so it reads every route here as well as writing to them. The
    // `Host` the request arrived on is the one name it cannot make agree by
    // accident, and it is judged against the four kinds of name this install is
    // reached by rather than against anything else in the request.
    //
    // Every method, and not only a state change: the read half is the same hole.
    //
    // `x-forwarded-host` is in the list because a proxy's real destination is,
    // but it is **not** a signal worth one name passing on: a rebinding page is
    // same-origin by definition, a same-origin `fetch` never preflights, and
    // `X-Forwarded-Host` is not on the Fetch spec's forbidden-header list, so
    // the page sets it itself — and Next does not overwrite a client's value
    // (`base-server.js` uses `req.headers['x-forwarded-host'] ??= ...`). So the
    // judgement below is `every`: one named destination the install does not
    // serve is enough to refuse, and an attacker's extra header cannot lift a
    // request that `Host` already refuses.
    const named = [
      req.headers.get("host"),
      req.headers.get("x-forwarded-host")?.split(",")[0].trim(),
    ].filter((host): host is string => !!host);
    // A request naming no destination at all has nothing to rebind. `nextUrl`
    // stands in for it and is the server's own address in production — an IP
    // literal, which is allowed — so this line decides nothing real either way.
    const judged = named.length > 0 ? named : [req.nextUrl.host];
    if (!judged.every(hostServedByThisInstall)) return hostRefusal(judged.join(", "));

    if (changesState(req) && requestSource(req) === "elsewhere") return crossOriginRefusal(req);
    return NextResponse.next();
  }

  const { pathname } = req.nextUrl;
  // The two credential-free doors refuse only a page the browser says is
  // somewhere else. A sign-in guess posted through the operator's own browser
  // reaches a port its author may not, and spends the install-wide sign-in
  // bucket that locks the operator out as well; a sign-out from there ends the
  // operator's sessions. A client that names no origin at all is not a page in
  // anybody's browser, holds nothing ambient to borrow, and can already reach
  // these routes directly — so it is let by, unlike on the cookie branch below.
  if (pathname === "/login" || pathname === "/api/login") {
    if (changesState(req) && requestSource(req) === "elsewhere") return crossOriginRefusal(req);
    return NextResponse.next();
  }

  // Ending a session must not need one: a cookie whose signature has gone stale
  // is exactly the cookie somebody is trying to clear, and the route revokes
  // only the id it is handed.
  if (pathname === "/api/logout") {
    if (changesState(req) && requestSource(req) === "elsewhere") return crossOriginRefusal(req);
    return NextResponse.next();
  }

  // The orchestrator chat's tool endpoint authenticates itself, because the
  // credential it takes is not this one: it is a capability minted per chat
  // turn and revoked when that turn's child exits, so a leaked copy opens
  // nothing afterwards — where UF_AUTH_TOKEN opens every route in the app for
  // as long as it is set. That check needs SQLite and module state, neither of
  // which exists in the edge runtime, so it cannot happen here.
  //
  // This is an exemption from *this* gate, not from authentication. If the
  // check in `/api/mcp` is ever removed, this line makes the whole tool surface
  // public — keep the two together.
  if (pathname === "/api/mcp") {
    return NextResponse.next();
  }

  // The same exemption, for the same reason, for the telemetry a run exports.
  // The exporter used to authenticate with UF_AUTH_TOKEN — which meant this
  // app's master credential sat in the agent's own environment, in a variable
  // `env` prints, for a Claude Code session with `Bash`. It now carries a
  // capability minted per run, revoked when that run's loop ends, opening
  // nothing but writes to that run's own telemetry.
  //
  // Exemption from *this* gate, not from authentication: the route checks the
  // capability itself, and needs SQLite and module state to do it, neither of
  // which exists in the edge runtime. If that check is ever removed, this line
  // makes `otlp_requests` openly writable — keep the two together.
  if (pathname === "/api/otlp/v1/logs") {
    return NextResponse.next();
  }

  // The same exemption, for the same reason, for an operator session's wait on
  // its runs. The credential is a one-use capability `POST /api/runs/watch`
  // minted behind this gate and keeps in module state, so the edge runtime
  // cannot check it. What it opens is the statuses of the runs it names, once,
  // and that is why the wait's `curl` may carry it where it may not carry the
  // master token: in the operator's shell and in the session's transcript.
  //
  // Exemption from *this* gate, not from authentication: the route checks the
  // capability itself. If that check is ever removed, this line makes any run's
  // status openly readable — keep the two together.
  if (pathname === "/api/runs/wait") {
    return NextResponse.next();
  }

  // The container's own liveness probe, which has to work before anyone has a
  // credential and from a `HEALTHCHECK` that has no way to hold one. It is safe
  // to leave open because of what it answers with and only that: counts of runs
  // by status, whether SQLite responds, whether this process owns its data
  // directory, and two timings. No prompt, no folder or mount path, no setting,
  // no token, no model name, nothing read off a transcript.
  //
  // That list is the exemption's whole justification, so it is a constraint on
  // the route rather than a description of it — see the same statement in
  // `health.ts`. Anything added to that payload that is not a count makes this
  // line a second unauthenticated data route.
  if (pathname === "/api/health") {
    return NextResponse.next();
  }

  // The monitor's route, and the last exemption. Conditional, which is what
  // makes it different from every one above: it is exempt only while a
  // *separate* read-only credential exists for it to check, and `/api/status`
  // checks that credential itself.
  //
  // The credential is the whole reason this is not simply behind the gate. The
  // token above is the one that can start billed agents, so polling any other
  // route from a monitoring system means handing a scraper the master key.
  // `UF_STATUS_TOKEN` reaches this route and nothing else. Unset, there is no
  // exemption and the ordinary gate applies — the safe direction, since an
  // operator who never configured one gets a 401 rather than a public endpoint.
  //
  // Keep this line and the check in that route together, exactly as with
  // `/api/mcp` above.
  if (pathname === "/api/status" && (process.env.UF_STATUS_TOKEN ?? "") !== "") {
    return NextResponse.next();
  }

  // The signature proves this server issued it and the signed expiry proves it
  // is still inside its window — neither of which a comparison against the
  // token could say, because the token has no window and every copy of it is
  // identical.
  //
  // What neither proves is who sent it, because the browser attaches the cookie
  // to a request from any page on the same site. So it authorises a change only
  // from this app's own pages, and a request that says nothing about where it
  // came from is refused too: every browser names an origin on a POST, so that
  // is a script holding a cookie, and a script can hold the token instead.
  const cookie = req.cookies.get(SESSION_COOKIE)?.value ?? "";
  if (cookie && (await readSessionCookie(cookie, token, Date.now()))) {
    if (!changesState(req) || requestSource(req) === "own") return NextResponse.next();
    return crossOriginRefusal(req);
  }

  // A bearer is a guess at the master token and is charged like one: check,
  // compare and charge with nothing awaited between them, and once the budget is
  // spent the right token gets the wrong token's answer, so the gate cannot be
  // used as the oracle the sign-in limiter refuses to be. See bearerLimiter.ts
  // for why this budget is not the sign-in one.
  const header = req.headers.get("authorization") ?? "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (bearer) {
    const now = Date.now();
    const verdict = checkBearerAllowed(now);
    if (!verdict.allow) {
      if (pathname.startsWith("/api/")) {
        return NextResponse.json(
          { error: "Unauthorized" },
          {
            status: 429,
            headers: { "retry-after": String(Math.ceil(verdict.retryAfterMs / 1000)) },
          },
        );
      }
    } else if (timingSafeEqual(bearer, token)) {
      return NextResponse.next();
    } else {
      recordBearerFailure(now);
    }
  }

  if (pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const url = req.nextUrl.clone();
  url.pathname = "/login";
  url.search = "";
  return NextResponse.redirect(url);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
