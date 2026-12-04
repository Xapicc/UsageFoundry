# Verification: Security and sandboxing — which browser requests the session cookie authorises, which the gate refuses with no token, and which images a page may load

[← Verification index](../verification.md)

## Verified

- **A page on another port is refused and the app's own pages are not, in
  Chromium against the standalone bundle, 2026-10-06.** Board task `0fa08b16`,
  commit `88f33a2` on `3d325d3`. `npm run build`'s `server.js` ran on
  `HOSTNAME=0.0.0.0`, port 39217, with a scratch `DATA_DIR` and a token. Global
  Playwright's Chromium signed in through the `/login` form, sent a same-origin
  `fetch` POST to `/api/tasks`, then opened a page on port 39218 that sent
  `no-cors` `text/plain` POSTs to `/api/tasks` and `/api/runs`. Over
  `localhost`, sign-in was 200 with `Sec-Fetch-Site: same-origin`, the
  own-page POST was 200, and both cross-port POSTs were 403. A 403 and not a
  401 means the cookie arrived and was valid. Over `uf.lan`, mapped to
  loopback, Chromium sent `Origin` and no `Sec-Fetch-Site`, because the origin
  is not trustworthy. The results were the same, and the own-page 200 there
  depended on the `Host` header, because `nextUrl` was `0.0.0.0:39217`. A
  bearer read afterwards listed only the own-page task. Caveat: not run through
  `docker compose` or a reverse proxy.

- **With no token the gate refuses a cross-port change and serves the app's
  own and the operator MCP, against the standalone bundle, 2026-12-03.**
  Audit M6, on `4a0707ea` plus this change. `npm run build`'s `server.js` ran on
  `127.0.0.1:3872` with `UF_ALLOW_NO_AUTH=1`, a blank token and a scratch
  `DATA_DIR`, driven by Node `fetch` with the headers Chromium sent in the entry
  above. A `no-cors` `text/plain` POST to `/api/runs` and a PUT to
  `/api/settings` carrying `Origin: http://localhost:5173` and
  `Sec-Fetch-Site: same-site` were both 403. A same-origin JSON POST to
  `/api/runs` reached the route (its own 400 for an empty body), and so did a
  same-origin body-less POST to `/api/models/discovery` (200). An `initialize`
  to `/api/operator/mcp` with no `Origin` was 200, and `/` carried the new
  banner. Caveat: headers were set by hand rather than sent by a page in a
  browser, and the run was not through `docker compose`.

- **A model-written remote image is a link and fetches nothing, and
  `img-src 'self' data:` breaks no page, in Chromium against the standalone
  bundle, 2026-12-03.** The commit adding `imageSource` and the header, on
  `4a0707ea`; `npm run build`'s `server.js` on `127.0.0.1:39517` with a scratch
  `DATA_DIR` and a token, global Playwright's Chromium sending it as a bearer.
  Every response carried `frame-ancestors 'none'; img-src 'self' data:`.
  Images created on `/chat` by script: `/icon.svg` and a `data:image/gif`
  loaded, and `https://example.com/p.png?d=secret` was refused with a
  `securitypolicyviolation` event and a console error, so a policy too tight
  for something a page draws shows up in `npm run smoke-pages`, which fails on
  one. `/knowledge` with its note route answered by a fixture whose body held
  a same-origin, a `data:` and two remote `![](…)`: the first two were drawn
  and loaded — the same-origin one only after hydration, as designed — the
  remote two were their alt text and a link, and the page requested nothing
  off its origin. `npm run smoke-pages` then passed 144 of 144 loads.
  **Caveat:** signed out, `/icon.svg` is a 307 to `http://localhost:…/login`,
  another origin when the page is on `127.0.0.1`, so the policy refuses that
  redirect where before it fetched a login page as an image; `/login` logged no
  console error over either host.

## Not yet verified by hand

- **The no-token refusal from a real page in a browser, the rebinding page
  included.** The 2026-12-03 entry set Chromium's headers by hand. The gate now
  refuses by `Host` as well as by origin (`hostServedByThisInstall`,
  `src/middleware.ts`; the rule is in
  `docs/agent/security/no-token-installs.md`), and `src/middleware.test.ts`
  pins that decision — including a rebinding request that adds
  `x-forwarded-host: 127.0.0.1` to itself, which the whole-branch run measured
  to fail against a check that let *any* named destination pass and to pass
  against the one that refuses when any is unserved — but with headers set by hand at the edge gate, so no
  browser, no container and no proxy has run against it and the behaviour below
  is expected rather than measured. A page that rebinds its hostname to the
  app's address is now expected to be refused, because its `Host` is its own
  name and that name is on no allowlist. Settle: repeat the 2026-10-06 two-port
  Playwright run with `UF_ALLOW_NO_AUTH=1` and no sign-in, expecting 403 on both
  cross-port POSTs; then map a second name to `127.0.0.1` in `/etc/hosts`, serve
  a page from it on the app's port, and expect its POST to `/api/tasks` to be
  403 with a sentence naming `UF_PUBLIC_URL`. The other half matters as much:
  set `UF_PUBLIC_URL` to that name and expect the same page to be served again,
  because that is the setting a legitimate DNS-name install now needs and nothing
  yet shows it works end to end.

- **A reverse proxy at `UF_PUBLIC_URL` that rewrites `Host`, and browsers
  other than Chromium.** No proxy was put in front, and only Chromium ran.
  Firefox and Safari are expected to omit `Sec-Fetch-Site` for an untrustworthy
  origin, as Chromium does, and so to reach the `Origin` fallback on a
  plain-http install. Settle: put nginx with `proxy_pass http://127.0.0.1:3000`
  and no `proxy_set_header Host` in front, on plain http under a non-loopback
  name so no `Sec-Fetch-Site` is sent. Set `UF_PUBLIC_URL` to that URL, sign in
  through it and save Settings, then repeat with `UF_PUBLIC_URL` blank and
  expect a 403 on the save.

- **A remote image in a real chat turn or work-cycle report, and
  `img-src` in browsers other than Chromium.** The renderer was seen on the
  knowledge page through a fixture; the chat and run pages render the same
  component and were reached only by `Markdown.test.tsx`. Settle: ask the
  chat to reply with `![x](https://example.com/x.png?d=1)` in Firefox and
  Safari, and expect the alt text and a link, no request to `example.com` in
  the network panel, and the policy's violation in the console if the
  renderer is bypassed.
