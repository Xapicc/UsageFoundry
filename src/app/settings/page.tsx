"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import Link from "next/link";
import type {
  AgentDTO,
  AmbientAgentDTO,
  BudgetPolicyDTO,
  ClaudeAuthChangeDTO,
  ClaudeAuthStateDTO,
  CodexAuthChangeDTO,
  CodexAuthStateDTO,
  CodexModelDiscoveryCheckDTO,
  CodexModelDiscoveryDTO,
  LocalProviderDTO,
  KnowledgeStatusDTO,
  ModelDiscoveryCheckDTO,
  ModelDiscoveryDTO,
  PluginDTO,
  PluginsReportDTO,
  ToolInventoryDTO,
  ToolRowDTO,
  ToolStateDTO,
  CodexEffortLevel,
  EffortLevel,
  TokenEconomizerLoopguard,
  TokenEconomizerMicroskills,
  TokenEconomizerToolprune,
  RunGuardsDTO,
  SandboxDTO,
  SandboxStateDTO,
  SettingsDTO,
  StackRequestDTO,
  StorageReportDTO,
} from "@/lib/apiTypes";
import { parseVerifyCommand } from "@/lib/verifyCommand";
import { toolCount } from "@/lib/mcpStatus";
import { actionFailureMessage, jsonRequest } from "@/lib/jsonRequest";
import { startPoll } from "@/lib/poll";
import { loginExpiry, loginExpiryText } from "@/lib/loginExpiry";
import {
  describeAmbientAgents,
  fmtBytes,
  fmtRelative,
  fmtTokens,
  fmtUSD,
  type BadgeTone,
} from "@/lib/format";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
// Safe from a client file: `modelCatalogue.ts` imports only `pricing.ts`, which
// imports nothing — no route back to `node:fs`.
import { SEEDED_MODEL_CATALOGUE } from "@/lib/modelCatalogue";
import { isKnownModel } from "@/lib/pricing";
import { Card, CardTitle, Empty } from "@/components/ui/Card";
import { Disclosure } from "@/components/ui/Disclosure";
import { Field, Input, Select, Switch, Textarea } from "@/components/ui/Field";
import { Hint, type HintTone } from "@/components/ui/Hint";
import { Toned } from "@/components/ui/Toned";
import { ListGroup, ListRow } from "@/components/ui/List";
import { Notice } from "@/components/ui/Notice";
import {
  SEGMENT,
  SegmentedControl,
  type SegmentedOption,
} from "@/components/ui/SegmentedControl";
import { Sheet } from "@/components/ui/Sheet";
import { Table, TableWrap, TBody, Td, Th, THead, Tr } from "@/components/ui/Table";
import { isPlainCommandChord } from "@/components/shell/shortcuts";
import { StackRequestDetail } from "@/components/StackRequestDetail";

interface CalibrateResponse {
  ok: boolean;
  reason?: string;
  suggestion?: {
    sessionCostLimit: number | null;
    weeklyCostLimit: number | null;
    sessionTokenLimit: number | null;
    weeklyTokenLimit: number | null;
  };
  evidence?: Record<string, number>;
  caveat?: string;
  confidence?: string;
}

const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

/** Mirrors the ceiling `PUT /api/settings` refuses a reset override past. */
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;

/**
 * Mirrors `readGuard.CLI_MAX_READ_TOKENS`, which the route clamps to.
 *
 * Copied rather than imported for the reason `FIVE_HOURS_MS` above is: this
 * file is `"use client"`, and `readGuard.ts` reaches `node:fs` and the
 * database. What it says is a fact about Claude Code rather than about this
 * app — the CLI's own file-reading limit, past which a whole read is refused
 * with the same advice — so the number moving is the CLI's business and the
 * route is where the two would be reconciled.
 */
const CLI_MAX_READ_TOKENS = 25_000;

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
 * Least to most permissive, rather than the order the literals happen to be
 * declared in. The list is a scale, so it should read as one.
 *
 * Same four, same order and the same words as the new-run form: this is the
 * default that form is pre-filled from, and two spellings of one choice across
 * two pages is two things to keep in step.
 */
const PERMISSION_OPTIONS: readonly SegmentedOption<string>[] = [
  { value: "plan", label: "Plan only" },
  { value: "default", label: "Ask first" },
  { value: "acceptEdits", label: "Edit files" },
  { value: "bypassPermissions", label: "Anything" },
];

/** Where an isolated run writes, in the run form's own words. */
type IsolationChoice = "worktree" | "direct";

const ISOLATION_OPTIONS: readonly SegmentedOption<IsolationChoice>[] = [
  { value: "worktree", label: "Own branch" },
  { value: "direct", label: "This folder" },
];

const ISOLATION_CONSEQUENCE: Record<IsolationChoice, string> = {
  worktree:
    "A separate checkout, so another run can use the same project meanwhile; you land it from Branches",
  direct:
    "Edits the folder in place, and no other run may touch that tree until it finishes",
};

type LandStrategy = "merge" | "squash";

const LAND_OPTIONS: readonly SegmentedOption<LandStrategy>[] = [
  { value: "merge", label: "Merge" },
  { value: "squash", label: "Squash" },
];

const EFFORT_OPTIONS: readonly { value: EffortLevel; label: string }[] = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra high" },
  { value: "max", label: "Max" },
];

// Codex's own scale, which runs one rung past Claude's: `ultra` lets the model
// start sub-agents, so it is named for what it does rather than only how high.
const CODEX_EFFORT_OPTIONS: readonly { value: CodexEffortLevel; label: string }[] = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra high" },
  { value: "max", label: "Max" },
  { value: "ultra", label: "Ultra — delegates to sub-agents" },
];

const TE_TOOLPRUNE_OPTIONS: readonly SegmentedOption<TokenEconomizerToolprune>[] = [
  { value: "off", label: "Off" },
  { value: "propose", label: "Propose" },
  { value: "auto", label: "Apply" },
];

const TE_TOOLPRUNE_CONSEQUENCE: Record<TokenEconomizerToolprune, string> = {
  off: "Every tool stays in every session",
  propose: "Lists the tools a repository never uses and changes nothing",
  auto: "Denies a repository's never-used tools in .claude/settings.local.json, and copies the list into each worktree a new run starts in",
};

const TE_MICROSKILLS_OPTIONS: readonly SegmentedOption<TokenEconomizerMicroskills>[] = [
  { value: "off", label: "Off" },
  { value: "envfacts", label: "From failures" },
  { value: "on", label: "With a model" },
];

const TE_MICROSKILLS_CONSEQUENCE: Record<TokenEconomizerMicroskills, string> = {
  off: "Nothing is learned or injected",
  envfacts: "Learns facts from repeated failures, such as a command that has to run first, and states them at session start",
  on: "Also asks Haiku for facts every third session, billed to your plan outside every meter here",
};

const TE_LOOPGUARD_OPTIONS: readonly SegmentedOption<TokenEconomizerLoopguard>[] = [
  { value: "off", label: "Off" },
  { value: "nudge", label: "Redirect" },
];

const TE_LOOPGUARD_CONSEQUENCE: Record<TokenEconomizerLoopguard, string> = {
  off: "No turn is judged",
  nudge: "Asks Haiku whether a turn that looks stuck is, and redirects it once; billed to your plan outside every meter here",
};

const LAND_CONSEQUENCE: Record<LandStrategy, string> = {
  merge:
    "The run’s own commits go onto your branch, so the diff on its page stays meaningful",
  squash:
    "One commit on your branch; the run’s commits are rewritten, so git can no longer see the merge",
};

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
 * What each fold holds, in the dotted spelling `GET /api/settings` answers
 * `nonDefaultKeys` with.
 *
 * A fold whose contents differ from their defaults opens by default and says
 * how many do, and that rule is the whole of what makes folding a control set
 * once per install safe rather than a way to hide a surprise. These lists are
 * what it is computed from, so a path missing from one is a setting that can
 * sit behind a closed summary at a value nobody on this install chose — which
 * is silent, because the fold looks exactly the same either way.
 *
 * The seventh fold — the calibration tool — holds no stored setting at all and
 * so takes neither, which is why it has no list here.
 */
const WINDOW_TURNOVER_KEYS = ["weeklyAnchor", "sessionResetOverrideAt"];
const ISOLATED_RUN_KEYS = [
  "isolationCopyGlobs",
  "isolationCopyGlobsByRepo",
  "landStrategy",
  "landVerifyCommand",
  "landVerifyCommandByRepo",
  "resolveAllowedTools",
  "resolutionBudgetUSD",
];

/**
 * A fold's summary stands exactly where the group label or field label it
 * replaced stood, so it is drawn as that label: the triangle beside it is what
 * says it opens, and the hit target and the interaction states are
 * `Disclosure`'s own. Both of those labels are this one string in the kit
 * (`List`'s and `Field`'s), so a fold cannot read as a different rank of thing
 * from the groups it sits among.
 */
const FOLD_SUMMARY = "text-xs font-medium text-ink-muted";

/** The gap between a summary and the box under it, stated once. */
const FOLD_BODY = "mt-2";

/**
 * Drops the trailing field margin so a card's bottom padding matches its top.
 *
 * `mb-0` on the last `Field` does not do this and never did: two margin
 * utilities on one element resolve by their order in the generated stylesheet,
 * and `.mb-0` is emitted before `.mb-3.5`, so the primitive's own margin wins.
 * The `last:` variant compiles to `.last\:mb-0:last-child`, which outranks a
 * bare utility, and is inert on a field that is not last.
 */
const FLUSH = "last:mb-0";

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
 * What a run's own spending limit can overshoot by. Every mode now carries the
 * remainder into the cycle as a cap of its own, so what the mode still decides
 * is when a *fresh* reading is taken — which is why these three differ only in
 * their first clause. "Cap" and not "ceiling", here and in the three strings:
 * a ceiling is a number set further up this same page that a *window*
 * percentage is measured against, and this is a limit on one run. Everything
 * else on this page that says "ceiling" means the windows, which is exactly why
 * the word may not also mean this one — the run form settled on "cap" for the
 * same sentence. Rendered from the stored mode rather than hardcoded: nothing
 * on this page can set it, but a guard set written by another build could carry
 * `live`, and a sentence describing the wrong mode is worse than no sentence.
 */
const SPEND_READ_AT: Record<BudgetPolicyDTO["enforcement"], string> = {
  "between-cycles":
    "Checked before each work cycle and passed into it as a cap, so a run stops near it.",
  live: "Checked on a ticker during a cycle and passed into it as a cap, so a run stops near it.",
  "live-resume":
    "Checked on a ticker during a cycle and passed into it as a cap, so a run stops near it.",
};

/**
 * What the selected permission mode lets an agent nobody is watching do.
 *
 * A switch rather than a lookup map, and the unknown case is named rather than
 * falling through to `acceptEdits`: the control beside this shows the four
 * modes this app offers, so a fifth arriving from another build selects none of
 * them and the sentence under it has to be the one that says why.
 */
function permissionNote(
  mode: string,
  isolate: boolean,
): { text: ReactNode; tone: HintTone } {
  switch (mode) {
    case "plan":
      return { text: "Reads and reports; it cannot write a file", tone: "neutral" };
    case "default":
      return {
        text: "Every edit needs an approval nobody is there to give, so tool calls come back refused",
        tone: "warn",
      };
    case "bypassPermissions":
      return {
        text: (
          <>
            No approval for anything — the agent also gets the network and{" "}
            <span className="mono">rm</span>. Only{" "}
            <span className="mono">pkill</span> and{" "}
            <span className="mono">killall</span> stay refused
          </>
        ),
        tone: "danger",
      };
    case "acceptEdits":
      return {
        text: isolate ? (
          <>
            Edits files and runs read-only shell without asking.{" "}
            <span className="mono">git add</span> and{" "}
            <span className="mono">git commit</span> are allowed too, because
            the run has its own checkout
          </>
        ) : (
          <>
            Edits files and runs read-only shell without asking.{" "}
            <span className="mono">git add</span> and{" "}
            <span className="mono">git commit</span> come back refused — only a
            run with its own checkout is granted those
          </>
        ),
        tone: "neutral",
      };
    default:
      return {
        text: `“${mode}” is not one of the four modes this app offers — choose one, or the chat's runs are held to whichever it turns out to be`,
        tone: "danger",
      };
  }
}

/**
 * The cost ceilings as the meters and guards actually see them, once reserved
 * headroom is off.
 *
 * Both windows, not just the weekly one. The 5-hour meter is what an operator
 * watches while a run is going, and with only the weekly figure named here
 * nothing anywhere stated the effective session ceiling — so a session bar
 * sitting at 25% of $552.50 reads as a miscalculation of the $650 typed above
 * it, which is the one reading on this page a person acts on.
 */
function effectiveCeilings(
  reserve: number | null,
  sessionCost: number | null,
  weeklyCost: number | null,
): Array<{ label: string; raw: number; effective: number }> {
  if (!reserve) return [];
  return [
    { label: "5-hour", raw: sessionCost },
    { label: "weekly", raw: weeklyCost },
  ]
    .filter((c): c is { label: string; raw: number } => !!c.raw && c.raw > 0)
    .map((c) => ({ ...c, effective: c.raw * (1 - reserve) }));
}

/** Epoch ms → the `YYYY-MM-DDTHH:mm` a datetime-local input wants, in local time. */
function toLocalInput(ms: number | null): string {
  if (ms === null) return "";
  const d = new Date(ms);
  const local = new Date(ms - d.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

/** Comma-separated globs, as the field holds them while being typed. */
function parseGlobs(text: string): string[] {
  return text
    .split(",")
    .map((g) => g.trim())
    .filter(Boolean);
}

/**
 * One `folder: pattern, pattern` line per repository.
 *
 * A line with a folder and nothing after the colon is kept as an empty list,
 * because "copy nothing into this repository's checkouts" is the one thing the
 * global list cannot express and the reason this field exists.
 */
function parseGlobsByRepo(text: string): Record<string, string[]> {
  const map: Record<string, string[]> = {};
  for (const line of text.split("\n")) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const folder = line.slice(0, colon).trim().replace(/\/+$/, "");
    if (!folder) continue;
    map[folder] = parseGlobs(line.slice(colon + 1));
  }
  return map;
}

/**
 * How wide the GitHub credential is, in words, beside the badge saying there is
 * one.
 *
 * The header could already say a token exists and nothing said what it reached.
 * At one repository those are the same sentence; at fifteen they are not, and
 * the difference is what an unattended agent can do to the other fourteen.
 */
function githubScopeNote(summary: unknown): string {
  const s = (summary ?? {}) as { install?: unknown; repositories?: unknown };
  const repositories = Array.isArray(s.repositories) ? (s.repositories as string[]) : [];
  if (repositories.length === 0) return "one token, every repository";
  const scoped = `${repositories.length} folder${repositories.length === 1 ? "" : "s"} scoped`;
  return s.install ? `${scoped}, the rest share one token` : `${scoped}, the rest get none`;
}

function formatGlobsByRepo(map: Record<string, string[]>): string {
  return Object.entries(map)
    .map(([folder, globs]) => `${folder}: ${globs.join(", ")}`)
    .join("\n");
}

/**
 * One `folder: command` line per repository. Split at the first colon, so a
 * command with its own (`npm run test:unit`) survives; a line with a folder and
 * no command is dropped, because a blank command falls back to the install-wide
 * check and an entry that does nothing would read as a gate that is set.
 */
function parseVerifyByRepo(text: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const folder = line.slice(0, colon).trim().replace(/\/+$/, "");
    const command = line.slice(colon + 1).trim();
    if (folder && command) map[folder] = command;
  }
  return map;
}

function formatVerifyByRepo(map: Record<string, string>): string {
  return Object.entries(map)
    .map(([folder, command]) => `${folder}: ${command}`)
    .join("\n");
}

function Section({
  id,
  title,
  lede,
  lead = false,
  children,
}: {
  id: string;
  title: string;
  lede?: ReactNode;
  lead?: boolean;
  children: ReactNode;
}) {
  const headingId = `${id}-heading`;
  return (
    // `mt-0` neutralises the legacy sheet's `section + section` rule, so the
    // gap between cards is this one margin rather than that one plus this one.
    <section
      id={id}
      aria-labelledby={headingId}
      className="mt-0 mb-6 scroll-mt-4"
    >
      <Card emphasis={lead ? "primary" : "default"}>
        {lead ? (
          // Not CardTitle: the leading card is the one thing on this page that
          // should be read first, and size and weight are how that is said.
          // Overriding CardTitle's own utilities through className would be a
          // coin toss on stylesheet order — see the note in Field.tsx.
          <h2
            id={headingId}
            className={`${lede ? "mb-1" : "mb-4"} text-md font-semibold tracking-tight text-ink`}
          >
            {title}
          </h2>
        ) : (
          <CardTitle>
            <span id={headingId}>{title}</span>
          </CardTitle>
        )}
        {lede && (
          // Pulled up rather than tightening CardTitle's own `mb-3` through
          // className: two margin utilities on one element resolve by their
          // order in the generated stylesheet, not in the class attribute.
          <p
            className={`${lead ? "" : "-mt-1.5 "}mb-4 max-w-[70ch] text-xs leading-relaxed text-ink-muted`}
          >
            {lede}
          </p>
        )}
        {children}
      </Card>
    </section>
  );
}

/**
 * A field's name, marked so the search can find it without a second list.
 *
 * The alternative was an index of every field declared beside `SECTIONS` —
 * sixty entries duplicating label and help text that is already at the call
 * site, with nothing keeping the two in step. A search that names a field this
 * page no longer has is worse than no search: it sends the reader looking for a
 * control that is not there, and it looks exactly like a search that works.
 *
 * So the corpus *is* the page. A field is searchable because it rendered, and
 * the words it is found by are the words on screen, interpolated values and
 * all. The three wrappers below are where every stored setting on this page
 * gets its name, so marking them is complete by construction; the read-only
 * rows in the storage and knowledge reports go through `ListRow` directly and
 * are deliberately not settings.
 *
 * The unsaved suffix stays outside the mark, so a result reads as the field
 * rather than as its state.
 */
function SettingName({
  label,
  edited,
}: {
  label: ReactNode;
  edited: boolean;
}) {
  return (
    <>
      <span data-setting-name="">{label}</span>
      {edited && <span className="sr-only"> — edited, not saved</span>}
    </>
  );
}

/**
 * One row of a grouped list, plus the two marks that say it holds something the
 * server has not been told.
 *
 * This is the reference conversion factored, not a second pattern: it emits the
 * same `ListRow` + `EditedRail` + screen-reader suffix the "Unattended runs"
 * group was written with, and it exists because twenty-four rows repeat it
 * verbatim. Both marks stay outside flow — an absolutely-positioned rail in the
 * card's gutter and an `sr-only` suffix on the label — so a row that becomes
 * edited, or stops being, does not move a pixel of the pane.
 */
function SettingRow({
  edited = false,
  label,
  description,
  htmlFor,
  children,
}: {
  edited?: boolean;
  label: ReactNode;
  description?: ReactNode;
  htmlFor?: string;
  children: ReactNode;
}) {
  return (
    <ListRow
      htmlFor={htmlFor}
      label={<SettingName label={label} edited={edited} />}
      description={description}
    >
      <EditedRail on={edited} />
      {children}
    </ListRow>
  );
}

/**
 * A field whose control is a nine-line text region, which has nothing to align
 * a right edge against — so its label goes above it and the row treatment does
 * not apply. The same exception the new-run form's task field makes.
 */
function FormField({
  edited = false,
  label,
  htmlFor,
  className = "",
  children,
}: {
  edited?: boolean;
  label?: ReactNode;
  htmlFor?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Field
      className={`relative ${className}`}
      htmlFor={htmlFor}
      label={
        label === undefined ? undefined : (
          <SettingName label={label} edited={edited} />
        )
      }
    >
      <EditedRail on={edited} />
      {children}
    </Field>
  );
}

/**
 * One prompt behind its own fold.
 *
 * Four independent folds and deliberately not an accordion: opening one must
 * not close another, which would be a second state machine nothing else in this
 * app has, and a lost scroll position each time.
 *
 * The summary carries the label, so the field inside renders none — a
 * `<summary>` is the disclosure's own control and cannot also be the `<label>`
 * for the box under it, so the textarea takes the same words as its accessible
 * name. The unsaved-edit suffix and a rail both go on the summary, which is the
 * one line still on screen when the fold is shut: a rail drawn only on the field
 * disappears with the body, and the save bar would then count a change that is
 * marked nowhere. The field keeps its own rail for when the fold is open. Both
 * sit in the same gutter column, so an open fold reads as one stroke down its
 * label and its text box rather than as two marks for two settings.
 *
 * Factored for the reason `SettingRow` is: four call sites repeat it verbatim,
 * and the label is stated once here rather than twice at each of them.
 */
