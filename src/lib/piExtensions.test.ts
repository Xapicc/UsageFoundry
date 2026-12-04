import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { availablePiExtensions, planPiExtensions, type PiExtension } from "./piExtensions";
import type { StackReceipt } from "./stacks";

/**
 * Which Pi extensions Settings offers and which a local work cycle loads.
 *
 * Both functions are pure and both fail silently, which is `CLAUDE.md`'s bar. A
 * cycle without an extension behaves exactly like one that never had it, so an
 * extension dropped without a reason is invisible; an extension offered from a
 * failed install, or from outside the stack that installed it, is code nobody
 * reviewed where it sits; and two extensions declaring one tool would leave the
 * answer to whichever Pi registered last.
 */

const ROOT = "/var/lib/uf-stacks";

function receipt(name: string, status: StackReceipt["status"], piExtensions: StackReceipt["piExtensions"]): StackReceipt {
  return {
    name,
    digest: "0".repeat(64),
    status,
    appliedAt: null,
    summary: "",
    bin: [],
    deny: [],
    env: {},
    state: [],
    piExtensions,
    steps: [],
    error: null,
  };
}

const web: PiExtension = { path: `${ROOT}/pkg/web/lib/node_modules/pi-web`, stack: "web", tools: ["web_search"] };
const other: PiExtension = { path: `${ROOT}/pkg/other/lib/node_modules/pi-other`, stack: "other", tools: ["web_search", "x"] };
const hooks: PiExtension = { path: `${ROOT}/pkg/hooks/ext.ts`, stack: "hooks", tools: [] };

describe("availablePiExtensions — what Settings may offer", () => {
  it("offers an ok receipt's extensions and nothing from a failed or conflicted one", () => {
    const { extensions, problems } = availablePiExtensions(
      [
        receipt("web", "ok", [{ path: web.path, tools: web.tools }]),
        receipt("broken", "failed", [{ path: `${ROOT}/pkg/broken/x`, tools: [] }]),
        receipt("clash", "conflicted", [{ path: `${ROOT}/pkg/clash/x`, tools: [] }]),
      ],
      ROOT,
    );
    assert.deepEqual(extensions, [web]);
    assert.deepEqual(problems, []);
  });

  it("refuses, and says so, an entry outside the package directory of the stack that records it", () => {
    const { extensions, problems } = availablePiExtensions(
      [
        receipt("web", "ok", [
          { path: `${ROOT}/pkg/other/lib/node_modules/pi-other`, tools: [] },
          { path: `${ROOT}/pkg/web/../other/x`, tools: [] },
          { path: "/home/node/.pi/agent/extensions/x.ts", tools: [] },
        ]),
      ],
      ROOT,
    );
    assert.deepEqual(extensions, []);
    assert.equal(problems.length, 3);
    for (const problem of problems) assert.match(problem, /outside its own package directory/);
  });
});

describe("planPiExtensions — what one cycle loads", () => {
  it("loads what is switched on and installed, in path order, once each", () => {
    const plan = planPiExtensions([web.path, hooks.path, web.path], [web, hooks]);
    assert.deepEqual(plan.load, [hooks, web]);
    assert.deepEqual(plan.notLoaded, []);
  });

  it("says why a switched-on extension is not loaded rather than dropping it", () => {
    const gone = `${ROOT}/pkg/gone/x`;
    const plan = planPiExtensions([gone, hooks.path], [hooks, web], new Map([[hooks.path, "it is not on disk (ENOENT)"]]));
    assert.deepEqual(plan.load, []);
    assert.deepEqual(plan.notLoaded, [
      { path: gone, reason: "no installed stack records it any more" },
      { path: hooks.path, reason: "it is not on disk (ENOENT)" },
    ]);
  });

  it("lets one extension answer a tool name, the first by path, and names the other", () => {
    const plan = planPiExtensions([web.path, other.path], [web, other]);
    assert.deepEqual(plan.load, [other]);
    assert.deepEqual(plan.notLoaded, [
      { path: web.path, reason: `its tool "web_search" is also declared by ${other.path}, which loads first` },
    ]);
  });

  it("loads nothing that is installed and not switched on", () => {
    assert.deepEqual(planPiExtensions([], [web, hooks]), { load: [], notLoaded: [] });
  });
});
