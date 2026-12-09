#!/usr/bin/env node
/**
 * The smoke pass: open every page this app has, in two skins at two widths, and
 * assert four things about each.
 *
 * `proposals/UIChecks/` surveyed what could check the interface and recommended
 * exactly this and no more — Option C2, "the smoke pass", against Option C1, a
 * Playwright *suite*, which it refused by name. The distinction is the whole
 * design of this file and it is worth stating so a later editor does not erase
 * it by degrees: **this asserts about load, never about interaction.** It clicks
 * nothing, fills nothing in and waits for no element to appear, which is why it
 * buys almost none of the measured maintenance tax that sank C1 — 44.7% of
 * browser-test flakiness is the check-then-act race, and this file never acts.
 * A page-object, a login helper, a second file, or an assertion that some
 * particular text is present is C1 arriving one commit at a time.
 *
 * The first three assertions are the survey's, in its order:
 *
 *   1. the response is 200 — a page that 500s on load is caught by nothing else
 *      in this repository;
 *   2. the console produced no error — including an uncaught exception in a
 *      client component, which renders as a blank region and no failed build;
 *   3. the body does not scroll sideways — the class of the one interface defect
 *      this project has actually recorded (the `w-auto`/`w-full` ordering in
 *      `RunLand.tsx`) and the reason a *browser* was bought rather than jsdom.
 *
 * The fourth is the half of assertion 3 the document cannot show: no box is
 * wider than a parent that is not a scroll container. `AppShell` clips rather
 * than scrolls, so the app's worst narrow-viewport failure leaves `scrollWidth`
 * equal to `clientWidth` and assertion 3 green. `clippedOverflow` below carries
 * the measurement that proved it.
 *
 * `/` is visited nine times. The eight after the plain one have their
 * `/api/usage` poll answered from a fixture (`USAGE_FIXTURES`), so the states the
 * sandbox cannot produce are drawn under the same four assertions: the second
 * carries `CodexWindows` and `LiveTelemetry` with a run working, the third the
 * window meters filled with a percentage and a run-out line (an install that is
 * signed in or has a ceiling), the fourth the window card's per-model weekly
 * line, the guard's hatched band and a window that "lasts to reset", the fifth
 * the install card with a limit set, the sixth a meter in the warn fill, one in
 * the danger fill and the install card over its limit, the seventh typed
 * ceilings with a reserve, a pinned 5-hour reset and a trailing "Not projected to
 * run out", the eighth "Reset since this reading" over the two ceiling lines
 * the seventh leaves out, and the ninth both windows past their ceilings with the
 * guard reading higher still, where the head is the measured figure alone. The
 * plain visit stays as it is — no
 * credential, no ceiling, hatched meters — because that is what most installs
 * see. It is still a load check: nothing is clicked and nothing on the interface
 * is read; the only extra checks are on the harness, that the fixture was in fact
 * served and, for a fixture with an `expectText`, that the page printed the line
 * the fixture exists to draw.
 *
 * Two pages are visited a second time on the same terms, with the poll that fills
 * them answered from `RECORD_FIXTURES`: `/runs/[id]` with its `GET /api/runs/<id>`
 * and `/workflows/[id]/instances/[instanceId]` with its
 * `GET /api/workflows/<id>/instances/<instanceId>`, each rewritten so the spend is
 * past its limit and the guard reads higher still. Those are the run page's
 * "Spend" bar and the instance's "Spent across blocks" meter at their limits, a
 * state a seeded run and instance cannot reach (nothing spawns, so nothing spends)
 * and that neither page lets a unit test draw, because neither can be rendered by
 * `renderToStaticMarkup`. So the head of each is the measured figure alone, and
 * `expectText` pins that as a line of its own, which a range would fail.
 *
 * Assertion 2 has no exception list, and `/knowledge` is why it does not need
 * one. That page is the only one here whose interesting half — the note list,
 * the backlinks, the health rows, the graph — exists only once a knowledge base
 * is configured, and with none configured its client fetches answer 409 before
 * the status call has come back, which Chromium logs as a failed resource
 * however correctly the page then handles it. The cheap fix is to let this route
 * opt out of assertion 2 for that one expected status; it buys a green run and
 * checks strictly less, because the unconfigured page is a warning and a link
 * and every path worth a browser is on the other side of it. So `seedVault`
 * gives the sandbox a vault instead. The three notes are not arbitrary: one
 * links to a note that exists and to one that does not, and one carries no
 * frontmatter, so each of the health pane's three lists has a row in it and gets
 * drawn rather than skipped. An exception list would have been the first entry
 * in an exception list.
 *
 * No accessibility engine, deliberately. `proposals/OperatorInterface/` refused
 * `axe-core` on two grounds, and only the first — that no harness existed — is
 * answered by this file. The second stands: its yield here is unmeasurable in
 * advance and contrast, the criterion it is best at, is already decided by
 * arithmetic on declared tokens with no DOM.
 *
 * This is not wired into `npm test`. That suite is pure functions and must stay
 * runnable with no browser and no network; this one needs a Chromium and a
 * built app. Run it by hand:
 *
 *     env -u __NEXT_PRIVATE_STANDALONE_CONFIG npm run build
 *     npm run smoke-pages
 *
 * The pages are the `page.tsx` files on disk, not a list kept here: a page
 * addressed by a parameter needs an entry in `DYNAMIC_PAGES` naming its seed, and
 * one without refuses to run, exit 1, with its route printed. A hand-kept list
 * used to say "every page" while missing `/usage`, and reported a clean total.
 *
 * Exit codes are three-valued on purpose. 0 passed, 1 a page failed (or a page
 * has no seed to be opened with), **2 the pass did not run** — no build, no
 * Playwright, no browser. A skip that exited 0
 * would report a pass for work that never happened, which is the one outcome
 * this file exists to make impossible.
 */

import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const REPO = path.resolve(import.meta.dirname, "..");

/** The narrowest width the interface claims to support, and a desktop one. */
const WIDTHS = [390, 1280];

/**
 * The second axis: both skins, because nothing else scripted opens the ascii one.
 *
 * `:root[data-skin="ascii"]` restyles the whole interface — the token block,
 * the kit primitives, the charts, the meters and the app shell — and an
 * overlong fill string clipped by an `overflow: hidden` is exactly the failure
 * the assertions below already look for. They simply never looked for it with
 * the skin on.
 *
 * It doubles the pass. That is affordable here and nowhere else: `CLAUDE.md`
 * keeps this file out of `npm test` and out of CI on purpose, so the time is
 * paid by whoever runs it by hand and never by a push. It was five minutes while
 * the loads ran one after another, and is about forty seconds since their
 * settles overlap (`CONCURRENT_LOADS`).
 *
 * The standard skin sets nothing, because that is what it *is*: `SkinToggle`
 * removes the key rather than writing "standard", and the pre-paint script in
 * `src/app/layout.tsx` keys on the stored value being exactly "ascii".
 */
const SKINS = [
  { name: "standard", attribute: null },
  { name: "ascii", attribute: "ascii" },
];

/**
 * How long to let a page settle after `load` before reading the console and the
 * scroll width.
 *
 * Every page here is a client component that fetches after hydration, so both
 * of the interesting assertions are about a state that does not exist at `load`.
 * `networkidle` is not available to us: the app holds an SSE stream open and
 * polls on a three-second timer, so the network is never idle by design. A flat
 * wait is the honest instrument for that — it cannot be retried into a green
 * build the way a waited-for selector can, and when it is too short it fails
 * loudly rather than silently checking an empty page.
 */
const SETTLE_MS = 2000;

/**
 * How many page loads are in flight at once.
 *
 * A load is two seconds of `SETTLE_MS` for about a hundred milliseconds of work,
 * so run one after another the pass is mostly a browser asleep, and the settle
 * is what is overlapped here. The bound exists so that a slow machine is not
 * asked to render the whole set at once, and so that the pass stays inside
 * what a work cycle is budgeted to weigh: every load in flight is a renderer
 * process. Measured 2026-12-04 in the app's container, as the pass's seconds
 * and the peak of its process tree's summed RSS: one load at a time 303 s and
 * 864 MB over 9 processes, four 76 s and 1,476 MB, eight 39 s and 2,095 MB over
 * 16, ten 32 s and 2,377 to 2,443 MB, sixteen 21 s and 3,324 MB over 24. Eight
 * is the most that stays clear of the 2.5 GB the operator set as the ceiling,
 * with room for the pages still to be added; a higher number buys seconds with
 * the memory of every cycle that runs this at once.
 *
 * The navigations overlap as well as the settles; `navigate` says why that matters.
 */
const CONCURRENT_LOADS = 8;

const NAV_TIMEOUT_MS = 30_000;
const BOOT_TIMEOUT_MS = 60_000;

function skip(reason) {
  console.error(`\nSKIPPED — the smoke pass did not run.\n\n  ${reason}\n`);
  process.exit(2);
}

/**
 * The `localStorage` key the skin is stored under, read out of the component
 * that declares it.
 *
 * `src/components/SkinToggle.tsx` and the pre-paint script in
 * `src/app/layout.tsx` already spell that string twice. A third spelling here
 * would be a third thing to keep in step, and it is the one whose drift is
 * silent: a stale key puts every ascii-skin page load into the standard skin
 * and reports the whole axis green. This file cannot import the constant — the
 * component is TSX and this is plain Node with no build step — so it reads the
 * declaration, and refuses to run rather than guess.
 */
function skinStorageKey() {
  const owner = path.join("src", "components", "SkinToggle.tsx");
  let match = null;
  try {
    const source = fs.readFileSync(path.join(REPO, owner), "utf8");
    match = /export const SKIN_STORAGE_KEY = "([^"]+)"/.exec(source);
  } catch (error) {
    // A skip rather than a throw, because the exit code is the whole contract
    // here: an unreadable source file means the pass did not run, and a bare
    // throw would exit 1 and report it as a page that failed.
    skip(`could not read ${owner}: ${error.message}`);
  }
  if (match === null) {
    skip(
      `${owner} no longer declares SKIN_STORAGE_KEY where this can read it.\n` +
        "  The ascii half of the pass sets that key on a browser context before the\n" +
        "  first paint. Guessing it would run every page in the standard skin twice\n" +
        "  and report it clean.",
    );
  }
  return match[1];
}

/**
 * Playwright is deliberately not a dependency of this package.
 *
 * Adding it would put a browser download in front of `npm ci`, which every
 * other script in this repository manages without. So it is resolved wherever
 * the operator installed it — locally if they added it, globally otherwise —
 * and its absence is a skip rather than a failure.
 */
