"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  BudgetPolicyDTO,
  CodexEffortLevel,
  CodexModelDiscoveryCheckDTO,
  EffortLevel,
  ModelDiscoveryCheckDTO,
  PluginDTO,
  RunGuardsDTO,
  SettingsDTO,
  TokenEconomizerLoopguard,
  TokenEconomizerMicroskills,
  TokenEconomizerToolprune,
} from "@/lib/apiTypes";
import { actionFailureMessage, jsonRequest } from "@/lib/jsonRequest";
import { Button } from "@/components/ui/Button";
import { Card, Empty } from "@/components/ui/Card";
import { Disclosure } from "@/components/ui/Disclosure";
import { Field, Input } from "@/components/ui/Field";
import { ListGroup, ListRow } from "@/components/ui/List";
import { Notice } from "@/components/ui/Notice";
import {
  SEGMENT,
  SegmentedControl,
  type SegmentedOption,
} from "@/components/ui/SegmentedControl";
import { isPlainCommandChord } from "@/components/shell/shortcuts";
import { FIVE_HOURS_MS, parseGlobs, parseGlobsByRepo, parseVerifyByRepo } from "./_components/text";
import { useSectionData } from "./_components/useSectionData";
import { EnvBlock } from "./_components/EnvBlock";
import { LimitsSection } from "./sections/LimitsSection";
import { RunsSection } from "./sections/RunsSection";
import { GuardsSection } from "./sections/GuardsSection";
import { PromptsSection } from "./sections/PromptsSection";
import { UnattendedSection } from "./sections/UnattendedSection";
import { TokensSection } from "./sections/TokensSection";
import { PluginsSection } from "./sections/PluginsSection";
import { ToolsSection } from "./sections/ToolsSection";
import { KnowledgeSection } from "./sections/KnowledgeSection";
import { DreamingSection } from "./sections/DreamingSection";
import { StorageSection } from "./sections/StorageSection";
import {
  FOLD_BODY,
  FOLD_SUMMARY,
  FLUSH,
  FormField,
  EditedRail,
  FoldSummary,
  PERMISSION_OPTIONS,
  PromptFold,
  Section,
  SettingName,
  SettingRow,
} from "./_components/FormPrimitives";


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
 */