function PromptFold({
  label,
  id,
  edited,
  count,
  defaultOpen,
  value,
  onChange,
  className = "",
  hint,
}: {
  label: string;
  id: string;
  /** Differs from what the server last confirmed. */
  edited: boolean;
  /** How many of this fold's settings differ from what the build ships. */
  count: number | undefined;
  defaultOpen: boolean;
  value: string;
  onChange: (next: string) => void;
  /** The textarea's own height. The four differ, and always have. */
  className?: string;
  hint: ReactNode;
}) {
  return (
    <Disclosure
      className="mb-3.5 last:mb-0"
      // `relative` so the rail is drawn against this line rather than
      // against whichever positioned ancestor sits further up the page.
      summaryClassName={`relative ${FOLD_SUMMARY}`}
      summary={
        <>
          <EditedRail on={edited} />
          <SettingName label={label} edited={edited} />
        </>
      }
      count={count}
      defaultOpen={defaultOpen}
    >
      <FormField edited={edited} className={`${FOLD_BODY} ${FLUSH}`}>
        <Textarea
          id={id}
          aria-label={label}
          className={className}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
        <Hint>{hint}</Hint>
      </FormField>
    </Disclosure>
  );
}

function EditedRail({ on }: { on: boolean }) {
  return (
    <span
      aria-hidden
      className={`pointer-events-none absolute inset-y-0 -left-3 w-0.5 rounded-pill transition-colors duration-150 ${
        on ? "bg-accent" : "bg-transparent"
      }`}
    />
  );
}

/**
 * The summary of a fold that holds several settings, marked when any of them is
 * unsaved. Pair it with `summaryClassName` carrying `relative`, so the rail is
 * drawn against the summary line.
 *
 * Not `SettingName`: that plants a `data-setting-name` mark, and a fold is not a
 * setting. The field search takes the block two levels above a mark as the
 * field's help text, which here would be the whole fold body — every query that
 * matches a row inside would also list the fold, spending hits of the
 * `MAX_FIELD_HITS` cap on a result that is not a field.
 */
function FoldSummary({ label, edited }: { label: string; edited: boolean }) {
  return (
    <>
      <EditedRail on={edited} />
      {label}
      {edited && <span className="sr-only"> — edited, not saved</span>}
    </>
  );
}

/**
 * What an enabled plugin's MCP servers did in the newest work cycle that loaded
 * it. Switched on is not the same as started: the CLI can fail to start a
 * plugin's server, or start one that lists no tools, and says so only in that
 * cycle's `system:init`.
 */
function PluginMcpStatus({ plugin }: { plugin: PluginDTO }) {
  if (!plugin.components.includes("mcp")) return null;
  if (!plugin.mcp) {
    return plugin.enabled ? (
      <span className="block">No recent work cycle has loaded it yet.</span>
    ) : null;
  }
  const { servers, ts, runId } = plugin.mcp;
  const prefix = `plugin:${plugin.name}:`;
  const tone = servers.some((s) => s.status !== "connected")
    ? "danger"
    : servers.some((s) => s.tools === 0)
      ? "warn"
      : "neutral";
  const said =
    servers.length === 0
      ? "no MCP server started"
      : servers
          .map((s) => {
            const name = s.name.startsWith(prefix) ? s.name.slice(prefix.length) : s.name;
            return s.status === "connected" ? `${name} connected, ${toolCount(s.tools)}` : `${name} ${s.status}`;
          })
          .join("; ");
  return (
    <span className="block">
      <Toned tone={tone}>{said}</Toned> in the newest cycle that loaded it, {ago(ts)} (
      <Link href={`/runs/${runId}`} className="underline">
        run {runId.slice(0, 8)}
      </Link>
      ).
    </span>
  );
}