function resolvePlaywright() {
  const require_ = createRequire(import.meta.url);
  try {
    return require_.resolve("playwright");
  } catch {
    /* not installed locally; try the global root */
  }
  try {
    const root = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
    // Resolved from *inside* the global root, so this is the package's entry
    // file rather than its directory — an ESM import of a directory is refused.
    return createRequire(path.join(root, "resolve-from-here.js")).resolve("playwright");
  } catch {
    /* no npm on PATH, no global root, or not installed there either */
  }
  return null;
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/**
 * A throwaway install: its own data directory, its own `CLAUDE_HOME`, its own
 * workspace mount, and a `CLAUDE_BIN` that exits non-zero the moment it is
 * spawned.
 *
 * That last one is not a detail. This app starts billed agents, and a smoke
 * pass that seeds a run through the app's own API — which is the only way to
 * seed one without a second process writing to a database that permits exactly
 * one writer — would otherwise start a real one. The stub makes the run fail in
 * milliseconds, which is a perfectly good seeded run and costs nothing.
 */
function makeSandbox() {
  // Real path, not the spelling `os.tmpdir()` hands back, and this is what
  // makes the pass run on a Mac at all. There `/var` is a symlink to
  // `private/var`, so the sandbox's workspace arrives as
  // `/var/folders/…/workspace` while the containment check resolves it to
  // `/private/var/…` — and `POST /api/runs` refuses the seed with *"Folder is
  // outside the \"workspace\" mount"*, which kills the pass before a browser
  // opens. Resolving here hands both halves the same string.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-smoke-")));
  const claudeBin = path.join(root, "claude-cannot-spawn");
  fs.writeFileSync(
    claudeBin,
    '#!/bin/sh\necho "smoke pass: this CLAUDE_BIN cannot spawn" >&2\nexit 1\n',
  );
  fs.chmodSync(claudeBin, 0o755);

  const dataDir = path.join(root, "data");
  const claudeHome = path.join(root, "claude-home");
  const workspace = path.join(root, "workspace");
  for (const dir of [dataDir, path.join(claudeHome, "projects"), path.join(workspace, "project")]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  seedTranscripts(claudeHome, root);
  return { root, dataDir, claudeHome, workspace, claudeBin };
}

/**
 * A few synthetic assistant turns under `CLAUDE_HOME/projects`, so `/` draws.
 *
 * With that directory empty, `GET /api/usage` answers `meta.entryCount === 0` and
 * the dashboard renders `FirstRun` ("Nothing to measure yet") instead of
 * everything below it: the window card, `CodexWindows`, `LiveTelemetry` and
 * `InstallSpendCard`. Every page-load assertion this file makes was then about
 * the nothing-state of the one page whose whole subject is the meters, at every
 * width and skin, and the run read clean. `/usage` was the same.
 *
 * Written from what `parseLine` in `src/lib/transcripts.ts` reads and nothing
 * more: `type: "assistant"`, a `message` with `id`, `model` and `usage`, a
 * `requestId` (without both ids the line is keyed on its uuid, which is fine but
 * is the weaker dedupe path), a parseable `timestamp`, and a `cwd` and
 * `sessionId`. No effort, skill, agent or entrypoint field: nothing here is
 * about those, and a fixture that carried them would be one more thing to keep
 * in step with the parser.
 *
 * Timestamps are relative to *now*, and that is the point of generating the file
 * here rather than committing one: the session window is the five hours after
 * the first turn inside it, so a fixture dated at commit time would be a
 * finished window by the time anyone ran this, and `/` would draw an idle
 * session. The newest turn is ten minutes old and a pass takes well under five
 * minutes, so the window is open for all of it. The oldest turn is 30 hours back, in its own
 * session, so the weekly window holds more than the session one does — two
 * meters reading the same number would hide a mix-up between them.
 *
 * `claude-sonnet-4-5` because it is in `pricing.ts`'s table: an unpriced model
 * would also draw the meters, but behind the "unpriced models" banner, and that
 * is a different page.
 *
 * Invented, never copied from a real transcript: a real one carries prompts and
 * paths that belong to somebody, and this pass is run by people who then paste
 * its output and screenshots into tickets.
 */
function seedTranscripts(claudeHome, root) {
  const projectDir = path.join(claudeHome, "projects", "-smoke-synthetic-project");
  fs.mkdirSync(projectDir, { recursive: true });
  const cwd = path.join(root, "synthetic-project");
  const now = Date.now();
  const minute = 60_000;
  const sessions = [
    { id: "00000000-0000-4000-8000-00000000a001", agesInMinutes: [30 * 60] },
    { id: "00000000-0000-4000-8000-00000000a002", agesInMinutes: [40, 25, 10] },
  ];
  for (const session of sessions) {
    const lines = session.agesInMinutes.map((age, turn) =>
      JSON.stringify({
        type: "assistant",
        uuid: `${session.id.slice(-4)}-turn-${turn}`,
        sessionId: session.id,
        cwd,
        requestId: `req_smoke_${session.id.slice(-4)}_${turn}`,
        timestamp: new Date(now - age * minute).toISOString(),
        isSidechain: false,
        message: {
          id: `msg_smoke_${session.id.slice(-4)}_${turn}`,
          model: "claude-sonnet-4-5",
          usage: {
            input_tokens: 1_200 + turn * 300,
            output_tokens: 800 + turn * 200,
            cache_read_input_tokens: 40_000 + turn * 10_000,
            cache_creation_input_tokens: 3_000,
            cache_creation: { ephemeral_5m_input_tokens: 3_000, ephemeral_1h_input_tokens: 0 },
          },
        },
      }),
    );
    fs.writeFileSync(path.join(projectDir, `${session.id}.jsonl`), lines.join("\n") + "\n");
  }
}

/**
 * What `/api/usage` carries for the two cards the sandbox cannot make it carry
 * for real: `codex` (the `CodexWindows` section of the window card) and
 * `telemetry` (the `LiveTelemetry` card with a run working).
 *
 * A fixture answered in the browser, not a staged install, and each half has its
 * own reason. `codex` is set only when `codexSignInStored()` finds
 * `$CODEX_HOME/auth.json`, and then `codexUsage()` asks a spawned `codex
 * app-server` for the account's rate limits over its own JSON-RPC; staging that
 * means a stub app server that speaks the protocol, and what it would exercise
 * is the server's reading of a plan, which `codexAccount.test.ts` already owns.
 * This file is about what the page does with the answer. `telemetry` is a
 * `GROUP BY` over `otlp_requests` joined to a run whose status is `running`, and
 * the sandbox's `CLAUDE_BIN` exits in milliseconds, so no run is ever live long
 * enough for a visit to see one.
 *
 * Built from the real response rather than written whole: every other field on
 * the page is then the server's, and only these two keys are invented. Times are
 * relative to the response's own `snapshot.now` for `seedTranscripts`'s reason —
 * `currentCodexReading` drops a window whose reset is behind `now`, so a fixed
 * instant would draw the hatched "reset since this reading" meters instead.
 *
 * Two runs are listed of three, so the card's "cheaper runs are in the total but
 * not listed" line is drawn as well, and the listed ids are invented, differing in the first eight characters
 * because the card shows only those: nothing here is a real run, credential or
 * transcript.
 */
function usageWithCodexAndLiveTelemetry(real) {
  const now = real?.snapshot?.now;
  if (typeof now !== "number") {
    throw new Error(
      `GET /api/usage answered a snapshot.now of ${JSON.stringify(now)}, so the fixture has no instant ` +
        "to put the Codex resets and the last request after.",
    );
  }
  const minute = 60_000;
  const lastAt = now - 20_000;
  return {
    ...real,
    codex: {
      plan: {
        session: { utilization: 0.42, resetsAt: now + 150 * minute },
        weekly: { utilization: 0.18, resetsAt: now + 4 * 24 * 60 * minute },
        scopedWeekly: [],
        fetchedAt: now - minute,
        sessionMinutes: 300,
        weeklyMinutes: 10_080,
        planType: "plus",
        limitReached: null,
      },
      error: null,
    },
    telemetry: {
      requests: 14,
      costUSD: 1.37,
      tokens: 482_000,
      lastAt,
      runCount: 3,
      workingRunCount: 1,
      runs: [
        {
          runId: "0000b001-0000-4000-8000-000000000001",
          status: "running",
          requests: 9,
          costUSD: 0.91,
          tokens: 301_000,
          lastAt,
        },
        {
          runId: "0000b002-0000-4000-8000-000000000002",
          status: "completed",
          requests: 4,
          costUSD: 0.4,
          tokens: 150_000,
          lastAt: now - 12 * minute,
        },
      ],
    },
  };
}

/**
 * Throw if `object` lacks any of `keys`.
 *
 * A fixture that overrides a key the real response no longer carries invents a
 * field the page does not read, and the visit then draws the plain page under the
 * fixture's name — the failure `served.count` cannot see, because the route was
 * still hit.
 */
function requireKeys(object, keys, where, fixtureName, route = "GET /api/usage") {
  for (const key of keys) {
    if (object === null || typeof object !== "object" || !(key in object)) {
      throw new Error(
        `${route} no longer carries \`${where}.${key}\`, so ${fixtureName} ` +
          `would override a field the page does not read. Update ${fixtureName}.`,
      );
    }
  }
}

/**
 * What `/api/usage` answers on an install that is signed in to Claude Code, or has
 * typed a ceiling: both window meters filled, a percentage, and a run-out line
 * under each.
 *
 * The sandbox cannot reach this state for real. The plan reading needs the CLI's
 * OAuth credential and a call to Anthropic, and the other road to a ceiling is a
 * setting — which `PUT /api/settings` would write into the data directory every
 * other visit then reads, turning the plain `/` visit into a state most installs
 * are not in. The plain visit's hatched meters and "No percentages available"
 * notice are deliberately the dashboard of an install with neither, so the
 * fixture lives in the browser, on the one visit that asks for it.
 *
 * Provider-backed, as `makeWindow` in `src/lib/windows.ts` emits it: `fraction`,
 * `planFraction` and `guardFraction` are one number, `fractionMetric` and
 * `limitMetric` are "plan" and `limit` is null because the provider names a
 * percentage and not a ceiling. `meta.hasSessionCeiling`/`hasWeeklyCeiling` are
 * what take the "No percentages available" notice off the page. Spend, tokens and
 * turns stay the sandbox's own: a window's `agg` is the transcripts' and nothing
 * here claims otherwise.
 *
 * Both windows run out before they reset, which is the longest line the dashboard
 * prints under a meter ("Runs out ~Nov 11, 03:10 PM (in 2d 5h) — 1d 19h before
 * reset", the session's with the burn rate as well) and the one most likely to
 * wrap at 390. Reset instants are relative to the response's own `snapshot.now` for
 * `seedTranscripts`'s reason, and the session's sits 150 minutes out so the
 * sandbox's three recent turns, the newest of which is ten minutes old, are inside
 * the 5-hour window the fixture claims.
 */
function usageWithPlanCeilings(real) {
  const minute = 60_000;
  const hour = 60 * minute;
  return withProviderWindows(real, "usageWithPlanCeilings", {
    session: { utilization: 0.62, guardFraction: 0.62, projectedInMs: 75 * minute },
    weekly: { utilization: 0.38, guardFraction: 0.38, projectedInMs: 52 * hour },
    scopedWeekly: [],
  });
}

/**
 * What `/api/usage` answers on an install whose Claude plan reading carries a
 * per-model weekly wall, a guard reading above the measured one on each meter,
 * and a window that is not projected to run out: the states of the window card
 * `usageWithPlanCeilings` leaves out so that it can keep showing the plain
 * "Runs out" pair.
 *
 * Provider-backed for the reasons that fixture is, and built by the same
 * function, so the two cannot drift on which fields make a window provider-backed.
 * What differs is each of these in turn:
 *
 * - The weekly meter's `guardFraction` is the Opus wall, 0.71, over a measured
 *   0.38: `makeWindow` takes the worst of the carried-forward reading and every
 *   model-scoped wall, so a wall above the all-model figure is exactly what puts
 *   the hatched band on that meter, and `scopedWeekly` is what prints the
 *   "Per-model weekly" line under it. The line carries two walls, the longest
 *   realistic one, and the figures are invented.
 * - The session's `guardFraction` is above its `fraction` by the spend the
 *   provider has not yet seen. The 0.07 is invented; `makeWindow` computes it
 *   from the sandbox's own transcripts, which this fixture does not want to
 *   depend on.
 * - The session's `projectedExhaustionAt` is null, so its line reads "Lasts to
 *   reset" and, because only the week then runs out, the burn rate moves onto the
 *   week's line (`rateOnWeekly` in `src/app/page.tsx`) — a placement the other
 *   fixture, where the session runs out first, never draws.
 *
 * `scopedWeekly` lives inside `snapshot.plan`, which the sandbox answers `null`
 * because it holds no credential, so `requireKeys` cannot see that key in the real
 * response. `expectText` on this fixture's entry is what fails the visit when a
 * rename leaves the page without the line.
 */
function usageWithModelWallAndGuardBand(real) {
  const minute = 60_000;
  const hour = 60 * minute;
  return withProviderWindows(real, "usageWithModelWallAndGuardBand", {
    session: { utilization: 0.34, guardFraction: 0.41, projectedInMs: null },
    weekly: { utilization: 0.38, guardFraction: 0.71, projectedInMs: 52 * hour },
    scopedWeekly: [
      { label: "Opus", utilization: 0.71 },
      { label: "Sonnet", utilization: 0.22 },
    ],
  });
}

/**
 * Both provider-backed windows, built from the real response and a description
 * of each.
 *
 * `spec.<window>.projectedInMs` is when that window runs out, from the response's
 * own `now`, or null for a window that is not projected to; `guardFraction` is
 * handed in because it is the number a band is drawn from and the one thing the
 * two callers differ on besides the run-outs.
 */
function withProviderWindows(real, fixtureName, spec) {
  const snapshot = real?.snapshot;
  const now = snapshot?.now;
  if (typeof now !== "number") {
    throw new Error(
      `GET /api/usage answered a snapshot.now of ${JSON.stringify(now)}, so ${fixtureName} has no instant ` +
        "to put the resets and the run-outs after.",
    );
  }
  const windowKeys = [
    "label",
    "startsAt",
    "endsAt",
    "fraction",
    "planFraction",
    "guardFraction",
    "fractionMetric",
    "limit",
    "limitMetric",
    "projectedExhaustionAt",
  ];
  requireKeys(snapshot.session, windowKeys, "snapshot.session", fixtureName);
  requireKeys(snapshot.weekly, windowKeys, "snapshot.weekly", fixtureName);
  requireKeys(snapshot, ["plan", "currentPlan"], "snapshot", fixtureName);
  requireKeys(
    real.meta,
    ["hasSessionCeiling", "hasWeeklyCeiling", "planUsageFromApi"],
    "meta",
    fixtureName,
  );

  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  const providerWindow = (
    base,
    { label, fraction, guardFraction, startsAt, endsAt, projectedExhaustionAt },
  ) => ({
    ...base,
    label,
    startsAt,
    endsAt,
    fraction,
    planFraction: fraction,
    guardFraction,
    fractionMetric: "plan",
    limit: null,
    limitMetric: "plan",
    projectedExhaustionAt,
  });

  const sessionEndsAt = now + 150 * minute;
  const weeklyEndsAt = now + 4 * day;
  // Null stays null: a window that is not projected to run out carries no
  // instant, and `now + null` would invent 1970 plus a clock.
  const projectedAt = (inMs) => (inMs === null ? null : now + inMs);
  const plan = {
    session: { utilization: spec.session.utilization, resetsAt: sessionEndsAt },
    weekly: { utilization: spec.weekly.utilization, resetsAt: weeklyEndsAt },
    scopedWeekly: spec.scopedWeekly.map(({ label, utilization }) => ({
      label,
      window: { utilization, resetsAt: weeklyEndsAt },
    })),
    fetchedAt: now - minute,
  };
  return {
    ...real,
    snapshot: {
      ...snapshot,
      session: providerWindow(snapshot.session, {
        label: snapshot.session.label,
        fraction: plan.session.utilization,
        guardFraction: spec.session.guardFraction,
        startsAt: sessionEndsAt - 5 * hour,
        endsAt: sessionEndsAt,
        projectedExhaustionAt: projectedAt(spec.session.projectedInMs),
      }),
      weekly: providerWindow(snapshot.weekly, {
        // `buildSnapshot` calls a week with a known reset "Weekly quota" and one
        // without "Trailing 7 days"; keeping the sandbox's label beside a reset
        // instant would draw a heading that contradicts the line next to it.
        label: "Weekly quota",
        fraction: plan.weekly.utilization,
        guardFraction: spec.weekly.guardFraction,
        startsAt: weeklyEndsAt - 7 * day,
        endsAt: weeklyEndsAt,
        projectedExhaustionAt: projectedAt(spec.weekly.projectedInMs),
      }),
      plan,
      currentPlan: plan,
    },
    meta: {
      ...real.meta,
      hasSessionCeiling: true,
      hasWeeklyCeiling: true,
      planUsageFromApi: true,
    },
  };
}

/**
 * What `/api/usage` answers on an install that has set an install limit: the
 * "This install, last 24 hours" card with a filled bar, the guard's hatched
 * upper band and the longer "$X of $Y; the guard reads $Z" line, where the plain
 * visit draws the hatched "no install limit set" state.
 *
 * Only `install` is replaced, and in the browser, for the reason
 * `usageWithPlanCeilings` gives: the other road to a limit is `PUT
 * /api/settings`, whose write every later visit would read.
 *
 * The spend is invented and sits below the limit with the guard's reading above
 * the measured one, which is what a run in flight does to it (`InstallSpendCard`
 * prints the second only while it is the higher). Two Codex runs are included so
 * the card's last line is drawn too — it is the one that names the limit as not
 * bounding them, so it only exists beside a limit, and with it the card is at
 * its tallest.
 */
function usageWithInstallLimit(real) {
  return withInstallSpend(real, "usageWithInstallLimit", {
    limitUSD: 10,
    spentUSD: 4.2,
    spentGuardUSD: 6.1,
  });
}

/**
 * The `install` half of `usageWithInstallLimit`, with the spend handed in, so the
 * same card can be drawn under its limit and over it by the one function that
 * knows which keys make the card a card.
 */
function withInstallSpend(real, fixtureName, { limitUSD, spentUSD, spentGuardUSD }) {
  const installKeys = [
    "spentUSD",
    "spentGuardUSD",
    "limitUSD",
    "windowHours",
    "codexRuns",
    "codexTokens",
  ];
  requireKeys(real, ["install"], "(response)", fixtureName);
  requireKeys(real.install, installKeys, "install", fixtureName);
  return {
    ...real,
    install: {
      ...real.install,
      limitUSD,
      spentUSD,
      spentGuardUSD,
      codexRuns: 2,
      codexTokens: 184_000,
    },
  };
}

/**
 * What `/api/usage` answers when the meters are past the two thresholds
 * `severityFor` draws a colour for, and the install is over its limit: the
 * session at 78% (the warn fill, 0.7 up to 0.9), the week at 93% (the danger
 * fill, 0.9 and over) and the install at 125%, where the fill is clamped to the
 * track and the head prints the raw figure.
 *
 * Every other visit stays under 0.7, so each draws the green `bg-ok` fill and
 * the amber and red ones — and the ascii skin's `SEVERITY_TEXT` colours for the
 * same two — were drawn by none. Built by `withProviderWindows` so the windows
 * are provider-backed exactly as `usageWithPlanCeilings`' are and the two cannot
 * drift, and by `withInstallSpend` so the card keeps the keys the install-limit
 * visit's does.
 *
 * Both Claude meters carry a run-out, the longest line under a meter. The week's
 * guard reading sits above its fill (0.93 to 0.97), so the hatched band is drawn
 * against the danger colour as well as the green; the session's guard equals its
 * fill, the ordinary settled state. The install's guard reads $13.40 over a
 * measured $12.50, which is what a cycle in flight does to a card already over.
 * Invented figures throughout.
 */
function usageWithSeverityAndInstallOverLimit(real) {
  const minute = 60_000;
  const hour = 60 * minute;
  const windows = withProviderWindows(real, "usageWithSeverityAndInstallOverLimit", {
    session: { utilization: 0.78, guardFraction: 0.78, projectedInMs: 40 * minute },
    weekly: { utilization: 0.93, guardFraction: 0.97, projectedInMs: 9 * hour },
    scopedWeekly: [],
  });
  return withInstallSpend(windows, "usageWithSeverityAndInstallOverLimit", {
    limitUSD: 10,
    spentUSD: 12.5,
    spentGuardUSD: 13.4,
  });
}

/**
 * What `/api/usage` answers on an install with typed ceilings and no provider
 * reading, a 20% reserve and a pinned 5-hour reset: the window card's
 * `ceilingDetail` lines for a cost ceiling with a reserve and a token ceiling
 * beside it, and for a token ceiling with a reserve, plus the "Window start set
 * by a manual reset" note and the week's trailing "Not projected to run out".
 *
 * The session is the longest line under any meter on the dashboard — "Ceiling
 * $40.00 API-equivalent: your $50.00 less 20.0% reserve · token ceiling 38.0%" —
 * and so the likeliest to wrap at 390; the pinned note is the second.
 *
 * One visit for the pin and the typed ceilings because they are one install:
 * `windowCardNotes` calls a reset "pinned" only while the provider named no
 * instant, which is exactly the install with no credential that types its
 * ceilings. `plan` and `currentPlan` are set to null here rather than left to
 * the sandbox, so a sandbox that one day held a credential would not turn the pin
 * into a "provider" reset and leave the note undrawn without the visit noticing.
 * The week has no reset (`endsInMs` 0, `weeklyResets` false on the page) and a
 * ceiling, so it is projectable with nothing to project: the trailing
 * "Not projected to run out", which no other visit draws.
 *
 * Invented figures. `limit` is the effective ceiling, the typed one less the
 * reserve, as `limitConfig()` hands it to `makeWindow`.
 */
function usageWithTypedCeilingsAndPinnedReset(real) {
  const minute = 60_000;
  return withTypedCeilingWindows(real, "usageWithTypedCeilingsAndPinnedReset", {
    reserve: 0.2,
    configuredCeilings: {
      sessionCost: 50,
      weeklyCost: null,
      sessionTokens: 600_000,
      weeklyTokens: 1_500_000,
    },
    pinSessionReset: true,
    session: {
      metric: "cost",
      fraction: 0.46,
      costFraction: 0.46,
      tokenFraction: 0.38,
      limit: 40,
      endsInMs: 150 * minute,
      projectedInMs: 90 * minute,
    },
    weekly: {
      metric: "tokens",
      fraction: 0.52,
      costFraction: null,
      tokenFraction: 0.52,
      limit: 1_200_000,
      endsInMs: 0,
      projectedInMs: null,
    },
  });
}

/**
 * What `/api/usage` answers when a window's reset has passed since the reading
 * and no reserve is held: "Reset since this reading" under the session, and the
 * other two `ceilingDetail` lines, which carry no reserve — a token ceiling
 * ("Ceiling 600.0k raw tokens") and a cost ceiling ("Ceiling $300.00
 * API-equivalent, your estimate") — the pair the visit above cannot draw
 * because it holds a reserve.
 *
 * The session's `endsAt` is twelve minutes behind the response's own `now`, which
 * is what `windowOutlook` reads as "reset" before it looks at any projection; the
 * head beside the meter then says "Reset 12m ago", so the two lines are drawn
 * together. The week resets in three days and is not projected to run out.
 */
function usageWithResetSinceReading(real) {
  const minute = 60_000;
  const day = 24 * 60 * minute;
  return withTypedCeilingWindows(real, "usageWithResetSinceReading", {
    reserve: 0,
    configuredCeilings: {
      sessionCost: null,
      weeklyCost: 300,
      sessionTokens: 600_000,
      weeklyTokens: null,
    },
    pinSessionReset: false,
    session: {
      metric: "tokens",
      fraction: 0.31,
      costFraction: null,
      tokenFraction: 0.31,
      limit: 600_000,
      endsInMs: -12 * minute,
      projectedInMs: null,
    },
    weekly: {
      metric: "cost",
      fraction: 0.24,
      costFraction: 0.24,
      tokenFraction: null,
      limit: 300,
      endsInMs: 3 * day,
      projectedInMs: null,
    },
  });
}

/**
 * Both windows as `buildWindow` emits them for a typed ceiling, built from the
 * real response and a description of each.
 *
 * The counterpart of `withProviderWindows` for an install the provider has not
 * read: `fractionMetric` and `limitMetric` are "cost" or "tokens", `planFraction`
 * is null, `limit` is the effective ceiling, and `guardFraction` equals `fraction`
 * because nothing here holds a model with no price — unless a window's spec names
 * a `guardFraction`, the unpriced-model gap that puts the guard's reading above
 * the measured one. `spec.<window>.endsInMs` is
 * the window's reset from the response's own `now` — negative for one that has
 * passed, 0 for a trailing total, which is what `buildSnapshot` emits for a week
 * with no reset — and `projectedInMs` is the run-out from the same instant, or
 * null for one that is not projected.
 */
function withTypedCeilingWindows(real, fixtureName, spec) {
  const snapshot = real?.snapshot;
  const now = snapshot?.now;
  if (typeof now !== "number") {
    throw new Error(
      `GET /api/usage answered a snapshot.now of ${JSON.stringify(now)}, so ${fixtureName} has no instant ` +
        "to put the resets and the run-outs after.",
    );
  }
  const windowKeys = [
    "label",
    "startsAt",
    "endsAt",
    "fraction",
    "planFraction",
    "guardFraction",
    "fractionMetric",
    "costFraction",
    "tokenFraction",
    "limit",
    "limitMetric",
    "projectedExhaustionAt",
  ];
  requireKeys(snapshot.session, windowKeys, "snapshot.session", fixtureName);
  requireKeys(snapshot.weekly, windowKeys, "snapshot.weekly", fixtureName);
  requireKeys(snapshot, ["plan", "currentPlan"], "snapshot", fixtureName);
  requireKeys(
    real.meta,
    [
      "hasSessionCeiling",
      "hasWeeklyCeiling",
      "planUsageFromApi",
      "reservedHeadroomFraction",
      "configuredCeilings",
      "sessionResetOverrideAt",
    ],
    "meta",
    fixtureName,
  );
  requireKeys(
    real.meta.configuredCeilings,
    ["sessionCost", "weeklyCost", "sessionTokens", "weeklyTokens"],
    "meta.configuredCeilings",
    fixtureName,
  );

  const hour = 60 * 60_000;
  const day = 24 * hour;
  const typedWindow = (base, label, length, window) => ({
    ...base,
    label,
    startsAt: now + window.endsInMs - length,
    endsAt: now + window.endsInMs,
    fraction: window.fraction,
    planFraction: null,
    costFraction: window.costFraction,
    tokenFraction: window.tokenFraction,
    guardFraction: window.guardFraction ?? window.fraction,
    fractionMetric: window.metric,
    limit: window.limit,
    limitMetric: window.metric,
    projectedExhaustionAt: window.projectedInMs === null ? null : now + window.projectedInMs,
  });
  return {
    ...real,
    snapshot: {
      ...snapshot,
      session: typedWindow(snapshot.session, snapshot.session.label, 5 * hour, spec.session),
      weekly: typedWindow(
        snapshot.weekly,
        // `buildSnapshot`'s own pair of names, for the reason `withProviderWindows` gives.
        spec.weekly.endsInMs > 0 ? "Weekly quota" : "Trailing 7 days",
        7 * day,
        spec.weekly,
      ),
      plan: null,
      currentPlan: null,
    },
    meta: {
      ...real.meta,
      hasSessionCeiling: true,
      hasWeeklyCeiling: true,
      planUsageFromApi: false,
      reservedHeadroomFraction: spec.reserve,
      configuredCeilings: spec.configuredCeilings,
      sessionResetOverrideAt: spec.pinSessionReset ? now + spec.session.endsInMs : null,
    },
  };
}

/**
 * What `/api/usage` answers when both windows are past their typed ceilings and
 * the guard reads higher still: the 5-hour window at 108% with the guard at 115%
 * and the week at 131% with the guard at 140%.
 *
 * `Meter` clamps the fill and the band to the track, so past 100% the band has
 * no room and the head used to print the pair ("108.0% – 115.0%") over a bar
 * with no hatch. The dashboard now hands the meter no band from a full fill, so
 * each head is the measured figure alone — `expectText` pins that as a line of
 * its own, which a range on that line would fail. Typed ceilings rather than a
 * provider reading, because a typed ceiling is how a window gets past 100% in
 * practice and `withProviderWindows` would put a utilisation past 1 that the
 * provider does not report.
 *
 * Both windows project a run-out at the response's own `now`, which is what
 * `etaFor` answers for a window already over its ceiling while something is
 * still burning; a null there would draw "Lasts to reset" under a meter that
 * reads 108%.
 *
 * Invented figures. The sandbox's real spend is untouched, so the line under each
 * head still names the transcript's own dollars.
 */
function usageWithWindowsPastCeiling(real) {
  const minute = 60_000;
  const day = 24 * 60 * minute;
  return withTypedCeilingWindows(real, "usageWithWindowsPastCeiling", {
    reserve: 0,
    configuredCeilings: {
      sessionCost: 40,
      weeklyCost: 300,
      sessionTokens: null,
      weeklyTokens: null,
    },
    pinSessionReset: false,
    session: {
      metric: "cost",
      fraction: 1.08,
      guardFraction: 1.15,
      costFraction: 1.08,
      tokenFraction: null,
      limit: 40,
      endsInMs: 90 * minute,
      projectedInMs: 0,
    },
    weekly: {
      metric: "cost",
      fraction: 1.31,
      guardFraction: 1.4,
      costFraction: 1.31,
      tokenFraction: null,
      limit: 300,
      endsInMs: 3 * day,
      projectedInMs: 0,
    },
  });
}

/**
 * The `/api/usage` answers a visit can be given, each with the sentence the
 * harness uses when the page never asked for it.
 *
 * `expectText`, where present, is text the served page must print — a string,
 * or a RegExp for a line that carries an instant the server's clock chose. It is the
 * harness's check that a fixture still reaches the state it is named for, for the
 * keys `requireKeys` cannot see — a field that is `null` in the sandbox's real
 * response, so there is nothing to look a key up in. It is not an assertion about
 * the interface and is not applied to the four checks below.
 */
const USAGE_FIXTURES = {
  codexAndTelemetry: {
    build: usageWithCodexAndLiveTelemetry,
    drew: "the Codex and live-telemetry cards",
  },
  planCeilings: {
    build: usageWithPlanCeilings,
    drew: "the filled meters and run-out lines",
  },
  modelWallAndGuardBand: {
    build: usageWithModelWallAndGuardBand,
    drew: "the per-model weekly line, the guard bands and the lasts-to-reset outlook",
    expectText: ["Per-model weekly: Opus 71.0% · Sonnet 22.0%", "Lasts to reset"],
  },
  installLimit: {
    build: usageWithInstallLimit,
    drew: "the install card with a limit set",
    expectText: ["$4.20 of $10.00; the guard reads $6.10"],
  },
  severityAndInstallOverLimit: {
    build: usageWithSeverityAndInstallOverLimit,
    drew: "the warn and danger fills and the install card over its limit",
    // Every figure here is a number the fixture set, but what is asserted is
    // that the page printed it: the two heads are what say which side of 0.7
    // and 0.9 a meter was drawn on, and "Limit reached" is the install's head
    // once its bar is full, where it used to print a range the bar could not show.
    expectText: [
      "78.0%",
      "93.0% – 97.0%",
      "Limit reached",
      "$12.50 of $10.00; the guard reads $13.40",
    ],
  },
  typedCeilingsAndPinnedReset: {
    build: usageWithTypedCeilingsAndPinnedReset,
    drew: "the typed ceilings with a reserve, the pinned reset note and the trailing outlook",
    // The provider-backed fixtures hand the page `plan` and `currentPlan`; this
    // one hands it null, so all four lines come from keys `requireKeys` can see
    // only as present — what is asserted here is that the page printed them.
    expectText: [
      "Ceiling $40.00 API-equivalent: your $50.00 less 20.0% reserve · token ceiling 38.0%",
      "Ceiling 1.20M raw tokens: your 1.50M less 20.0% reserve",
      "Window start set by a manual reset",
      // A pattern because the instant is the server's clock: the pin is 2.5 hours
      // back, so it prints a bare time except in the first 2.5 hours of a day,
      // when it prints a date as well. The numeric `toLocaleString()` this
      // replaced ("11/9/2026, 10:21:12 AM") matches neither shape.
      /usage before (?:\S+ \d{1,2}, )?\d{2}:\d{2}(?: [AP]M)? is excluded here/,
      "Not projected to run out",
    ],
  },
  windowsPastCeiling: {
    build: usageWithWindowsPastCeiling,
    drew: "both window meters past their ceilings with the guard reading higher still",
    // A line of its own: the head and the label sit in separate flex items, so a
    // range would print "108.0% – 115.0%" on that line and not match.
    expectText: [/^108\.0%$/m, /^131\.0%$/m],
  },
  resetSinceReading: {
    build: usageWithResetSinceReading,
    drew: "the reset-since-reading outlook and the two ceiling lines without a reserve",
    expectText: [
      "Reset since this reading",
      "Ceiling 600.0k raw tokens",
      "Ceiling $300.00 API-equivalent, your estimate",
    ],
  },
};

/**
 * What `GET /api/runs/<id>` answers for a run that has spent past its cost cap:
 * $12.00 measured against a $10.00 cap, with $1.00 of a killed cycle's estimate on
 * top, so the guard reads $13.00.
 *
 * The run page's "Spend" bar (`guardBars` in `src/app/runs/[id]/page.tsx`) is full
 * from there and `Meter` has no room for a band on a full track, so the head is
 * `$12.00 / $10.00` and the guard's reading moves to the detail line. Nothing in
 * the sandbox spends — `CLAUDE_BIN` cannot spawn — so the seeded run holds a null
 * cap and $0.00, and the fixture is the only road to the state.
 *
 * `spent_usd_est` is optional in the DTO and absent from the real answer of a run
 * that never had a cycle killed, so `requireKeys` cannot see it: `expectText` on the
 * fixture's entry is what fails the visit when the page stops reading it. The
 * three keys it can see are the ones the page reads the cap and the measured spend
 * from.
 */
function runPastItsSpendCap(real) {
  const name = "runPastItsSpendCap";
  const route = "GET /api/runs/<id>";
  requireKeys(real, ["run"], "(response)", name, route);
  requireKeys(real.run, ["budget", "spent_usd"], "run", name, route);
  requireKeys(real.run.budget, ["maxRunCostUSD"], "run.budget", name, route);
  return {
    ...real,
    run: {
      ...real.run,
      budget: { ...real.run.budget, maxRunCostUSD: 10 },
      spent_usd: 12,
      spent_usd_est: 1,
    },
  };
}

/**
 * What `GET /api/workflows/<id>/instances/<instanceId>` answers for an instance
 * that has spent past its cost limit: $22.00 measured against $20.00, with the
 * guard at $24.00 for the work still running or killed before it reported.
 *
 * The same state as `runPastItsSpendCap`, on the "Spent across blocks" meter of
 * `src/app/workflows/[id]/instances/[instanceId]/page.tsx`: the head is `$22.00`
 * and the detail line carries the limit and the guard's reading. `spentSubjects`
 * and `spentUnmeasured` are set so the figure is a complete reading of one block
 * — the seeded instance's block never ran, and a spend with no subject to have
 * spent it is a state the page does not otherwise reach.
 */
function instanceSpendPastItsLimit(real) {
  const name = "instanceSpendPastItsLimit";
  const route = "GET /api/workflows/<id>/instances/<instanceId>";
  requireKeys(real, ["instance"], "(response)", name, route);
  requireKeys(
    real.instance,
    ["instanceBudget", "spentUSD", "spentGuardUSD", "spentSubjects", "spentUnmeasured"],
    "instance",
    name,
    route,
  );
  requireKeys(real.instance.instanceBudget, ["maxInstanceCostUSD"], "instance.instanceBudget", name, route);
  return {
    ...real,
    instance: {
      ...real.instance,
      instanceBudget: { ...real.instance.instanceBudget, maxInstanceCostUSD: 20 },
      spentUSD: 22,
      spentGuardUSD: 24,
      spentSubjects: 1,
      spentUnmeasured: 0,
    },
  };
}

/**
 * The answers to the pages addressed by an id that a visit can be given, shaped
 * as `USAGE_FIXTURES`' are with one more field: `path` takes the seeds and names
 * the one pathname to answer, because the id in it exists only once `seed` has
 * run. Same `drew` and `expectText`, with the same meaning.
 */
const RECORD_FIXTURES = {
  runPastItsSpendCap: {
    build: runPastItsSpendCap,
    path: (seeds) => `/api/runs/${encodeURIComponent(seeds.runId)}`,
    drew: "the run page's Spend bar past its cap with the guard reading higher",
    // A line of its own, and the whole of it: the head and the label sit in
    // separate flex items, and a band would split the head across an en dash
    // ("$12.00 – $13.00 / $10.00"). The detail line is where the guard's figure
    // went, and it is the only thing on the page that prints it.
    expectText: [/^\$12\.00 \/ \$10\.00$/m, "The guard reads $13.00"],
  },
  instanceSpendPastItsLimit: {
    build: instanceSpendPastItsLimit,
    path: (seeds) =>
      `/api/workflows/${encodeURIComponent(seeds.workflowId)}/instances/${encodeURIComponent(seeds.instanceId)}`,
    drew: "the instance's Spent across blocks meter past its limit with the guard reading higher",
    // The head alone on its line; a range would print "$22.00 – $24.00" there.
    expectText: [/^\$22\.00$/m, "of $20.00; the guard reads $24.00"],
  },
};

/**
 * Serve the artifact that actually ships, or fall back to `next start`.
 *
 * `next.config.ts` sets `output: "standalone"`. The container runs
 * `.next/standalone/server.js`, so this does too — which means copying the
 * static assets beside it exactly as the `Dockerfile` does. Skipping that copy
 * is not a visible failure: the pages still render, without any CSS, and the
 * sideways-scroll assertion then measures an unstyled document and passes
 * everything.
 *
 * The fallback was written for the agent containers, where `next build` could
 * not finish: the worktree sits on a virtiofs mount whose directory cache
 * outlives an unlink, so the standalone copy died on a spurious ENOENT/ENOTDIR
 * against a path whose parent is right there, on a different path every run.
 * `scripts/redirect-dist-dir.mjs` moves the output off that mount and those
 * containers now reach the standalone branch, so this is no longer their only
 * road — it is kept because a `.next` without a bundle beside it is still a
 * state this can be handed, and half a check beats refusing to run. `next
 * start` serves such a build — Next warns that `start` does not work with
 * `output: "standalone"`, but the warning is the whole of it and the app
 * serves.
 *
 * That mode is a strictly weaker check: it proves nothing about whether the
 * shipped bundle boots or whether the `node_modules` tracing copied into it is
 * complete, which is exactly the class of defect a standalone-only run catches.
 * So it is second choice, never silent, and `main` prints which one it took.
 */
function stageServer(port) {
  const standalone = path.join(REPO, ".next", "standalone");
  if (!fs.existsSync(path.join(REPO, ".next", "BUILD_ID"))) {
    skip(
      "no production build in .next/. Run:\n\n" +
        "    env -u __NEXT_PRIVATE_STANDALONE_CONFIG npm run build\n\n" +
        "  (the -u is load-bearing inside a UsageFoundry container: an inherited\n" +
        "  __NEXT_PRIVATE_STANDALONE_CONFIG makes next build die in loadConfig.)",
    );
  }

  if (fs.existsSync(path.join(standalone, "server.js"))) {
    fs.cpSync(path.join(REPO, ".next", "static"), path.join(standalone, ".next", "static"), {
      recursive: true,
      force: true,
    });
    if (fs.existsSync(path.join(REPO, "public"))) {
      fs.cpSync(path.join(REPO, "public"), path.join(standalone, "public"), {
        recursive: true,
        force: true,
      });
    }
    return {
      banner: "serving .next/standalone/server.js — the artifact the container ships",
      argv: [path.join(standalone, "server.js")],
      cwd: standalone,
      // `next build` copies `.env` in beside the server, and the standalone
      // server loads it from its own directory rather than from the repo.
      envDir: standalone,
    };
  }

  const nextBin = path.join(REPO, "node_modules", "next", "dist", "bin", "next");
  if (!fs.existsSync(nextBin)) {
    skip(
      `.next/BUILD_ID exists but neither ${standalone}/server.js nor ${nextBin} does.\n` +
        "  The build is not a standalone one and there is no next binary to serve it with.",
    );
  }
  return {
    banner:
      "serving .next/ via `next start` — FALLBACK, because .next/standalone/server.js\n" +
      "  is absent. Everything below is a real check of the pages, but nothing here\n" +
      "  exercises the standalone bundle the container actually runs.",
    // Explicit rather than via PORT/HOSTNAME: `next start` defaults its host to
    // 0.0.0.0, which would put a seeded smoke install on the container network
    // for the length of the run.
    argv: [nextBin, "start", "-H", "127.0.0.1", "-p", String(port)],
    cwd: REPO,
    envDir: REPO,
  };
}

/**
 * Every key the operator's `.env` sets, so each can be blanked.
 *
 * Whichever directory the server loads its `.env` from — `.next/standalone/`,
 * which `next build` copies it into, or the repo root under `next start` — it
 * is loaded at boot, which quietly undoes the isolation `serverEnv` is for.
 * The one that proved it: a seeded run failing under this harness reached
 * `deliver()` in `notify.ts` and POSTed to the operator's real
 * `UF_WEBHOOK_URL`, from a smoke test, on their own machine.
 *
 * Blanking rather than deleting the file, because the file is somebody else's:
 * Next's `loadEnvConfig` only fills keys that are `undefined`, so a key already
 * present as `""` is left alone. Reading the keys off the file rather than
 * listing them here is what keeps this true of a variable added next year.
 */
function envKeysToBlank(envDir) {
  const dotenv = path.join(envDir, ".env");
  if (!fs.existsSync(dotenv)) return {};
  const blanked = {};
  for (const line of fs.readFileSync(dotenv, "utf8").split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (match !== null) blanked[match[1]] = "";
  }
  return blanked;
}

/**
 * The child's environment is built from nothing rather than inherited.
 *
 * This matters more than it looks. A shell inside a UsageFoundry container
 * already carries `UF_AUTH_TOKEN`, `WORKSPACE_ROOTS`, `DATA_DIR` and
 * `CLAUDE_HOME` for the *real* install, and every one of them silently outranks
 * what this function is trying to set — `WORKSPACE_ROOTS` in particular beats
 * `WORKSPACE_ROOT`, so an inherited one points the smoke pass at the operator's
 * own mounts. Naming every variable, and blanking the ones the staged `.env`
 * would otherwise supply, is the only way this is reproducible off one machine.
 */
function serverEnv(sandbox, token, port, envDir) {
  return {
    ...envKeysToBlank(envDir),
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: sandbox.root,
    TZ: "UTC",
    NODE_ENV: "production",
    PORT: String(port),
    HOSTNAME: "127.0.0.1",
    DATA_DIR: sandbox.dataDir,
    CLAUDE_HOME: sandbox.claudeHome,
    CLAUDE_BIN: sandbox.claudeBin,
    WORKSPACE_ROOT: sandbox.workspace,
    UF_AUTH_TOKEN: token,
    // Staged, for `seed`'s reason one variable over: the Tools section draws a
    // row per declared tool and an empty install renders one `Empty` line, so a
    // pass that set neither of these would measure the nothing-state at both
    // widths and never the rows. Three entries across the two groups, chosen to
    // need nothing installed and to land on three different badges — a package
    // that will not resolve, a bare checkout path that names no command at all,
    // and an extension no volume here holds.
    UF_PY_TOOLS: "ruff==0.5.0|/workspace/mytool",
    UF_GH_EXTENSIONS: "dlvhdr/gh-dash",
  };
}

/**
 * The bearer token the throwaway server is started with. Not a credential: it
 * exists so the pass runs against the middleware every real install has
 * switched on, rather than against UF_ALLOW_NO_AUTH, whose banner is on every
 * page and would be measured as part of every layout.
 *
 * It has to be long enough to say nothing at boot, for the same reason. Under
 * `MIN_TOKEN_LENGTH` the dashboard draws a warn-tone `configProblems` notice
 * above its grid ("UF_AUTH_TOKEN is shorter than 32 characters…"), which this
 * pass would then measure as part of `/` at every width and in both skins — the
 * notice is real for an operator and a fixture artefact here. The bound is read
 * out of `authGuard.ts` rather than copied, so raising it makes the pass draw
 * the page it did before instead of quietly measuring one with a notice on it;
 * the read throws if the declaration changes shape, because a silent fallback
 * to some remembered number is exactly the drift this avoids. `randomBytes(n)`
 * as hex is `2n` characters, so asking for `MIN_TOKEN_LENGTH` bytes clears the
 * bound with room and needs no rounding.
 */
function smokeToken() {
  const file = path.join(REPO, "src", "lib", "authGuard.ts");
  const declaration = /export const MIN_TOKEN_LENGTH = (\d+);/.exec(fs.readFileSync(file, "utf8"));
  if (declaration === null) {
    throw new Error(
      `could not find \`export const MIN_TOKEN_LENGTH = <number>;\` in ${file}, so the smoke ` +
        "token cannot be sized against it. Update smokeToken() in scripts/smoke-pages.mjs.",
    );
  }
  return randomBytes(Number(declaration[1])).toString("hex");
}

async function waitForHealth(baseUrl, headers, log) {
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/api/health`, { headers });
      if (response.ok) return;
    } catch {
      /* not listening yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(
    `the server did not answer /api/health within ${BOOT_TIMEOUT_MS / 1000}s. Its output:\n${log()}`,
  );
}

async function sendJSON(method, baseUrl, pathname, headers, body) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${method} ${pathname} answered ${response.status}: ${text}`);
  }
  return JSON.parse(text);
}