const SECTIONS = [
  { id: "limits", label: "Subscription limits" },
  { id: "runs", label: "Runs" },
  // The heading's own words. A chip that lands on a heading it does not name
  // reads as a section that is missing and one that arrived unannounced.
  { id: "guards", label: "Default guard set" },
  { id: "unattended", label: "Unattended runs" },
  { id: "tokens", label: "Token use" },
  { id: "plugins", label: "Plugins" },
  { id: "tools", label: "Tools" },
  { id: "knowledge", label: "Knowledge base" },
  { id: "dreaming", label: "Dreaming" },
  { id: "storage", label: "Storage" },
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

export default function SettingsPage() {
  const [s, setS] = useState<SettingsDTO | null>(null);
  /** What the server last confirmed. Every dirty check is against this. */
  const [savedS, setSavedS] = useState<SettingsDTO | null>(null);
  const [env, setEnv] = useState<Record<string, unknown>>({});
  /**
   * Which settings this install has moved off the value the build ships, and
   * which of them had when the page loaded. Two states rather than one, and
   * that is the whole point of the second.
   *
   * `Disclosure` is uncontrolled so that a fold cannot close under the reader,
   * and a fold snapping shut in the same frame as a successful Save — because
   * the value it holds has just become the default again — is that failure in
   * its most confusing form. So the open state is decided once, from the first
   * answer, and the badge follows the latest one. The badge may change; the
   * fold may not.
   */
  const [movedKeys, setMovedKeys] = useState<string[]>([]);
  const [movedAtLoad, setMovedAtLoad] = useState<string[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Non-null only while the globs field is being edited. */
  const [copyGlobsText, setCopyGlobsText] = useState<string | null>(null);
  const [verifyToolsText, setVerifyToolsText] = useState<string | null>(null);
  /** The same, for the per-repository overrides beneath it. */
  const [copyGlobsByRepoText, setCopyGlobsByRepoText] = useState<string | null>(null);
  const [verifyByRepoText, setVerifyByRepoText] = useState<string | null>(null);

  const standalone = useStandalone();
  const [sectionHash, setSectionHash] = useSectionHash();

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const res = await fetch("/api/settings", { cache: "no-store" });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.settings) {
        setLoadError(
          res.status === 401
            ? "Signed out. Sign in again to load settings."
            : `The server answered ${res.status}.`,
        );
        return;
      }
      setS(json.settings);
      setSavedS(json.settings);
      setEnv(json.env ?? {});
      const moved: string[] = Array.isArray(json.nonDefaultKeys)
        ? json.nonDefaultKeys
        : [];
      setMovedKeys(moved);
      // Only the first answer decides which folds open, and `load` is called
      // again by Try again — a retry after a failed load is still this page's
      // first sight of the settings, and nothing has been rendered from the
      // one before it.
      setMovedAtLoad((prev) => prev ?? moved);
    } catch (err) {
      setLoadError(
        `The server could not be reached — ${err instanceof Error ? err.message : String(err)}.`,
      );
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const sectionData = useSectionData();
  const {
    agents,
    ambientAgents,
    agentsLoaded,
    storage,
    storageError,
    plugins,
    pluginsError,
    pluginBusy,
    togglePlugin,
    tools,
    toolsError,
    loadTools,
    knowledge,
    knowledgeError,
    skillBusy,
    skillError,
    toggleSkill,
    loadKnowledge,
    modelDraft,
    setModelDraft,
    discovery,
    setDiscovery,
    discoveryError,
    setDiscoveryError,
    discoveryBusy,
    setDiscoveryBusy,
    codexModelDraft,
    setCodexModelDraft,
    codexDiscovery,
    setCodexDiscovery,
    codexDiscoveryError,
    setCodexDiscoveryError,
    codexDiscoveryBusy,
    setCodexDiscoveryBusy,
  } = sectionData;

  // The globs field holds raw text while it is being typed, so the settings
  // object on its own is not what the operator is looking at. Everything —
  // the dirty check, the per-field marks and the PUT body — reads this one
  // derived value, or a pattern typed and not blurred would be dropped by a
  // Save that reported success.
  const effective = useMemo(() => {
    if (s === null) return null;
    let out = s;
    if (copyGlobsText !== null) {
      out = { ...out, isolationCopyGlobs: parseGlobs(copyGlobsText) };
    }
    if (copyGlobsByRepoText !== null) {
      out = { ...out, isolationCopyGlobsByRepo: parseGlobsByRepo(copyGlobsByRepoText) };
    }
    if (verifyToolsText !== null) {
      out = { ...out, resolveAllowedTools: parseGlobs(verifyToolsText) };
    }
    if (verifyByRepoText !== null) {
      out = { ...out, landVerifyCommandByRepo: parseVerifyByRepo(verifyByRepoText) };
    }
    return out;
  }, [s, copyGlobsText, copyGlobsByRepoText, verifyToolsText, verifyByRepoText]);

  const changed = useMemo(() => {
    if (!effective || !savedS) return new Set<string>();
    return new Set(
      EDITABLE_PATHS.filter(
        (p) => JSON.stringify(at(effective, p)) !== JSON.stringify(at(savedS, p)),
      ),
    );
  }, [effective, savedS]);

  // One Save commits every field on the page, so the page has to say when there
  // is anything to commit — a button that is always available says nothing
  // about whether what is on screen is what is stored.
  const dirty = useMemo(
    () =>
      effective !== null &&
      savedS !== null &&
      JSON.stringify(effective) !== JSON.stringify(savedS),
    [effective, savedS],
  );

  const catalogueEdited = changed.has("modelCatalogue");
  const codexCatalogueEdited = changed.has("codexModelCatalogue");

  /**
   * The one thing standing between an unsaved page and a closed tab.
   *
   * Registered only while there is something to lose, and torn down the moment
   * there is not: a listener that outlives the dirty state prompts on a page
   * with nothing on it, which teaches the operator to dismiss the dialog
   * without reading it — and the next one they dismiss is the real one.
   *
   * `preventDefault` is the specified way to ask for the dialog and
   * `returnValue` is what the engines that predate it read; both, because
   * either alone is silently a no-op in a browser somebody uses. Neither can
   * choose the wording — the browser writes it — and neither fires on a
   * *client-side* navigation, so a press on the sidebar still leaves the same
   * way it always did. The per-field rails and the bar's own unsaved count are
   * what cover that; blocking the router would mean the shell holding this
   * page's state, which is a bigger change than the one this closes.
   */
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  // Rebuilt on every keystroke *and* on every edit, not indexed once: several
  // descriptions interpolate the value beside them, and a handful of rows only
  // exist while the switch above them is on — so a corpus read at mount would
  // answer for a page that has since changed. Sixty `textContent` reads is
  // nothing beside the fetch this page already does on load.
  const [fieldQuery, setFieldQuery] = useState("");
  const [fieldHits, setFieldHits] = useState<FieldHit[]>([]);
  useEffect(() => {
    const query = fieldQuery.trim().toLowerCase();
    if (query === "") {
      // The same empty array back rather than a fresh one: `effective` changes
      // on every keystroke in every field on this page, and a new identity here
      // would re-render the whole of it a second time for a search nobody is
      // running.
      setFieldHits((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    setFieldHits(findFields(query));
  }, [fieldQuery, effective]);

  /**
   * Take the reader to the field, which is the whole point of the search.
   *
   * Focus first with `preventScroll`, then place it: focusing a control scrolls
   * it into view by itself, and the two would fight over where it lands. The
   * ring the focus draws is the app's one focus treatment and so the only
   * highlight this needs. The chip is set directly rather than by moving the
   * hash, because navigating to the section anchor would scroll to the section
   * heading — undoing the scroll that just landed on the field.
   */
  const goToField = useCallback(
    (hit: FieldHit) => {
      // The four prompts are behind folds, and `textContent` reads a closed one
      // — so a match can be somewhere the reader cannot see. Set open rather
      // than leaving them at the summary: `Disclosure` passes `open` only when
      // a caller controls it, and these four pass `defaultOpen`, so React
      // writes the attribute when that prop changes and never again. Nothing
      // reads the DOM back, so this cannot disagree with any state.
      const fold = hit.el.closest("details");
      if (fold && !fold.open) fold.open = true;
      const control = hit.controlId
        ? document.getElementById(hit.controlId)
        : null;
      control?.focus({ preventScroll: true });
      hit.el.scrollIntoView({ block: "center" });
      setSectionHash(hit.sectionId);
    },
    [setSectionHash],
  );

  function patch(p: Partial<SettingsDTO>) {
    setS((prev) => (prev ? { ...prev, ...p } : prev));
    setSaved(false);
    setSaveError(null);
  }

  function discard() {
    setS(savedS);
    setCopyGlobsText(null);
    setVerifyByRepoText(null);
    setSaveError(null);
    setSaved(false);
  }

  const save = useCallback(async () => {
    if (!effective) return;
    // The catalogue only when it was edited here. Model discovery adds to it
    // while this page is open, and re-sending the copy loaded before that would
    // store the list without what it added — which, offered once, never returns.
    const body: Partial<SettingsDTO> = { ...effective };
    if (!catalogueEdited) delete body.modelCatalogue;
    if (!codexCatalogueEdited) delete body.codexModelCatalogue;
    setBusy(true);
    try {
      const res = await fetch("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = await res.json().catch(() => null);
      // A rejected field means nothing was saved — keep the edited form on
      // screen rather than replacing it with an undefined settings object.
      if (!res.ok || !json?.settings) {
        setSaveError(String(json?.error ?? `the server answered ${res.status}`));
        return;
      }
      setS(json.settings);
      setSavedS(json.settings);
      // The badge, never the open state: a Save that returns a setting to its
      // shipped value drops the count and leaves the fold where the reader
      // put it.
      if (Array.isArray(json.nonDefaultKeys)) setMovedKeys(json.nonDefaultKeys);
      setCopyGlobsText(null);
      setVerifyByRepoText(null);
      setSaved(true);
      setSaveError(null);
      // The figures are a reading of whatever mount is now named, so a Save
      // that repointed the vault must not leave the previous one's counts on
      // screen under the new folder's name.
      void loadKnowledge();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [effective, catalogueEdited, codexCatalogueEdited, loadKnowledge]);

  /**
   * Ask `/v1/models` now, and show what it added without reloading the page.
   *
   * A reload would cost every unsaved edit on it. Only what the check appended
   * is laid onto the form, because discovery never edits an entry and a switch
   * flipped while the request was out is the operator's to keep.
   */
  const checkForModels = useCallback(async () => {
    if (!savedS) return;
    const before = savedS.modelCatalogue;
    setDiscoveryBusy(true);
    const res = await jsonRequest<ModelDiscoveryCheckDTO>("/api/models/discovery", {
      method: "POST",
    });
    setDiscoveryBusy(false);
    if (!res.ok) {
      setDiscoveryError(actionFailureMessage(res, "The check could not be started."));
      return;
    }
    setDiscoveryError(null);
    setDiscovery(res.data.discovery);
    const after = res.data.modelCatalogue;
    const appended = after.filter((entry) => !before.some((e) => e.id === entry.id));
    setSavedS((prev) => (prev ? { ...prev, modelCatalogue: after } : prev));
    setS((prev) =>
      prev
        ? {
            ...prev,
            modelCatalogue: [
              ...prev.modelCatalogue,
              ...appended.filter((entry) => !prev.modelCatalogue.some((e) => e.id === entry.id)),
            ],
          }
        : prev,
    );
  }, [savedS]);

  /** `checkForModels` for the Codex list, on the same terms. */
  const checkForCodexModels = useCallback(async () => {
    if (!savedS) return;
    const before = savedS.codexModelCatalogue;
    setCodexDiscoveryBusy(true);
    const res = await jsonRequest<CodexModelDiscoveryCheckDTO>("/api/models/codex-discovery", {
      method: "POST",
    });
    setCodexDiscoveryBusy(false);
    if (!res.ok) {
      setCodexDiscoveryError(actionFailureMessage(res, "The check could not be started."));
      return;
    }
    setCodexDiscoveryError(null);
    setCodexDiscovery(res.data.discovery);
    const after = res.data.codexModelCatalogue;
    const appended = after.filter((entry) => !before.some((e) => e.id === entry.id));
    setSavedS((prev) => (prev ? { ...prev, codexModelCatalogue: after } : prev));
    setS((prev) =>
      prev
        ? {
            ...prev,
            codexModelCatalogue: [
              ...prev.codexModelCatalogue,
              ...appended.filter(
                (entry) => !prev.codexModelCatalogue.some((e) => e.id === entry.id),
              ),
            ],
          }
        : prev,
    );
  }, [savedS]);


  // Both refusals the PUT can answer with, checked here as well so the first
  // the operator hears of one is not a failed save. The server still decides.
  //
  // Computed above the loading branch because ⌘S is bound from an effect, and
  // a chord that saves what the button beside it refuses to save would be a
  // second, quieter route past the same two checks.
  const noTerminus =
    effective !== null &&
    effective.chatDefaultGuards.budget.maxIterations === null &&
    effective.chatDefaultGuards.budget.maxDurationMinutes === null;
  const resetTooFarAhead =
    effective !== null &&
    effective.sessionResetOverrideAt !== null &&
    effective.sessionResetOverrideAt > Date.now() + FIVE_HOURS_MS;
  // Each refusal names where its control is, because one of them is now behind
  // a fold and a sentence about a control the reader cannot see is a sentence
  // they cannot act on. Copy rather than a fold that opens itself: `Disclosure`
  // is uncontrolled on purpose, and a fold springing open in answer to what was
  // typed in it is the "nothing switches on its own" failure. In practice a
  // stored override that trips this is not the shipped default, so the fold is
  // already open on load; this covers the operator who typed it and closed it.
  const blocked = noTerminus
    ? "The default guard set has neither a work-cycle limit nor a time limit."
    : resetTooFarAhead
      ? "The 5-hour reset override is more than five hours from now — Subscription limits, under “When a window turns over”."
      : null;

  /**
   * ⌘S, and only where this app owns it.
   *
   * Deliberately not routed through the shell's one listener: that layer refuses
   * every chord over a text field, and half of what this page holds is text —
   * a save shortcut that stops working in the prompt you are editing is the
   * failure it would exist to prevent. ⌘S types no character, so the reason
   * that rule exists does not apply to it.
   */
  useEffect(() => {
    if (!standalone) return;
    function onKeyDown(e: KeyboardEvent) {
      if (!isPlainCommandChord(e) || e.key.toLowerCase() !== "s") return;
      // Prevented whether or not this save goes through: in an installed window
      // the chord is ours, and letting it fall through to the platform's own
      // "save this page" on a form that simply has nothing to commit is worse
      // than doing nothing.
      e.preventDefault();
      if (busy || !dirty || blocked !== null) return;
      void save();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [standalone, busy, dirty, blocked, save]);

  if (!s || !savedS || !effective) {
    return (
      <>
        <h1 className="mb-4 text-xl font-semibold tracking-tight">Settings</h1>
        <Card>
          {loadError ? (
            <>
              <Notice tone="danger">
                <strong>Settings could not be loaded.</strong> {loadError}
              </Notice>
              <Button variant="secondary" onClick={() => void load()}>
                Try again
              </Button>
            </>
          ) : (
            <Empty>Loading settings…</Empty>
          )}
        </Card>
      </>
    );
  }

  const isEdited = (p: string) => changed.has(p);

  /**
   * How many of a fold's settings this install has moved off the shipped
   * default, and whether it had any when the page loaded.
   *
   * Deliberately a different question from `isEdited`, which is "differs from
   * what the server last confirmed" and draws the rail in the gutter. One says
   * you have typed something you have not saved; this one says the stored value
   * is not the one that shipped. A fold needs the second — a control at a
   * number nobody chose is what makes hiding it a risk — and the rail inside it
   * still says the first.
   *
   * `undefined` rather than 0, per `Disclosure`: `(0)` says there is nothing
   * behind the fold, and there is — a prompt, or three window fields.
   */
  const movedCount = (paths: readonly string[]) => {
    const n = paths.filter((p) => movedKeys.includes(p)).length;
    return n === 0 ? undefined : n;
  };
  const openAtLoad = (paths: readonly string[]) =>
    paths.some((p) => movedAtLoad?.includes(p) ?? false);
  const anyEdited = (paths: readonly string[]) => paths.some(isEdited);
  const workspaceMounts = Array.isArray(env.workspaceMounts)
    ? (env.workspaceMounts as Array<{ id: string; label: string; path: string }>)
    : [];


  return (
    <>
      <h1 className="mb-2 text-xl font-semibold tracking-tight">Settings</h1>

      <EnvBlock env={env} />

      {/* Above the chips because it answers the same question they do — where
          is the thing I want — and because the chips only answer it for
          somebody who already knows which section holds a field. Nothing
          here collapses, reorders or hides a section: the search is a route to
          a field, not a second arrangement of the page. */}
      <div className="mb-4 max-w-[32rem]">
        <Field label="Find a setting" htmlFor="settings-search">
          <Input
            id="settings-search"
            type="search"
            placeholder="weekly, plugin, retention…"
            value={fieldQuery}
            onChange={(e) => setFieldQuery(e.target.value)}
          />
        </Field>

        {/* The results appear under the field without anything moving focus,
            so a reader who cannot see them has no signal that typing did
            anything. Same sr-only shape as the runs history's own filter. */}
        <p className="sr-only" aria-live="polite">
          {fieldQuery.trim() === ""
            ? ""
            : `${fieldHits.length} field${fieldHits.length === 1 ? "" : "s"} match`}
        </p>

        {fieldQuery.trim() !== "" &&
          (fieldHits.length === 0 ? (
            <p className="px-1 text-xs text-ink-faint">
              No setting matches.
            </p>
          ) : (
            <ListGroup
              footnote={
                fieldHits.length > MAX_FIELD_HITS
                  ? `${MAX_FIELD_HITS} of ${fieldHits.length} matches`
                  : undefined
              }
            >
              {fieldHits.slice(0, MAX_FIELD_HITS).map((hit) => (
                <button
                  key={`${hit.sectionId}-${hit.name}`}
                  type="button"
                  onClick={() => goToField(hit)}
                  // The row is the control, so it takes the 44px target below
                  // the breakpoint that every other tappable row in this app
                  // does. Not a `ListRow`: that one is deliberately inert and
                  // has no interaction states, and a result that cannot be
                  // pressed is not a result. Its ends are rounded here rather
                  // than clipped by the box, because `ListGroup` deliberately
                  // does not hide its overflow and a pressed row's fill would
                  // otherwise square off the corner it sits in.
                  className="ui-transition flex w-full min-h-[var(--control-h-lg)] max-md:min-h-11 items-center justify-between gap-3 px-3.5 py-2 text-left text-sm text-ink first:rounded-t-lg last:rounded-b-lg hover:bg-fill-hover active:bg-fill-active"
                >
                  <span className="min-w-0 truncate">{hit.name}</span>
                  <span className="shrink-0 text-xs text-ink-faint">
                    {hit.sectionLabel}
                  </span>
                </button>
              ))}
            </ListGroup>
          ))}
      </div>

      {/* Plain anchors rather than `ButtonLink`: the pane is its own scroll
          region and the browser's native hash handling is what scrolls it, so
          this stays out of the router.

          Drawn in `SegmentedControl`'s vocabulary and not converted to one.
          What a `SegmentedControl` is is a `role="radiogroup"` of `<button>`s
          with a roving tabindex and selection following focus, and every one
          of those three is wrong here: these are destinations, so they have to
          stay anchors to keep ⌘-click, middle click, copy-link and Back; a
          radiogroup announces a value rather than a place, which is what
          `aria-current` inside a `<nav>` is already saying correctly; and
          arrow keys that select as they move would scroll the pane to a new
          section on every press.

          What it shares instead is the part that was the defect. The chips had
          a third treatment of their own — a `--tint` fill with `text-tint-fg`
          on the current one, `text-ink-muted` on `bg-bezel` on the rest — and
          two of the three tone pairs in it did not clear 4.5:1: white on
          `--tint` measured 4.21:1 in every theme, and the muted label on the
          bezel measured 3.54:1 in dark. Neither was the ascii skin's doing
          (both skins measured the same figure to two decimals; the mono face
          only made the dark one easier to catch), and neither could be found
          by `npm test` or `smoke-pages`. Borrowing `SEGMENT` is what stops
          this row needing its own contrast budget, and `uf-segment` is what
          gets it bracketed under the skin without a rule written for it. */}
      <nav
        aria-label="Settings sections"
        className="mb-6 flex flex-wrap gap-1.5 border-b border-line pb-4"
      >
        {SECTIONS.map((sec) => {
          // An empty hash is the top of the pane, and the top of the pane is
          // the first section — so that is the chip standing. Without this the
          // opening state of the page, which includes the server render and
          // every arrival that did not come through a chip, is the one state in
          // which *no* chip is current: a map that says you are nowhere.
          // Resolved here rather than seeded into `useSectionHash` so the hook
          // keeps reporting the location rather than a guess about it, and so
          // the server and the first paint read the same empty string and pick
          // the same chip — a hydration mismatch here would be a louder bug
          // than the missing fill it fixes.
          const current = sec.id === (sectionHash || SECTIONS[0].id);
          return (
            <a
              key={sec.id}
              href={`#${sec.id}`}
              onClick={() => setSectionHash(sec.id)}
              aria-current={current ? "true" : undefined}
              // `text-xs` against a segment's `text-sm`, and that is the one
              // thing deliberately not shared: a chip per section wraps to
              // four rows at 390px — measured at ten of them — rather than
              // sitting on a toolbar as a group of five, and the size is what
              // decides how much of the pane the map costs. The count is not
              // the argument, which is why this no longer states one: it said
              // "ten" while `SECTIONS` held eleven, the same drift
              // `findFields` records above.
              // `shadow-e1` is gone from here because `SEGMENT` carries it on
              // the selected state, which is the whole of what it is for.
              className={`uf-segment ui-transition inline-flex min-h-[var(--control-h)] max-md:min-h-11 items-center rounded-sm border px-2.5 text-xs font-medium no-underline hover:no-underline ${
                SEGMENT[current ? "selected" : "unselected"]
              }`}
            >
              <span className="uf-segment-label">{sec.label}</span>
            </a>
          );
        })}
      </nav>

      <LimitsSection
        effective={effective} patch={patch} isEdited={isEdited} resetTooFarAhead={resetTooFarAhead} movedCount={movedCount} openAtLoad={openAtLoad} anyEdited={anyEdited}
      />

      <RunsSection
        effective={effective} patch={patch} isEdited={isEdited}
        ambientAgents={ambientAgents} agents={agents} agentsLoaded={agentsLoaded}
        movedKeys={movedKeys} movedCount={movedCount} openAtLoad={openAtLoad} anyEdited={anyEdited}
        discovery={discovery} discoveryError={discoveryError} discoveryBusy={discoveryBusy}
        codexDiscovery={codexDiscovery} codexDiscoveryError={codexDiscoveryError} codexDiscoveryBusy={codexDiscoveryBusy}
        modelDraft={modelDraft} setModelDraft={setModelDraft}
        codexModelDraft={codexModelDraft} setCodexModelDraft={setCodexModelDraft}
        catalogueEdited={catalogueEdited} codexCatalogueEdited={codexCatalogueEdited}
        onCheckModels={() => void checkForModels()} onCheckCodexModels={() => void checkForCodexModels()}
        copyGlobsText={copyGlobsText} setCopyGlobsText={setCopyGlobsText}
        copyGlobsByRepoText={copyGlobsByRepoText} setCopyGlobsByRepoText={setCopyGlobsByRepoText}
        verifyToolsText={verifyToolsText} setVerifyToolsText={setVerifyToolsText}
        verifyByRepoText={verifyByRepoText} setVerifyByRepoText={setVerifyByRepoText}
      />

      <GuardsSection
        effective={effective} patch={patch} isEdited={isEdited} noTerminus={noTerminus}
      />

      <UnattendedSection
        effective={effective} patch={patch} isEdited={isEdited}
      />

      {/* Ways of spending fewer tokens on the same work, all of which change
          what an agent *does* rather than what it is told. Each is unmeasured
          on this fleet and ships off on that ground. */}
      <TokensSection
        effective={effective} patch={patch} isEdited={isEdited} env={env}
      />

      <PluginsSection
        plugins={plugins} pluginsError={pluginsError} pluginBusy={pluginBusy} onToggle={togglePlugin}
      />

      <ToolsSection
        tools={tools} toolsError={toolsError} onAnswered={loadTools}
      />

      <KnowledgeSection
        knowledge={knowledge} knowledgeError={knowledgeError} effective={effective} patch={patch} isEdited={isEdited} workspaceMounts={workspaceMounts} skillBusy={skillBusy} skillError={skillError} onToggleSkill={toggleSkill}
      />

      <DreamingSection
        effective={effective} patch={patch} isEdited={isEdited} knowledge={knowledge}
      />

      <StorageSection
        storage={storage} storageError={storageError} effective={effective} patch={patch} isEdited={isEdited}
      />

      <PromptsSection
        effective={effective} patch={patch} isEdited={isEdited} movedCount={movedCount} openAtLoad={openAtLoad}
      />

      {/* The pane's footer, not a form's button row: the default action at the
          trailing edge with Discard to its left, which is where a Mac window
          puts them. Sticky, because one Save commits every field on a page five
          sections long and the button must not be somewhere you have to hunt
          for after editing something at the top.

          The negative margin must match the shell's gutter at each breakpoint,
          or the bar is wider than the page and scrolls it sideways.

          Opaque and raised, not translucent: this bar spends most of its life
          lying across the middle of a card, and `bg-canvas/95` + blur left the
          card's border and text showing faintly through it — in dark mode,
          where canvas and surface are four hex digits apart, it read as a card
          torn in half with a button floating in the gap rather than as a bar in
          front of one. The upward shadow is what says "in front".

          Both buttons are always rendered, and the status line always occupies
          a line: a bar that gains a button the moment a field changes moves the
          only control the operator is reaching for. */}
      {/* -mb-12 pairs with the pane's own pb-12 exactly as -mx-4 pairs with its
          px-4: a sticky bar is never pushed *past* where it sits in flow, so
          that bottom padding stayed underneath it as a band of nothing between
          the bar and the foot of the window. */}
      <div className="sticky bottom-0 z-10 -mx-4 -mb-12 border-t border-line bg-canvas px-4 py-3 shadow-bar sm:-mx-5 sm:px-5">
        <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
          <p
            role="status"
            aria-atomic="true"
            className={`mr-auto min-h-5 basis-full text-xs leading-5 sm:basis-auto ${
              saveError
                ? "font-medium text-danger"
                : blocked
                  ? "text-danger"
                  : dirty
                    ? "text-warn"
                    : saved
                      ? "text-ok"
                      : "text-ink-faint"
            }`}
          >
            {saveError
              ? `Nothing was saved — ${saveError}`
              : blocked
                ? `Cannot save: ${blocked}`
                : busy
                  ? "Saving…"
                  : dirty
                    ? `${changed.size || "Some"} unsaved ${changed.size === 1 ? "change" : "changes"}, marked in the margin`
                    : saved
                      ? "Saved"
                      : "Everything here is saved"}
          </p>
          <Button variant="secondary" onClick={discard} disabled={busy || !dirty}>
            Discard
          </Button>
          {/* The chord is only offered where this app owns it — see
              STANDALONE_QUERIES. In a tab there is no glyph and no binding,
              because ⌘S is the browser's there. */}
          <Button
            onClick={() => void save()}
            busy={busy}
            disabled={!dirty || blocked !== null}
            aria-keyshortcuts={standalone ? "Meta+S" : undefined}
          >
            Save
            {standalone && (
              <span aria-hidden="true" className="text-xs opacity-70">
                ⌘S
              </span>
            )}
          </Button>
        </div>
      </div>
    </>
  );
}
