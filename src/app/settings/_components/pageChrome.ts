import { useEffect, useState } from "react";

/**
 * Anchors for the section nav; order is the page order, and the page order is
 * how often a setting is reached for rather than when it was written.
 *
 * The ceilings lead because every meter in the app is read against them and a
 * fresh install has none; the run defaults are next because they are what the
 * form most people open every day starts at; the chat's guard set follows,
 * being what the *app* starts under rather than what a person does; the
 * unattended settings and the four prompts are at the end because they are
 * typed once, if ever. Token use sits with them and for the same reason, one
 * step further out: both of its switches are experiments an operator turns on
 * deliberately, and neither is something a working install ever needs to visit.
 * Second guessing sits with the unattended settings rather than by the prompts,
 * because what an operator reaches for there is the switch and not the text.
 */
const SECTIONS = [
  { id: "limits", label: "Subscription limits" },
  { id: "runs", label: "Runs" },
  // The heading's own words. A chip that lands on a heading it does not name
  // reads as a section that is missing and one that arrived unannounced.
  { id: "guards", label: "Default guard set" },
  { id: "unattended", label: "Unattended runs" },
  { id: "secondguess", label: "Second guessing" },
  { id: "tokens", label: "Token use" },
  { id: "plugins", label: "Plugins" },
  { id: "pi-extensions", label: "Pi extensions" },
  { id: "tools", label: "Tools" },
  { id: "knowledge", label: "Knowledge base" },
  { id: "dreaming", label: "Dreaming" },
  { id: "storage", label: "Storage" },
  { id: "updates", label: "Updates" },
  { id: "prompts", label: "Prompts" },
];

/**
 * Which section anchor the location is standing on.
 *
 * `hashchange` and the press together: a press that lands on the hash already
 * in the bar fires no event, and the event is what carries a Back, a typed URL
 * and a link from somewhere else. Empty on the server and on the first paint,
 * then corrected — the same arrangement `useStandalone` uses, and it costs
 * nothing because what it decides is which chip is filled.
 *
 * Deliberately not an `IntersectionObserver` scroll-spy: the pane is its own
 * scroll region, so the observer would need a `root` that is not the viewport,
 * which is a second mechanism with a second failure mode for a marginal gain.
 */