/**
 * Refuse to run if the sandbox's transcripts did not reach the usage route.
 *
 * Not an assertion about the interface — it reads an API, not the page, and it is
 * the transcript counterpart of the check that `data-skin` arrived: everything
 * the dashboard half of this pass measures is worthless if `seedTranscripts` wrote
 * lines the parser rejects, because `/` then falls back to `FirstRun` and every
 * assertion goes green over the nothing-state, which is the failure this seeding
 * exists to end. A parser change that stopped accepting the fixture would
 * otherwise return the pass to exactly that, silently.
 */
async function requireSeededUsage(baseUrl, headers) {
  const response = await fetch(`${baseUrl}/api/usage`, { headers });
  const text = await response.text();
  if (!response.ok) throw new Error(`GET /api/usage answered ${response.status}: ${text.slice(0, 300)}`);
  const entryCount = JSON.parse(text)?.meta?.entryCount;
  if (typeof entryCount !== "number" || entryCount <= 0) {
    throw new Error(
      `GET /api/usage reported meta.entryCount ${JSON.stringify(entryCount)} over the sandbox's ` +
        "synthetic transcripts, so `/` would draw FirstRun instead of its meters. " +
        "`seedTranscripts` no longer writes lines `parseLine` in src/lib/transcripts.ts accepts.",
    );
  }
}

