import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { jsonNoStore, readJsonObject } from "./http";

/**
 * Covers `jsonNoStore`, and the wiring of the one page that has nothing but a
 * poll to learn from.
 *
 * The chat page has no SSE stream to correct it, so a cached body is the last
 * thing it ever sees; the status it can freeze on is `thinking`, which
 * disables the composer. That failure is silent by construction — every layer
 * involved is behaving correctly, the response simply never said not to store
 * it — which is the bar the rest of this suite is reserved for.
 *
 * The wiring half reads source text, which no other test here does. The
 * handlers cannot be called from `node --test`: they import through the `@/`
 * alias, which plain CommonJS does not resolve, and reaching one would open
 * SQLite. A header on the wire has no pure function behind it to test, so the
 * choice is a text assertion or no regression test at all.
 */

const src = (...parts: string[]) => readFileSync(join(process.cwd(), "src", ...parts), "utf8");

describe("jsonNoStore", () => {
  it("declares the body uncacheable", () => {
    const res = jsonNoStore({ ok: true });
    assert.match(res.headers.get("cache-control") ?? "", /no-store/);
  });

  it("still answers with the body and status the caller asked for", async () => {
    const res = jsonNoStore({ error: "Not found" }, { status: 404 });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: "Not found" });
    assert.match(res.headers.get("cache-control") ?? "", /no-store/);
  });

  it("keeps the caller's other headers", () => {
    const res = jsonNoStore({}, { headers: { "X-Thing": "kept" } });
    assert.equal(res.headers.get("x-thing"), "kept");
    assert.match(res.headers.get("cache-control") ?? "", /no-store/);
  });
});

describe("the chat routes and the chat poll opt out of the HTTP cache", () => {
  // `dynamic = "force-dynamic"` governs Next's own caching and puts nothing on
  // the wire, so a JSON reply built any other way ships with no directive.
  for (const route of [["app", "api", "chat", "route.ts"], ["app", "api", "chat", "[id]", "route.ts"]]) {
    it(`${route.join("/")} answers through jsonNoStore`, () => {
      const text = src(...route);
      assert.match(text, /jsonNoStore\(/);
      assert.doesNotMatch(
        text,
        /NextResponse\.json\(/,
        "a polled chat route must not answer with a response carrying no cache directive",
      );
    });
  }

  // The poll lives in the panel `/chat` and `/projects` both render, not in
  // either page.
  it("the chat page polls with cache: no-store, like every other poller", () => {
    assert.match(src("components", "ChatPanel.tsx"), /fetch\([^)]*"\/api\/chat"[^)]*cache:\s*"no-store"/);
  });
});

/**
 * No route handler encodes its own body.
 *
 * Since Next 15.5.29, `sendResponse` drops `Content-Encoding`, `Content-Length`
 * and `Transfer-Encoding` from the `Response` a route handler returns (its
 * `FORBIDDEN_HEADERS`, shipped with the fix for GHSA-pc58-hwjq-p385) and
 * writes the body exactly as it was handed over. A handler that gzips its own
 * answer therefore sends gzip bytes labelled `application/json`: the browser
 * cannot parse them, every poller on the page goes quiet, and the server logs
 * nothing. That is what the deleted `jsonMaybeGzipped` did to twenty-five
 * routes the moment the lockfile moved, measured on `/api/usage`.
 *
 * Text rather than a call, for the reason the file's header gives: the
 * handlers cannot be reached from `node --test`. What is read is every file
 * under `src/app/` and the module that builds the routes' JSON answers.
 */
describe("no route handler encodes its own body", () => {
  const appFiles = (readdirSync(join(process.cwd(), "src", "app"), { recursive: true }) as string[])
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .map((file) => join("app", file));

  it("sets no Content-Encoding and imports no zlib", () => {
    const offenders = [...appFiles, join("lib", "http.ts")].filter((file) =>
      /["']content-encoding["']|from ["'](node:)?zlib["']/i.test(src(file)),
    );
    assert.deepEqual(
      offenders,
      [],
      "Next drops a route handler's Content-Encoding, so a body it compressed arrives undecodable",
    );
  });
});

describe("readJsonObject", () => {
  const read = (body: string) =>
    readJsonObject(new Request("http://localhost/api/x", { method: "POST", body }));

  it("hands back an object as it arrived", async () => {
    const result = await read('{"message":"hi"}');
    assert.deepEqual(result.ok && result.body, { message: "hi" });
  });

  // `{}` is a real request on some routes — "change nothing" on a task PATCH —
  // so a body that does not parse must not be read as one.
  it("refuses a body that does not parse rather than reading it as {}", async () => {
    const result = await read("{not json");
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.response.status, 400);
    assert.match(
      String(((await result.response.json()) as { error: string }).error),
      /has to be a JSON object; this one did not parse/,
    );
  });

  it("refuses every JSON value that is not an object, naming what it got", async () => {
    for (const [body, seen] of [
      ["null", "null"],
      ["[]", "an array"],
      ["5", "a number"],
      ['"x"', "a string"],
      ["true", "a boolean"],
    ]) {
      const result = await read(body);
      assert.equal(result.ok, false, body);
      if (result.ok) continue;
      assert.equal(result.response.status, 400, body);
      const { error } = (await result.response.json()) as { error: string };
      assert.equal(error, `The body has to be a JSON object; got ${seen}.`);
    }
  });
});
