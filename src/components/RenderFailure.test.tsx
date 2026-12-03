import { strict as assert } from "node:assert";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { RenderBoundary, RenderFailure, describeThrown } from "./RenderFailure";

/**
 * What stands in for a region that threw while drawing — the run page's log
 * and output, or a whole page under `src/app/error.tsx` — is the only account
 * of the failure the operator gets on screen, and both ways it can go wrong
 * are silent: a fallback that says "something went wrong" renders, typechecks
 * and leaves nothing to report, and a thrown value that is not an `Error`
 * turns into "[object Object]" by way of `String`.
 *
 * The catch itself cannot be exercised here: the server renderer has no error
 * boundaries, so a throw under `RenderBoundary` propagates out of
 * `renderToStaticMarkup` rather than reaching the fallback. That half — a
 * malformed event on a live run page, with Stop still on screen — was checked
 * in a browser and is recorded in `docs/verification/interface-pages.md`.
 */

const noop = () => {};

test("the fallback carries the thrown error's own words", () => {
  const html = renderToStaticMarkup(
    <RenderFailure
      title="This tab could not be drawn"
      error={new TypeError("Cannot read properties of undefined (reading text)")}
      onRetry={noop}
    />,
  );
  assert.match(html, /<strong>This tab could not be drawn<\/strong>/);
  assert.match(
    html,
    /TypeError: Cannot read properties of undefined \(reading text\)/,
  );
});

test("a thrown value that is not an Error is still said in words", () => {
  assert.equal(describeThrown({ status: 502, reason: "bad gateway" }), '{"status":502,"reason":"bad gateway"}');
  assert.equal(describeThrown("the stream closed"), "the stream closed");
  assert.equal(describeThrown(undefined), "undefined");
  assert.equal(describeThrown(new RangeError("")), "RangeError");
  // A value JSON cannot serialise still describes itself rather than throwing
  // from inside the fallback, which would take the boundary above it down too.
  const cyclic: { self?: unknown } = {};
  cyclic.self = cyclic;
  assert.equal(describeThrown(cyclic), "[object Object]");
});

test("a server error's digest is on the page, because its message is not", () => {
  const masked = Object.assign(
    new Error("An error occurred in the Server Components render."),
    { digest: "2414907390" },
  );
  assert.match(
    renderToStaticMarkup(<RenderFailure error={masked} onRetry={noop} />),
    /Server log reference <span class="mono">2414907390<\/span>/,
  );
  assert.doesNotMatch(
    renderToStaticMarkup(<RenderFailure error={new Error("x")} onRetry={noop} />),
    /Server log reference/,
  );
});

test("retry is a plain button, and the fallback announces itself", () => {
  const html = renderToStaticMarkup(
    <RenderFailure error={new Error("x")} onRetry={noop} />,
  );
  assert.match(html, /<button type="button"[^>]*>.*Try again.*<\/button>/);
  // It replaces what the reader was looking at, so silence would leave a
  // screen reader on a region that no longer exists.
  assert.match(html, /role="status"/);
  // Under a page heading there is no title to repeat.
  assert.doesNotMatch(html, /<strong>/);
});

test("the boundary adds no box of its own around what it protects", () => {
  // The run page's pane is a flex column whose log fills it with `flex-1`; a
  // wrapper here would become the flex item instead and the log would stop
  // filling the window.
  assert.equal(
    renderToStaticMarkup(
      <RenderBoundary title="This run's output could not be drawn">
        <p>first line</p>
        <p>second line</p>
      </RenderBoundary>,
    ),
    "<p>first line</p><p>second line</p>",
  );
});