/**
 * A vault on disk, then the two settings that point the install at it.
 *
 * The files are written straight into the sandbox workspace because they are not
 * the app's to create — it reads a directory somebody else keeps, and there is no
 * API for putting a note in it. The *settings* still go through the app's own
 * door, which is where the mount id is validated and the subpath is refused for
 * escaping the mount.
 *
 * Basenames rather than titles: a `[[wikilink]]` resolves against the file's own
 * name, so `[[Second note]]` needs `Second note.md` and nothing else will do.
 */
async function seedVault(baseUrl, headers, workspace) {
  const vault = path.join(workspace, "vault");
  fs.mkdirSync(vault, { recursive: true });
  fs.writeFileSync(
    path.join(vault, "Smoke pass index.md"),
    "---\ntitle: Smoke pass index\ntags: [smoke]\n---\n\n" +
      "Seeded by the smoke pass. Links to [[Second note]], which exists, and to\n" +
      "[[Missing note]], which does not.\n",
  );
  fs.writeFileSync(
    path.join(vault, "Second note.md"),
    "---\ntitle: Second note\ntags: [smoke]\n---\n\n" +
      "Linked from [[Smoke pass index]], so the backlinks pane has a row.\n",
  );
  // No frontmatter, deliberately: it is the third of the three things the health
  // pane counts, and an all-tidy vault renders none of them.
  fs.writeFileSync(
    path.join(vault, "Unfiled note.md"),
    "A note nobody linked and nobody filed.\n",
  );

  await sendJSON("PUT", baseUrl, "/api/settings", headers, {
    knowledgeBaseMountId: "workspace",
    knowledgeBaseSubpath: "vault",
  });
}