function useSectionHash(): [string, (id: string) => void] {
  const [hash, setHash] = useState("");
  useEffect(() => {
    const read = () => setHash(window.location.hash.replace(/^#/, ""));
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);
  return [hash, setHash];
}

/**
 * One field the search found, and where it is.
 *
 * `el` is the marked name itself rather than a selector for it: the list is
 * rebuilt from the DOM on every keystroke and on every edit, so no entry here
 * outlives the paint it was read from.
 */
interface FieldHit {
  /** The field's name, exactly as the page draws it. */
  name: string;
  sectionId: string;
  sectionLabel: string;
  /** The control the field's label points at, where it named one. */
  controlId: string | null;
  el: HTMLElement;
}

/**
 * How many matches are drawn. A one-letter query matches most of the page, and
 * a result list longer than the nav it sits above is a second problem.
 *
 * The count of what was left out is stated beside them — a capped list that
 * does not say it is capped reads as the whole answer.
 */
const MAX_FIELD_HITS = 8;

/**
 * Every field whose name or help text contains `query`, in page order.
 *
 * Reads the rendered page rather than a declared index, for the reason
 * `SettingName` records. Every `SECTIONS` entry is an anchor on one long page,
 * so all of them are in the DOM at once and a walk over it is the whole corpus.
 * Not a count: this said "Nine" while `SECTIONS` held ten, and the argument
 * needs *all* of them rather than any particular number of them.
 */
function findFields(query: string): FieldHit[] {
  const hits: FieldHit[] = [];
  for (const sec of SECTIONS) {
    const root = document.getElementById(sec.id);
    if (!root) continue;
    for (const el of root.querySelectorAll<HTMLElement>("[data-setting-name]")) {
      const name = (el.textContent ?? "").trim();
      // The block holding the name *and* whatever explains it — a row's
      // description, a field's hint, a fold's body. Two levels up from the mark
      // in all three wrappers, because the name sits inside the `<label>` or
      // `<summary>` the primitive draws and the help text is that element's
      // sibling. A change to either primitive's shape costs the help text and
      // never the name, which is the direction that degrades quietly rather
      // than wrongly.
      const block = el.parentElement?.parentElement ?? el;
      const haystack = `${name}\n${block.textContent ?? ""}`.toLowerCase();
      if (!haystack.includes(query)) continue;
      hits.push({
        name,
        sectionId: sec.id,
        sectionLabel: sec.label,
        controlId: el.closest("label")?.getAttribute("for") ?? null,
        el,
      });
    }
  }
  return hits;
}

/**
 * The display modes in which this app owns ⌘S.
 *
 * In a tab that chord is the browser's (Save Page As…), and a page that takes
 * it is a page that broke the browser. An installed window has no such command,
 * so the chord is free and Save is the only thing it could sensibly mean.
 * `window-controls-overlay` is listed as well as `standalone` because the
 * manifest puts it first in `display_override`, and a window in that mode is
 * not guaranteed to report the other one.
 */
const STANDALONE_QUERIES = [
  "(display-mode: standalone)",
  "(display-mode: window-controls-overlay)",
];

/**
 * Whether the app has the whole window rather than a tab.
 *
 * False on the server and on the first client paint, then corrected — the same
 * arrangement the theme and the sidebar use, and it costs nothing here because
 * what it decides is a keyboard binding and a glyph rather than any geometry.
 * The listener stays subscribed because Window Controls Overlay can be turned
 * off while the app is running.
 */
function useStandalone(): boolean {
  const [standalone, setStandalone] = useState(false);
  useEffect(() => {
    const lists = STANDALONE_QUERIES.map((q) => window.matchMedia(q));
    const read = () => setStandalone(lists.some((l) => l.matches));
    read();
    lists.forEach((l) => l.addEventListener("change", read));
    return () => lists.forEach((l) => l.removeEventListener("change", read));
  }, []);
  return standalone;
}

function at(obj: unknown, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>(
      (v, k) =>
        v && typeof v === "object"
          ? (v as Record<string, unknown>)[k]
          : undefined,
      obj,
    );
}

/**
 * Every path the form can edit, so the page can mark *which* fields are
 * unsaved rather than only that something is.
 *
 * Written out rather than derived from the settings object: the page does not
 * render every stored key (enforcement and the window fractions are carried
 * through untouched), and a rail beside a control nobody can see would be a
 * change the operator cannot find.
 */
const EDITABLE_PATHS = [
  "chatDefaultGuards.permissionMode",
  "chatDefaultGuards.isolate",
  "chatDefaultGuards.budget.maxRunCostUSD",
  "chatDefaultGuards.budget.maxIterations",
  "chatDefaultGuards.budget.maxDurationMinutes",
  "chatTurnBudgetUSD",
  "installDailyCostLimitUSD",
  "installSessionFractionLimit",
  "installWeeklyFractionLimit",
  "planUsageFromApi",
  "sessionCostLimit",
  "weeklyCostLimit",
  "reservedHeadroomFraction",
  "sessionTokenLimit",
  "weeklyTokenLimit",
  "weeklyAnchor",
  "sessionResetOverrideAt",
  "includeSidechains",
  "defaultModel",
  "codexDefaultModel",
  "codexNetworkAccess",
  "codexRunEffort",
  "defaultAgentId",
  "forwardSubAgentText",
  "runEffort",
  "localRunEffort",
  "localAutoReview",
  "localFixRounds",
  "localAutoFixRounds",
  "defaultPermissionMode",
  "maxConcurrentRuns",
  "maxConcurrentAssists",
  "maxConcurrentLocalRuns",
  "modelCatalogue",
  "codexModelCatalogue",
  "isolationCopyGlobs",
  "isolationCopyGlobsByRepo",
  "landStrategy",
  "landVerifyCommand",
  "landVerifyCommandByRepo",
  "resolveAllowedTools",
  "resolutionBudgetUSD",
  "continuationPrompt",
  "donePushbackPrompt",
  "secondGuessClaude",
  "secondGuessCodex",
  "secondGuessLocal",
  "secondGuessPrompt",
  "isolationPreamble",
  "continuedWorkPrompt",
  "liveGuardIntervalSeconds",
  "maxCycleSilenceMinutes",
  "killProcessGroup",
  "resumeGraceHours",
  "telemetryForRuns",
  "taskboardForRuns",
  "validateTaskCompletion",
  "validationBudgetUSD",
  "maxValidationCycles",
  "readGuard",
  "readGuardMaxTokens",
  "tokenEconomizer",
  "tokenEconomizerToolprune",
  "tokenEconomizerMicroskills",
  "tokenEconomizerLoopguard",
  "tokenEconomizerQuietMinutes",
  "freshStartContextTokens",
  "knowledgeBaseMountId",
  "knowledgeBaseSubpath",
  "dreamingEnabled",
  "dreamingMinutes",
  "dreamingTimeZone",
  "dreamingMinDays",
  "dreamingMaxCostUSD",
  "dreamingMaxPerNight",
  "eventRetentionDays",
  "checkoutRetentionDays",
  "transcriptRetentionDays",
] as const;

export {
  MAX_FIELD_HITS,
  EDITABLE_PATHS,
  SECTIONS,
  at,
  findFields,
  useSectionHash,
  useStandalone,
  type FieldHit,
};