/** How long ago, in the coarsest unit that still says something. */
function ago(ms: number): string {
  const mins = Math.max(0, Math.round((Date.now() - ms) / 60_000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/**
 * What each store holds right now.
 *
 * Rows in a grouped list rather than `Stat` cards: the question an operator
 * brings to this is "which of these is filling my disk", which is a comparison
 * down a column rather than three headline figures. A failed read says so —
 * a store that could not be measured and a store with nothing in it must not
 * read alike, which is the same rule the hatched meter follows.
 */
function StorageFigures({
  report,
  error,
}: {
  report: StorageReportDTO | null;
  error: string | null;
}) {
  if (error !== null) {
    return (
      <Notice tone="warn">
        <strong>Sizes could not be read.</strong> {error}. The horizons below
        still apply.
      </Notice>
    );
  }
  if (!report) return <Empty>Measuring…</Empty>;

  const { database, checkouts, transcripts, backups, lastSweep } = report;
  return (
    <ListGroup
      label="On disk now"
      footnote={
        <>
          The database file shrinks only after a{" "}
          <span className="mono">VACUUM</span>, which{" "}
          <span className="mono">README.md</span> gives beside the backup
          procedure
          {lastSweep && (
            <>
              . Last swept {ago(lastSweep.at)} — {lastSweep.events.toLocaleString()}{" "}
              log rows, {lastSweep.telemetry.toLocaleString()} telemetry rows,{" "}
              {/* Conditional rather than defaulted to 0: a sweep recorded
                  before this store was swept knew nothing about it, which is
                  not the same claim as having found none. */}
              {lastSweep.samples !== undefined && (
                <>{lastSweep.samples.toLocaleString()} context samples, </>
              )}
              {lastSweep.compositions !== undefined && (
                <>
                  {lastSweep.compositions.toLocaleString()} composition rows,{" "}
                </>
              )}
              {lastSweep.checkouts} checkout
              {lastSweep.checkouts === 1 ? "" : "s"} and{" "}
              {lastSweep.transcripts.toLocaleString()} transcript
              {lastSweep.transcripts === 1 ? "" : "s"} (
              {fmtBytes(lastSweep.transcriptBytes)}) discarded
            </>
          )}
        </>
      }
    >
      <ListRow
        label="Database"
        description={`${database.path} — ${database.runEvents.toLocaleString()} log rows, ${database.telemetryRows.toLocaleString()} telemetry rows`}
      >
        <span className="tabular-nums text-sm">
          {fmtBytes(database.bytes + database.walBytes)}
        </span>
      </ListRow>

      {checkouts.map((store) => (
        <ListRow
          key={store.path}
          label={`Checkouts — ${store.label}`}
          description={
            store.measured
              ? `${store.path} — ${store.count} checkout${store.count === 1 ? "" : "s"}`
              : `${store.path} — ${store.reason}`
          }
        >
          <span className="tabular-nums text-sm">
            {store.measured ? (
              <>
                {/* "at least", because the walk is bounded: a store of
                    installed dependency trees is millions of files, and a
                    figure that stopped counting has to say so rather than read
                    as the total. */}
                {store.partial ? "≥ " : ""}
                {fmtBytes(store.bytes)}
              </>
            ) : (
              // The backups row's rule: a store nobody looked inside is not an
              // empty one, and every run start on this mount refuses it.
              <Badge tone="warn">not measured</Badge>
            )}
          </span>
        </ListRow>
      ))}

      <ListRow
        label="Transcripts"
        description={
          transcripts.measured
            ? `${transcripts.path} — ${transcripts.files.toLocaleString()} session${transcripts.files === 1 ? "" : "s"}`
            : `${transcripts.path} — ${transcripts.reason}`
        }
      >
        <span className="tabular-nums text-sm">
          {transcripts.measured ? (
            <>
              {transcripts.partial ? "≥ " : ""}
              {fmtBytes(transcripts.bytes)}
            </>
          ) : (
            // The checkout rows' rule: a directory nobody could list is not an
            // empty one, and "0 sessions, 0 B" would read as confident.
            <Badge tone="warn">not measured</Badge>
          )}
        </span>
      </ListRow>

      {/* The one store here nothing in this app writes, and the one a recovery
          needs. It is last because it is the odd one out: the three above are
          read to find what is filling a disk, and this is read to find out
          whether there is a second copy of any of them. Three states, never
          two — unreadable is not the same claim as empty. */}
      <ListRow
        label="Backups"
        description={
          backups.readable
            ? `${backups.path} — ${backups.count} snapshot${backups.count === 1 ? "" : "s"}${
                backups.newestAt === null
                  ? ", none taken yet"
                  : `, newest ${ago(backups.newestAt)}`
              }`
            : `${backups.path} — this server cannot read the directory`
        }
      >
        <span className="tabular-nums text-sm">
          {backups.readable ? (
            <>
              {backups.partial ? "≥ " : ""}
              {fmtBytes(backups.bytes)}
            </>
          ) : (
            <Badge tone="warn">unreadable</Badge>
          )}
        </span>
      </ListRow>
    </ListGroup>
  );
}

/**
 * What the last scan of the vault found.
 *
 * `StorageFigures`' rule, and for a sharper reason: a knowledge base that
 * cannot be read has no notes, no orphans and no broken links, and rendering
 * that as three zeroes says "your vault is in perfect health" about a directory
 * this container cannot open. So an unavailable vault gets a sentence and no
 * figures at all, and the counts are `null` on the wire precisely so this
 * cannot be got wrong by accident.
 */
/**
 * What an agent on this install can actually run.
 *
 * Seven readings and not a switch, which is `SandboxRow`'s argument one subject
 * over: three of the seven — `broken`, `failing`, `shadowed` — are the ways an
 * install lies about itself, because in every one of them the install step
 * reported success. `danger` is reserved for the two where an agent is certain
 * to call something that is not on disk, for the same reason `SandboxRow`
 * reserves it for `empty`; a tool that is shadowed or returning errors is
 * expensive and it is not absent.
 *
 * The sentence beside each badge is the server's. A second copy written here is
 * a second thing to keep honest, and this one has to name what was counted and
 * over what window — a count cannot tell a missing binary from a tool that ran
 * and did not like its arguments.
 */
const TOOL_TONE: Record<ToolStateDTO, BadgeTone> = {
  installed: "ok",
  unverified: "neutral",
  shadowed: "warn",
  failing: "warn",
  broken: "danger",
  failed: "danger",
  unknown: "neutral",
};

const TOOL_WORD: Record<ToolStateDTO, string> = {
  installed: "installed",
  unverified: "unverified",
  shadowed: "shadowed",
  failing: "failing",
  broken: "broken",
  failed: "failed",
  unknown: "unknown",
};

const TOOL_GROUP: Record<ToolRowDTO["source"], { label: string; footnote: string }> = {
  python: {
    label: "Python tools",
    footnote:
      "From UF_PY_TOOLS in your .env, installed at boot. A plugin hook whose command is missing exits 0 having done nothing",
  },
  "gh-extension": {
    label: "gh extensions",
    footnote:
      "From UF_GH_EXTENSIONS in your .env, installed at boot. A moved @tag is not reinstalled, so a bumped pin beside an unchanged binary is expected",
  },
  stack: {
    label: "Stacks",
    footnote:
      "From the stacks directory beside your docker-compose.yml, one folder per stack holding a stack.json, and one row per binary it links. Add or remove a folder and restart; open a stack for what its install said",
  },
};

function ToolRow({ tool }: { tool: ToolRowDTO }) {
  const pinned = tool.installedPin && tool.installedPin !== tool.pin;
  return (
    <ListRow
      label={
        // Only a stack has anywhere to go: the two `.env` lists have no receipt
        // behind them and never will, so a link on one of those rows would lead
        // to a page that could only repeat the row.
        tool.source === "stack" ? (
          <Link className="font-mono text-xs" href={`/settings/stacks/${encodeURIComponent(tool.spec)}`}>
            {tool.spec}
          </Link>
        ) : (
          <span className="font-mono text-xs">{tool.spec}</span>
        )
      }
      description={
        <>
          <span className="block">{tool.detail}</span>
          {tool.command && (
            <span className="block font-mono text-2xs text-ink-muted">
              {tool.command}
              {pinned ? ` — declared ${tool.pin ?? "unpinned"}, installed ${tool.installedPin}` : ""}
            </span>
          )}
        </>
      }
    >
      <Badge tone={TOOL_TONE[tool.state]}>{TOOL_WORD[tool.state]}</Badge>
    </ListRow>
  );
}

/**
 * What runs have asked for and nobody has answered.
 *
 * First in the section because it is the only thing in it that needs doing.
 * It stays mounted when the list empties, so the note a Decline leaves is
 * still there once the re-read has taken the request it was about away.
 */
function StackRequestGroup({
  requests,
  onAnswered,
}: {
  requests: StackRequestDTO[];
  /** Re-reads the inventory, so an answered request leaves the list. */
  onAnswered: () => Promise<void>;
}) {
  const [declining, setDeclining] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function decline(id: string) {
    setNote(null);
    setError(null);
    setDeclining(id);
    const res = await jsonRequest<{ declined?: boolean }>(
      `/api/stack-requests/${encodeURIComponent(id)}/decline`,
      { method: "POST" },
    );
    if (!res.ok) {
      setDeclining(null);
      setError(actionFailureMessage(res, "Could not decline that stack."));
      return;
    }
    // `declined: false` is a 200: it was answered first, from here or from a
    // run's page, and the re-read below is what takes it off the list.
    setNote(
      res.data.declined
        ? "Declined — every run waiting on it rejoins the queue and is told to carry on without it."
        : "That request was already answered.",
    );
    await onAnswered();
    setDeclining(null);
  }

  if (requests.length === 0 && note === null && error === null) return null;

  return (
    <div className="mb-4">
      {requests.length > 0 && (
        <ListGroup
          label="Asked for by runs"
          footnote="Nothing here installs anything: a stack is installed by putting its stack.json under ./stacks and restarting the container"
        >
          {requests.map((request) => (
            // Not a `ListRow`: a request is a block of prose and a draft, with
            // no right edge for a control to align against.
            <div key={request.id} className="px-3.5 py-3">
              <StackRequestDetail
                request={request}
                declining={declining === request.id}
                onDecline={() => void decline(request.id)}
              />
            </div>
          ))}
        </ListGroup>
      )}
      <div aria-live="polite">
        {note && <p className="mt-1.5 px-1 text-xs text-accent">{note}</p>}
        {error && (
          <Notice tone="danger" className="mt-2">
            {error}
          </Notice>
        )}
      </div>
    </div>
  );
}

function ToolFigures({
  report,
  error,
  onAnswered,
}: {
  report: ToolInventoryDTO | null;
  error: string | null;
  onAnswered: () => Promise<void>;
}) {
  if (error !== null) {
    return (
      <Notice tone="danger">
        <strong>The tool inventory could not be read.</strong> {error}
      </Notice>
    );
  }
  if (!report) return <Empty>Reading what is installed…</Empty>;

  const sources: ToolRowDTO["source"][] = ["python", "gh-extension", "stack"];
  const groups = sources
    .map((source) => ({ source, tools: report.tools.filter((t) => t.source === source) }))
    .filter((group) => group.tools.length > 0);

  return (
    <>
      <StackRequestGroup requests={report.stackRequests} onAnswered={onAnswered} />

      {report.problems.length > 0 && (
        <Notice tone="warn" className="mb-4">
          <ul className="list-disc pl-4">
            {report.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </Notice>
      )}

      {groups.length === 0 && report.unclaimed.length === 0 ? (
        <Empty>
          No tools declared. List one requirement or <code>owner/repo</code> per entry
          in <code>UF_PY_TOOLS</code> or <code>UF_GH_EXTENSIONS</code> in your{" "}
          <code>.env</code>, or add a folder under <code>stacks/</code> beside your{" "}
          <code>docker-compose.yml</code>; all three install on the next{" "}
          <code>docker compose up</code>.
        </Empty>
      ) : (
        groups.map((group, i) => (
          <ListGroup
            key={group.source}
            className={i === 0 ? "" : "mt-4"}
            label={TOOL_GROUP[group.source].label}
            footnote={TOOL_GROUP[group.source].footnote}
          >
            {group.tools.map((tool) => (
              <ToolRow key={`${tool.source}:${tool.spec}:${tool.command ?? ""}`} tool={tool} />
            ))}
          </ListGroup>
        ))
      )}

      {report.unclaimed.length > 0 && (
        <ListGroup
          className="mt-4"
          label="Claimed by no entry"
          footnote="Usually installed by hand, or a Python package whose console script has another name. They outlive every restart and go only with docker compose down -v"
        >
          {report.unclaimed.map((name) => (
            <ListRow key={name} label={<span className="font-mono text-xs">{name}</span>}>
              <Badge tone="neutral">unclaimed</Badge>
            </ListRow>
          ))}
        </ListGroup>
      )}
    </>
  );
}

const DISCOVERY_CREDENTIAL: Record<NonNullable<ModelDiscoveryDTO["credential"]>, string> = {
  api_key: "the API key",
  claude_code: "the Claude Code sign-in",
};

/**
 * What either list's discovery last did, in the one shape the panel reads.
 * `source` names what the listing was read with, or null when nothing has
 * succeeded.
 */
type DiscoveryStatusView = Pick<
  ModelDiscoveryDTO,
  "lastSuccessAt" | "listed" | "added" | "refused" | "error" | "errorAt"
> & { source: string | null };

function claudeDiscoveryView(status: ModelDiscoveryDTO | null): DiscoveryStatusView | null {
  if (!status) return null;
  return {
    ...status,
    source: status.credential ? DISCOVERY_CREDENTIAL[status.credential] : null,
  };
}

function codexDiscoveryView(status: CodexModelDiscoveryDTO | null): DiscoveryStatusView | null {
  if (!status) return null;
  return { ...status, source: status.lastSuccessAt ? "the Codex sign-in" : null };
}

/**
 * What model discovery last did, beside the list it writes to.
 *
 * A failure is a warning in words and never only a missing timestamp: the one
 * thing this must not look like is a check that has stopped working reading as
 * a list with nothing new on it. The button stands down while the list has
 * unsaved edits, because a check writes to the stored list and Save would then
 * put the edited copy — without what the check added — back over it.
 */
function ModelDiscoveryPanel({
  status,
  error,
  busy,
  catalogueEdited,
  catalogueEmpty,
  onCheck,
}: {
  status: DiscoveryStatusView | null;
  error: string | null;
  busy: boolean;
  catalogueEdited: boolean;
  catalogueEmpty: boolean;
  onCheck: () => void;
}) {
  // Only this page's own press. A check already in flight elsewhere is shared
  // by a press rather than doubled, so there is nothing to wait out first.
  const checking = busy;
  const success =
    status?.lastSuccessAt && status.source
      ? {
          age: fmtRelative(Date.parse(status.lastSuccessAt)),
          credential: status.source,
          listed: status.listed ?? 0,
          added: status.added,
        }
      : null;

  return (
    <div className="mb-3">
      {error !== null && (
        <Notice tone="danger" live>
          {error}
        </Notice>
      )}
      {status?.error && (
        <Notice tone="warn">
          <strong>
            The last check failed
            {status.errorAt ? ` ${fmtRelative(Date.parse(status.errorAt))}` : ""}.
          </strong>{" "}
          {status.error.replace(/\.$/, "")}. Nothing on the list changed.
        </Notice>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button
          variant="secondary"
          onClick={onCheck}
          disabled={checking || catalogueEdited}
        >
          {checking ? "Checking…" : "Check for models"}
        </Button>
        <span className="text-xs text-ink-faint">
          {success
            ? `Listed ${success.listed} ${success.listed === 1 ? "model" : "models"} ${success.age} with ${success.credential}, ${
                success.added.length === 0
                  ? "nothing new"
                  : `added ${success.added.length}: ${success.added.join(", ")}`
              }`
            : status
              ? "No check has succeeded yet"
              : "Reading the last check…"}
        </span>
      </div>
      {catalogueEdited && <Hint>Save or discard the list first</Hint>}
      {catalogueEmpty && <Hint>Nothing is added while the list is empty</Hint>}
      {status && status.refused.length > 0 && (
        <Hint tone="warn">
          Refused {status.refused.length === 1 ? "an id" : `${status.refused.length} ids`}{" "}
          that {status.refused.length === 1 ? "is" : "are"} not shaped like a model id:{" "}
          <span className="mono">{status.refused.join(", ")}</span>
        </Hint>
      )}
    </div>
  );
}

function KnowledgeFigures({
  report,
  error,
}: {
  report: KnowledgeStatusDTO | null;
  error: string | null;
}) {
  if (error !== null) {
    return (
      <Notice tone="warn">
        <strong>The knowledge base could not be read.</strong> {error}
      </Notice>
    );
  }
  if (!report) return <Empty>Scanning…</Empty>;
  if (!report.configured) {
    return (
      <Empty>
        No knowledge base yet. Pick a mounted folder below.
      </Empty>
    );
  }
  if (!report.available) {
    return (
      <Notice tone="warn">
        <strong>Nothing was scanned.</strong> {report.error}
      </Notice>
    );
  }

  const where = report.subpath
    ? `${report.mountLabel} / ${report.subpath}`
    : report.mountLabel;

  return (
    <ListGroup
      label="Found in the vault"
      footnote={
        <>
          Rescanned when a file&rsquo;s size or timestamp moves
          {report.scannedAt !== null && <> — last scan {ago(report.scannedAt)}</>}
        </>
      }
    >
      <ListRow
        label="Vault"
        description="Choosing it adds no access an agent did not already have"
      >
        <span className="text-sm">{where}</span>
      </ListRow>

      <ListRow
        label="Notes"
        description="Markdown files, excluding the vault's own configuration folders"
      >
        <span className="tabular-nums text-sm">
          {/* "at least", for `StorageFigures`' reason: a walk that stopped at
              its cap must not read as a total. */}
          {report.truncated ? "≥ " : ""}
          {(report.noteCount ?? 0).toLocaleString()}
        </span>
      </ListRow>

      <ListRow
        label="Orphans"
        description="Notes with no link to another note and none from one. Tags do not count as a connection"
      >
        <span className="tabular-nums text-sm">
          {(report.orphanCount ?? 0).toLocaleString()}
        </span>
      </ListRow>

      <ListRow
        label="Broken links"
        description="Links naming a note that does not exist, usually intentions rather than mistakes"
      >
        <span className="tabular-nums text-sm">
          {(report.brokenLinkCount ?? 0).toLocaleString()}
        </span>
      </ListRow>

      <ListRow label="Tags" description="Distinct tags, from frontmatter and from the body">
        <span className="tabular-nums text-sm">
          {(report.tagCount ?? 0).toLocaleString()}
        </span>
      </ListRow>

      {(report.pendingCount ?? 0) > 0 && (
        <ListRow
          label="Still downloading"
          description="Notes not on disk yet, read in the background; the figures above settle once this reaches 0"
        >
          <span className="tabular-nums text-sm">
            {(report.pendingCount ?? 0).toLocaleString()}
          </span>
        </ListRow>
      )}

      {report.truncated && (
        <ListRow
          label="The scan stopped early"
          description="Every figure above is a floor rather than a total; narrow the folder below"
        >
          <Badge tone="warn">Truncated</Badge>
        </ListRow>
      )}
    </ListGroup>
  );
}

/** One `label: value` line in the environment summary under the title. */
/**
 * The one way to end a session from inside the app.
 *
 * It exists because a session now *is* something: the cookie used to be
 * `UF_AUTH_TOKEN` itself, so there was nothing to end short of changing the
 * environment and restarting the container — which kills every run in flight.
 * "All" is here rather than only "this browser" because the browser that needs
 * signing out is usually not this one.
 *
 * The line under the buttons is the correction, not decoration. This used to
 * say the case it was for was "a cookie that got out", which is the one case it
 * cannot answer: the edge gate cannot read a revocation, so a *captured* cookie
 * stays valid until its own signed expiry however many times this is pressed —
 * `sessionToken.ts` states the limitation. A control that quietly overstated
 * what it did was worse than one that does less, because the operator would
 * stop looking after pressing it.
 */
function SignOut({ sessions }: { sessions: number }) {
  const [busy, setBusy] = useState(false);

  async function signOut(all: boolean) {
    setBusy(true);
    try {
      await fetch("/api/logout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ all }),
      });
    } finally {
      // Whatever happened, the credential this page was loaded with may no
      // longer be good, and the gate is the authority on that.
      window.location.href = "/login";
    }
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Badge tone="ok">{sessions === 1 ? "1 session" : `${sessions} sessions`}</Badge>
      <Button variant="secondary" busy={busy} onClick={() => void signOut(false)}>
        Sign out
      </Button>
      <Button variant="secondary" busy={busy} onClick={() => void signOut(true)}>
        Sign out everywhere
      </Button>
      <span className="block w-full text-2xs text-ink-muted">
        A cookie already copied elsewhere keeps working until it expires, within
        24 hours of the sign-in that issued it
      </span>
    </span>
  );
}

/**
 * Failed sign-ins, and the row is absent while there have been none.
 *
 * It is here because the limiter's record has to be readable by a person: a
 * burst against the one unauthenticated route in this app used to leave no
 * trace at all — no counter, no log line, nothing to find afterwards. A row
 * that said "0" every day is a row nobody would still be reading on the day it
 * said something else.
 */
function FailedSignIns({ summary }: { summary: unknown }) {
  if (typeof summary !== "object" || summary === null) return null;
  const s = summary as {
    failures?: number;
    firstAt?: number | null;
    lastAt?: number | null;
    lockedSources?: number;
    lockedGlobally?: boolean;
  };
  const failures = Number(s.failures ?? 0);
  if (failures === 0) return null;

  const when = (t: number | null | undefined) =>
    typeof t === "number" ? new Date(t).toLocaleString() : "—";

  return (
    <EnvRow label="Failed sign-ins">
      <Badge tone={s.lockedGlobally ? "danger" : "warn"}>{failures}</Badge>{" "}
      <span>
        {when(s.firstAt)} → {when(s.lastAt)}
        {Number(s.lockedSources ?? 0) > 0 &&
          ` · ${s.lockedSources} source(s) locked out`}
        {s.lockedGlobally && " · sign-in locked install-wide"}
      </span>
    </EnvRow>
  );
}

/**
 * The container's own Claude Code login, and the two buttons that move it.
 *
 * This is the step every install has to take before a single run can work, and
 * until now the only way to take it was `docker compose exec -it usagefoundry
 * claude` and `/login` — a terminal on the host, for an app whose whole point
 * is not needing one. Signing *out* had no procedure at all short of deleting a
 * file inside the mounted directory.
 *
 * It sits beside "Sign-in" rather than replacing it because the two are
 * different credentials that fail in different directions: that row is this
 * app's own session, and losing it locks you out of the page. This one is the
 * account the agents bill against, and losing it leaves the page working
 * perfectly while every run ends on `Not logged in`.
 *
 * The pending sign-in is server state, not component state — the child holding
 * the PKCE verifier outlives this tab. That is why a reload offers to *finish*
 * a sign-in rather than silently starting a second one whose link would
 * invalidate the code already sitting in somebody's clipboard.
 */
function ClaudeAccount() {
  const [state, setState] = useState<ClaudeAuthStateDTO | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  /**
   * The link being shown, and the sign-in it belongs to, which a code from it
   * is sent beside. Non-null is the sign-in sheet being open.
   */
  const [link, setLink] = useState<{ url: string; loginId: string } | null>(
    null,
  );
  const [code, setCode] = useState("");
  const [confirmOut, setConfirmOut] = useState(false);
  const [busy, setBusy] = useState(false);
  const [flowError, setFlowError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await jsonRequest<ClaudeAuthStateDTO>("/api/claude-auth");
    if (!res.ok) {
      setLoadError(
        actionFailureMessage(res, "Could not read the Claude sign-in."),
      );
      return;
    }
    setLoadError(null);
    setState(res.data);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function begin() {
    setBusy(true);
    setFlowError(null);
    const res = await jsonRequest<{ url: string; loginId: string }>(
      "/api/claude-auth/login",
      { method: "POST", body: {} },
    );
    setBusy(false);
    if (!res.ok) {
      setLoadError(actionFailureMessage(res, "Could not start the sign-in."));
      return;
    }
    setCode("");
    setLink(res.data);
  }

  async function finish() {
    setBusy(true);
    setFlowError(null);
    const res = await jsonRequest<ClaudeAuthChangeDTO>(
      "/api/claude-auth/login/code",
      { method: "POST", body: { code, loginId: link?.loginId } },
    );
    if (res.ok) {
      setBusy(false);
      setLink(null);
      setCode("");
      // `error` set is a credential written that no status read could confirm,
      // shown where an unreadable status is rather than as a failed sign-in.
      setState({ ...res.data, pending: null });
      return;
    }

    // A refused code leaves two very different situations, and the difference
    // decides whether this sheet should stay open: the CLI rejects a truncated
    // paste locally and keeps the same prompt — and the same link — alive,
    // whereas a spent or expired one ends the child. Re-reading the server's
    // own state is what tells them apart; inferring it from the message would
    // put the operator in front of a dead link that still looks usable.
    const message = actionFailureMessage(res, "That code was not accepted.");
    const fresh = await jsonRequest<ClaudeAuthStateDTO>("/api/claude-auth");
    setBusy(false);
    if (fresh.ok) {
      setState(fresh.data);
      const live = fresh.data.pending;
      if (!live) {
        setLink(null);
        setCode("");
        setLoadError(message);
        return;
      }
      // The code was from a link a newer start replaced, and was refused before
      // any child read it. The sheet moves to the link that can still redeem one.
      if (live.loginId !== link?.loginId) {
        setLink({ url: live.url, loginId: live.loginId });
        setCode("");
      }
    }
    setFlowError(message);
  }

  /** Closing the sheet abandons the child too, or it waits ten minutes alone. */
  async function abandon() {
    setLink(null);
    setCode("");
    setFlowError(null);
    await jsonRequest("/api/claude-auth/login", { method: "DELETE" });
    void load();
  }

  async function out() {
    setBusy(true);
    const res = await jsonRequest<ClaudeAuthChangeDTO>(
      "/api/claude-auth/logout",
      { method: "POST", body: {} },
    );
    setBusy(false);
    setConfirmOut(false);
    if (!res.ok) {
      setLoadError(actionFailureMessage(res, "Could not sign out."));
      return;
    }
    setState({ ...res.data, pending: null });
  }

  const auth = state?.auth ?? null;
  const pending = state?.pending ?? null;
  const expiry = loginExpiry(auth?.loginExpiresAt ?? null, Date.now());

  return (
    <EnvRow label="Claude account">
      {state === null && loadError === null ? (
        <span>reading…</span>
      ) : loadError ? (
        <>
          <Badge tone="danger">unavailable</Badge> <span>{loadError}</span>{" "}
          <Button variant="secondary" onClick={() => void load()}>
            Retry
          </Button>
        </>
      ) : auth === null ? (
        // The CLI answered something we cannot read. Distinct from signed
        // out, and not fixed by signing in — so no Sign in button here.
        <>
          <Badge tone="danger">unreadable</Badge>{" "}
          <span>{state?.error ?? "the CLI did not answer"}</span>
        </>
      ) : (
        <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1.5">
          {auth.loggedIn ? (
            <>
              <Badge tone="ok">signed in</Badge>
              <span>
                {[auth.email, auth.organization, auth.plan]
                  .filter(Boolean)
                  .join(" · ") || auth.method || "no identity reported"}
              </span>
              {/* Nothing when the CLI reports no date, which is every
                  credential but a stored claude.ai login and is not a fault.
                  A badge from ten days out because this is the date after
                  which every run stops authenticating, with nobody looking. */}
              {expiry &&
                (expiry.state === "ok" ? (
                  <span>sign-in {loginExpiryText(expiry)}</span>
                ) : (
                  <Badge tone={expiry.state === "ended" ? "danger" : "warn"}>
                    sign-in {loginExpiryText(expiry)}
                  </Badge>
                ))}
            </>
          ) : (
            <>
              <Badge tone="danger">signed out</Badge>
              <span>runs fail until this is signed in</span>
            </>
          )}
          {/* Stated wherever it is true, because it silently outranks
              everything to its left: with a key set, that key is what a work
              cycle bills, and the subscription beside it is decoration. */}
          {auth.apiKeySource && (
            <>
              <Badge tone="warn">{auth.apiKeySource}</Badge>
              <span>this key is what runs bill, not the subscription</span>
            </>
          )}
          {pending ? (
            <Button
              variant="secondary"
              onClick={() => {
                setFlowError(null);
                setCode("");
                setLink({ url: pending.url, loginId: pending.loginId });
              }}
            >
              Finish sign-in
            </Button>
          ) : auth.loggedIn ? (
            <Button variant="secondary" onClick={() => setConfirmOut(true)}>
              Sign out
            </Button>
          ) : (
            <Button variant="secondary" busy={busy} onClick={() => void begin()}>
              Sign in
            </Button>
          )}
        </span>
      )}

      {/* Inside the row rather than beside it. `EnvRow` renders a `<dd>`, which
          takes flow content and so takes a `<dialog>`; as siblings these two
          would be direct children of the `<dl>` above, which may hold only
          `dt`, `dd` and `div`. Nothing moves visually — a closed `<dialog>` is
          `display: none` and an open one is in the top layer — which is exactly
          why the wrong version would never have announced itself. */}
      <Sheet
        open={link !== null}
        onDismiss={() => void abandon()}
        title="Sign in to Claude"
        confirmLabel="Finish"
        confirmDisabled={code.trim() === ""}
        busy={busy}
        onConfirm={() => void finish()}
      >
        <p>
          Open this page, approve access, then paste the code it gives you
          back. The link works from any device.
        </p>
        <p className="mt-3">
          <a href={link?.url ?? "#"} target="_blank" rel="noopener noreferrer">
            Open the Anthropic sign-in page
          </a>
        </p>
        {/* The full URL as text as well as a link: the browser showing this
            page is often not the one signed in to Anthropic, and on a remote
            container it may not be able to reach the page at all. */}
        <p className="mono mt-2 break-all text-xs text-ink-faint">{link?.url}</p>
        <Field
          className="mt-4"
          label="Code"
          htmlFor="claude-auth-code"
          error={flowError}
        >
          <Input
            id="claude-auth-code"
            value={code}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setCode(e.target.value)}
          />
        </Field>
      </Sheet>

      <Sheet
        open={confirmOut}
        onDismiss={() => setConfirmOut(false)}
        title="Sign out of Claude?"
        confirmLabel="Sign out"
        confirmVariant="danger"
        busy={busy}
        onConfirm={() => void out()}
      >
        <p>
          Every run still working will end on{" "}
          <span className="mono">Not logged in</span>, and no new run can start
          until this is signed in again. This does not end your session on this
          page.
        </p>
      </Sheet>
    </EnvRow>
  );
}

/**
 * The container's Codex login, beside the Claude one and deliberately not
 * folded into it.
 *
 * Two credentials, two providers, two rows — the same argument that keeps
 * "Sign-in" separate from "Claude account" one line up. What makes this row a
 * different *shape* rather than a copy is that a Codex device sign-in is
 * finished somewhere this app cannot see: the CLI prints a link and a one-time
 * code, then polls OpenAI on its own, and the operator approves it in a browser.
 * **That approval is the manual step and nothing here can take it.** So there is
 * no code field to paste back into — the field next door — and instead a poll,
 * because the only way this page learns the sign-in worked is by asking again.
 *
 * The poll stands down the moment `pending` is null, which is the general rule
 * for one here: with no device login in flight nothing about this row moves
 * without a button being pressed. It re-arms off the reload that follows a
 * press, not off a flag, so a flow started in another tab is picked up too.
 *
 * The Sign in button is offered only when signed out, and that is a safety
 * property rather than tidiness: starting a device flow **deletes the stored
 * credential immediately**, before anybody has approved anything, so a press
 * beside a healthy login is a sign-out that might not be followed by a sign-in.
 */
function CodexAccount() {
  const [state, setState] = useState<CodexAuthStateDTO | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Whether the device sheet is on screen. The flow itself is server state. */
  const [showDevice, setShowDevice] = useState(false);
  const [keyOpen, setKeyOpen] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [confirmOut, setConfirmOut] = useState(false);
  const [busy, setBusy] = useState(false);
  const [flowError, setFlowError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await jsonRequest<CodexAuthStateDTO>("/api/codex-auth");
    if (!res.ok) {
      setLoadError(
        actionFailureMessage(res, "Could not read the Codex sign-in."),
      );
      return;
    }
    setLoadError(null);
    setState(res.data);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const auth = state?.auth ?? null;
  const pending = state?.pending ?? null;
  // The instant the flow began, which is stable across reloads in a way the
  // object around it is not: keying the effect on `pending` itself would tear
  // the poll down and start a new one on every tick.
  const pendingSince = pending?.startedAt ?? null;

  useEffect(() => {
    if (pendingSince === null) return;
    return startPoll(load, 4000);
  }, [pendingSince, load]);

  async function begin() {
    setBusy(true);
    setFlowError(null);
    const res = await jsonRequest<{ url: string; code: string }>(
      "/api/codex-auth/login",
      { method: "POST", body: {} },
    );
    setBusy(false);
    if (!res.ok) {
      setLoadError(actionFailureMessage(res, "Could not start the sign-in."));
      return;
    }
    // The link and the code are read back off the server rather than out of
    // this answer, so the sheet and the row are one copy of the flow and a
    // reload finds the same thing this press did.
    setShowDevice(true);
    await load();
  }

  /** Closing with Cancel abandons the child too, or it polls for a quarter hour. */
  async function abandon() {
    setShowDevice(false);
    await jsonRequest("/api/codex-auth/login", { method: "DELETE" });
    void load();
  }

  async function submitKey() {
    setBusy(true);
    setFlowError(null);
    const res = await jsonRequest<CodexAuthChangeDTO>(
      "/api/codex-auth/api-key",
      { method: "POST", body: { apiKey } },
    );
    setBusy(false);
    if (!res.ok) {
      setFlowError(actionFailureMessage(res, "That key was not accepted."));
      return;
    }
    // Cleared on the way out as well as on the way in: the value is a
    // credential and there is no reason for it to outlive the request.
    setApiKey("");
    setKeyOpen(false);
    setState({ ...res.data, pending: null, loginError: null });
  }

  async function out() {
    setBusy(true);
    const res = await jsonRequest<CodexAuthChangeDTO>(
      "/api/codex-auth/logout",
      { method: "POST", body: {} },
    );
    setBusy(false);
    setConfirmOut(false);
    if (!res.ok) {
      setLoadError(actionFailureMessage(res, "Could not sign out."));
      return;
    }
    setState({ ...res.data, pending: null, loginError: null });
  }

  const identity =
    auth?.method === "chatgpt"
      ? "ChatGPT subscription"
      : auth?.method === "apikey"
        ? ["API key", auth.apiKeyHint].filter(Boolean).join(" · ")
        : "no method reported";

  return (
    <EnvRow label="Codex account">
      {state === null && loadError === null ? (
        <span>reading…</span>
      ) : loadError ? (
        <>
          <Badge tone="danger">unavailable</Badge> <span>{loadError}</span>{" "}
          <Button variant="secondary" onClick={() => void load()}>
            Retry
          </Button>
        </>
      ) : auth === null ? (
        // The CLI answered something we cannot read — which for this CLI
        // includes a credential file it could not parse. Not fixed by signing
        // in, and signing in would delete what is there, so no button.
        <>
          <Badge tone="danger">unreadable</Badge>{" "}
          <span>{state?.error ?? "the CLI did not answer"}</span>
        </>
      ) : (
        <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1.5">
          {pending ? (
            <>
              <Badge tone="warn">waiting for approval</Badge>
              <span>enter the code at OpenAI to finish</span>
              <Button variant="secondary" onClick={() => setShowDevice(true)}>
                Show code
              </Button>
            </>
          ) : auth.loggedIn ? (
            <>
              <Badge tone="ok">signed in</Badge>
              <span>{identity}</span>
              <Button variant="secondary" onClick={() => setConfirmOut(true)}>
                Sign out
              </Button>
            </>
          ) : (
            <>
              {/* Not `danger`: nothing in this app spawns Codex yet, so a
                  container with no Codex credential is an ordinary state
                  rather than a fault, and a red badge here would send an
                  operator looking for a problem they do not have. */}
              <Badge tone="neutral">signed out</Badge>
              {state?.loginError && <span>{state.loginError}</span>}
              <Button variant="secondary" busy={busy} onClick={() => void begin()}>
                Sign in
              </Button>
              <Button variant="secondary" onClick={() => setKeyOpen(true)}>
                Use API key
              </Button>
            </>
          )}
        </span>
      )}

      {/* Inside the row for `ClaudeAccount`'s reason: `EnvRow` renders a `<dd>`,
          which takes a `<dialog>`, where a sibling would be an illegal child of
          the `<dl>`. */}
      <Sheet
        open={showDevice && pending !== null}
        onDismiss={() => void abandon()}
        title="Sign in to Codex"
        cancelLabel="Cancel sign-in"
        confirmLabel="Done"
        busy={busy}
        onConfirm={() => setShowDevice(false)}
      >
        <p>
          Open this page, sign in to your OpenAI account, then enter the code
          below. It expires in 15 minutes and the link works from any device.
        </p>
        <p className="mt-3">
          <a
            href={pending?.url ?? "#"}
            target="_blank"
            rel="noopener noreferrer"
          >
            Open the OpenAI device page
          </a>
        </p>
        {/* The URL as text as well as a link, for the reason next door: the
            browser showing this page is often not the one signed in to OpenAI,
            and on a remote container it may not reach the page at all. */}
        <p className="mono mt-2 break-all text-xs text-ink-faint">
          {pending?.url}
        </p>
        <p className="mono mt-4 text-lg">{pending?.code}</p>
        <p className="mt-3 text-ink-faint">
          Waiting for approval. Done closes this without cancelling the sign-in.
        </p>
      </Sheet>

      <Sheet
        open={keyOpen}
        onDismiss={() => {
          setKeyOpen(false);
          setApiKey("");
          setFlowError(null);
        }}
        title="Sign in with an API key"
        confirmLabel="Save"
        confirmDisabled={apiKey.trim() === ""}
        busy={busy}
        onConfirm={() => void submitKey()}
      >
        <p>Billed per token rather than against a plan.</p>
        <Field
          className="mt-4"
          label="API key"
          htmlFor="codex-api-key"
          error={flowError}
        >
          <Input
            id="codex-api-key"
            type="password"
            value={apiKey}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setApiKey(e.target.value)}
          />
        </Field>
      </Sheet>

      <Sheet
        open={confirmOut}
        onDismiss={() => setConfirmOut(false)}
        title="Sign out of Codex?"
        confirmLabel="Sign out"
        confirmVariant="danger"
        busy={busy}
        onConfirm={() => void out()}
      >
        <p>
          The stored credential is removed from this container. This does not
          end your session on this page.
        </p>
      </Sheet>
    </EnvRow>
  );
}

/**
 * The local provider: a model behind an Anthropic-compatible API on a machine
 * the operator runs, for runs started with the "Local model" provider.
 *
 * Signing in is a probe and a save: the server asks the endpoint for one token
 * the way a work cycle will, and keeps nothing it could not get an answer from.
 * The token is sent once and never read back — the row says whether there is
 * one, not what it is.
 */
function LocalModelAccount() {
  const [state, setState] = useState<LocalProviderDTO | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [confirmOut, setConfirmOut] = useState(false);
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [token, setToken] = useState("");
  const [contextTokens, setContextTokens] = useState("");
  const [busy, setBusy] = useState(false);
  const [flowError, setFlowError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await jsonRequest<LocalProviderDTO>("/api/local-provider");
    if (!res.ok) {
      setLoadError(actionFailureMessage(res, "Could not read the local model sign-in."));
      return;
    }
    setLoadError(null);
    setState(res.data);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function begin() {
    // Prefilled from the current sign-in so changing the model is one field,
    // but never the token, which the page does not have.
    setBaseUrl(state?.baseUrl ?? "");
    setModel(state?.model ?? "");
    setContextTokens(state?.contextTokens?.toString() ?? "");
    setToken("");
    setFlowError(null);
    setOpen(true);
  }

  async function submit() {
    setBusy(true);
    setFlowError(null);
    const res = await jsonRequest<LocalProviderDTO>("/api/local-provider", {
      method: "POST",
      body: { baseUrl, model, token, contextTokens },
    });
    setBusy(false);
    if (!res.ok) {
      setFlowError(actionFailureMessage(res, "That endpoint was not accepted."));
      return;
    }
    setToken("");
    setOpen(false);
    setState(res.data);
  }

  async function out() {
    setBusy(true);
    const res = await jsonRequest<LocalProviderDTO>("/api/local-provider", {
      method: "DELETE",
    });
    setBusy(false);
    setConfirmOut(false);
    if (!res.ok) {
      setLoadError(actionFailureMessage(res, "Could not sign out."));
      return;
    }
    setState(res.data);
  }

  return (
    <EnvRow label="Local model">
      {state === null && loadError === null ? (
        <span>reading…</span>
      ) : loadError ? (
        <>
          <Badge tone="danger">unavailable</Badge> <span>{loadError}</span>{" "}
          <Button variant="secondary" onClick={() => void load()}>
            Retry
          </Button>
        </>
      ) : state?.signedIn ? (
        <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1.5">
          <Badge tone="ok">signed in</Badge>
          {/* The pair `EnvRow`'s `<dd>` states, and not `break-all`: this span
              is a URL inside prose, and `break-all` broke "window" mid-word.
              Stated here rather than left to inherit because the span's own
              rule is what overrode the cell's last time. */}
          <span className="mono [word-break:normal] [overflow-wrap:anywhere]">
            {state.model} · {state.baseUrl}
            {state.contextTokens !== null
              ? ` · ${state.contextTokens.toLocaleString("en-US")}-token window`
              : ""}
            {state.hasToken ? " · token set" : ""}
          </span>
          <Button variant="secondary" onClick={begin}>
            Change
          </Button>
          <Button variant="secondary" onClick={() => setConfirmOut(true)}>
            Sign out
          </Button>
        </span>
      ) : (
        <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1.5">
          {/* Neutral for Codex's reason: nothing needs a local model, so not
              having one is an ordinary state rather than a fault. */}
          <Badge tone="neutral">signed out</Badge>
          <Button variant="secondary" onClick={begin}>
            Sign in
          </Button>
        </span>
      )}

      {/* Inside the row for `ClaudeAccount`'s reason: `EnvRow` renders a `<dd>`. */}
      <Sheet
        open={open}
        onDismiss={() => {
          setOpen(false);
          setToken("");
          setFlowError(null);
        }}
        title="Sign in to a local model"
        confirmLabel="Check and save"
        confirmDisabled={baseUrl.trim() === "" || model.trim() === ""}
        busy={busy}
        onConfirm={() => void submit()}
      >
        <p>
          Any server that speaks the Anthropic Messages API. Runs you start with
          the Local model provider send their work cycles here instead of to
          Anthropic, and their branches cannot land until a
          frontier model&rsquo;s review approves them.
        </p>
        <p className="mt-2 text-ink-faint">
          This app runs in a container, so <span className="mono">localhost</span>{" "}
          is the container itself. Use the machine&rsquo;s LAN address, or{" "}
          <span className="mono">host.docker.internal</span> for this host. Saving
          sends it one short request, which may take a minute while the model
          loads.
        </p>
        <Field className="mt-4" label="Base URL" htmlFor="local-base-url">
          <Input
            id="local-base-url"
            type="url"
            value={baseUrl}
            placeholder="http://192.168.0.190:1234"
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setBaseUrl(e.target.value)}
          />
        </Field>
        <Field className="mt-3" label="Model" htmlFor="local-model">
          <Input
            id="local-model"
            type="text"
            value={model}
            placeholder="the id your server lists"
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setModel(e.target.value)}
          />
        </Field>
        <Field
          className="mt-3"
          label="Context window (optional)"
          htmlFor="local-context"
          hint="Your server's context length; blank leaves Claude Code assuming 200,000, which a smaller window never reaches"
        >
          <Input
            id="local-context"
            type="number"
            min={65536}
            className="tabular-nums"
            unit="tokens"
            value={contextTokens}
            placeholder="131072"
            onChange={(e) => setContextTokens(e.target.value)}
          />
        </Field>
        <Field
          className="mt-3"
          label="Token (optional)"
          htmlFor="local-token"
          error={flowError}
        >
          <Input
            id="local-token"
            type="password"
            value={token}
            placeholder={state?.hasToken ? "leave blank to send none" : ""}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setToken(e.target.value)}
          />
        </Field>
      </Sheet>

      <Sheet
        open={confirmOut}
        onDismiss={() => setConfirmOut(false)}
        title="Sign out of the local model?"
        confirmLabel="Sign out"
        confirmVariant="danger"
        busy={busy}
        onConfirm={() => void out()}
      >
        <p>
          Every local-model run&rsquo;s next work cycle will be refused until you
          sign in again.
        </p>
      </Sheet>
    </EnvRow>
  );
}

/**
 * What confines a tool call, in the manner of the two rows above it: presence
 * rather than content, and the one fact that changes what an agent can reach.
 *
 * Four readings and not a switch, because two of them are the ways a sandbox
 * lies about itself. `empty` is the loudest of the four and is the only one
 * drawn as a fault: a policy switched on that names nothing runs every command
 * unwrapped, so it is an install that believes it is confined and is not.
 * `unknown` is a policy file this app could not read, and it is deliberately
 * neutral rather than reassuring — the same call the meters make against a
 * window with no figure in it, where a confident zero is the failure.
 *
 * The sentence is the server's, not this page's. It is the same one the boot
 * line prints, and a second copy written here is a second thing to keep honest.
 *
 * `failureNote` is the second sentence and the reason this row is not a switch
 * either: a policy can be `on`, correct and unreachable at the same time, and
 * for three weeks this install was exactly that — bubblewrap exiting before it
 * execed anything, 714 tool calls that did nothing, and a row here that said
 * `on` because the file it reads did say so. The note is drawn whenever the
 * detector has fired in the last day and it moves the badge to `warn`, because
 * an operator who reads one word off this row has to read the word that is
 * true *today*. `danger` stays reserved for `empty`, which is the state where
 * commands really do run unwrapped; a sandbox that stops work is expensive but
 * it is not that. The words are the server's for the reason above.
 */
function SandboxRow({ sandbox }: { sandbox: unknown }) {
  const read =
    typeof sandbox === "object" && sandbox !== null
      ? (sandbox as Partial<SandboxDTO>)
      : null;
  // A payload with no sandbox key at all is a server older than this row, and
  // saying nothing beats inventing a reading for it.
  if (!read?.state) return null;

  const state = read.state;
  const TONE: Record<SandboxStateDTO, BadgeTone> = {
    none: "warn",
    on: "ok",
    empty: "danger",
    unknown: "neutral",
  };
  const WORD: Record<SandboxStateDTO, string> = {
    none: "none",
    on: "on",
    empty: "enabled but empty",
    unknown: "unknown",
  };

  const failureNote = typeof read.failureNote === "string" ? read.failureNote : null;

  return (
    <EnvRow label="Sandbox">
      <Badge tone={failureNote ? "warn" : TONE[state]}>{WORD[state]}</Badge>{" "}
      <span>{read.detail}</span>
      {failureNote ? (
        // Its own block rather than another clause on the sentence above: the
        // two disagree, and an operator has to be able to see that they do.
        <span className="mt-1 block text-warn">{failureNote}</span>
      ) : null}
    </EnvRow>
  );
}

function EnvRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    // The pair stacks below the breakpoint. 96px of label off a 358px pane
    // leaves the value 254px, which is where the two account rows put each of
    // their buttons on a line of its own and a mount path came out four lines
    // deep; the label above buys the value the whole pane. The 2px gap is
    // narrower than the 6px between rows, so a stacked pair still reads as one.
    <div className="flex max-md:flex-col gap-2 max-md:gap-0.5">
      <dt className="w-24 max-md:w-auto shrink-0 text-ink-faint">{label}</dt>
      {/* `overflow-wrap: anywhere` and neither `break-all` nor `break-words`.
          These values are operator paths, and a path is one unbreakable token,
          so the cell has to be able to break inside one. `break-word` does not
          do it where it counts: it lets a box break such a token only once it
          already has a width, and leaves the *min-content* contribution at the
          whole string, so the grid column above still sized itself to the path
          and the pair measured 433px in a 358px `dl` (against a `DATA_DIR`
          under `/private/var/…`; the container's own `/data` is short enough
          to have hidden it). `break-all` fixed that and broke the other half
          of the cell: the status prose that shares it ("a sandbox that cannot
          start stops the CLI") wrapped at whatever character fit, mid-word,
          because it breaks every line at the last character that fits.
          `anywhere` counts in min-content like `break-all` does, but a break
          inside a token is taken only when the token cannot fit a line of its
          own; `word-break: normal` hands prose its word boundaries back. */}
      <dd className="min-w-0 text-ink-muted [word-break:normal] [overflow-wrap:anywhere]">
        {children}
      </dd>
    </div>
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
  const [cal, setCal] = useState<CalibrateResponse | null>(null);
  const [calBusy, setCalBusy] = useState(false);
  const [calError, setCalError] = useState<string | null>(null);
  /** Non-null only while the globs field is being edited. */
  const [copyGlobsText, setCopyGlobsText] = useState<string | null>(null);
  const [verifyToolsText, setVerifyToolsText] = useState<string | null>(null);
  /** The same, for the per-repository overrides beneath it. */
  const [copyGlobsByRepoText, setCopyGlobsByRepoText] = useState<string | null>(null);
  const [verifyByRepoText, setVerifyByRepoText] = useState<string | null>(null);
  // The registry, and the definitions this app did not write. Both are needed
  // for one row: the picker offers the first, and the sentence beside it has to
  // declare the second, because `--agents` merges with what the CLI finds on
  // disk rather than replacing it and `--agent` resolves against the merged
  // set — so the registry is a part of what is in play and never the whole of
  // it, whichever of them a run is started as.
  const [agents, setAgents] = useState<AgentDTO[]>([]);
  const [ambientAgents, setAmbientAgents] = useState<AmbientAgentDTO[]>([]);
  const [agentsLoaded, setAgentsLoaded] = useState(false);
  // What the append-only stores currently hold. Its own read because it walks
  // directories, and its own failure state because a missing figure must read
  // as "not measured" rather than as a store with nothing in it.
  const [storage, setStorage] = useState<StorageReportDTO | null>(null);
  const [storageError, setStorageError] = useState<string | null>(null);
  // Plugins are not part of the settings form: they are switched on one at a
  // time against their own route, so nothing here goes through `patch()` and
  // Save never touches them. See `PluginDTO` for why that separation exists.
  const [plugins, setPlugins] = useState<PluginsReportDTO | null>(null);
  const [pluginsError, setPluginsError] = useState<string | null>(null);
  const [pluginBusy, setPluginBusy] = useState<string | null>(null);
  // The vault scan, on its own read for `storage`'s reason: it walks a
  // directory tree, and a figure that could not be measured has to read as
  // absent rather than as zero.
  // A reading rather than a setting: nothing on this page writes it, so it goes
  // through its own route and Save never touches it.
  const [tools, setTools] = useState<ToolInventoryDTO | null>(null);
  const [toolsError, setToolsError] = useState<string | null>(null);
  const [knowledge, setKnowledge] = useState<KnowledgeStatusDTO | null>(null);
  const [knowledgeError, setKnowledgeError] = useState<string | null>(null);
  // The vault skill is a switch of the plugins' kind rather than a settings
  // field: its own row on its own route, saved as it is pressed. Its error is
  // separate from `knowledgeError` because they are two different failures —
  // one is a vault that could not be read, the other a switch that was refused.
  const [skillBusy, setSkillBusy] = useState(false);
  const [skillError, setSkillError] = useState<string | null>(null);

  /** The id being typed into the model list's Add box, before it is a row. */
  const [modelDraft, setModelDraft] = useState("");
  // What model discovery last did. A reading on its own route rather than a
  // setting: nothing on this form writes it, and Save never touches it.
  const [discovery, setDiscovery] = useState<ModelDiscoveryDTO | null>(null);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [discoveryBusy, setDiscoveryBusy] = useState(false);
  // The Codex list's twins of the three above and of `modelDraft`.
  const [codexModelDraft, setCodexModelDraft] = useState("");
  const [codexDiscovery, setCodexDiscovery] = useState<CodexModelDiscoveryDTO | null>(null);
  const [codexDiscoveryError, setCodexDiscoveryError] = useState<string | null>(null);
  const [codexDiscoveryBusy, setCodexDiscoveryBusy] = useState(false);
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

  const loadPlugins = useCallback(async () => {
    const res = await jsonRequest<PluginsReportDTO>("/api/plugins");
    if (!res.ok) {
      setPluginsError(actionFailureMessage(res, "The plugin list could not be read."));
      return;
    }
    setPluginsError(null);
    setPlugins(res.data);
  }, []);

  useEffect(() => {
    void loadPlugins();
  }, [loadPlugins]);

  const togglePlugin = useCallback(
    async (dir: string, enabled: boolean) => {
      setPluginBusy(dir);
      const res = await jsonRequest<PluginsReportDTO>("/api/plugins", {
        method: "POST",
        body: { path: dir, enabled },
      });
      setPluginBusy(null);
      if (!res.ok) {
        // The refusal names the directory, so it is shown rather than folded
        // into a generic failure: "outside a workspace mount" and "no
        // plugin.json" are two different things for the operator to fix.
        setPluginsError(
          actionFailureMessage(res, `${enabled ? "Enabling" : "Disabling"} the plugin failed.`),
        );
        return;
      }
      setPluginsError(null);
      // Answered with the whole list rather than the one row, so a second tab's
      // change shows up here on the next press instead of being overwritten.
      setPlugins(res.data);
    },
    [],
  );

  /**
   * Read once and never polled.
   *
   * A poll here would be polling for an event that cannot happen: both boot-time
   * installers run before the server is `exec`ed, so nothing can install a tool
   * while this page is open, and the one half that does move — how often a
   * command has been invoked — sits behind a sixty-second cache a poll would
   * mostly re-serve. The stack requests on the same answer can arrive while it
   * is open, and are still not polled: the run that asked is parked and spends
   * nothing until somebody answers, and its own page already polls the request.
   * A Decline re-reads.
   */
  const loadTools = useCallback(async () => {
    const res = await jsonRequest<ToolInventoryDTO>("/api/tools");
    if (!res.ok) {
      setToolsError(actionFailureMessage(res, "The tool inventory could not be read."));
      return;
    }
    setToolsError(null);
    setTools(res.data);
  }, []);

  useEffect(() => {
    void loadTools();
  }, [loadTools]);

  const loadKnowledge = useCallback(async () => {
    const res = await jsonRequest<KnowledgeStatusDTO>("/api/knowledge/status");
    if (!res.ok) {
      setKnowledgeError(actionFailureMessage(res, "The knowledge base could not be read."));
      return;
    }
    setKnowledgeError(null);
    setKnowledge(res.data);
  }, []);

  useEffect(() => {
    void loadKnowledge();
  }, [loadKnowledge]);

  const loadDiscovery = useCallback(async () => {
    const res = await jsonRequest<ModelDiscoveryDTO>("/api/models/discovery");
    if (!res.ok) {
      setDiscoveryError(actionFailureMessage(res, "Model discovery's status could not be read."));
      return;
    }
    setDiscoveryError(null);
    setDiscovery(res.data);
  }, []);

  useEffect(() => {
    void loadDiscovery();
  }, [loadDiscovery]);

  const loadCodexDiscovery = useCallback(async () => {
    const res = await jsonRequest<CodexModelDiscoveryDTO>("/api/models/codex-discovery");
    if (!res.ok) {
      setCodexDiscoveryError(
        actionFailureMessage(res, "Codex model discovery's status could not be read."),
      );
      return;
    }
    setCodexDiscoveryError(null);
    setCodexDiscovery(res.data);
  }, []);

  useEffect(() => {
    void loadCodexDiscovery();
  }, [loadCodexDiscovery]);

  const toggleSkill = useCallback(async (enabled: boolean) => {
    setSkillBusy(true);
    const res = await jsonRequest<{ skillEnabled: boolean }>("/api/knowledge/skill", {
      method: "POST",
      body: { enabled },
    });
    setSkillBusy(false);
    if (!res.ok) {
      setSkillError(
        actionFailureMessage(res, `${enabled ? "Enabling" : "Disabling"} the skill failed.`),
      );
      return;
    }
    setSkillError(null);
    // Patched in place rather than by reloading the status, which would walk
    // the whole vault again to answer a question about one boolean.
    setKnowledge((prev) => (prev ? { ...prev, skillEnabled: res.data.skillEnabled } : prev));
  }, []);

  useEffect(() => {
    fetch("/api/storage", { cache: "no-store" })
      .then(async (r) => {
        if (!r.ok) throw new Error(`the server answered ${r.status}`);
        setStorage((await r.json()) as StorageReportDTO);
      })
      .catch((err: unknown) =>
        setStorageError(err instanceof Error ? err.message : String(err)),
      );
  }, []);

  useEffect(() => {
    // A failed read leaves the picker holding only the stored value, which is
    // what `agentsLoaded` guards: without it a list that never arrived would
    // report the saved default as an agent that no longer exists.
    fetch("/api/agents", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        setAgents(d.agents ?? []);
        setAmbientAgents(d.ambient ?? []);
        setAgentsLoaded(true);
      })
      .catch(() => void 0);
  }, []);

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

  // Blank is off rather than broken, so an empty field says nothing; anything
  // the gate's own parser refuses is said here, in the parser's words.
  const landVerifyParse = useMemo(() => {
    const raw = effective?.landVerifyCommand ?? "";
    if (!raw.trim()) return null;
    const parse = parseVerifyCommand(raw);
    return parse.ok ? null : parse.reason;
  }, [effective]);

  // The same, per folder, so a line the gate would refuse is named while it is
  // being typed and not when a finished branch is waiting on it.
  const landVerifyByRepoRefusals = useMemo(() => {
    const out: string[] = [];
    for (const [folder, command] of Object.entries(effective?.landVerifyCommandByRepo ?? {})) {
      const parse = parseVerifyCommand(command);
      if (!parse.ok) out.push(`${folder}: ${parse.reason}`);
    }
    return out;
  }, [effective]);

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

  async function calibrate() {
    setCalBusy(true);
    setCalError(null);
    try {
      const res = await fetch("/api/calibrate", { cache: "no-store" });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json) {
        setCalError(`The scan failed — the server answered ${res.status}.`);
        return;
      }
      setCal(json);
    } catch (err) {
      setCalError(
        `The scan failed — ${err instanceof Error ? err.message : String(err)}.`,
      );
    } finally {
      setCalBusy(false);
    }
  }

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

  const numOrEmpty = (v: number | null) => (v === null ? "" : String(v));
  const isEdited = (p: string) => changed.has(p);

  // Bound once per render rather than read through `effective` inside the
  // handler below, which TypeScript will not narrow across a closure.
  const catalogue = effective.modelCatalogue;
  const enabledModels = catalogue.filter((e) => e.enabled);

  /**
   * Add a typed id to the list, enabled, and clear the box.
   *
   * Nothing is stored until Save, like every other control on this page — so a
   * duplicate is silently the row that is already there rather than an error to
   * dismiss, and the label is the id itself because that is the only true thing
   * known about a model this build has never heard of.
   */
  function addModel() {
    const id = modelDraft.trim();
    if (!id) return;
    setModelDraft("");
    if (catalogue.some((e) => e.id === id)) return;
    patch({ modelCatalogue: [...catalogue, { id, label: id, enabled: true }] });
  }

  const codexCatalogue = effective.codexModelCatalogue;
  const enabledCodexModels = codexCatalogue.filter((e) => e.enabled);

  /** `addModel` for the Codex list. */
  function addCodexModel() {
    const id = codexModelDraft.trim();
    if (!id) return;
    setCodexModelDraft("");
    if (codexCatalogue.some((e) => e.id === id)) return;
    patch({ codexModelCatalogue: [...codexCatalogue, { id, label: id, enabled: true }] });
  }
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
  const guards = effective.chatDefaultGuards;
  const patchGuards = (p: Partial<RunGuardsDTO>) =>
    patch({ chatDefaultGuards: { ...guards, ...p } });
  const patchGuardBudget = (p: Partial<BudgetPolicyDTO>) =>
    patchGuards({ budget: { ...guards.budget, ...p } });
  const workspaceMounts = Array.isArray(env.workspaceMounts)
    ? (env.workspaceMounts as Array<{ id: string; label: string; path: string }>)
    : [];

  const modeNote = permissionNote(guards.permissionMode, guards.isolate);

  const applySuggestion = () => {
    if (!cal?.suggestion) return;
    patch({
      sessionCostLimit: cal.suggestion.sessionCostLimit,
      weeklyCostLimit: cal.suggestion.weeklyCostLimit,
      sessionTokenLimit: cal.suggestion.sessionTokenLimit,
      weeklyTokenLimit: cal.suggestion.weeklyTokenLimit,
    });
  };

  const evidence = cal?.evidence ?? {};
  const ev = (k: string): number | null =>
    typeof evidence[k] === "number" ? evidence[k] : null;
  const evCount = (k: string, unit: string) => {
    const n = ev(k);
    return n === null ? "—" : `${n} ${unit}`;
  };

  return (
    <>
      <h1 className="mb-2 text-xl font-semibold tracking-tight">Settings</h1>

      {/* Presence, never content: the API answers with booleans for the admin
          key and the GitHub token, and nothing here asks for the values.

          The measure is stated per *column* rather than for the box: 70ch is
          one readable line, and at `sm` this is two columns each carrying a
          96px label beside its value, so the same figure left 152px for the
          value and broke "the API / account page stays / empty" over three
          lines with 1700px of empty pane beside it. */}
      <dl className="mb-5 grid max-w-[70ch] gap-x-8 gap-y-1.5 text-xs sm:max-w-[104ch] sm:grid-cols-2">
        <EnvRow label="Transcripts">
          <span className="mono">{String(env.claudeHome ?? "—")}</span>
        </EnvRow>
        <EnvRow label="Workspaces">
          {workspaceMounts.length === 0 ? (
            <span className="mono">{String(env.workspaceRoot ?? "—")}</span>
          ) : (
            workspaceMounts.map((m, i) => (
              <span key={m.id}>
                {i > 0 && <span aria-hidden> · </span>}
                {m.label} <span className="mono">{m.path}</span>
              </span>
            ))
          )}
        </EnvRow>
        <EnvRow label="Admin key">
          {env.adminKeyConfigured ? (
            <Badge tone="ok">configured</Badge>
          ) : (
            <>
              <Badge>not set</Badge>{" "}
              <span>the API account page stays empty</span>
            </>
          )}
        </EnvRow>
        <EnvRow label="GitHub token">
          {env.githubTokenConfigured ? (
            <>
              <Badge tone="ok">configured</Badge>{" "}
              {/* How wide it is, which is the fact that changes with the number
                  of repositories: one install-wide token authenticates an
                  unattended agent against every repository it reaches, not
                  only the one it was started in. */}
              <span>{githubScopeNote(env.githubTokens)}</span>
            </>
          ) : (
            <>
              <Badge tone="warn">not set</Badge>{" "}
              <span>runs cannot push or use gh</span>
            </>
          )}
        </EnvRow>
        <SandboxRow sandbox={env.sandbox} />
        <EnvRow label="Sign-in">
          {env.authEnabled ? (
            <SignOut sessions={Number(env.activeSessions ?? 0)} />
          ) : (
            <>
              <Badge tone="danger">no token</Badge>{" "}
              <span>every route is open</span>
            </>
          )}
        </EnvRow>
        <ClaudeAccount />
        <CodexAccount />
        <LocalModelAccount />
        <FailedSignIns summary={env.signIn} />
      </dl>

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

      <Section
        id="limits"
        lead
        title="Subscription limits"
      >
        <ListGroup className="mb-4">
          <SettingRow
            htmlFor="planusage"
            edited={isEdited("planUsageFromApi")}
            label="Read plan usage from Anthropic"
            description={
              <>
                The account-wide figure Claude Code&rsquo;s{" "}
                <span className="mono">/usage</span> shows, read with the credential the CLI already keeps here; the
                only percentage on the dashboard that is measured rather than
                estimated
              </>
            }
          >
            <Switch
              id="planusage"
              checked={effective.planUsageFromApi}
              onChange={(v) => patch({ planUsageFromApi: v })}
            />
          </SettingRow>

          <SettingRow
            htmlFor="side"
            edited={isEdited("includeSidechains")}
            label="Count sub-agent turns in usage totals"
            description="Sub-agent turns bill normally, so excluding them understates the dashboard meters and the scan below"
          >
            <Switch
              id="side"
              checked={effective.includeSidechains}
              onChange={(v) => patch({ includeSidechains: v })}
            />
          </SettingRow>
        </ListGroup>

        {/* Permanently on screen, so the tint rather than full alarm strength —
            a standing banner drawn as loudly as a conditional one is a banner
            the eye learns to skip, and it takes the real warnings with it. */}
        <Notice tone="warn" quiet>
          Anthropic publishes no numeric value for a Pro/Max limit, so anything
          you enter below is an <strong>estimate</strong>. It is what the meters
          and guards fall back to when the reading above is off or unavailable.
        </Notice>

        <ListGroup
          label="Cost ceilings"
          footnote={
            <>
              Blank leaves that meter hatched, and refuses any guard written as
              a fraction of it
            </>
          }
        >
          <SettingRow
            htmlFor="sessc"
            edited={isEdited("sessionCostLimit")}
            label="5-hour ceiling"
          >
            {/* The width is on a wrapper, never on the control: `Input` already
                states `w-full`, and two width utilities on one element resolve
                by stylesheet order rather than class order.

                One width and no `max-md:` beside it. Every narrow field on this
                page used to carry a `max-md:w-40` that was a stacking rule
                rather than a size — 160px was the first step past the width at
                which `ListRow` would send the control to a line of its own.
                `ListRow` now takes a 176px floor for any row carrying a
                description, so a field this size wraps on its own account and
                a width here is only a width again. */}
            <div className="w-36">
              <Input
                id="sessc"
                type="number"
                min={0}
                step="0.5"
                className="tabular-nums"
                unit="USD"
                placeholder="No ceiling"
                value={numOrEmpty(effective.sessionCostLimit)}
                onChange={(e) =>
                  patch({
                    sessionCostLimit: e.target.value
                      ? Number(e.target.value)
                      : null,
                  })
                }
              />
            </div>
          </SettingRow>

          <SettingRow
            htmlFor="wkc"
            edited={isEdited("weeklyCostLimit")}
            label="Weekly ceiling"
          >
            <div className="w-36">
              <Input
                id="wkc"
                type="number"
                min={0}
                step="1"
                className="tabular-nums"
                unit="USD"
                placeholder="No ceiling"
                value={numOrEmpty(effective.weeklyCostLimit)}
                onChange={(e) =>
                  patch({
                    weeklyCostLimit: e.target.value
                      ? Number(e.target.value)
                      : null,
                  })
                }
              />
            </div>
          </SettingRow>

          <SettingRow
            htmlFor="head"
            edited={isEdited("reservedHeadroomFraction")}
            label="Reserved headroom"
            description={
              <>
                {effective.planUsageFromApi
                  ? "Applies to the estimated ceilings only; the reading above already counts Cowork, Desktop and the web app"
                  : "Cowork, Desktop and the web app share your limits but write no transcripts here; this shrinks every ceiling so guards trip early"}
                {effectiveCeilings(
                  effective.reservedHeadroomFraction,
                  effective.sessionCostLimit,
                  effective.weeklyCostLimit,
                ).map((c, i) => (
                  <span key={c.label}>
                    {i === 0 ? " · effective " : ", "}
                    {c.label} ceiling{" "}
                    <strong className="text-ink tabular-nums">
                      {fmtUSD(c.effective)}
                    </strong>{" "}
                    <span className="tabular-nums">of {fmtUSD(c.raw)}</span>
                  </span>
                ))}
              </>
            }
          >
            <div className="w-28">
              <Input
                id="head"
                type="number"
                min={0}
                max={95}
                className="tabular-nums"
                unit="%"
                placeholder="None"
                value={
                  effective.reservedHeadroomFraction === null
                    ? ""
                    : String(
                        Math.round(effective.reservedHeadroomFraction * 100),
                      )
                }
                onChange={(e) =>
                  patch({
                    reservedHeadroomFraction: e.target.value
                      ? Math.min(Number(e.target.value) / 100, 0.95)
                      : null,
                  })
                }
              />
            </div>
          </SettingRow>
        </ListGroup>

        {/* On screen rather than behind the disclosure this used to be: the two
            fields are what a scan writes into, and an unsaved edit the operator
            cannot see is worse than one they did not ask for. */}
        <ListGroup
          className="mt-4"
          label="Raw-token ceilings"
          footnote="Used only while the matching cost ceiling above is blank"
        >
          <SettingRow
            htmlFor="sess"
            edited={isEdited("sessionTokenLimit")}
            // The group label was the only thing telling these two apart from
            // the cost ceilings above, and a group label is not on screen from
            // inside the field it names.
            label="5-hour token ceiling"
          >
            <div className="w-40">
              <Input
                id="sess"
                type="number"
                min={0}
                className="tabular-nums"
                unit="tokens"
                placeholder="Unused"
                value={numOrEmpty(effective.sessionTokenLimit)}
                onChange={(e) =>
                  patch({
                    sessionTokenLimit: e.target.value
                      ? Number(e.target.value)
                      : null,
                  })
                }
              />
            </div>
          </SettingRow>

          <SettingRow
            htmlFor="wk"
            edited={isEdited("weeklyTokenLimit")}
            label="Weekly token ceiling"
          >
            <div className="w-40">
              <Input
                id="wk"
                type="number"
                min={0}
                className="tabular-nums"
                unit="tokens"
                placeholder="Unused"
                value={numOrEmpty(effective.weeklyTokenLimit)}
                onChange={(e) =>
                  patch({
                    weeklyTokenLimit: e.target.value
                      ? Number(e.target.value)
                      : null,
                  })
                }
              />
            </div>
          </SettingRow>
        </ListGroup>

        {/* Folded: three hand-corrections for a boundary that could not be
            observed, typed once if ever. The group's own label is gone rather
            than repeated under a summary that is the same three words — the
            summary is where that label now is. */}
        <Disclosure
          className="mt-4"
          summaryClassName={`relative ${FOLD_SUMMARY}`}
          summary={
            <FoldSummary
              label="When a window turns over"
              edited={anyEdited(WINDOW_TURNOVER_KEYS)}
            />
          }
          count={movedCount(WINDOW_TURNOVER_KEYS)}
          defaultOpen={openAtLoad(WINDOW_TURNOVER_KEYS)}
        >
          <ListGroup className={FOLD_BODY}>
            <SettingRow
              htmlFor="anchor"
              edited={isEdited("weeklyAnchor")}
              label="Weekly reset"
              description="Rolling means the weekly total decays over days rather than resetting, so no run can wait it out"
            >
              <div className="w-52">
                <Select
                  id="anchor"
                  value={
                    effective.weeklyAnchor
                      ? String(effective.weeklyAnchor.weekday)
                      : ""
                  }
                  onChange={(e) =>
                    patch({
                      weeklyAnchor: e.target.value
                        ? {
                            weekday: Number(e.target.value),
                            hourUTC: effective.weeklyAnchor?.hourUTC ?? 0,
                          }
                        : null,
                    })
                  }
                >
                  <option value="">Rolling 7 days</option>
                  {WEEKDAYS.map((d, i) => (
                    <option key={d} value={i}>
                      Resets {d}
                    </option>
                  ))}
                </Select>
              </div>
              {effective.weeklyAnchor && (
                <div className="w-28">
                  <Input
                    type="number"
                    min={0}
                    max={23}
                    className="tabular-nums"
                    unit="UTC"
                    aria-label="Reset hour, UTC"
                    value={effective.weeklyAnchor.hourUTC}
                    onChange={(e) =>
                      patch({
                        weeklyAnchor: {
                          weekday: effective.weeklyAnchor!.weekday,
                          hourUTC: Number(e.target.value),
                        },
                      })
                    }
                  />
                </div>
              )}
            </SettingRow>

            <SettingRow
              htmlFor="sessreset"
              edited={isEdited("sessionResetOverrideAt")}
              label="5-hour window reset"
              description={
                <Toned
                  tone={
                    resetTooFarAhead
                      ? "danger"
                      : effective.sessionResetOverrideAt !== null &&
                          Date.now() < effective.sessionResetOverrideAt
                        ? "warn"
                        : "neutral"
                  }
                >
                  {resetTooFarAhead ? (
                    "No window can reset more than five hours from now — check the date"
                  ) : effective.planUsageFromApi ? (
                    "Ignored while the reading above is on: Anthropic's own reset time wins"
                  ) : effective.sessionResetOverrideAt === null ? (
                    "Only needed after a tier change, which restarts the window with no trace in any transcript"
                  ) : Date.now() < effective.sessionResetOverrideAt ? (
                    <>
                      In force until{" "}
                      {new Date(
                        effective.sessionResetOverrideAt,
                      ).toLocaleString()}{" "}
                      — work before it stays in history but leaves the current
                      window and the budget guard
                    </>
                  ) : (
                    <>
                      Expired: that window ended{" "}
                      {new Date(effective.sessionResetOverrideAt).toLocaleString()}
                      . Clear the field to drop the split
                    </>
                  )}
                </Toned>
              }
            >
              <div className="w-56">
                <Input
                  id="sessreset"
                  type="datetime-local"
                  className="tabular-nums"
                  aria-invalid={resetTooFarAhead || undefined}
                  value={toLocalInput(effective.sessionResetOverrideAt)}
                  onChange={(e) => {
                    const at = e.target.value
                      ? new Date(e.target.value).getTime()
                      : null;
                    patch({
                      sessionResetOverrideAt:
                        at !== null && Number.isFinite(at) ? at : null,
                    });
                  }}
                />
              </div>
            </SettingRow>
          </ListGroup>
        </Disclosure>

        {/* Folded as evidence rather than as settings: this holds a tool and
            what it found, and not one stored key — so it takes neither the
            open-by-default rule nor a count, which would be permanently 0 and
            say there is nothing behind it.

            The group keeps its own label, unlike the two folds that are
            settings: `Where a ceiling can come from` says something the
            summary does not, and deleting redundancy is not deleting a
            second fact. */}
        <Disclosure
          className="mt-4"
          summaryClassName={FOLD_SUMMARY}
          summary="Estimate a ceiling from your own history"
        >
          <ListGroup
            className={FOLD_BODY}
            label="Where a ceiling can come from"
            footnote="A 5-hour block that reached a figure without being cut off proves the ceiling is at least that"
          >
            <SettingRow
              label="Peak usage"
              description={
                calBusy
                  ? "Reading every transcript on this disk…"
                  : "Highest 5-hour block and 7-day window on this disk"
              }
            >
              <Button
                variant="secondary"
                onClick={() => void calibrate()}
                busy={calBusy}
              >
                Scan history
              </Button>
            </SettingRow>
          </ListGroup>

          {calError && (
            <Notice tone="danger" className="mt-3.5">
              {calError}
            </Notice>
          )}

          {cal && !cal.ok && (
            <Notice tone="warn" className="mt-3.5">
              {cal.reason}
            </Notice>
          )}

          {cal?.ok && cal.suggestion && (
            <div className="mt-3.5">
              {/* Stacked below the breakpoint, and the labels are the other
                  half of it: the two figures are both dollar amounts, so with
                  the column heads gone `Set now` and `Observed peak` are the
                  only thing telling them apart. The window is what the record
                  is identified by and carries no label. */}
              <TableWrap>
                <Table stack>
                  <THead>
                    <tr>
                      <Th>Ceiling</Th>
                      <Th num>Set now</Th>
                      <Th num>Observed peak</Th>
                    </tr>
                  </THead>
                  <TBody>
                    <Tr>
                      <Td>
                        5-hour
                        <div className="text-xs text-ink-faint">
                          {cal.suggestion.sessionTokenLimit === null
                            ? "no completed block"
                            : `${fmtTokens(cal.suggestion.sessionTokenLimit)} raw tokens`}
                        </div>
                      </Td>
                      <Td num label="Set now" className="mono">
                        {effective.sessionCostLimit === null
                          ? "—"
                          : fmtUSD(effective.sessionCostLimit)}
                      </Td>
                      <Td num label="Observed peak" className="mono">
                        {cal.suggestion.sessionCostLimit === null
                          ? "—"
                          : fmtUSD(cal.suggestion.sessionCostLimit)}
                      </Td>
                    </Tr>
                    <Tr>
                      <Td>
                        Weekly
                        <div className="text-xs text-ink-faint">
                          {cal.suggestion.weeklyTokenLimit === null
                            ? "no full week yet"
                            : `${fmtTokens(cal.suggestion.weeklyTokenLimit)} raw tokens`}
                        </div>
                      </Td>
                      <Td num label="Set now" className="mono">
                        {effective.weeklyCostLimit === null
                          ? "—"
                          : fmtUSD(effective.weeklyCostLimit)}
                      </Td>
                      <Td num label="Observed peak" className="mono">
                        {cal.suggestion.weeklyCostLimit === null
                          ? "—"
                          : fmtUSD(cal.suggestion.weeklyCostLimit)}
                      </Td>
                    </Tr>
                  </TBody>
                </Table>
              </TableWrap>

              <dl className="mt-3.5 grid max-w-[70ch] gap-x-8 gap-y-1.5 text-xs sm:max-w-[104ch] sm:grid-cols-2">
                <EnvRow label="History">
                  <span className="tabular-nums">
                    {evCount("historyDays", "days")}
                  </span>
                </EnvRow>
                <EnvRow label="Confidence">
                  <Badge
                    tone={
                      cal.confidence === "reasonable"
                        ? "ok"
                        : cal.confidence === "moderate"
                          ? "warn"
                          : "danger"
                    }
                  >
                    {cal.confidence ?? "unknown"}
                  </Badge>
                </EnvRow>
                <EnvRow label="5-hour blocks">
                  <span className="tabular-nums">
                    {evCount("closedBlocks", "completed")}
                  </span>
                  {ev("blockCostP50") !== null && ev("blockCostP95") !== null && (
                    <span className="tabular-nums">
                      {" "}
                      · median {fmtUSD(ev("blockCostP50") as number)}, 95th{" "}
                      {fmtUSD(ev("blockCostP95") as number)}
                    </span>
                  )}
                </EnvRow>
                <EnvRow label="7-day windows">
                  <span className="tabular-nums">
                    {evCount("weeklyWindowsSampled", "sampled")}
                  </span>
                </EnvRow>
              </dl>

              <Notice tone="warn" className="mt-3.5">
                {cal.caveat}
              </Notice>

              <Button variant="secondary" onClick={applySuggestion}>
                Copy peaks
              </Button>
              <Hint>
                Into the cost and token ceilings above; nothing is stored until
                you save
              </Hint>
            </div>
          )}
        </Disclosure>
      </Section>

      <Section
        id="runs"
        title="Runs"
      >
        <ListGroup>
          <SettingRow
            htmlFor="model"
            edited={isEdited("defaultModel")}
            label="Default model"
            description="Used when neither the run, its template nor its agent names one"
          >
            <div className="w-64">
              <Select
                id="model"
                value={effective.defaultModel ?? ""}
                onChange={(e) => patch({ defaultModel: e.target.value || null })}
              >
                <option value="">Claude Code&apos;s own default</option>
                {enabledModels.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.label}
                  </option>
                ))}
                {/* A default naming a model this install has since switched
                    off. Kept as an option rather than reverting the picker,
                    which would look like the setting had never been made — and
                    Save then refuses it by name. `defaultAgentId`'s rule, and
                    the same cost: until the picker is changed, this refuses any
                    settings edit, because one Save commits every field. */}
                {effective.defaultModel !== null &&
                  !enabledModels.some((e) => e.id === effective.defaultModel) && (
                    <option value={effective.defaultModel}>
                      {effective.defaultModel} — no longer enabled
                    </option>
                  )}
              </Select>
            </div>
          </SettingRow>

          {/* The Codex provider's own default, beside the Claude one and never
              a fallback for it: a Codex run that names no model gets this, then
              the Codex CLI's own. Over the Codex list only, which is what the
              CLI's `model/list` named. */}
          <SettingRow
            htmlFor="codexmodel"
            edited={isEdited("codexDefaultModel")}
            label="Default Codex model"
            description="Used when a Codex run names none"
          >
            <div className="w-64">
              <Select
                id="codexmodel"
                value={effective.codexDefaultModel ?? ""}
                onChange={(e) => patch({ codexDefaultModel: e.target.value || null })}
              >
                <option value="">
                  {codexDiscovery?.cliDefault
                    ? `Codex's own — ${codexDiscovery.cliDefault.label}`
                    : "Codex's own default"}
                </option>
                {enabledCodexModels.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.label}
                  </option>
                ))}
                {effective.codexDefaultModel !== null &&
                  !enabledCodexModels.some((e) => e.id === effective.codexDefaultModel) && (
                    <option value={effective.codexDefaultModel}>
                      {effective.codexDefaultModel} — no longer enabled
                    </option>
                  )}
              </Select>
            </div>
          </SettingRow>

          {/* Beside the Codex model because it is about Codex runs alone, and
              a widening: off, an `acceptEdits` Codex run's commands have no
              network at all, where a Claude run's do. */}
          <SettingRow
            edited={isEdited("codexNetworkAccess")}
            label="Network for Codex runs"
            description="Lets an accept-edits Codex run's commands reach the internet, to install packages or push. Plan and default stay offline"
          >
            <Switch
              checked={effective.codexNetworkAccess}
              onChange={(v) => patch({ codexNetworkAccess: v })}
              label="Network for Codex runs"
            />
          </SettingRow>

          <SettingRow
            htmlFor="codexeffort"
            edited={isEdited("codexRunEffort")}
            label="Codex reasoning effort"
            description="Every Codex work cycle runs at this level. A model that does not list it still runs"
          >
            <div className="w-56">
              <Select
                id="codexeffort"
                value={effective.codexRunEffort ?? ""}
                onChange={(e) =>
                  patch({
                    codexRunEffort: (e.target.value || null) as CodexEffortLevel | null,
                  })
                }
              >
                <option value="">Each model&apos;s own default</option>
                {CODEX_EFFORT_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </Select>
            </div>
          </SettingRow>

          {/* Beside the model and deliberately not among the guards below. An
              agent carries a description and a prompt — the registry refuses a
              tool list at the door and has no column for a permission mode — so
              this decides who a run *is* and never what it is allowed to do.
              Beside the model for a second reason since `--agent`: a saved
              agent's model is the session's, and `createRun` freezes it ahead
              of the field above, which it only fills in for a run whose agent
              names none. It is an id, so an operator who fixes their
              reviewer's prompt gets the fixed one on the next run. */}
          <SettingRow
            htmlFor="agent"
            edited={isEdited("defaultAgentId")}
            label="Default agent"
            description={describeAmbientAgents(ambientAgents)}
          >
            <div className="w-64">
              <Select
                id="agent"
                value={effective.defaultAgentId ?? ""}
                onChange={(e) =>
                  patch({ defaultAgentId: e.target.value || null })
                }
              >
                <option value="">No agent</option>
                {agents.map((a) => (
                  <option key={a.id} value={a.id} disabled={!a.usable}>
                    {a.name}
                    {a.usable ? "" : " — incomplete"}
                  </option>
                ))}
                {/* A default whose agent has been deleted since it was saved.
                    Kept as an option rather than silently reverting the picker
                    to "No agent", which would look like the setting had never
                    been made — and Save then refuses it by name. */}
                {agentsLoaded &&
                  effective.defaultAgentId !== null &&
                  !agents.some((a) => a.id === effective.defaultAgentId) && (
                    <option value={effective.defaultAgentId}>
                      Agent no longer in the registry
                    </option>
                  )}
              </Select>
            </div>
          </SettingRow>

          {/* Here and nowhere else: the new-run form, a template, an agent, a
              workflow node and a chat proposal have no effort field, so the
              orchestrator — which may pick a run's model and agent — cannot
              move it. */}
          <SettingRow
            htmlFor="effort"
            edited={isEdited("runEffort")}
            label="Reasoning effort"
            description="Every work cycle of every run starts at this level, and the orchestrator cannot change it. CLI default runs Opus 5.5 at medium whatever Claude Code's own settings file asks for"
          >
            <div className="w-48">
              <Select
                id="effort"
                value={effective.runEffort ?? ""}
                onChange={(e) =>
                  patch({
                    runEffort: (e.target.value || null) as EffortLevel | null,
                  })
                }
              >
                <option value="">CLI default</option>
                {EFFORT_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </Select>
            </div>
          </SettingRow>

          <SettingRow
            htmlFor="localeffort"
            edited={isEdited("localRunEffort")}
            label="Local model reasoning effort"
            description="Local-model work cycles run at this level instead of the one above"
          >
            <div className="w-48">
              <Select
                id="localeffort"
                value={effective.localRunEffort ?? ""}
                onChange={(e) =>
                  patch({
                    localRunEffort: (e.target.value || null) as EffortLevel | null,
                  })
                }
              >
                <option value="">CLI default</option>
                {EFFORT_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </Select>
            </div>
          </SettingRow>

          <SettingRow
            edited={isEdited("localAutoReview")}
            label="Review local model work when it ends"
            description="A local model's branch cannot land without a frontier review. Each review is billed"
          >
            <Switch
              checked={effective.localAutoReview}
              onChange={(v) => patch({ localAutoReview: v })}
              label="Review local model work when it ends"
            />
          </SettingRow>

          <SettingRow
            htmlFor="localfixrounds"
            edited={isEdited("localFixRounds")}
            label="Fix rounds per local branch"
            description="How often a rejected branch can be sent back. Each round is a local run and another review"
          >
            <div className="w-32">
              <Input
                id="localfixrounds"
                type="number"
                min={0}
                max={5}
                step={1}
                className="tabular-nums"
                unit="rounds"
                value={effective.localFixRounds}
                onChange={(e) => patch({ localFixRounds: Number(e.target.value || 0) })}
              />
            </div>
          </SettingRow>

          <SettingRow
            htmlFor="localautofixrounds"
            edited={isEdited("localAutoFixRounds")}
            label="Automatic fix rounds"
            description="Sent back without a press when a review rejects. The rest wait for you; blank is all of them"
          >
            <div className="w-32">
              <Input
                id="localautofixrounds"
                type="number"
                min={0}
                max={5}
                step={1}
                className="tabular-nums"
                unit="rounds"
                // Blank is null, which follows the total above
                // (`settings.localAutoFixRounds`), so the total shows through
                // as the placeholder rather than as a value that stops following.
                placeholder={String(effective.localFixRounds)}
                value={effective.localAutoFixRounds ?? ""}
                onChange={(e) =>
                  patch({ localAutoFixRounds: e.target.value === "" ? null : Number(e.target.value) })
                }
              />
            </div>
          </SettingRow>

          <SettingRow
            edited={isEdited("forwardSubAgentText")}
            label="Sub-agent output in the run log"
            description="Off, a delegation shows as silence until it returns. Sub-agent text is set apart and never becomes the run's report"
          >
            <Switch
              checked={effective.forwardSubAgentText}
              onChange={(v) => patch({ forwardSubAgentText: v })}
              label="Sub-agent output in the run log"
            />
          </SettingRow>

          <SettingRow
            edited={isEdited("defaultPermissionMode")}
            label="What a new run may do without asking"
            description="Does not reach the default guard set below"
          >
            <SegmentedControl
              options={PERMISSION_OPTIONS}
              value={effective.defaultPermissionMode}
              onChange={(v) => patch({ defaultPermissionMode: v })}
              label="What a new run may do without asking"
            />
          </SettingRow>

          <SettingRow
            htmlFor="conc"
            edited={isEdited("maxConcurrentRuns")}
            label="Runs at the same time"
            description="Each run has its own spending limit, so this multiplies the worst case: three runs at $5 can spend $15. Extra runs wait rather than being refused, and queued or parked runs do not count"
          >
            <div className="w-32">
              <Input
                id="conc"
                type="number"
                min={1}
                className="tabular-nums"
                unit="runs"
                placeholder="No limit"
                value={effective.maxConcurrentRuns ?? ""}
                onChange={(e) =>
                  patch({
                    maxConcurrentRuns: e.target.value
                      ? Number(e.target.value)
                      : null,
                  })
                }
              />
            </div>
          </SettingRow>

          <SettingRow
            htmlFor="conclocal"
            edited={isEdited("maxConcurrentLocalRuns")}
            label="Local model runs at the same time"
            description="Runs on the local model also take a slot above. Extra ones wait, and the Claude runs behind them still start"
          >
            <div className="w-32">
              <Input
                id="conclocal"
                type="number"
                min={1}
                className="tabular-nums"
                unit="runs"
                placeholder="No limit"
                value={effective.maxConcurrentLocalRuns ?? ""}
                onChange={(e) =>
                  patch({
                    maxConcurrentLocalRuns: e.target.value
                      ? Number(e.target.value)
                      : null,
                  })
                }
              />
            </div>
          </SettingRow>

          <SettingRow
            htmlFor="concassist"
            edited={isEdited("maxConcurrentAssists")}
            label="Other Claude processes at the same time"
            description="Reviews, merge-conflict resolutions, task completion checks, orchestrator chat turns and a workflow orchestrator block's deciding turn share this. All but the workflow block are refused while it is full; a workflow block waits for a slot"
          >
            <div className="w-32">
              <Input
                id="concassist"
                type="number"
                min={1}
                className="tabular-nums"
                unit="at once"
                placeholder="No limit"
                value={effective.maxConcurrentAssists ?? ""}
                onChange={(e) =>
                  patch({
                    maxConcurrentAssists: e.target.value
                      ? Number(e.target.value)
                      : null,
                  })
                }
              />
            </div>
          </SettingRow>
        </ListGroup>

        {/* Folded, because the shipped list is right for nearly everyone and
            what is behind it is thirty rows. It is *not* a fact any decision
            on this page is approved against — the picker above spells out
            what it offers — so folding it is the ordinary move rather than
            hiding something load-bearing.

            What this list is and is not: it decides which model ids may be
            typed, picked or proposed anywhere in this app, and nothing else.
            A model moves what a run costs, never what it may do, so there is
            no row here that touches a budget, a work-cycle limit, a
            permission mode or an isolation choice, and there must never be
            one. */}
        <Disclosure
          className="mb-3.5 last:mb-0"
          // `relative` so the rail is drawn against this line rather than
          // against whichever positioned ancestor sits further up the page.
          summaryClassName={`relative ${FOLD_SUMMARY}`}
          summary={
            <>
              <EditedRail on={isEdited("modelCatalogue")} />
              <SettingName
                label="Models this install may use"
                edited={isEdited("modelCatalogue")}
              />
            </>
          }
          count={movedCount(["modelCatalogue"])}
          defaultOpen={false}
        >
          <div className={`${FOLD_BODY} ${FLUSH}`}>
            <ModelDiscoveryPanel
              status={claudeDiscoveryView(discovery)}
              error={discoveryError}
              busy={discoveryBusy}
              catalogueEdited={catalogueEdited}
              catalogueEmpty={catalogue.length === 0}
              onCheck={() => void checkForModels()}
            />

            {/* Longer than the seven-row rule of thumb, and the length is the
                price table's rather than a choice: this is one list of one
                kind of thing, and splitting it by whether the switch is on
                would move a row every time somebody flipped one. */}
            <ListGroup label="Show on model pickers">
              {/* `ListRow` and not `SettingRow`: the fold's summary already
                  carries this setting's one searchable name, and thirty rows
                  each planting another would put every model id into the
                  field search and move the "n of m" count the header reads,
                  for one setting. The rail and the unsaved-edit suffix belong
                  to the summary for the same reason. */}
              {catalogue.map((entry) => (
                <ListRow
                  key={entry.id}
                  label={entry.label}
                  // Nothing when the two are the same string, which is every
                  // entry an operator typed: the id under the id is the shipped
                  // rows' second fact, not a second copy of their first.
                  // Unpriced is said here because discovery can add a model the
                  // price table has never heard of, enabled, and a run on it is
                  // charged the fallback rate — a fact this row is the first
                  // place anybody sees the model.
                  description={
                    entry.label === entry.id && isKnownModel(entry.id) ? undefined : (
                      <span className="inline-flex flex-wrap items-center gap-2">
                        {entry.label !== entry.id && (
                          <span className="mono">{entry.id}</span>
                        )}
                        {!isKnownModel(entry.id) && <Badge tone="warn">Unpriced</Badge>}
                      </span>
                    )
                  }
                >
                  <Switch
                    checked={entry.enabled}
                    // Disabled on the last one standing rather than refused
                    // at Save: the route refuses a list with nothing enabled,
                    // and a switch that flips and then loses the whole page's
                    // Save is a worse way to learn that than a switch that
                    // will not flip.
                    disabled={entry.enabled && enabledModels.length === 1}
                    onChange={(on) =>
                      patch({
                        modelCatalogue: catalogue.map((e) =>
                          e.id === entry.id ? { ...e, enabled: on } : e,
                        ),
                      })
                    }
                    label={entry.label}
                  />
                  {/* Only on a row this build did not seed. An id typed into
                      the box below and saved with a typo would otherwise be
                      on every picker for ever with no way to take it off,
                      where a seeded one is retired with the switch — which is
                      the difference: the seed comes back on the next release
                      and an operator's own entry never does. */}
                  {!SEEDED_MODEL_CATALOGUE.some((e) => e.id === entry.id) && (
                    <Button
                      variant="ghost"
                      size="compact"
                      onClick={() =>
                        patch({
                          modelCatalogue: catalogue.filter(
                            (e) => e.id !== entry.id,
                          ),
                        })
                      }
                    >
                      Remove
                    </Button>
                  )}
                </ListRow>
              ))}
            </ListGroup>

            <Field label="Add a model" htmlFor="model-add">
              <div className="flex flex-wrap items-start gap-2">
                <div className="w-64">
                  <Input
                    id="model-add"
                    type="text"
                    placeholder="claude-opus-6[1m]"
                    value={modelDraft}
                    onChange={(e) => setModelDraft(e.target.value)}
                  />
                </div>
                <Button variant="secondary" onClick={addModel}>
                  Add
                </Button>
              </div>
              <Hint>Exactly as the CLI takes it, square brackets included</Hint>
            </Field>
          </div>
        </Disclosure>

        {/* The Codex list, folded for the Claude list's reason. Every row has
            Remove: nothing here is seeded, and discovery offers an id once, so
            a removed model stays removed. No Unpriced badge either — no Codex
            model is priced, and every Codex run already reads its spend as
            unknown. */}
        <Disclosure
          className="mb-3.5 last:mb-0"
          summaryClassName={`relative ${FOLD_SUMMARY}`}
          summary={
            <>
              <EditedRail on={isEdited("codexModelCatalogue")} />
              <SettingName
                label="Codex models this install may use"
                edited={isEdited("codexModelCatalogue")}
              />
            </>
          }
          count={movedCount(["codexModelCatalogue"])}
          defaultOpen={false}
        >
          <div className={`${FOLD_BODY} ${FLUSH}`}>
            <ModelDiscoveryPanel
              status={codexDiscoveryView(codexDiscovery)}
              error={codexDiscoveryError}
              busy={codexDiscoveryBusy}
              catalogueEdited={codexCatalogueEdited}
              // Empty-and-stored is the operator's "no list"; empty and still
              // following the default only means nothing has been listed yet.
              catalogueEmpty={
                codexCatalogue.length === 0 && movedKeys.includes("codexModelCatalogue")
              }
              onCheck={() => void checkForCodexModels()}
            />

            {codexCatalogue.length > 0 ? (
              <ListGroup label="Show on Codex model pickers">
                {codexCatalogue.map((entry) => (
                  <ListRow
                    key={entry.id}
                    label={entry.label}
                    description={
                      entry.label === entry.id ? undefined : (
                        <span className="mono">{entry.id}</span>
                      )
                    }
                  >
                    <Switch
                      checked={entry.enabled}
                      disabled={entry.enabled && enabledCodexModels.length === 1}
                      onChange={(on) =>
                        patch({
                          codexModelCatalogue: codexCatalogue.map((e) =>
                            e.id === entry.id ? { ...e, enabled: on } : e,
                          ),
                        })
                      }
                      label={entry.label}
                    />
                    <Button
                      variant="ghost"
                      size="compact"
                      onClick={() =>
                        patch({
                          codexModelCatalogue: codexCatalogue.filter((e) => e.id !== entry.id),
                        })
                      }
                    >
                      Remove
                    </Button>
                  </ListRow>
                ))}
              </ListGroup>
            ) : (
              <Hint className="mb-3">
                No list yet, so a Codex run&rsquo;s model is free text
              </Hint>
            )}

            <Field label="Add a Codex model" htmlFor="codex-model-add">
              <div className="flex flex-wrap items-start gap-2">
                <div className="w-64">
                  <Input
                    id="codex-model-add"
                    type="text"
                    placeholder="gpt-6-astra"
                    value={codexModelDraft}
                    onChange={(e) => setCodexModelDraft(e.target.value)}
                  />
                </div>
                <Button variant="secondary" onClick={addCodexModel}>
                  Add
                </Button>
              </div>
              <Hint>Exactly as <span className="mono">codex exec -m</span> takes it</Hint>
            </Field>
          </div>
        </Disclosure>

        {/* Folded: four settings decided once per repository. The group's label
            is gone rather than repeated under a summary that is the same two
            words. */}
        <Disclosure
          className="mt-4"
          summaryClassName={`relative ${FOLD_SUMMARY}`}
          summary={
            <FoldSummary
              label="Isolated runs"
              edited={anyEdited(ISOLATED_RUN_KEYS)}
            />
          }
          count={movedCount(ISOLATED_RUN_KEYS)}
          defaultOpen={openAtLoad(ISOLATED_RUN_KEYS)}
        >
          <ListGroup className={FOLD_BODY}>
            <SettingRow
              htmlFor="copyglobs"
              edited={isEdited("isolationCopyGlobs")}
              label="Files copied into a new checkout"
              description={
                <>
                  Prefix a pattern with <span className="mono">!</span> to
                  exclude it, and write a path (
                  <span className="mono">apps/web/.env</span>) to reach one below
                  the repository root. Dependencies are not copied; the agent
                  installs them
                </>
              }
            >
              {/* Held as raw text while editing. Splitting on every keystroke
                  drops the separator the moment it is typed, which makes a
                  second pattern impossible to enter. */}
              <div className="w-72">
                <Input
                  id="copyglobs"
                  value={copyGlobsText ?? effective.isolationCopyGlobs.join(", ")}
                  onChange={(e) => setCopyGlobsText(e.target.value)}
                  onBlur={() => {
                    if (copyGlobsText === null) return;
                    patch({ isolationCopyGlobs: parseGlobs(copyGlobsText) });
                    setCopyGlobsText(null);
                  }}
                />
              </div>
            </SettingRow>

            <SettingRow
              htmlFor="copyglobsbyrepo"
              edited={isEdited("isolationCopyGlobsByRepo")}
              label="Per-repository overrides"
              description={
                <>
                  One <span className="mono">folder: patterns</span> line per
                  repository, replacing the list above for everything under that
                  folder. Write the folder as the picker shows it (
                  <span className="mono">acme/web</span>) or absolute; a line with
                  no patterns copies nothing
                </>
              }
            >
              <div className="w-72">
                <Textarea
                  id="copyglobsbyrepo"
                  rows={3}
                  placeholder={"acme/web: apps/web/.env.local\nacme/api: local.settings.json"}
                  value={
                    copyGlobsByRepoText ??
                    formatGlobsByRepo(effective.isolationCopyGlobsByRepo)
                  }
                  onChange={(e) => setCopyGlobsByRepoText(e.target.value)}
                  onBlur={() => {
                    if (copyGlobsByRepoText === null) return;
                    patch({
                      isolationCopyGlobsByRepo: parseGlobsByRepo(copyGlobsByRepoText),
                    });
                    setCopyGlobsByRepoText(null);
                  }}
                />
              </div>
            </SettingRow>

            <SettingRow
              edited={isEdited("landStrategy")}
              label="Landing a branch"
              description={LAND_CONSEQUENCE[effective.landStrategy]}
            >
              <SegmentedControl
                options={LAND_OPTIONS}
                value={effective.landStrategy}
                onChange={(v) => patch({ landStrategy: v })}
                label="Landing a branch"
              />
            </SettingRow>

            <SettingRow
              htmlFor="landverify"
              edited={isEdited("landVerifyCommand")}
              label="Check that must pass before Land merges"
              description={
                <>
                  <span className="block">
                    Runs in the run&rsquo;s own worktree as the child uid, and a
                    non-zero exit refuses the merge. Blank is no check, not a
                    check that passes
                  </span>
                  <span className="block text-2xs text-ink-muted">
                    argv, never a shell line — for <span className="mono">a &amp;&amp; b</span>{" "}
                    put the two in a script and name the script
                  </span>
                </>
              }
            >
              <div className="w-72">
                <Input
                  id="landverify"
                  placeholder="npm test"
                  value={effective.landVerifyCommand}
                  onChange={(e) => patch({ landVerifyCommand: e.target.value })}
                />
                {/* Said here rather than at the click: an operator who types the
                    obvious `npm test && npm run typecheck` would otherwise learn
                    it is refused only when a finished branch is waiting on it. */}
                {landVerifyParse !== null && (
                  <p className="mt-1.5 text-2xs text-danger">{landVerifyParse}</p>
                )}
              </div>
            </SettingRow>

            <SettingRow
              htmlFor="landverifybyrepo"
              edited={isEdited("landVerifyCommandByRepo")}
              label="Per-repository checks"
              description={
                <>
                  <span className="block">
                    One <span className="mono">folder: command</span> line per
                    repository, replacing the check above for every branch landed
                    into that folder, a Dreaming night&rsquo;s included. Write the
                    folder absolute (<span className="mono">/workspace2</span>) or
                    relative to a mount (<span className="mono">acme/web</span>).
                    A line with no command is not kept: that repository takes the
                    check above
                  </span>
                  <span className="block text-2xs text-ink-muted">
                    Same rules as the check above: argv, run in the branch&rsquo;s
                    worktree, and a non-zero exit refuses the merge
                  </span>
                </>
              }
            >
              <div className="w-72">
                <Textarea
                  id="landverifybyrepo"
                  rows={3}
                  placeholder={"/workspace2: python3 _Meta/qc.py\nacme/web: npm run typecheck"}
                  value={
                    verifyByRepoText ??
                    formatVerifyByRepo(effective.landVerifyCommandByRepo)
                  }
                  onChange={(e) => setVerifyByRepoText(e.target.value)}
                  onBlur={() => {
                    if (verifyByRepoText === null) return;
                    patch({
                      landVerifyCommandByRepo: parseVerifyByRepo(verifyByRepoText),
                    });
                    setVerifyByRepoText(null);
                  }}
                />
                {landVerifyByRepoRefusals.map((why) => (
                  <p key={why} className="mt-1.5 text-2xs text-danger">
                    {why}
                  </p>
                ))}
              </div>
            </SettingRow>

            <SettingRow
              htmlFor="verifytools"
              edited={isEdited("resolveAllowedTools")}
              label="Checks a conflict resolution may run"
              description={
                <>
                  Tool patterns, such as{" "}
                  <span className="mono">Bash(npm run typecheck:*)</span>. Blank
                  runs none and the merge is judged by reading it, the safe answer
                  where checks need a dependency tree the resolver does not have
                </>
              }
            >
              {/* Raw text while editing, for the reason the globs field is. */}
              <div className="w-72">
                <Input
                  id="verifytools"
                  value={verifyToolsText ?? effective.resolveAllowedTools.join(", ")}
                  onChange={(e) => setVerifyToolsText(e.target.value)}
                  onBlur={() => {
                    if (verifyToolsText === null) return;
                    patch({ resolveAllowedTools: parseGlobs(verifyToolsText) });
                    setVerifyToolsText(null);
                  }}
                />
              </div>
            </SettingRow>

            <SettingRow
              htmlFor="resolvebudget"
              edited={isEdited("resolutionBudgetUSD")}
              label="Limit per conflict resolution"
              description="A hard stop, and the only bound on a resolution: it has no time limit. One that reaches it is rolled back; blank removes it"
            >
              <div className="w-36">
                <Input
                  id="resolvebudget"
                  type="number"
                  inputMode="decimal"
                  step="1"
                  min={0}
                  value={effective.resolutionBudgetUSD ?? ""}
                  onChange={(e) =>
                    patch({
                      resolutionBudgetUSD:
                        e.target.value === "" ? null : Number(e.target.value),
                    })
                  }
                />
              </div>
            </SettingRow>
          </ListGroup>
        </Disclosure>
      </Section>

      <Section
        id="guards"
        title="Default guard set"
        lede="For work the orchestrator chat proposes without a template, and for templates the chat saves. The chat cannot change it; runs you start use the new-run form's."
      >
        <ListGroup>
          <SettingRow
            edited={isEdited("chatDefaultGuards.permissionMode")}
            label="What it may do without asking"
            description={<Toned tone={modeNote.tone}>{modeNote.text}</Toned>}
          >
            <SegmentedControl
              options={PERMISSION_OPTIONS}
              value={guards.permissionMode}
              onChange={(v) => patchGuards({ permissionMode: v })}
              label="What the chat's runs may do without asking"
            />
          </SettingRow>

          <SettingRow
            edited={isEdited("chatDefaultGuards.isolate")}
            label="Where Claude writes"
            description={
              <Toned tone={guards.isolate ? "neutral" : "warn"}>
                {ISOLATION_CONSEQUENCE[guards.isolate ? "worktree" : "direct"]}
              </Toned>
            }
          >
            <SegmentedControl
              options={ISOLATION_OPTIONS}
              value={guards.isolate ? "worktree" : "direct"}
              onChange={(v) => patchGuards({ isolate: v === "worktree" })}
              label="Where Claude writes"
            />
          </SettingRow>
        </ListGroup>

        <ListGroup className="mt-4" label="Stop conditions">
          <SettingRow
            htmlFor="cgcost"
            edited={isEdited("chatDefaultGuards.budget.maxRunCostUSD")}
            label="Spend limit"
            description={
              <>
                {SPEND_READ_AT[guards.budget.enforcement] ??
                  SPEND_READ_AT["between-cycles"]}{" "}
                Per run, so three at once can spend three times it
              </>
            }
          >
            <div className="w-36">
              <Input
                id="cgcost"
                type="number"
                min={0}
                step="0.5"
                className="tabular-nums"
                unit="USD"
                placeholder="No limit"
                value={numOrEmpty(guards.budget.maxRunCostUSD)}
                onChange={(e) =>
                  patchGuardBudget({
                    maxRunCostUSD:
                      e.target.value === "" ? null : Number(e.target.value),
                  })
                }
              />
            </div>
          </SettingRow>

          <SettingRow
            htmlFor="cgcycles"
            edited={isEdited("chatDefaultGuards.budget.maxIterations")}
            label="Work cycles"
            description={
              <Toned tone={noTerminus ? "danger" : "neutral"}>
                {noTerminus
                  ? "Set this or a time limit — a run with neither would never have to end"
                  : "Blank is allowed only alongside a time limit"}
              </Toned>
            }
          >
            <div className="w-36">
              <Input
                id="cgcycles"
                type="number"
                min={1}
                className="tabular-nums"
                unit="cycles"
                placeholder="No limit"
                aria-invalid={noTerminus || undefined}
                value={numOrEmpty(guards.budget.maxIterations)}
                onChange={(e) =>
                  patchGuardBudget({
                    maxIterations:
                      e.target.value === "" ? null : Number(e.target.value),
                  })
                }
              />
            </div>
          </SettingRow>

          <SettingRow
            htmlFor="cgmins"
            edited={isEdited("chatDefaultGuards.budget.maxDurationMinutes")}
            label="Time limit"
            description={
              <Toned tone={noTerminus ? "danger" : "neutral"}>
                {noTerminus
                  ? "Set this or a work-cycle limit — a run with neither would never have to end"
                  : "Minutes worked, not parked; the only limit that moves whether or not a cycle reports what it spent"}
              </Toned>
            }
          >
            <div className="w-40">
              <Input
                id="cgmins"
                type="number"
                min={1}
                className="tabular-nums"
                unit="minutes"
                placeholder="No limit"
                aria-invalid={noTerminus || undefined}
                value={numOrEmpty(guards.budget.maxDurationMinutes)}
                onChange={(e) =>
                  patchGuardBudget({
                    maxDurationMinutes:
                      e.target.value === "" ? null : Number(e.target.value),
                  })
                }
              />
            </div>
          </SettingRow>
        </ListGroup>

        {/* One group of two rather than two groups of one, each labelled with a
            longer spelling of the row inside it. `limits` and not `ceilings`:
            both rows are a dollar cap on a unit of work — a chat turn and this
            install — which is what a limit is here, where a ceiling is an
            estimate of a subscription window and a guard is a threshold on one. */}
        <ListGroup className="mt-4" label="Spending limits">
          <SettingRow
            htmlFor="chatbudget"
            edited={isEdited("chatTurnBudgetUSD")}
            label="Orchestrator chat limit"
            description="The only bound on one chat message: a turn runs as long as it keeps working and is stopped only after 15 minutes of producing nothing. Never added to a run's spend"
          >
            <div className="w-36">
              <Input
                id="chatbudget"
                type="number"
                min={0}
                step="0.5"
                className="tabular-nums"
                unit="USD"
                placeholder="No limit"
                value={effective.chatTurnBudgetUSD ?? ""}
                onChange={(e) =>
                  patch({
                    chatTurnBudgetUSD:
                      e.target.value === "" ? null : Number(e.target.value),
                  })
                }
              />
            </div>
          </SettingRow>

          <SettingRow
            htmlFor="installbudget"
            edited={isEdited("installDailyCostLimitUSD")}
            label="Install limit, rolling 24 hours"
            description="Once reached, no new run, workflow, orchestrator turn or chat message starts until spend ages out of the window. A run still going, or one that finished inside it, counts its whole spend"
          >
            <div className="w-36">
              <Input
                id="installbudget"
                type="number"
                min={0}
                step="10"
                className="tabular-nums"
                unit="USD"
                placeholder="No limit"
                value={effective.installDailyCostLimitUSD ?? ""}
                onChange={(e) =>
                  patch({
                    installDailyCostLimitUSD:
                      e.target.value === "" ? null : Number(e.target.value),
                  })
                }
              />
            </div>
          </SettingRow>
        </ListGroup>
      </Section>

      <Section
        id="unattended"
        title="Unattended runs"
      >
        {/* This was the kit's reference conversion and the rest of the page now
            follows it. The edited rail still lands in the card's gutter:
            `SettingRow` is the positioned ancestor and the group does not clip
            its overflow, which is why it can. */}
        <ListGroup>
          <SettingRow
            htmlFor="livechk"
            edited={isEdited("liveGuardIntervalSeconds")}
            label="Live limit check"
            description="How often a run set to stop mid-cycle re-reads usage; never faster than one model turn, because usage is written as each turn completes"
          >
            <div className="w-36">
              <Input
                id="livechk"
                type="number"
                min={15}
                className="tabular-nums"
                unit="seconds"
                value={effective.liveGuardIntervalSeconds}
                onChange={(e) =>
                  patch({ liveGuardIntervalSeconds: Number(e.target.value) })
                }
              />
            </div>
          </SettingRow>

          <SettingRow
            htmlFor="silence"
            edited={isEdited("maxCycleSilenceMinutes")}
            label="Silent cycle limit"
            description="A work cycle silent this long is ended, giving its folder and slot back. Counted from the last line printed, and one tool call can be silent for a long time"
          >
            <div className="w-36">
              <Input
                id="silence"
                type="number"
                min={5}
                className="tabular-nums"
                unit="minutes"
                value={effective.maxCycleSilenceMinutes}
                onChange={(e) =>
                  patch({ maxCycleSilenceMinutes: Number(e.target.value) })
                }
              />
            </div>
          </SettingRow>

          <SettingRow
            htmlFor="killgroup"
            edited={isEdited("killProcessGroup")}
            label="Stopping a run also stops everything it started"
            description="Off, builds, test runners and servers it launched keep writing into a folder the next run is about to use"
          >
            <Switch
              id="killgroup"
              checked={effective.killProcessGroup}
              onChange={(v) => patch({ killProcessGroup: v })}
            />
          </SettingRow>

          <SettingRow
            htmlFor="grace"
            edited={isEdited("resumeGraceHours")}
            label="Restart grace"
            description="A parked run older than this is closed out at boot rather than picked up, so a forgotten run cannot wake up days later and start spending"
          >
            <div className="w-32">
              <Input
                id="grace"
                type="number"
                min={1}
                className="tabular-nums"
                unit="hours"
                value={effective.resumeGraceHours}
                onChange={(e) =>
                  patch({ resumeGraceHours: Number(e.target.value) })
                }
              />
            </div>
          </SettingRow>

          <SettingRow
            htmlFor="telemetry"
            edited={isEdited("telemetryForRuns")}
            label="Let agents report per-request cost over OpenTelemetry"
            description={
              <>
                The only record of what a work cycle killed mid-flight cost; it
                never feeds the meters. Off by default because it changes the
                child process&rsquo;s behaviour, though a run whose spending
                limit needs it turns it on for itself
              </>
            }
          >
            <Switch
              id="telemetry"
              checked={effective.telemetryForRuns}
              onChange={(v) => patch({ telemetryForRuns: v })}
            />
          </SettingRow>

          {/* The copy has one job the row above does not: saying what the run
              can and cannot do, because "reach the taskboard" reads as a much
              larger grant than it is. Eight tools, none of which starts work.
              The refusal is worth naming rather than implying — an operator
              weighing this is asking whether an unattended agent could close
              somebody else's item, and the answer is no. The stack request is
              named because it is the one tool here that is not about the board,
              and an operator switching this off is also switching it off. */}
          <SettingRow
            htmlFor="taskboard"
            edited={isEdited("taskboardForRuns")}
            label="Let runs use the taskboard"
            description={
              <>
                A run can read its own task and what is open in its folder,
                complete its own task, and file a new one for something it
                should not fix itself. It can also ask you for a stack it needs
                and wait for your answer; that installs nothing. It cannot
                complete a task it was not given, start anything, or see other
                folders. Off by default: it writes into this app&rsquo;s own
                database from an agent nobody is watching
              </>
            }
          >
            <Switch
              id="taskboard"
              checked={effective.taskboardForRuns}
              onChange={(v) => patch({ taskboardForRuns: v })}
            />
          </SettingRow>

          {/* Three rows rather than one, because this is the only thing in the
              app that spends money without being asked *and* can extend a
              limit the operator set. The copy has to say both. It deliberately
              does not promise the check is right: it says what happens when it
              cannot decide, which is the half an operator needs to predict the
              bill. */}
          <SettingRow
            htmlFor="validate"
            edited={isEdited("validateTaskCompletion")}
            label="Check a task before a run closes it"
            description={
              <>
                When a run marks its task complete, its branch is read against
                the task, which closes only if the work is found. If something
                is missing the task stays open and the run gets another work
                cycle. Anything else (no branch of its own, no free slot, a
                failed check, an unclear reading) closes the task as if this
                were off. Off by default: it is the one child this app starts
                without being asked
              </>
            }
          >
            <Switch
              id="validate"
              checked={effective.validateTaskCompletion}
              onChange={(v) => patch({ validateTaskCompletion: v })}
            />
          </SettingRow>

          <SettingRow
            htmlFor="validatebudget"
            edited={isEdited("validationBudgetUSD")}
            label="Limit per check"
            description="A hard stop, and the only money bound on a check, which starts by itself. Measured at about 12c a check as an upper bound. Blank removes it"
          >
            <div className="w-36">
              <Input
                id="validatebudget"
                type="number"
                inputMode="decimal"
                step="0.5"
                min={0}
                value={effective.validationBudgetUSD ?? ""}
                onChange={(e) =>
                  patch({
                    validationBudgetUSD:
                      e.target.value === "" ? null : Number(e.target.value),
                  })
                }
              />
            </div>
          </SettingRow>

          <SettingRow
            htmlFor="validatecycles"
            edited={isEdited("maxValidationCycles")}
            label="Extra work cycles a check may buy"
            description="Past the run's own work-cycle limit, when a check finds something missing. Its time and spend limits, both window guards and the install limit still end it. Zero still holds the task open and says why, but buys nothing"
          >
            <div className="w-36">
              <Input
                id="validatecycles"
                type="number"
                inputMode="numeric"
                step="1"
                min={0}
                value={effective.maxValidationCycles}
                onChange={(e) =>
                  patch({ maxValidationCycles: Math.max(0, Number(e.target.value) || 0) })
                }
              />
            </div>
          </SettingRow>
        </ListGroup>
      </Section>

      {/* Ways of spending fewer tokens on the same work, all of which change
          what an agent *does* rather than what it is told. Each is unmeasured
          on this fleet and ships off on that ground. */}
      <Section
        id="tokens"
        title="Token use"
      >
        <ListGroup>
          <SettingRow
            htmlFor="tokeneconomizer"
            edited={isEdited("tokenEconomizer")}
            label="TokenEconomizer"
            description={
              env.tokenEconomizerAvailable === false
                ? "Not in this image: it was built with TOKENECONOMIZER_REF empty"
                : "Loaded into Claude work cycles; learns from each repository's finished sessions"
            }
          >
            <Switch
              id="tokeneconomizer"
              checked={effective.tokenEconomizer}
              onChange={(v) => patch({ tokenEconomizer: v })}
            />
          </SettingRow>

          {/* Shown only while it is on: three controls that do nothing where
              they sit would be set and waited on. */}
          {effective.tokenEconomizer && (
            <>
              <SettingRow
                edited={isEdited("tokenEconomizerToolprune")}
                label="Unused tools"
                description={TE_TOOLPRUNE_CONSEQUENCE[effective.tokenEconomizerToolprune]}
              >
                <SegmentedControl
                  options={TE_TOOLPRUNE_OPTIONS}
                  value={effective.tokenEconomizerToolprune}
                  onChange={(v) => patch({ tokenEconomizerToolprune: v })}
                  label="Unused tools"
                />
              </SettingRow>

              {effective.tokenEconomizerToolprune === "auto" && (
                <SettingRow
                  htmlFor="tequiet"
                  edited={isEdited("tokenEconomizerQuietMinutes")}
                  label="Quiet before the first list"
                  description="Below 60, a run paused for under an hour pays to re-send its whole conversation when it resumes"
                >
                  <div className="w-36">
                    <Input
                      id="tequiet"
                      type="number"
                      min={0}
                      max={1440}
                      step="1"
                      className="tabular-nums"
                      unit="min"
                      value={effective.tokenEconomizerQuietMinutes}
                      onChange={(e) =>
                        patch({ tokenEconomizerQuietMinutes: Math.max(0, Math.round(Number(e.target.value) || 0)) })
                      }
                    />
                  </div>
                </SettingRow>
              )}

              <SettingRow
                edited={isEdited("tokenEconomizerMicroskills")}
                label="Repository facts"
                description={TE_MICROSKILLS_CONSEQUENCE[effective.tokenEconomizerMicroskills]}
              >
                <SegmentedControl
                  options={TE_MICROSKILLS_OPTIONS}
                  value={effective.tokenEconomizerMicroskills}
                  onChange={(v) => patch({ tokenEconomizerMicroskills: v })}
                  label="Repository facts"
                />
              </SettingRow>

              <SettingRow
                edited={isEdited("tokenEconomizerLoopguard")}
                label="Stuck turns"
                description={TE_LOOPGUARD_CONSEQUENCE[effective.tokenEconomizerLoopguard]}
              >
                <SegmentedControl
                  options={TE_LOOPGUARD_OPTIONS}
                  value={effective.tokenEconomizerLoopguard}
                  onChange={(v) => patch({ tokenEconomizerLoopguard: v })}
                  label="Stuck turns"
                />
              </SettingRow>
            </>
          )}

          <SettingRow
            htmlFor="readguard"
            edited={isEdited("readGuard")}
            label="Refuse a file the agent has already read"
            description="Only an identical re-read of an unchanged file, which would be paid for again on every later turn. Reading part of a file is never refused"
          >
            <Switch
              id="readguard"
              checked={effective.readGuard}
              onChange={(v) => patch({ readGuard: v })}
            />
          </SettingRow>

          <SettingRow
            htmlFor="readcap"
            edited={isEdited("readGuardMaxTokens")}
            label="Largest file an agent may read whole"
            description={
              <>
                Past this, the agent is told to search the file or read part of
                it. Needs the setting above, and only a value under about{" "}
                {CLI_MAX_READ_TOKENS / 1000}k does anything: Claude Code refuses
                larger whole reads itself. Blank keeps only the repeat check
              </>
            }
          >
            <div className="w-36">
              <Input
                id="readcap"
                type="number"
                min={500}
                max={CLI_MAX_READ_TOKENS - 1}
                className="tabular-nums"
                unit="tokens"
                placeholder="No limit"
                value={effective.readGuardMaxTokens ?? ""}
                onChange={(e) =>
                  patch({
                    readGuardMaxTokens: e.target.value
                      ? Number(e.target.value)
                      : null,
                  })
                }
              />
            </div>
          </SettingRow>

          <SettingRow
            htmlFor="freshstart"
            edited={isEdited("freshStartContextTokens")}
            label="Start a work cycle over once the conversation gets this long"
            description="The next cycle gets a new conversation holding the task and a pointer to the work on disk. It stops paying for the old conversation, at the cost of the agent re-deciding what it had just decided, and this app cannot tell you which is bigger. Blank never starts over"
          >
            <div className="w-36">
              <Input
                id="freshstart"
                type="number"
                min={20000}
                step={10000}
                className="tabular-nums"
                unit="tokens"
                placeholder="Never"
                value={effective.freshStartContextTokens ?? ""}
                onChange={(e) =>
                  patch({
                    freshStartContextTokens: e.target.value
                      ? Number(e.target.value)
                      : null,
                  })
                }
              />
            </div>
          </SettingRow>
        </ListGroup>
      </Section>

      <Section
        id="plugins"
        title="Plugins"
        lede="Switching one on adds it to every work cycle from the next one, including runs already in flight. Saved as you press it, not on Save."
      >
        {pluginsError && (
          <Notice tone="danger" className="mb-4">
            {pluginsError}
          </Notice>
        )}

        {plugins && plugins.problems.length > 0 && (
          <Notice tone="warn" className="mb-4">
            <ul className="list-disc space-y-1.5 pl-4">
              {plugins.problems.map(({ message, enabledPath }) => (
                <li key={message}>
                  {/* `anywhere` rather than `break-all`: a
                      message is prose around a path, and `break-all` splits
                      the prose mid-word too. `anywhere` still counts the
                      path's break points in the min-content width, which is
                      the half `break-words` misses. */}
                  <span className="[overflow-wrap:anywhere]">{message}</span>
                  {/* An enabled plugin the list cannot show has no row, so
                      without this it has no switch at all. */}
                  {enabledPath !== null && (
                    <Button
                      variant="secondary"
                      size="compact"
                      className="ml-2"
                      busy={pluginBusy === enabledPath}
                      onClick={() => void togglePlugin(enabledPath, false)}
                    >
                      Switch off
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </Notice>
        )}

        {plugins === null && !pluginsError ? (
          <Empty>Looking for plugins in the mounted folders…</Empty>
        ) : plugins && plugins.plugins.length === 0 ? (
          <Empty>
            No plugins in the mounted folders. Any directory holding a{" "}
            <code>.claude-plugin/plugin.json</code> is one.
          </Empty>
        ) : (
          <ListGroup
            label="Found in your mounts"
            footnote="A plugin's hooks run inside the container with the same access an agent has. Enable ones you would run yourself"
          >
            {plugins?.plugins.map((p) => (
              <SettingRow
                key={p.path}
                htmlFor={`plugin-${p.path}`}
                label={
                  <span className="flex flex-wrap items-baseline gap-x-2">
                    {p.name}
                    {p.version && <Badge tone="neutral">{p.version}</Badge>}
                    {p.components.map((c) => (
                      <Badge key={c} tone="neutral">
                        {c}
                      </Badge>
                    ))}
                  </span>
                }
                description={
                  <>
                    {p.description && <span className="block">{p.description}</span>}
                    <span className="block font-mono text-2xs text-ink-muted">
                      {p.mountLabel} / {p.relPath}
                    </span>
                    <PluginMcpStatus plugin={p} />
                  </>
                }
              >
                <Switch
                  id={`plugin-${p.path}`}
                  checked={p.enabled}
                  disabled={pluginBusy === p.path}
                  onChange={(v) => void togglePlugin(p.path, v)}
                />
              </SettingRow>
            ))}
          </ListGroup>
        )}
      </Section>

      <Section
        id="tools"
        title="Tools"
        lede={
          <>
            What agents can run beyond the image. <em>Installed</em> means
            declared, installed, on a run&rsquo;s PATH and actually invoked.
            {tools?.observedWindowDays != null && (
              <>
                {" "}
                Invocations are counted over the last {tools.observedWindowDays}{" "}
                days, and for a stack only since the boot that installed it.
              </>
            )}
          </>
        }
      >
        <ToolFigures report={tools} error={toolsError} onAnswered={loadTools} />
      </Section>

      <Section
        id="knowledge"
        title="Knowledge base"
        lede="A folder of markdown notes, read as a graph of their links. Only Dreaming, below, writes to it."
      >
        <KnowledgeFigures report={knowledge} error={knowledgeError} />

        <ListGroup
          className="mt-4"
          label="Where the vault is"
          footnote="Mounted folders come from your .env and are fixed when the container starts"
        >
          <SettingRow
            htmlFor="kbmount"
            edited={isEdited("knowledgeBaseMountId")}
            label="Folder"
          >
            <div className="w-64">
              <Select
                id="kbmount"
                value={effective.knowledgeBaseMountId ?? ""}
                onChange={(e) =>
                  patch({ knowledgeBaseMountId: e.target.value || null })
                }
              >
                <option value="">No knowledge base</option>
                {workspaceMounts.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
                {/* A mount that has gone since this was saved. Kept as an
                    option rather than reverting the picker to "No knowledge
                    base", which would read as a setting nobody ever made —
                    and Save then refuses it by id. */}
                {effective.knowledgeBaseMountId !== null &&
                  !workspaceMounts.some((m) => m.id === effective.knowledgeBaseMountId) && (
                    <option value={effective.knowledgeBaseMountId}>
                      Folder no longer mounted
                    </option>
                  )}
              </Select>
            </div>
          </SettingRow>

          <SettingRow
            htmlFor="kbsub"
            edited={isEdited("knowledgeBaseSubpath")}
            label="Folder inside it"
            description="Blank is the whole folder, which counts every unrelated note beside the vault as an orphan"
          >
            <div className="w-64">
              <Input
                id="kbsub"
                placeholder="Knowledge Vault"
                value={effective.knowledgeBaseSubpath}
                onChange={(e) => patch({ knowledgeBaseSubpath: e.target.value })}
              />
            </div>
          </SettingRow>
        </ListGroup>

        {skillError && (
          <Notice tone="danger" className="mt-4">
            {skillError}
          </Notice>
        )}

        <ListGroup
          className="mt-4"
          label="What runs may do with it"
          footnote="Reaches runs already in flight from their next work cycle. Saved as you press it, not on Save"
        >
          <SettingRow
            htmlFor="kbskill"
            label="Vault lookup skill"
            description={
              <>
                <span className="block">
                  Every run can search these notes instead of answering from its own
                  knowledge, citing each claim&rsquo;s note and confidence grade. It
                  grants no write access.
                </span>
                <span className="block text-2xs text-ink-muted">
                  {!knowledge?.configured
                    ? "Pick a folder above first"
                    : knowledge.skillSearchScript
                      ? `Ranked search: ${knowledge.skillSearchScript}`
                      : "No ranked search in this vault, so the skill greps and says so"}
                </span>
              </>
            }
          >
            <Switch
              id="kbskill"
              checked={knowledge?.skillEnabled ?? false}
              // Refused at the door as well as here: a switch reading as on
              // with no vault behind it would hand every cycle nothing at all,
              // silently.
              disabled={skillBusy || knowledge === null || !knowledge.configured}
              onChange={(v) => void toggleSkill(v)}
            />
          </SettingRow>
        </ListGroup>
      </Section>

      <Section
        id="dreaming"
        title="Dreaming"
        lede="Once a night, writes the failures seen on more than one day into the vault above."
      >
        <Notice tone="warn" quiet>
          Nothing in a note marks it as machine-written. Where the vault is a git repository
          this app can branch, a night&rsquo;s notes are committed on a branch whose commits
          say <code>UF-Night: &lt;date&gt;</code>, so <code>git log --grep</code> finds them
          and a revert undoes them. Anywhere else the only way to find a wrong note to
          retract is the list of what this app wrote, on <a href="/dreaming">Dreaming</a>.
          Read that page before turning this on.
        </Notice>

        <ListGroup
          className="mt-4"
          label="The nightly pass"
          footnote="The Dreaming page's readout needs none of this, and writes nothing"
        >
          <SettingRow
            htmlFor="dreamon"
            edited={isEdited("dreamingEnabled")}
            label="Write notes into the vault"
            description="Starts one run a night in the vault folder, told to read the vault's own conventions before writing"
          >
            <Switch
              id="dreamon"
              checked={effective.dreamingEnabled}
              // Refused at the door too: a switch reading as on with no vault
              // behind it would fire nightly and refuse every time, silently.
              disabled={!knowledge?.configured}
              onChange={(v) => patch({ dreamingEnabled: v })}
            />
          </SettingRow>

          <SettingRow
            htmlFor="dreamtime"
            edited={isEdited("dreamingMinutes")}
            label="Run at"
            description="Minutes past local midnight, in the zone below. A boot never catches up on a time that passed while the server was down"
          >
            <div className="w-32">
              <Input
                id="dreamtime"
                type="number"
                min={0}
                max={1439}
                className="tabular-nums"
                unit="min"
                value={String(effective.dreamingMinutes)}
                onChange={(e) => patch({ dreamingMinutes: Number(e.target.value) })}
              />
            </div>
          </SettingRow>

          <SettingRow
            htmlFor="dreamtz"
            edited={isEdited("dreamingTimeZone")}
            label="Time zone"
            description="Sets when the pass fires and where a day begins, so a failure either side of midnight counts on two days"
          >
            <div className="w-64">
              <Input
                id="dreamtz"
                value={effective.dreamingTimeZone}
                onChange={(e) => patch({ dreamingTimeZone: e.target.value })}
              />
            </div>
          </SettingRow>
        </ListGroup>

        <ListGroup
          className="mt-4"
          label="What it may write"
          footnote="Measured on this install's own corpus: writing every failure the first time it is seen makes 93.5% of the notes about something that never happened again"
        >
          <SettingRow
            htmlFor="dreamdays"
            edited={isEdited("dreamingMinDays")}
            label="Write a failure after"
            description="Separate days it must have occurred on. At 2 it waits a median of three days, and writes only what is a standing property rather than an incident"
          >
            <div className="w-32">
              <Input
                id="dreamdays"
                type="number"
                min={1}
                max={30}
                className="tabular-nums"
                unit="days"
                value={String(effective.dreamingMinDays)}
                onChange={(e) => patch({ dreamingMinDays: Number(e.target.value) })}
              />
            </div>
          </SettingRow>

          <SettingRow
            htmlFor="dreammax"
            edited={isEdited("dreamingMaxPerNight")}
            label="Notes per night"
            description="Each is a note plus edits to what links to it, so dozens would be a long run inside a store you have open"
          >
            <div className="w-32">
              <Input
                id="dreammax"
                type="number"
                min={1}
                max={50}
                className="tabular-nums"
                value={String(effective.dreamingMaxPerNight)}
                onChange={(e) => patch({ dreamingMaxPerNight: Number(e.target.value) })}
              />
            </div>
          </SettingRow>

          <SettingRow
            htmlFor="dreamcost"
            edited={isEdited("dreamingMaxCostUSD")}
            label="Spend limit"
            description="Cannot be blank: this run starts with nobody there to see what the last one cost"
          >
            <div className="w-32">
              <Input
                id="dreamcost"
                type="number"
                min={0.01}
                step={0.5}
                className="tabular-nums"
                unit="USD"
                value={String(effective.dreamingMaxCostUSD)}
                onChange={(e) => patch({ dreamingMaxCostUSD: Number(e.target.value) })}
              />
            </div>
          </SettingRow>
        </ListGroup>
      </Section>

      <Section
        id="storage"
        title="Storage"
      >
        <StorageFigures report={storage} error={storageError} />

        <ListGroup
          className="mt-4"
          label="Retention"
          footnote="Blank keeps everything for ever. A run that has not finished is never swept, whatever the horizon says"
        >
          <SettingRow
            htmlFor="evret"
            edited={isEdited("eventRetentionDays")}
            label="Keep a finished run's log for"
            description="Every tool call, reply and line of build output. The run stays on the list with its spend and stop reason"
          >
            <div className="w-32">
              <Input
                id="evret"
                type="number"
                min={1}
                className="tabular-nums"
                unit="days"
                value={numOrEmpty(effective.eventRetentionDays)}
                onChange={(e) =>
                  patch({
                    eventRetentionDays:
                      e.target.value === "" ? null : Number(e.target.value),
                  })
                }
              />
            </div>
          </SettingRow>

          <SettingRow
            htmlFor="coret"
            edited={isEdited("checkoutRetentionDays")}
            label="Reclaim an idle checkout after"
            description="A finished run's worktree, once its branch is landed or has no commits of its own. The branch stays; the directory and its installed dependencies go, and git rebuilds it in seconds"
          >
            <div className="w-32">
              <Input
                id="coret"
                type="number"
                min={1}
                className="tabular-nums"
                unit="days"
                value={numOrEmpty(effective.checkoutRetentionDays)}
                onChange={(e) =>
                  patch({
                    checkoutRetentionDays:
                      e.target.value === "" ? null : Number(e.target.value),
                  })
                }
              />
            </div>
          </SettingRow>

          <SettingRow
            htmlFor="trret"
            edited={isEdited("transcriptRetentionDays")}
            label="Keep session transcripts for"
            description="Nothing else prunes the ones Claude Code writes to your home directory. Pruning one ends any chance of resuming it, and shortens the calendar history on the Usage page. The last 7 days are always kept, because the weekly window is counted from them"
          >
            <div className="w-32">
              <Input
                id="trret"
                type="number"
                min={1}
                className="tabular-nums"
                unit="days"
                value={numOrEmpty(effective.transcriptRetentionDays)}
                onChange={(e) =>
                  patch({
                    transcriptRetentionDays:
                      e.target.value === "" ? null : Number(e.target.value),
                  })
                }
              />
            </div>
          </SettingRow>
        </ListGroup>
      </Section>

      <Section
        id="prompts"
        title="Prompts"
        lede="Emptying one keeps the stored text rather than clearing it."
      >
        <PromptFold
          label="Continuation prompt"
          id="cont"
          edited={isEdited("continuationPrompt")}
          count={movedCount(["continuationPrompt"])}
          defaultOpen={openAtLoad(["continuationPrompt"])}
          className="min-h-[130px]"
          value={effective.continuationPrompt}
          onChange={(v) => patch({ continuationPrompt: v })}
          hint={
            <>
              Sent at the start of every work cycle after the first. The run ends
              when the reply contains <span className="mono">DONE</span> on its
              own line, so keep that instruction
            </>
          }
        />

        <PromptFold
          label="Carry-on prompt"
          id="pushback"
          edited={isEdited("donePushbackPrompt")}
          count={movedCount(["donePushbackPrompt"])}
          defaultOpen={openAtLoad(["donePushbackPrompt"])}
          className="min-h-[130px]"
          value={effective.donePushbackPrompt}
          onChange={(v) => patch({ donePushbackPrompt: v })}
          hint={
            <>
              Sent when the agent reports <span className="mono">DONE</span> on a
              run set to carry on. It must not be the continuation prompt, which
              asks for <span className="mono">DONE</span> — that buys an immediate
              second one and a billed spin
            </>
          }
        />

        <PromptFold
          label="Isolated-run preamble"
          id="isopre"
          edited={isEdited("isolationPreamble")}
          count={movedCount(["isolationPreamble"])}
          defaultOpen={openAtLoad(["isolationPreamble"])}
          className="min-h-[110px]"
          value={effective.isolationPreamble}
          onChange={(v) => patch({ isolationPreamble: v })}
          hint={
            <>
              Prepended to the first prompt of an isolated run. Keep the
              instruction to commit: a worktree holds committed work only, so
              anything left uncommitted never reaches your branch
            </>
          }
        />

        <PromptFold
          label="Continued-branch preamble"
          id="contwork"
          edited={isEdited("continuedWorkPrompt")}
          count={movedCount(["continuedWorkPrompt"])}
          defaultOpen={openAtLoad(["continuedWorkPrompt"])}
          className="min-h-[110px]"
          value={effective.continuedWorkPrompt}
          onChange={(v) => patch({ continuedWorkPrompt: v })}
          hint={
            <>
              Sent when a run picks up the previous run&rsquo;s branch. The
              branch, that run and how to read it are added around this, so write
              only what to <em>do</em> with it
            </>
          }
        />
      </Section>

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