/**
 * Seed through the app's own API, never by writing to its database.
 *
 * The pages addressed by an id (`DYNAMIC_PAGES`) are about a third of the pass, and
 * a page fetching an id that does not exist logs a console error for the 404 — so
 * the ids have to be real or that third measures the wrong thing. The app permits
 * exactly one writer to a data directory and says so at boot, which rules out
 * opening the SQLite file from here while the server holds it.
 */
async function seed(baseUrl, headers, workspace) {
  const run = await sendJSON("POST", baseUrl, "/api/runs", headers, {
    folder: path.join(workspace, "project"),
    prompt: "Seeded by the smoke pass. Nothing spawns: CLAUDE_BIN exits 1.",
    maxIterations: 1,
    budget: {},
  });
  // One input, named in the block's task because an input no block uses is
  // refused at save. It is what puts three cards under the four assertions that
  // a workflow without one never draws: the Run page's Inputs, the editor's
  // populated "Inputs asked at Run" and the instance's Inputs. The default is
  // longer than a 390px line so the value wraps where it is printed, and the
  // run below sends no values, so the instance is started with that default —
  // the request a schedule makes.
  const workflow = await sendJSON("POST", baseUrl, "/api/workflows", headers, {
    name: "Smoke pass workflow",
    graph: {
      nodes: [
        {
          id: "n1",
          name: "Block one",
          task: "Seeded by {{source}}.",
          mountId: "workspace",
          path: "project",
        },
      ],
      edges: [],
    },
    variables: [
      {
        name: "source",
        label: "What seeded this",
        required: true,
        defaultValue:
          "the smoke pass, which opens every page in two skins at two widths and spawns nothing",
      },
    ],
  });
  const instance = await sendJSON("POST", baseUrl, `/api/workflows/${workflow.workflow.id}/run`, headers, {});
  // Carries a project, because the task page's folder picker draws a second
  // select from it — an unassigned task would load the same page with half of
  // the widest row on it never rendered.
  const task = await sendJSON("POST", baseUrl, "/api/tasks", headers, {
    title: "Seeded by the smoke pass",
    body: "Nothing picks this up: no run is started for a task by filing it.",
    mountId: "workspace",
    folder: "project",
  });
  await seedVault(baseUrl, headers, workspace);
  return {
    runId: run.run.id,
    workflowId: workflow.workflow.id,
    instanceId: instance.instance.id,
    taskId: task.task.id,
  };
}

