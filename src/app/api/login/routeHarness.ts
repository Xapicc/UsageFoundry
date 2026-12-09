import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before } from "node:test";
import { assertEntered, shortenSleep } from "../../../lib/timerHarness";

/**
 * What `route.test.ts` and `limits.test.ts` drive `POST /api/login` on: a
 * database, with `DATA_DIR` and `UF_AUTH_TOKEN` set before the first import by
 * the `before` that importing this module registers in the importing file's
 * process. `route.test.ts`' docblock says why it opens the database.
 *
 * One harness under two files because `node --test` runs a file's top-level
 * tests one after another and up to one file per core at once: as one file
 * these took 32 s (measured 2026-12-04).
 */
export const TOKEN = "0123456789abcdef0123456789abcdef";

let root: string;
export let route: typeof import("./route");
export let logout: typeof import("../logout/route");
export let sessions: typeof import("../../../lib/sessions");
export let sessionToken: typeof import("../../../lib/sessionToken");
export let dbMod: typeof import("../../../lib/db");

// `route.ts`'s `uniformDelay` is a flat 400 ms timer on every refusal, and the
// cases that drive a lockout send ten or more in sequence, which was most of
// this suite's wall time. No case asserts the delay's length, so that one
// timer, and no other of its length, is collapsed to a tick. What the cases do
// assert is that a refusal waited it out, which `fired` counts: delete the
// `await` and every refusal still reads as one.
export const uniformDelay = shortenSleep({ ms: 400, calledBy: "uniformDelay" }, 0);

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "uf-login-route-"));
  process.env.DATA_DIR = path.join(root, "data");
  process.env.CLAUDE_HOME = path.join(root, "claude");
  process.env.WORKSPACE_ROOT = path.join(root, "workspace");
  process.env.UF_AUTH_TOKEN = TOKEN;
  process.env.UF_COOKIE_SECURE = "";
  // One proxy in front: with none declared no request has a source, and the
  // per-source cases below would have nothing to lock.
  process.env.UF_TRUSTED_PROXY_HOPS = "1";

  const config = await import("../../../lib/config");
  assert.equal(
    config.DATA_DIR,
    process.env.DATA_DIR,
    "config was already loaded by another test file in this process — refusing " +
      "to run against the real database",
  );
  assert.equal(config.AUTH_TOKEN, TOKEN);
  assert.equal(config.TRUSTED_PROXY_HOPS, 1);

  route = await import("./route");
  logout = await import("../logout/route");
  sessions = await import("../../../lib/sessions");
  sessionToken = await import("../../../lib/sessionToken");
  dbMod = await import("../../../lib/db");
});

after(() => {
  uniformDelay.restore();
  fs.rmSync(root, { recursive: true, force: true });
});
after(() => assertEntered(uniformDelay, "/api/login's uniformDelay (400 ms)"));

/** A fresh source per case: the limiter counts per address, so cases must not share one. */
let nextSource = 0;
export const newSource = () => `10.0.0.${++nextSource}`;

export async function post(
  token: string,
  o: { source?: string; proto?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-forwarded-for": o.source ?? newSource(),
  };
  if (o.proto) headers["x-forwarded-proto"] = o.proto;
  return route.POST(
    new Request("http://localhost/api/login", {
      method: "POST",
      headers,
      body: JSON.stringify({ token }),
    }),
  );
}

export function setCookie(res: Response): string {
  const header = res.headers.get("set-cookie");
  assert.ok(header, "a successful sign-in must set a cookie");
  return header;
}

export const cookieValue = (header: string) =>
  header.slice(header.indexOf("=") + 1).split(";")[0];