/**
 * Every page file Next routes to, as the URL pattern it serves: `/runs/[id]/touched`.
 *
 * Read off the disk because this file used to carry the list by hand under a
 * comment — and a `CLAUDE.md` paragraph — saying "every `src/app/**\/page.tsx`".
 * Nothing made that true. `/usage` was added as a page, the pass reported its
 * usual clean total, and the page had never been opened: a list that can be
 * short by one entry fails by printing a smaller number, which nobody reads.
 *
 * A folder's name is its URL segment, taken as written. Next also has route
 * groups (`(name)`) and private folders (`_name`) that are not segments; this repo
 * has none, and one added later would be requested under its folder name and
 * fail with a 404 that names it, which is the cue to teach this about them
 * rather than a reason to carry the handling before it is needed.
 */
function discoverPagePatterns() {
  const appDir = path.join(REPO, "src", "app");
  const patterns = [];
  function walk(dir, segments) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), [...segments, entry.name]);
      } else if (/^page\.(?:tsx|ts|jsx|js)$/.test(entry.name)) {
        patterns.push("/" + segments.join("/"));
      }
    }
  }
  try {
    walk(appDir, []);
  } catch (error) {
    // The same reason as `skinStorageKey`: an unreadable tree is a pass that did
    // not run, and a bare throw would exit 1 and report it as a page that failed.
    skip(`could not read ${path.relative(REPO, appDir)}: ${error.message}`);
  }
  if (patterns.length === 0) skip(`${path.relative(REPO, appDir)} holds no page file.`);
  return patterns.sort();
}

/**
 * The pages addressed by a parameter, each bound to the seed that makes it real.
 *
 * Keyed by the whole pattern rather than by the parameter's name, because `[id]`
 * is a run under `/runs`, a task under `/tasks` and a workflow under
 * `/workflows`, and a table keyed on `id` would guess. It is also what makes a
 * new `/runs/[id]/<something>` fail by name instead of being quietly opened with
 * whichever id looked closest.
 *
 * Ids have to be real: a page fetching one that does not exist logs a console
 * error for the 404, so a made-up one would measure the wrong thing.
 */
const DYNAMIC_PAGES = {
  "/runs/[id]": (seeds) => ({ id: seeds.runId }),
  "/runs/[id]/conflicts": (seeds) => ({ id: seeds.runId }),
  "/runs/[id]/touched": (seeds) => ({ id: seeds.runId }),
  // Not seeded, and it cannot be: a receipt is written by the applier into a
  // named volume the host has no copy of, so what this asserts is the page's
  // "no receipt names this stack" state. That is the state an operator most
  // often reaches it in — from a link on a row whose stack has since been
  // removed — and the half with a receipt is verified by hand against the
  // container, in `docs/verification.md`.
  "/settings/stacks/[name]": () => ({ name: "none-declared" }),
  "/tasks/[id]": (seeds) => ({ id: seeds.taskId }),
  "/workflows/[id]": (seeds) => ({ id: seeds.workflowId }),
  "/workflows/[id]/edit": (seeds) => ({ id: seeds.workflowId }),
  "/workflows/[id]/instances/[instanceId]": (seeds) => ({
    id: seeds.workflowId,
    instanceId: seeds.instanceId,
  }),
};

const isDynamic = (pattern) => pattern.includes("[");

/** Patterns that name a parameter and have no entry in `DYNAMIC_PAGES`. */
function unboundPatterns(patterns) {
  return patterns.filter((pattern) => isDynamic(pattern) && !(pattern in DYNAMIC_PAGES));
}

/** Each pattern with its parameters filled in from the seeds: what to request. */
function routes(patterns, seeds) {
  return patterns.map((pattern) => {
    if (!isDynamic(pattern)) return { pattern, url: pattern };
    const values = DYNAMIC_PAGES[pattern](seeds);
    const url = pattern.replace(/\[([^\]]+)\]/g, (_match, name) => {
      if (typeof values[name] !== "string") {
        throw new Error(`DYNAMIC_PAGES["${pattern}"] supplies no value for [${name}]`);
      }
      return encodeURIComponent(values[name]);
    });
    return { pattern, url };
  });
}

/**
 * Boxes wider than the box they sit in — the overflow the document cannot show.
 *
 * Assertion 3 stands on the *document's* scroll width, and that is blind to the
 * most damaging narrow-viewport failure this app has: `AppShell`'s outermost
 * wrapper is `flex overflow-hidden`, so a box wider than the pane is **clipped**
 * rather than allowed to scroll the document. `scrollWidth` stays equal to
 * `clientWidth` and the page reports clean with its right-hand side off screen
 * and unreachable. Measured 2026-09-10 on `/chat` at 390x844: the thread card
 * and the proposals card were each 584px inside a 358px grid track, and this
 * file passed that page at that width with an identical `44/44 page loads
 * clean`.
 *
 * The guard is on the **parent**, and it is the whole of what keeps the true
 * positives. A parent that declares a scroll mechanism is overflowing on
 * purpose: a `<pre class="overflow-x-auto">` whose `<code>` is 824px inside
 * 318px is correct, and so is a `TableWrap` around a wide table. Only a parent
 * whose `overflow-x` is `visible` is claiming its child fits.
 *
 * Three things are excluded, and each was read off a run rather than guessed:
 *
 *   - a parent whose `clientWidth` is 0 has no content box to measure against.
 *     An inline `<span>` or `<a>` reports 0, and so does a stacked `Table`'s
 *     cell; comparing against it would call every child's full width overflow.
 *   - **inside an `<svg>`** nothing is a CSS box: a `<path>` is laid out in the
 *     viewBox's own coordinate system, which is then scaled to fit. The root
 *     `<svg>` is a replaced CSS box and is measured, through its client rect —
 *     `offsetWidth` is an `HTMLElement` property and is `undefined` on every
 *     SVG element, and `undefined - 346` is `NaN`, which slips past a `<=`
 *     rather than failing it. 268 hits in the first run, all of them this.
 *   - an **out-of-flow** element is measured against its nearest positioned
 *     ancestor, not against its parent, so the two numbers are different boxes.
 *     `.uf-ascii-frame` is the case that proved it: `globals.css` gives it
 *     `inset: calc(-0.5em - 1px)`, deliberately drawing the character border
 *     *outside* its host, and it reported 361px in 346px on every ascii page.
 */
function clippedOverflow() {
  function describe(element) {
    const classes =
      typeof element.className === "string" && element.className.trim() !== ""
        ? "." + element.className.trim().split(/\s+/).slice(0, 3).join(".")
        : "";
    return element.tagName.toLowerCase() + classes;
  }
  const hits = [];
  for (const element of document.querySelectorAll("body *")) {
    if (!(element instanceof HTMLElement) && !(element instanceof SVGSVGElement)) continue;
    const parent = element.parentElement;
    if (parent === null || parent.clientWidth === 0) continue;
    const width =
      element instanceof HTMLElement
        ? element.offsetWidth
        : Math.round(element.getBoundingClientRect().width);
    // The 1px allowance is for a fractional layout rounded up to an integer;
    // a real clipping defect is tens of pixels or more.
    if (width - parent.clientWidth <= 1) continue;
    // The style reads sit behind that arithmetic on purpose: `getComputedStyle`
    // forces a style recalculation, and a page has thousands of elements but
    // only a handful that are over-wide at all.
    if (getComputedStyle(parent).overflowX !== "visible") continue;
    const style = getComputedStyle(element);
    if (style.position === "absolute" || style.position === "fixed") continue;
    // The **margin** box is what occupies the parent, and a negative horizontal
    // margin is the author asking for the extra width rather than losing it: a
    // full-bleed sticky footer is `-mx-4` inside a padded pane, and it measured
    // 390px in a 358px <form> at 390 and 1056 in 1016 at 1280 — both exactly
    // its own margins, both reaching the pane edge with nothing cut off.
    const over =
      width + parseFloat(style.marginLeft) + parseFloat(style.marginRight) - parent.clientWidth;
    if (over <= 1) continue;
    hits.push({
      over,
      text: `<${describe(element)}> ${width}px in ${parent.clientWidth}px <${describe(parent)}>`,
    });
  }
  return hits.sort((a, b) => b.over - a.over).map((hit) => hit.text);
}

/**
 * Name the widest thing on the page, so a sideways-scroll failure is actionable
 * rather than merely true. Diagnostic only — the assertion above it stands on
 * the document's own scroll width.
 */
function widestOffender() {
  const limit = document.documentElement.clientWidth;
  let worst = null;
  for (const element of document.querySelectorAll("body *")) {
    const box = element.getBoundingClientRect();
    if (box.width === 0 || box.right <= limit) continue;
    if (worst !== null && box.right <= worst.right) continue;
    const classes =
      typeof element.className === "string" && element.className.trim() !== ""
        ? "." + element.className.trim().split(/\s+/).slice(0, 3).join(".")
        : "";
    worst = { right: box.right, tag: element.tagName.toLowerCase() + classes };
  }
  return worst;
}

/**
 * Answer the page's own polls of one route with the real response as `build`
 * rewrites it, and count how many it answered.
 *
 * The count is a check on this harness and not on the interface: a route
 * pattern that stopped matching (the poll moved, or its query changed shape)
 * would leave the visit drawing the plain page under the fixtured visit's name
 * and report the fixture's states present. `/api/usage/remaining` is a different
 * route and is left alone by matching the whole pathname — as is
 * `/api/runs/<id>/stream` beside `/api/runs/<id>`.
 *
 * Only a GET is rewritten. `/api/runs/<id>` is also where a run is stopped and
 * deleted, and a fixture shaped for the page's read must never be handed a
 * write's answer; no visit clicks, so this is a guard on a future one.
 *
 * A fixture that fails is `abort`ed and recorded rather than thrown: an error
 * inside a route handler is not delivered to `checkPage`, and the request would
 * hang until the navigation timeout and be reported as a timeout.
 */
async function serveFixture(page, pathname, build) {
  const served = { count: 0, errors: [] };
  await page.route(
    (url) => url.pathname === pathname,
    async (route) => {
      if (route.request().method() !== "GET") {
        await route.continue();
        return;
      }
      try {
        const response = await route.fetch();
        if (!response.ok()) {
          await route.fulfill({ response });
          return;
        }
        const body = build(await response.json());
        served.count += 1;
        await route.fulfill({
          status: 200,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
          body: JSON.stringify(body),
        });
      } catch (error) {
        served.errors.push(error.message);
        await route.abort();
      }
    },
  );
  return served;
}

/**
 * Loads navigate concurrently, and that is part of what this pass checks.
 *
 * Several documents requested at once against the one server used to fail a
 * load with "Minified React error #418" (a hydration mismatch) on a random page
 * in 7 of 20 runs, and in 3 of 66 at a quieter hour (measured 2026-12-09; the
 * entry is in `docs/verification/interface-app-shell.md`). The skin check
 * failed beside it, because React discarding the server's markup takes the
 * pre-paint attribute with it. The cause was in the app, not in this harness:
 * a page that arrived as a lazy RSC node, unwrapped directly by a host element
 * in `AppShell`, made React replay that element and re-claim a DOM node
 * mid-hydration — see `PageSlot` in `src/components/shell/AppShell.tsx`. The
 * loads took turns at navigating until that was fixed; they no longer do, so a
 * regression shows up here as the same #418 rather than being queued out of
 * sight. It is a matter of timing and load, so a green run is weak evidence on
 * its own: the fix was measured at 0 failed runs of 66. A failed load is
 * deliberately not retried.
 */
function navigate(page, url) {
  return page.goto(url, { waitUntil: "load", timeout: NAV_TIMEOUT_MS });
}

async function checkPage(context, baseUrl, route, width, skin, fixture = null) {
  const page = await context.newPage();
  const problems = [];
  const consoleErrors = [];
  // A fixture without a `pathname` is one of `USAGE_FIXTURES`, which answer the
  // dashboard's poll.
  const pathname = fixture?.pathname ?? "/api/usage";
  const served = fixture !== null ? await serveFixture(page, pathname, fixture.build) : null;
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => {
    consoleErrors.push(`uncaught ${error.message}`);
  });

  try {
    const response = await navigate(page, `${baseUrl}${route}`);
    if (response === null) {
      problems.push("no response");
    } else if (response.status() !== 200) {
      problems.push(`HTTP ${response.status()}`);
    }

    await page.waitForTimeout(SETTLE_MS);

    if (served !== null) {
      for (const message of served.errors) problems.push(`GET ${pathname} fixture failed: ${message}`);
      if (served.count === 0 && served.errors.length === 0) {
        problems.push(
          `GET ${pathname} fixture was never requested: this visit drew the plain page, not ${fixture.drew}`,
        );
      }
      if (served.count > 0 && (fixture.expectText ?? []).length > 0) {
        const printed = await page.evaluate(() => document.body.innerText);
        for (const text of fixture.expectText) {
          const found = typeof text === "string" ? printed.includes(text) : text.test(printed);
          if (!found) {
            problems.push(
              `GET ${pathname} fixture was served but the page never printed ${typeof text === "string" ? `"${text}"` : text}: ` +
                `this visit did not draw ${fixture.drew}`,
            );
          }
        }
      }
    }

    // Not a check of the interface but of this harness: everything the skin axis
    // asserts is worthless if the attribute never arrived, and it would arrive
    // as a clean run rather than as an error.
    const applied = await page.evaluate(() => document.documentElement.dataset.skin ?? null);
    if (applied !== skin.attribute) {
      const spell = (value) => (value === null ? "absent" : `"${value}"`);
      problems.push(`skin not applied: data-skin is ${spell(applied)}, expected ${spell(skin.attribute)}`);
    }

    const scroll = await page.evaluate(() => {
      const el = document.scrollingElement ?? document.documentElement;
      return { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
    });
    if (scroll.scrollWidth > scroll.clientWidth) {
      const offender = await page.evaluate(widestOffender);
      problems.push(
        `scrolls sideways: ${scroll.scrollWidth}px in a ${scroll.clientWidth}px viewport` +
          (offender ? ` (widest: <${offender.tag}> reaching ${Math.round(offender.right)}px)` : ""),
      );
    }

    const clipped = await page.evaluate(clippedOverflow);
    if (clipped.length > 0) {
      // Three, then a count: one clipped box usually drags its whole subtree
      // over with it, and the widest few are what name the container at fault.
      problems.push(
        `clipped overflow: ${clipped.length} box${clipped.length === 1 ? "" : "es"} wider than ` +
          `a parent that is not a scroll container\n          ` +
          clipped.slice(0, 3).join("\n          ") +
          (clipped.length > 3 ? `\n          …and ${clipped.length - 3} more` : ""),
      );
    }

    for (const text of consoleErrors) {
      problems.push(`console error: ${text.replace(/\s+/g, " ").slice(0, 200)}`);
    }
  } catch (error) {
    problems.push(`${error.message.split("\n")[0]}`);
  } finally {
    await page.close();
  }
  return { route, width, skin: skin.name, problems };
}

async function main() {
  // First, and before anything that can skip: the page set is a fact about the
  // tree, so a page this file has no seed for is reported even on a machine with
  // no build or no browser, where the pass would otherwise exit 2 and leave the
  // next person to find it.
  const patterns = discoverPagePatterns();
  const unbound = unboundPatterns(patterns);
  if (unbound.length > 0) {
    console.error(
      `\nFAILED — ${unbound.length} page${unbound.length === 1 ? "" : "s"} under src/app ` +
        `${unbound.length === 1 ? "is" : "are"} addressed by a parameter and ` +
        `${unbound.length === 1 ? "has" : "have"} no entry in DYNAMIC_PAGES:\n\n` +
        unbound.map((pattern) => `    ${pattern}`).join("\n") +
        "\n\n  Bind each to a seed in scripts/smoke-pages.mjs. Opening it with an invented id\n" +
        "  would log a 404 and measure the wrong page, so the pass refuses to run.\n",
    );
    process.exit(1);
  }
  const storageKey = skinStorageKey();
  const playwrightEntry = resolvePlaywright();
  if (playwrightEntry === null) {
    skip(
      "Playwright is not installed. It is deliberately not a dependency of this\n" +
        "  package — installing it would put a browser download in front of npm ci.\n" +
        "  Install it once, then re-run:\n\n" +
        "    npm i -g playwright && npx playwright install chromium",
    );
  }
  // Playwright's entry is CommonJS, so a global install arrives under `default`
  // and a local one under both. Read whichever is there rather than assuming.
  const playwright = await import(pathToFileURL(playwrightEntry).href);
  const chromium = playwright.chromium ?? playwright.default?.chromium;
  if (chromium === undefined) {
    skip(`${playwrightEntry} exports no \`chromium\` — that is not the Playwright package.`);
  }

  // Before the sandbox and the browser, because `stageServer` can `skip()` and
  // both of those would then be left behind; `freePort` moves up with it
  // because `next start` takes its port on the command line.
  const port = await freePort();
  const target = stageServer(port);
  console.log(`${target.banner}\n`);
  const token = smokeToken();

  let sandbox;
  try {
    sandbox = makeSandbox();
  } catch (error) {
    skip(`could not create a throwaway data directory under ${os.tmpdir()}: ${error.message}`);
  }

  // Everything that can decide to skip happens before the server is spawned:
  // `skip()` calls process.exit, which does not run a `finally`, so a skip after
  // that point would leave the child running.
  let browser;
  try {
    browser = await chromium.launch();
  } catch (error) {
    fs.rmSync(sandbox.root, { recursive: true, force: true });
    skip(
      `Playwright is installed but Chromium would not launch: ${error.message.split("\n")[0]}\n\n` +
        "    npx playwright install chromium",
    );
  }

  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = { authorization: `Bearer ${token}` };

  const output = [];
  // fd 3 is the server's lifeline: `smoke-pages-lifeline.cjs` kills the server
  // when this process's end of it closes, which is the one exit path — SIGKILL,
  // or a work cycle ending under the pass — that no handler below can see.
  const server = spawn(
    process.execPath,
    ["--require", path.join(REPO, "scripts", "smoke-pages-lifeline.cjs"), ...target.argv],
    {
      cwd: target.cwd,
      env: { ...serverEnv(sandbox, token, port, target.envDir), UF_SMOKE_LIFELINE_FD: "3" },
      stdio: ["ignore", "pipe", "pipe", "pipe"],
    },
  );
  server.stdout.on("data", (d) => output.push(d.toString()));
  server.stderr.on("data", (d) => output.push(d.toString()));
  const serverLog = () => output.join("").slice(-4000);

  // A signal does not run the `finally` below, and what would survive it is a
  // server still holding a temporary data directory this process is about to
  // stop being able to name.
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      server.kill("SIGKILL");
      fs.rmSync(sandbox.root, { recursive: true, force: true });
      process.exit(130);
    });
  }

  const failures = [];
  let checked = 0;
  try {
    await waitForHealth(baseUrl, headers, serverLog);

    await requireSeededUsage(baseUrl, headers);
    const seeds = await seed(baseUrl, headers, sandbox.workspace);
    const pages = [
      ...routes(patterns, seeds),
      // The visits to `/` after the plain one, named apart so a failure says which
      // of the nine it was. Appended rather than replacing the plain one: that
      // visit is the only one that draws the idle line where the live card goes,
      // no Codex section, and the hatched meters under the "No percentages
      // available" notice, which is what most installs see.
      {
        pattern: "/ [codex + live telemetry]",
        url: "/",
        fixture: USAGE_FIXTURES.codexAndTelemetry,
      },
      {
        pattern: "/ [plan ceilings + run-out]",
        url: "/",
        fixture: USAGE_FIXTURES.planCeilings,
      },
      {
        pattern: "/ [model wall + guard band + lasts to reset]",
        url: "/",
        fixture: USAGE_FIXTURES.modelWallAndGuardBand,
      },
      {
        pattern: "/ [install limit]",
        url: "/",
        fixture: USAGE_FIXTURES.installLimit,
      },
      {
        pattern: "/ [warn + danger meters + install over limit]",
        url: "/",
        fixture: USAGE_FIXTURES.severityAndInstallOverLimit,
      },
      {
        pattern: "/ [typed ceilings + pinned reset + not projected]",
        url: "/",
        fixture: USAGE_FIXTURES.typedCeilingsAndPinnedReset,
      },
      {
        pattern: "/ [reset since reading + ceilings without a reserve]",
        url: "/",
        fixture: USAGE_FIXTURES.resetSinceReading,
      },
      {
        pattern: "/ [windows past their ceilings + guard above]",
        url: "/",
        fixture: USAGE_FIXTURES.windowsPastCeiling,
      },
      // The run page and the instance page again, with the spend at its limit.
      // The plain visit to each is in `routes` above and stays: it is the only
      // one that draws a run with no cap and an instance with no limit.
      {
        pattern: "/runs/[id] [spend past its cap + guard above]",
        url: `/runs/${encodeURIComponent(seeds.runId)}`,
        fixture: {
          ...RECORD_FIXTURES.runPastItsSpendCap,
          pathname: RECORD_FIXTURES.runPastItsSpendCap.path(seeds),
        },
      },
      {
        pattern: "/workflows/[id]/instances/[instanceId] [spend past its limit + guard above]",
        url: `/workflows/${encodeURIComponent(seeds.workflowId)}/instances/${encodeURIComponent(seeds.instanceId)}`,
        fixture: {
          ...RECORD_FIXTURES.instanceSpendPastItsLimit,
          pathname: RECORD_FIXTURES.instanceSpendPastItsLimit.path(seeds),
        },
      },
    ];
    console.log(
      `${pages.length} page visits × ${SKINS.length} skins × ${WIDTHS.length} widths ` +
        `against ${baseUrl}\n`,
    );

    // One context per skin and width, as before: pages of one context share its
    // `localStorage`, and the only keys a page load writes (`KnowledgeGraphView`'s
    // settings, `WorkflowEditor`'s layout per workflow id) are each written by
    // one page and read by the same one, so which pages are open at once cannot
    // change what any of them sees. The skin key is written only on a click.
    const contexts = new Map();
    for (const skin of SKINS) {
      for (const width of WIDTHS) {
        const context = await browser.newContext({
          viewport: { width, height: 900 },
          extraHTTPHeaders: headers,
        });
        if (skin.attribute !== null) {
          // Before any of the page's own scripts, which is what makes this the
          // state a person is in rather than a page caught mid-swap: the
          // pre-paint script reads the key and sets the attribute before the
          // first frame. Uncaught on purpose — a `localStorage` that refused
          // the write must fail the run, not skin half of it.
          await context.addInitScript(
            ([key, value]) => localStorage.setItem(key, value),
            [storageKey, skin.attribute],
          );
        }
        contexts.set(`${skin.name}/${width}`, context);
      }
    }

    // Every load in the order the pass has always run them, so the output reads
    // the same: results print in this order as soon as everything before them is
    // in, however the loads interleave.
    const loads = [];
    for (const skin of SKINS) {
      for (const width of WIDTHS) {
        for (const { pattern: name, url, fixture } of pages) {
          loads.push({ skin, width, name, url, fixture: fixture ?? null });
        }
      }
    }
    const results = new Array(loads.length);
    let nextToStart = 0;
    let nextToPrint = 0;
    let aborted = false;
    const report = (load, result) => {
      checked += 1;
      const where = `${load.skin.name.padEnd(8)} ${String(load.width).padEnd(5)}`;
      if (result.problems.length === 0) {
        console.log(`  ok    ${where} ${load.name}`);
      } else {
        console.log(`  FAIL  ${where} ${load.name}`);
        for (const problem of result.problems) console.log(`          ${problem}`);
        failures.push({ skin: load.skin.name, width: load.width, name: load.name, problems: result.problems });
      }
    };
    const worker = async () => {
      while (!aborted && nextToStart < loads.length) {
        const index = nextToStart++;
        const load = loads[index];
        try {
          const context = contexts.get(`${load.skin.name}/${load.width}`);
          results[index] = await checkPage(context, baseUrl, load.url, load.width, load.skin, load.fixture);
        } catch (error) {
          aborted = true;
          throw error;
        }
        while (nextToPrint < loads.length && results[nextToPrint] !== undefined) {
          report(loads[nextToPrint], results[nextToPrint]);
          nextToPrint += 1;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENT_LOADS, loads.length) }, worker));
    // The pool hands out indexes and prints in order, so a load it lost would
    // otherwise only make the totals below smaller.
    if (checked !== loads.length) {
      throw new Error(`smoke-pages: ${checked} of ${loads.length} page loads were reported`);
    }
  } finally {
    await browser.close();
    server.kill("SIGTERM");
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  }

  const failedPages = new Set(failures.map((f) => f.name));
  console.log(
    `\n${checked - failures.length}/${checked} page loads clean; ` +
      `${failedPages.size} of the ${checked / (SKINS.length * WIDTHS.length)} page visits ` +
      `failed in some skin at some width.`,
  );
  if (failures.length > 0) {
    console.log("\nFailing pages:");
    for (const name of failedPages) console.log(`  ${name}`);
    process.exit(1);
  }
}

await main();
