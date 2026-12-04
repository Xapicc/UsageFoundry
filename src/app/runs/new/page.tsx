"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  MAX_TEMPLATE_NAME,
  RUN_PROVIDER_LABEL,
  RUN_PROVIDERS,
} from "@/lib/apiTypes";
import type {
  AgentDTO,
  AmbientAgentDTO,
  EnforcementModeDTO,
  FoldersResponse,
  LocalProviderDTO,
  RunDTO,
  RunProviderDTO,
  RunTemplateDTO,
  SettingsDTO,
  UsageResponse,
  WorkspaceFolderDTO,
  WorkspaceMountDTO,
} from "@/lib/apiTypes";
import {
  describeAmbientAgents,
  fmtPct,
  fmtUSD,
  pctField,
  pollFailureMessage,
} from "@/lib/format";
import { jsonRequest } from "@/lib/jsonRequest";
import { WORKTREE_STORE_DIR } from "@/lib/worktreeStoreDir";
import { Badge } from "@/components/ui/Badge";
import { Card, CardTitle } from "@/components/ui/Card";
import { Button, ButtonRow } from "@/components/ui/Button";
import {
  Field,
  Input,
  LimitField,
  Select,
  Switch,
  Textarea,
} from "@/components/ui/Field";
import { Hint, type HintTone } from "@/components/ui/Hint";
import { Toned } from "@/components/ui/Toned";
import { ListGroup, ListRow } from "@/components/ui/List";
import { Notice } from "@/components/ui/Notice";
import {
  SegmentedControl,
  type SegmentedOption,
} from "@/components/ui/SegmentedControl";
import { isCommitChord } from "@/components/shell/shortcuts";
import {
  type BudgetFields,
  budgetFromForm,
  modelFromForm,
} from "./budgetPayload";
import {
  guardProblems,
  limitProblems,
  runFormProblems,
  windowGuardUnreadable,
} from "./formProblems";
import { type FormSeed, seedFromRun } from "./formSeed";

/**
 * Every value a template or a copied run can put on this form, in one object.
 *
 * Held separately from the controls' own state so the form can answer, per row,
 * "is this still what the template asked for, or is it mine?" — a question that
 * previously needed the template opened in another tab. `applySeed` writes the
 * resulting values here as the *baseline*; anything that differs from it now is
 * the operator's, and is offered a way back.
 *
 * The budget half is `BudgetFields`, in a module of its own with no component
 * import in it, because what those ten values mean on the wire is the one thing
 * here that is worth a unit test — see `budgetPayload.ts`.
 */
interface FormValues extends BudgetFields {
  mountId: string;
  folder: string;
  prompt: string;
  isolate: boolean;
  permissionMode: string;
  /** `""` is "no agent" — the picker's own empty option, not a missing answer. */
  agentId: string;
  /**
   * `""` is "whatever Settings says", and it stays that at *creation* rather
   * than at render: the field posts no `model` key when it is blank, so
   * `createRun`'s `input.model ?? settings.defaultModel` is what resolves it.
   */
  model: string;
}

/**
 * Where the values on the form came from. `defaults` is the form's own starting
 * point, which is not the same claim as "a template said so" — the two are
 * marked differently because only one of them is a decision somebody made.
 */
type Baseline = {
  kind: "defaults" | "template" | "run";
  values: FormValues;
};

/** What `applySeed` can fill the form from. */
type SeedKind = Exclude<Baseline["kind"], "defaults">;

/** The subject of the two carried-setting notices, per source. */
const SEED_SOURCE: Record<SeedKind, string> = {
  template: "The template",
  run: "The run you copied",
};

/** A row of the form that can be reset to the baseline in one click. */
type RowId =
  | "task"
  | "where"
  | "agent"
  | "model"
  | "isolate"
  | "permission"
  | "cycles"
  | "cost"
  | "tokens"
  | "time"
  | "session"
  | "weekly"
  | "enforcement"
  | "afterDone";

const ROW_FIELDS: Record<RowId, ReadonlyArray<keyof FormValues>> = {
  task: ["prompt"],
  where: ["mountId", "folder"],
  agent: ["agentId"],
  model: ["model"],
  isolate: ["isolate"],
  permission: ["permissionMode"],
  cycles: ["iterationsCapped", "maxIterations"],
  cost: ["costLimited", "maxRunCostUSD"],
  tokens: ["tokensLimited", "maxRunTokens"],
  time: ["timeLimited", "maxDurationMinutes"],
  session: ["maxSessionFraction"],
  weekly: ["maxWeeklyFraction"],
  enforcement: ["enforcement"],
  afterDone: ["continueAfterDone"],
};

/** What the reset button announces it is putting back. */
const ROW_LABEL: Record<RowId, string> = {
  task: "the task",
  where: "the workspace and folder",
  agent: "the agent",
  model: "the model",
  isolate: "isolation",
  permission: "the permission mode",
  cycles: "the work-cycle limit",
  cost: "the spending limit",
  tokens: "the token limit",
  time: "the time limit",
  session: "the 5-hour window guard",
  weekly: "the weekly window guard",
  enforcement: "how limits and guards are enforced",
  afterDone: "what happens after DONE",
};

/**
 * Rows whose provenance is worth marking even with no template loaded.
 *
 * The task and the folder are the operator's answer either way — marking them
 * "changed" against an empty form would put a badge on the two things this page
 * exists to collect. A guard is different: it has a default the operator may
 * never have looked at, so "this one is no longer the default" carries.
 */
const GUARD_ROWS: ReadonlySet<RowId> = new Set<RowId>([
  "isolate",
  "permission",
  "cycles",
  "cost",
  "time",
  "session",
  "weekly",
  "enforcement",
  "afterDone",
]);

const DEFAULT_VALUES: FormValues = {
  mountId: "",
  folder: "",
  prompt: "",
  agentId: "",
  // Never seeded from `settings.defaultModel`. That default is shown as the
  // input's placeholder instead, because a value sitting in the box is a value
  // that gets posted — and a posted one is frozen onto `runs.model`, where it
  // stops tracking the setting it was copied from.
  model: "",
  isolate: true,
  // Overwritten by settings.defaultPermissionMode when it loads — and so is the
  // baseline, because a value this form filled in is not an override.
  permissionMode: "acceptEdits",
  iterationsCapped: true,
  maxIterations: "5",
  costLimited: true,
  maxRunCostUSD: "5",
  // Off: a Codex run's spend is its plan's windows first, and a token figure
  // nobody chose would be a limit the operator did not set.
  tokensLimited: false,
  maxRunTokens: "2000000",
  timeLimited: true,
  maxDurationMinutes: "60",
  maxSessionFraction: "",
  maxWeeklyFraction: "",
  // There is deliberately no `settings.defaultEnforcement`: a settable default
  // is a way to turn every run into a cycle-killing run by accident, and
  // between-cycles is the only mode that never throws work away.
  enforcement: "between-cycles",
  continueAfterDone: false,
};

/**
 * Claude Code, and stated rather than left blank. Blank would be a second way
 * of writing "not recorded", and that reading belongs to rows written before
 * the column — never to a field a person was shown and left alone.
 */
const DEFAULT_PROVIDER: RunProviderDTO = "claude";

/** A positive number, or null — the same reading `normalizePolicy` gives a field. */
function positive(raw: string): number | null {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** "45 minutes", "2 hours" — minutes stop reading as a quantity somewhere near 90. */
function humanMinutes(n: number): string {
  if (n < 90) return `${n} ${n === 1 ? "minute" : "minutes"}`;
  const hours = n / 60;
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} hours`;
}

/**
 * What just happened to a run this form queued rather than started.
 *
 * The folder was the only story here too, and it is the wrong one whenever the
 * concurrency cap is what caught the run: `queuePosition` counts folder
 * overlaps, so "Queued behind 0 other runs for that folder" was printed with
 * the folder free. Same blocker the runs list and the run's own page read, off
 * the admission response.
 */
function queuedNotice(run: RunDTO): string {
  const blocker = run.queueBlocker;
  if (blocker?.kind === "paused") {
    return "Queued, and new work is held — it starts when you resume the fleet.";
  }
  if (blocker?.kind === "cap") {
    return `Queued for a run slot — ${blocker.running} of ${blocker.cap} running. It starts on its own.`;
  }
  if (blocker?.kind === "localCap") {
    return `Queued for the local model — ${blocker.running} of ${blocker.cap} local model runs going. It starts on its own.`;
  }
  const ahead = blocker?.kind === "folder" ? blocker.ahead : (run.queuePosition ?? 0);
  return `Queued behind ${ahead} other run${ahead === 1 ? "" : "s"} for that folder — it starts on its own.`;
}

/** "a, b or c" — the guard summary reads as a sentence, not as a list. */
function joinClauses(parts: string[]): string {
  if (parts.length <= 1) return parts[0] ?? "";
  return `${parts.slice(0, -1).join(", ")} or ${parts[parts.length - 1]}`;
}

/** One line describing what a template will do, for the picker's hint. */
function describeTemplate(t: RunTemplateDTO, agents: AgentDTO[]): string {
  const parts: string[] = [
    t.budget.maxIterations === null
      ? "no cycle limit"
      : `${t.budget.maxIterations} ${t.budget.maxIterations === 1 ? "cycle" : "cycles"}`,
  ];
  if (t.budget.maxRunCostUSD !== null)
    parts.push(`up to ${fmtUSD(t.budget.maxRunCostUSD)}`);
  if (t.budget.maxDurationMinutes !== null)
    parts.push(`${t.budget.maxDurationMinutes} min`);
  if (t.budget.enforcement !== "between-cycles")
    parts.push(
      t.budget.enforcement === "live-resume"
        ? "stops cycles in flight, carries on next window"
        : "stops cycles in flight",
    );
  if (t.permissionMode !== "acceptEdits") parts.push(t.permissionMode);
  if (t.budget.continueAfterDone) parts.push("ignores DONE");
  // Named rather than counted, and said even when the agent has gone: a
  // template pointing at a deleted agent cannot start a run at all, and the
  // picker's own line is where that is cheapest to notice.
  if (t.agentId !== null) {
    const agent = agents.find((a) => a.id === t.agentId);
    parts.push(agent ? `with ${agent.name}` : "names a missing agent");
  }
  parts.push(
    t.folder === null ? "asks for a folder" : t.folder || "whole workspace",
  );
  return parts.join(" · ");
}

/* ------------------------------------------------------------------ */
/* The three decisions, as segmented controls                          */
/* ------------------------------------------------------------------ */

/**
 * Where an isolated run writes. Two options, so the pair fits in one control
 * and the consequence of the chosen one is spelled out beside it — as three
 * stacked radio cards these read as three more forms in a page of forms, and
 * the consequences of the options nobody picked were on screen permanently.
 */
type IsolationChoice = "worktree" | "direct";

const ISOLATION_OPTIONS: readonly SegmentedOption<IsolationChoice>[] = [
  { value: "worktree", label: "Own branch" },
  { value: "direct", label: "This folder" },
];

const ISOLATION_CONSEQUENCE: Record<IsolationChoice, string> = {
  worktree:
    "Its own checkout, started from the last commit and committing as it goes. Your uncommitted work stays where it is, and other runs can use this folder at the same time. Only the config files named in Settings are copied across — dependencies are the agent's job.",
  direct:
    "Claude edits the files you have open, uncommitted work included. No other run can use this folder, or anything under it, until this one finishes.",
};

/**
 * Least to most permissive, rather than the order the literals happen to be
 * declared in — the settings page orders the same four this way, because the
 * list is a scale and should read as one.
 */
const PERMISSION_OPTIONS: readonly SegmentedOption<string>[] = [
  { value: "plan", label: "Plan only" },
  { value: "default", label: "Ask first" },
  { value: "acceptEdits", label: "Edit files" },
  { value: "bypassPermissions", label: "Anything" },
];

const ENFORCEMENT_OPTIONS: readonly SegmentedOption<EnforcementModeDTO>[] = [
  { value: "between-cycles", label: "Between cycles" },
  { value: "live", label: "Stop mid-cycle" },
  { value: "live-resume", label: "Stop, then resume" },
];

/**
 * What the chosen permission mode lets an agent nobody is watching do.
 *
 * A segmented control shows the options and not their consequences, so the
 * selected one is written out under the row. A switch rather than a lookup map
 * because the value is a bare string: a mode from a build this one does not
 * know has to say so, rather than silently borrow acceptEdits' sentence.
 */
function permissionConsequence(mode: string): {
  text: ReactNode;
  tone: HintTone;
} {
  switch (mode) {
    case "plan":
      return {
        text: (
          <>
            <span className="mono">plan</span> — reads and plans; nothing on
            disk changes
          </>
        ),
        tone: "neutral",
      };
    case "default":
      return {
        text: (
          <>
            <span className="mono">default</span> — every tool call asks first,
            and there is nobody to answer, so the run sits there until a limit
            stops it
          </>
        ),
        tone: "warn",
      };
    case "acceptEdits":
      return {
        text: (
          <>
            <span className="mono">acceptEdits</span> — file edits and read-only
            commands go ahead. Anything else is refused, and the refusal is
            listed in the run log
          </>
        ),
        tone: "neutral",
      };
    case "bypassPermissions":
      return {
        text: (
          <>
            <span className="mono">bypassPermissions</span> — any command in the
            folder, deleting files and reaching the network included. Only for
            code and a container you are willing to have modified
          </>
        ),
        tone: "danger",
      };
    default:
      return {
        text: `“${mode}” is not one of the four modes this form offers — choose one before starting`,
        tone: "danger",
      };
  }
}

/* ------------------------------------------------------------------ */
/* Call-site pieces                                                    */
/* ------------------------------------------------------------------ */

/**
 * A field label with room for a provenance marker on the same line.
 *
 * `Field`'s own `label` prop renders inside `<label>`, and the marker is a
 * button — nesting one inside a label makes the label's own click target
 * ambiguous. So the head is composed here instead, matching `Field`'s label
 * typography exactly. The grouped rows below have no such problem: their marker
 * sits beside the control, in the row's trailing slot.
 */
function FieldHead({
  htmlFor,
  children,
  marker,
}: {
  htmlFor?: string;
  children: ReactNode;
  marker?: ReactNode;
}) {
  return (
    // A fixed height whether or not a marker is present, so a label does not
    // shift down the moment a field is overridden.
    <div className="mb-1 flex min-h-8 items-center justify-between gap-3">
      {/* `mb-0` is load-bearing: the legacy sheet puts 5px under every bare
          <label>, which in an items-center row lifts the text off centre. */}
      <label htmlFor={htmlFor} className="mb-0">
        <span className="text-xs font-medium text-ink-muted">{children}</span>
      </label>
      {marker}
    </div>
  );
}

/**
 * The way back to what the template — or this form's own default — asked for.
 *
 * Only ever rendered for a row that differs from the baseline. There was a
 * companion `from template` badge on every unchanged row, and it is gone: one
 * form has one baseline, so that badge said the same thing on every row it
 * appeared on, which is the repeated hint a group footnote exists to replace.
 * What varies — and so what is worth a marker — is an operator's edit of one.
 */
function ResetToBaseline({
  from,
  what,
  onReset,
}: {
  /**
   * "the template" / "that run", article included because the two differ, or
   * null when the baseline is the form's defaults.
   */
  from: string | null;
  what: string;
  onReset: () => void;
}) {
  return (
    <Button
      type="button"
      variant="secondary"
      size="compact"
      onClick={onReset}
      aria-label={`Reset ${what} to ${from ?? "the default"}`}
    >
      Reset
    </Button>
  );
}

export default function NewRunPage() {
  const router = useRouter();

  const [mounts, setMounts] = useState<WorkspaceMountDTO[]>([]);
  const [allFolders, setAllFolders] = useState<WorkspaceFolderDTO[]>([]);
  // Three states for `RunFormState.foldersRead`'s reason. A failed read used to
  // end in `mounts` empty and the list marked loaded, which drew "No workspace
  // is mounted" and sent the operator to reconfigure the container over a
  // request that had failed.
  const [foldersRead, setFoldersRead] = useState<
    { state: "loading" } | { state: "ok" } | { state: "failed"; error: string }
  >({ state: "loading" });
  const foldersLoaded = foldersRead.state === "ok";
  const [settings, setSettings] = useState<SettingsDTO | null>(null);
  const [usage, setUsage] = useState<UsageResponse | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  // Why the picker below may not be showing the operator's own default. Set
  // once, by the read that failed, and never cleared: nothing retries it.
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [started, setStarted] = useState<RunDTO | null>(null);

  const [mountId, setMountId] = useState(DEFAULT_VALUES.mountId);
  const [folder, setFolder] = useState(DEFAULT_VALUES.folder);
  const [prompt, setPrompt] = useState(DEFAULT_VALUES.prompt);
  const [isolate, setIsolate] = useState(DEFAULT_VALUES.isolate);
  const [permissionMode, setPermissionMode] = useState(
    DEFAULT_VALUES.permissionMode,
  );
  const [agentId, setAgentId] = useState(DEFAULT_VALUES.agentId);
  const [model, setModel] = useState(DEFAULT_VALUES.model);
  // Deliberately outside `FormValues`, so it is outside the baseline and the
  // per-row reset with it. Those answer "is this still what the template
  // asked for", and a template can never ask: per-template opt-in is option D
  // and was not the one chosen. Copying a run does not seed it either, because
  // a run's own value may be `null` — "not recorded" — which has no seat on a
  // control whose every option is a claim. A reset offering to put back a
  // provider nothing ever named would be inventing provenance.
  const [provider, setProvider] = useState(DEFAULT_PROVIDER);
  /**
   * The local provider's sign-in, for whether it can be offered and what its
   * model is. Null until read; a failed read leaves it null, which offers the
   * option disabled — the door refuses a signed-out local run either way.
   */
  const [localSignIn, setLocalSignIn] = useState<LocalProviderDTO | null>(null);
  useEffect(() => {
    void (async () => {
      const res = await jsonRequest<LocalProviderDTO>("/api/local-provider");
      if (res.ok) setLocalSignIn(res.data);
    })();
  }, []);
  const [iterationsCapped, setIterationsCapped] = useState(
    DEFAULT_VALUES.iterationsCapped,
  );
  const [maxIterations, setMaxIterations] = useState(
    DEFAULT_VALUES.maxIterations,
  );
  const [costLimited, setCostLimited] = useState(DEFAULT_VALUES.costLimited);
  const [maxRunCostUSD, setMaxRunCostUSD] = useState(
    DEFAULT_VALUES.maxRunCostUSD,
  );
  const [tokensLimited, setTokensLimited] = useState(DEFAULT_VALUES.tokensLimited);
  const [maxRunTokens, setMaxRunTokens] = useState(DEFAULT_VALUES.maxRunTokens);
  const [maxSessionFraction, setMaxSessionFraction] = useState(
    DEFAULT_VALUES.maxSessionFraction,
  );
  const [maxWeeklyFraction, setMaxWeeklyFraction] = useState(
    DEFAULT_VALUES.maxWeeklyFraction,
  );
  const [timeLimited, setTimeLimited] = useState(DEFAULT_VALUES.timeLimited);
  const [maxDurationMinutes, setMaxDurationMinutes] = useState(
    DEFAULT_VALUES.maxDurationMinutes,
  );
  const [enforcement, setEnforcement] = useState<EnforcementModeDTO>(
    DEFAULT_VALUES.enforcement,
  );
  const [continueAfterDone, setContinueAfterDone] = useState(
    DEFAULT_VALUES.continueAfterDone,
  );

  /** What the form was last filled from, and what "reset" puts back. */
  const [baseline, setBaseline] = useState<Baseline>({
    kind: "defaults",
    values: DEFAULT_VALUES,
  });

  // Templates. `templateName` is the save box rather than a mirror of the
  // picker: typing a name that already exists is how an edit is expressed, and
  // the save button says which of the two it will do.
  const [templates, setTemplates] = useState<RunTemplateDTO[]>([]);
  // The saved registry and the definitions on disk this app did not write. Both
  // come off one payload so no two surfaces can describe the set differently.
  // `agentsLoaded` is what tells "this template names an agent that is gone"
  // from "the list has not arrived yet" — the second must not raise the first.
  const [agents, setAgents] = useState<AgentDTO[]>([]);
  const [ambientAgents, setAmbientAgents] = useState<AmbientAgentDTO[]>([]);
  const [agentsLoaded, setAgentsLoaded] = useState(false);
  const [templateId, setTemplateId] = useState("");
  const [templateName, setTemplateName] = useState("");
  const [rememberFolder, setRememberFolder] = useState(true);
  const [templateNote, setTemplateNote] = useState<string | null>(null);
  const [templateError, setTemplateError] = useState<string | null>(null);
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [armedDelete, setArmedDelete] = useState(false);
  // Where the two settings that decide what an unattended agent may do came
  // from, when a template or a copied run supplied them rather than this
  // operator, just now; null otherwise. Cleared the moment either control is
  // touched — after that it is their choice, and a banner saying otherwise
  // would be wrong. The source rides with each flag because the notice names
  // it, and "Start another like this" fills this form from a run.
  const [carriedEnforcement, setCarriedEnforcement] = useState<SeedKind | null>(
    null,
  );
  const [carriedPermission, setCarriedPermission] = useState<SeedKind | null>(
    null,
  );

  // Validation state. `touched` is per control and set on blur; `attempted`
  // covers the whole form and is set by a Start that could not go through.
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [attempted, setAttempted] = useState(false);

  // Set before any fetch is issued, so the loaders below can tell "nobody has
  // chosen yet" from "a seed is on its way". Without it the mount default and
  // the settings default race a seed that arrives later and win or lose
  // depending on the connection.
  const seeded = useRef(false);
  // Whether anything other than this form's own default has answered the
  // permission question yet — a manual pick or an applied seed. `seeded` covers
  // only the `?from=` case, so without this the settings read landing a moment
  // later replaced a choice the operator had already made. A ref rather than
  // state because the loader below closes over the first render: a `useState`
  // value read in there is `false` for ever.
  const permissionTouched = useRef(false);
  // The same question for the agent, and it needs its own ref for the same
  // reason: the settings read and the agent list both land after an arbitrary
  // delay, so a default arriving late must not overwrite a template's agent or
  // a pick the operator has already made.
  const agentTouched = useRef(false);
  // Belt to the disabled attribute's braces: a second submit can only come from
  // a key repeat inside the same tick, which no re-render has happened for yet.
  const inFlight = useRef(false);
  // What ⌘↩ submits. The shell's one keyboard listener deliberately binds
  // nothing to that chord — see `isCommitChord` — so a page's own commit
  // shortcut keeps working while the task textarea holds focus, which is where
  // Return is a newline and the operator is standing when they finish.
  const formRef = useRef<HTMLFormElement>(null);

  // Through `jsonRequest` for the reason the `/api/settings` read below gives:
  // a non-2xx answer carries a JSON body, so a raw `r.json()` resolved it as a
  // list with no mounts in it.
  async function loadFolders() {
    const res = await jsonRequest<FoldersResponse>("/api/folders");
    if (!res.ok) {
      setFoldersRead({
        state: "failed",
        error: pollFailureMessage(res.status, res.error),
      });
      return;
    }
    const d = res.data;
    setMounts(d.mounts ?? []);
    setAllFolders(d.folders ?? []);
    setFoldersRead({ state: "ok" });
    // Prefer the first mount that actually has something in it, so a
    // configured-but-empty mount does not look like the whole UI is broken.
    const first =
      d.mounts?.find((m) => m.available && m.folderCount > 0) ??
      d.mounts?.find((m) => m.available) ??
      d.mounts?.[0];
    if (first && !seeded.current) {
      // Only into an empty picker: a retry lands after an arbitrary delay, and
      // a template applied while the list could not be read has already named
      // its mount.
      setMountId((current) => current || first.id);
      // The baseline moves with it. This form chose the mount, not the
      // operator, so marking it "changed" would be the page reporting its
      // own default back as an override.
      setBaseline((b) =>
        b.kind === "defaults"
          ? { ...b, values: { ...b.values, mountId: first.id } }
          : b,
      );
    }
  }

  function retryFolders() {
    setFoldersRead({ state: "loading" });
    void loadFolders();
  }

  useEffect(() => {
    // Read from `window` rather than `useSearchParams`, which would force this
    // page behind a Suspense boundary purely to read one optional parameter.
    // Synchronous, so the guard below is in place before anything is fetched.
    const seedRunId = new URLSearchParams(window.location.search).get("from");
    if (seedRunId) seeded.current = true;

    void loadFolders();

    // Through `jsonRequest` rather than a raw `fetch`, because this is the one
    // read on the page whose failure decides what an unattended agent may do,
    // and it had two silent paths: a non-2xx answer carries a JSON body
    // (`middleware.ts` answers 401 with one), so `r.json()` resolved, the guard
    // below found no `defaultPermissionMode` and simply skipped; and a rejected
    // fetch went to a `.catch` that did nothing. Either way the picker was left
    // on this form's own `acceptEdits` — the *more* permissive value — with
    // nothing on the page saying so. Read-time narrowing of this setting must
    // never widen what is permitted, the rule `rowToTemplate` and `chatGuards`
    // already apply to the same value. Folding both onto one branch is what
    // makes the failure sayable at all.
    void (async () => {
      const res = await jsonRequest<{ settings?: SettingsDTO }>("/api/settings");
      const loaded = res.ok ? res.data.settings : undefined;
      if (!loaded) {
        // A 200 with no `settings` in it is the same failure by a third door:
        // `setSettings(undefined)` leaves every other setting this form reads
        // at its fallback as well.
        setSettingsError(
          res.ok
            ? pollFailureMessage(200, "no settings in the answer")
            : pollFailureMessage(res.status, res.error),
        );
        return;
      }
      setSettings(loaded);
      // Only while nothing else has answered the question. This lands after an
      // arbitrary delay, so a global default arriving late must not overwrite a
      // template's mode or a pick the operator has already made.
      if (
        loaded.defaultPermissionMode &&
        !seeded.current &&
        !permissionTouched.current
      ) {
        setPermissionMode(loaded.defaultPermissionMode);
        setBaseline((b) =>
          b.kind === "defaults"
            ? {
                ...b,
                values: {
                  ...b.values,
                  permissionMode: loaded.defaultPermissionMode,
                },
              }
            : b,
        );
      }
    })();

    // The next three through `jsonRequest` for the same non-2xx body. A 401's
    // `{ error }` stored as the usage snapshot made `usage?.snapshot.session`
    // throw during render.
    void (async () => {
      const res = await jsonRequest<UsageResponse>("/api/usage");
      if (res.ok) setUsage(res.data);
    })();

    void (async () => {
      const res = await jsonRequest<{ templates?: RunTemplateDTO[] }>(
        "/api/templates",
      );
      if (res.ok) setTemplates(res.data.templates ?? []);
    })();

    void (async () => {
      const res = await jsonRequest<{
        agents?: AgentDTO[];
        ambient?: AmbientAgentDTO[];
      }>("/api/agents");
      // A failed read leaves the picker empty and `agentsLoaded` false, so a
      // template naming an agent is never reported as naming a missing one on
      // the strength of a list that did not arrive. The run door still refuses
      // it by name, which is the answer that guards anything.
      if (!res.ok) return;
      setAgents(res.data.agents ?? []);
      setAmbientAgents(res.data.ambient ?? []);
      setAgentsLoaded(true);
    })();

    if (seedRunId) {
      fetch(`/api/runs/${seedRunId}`, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          const run = d?.run as RunDTO | undefined;
          if (!run) return;
          applySeed(
            seedFromRun(run),
            "run",
            `Copied from run ${run.id.slice(0, 8)}`,
          );
        })
        .catch(() => void 0);
    }
    // Runs once. `applySeed` and `loadFolders` only call setters and read
    // refs, all of which are stable.
  }, []);

  /**
   * The default agent, applied once both reads have landed.
   *
   * Two arrivals rather than one, so it cannot be folded into the settings
   * loader: the id is on `/api/settings` and whether it still names anything is
   * on `/api/agents`, and applying it before the second would put an id in the
   * picker that the form could not describe.
   *
   * A default whose agent has since been deleted leaves the form on no agent
   * and says so. That is not the registry's "never fall back to none" rule
   * bending — that rule is about a run whose operator *named* one, and it
   * still holds at the door this form posts to. A pre-filled
   * field nobody has looked at is not a naming, and the alternative is a
   * new-run page that refuses every run until somebody visits Settings.
   */
  const [defaultAgentGone, setDefaultAgentGone] = useState(false);
  useEffect(() => {
    const id = settings?.defaultAgentId ?? null;
    if (!id || !agentsLoaded) return;
    // A seeded form has already been told which agent to carry — by a template
    // or by the run it was copied from — and a global default must not overrule
    // either, any more than it overrules a pick already made.
    if (seeded.current || agentTouched.current) return;

    const found = agents.find((a) => a.id === id);
    if (!found || !found.usable) {
      setDefaultAgentGone(true);
      return;
    }
    setDefaultAgentGone(false);
    setAgentId(id);
    // Into the baseline as well, so the row is not marked as an edit the
    // operator made. Same treatment `defaultPermissionMode` gets.
    setBaseline((b) =>
      b.kind === "defaults"
        ? { ...b, values: { ...b.values, agentId: id } }
        : b,
    );
  }, [settings, agents, agentsLoaded]);

  const activeMount = useMemo(
    () => mounts.find((m) => m.id === mountId) ?? null,
    [mounts, mountId],
  );
  const folders = useMemo(
    () => allFolders.filter((f) => f.mountId === mountId),
    [allFolders, mountId],
  );
  const selectedFolder = useMemo(
    () => folders.find((f) => f.path === folder) ?? null,
    [folders, folder],
  );
  const selectedTemplate = useMemo(
    () => templates.find((t) => t.id === templateId) ?? null,
    [templates, templateId],
  );
  const selectedAgent = useMemo(
    () => agents.find((a) => a.id === agentId) ?? null,
    [agents, agentId],
  );
  // An id the registry does not have. Kept in state rather than cleared: falling
  // back to no agent is exactly what the run door refuses to do, and a form that
  // did it silently would start the run this page exists to stop.
  const agentMissing = agentsLoaded && agentId !== "" && selectedAgent === null;
  const ambientLine = useMemo(
    // One sentence for this picker and the workflow canvas's — see
    // `describeAmbientAgents`.
    () => describeAmbientAgents(ambientAgents),
    [ambientAgents],
  );
  // Case-insensitive, because the unique index on the name is. Without it the
  // button would offer to create a template the server then refuses.
  const nameTaken = useMemo(() => {
    const name = templateName.trim().toLowerCase();
    return name !== "" && templates.some((t) => t.name.toLowerCase() === name);
  }, [templates, templateName]);

  // Isolation needs a repository to branch from. Offering the choice on a plain
  // folder would promise parallelism the folder cannot give. The whole workspace
  // is offered it when the mount root is a repository.
  const canIsolate =
    folder === "" ? activeMount?.isGitRepo === true : selectedFolder?.isGitRepo === true;
  // `probeIsolation`'s own answer, carried on the folder listing: a mount root
  // repository that does not ignore the checkout store puts a run asking for a
  // checkout, on the root or below it, in the folder instead. It used to be said
  // only in the run's log, after it had started in the operator's checkout. The
  // choice is still sent as made, so the server decides on what is true at
  // admission and a `.gitignore` line added in between is honoured.
  const storeUnignored = canIsolate && activeMount?.checkoutStoreUnignored === true;
  const isolated = canIsolate && isolate && !storeUnignored;

  const occupant = isolated ? null : (selectedFolder?.busyRunId ?? null);
  // The root's figure counts runs in checkout slots too, which a run in a slot
  // of its own does not wait for.
  const rootOccupant = folder === "" && !isolated ? (activeMount?.busyRunId ?? null) : null;
  // A parked run has yielded the folder, so this is worth saying but is not a
  // wait — hence separate from the two above, which are.
  const parked = isolated ? null : (selectedFolder?.parkedRunId ?? null);
  const rootParked = folder === "" && !isolated ? (activeMount?.parkedRunId ?? null) : null;

  const sessionUnreadable = windowGuardUnreadable(
    maxSessionFraction,
    usage?.snapshot.session ?? null,
  );
  const weeklyUnreadable = windowGuardUnreadable(
    maxWeeklyFraction,
    usage?.snapshot.weekly ?? null,
  );
  const weeklyRolling = settings != null && settings.weeklyAnchor == null;
  const live = enforcement !== "between-cycles";
  const resuming = enforcement === "live-resume";
  // A spending limit that has to be read while a cycle is still running. The
  // run turns on Claude Code's per-request reporting for itself in that case,
  // because nothing else knows what this run has spent before its cycle ends.
  const liveSpendGuard = live && costLimited;
  const noTerminus = !iterationsCapped && !timeLimited;
  const noMountsUsable = foldersLoaded && !mounts.some((m) => m.available);
  const guardInterval = settings?.liveGuardIntervalSeconds ?? 60;

  /**
   * What each limit will actually mean on the wire.
   *
   * Blank, zero and negative are all `null` to `normalizePolicy` — which for
   * the two dollar-and-clock limits is *no limit at all*, not the number that
   * was there before. So the summary reads them the same way rather than
   * printing whatever is in the box.
   */
  // Named because the refusals read it too, and a second `positive()` call
  // there could disagree with the figure the summary is showing.
  const effIterations = positive(maxIterations);
  const effCycles = iterationsCapped
    ? Math.max(1, Math.floor(effIterations ?? 1))
    : null;
  const effCost = costLimited ? positive(maxRunCostUSD) : null;
  const effMinutes = timeLimited ? positive(maxDurationMinutes) : null;
  const effSessionPct = positive(maxSessionFraction);
  const effWeeklyPct = positive(maxWeeklyFraction);

  const current: FormValues = {
    mountId,
    folder,
    prompt,
    isolate,
    permissionMode,
    agentId,
    model,
    iterationsCapped,
    maxIterations,
    costLimited,
    maxRunCostUSD,
    // Only a Codex run is offered the row, so only a Codex run may send it: a
    // switch left on before the provider changed must not cap a Claude run
    // under a limit its form no longer shows.
    tokensLimited: provider === "codex" && tokensLimited,
    maxRunTokens,
    timeLimited,
    maxDurationMinutes,
    maxSessionFraction,
    maxWeeklyFraction,
    enforcement,
    continueAfterDone,
  };

  // The Codex list, empty until Codex model discovery has listed the account's
  // models — and while it is empty the Codex model field stays free text.
  const codexCatalogue = settings?.codexModelCatalogue ?? [];

  // What a blank model field resolves to, by label, for the Claude picker's
  // "Inherit" option. Display only — `modelFromForm` sends nothing when the
  // field is blank so that `createRun` applies the fallback when Start is
  // pressed, not the one that was true when the page loaded. The agent's model
  // comes first because `createRun` freezes it ahead of the default.
  const inheritedModel =
    (provider === "claude" ? selectedAgent?.model : null) || settings?.defaultModel || null;

  const rowChanged = (row: RowId) =>
    ROW_FIELDS[row].some((k) => current[k] !== baseline.values[k]);

  /** "the template" / "that run", or null when the form is on its own defaults. */
  const baselineFrom =
    baseline.kind === "defaults"
      ? null
      : baseline.kind === "template"
        ? "the template"
        : "that run";

  function restoreRow(row: RowId) {
    const b = baseline.values;
    // Restoring puts back the notice the baseline raised, and the form's own
    // defaults raise none.
    const from = baseline.kind === "defaults" ? null : baseline.kind;
    switch (row) {
      case "task":
        setPrompt(b.prompt);
        break;
      case "where":
        setMountId(b.mountId);
        setFolder(b.folder);
        break;
      case "agent":
        setAgentId(b.agentId);
        break;
      case "model":
        setModel(b.model);
        break;
      case "isolate":
        setIsolate(b.isolate);
        break;
      case "permission":
        setPermissionMode(b.permissionMode);
        setCarriedPermission(
          b.permissionMode === "bypassPermissions" ? from : null,
        );
        break;
      case "cycles":
        setIterationsCapped(b.iterationsCapped);
        setMaxIterations(b.maxIterations);
        break;
      case "cost":
        setCostLimited(b.costLimited);
        setMaxRunCostUSD(b.maxRunCostUSD);
        break;
      case "tokens":
        setTokensLimited(b.tokensLimited);
        setMaxRunTokens(b.maxRunTokens);
        break;
      case "time":
        setTimeLimited(b.timeLimited);
        setMaxDurationMinutes(b.maxDurationMinutes);
        break;
      case "session":
        setMaxSessionFraction(b.maxSessionFraction);
        break;
      case "weekly":
        setMaxWeeklyFraction(b.maxWeeklyFraction);
        break;
      case "enforcement":
        setEnforcement(b.enforcement);
        setCarriedEnforcement(b.enforcement !== "between-cycles" ? from : null);
        break;
      case "afterDone":
        setContinueAfterDone(b.continueAfterDone);
        break;
    }
  }

  /** The way back to the baseline, beside the control that departed from it. */
  function mark(row: RowId): ReactNode {
    // With no template in play the only thing worth saying is that a guard is
    // no longer its default — and the task and the folder have no default to
    // depart from, so they say nothing at all.
    if (!rowChanged(row)) return null;
    if (baselineFrom === null && !GUARD_ROWS.has(row)) return null;
    return (
      <ResetToBaseline
        from={baselineFrom}
        what={ROW_LABEL[row]}
        onReset={() => restoreRow(row)}
      />
    );
  }

  /* ---------------------------------------------------------------- */
  /* Validation                                                        */
  /* ---------------------------------------------------------------- */

  const problems = runFormProblems({
    mountId,
    foldersRead: foldersRead.state,
    hasActiveMount: activeMount !== null,
    noMountsUsable,
    prompt,
    agentMissing,
    selectedAgent,
    iterationsCapped,
    effIterations,
    costLimited,
    effCost,
    timeLimited,
    effMinutes,
    noTerminus,
    maxSessionFraction,
    effSessionPct,
    maxWeeklyFraction,
    effWeeklyPct,
  });

  const visible = problems.filter(
    (p) => p.immediate || attempted || touched[p.focus],
  );
  const problemFor = (focus: string) => visible.find((p) => p.focus === focus);

  const touch = (id: string) => () =>
    setTouched((t) => (t[id] ? t : { ...t, [id]: true }));

  function focusControl(id: string) {
    const el = document.getElementById(id);
    if (!el) return;
    el.focus();
    el.scrollIntoView({ block: "center" });
  }

  // Switching mounts invalidates the selected subfolder — fall back to the
  // mount's own root rather than carrying a path that lives somewhere else.
  function selectMount(id: string) {
    setMountId(id);
    setFolder("");
  }

  /**
   * Fill the form from a template or an earlier run.
   *
   * A limit that is off keeps whatever number is already in its box, so
   * switching it back on offers a sensible figure rather than an empty field
   * that reads as zero — which is why the baseline is the *result* of applying
   * the seed rather than the seed itself.
   */
  function applySeed(seed: FormSeed, kind: SeedKind, note: string) {
    const b = seed.budget;
    const next: FormValues = {
      // A seed with no mount leaves the picker alone: it is saying "ask me",
      // and moving the selection would be answering on the operator's behalf.
      mountId: seed.mountId ?? mountId,
      folder: seed.mountId ? (seed.folder ?? "") : folder,
      prompt: seed.prompt,
      isolate: seed.isolate,
      permissionMode: seed.permissionMode,
      agentId: seed.agentId ?? "",
      // A seed that names no model blanks the field rather than leaving what
      // is in it: every other answer here is replaced wholesale, and a model
      // surviving a template that names none would be the one value on the form
      // the operator could not see the provenance of.
      model: seed.model ?? "",
      iterationsCapped: b.maxIterations !== null,
      maxIterations:
        b.maxIterations !== null ? String(b.maxIterations) : maxIterations,
      costLimited: b.maxRunCostUSD !== null,
      maxRunCostUSD:
        b.maxRunCostUSD !== null ? String(b.maxRunCostUSD) : maxRunCostUSD,
      tokensLimited: b.maxRunTokens !== null,
      maxRunTokens:
        b.maxRunTokens !== null ? String(b.maxRunTokens) : maxRunTokens,
      timeLimited: b.maxDurationMinutes !== null,
      maxDurationMinutes:
        b.maxDurationMinutes !== null
          ? String(b.maxDurationMinutes)
          : maxDurationMinutes,
      maxSessionFraction: pctField(b.maxSessionFraction),
      maxWeeklyFraction: pctField(b.maxWeeklyFraction),
      enforcement: b.enforcement,
      continueAfterDone: b.continueAfterDone === true,
    };

    // Left alone rather than written back when the seed names no mount: this
    // runs from a `?from=` loader whose closure holds the values as they were
    // at first render, and re-setting them would clobber anything chosen since.
    if (seed.mountId) {
      setMountId(next.mountId);
      setFolder(next.folder);
    }
    setPrompt(next.prompt);
    setIsolate(next.isolate);
    setPermissionMode(next.permissionMode);
    setAgentId(next.agentId);
    setModel(next.model);
    setIterationsCapped(next.iterationsCapped);
    setMaxIterations(next.maxIterations);
    setCostLimited(next.costLimited);
    setMaxRunCostUSD(next.maxRunCostUSD);
    setTokensLimited(next.tokensLimited);
    setMaxRunTokens(next.maxRunTokens);
    setTimeLimited(next.timeLimited);
    setMaxDurationMinutes(next.maxDurationMinutes);
    setMaxSessionFraction(next.maxSessionFraction);
    setMaxWeeklyFraction(next.maxWeeklyFraction);
    setEnforcement(next.enforcement);
    setContinueAfterDone(next.continueAfterDone);
    setBaseline({ kind, values: next });

    // The two that decide what an unattended agent may do. Applied, but
    // announced — see the notices beside the controls themselves.
    setCarriedEnforcement(b.enforcement !== "between-cycles" ? kind : null);
    setCarriedPermission(
      seed.permissionMode === "bypassPermissions" ? kind : null,
    );
    // A template's mode is narrowed on save, on read and again by POST
    // /api/runs; a global default landing on top of it a moment later would
    // undo all three.
    permissionTouched.current = true;
    // Same for the agent: a template that names one — or names none
    // deliberately — has answered the question, and the settings default must
    // not answer it again a moment later.
    agentTouched.current = true;
    // The seed decided, so a warning about the *default* being gone no longer
    // describes this form.
    setDefaultAgentGone(false);

    setTemplateNote(note);
    setTemplateError(null);
    setStarted(null);
    setFormError(null);
  }

  function pickTemplate(id: string) {
    setTemplateId(id);
    setArmedDelete(false);
    const t = templates.find((x) => x.id === id);
    if (!t) {
      setTemplateNote(null);
      setTemplateError(null);
      setCarriedEnforcement(null);
      setCarriedPermission(null);
      return;
    }
    applySeed(t, "template", `Loaded “${t.name}”`);
    setTemplateName(t.name);
    setRememberFolder(t.folder !== null);
  }

  async function saveTemplate() {
    // Start's refusals about the limits and the window guards, said the way
    // Start says them. The server refuses a blank limit as well, but a template
    // saved past one would carry no cap into the chat and the canvas, and only
    // here can the sentence land beside the box that caused it; a guard typed
    // above 100 is refused here for a worse reason, because nothing refuses it
    // anywhere else — `normalizePolicy` divides anything over 1 by a hundred
    // again, so the stored template parks every run the chat or the canvas
    // inherits from it almost at once.
    const refused = [
      ...limitProblems({
        iterationsCapped,
        effIterations,
        costLimited,
        effCost,
        timeLimited,
        effMinutes,
        noTerminus,
      }),
      ...guardProblems({
        maxSessionFraction,
        effSessionPct,
        maxWeeklyFraction,
        effWeeklyPct,
      }),
    ];
    if (refused.length > 0) {
      setTouched((t) => ({
        ...t,
        ...Object.fromEntries(refused.map((p) => [p.focus, true])),
      }));
      // An earlier "Saved" left under the button would read as this press's.
      setTemplateNote(null);
      setTemplateError(null);
      requestAnimationFrame(() => focusControl(refused[0].focus));
      return;
    }

    const name = templateName.trim();
    // Typing an existing name is how an edit is asked for. Matched
    // case-insensitively because the unique index is, so the alternative is a
    // "already exists" refusal on a name that looks like the one in the box.
    const existing = templates.find(
      (t) => t.name.toLowerCase() === name.toLowerCase(),
    );
    setSavingTemplate(true);
    setTemplateError(null);
    setTemplateNote(null);
    try {
      const res = await fetch(
        existing ? `/api/templates/${existing.id}` : "/api/templates",
        {
          method: existing ? "PUT" : "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name,
            prompt,
            // Both or neither: a path means nothing without the mount it is
            // relative to. Off means the template asks for a folder each time.
            mountId: rememberFolder ? mountId : null,
            folder: rememberFolder ? folder : null,
            // Stored raw rather than gated through `canIsolate`, which is about
            // the folder selected right now. The run form re-gates it against
            // whatever folder the template is eventually used on.
            isolate,
            permissionMode,
            // "" is the picker's own "no agent", and the column's null is the
            // same absence — collapsed here rather than stored as an empty id.
            agentId: agentId || null,
            // An explicit null rather than `modelFromForm`'s absent key, which
            // is the difference between the two doors: a blank field on a run
            // means "let `createRun` fall back", where on a template it means
            // "this template names no model" and has to overwrite whatever the
            // row held before. `normalizeTemplateInput` trims it.
            model: model || null,
            budget: budgetFromForm(current),
          }),
        },
      );
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? "Failed to save the template");
      const saved = json.template as RunTemplateDTO;
      setTemplates((prev) =>
        [...prev.filter((t) => t.id !== saved.id), saved].sort((a, b) =>
          a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
        ),
      );
      setTemplateId(saved.id);
      setTemplateNote(
        existing ? `Updated “${saved.name}”` : `Saved “${saved.name}”`,
      );
      // What is on screen is now this template, verbatim — so it is the
      // baseline, and nothing on the form is an override of it any more.
      setBaseline({ kind: "template", values: current });
    } catch (err) {
      setTemplateError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingTemplate(false);
    }
  }

  async function removeTemplate() {
    const t = templates.find((x) => x.id === templateId);
    if (!t) return;
    // Two clicks rather than a dialog: the prompt inside a template is the
    // thing this feature exists to stop people losing, and the rest of the app
    // arms nothing. This one is worth arming.
    if (!armedDelete) {
      setArmedDelete(true);
      return;
    }
    setArmedDelete(false);
    setTemplateError(null);
    try {
      const res = await fetch(`/api/templates/${t.id}`, { method: "DELETE" });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        throw new Error(json.error ?? "Failed to delete the template");
      }
      setTemplates((prev) => prev.filter((x) => x.id !== t.id));
      setTemplateId("");
      setTemplateNote(
        `Deleted “${t.name}”. The form still holds its settings.`,
      );
    } catch (err) {
      setTemplateError(err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * ⌘↩ from anywhere in the pane, including the task textarea.
   *
   * `requestSubmit` rather than calling `submit` directly, so the chord and the
   * button go through one code path — including the `noValidate` form's own
   * submit event, which is where every guard below hangs.
   */
  function onFormKeyDown(e: React.KeyboardEvent<HTMLFormElement>) {
    if (!isCommitChord(e)) return;
    e.preventDefault();
    formRef.current?.requestSubmit();
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (inFlight.current || submitting) return;

    // Everything the server would refuse, said here instead of after a
    // round-trip. The server stays the authority; this is the same answer,
    // sooner and next to the field that caused it.
    setAttempted(true);
    if (problems.length > 0) {
      const first = problems[0];
      // After the render that draws the error beside the field, so the control
      // it names is the one the operator lands on.
      requestAnimationFrame(() => focusControl(first.focus));
      return;
    }

    inFlight.current = true;
    setSubmitting(true);
    setFormError(null);
    setStarted(null);
    try {
      const res = await fetch("/api/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          mountId,
          folder,
          prompt,
          permissionMode,
          isolate: canIsolate ? isolate : false,
          // An id, never a definition: the registry is where an agent comes
          // from, and the door refuses one that is not in it rather than
          // starting a run that quietly is not the agent it was asked to be —
          // which under `--agent` is a run that would fail at the spawn.
          agentId: agentId || null,
          // Spread, so a blank field contributes no `model` key at all and
          // `createRun` reaches its `?? settings.defaultModel` — which is the
          // whole of what "blank means whatever Settings says" is made of.
          ...modelFromForm(model),
          provider,
          budget: budgetFromForm(current),
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? "Failed to start run");
      setStarted(json.run as RunDTO);
      setPrompt("");
      setAttempted(false);
      setTouched({});
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  /* ---------------------------------------------------------------- */
  /* The guard summary — the one line that leads the limits card       */
  /* ---------------------------------------------------------------- */

  const stopParts: string[] = [];
  if (effCycles !== null)
    stopParts.push(`${effCycles} work ${effCycles === 1 ? "cycle" : "cycles"}`);
  if (effCost !== null) stopParts.push(fmtUSD(effCost));
  if (effMinutes !== null) stopParts.push(humanMinutes(effMinutes));

  // A spending limit is not a terminus and the summary must not read as though
  // it were: this run's own spend stops accruing the moment a cycle is killed
  // before it reports, so only the cycle count and the clock only move one way.
  const hasTerminus = effCycles !== null || effMinutes !== null;
  const summaryLead = !hasTerminus
    ? "Nothing would end this run."
    : stopParts.length === 1
      ? `Stops after ${stopParts[0]}.`
      : `Stops after ${joinClauses(stopParts)} — whichever comes first.`;

  const windowLines: string[] = [];
  if (effSessionPct !== null && effSessionPct <= 100) {
    windowLines.push(
      resuming
        ? `Steps aside when your 5-hour window reaches ${effSessionPct}%, and picks up again in the next one.`
        : `Stops when your 5-hour window reaches ${effSessionPct}%.`,
    );
  }
  if (effWeeklyPct !== null && effWeeklyPct <= 100) {
    windowLines.push(`Stops when your weekly window reaches ${effWeeklyPct}%.`);
  }

  // Both live modes say "tighter, not exact" in as many words: a mid-cycle
  // check is bounded by one model turn plus one interval plus the kill, and
  // copy that implies a hard cut-off would be describing a guard this app
  // cannot offer.
  const enforcementLine =
    enforcement === "between-cycles"
      ? "Limits and guards are read before each cycle, so the cycle already running always finishes — and the run can overshoot by one cycle."
      : resuming
        ? `Limits and guards are also read about every ${guardInterval}s while Claude is working, and that cycle's work is lost — tighter than waiting for the cycle to end, but still not an exact cut-off. The 5-hour guard parks the run instead of ending it; the weekly guard and every limit still end it.`
        : `Limits and guards are also read about every ${guardInterval}s while Claude is working, and that cycle's work is lost. Tighter than waiting for the cycle to end, but still not an exact cut-off.`;

  const folderLabel = folder || activeMount?.label || "this workspace";
  const permission = permissionConsequence(permissionMode);

  return (
    <>
      <div className="mb-5">
        <h1 className="mb-1 text-xl font-semibold tracking-tight">New run</h1>
      </div>

      {noMountsUsable && (
        <Notice tone="warn">
          <strong>No workspace is mounted.</strong> Check{" "}
          <span className="mono">UF_WORKSPACE</span> in{" "}
          <span className="mono">.env</span> and the volumes in{" "}
          <span className="mono">docker-compose.yml</span>.
        </Notice>
      )}

      {/* Never the notice above: a read that failed says nothing about what is
          mounted, and pointing at `.env` over it sends the operator off to
          reconfigure a container that may be fine. */}
      <div role="alert">
        {foldersRead.state === "failed" && (
          <Notice tone="warn">
            <strong>The workspace list could not be read.</strong>{" "}
            {foldersRead.error}
            <ButtonRow className="mt-2.5">
              <Button variant="secondary" onClick={retryFolders}>
                Try again
              </Button>
            </ButtonRow>
          </Notice>
        )}
      </div>

      {/* The read that decides what an agent may do, and it failed. Said here
          rather than swallowed, because the value left in the picker is this
          form's own default and it is the more permissive of the two. */}
      {settingsError && (
        <Notice tone="warn">
          <strong>Your settings could not be read.</strong> {settingsError} What
          it may do without asking, below, is this form&rsquo;s built-in default
          rather than your{" "}
          <span className="mono">defaultPermissionMode</span> — check it before
          starting.
        </Notice>
      )}

      {/* Own validation, not the browser's: a native bubble points at one field
          and vanishes, where these stay next to the field and say what to do. */}
      <form ref={formRef} onSubmit={submit} onKeyDown={onFormKeyDown} noValidate>
        <Card className="mb-4" emphasis="primary">
          <CardTitle>What to work on</CardTitle>

          <ListGroup className="mb-4">
            {templates.length > 0 && (
              <ListRow
                htmlFor="tpl"
                label="Template"
                description={
                  selectedTemplate
                    ? describeTemplate(selectedTemplate, agents)
                    : "Fills in everything below"
                }
              >
                {/* The width is on a wrapper, never on the control: `Select`
                    already states `w-full`, and two width utilities on one
                    element resolve by stylesheet order, not class order. Below
                    `md` it is the wrapped line itself rather than a pixel
                    figure: `ListRow`'s control side used to be `shrink-0`, so a
                    percentage resolved against a shrink-to-fit box and did
                    nothing, and every wide control on this form wrote 288px
                    instead — what a 390px screen happened to leave, and the
                    same 288px at 320px and at 767px. That side now grows, so
                    `w-full` is the column at whatever width it is. */}
                <div className="w-64 max-md:w-full">
                  <Select
                    id="tpl"
                    value={templateId}
                    onChange={(e) => pickTemplate(e.target.value)}
                  >
                    <option value="">— no template —</option>
                    {templates.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </Select>
                </div>
              </ListRow>
            )}

            {/* The stale-mount case is separate from the no-mounts case because
                a template or an earlier run can name a workspace that has since
                been removed from `.env`. Reported here rather than left to
                `POST /api/runs`, which would refuse it correctly but only after
                the operator pressed Start. */}
            <ListRow
              htmlFor="mount"
              label="Workspace"
              description={
                <>
                  {activeMount ? (
                    <>
                      Mounted at{" "}
                      {/* `break-all` for `EnvRow`'s reason on `/settings`: a
                          mount path is one unbreakable token, and a
                          description is prose with no width of its own to
                          break it against. 433px in a 294px row, measured. */}
                      <span className="mono break-all">{activeMount.path}</span>
                      {activeMount.error ? ` — ${activeMount.error}` : ""}
                    </>
                  ) : foldersRead.state === "loading" ? (
                    "Reading the configured mounts…"
                  ) : foldersRead.state === "failed" ? (
                    "Could not read the configured mounts"
                  ) : mounts.length === 0 ? (
                    "No workspace mounts are configured"
                  ) : (
                    <Toned tone="warn">
                      That workspace is not configured any more
                    </Toned>
                  )}
                  {problemFor("mount") && (
                    <Toned tone="danger">
                      <span className="mt-0.5 block">
                        {problemFor("mount")?.message}
                      </span>
                    </Toned>
                  )}
                </>
              }
            >
              <div className="w-64 max-md:w-full">
                <Select
                  id="mount"
                  value={mountId}
                  onChange={(e) => selectMount(e.target.value)}
                  onBlur={touch("mount")}
                  disabled={!foldersLoaded || mounts.length === 0}
                  aria-invalid={problemFor("mount") ? true : undefined}
                  required
                >
                  {!foldersLoaded && (
                    <option value="">
                      {foldersRead.state === "failed" ? "Unavailable" : "Loading…"}
                    </option>
                  )}
                  {/* A value with no option of its own shows the first
                      enabled one while state still holds the old value, and
                      choosing what is already shown fires no change — so on a
                      one-mount install the form could not be submitted. It
                      happens after a copied run or a template names a mount
                      that is gone, or a copy's seed never arrived. */}
                  {foldersLoaded && mounts.length > 0 && !activeMount && (
                    <option value={mountId} disabled>
                      Choose a workspace
                    </option>
                  )}
                  {mounts.map((m) => (
                    <option key={m.id} value={m.id} disabled={!m.available}>
                      {m.label}
                      {m.available ? "" : "  (not mounted)"}
                    </option>
                  ))}
                </Select>
              </div>
            </ListRow>

            <ListRow
              htmlFor="folder"
              label="Folder"
              description={
                folder === ""
                  ? undefined
                  : selectedFolder?.isGitRepo
                    ? "A git repository, so Claude can work on its own branch"
                    : "Not a git repository, so Claude works in it directly"
              }
            >
              {mark("where")}
              <div className="w-64 max-md:w-full">
                <Select
                  id="folder"
                  value={folder}
                  onChange={(e) => setFolder(e.target.value)}
                  disabled={!activeMount}
                >
                  <option value="">
                    {activeMount
                      ? `${activeMount.label} — the whole workspace`
                      : "— the whole workspace"}
                  </option>
                  {folders.map((f) => (
                    <option key={f.path} value={f.path}>
                      {f.path}
                      {f.isGitRepo ? "  (git)" : ""}
                      {f.busyRunId
                        ? "  · busy"
                        : f.parkedRunId
                          ? "  · parked"
                          : ""}
                      {f.queuedCount ? `  · ${f.queuedCount} waiting` : ""}
                    </option>
                  ))}
                </Select>
              </div>
            </ListRow>

            {/* Offered only where there is something to offer. An agent is not
                a guard and is deliberately not in the card below: it holds no
                tool list and no permission mode, so what it changes is who the
                run is and never what the run may do. Being the run rather than
                a helper inside it is why the row moved from "Specialist" to
                "Agent" — the old word said "somebody the run may call on",
                which is the reading `--agent` replaced. */}
            {agents.length > 0 && (
              <ListRow
                htmlFor="agent"
                label="Agent"
                description={
                  <>
                    {problemFor("agent") ? (
                      <Toned tone="danger">{problemFor("agent")?.message}</Toned>
                    ) : selectedAgent ? (
                      selectedAgent.description
                    ) : (
                      "Changes who the run is, not what it may do"
                    )}
                    {/* An agent's model is the session's now, not a delegated
                        turn's. An explicit --model outranks it, measured on
                        the pin, so it yields to the run's own model (the field
                        below) and to nothing else: `createRun` freezes it
                        ahead of settings.defaultModel. A Codex run never takes
                        it, being a Claude id. */}
                    {provider === "claude" && selectedAgent?.model && (
                      <span className="block">
                        Runs on{" "}
                        <span className="mono">{selectedAgent.model}</span>
                        {model.trim() ? ", unless this run's own model wins" : ""}
                      </span>
                    )}
                    {/* The registry is a part of the set and not the whole of
                        it: the mounted ~/.claude reaches every child this app
                        spawns, --agents merges with it, and --agent resolves
                        against the merged set. Said wherever an agent is
                        chosen, or the picker reads as the full list. */}
                    {ambientLine && (
                      <span className="mt-0.5 block">{ambientLine}</span>
                    )}
                  </>
                }
              >
                {mark("agent")}
                <div className="w-64 max-md:w-full">
                  <Select
                    id="agent"
                    value={agentId}
                    onChange={(e) => {
                      agentTouched.current = true;
                      setAgentId(e.target.value);
                    }}
                    aria-invalid={problemFor("agent") ? true : undefined}
                  >
                    <option value="">— no agent —</option>
                    {agents.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                        {a.usable ? "" : "  (incomplete)"}
                      </option>
                    ))}
                    {/* An id the registry no longer has still selects
                        something, so the control cannot read as "none" while
                        the form is about to be refused for naming one. */}
                    {agentMissing && (
                      <option value={agentId}>
                        {`missing agent (${agentId.slice(0, 8)})`}
                      </option>
                    )}
                  </Select>
                </div>
              </ListRow>
            )}

            {/* Beside the agent and deliberately not in the card below, on that
                row's own grounds: a model moves cost and never capability, so a
                row in among the guards would claim it bounds something. Settings
                puts its own model field beside its agent for the same reason.

                A picker since `settings.modelCatalogue`, and the objection it
                answers is the one that kept this free text: a list *this build*
                knows would refuse next week's model, so the list it offers is
                the operator's own and a new model is a settings edit rather
                than a release. Blank still means inherit, so the fallback rungs
                are untouched.

                A Codex run picks from `settings.codexModelCatalogue` instead,
                never from the Claude list: that one is seeded from a table of
                Anthropic prices and holds Claude Code's own id spellings, and
                offering them for a run that will not spawn Claude Code would be
                a picker that is confidently wrong. The Codex list is what the
                Codex CLI's own `model/list` named, and until the first listing
                it is empty and the field is free text, as it always was. */}
            <ListRow
              htmlFor="model"
              label="Model"
              description={
                provider === "codex"
                  ? codexCatalogue.length > 0
                    ? "Inherit takes the Codex default in Settings, read when the run starts"
                    : "A model id this provider's CLI takes; blank runs its default"
                  : provider === "local"
                    ? "A model id your local server lists; blank takes the one you signed in with"
                    : selectedAgent?.model
                      ? "Blank takes the agent's model"
                      : "Blank takes the default in Settings, read when the run starts"
              }
            >
              {mark("model")}
              <div className="w-64 max-md:w-full">
                {provider === "local" ? (
                  <Input
                    id="model"
                    type="text"
                    value={model}
                    placeholder={localSignIn?.model ?? "sign in under Settings"}
                    onChange={(e) => setModel(e.target.value)}
                  />
                ) : provider === "codex" && codexCatalogue.length === 0 ? (
                  <Input
                    id="model"
                    type="text"
                    value={model}
                    // What blank resolves to, shown rather than filled in: a
                    // value in the box is a value that gets posted. Never
                    // `settings.defaultModel`, which is a Claude id that
                    // `createRun` never hands a Codex run, so this would show
                    // a model the spawn does not pass.
                    placeholder="Codex's own default"
                    onChange={(e) => setModel(e.target.value)}
                  />
                ) : provider === "codex" ? (
                  <Select
                    id="model"
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                  >
                    {/* The Claude picker's shape below, over the Codex list:
                        Inherit names what it inherits, by label. */}
                    <option value="">
                      {settings?.codexDefaultModel
                        ? `Inherit — ${
                            codexCatalogue.find(
                              (entry) => entry.id === settings.codexDefaultModel,
                            )?.label ?? settings.codexDefaultModel
                          }`
                        : "Inherit — Codex default"}
                    </option>
                    {codexCatalogue
                      .filter((entry) => entry.enabled)
                      .map((entry) => (
                        <option key={entry.id} value={entry.id}>
                          {entry.label}
                        </option>
                      ))}
                    {/* `defaultAgentId`'s rule, as on the Claude picker: a
                        seeded model the list no longer enables stays visible
                        and the door refuses it by name. */}
                    {model !== "" &&
                      !codexCatalogue.some(
                        (entry) => entry.enabled && entry.id === model,
                      ) && <option value={model}>{model} — not enabled</option>}
                  </Select>
                ) : (
                  <Select
                    id="model"
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                  >
                    {/* What it inherits *from*, and nothing about what that
                        resolves to when nothing is set: the description under
                        this row already says the default comes from Settings,
                        and the sentence that used to stand in for a missing one
                        — "Inherit — Claude Code's own default" — was 35
                        characters. Measured 2026-09-13 at 390px: it asked
                        Chromium for a 322px control under the ascii skin
                        against the 288px it has, so the tail was drawn under
                        the chevron.

                        The named case takes the catalogue's own label rather
                        than the id it is keyed on, which is what keeps this
                        option the same length as the ones under it: a raw id
                        can be `claude-haiku-4-5-20251001`, and "Inherit — "
                        plus that is the 35 characters again. */}
                    <option value="">
                      {inheritedModel
                        ? `Inherit — ${
                            settings?.modelCatalogue.find(
                              (entry) => entry.id === inheritedModel,
                            )?.label ?? inheritedModel
                          }`
                        : "Inherit"}
                    </option>
                    {(settings?.modelCatalogue ?? [])
                      .filter((entry) => entry.enabled)
                      .map((entry) => (
                        <option key={entry.id} value={entry.id}>
                          {entry.label}
                        </option>
                      ))}
                    {/* A model a template or a copied run named, that the
                        operator has since switched off. Kept as an option
                        rather than reverting the picker to Inherit, which would
                        start the run on a different model than the seed asked
                        for and look like nothing had happened — and the door
                        then refuses it by name. `defaultAgentId`'s rule. */}
                    {settings !== null &&
                      model !== "" &&
                      !settings.modelCatalogue.some(
                        (entry) => entry.enabled && entry.id === model,
                      ) && <option value={model}>{model} — not enabled</option>}
                  </Select>
                )}
              </div>
            </ListRow>

            {/* Beside the model and never among the guards, on that row's own
                grounds: which CLI runs the cycles moves what a run may do and
                what this app can read about it, and neither of those is a
                bound. A picker rather than free text, unlike the model above,
                and that is the difference between the two fields: a model this
                build has never heard of is resolved by the CLI at the spawn,
                where a provider this build has never heard of is a run with no
                adapter to spawn it through at all. So the set is closed, it is
                the same `RUN_PROVIDERS` the door narrows against, and what is
                offered here is exactly what could be accepted there. */}
            <ListRow
              htmlFor="provider"
              label="Provider"
            >
              <div className="w-64 max-md:w-full">
                <Select
                  id="provider"
                  value={provider}
                  onChange={(e) => {
                    const next = e.target.value as RunProviderDTO;
                    // A model is one provider's id. Carried across the switch it
                    // is a value the other provider's door refuses — or, for a
                    // list nobody has filled, a `-m` its CLI does not know — so
                    // it goes back to Inherit unless the new list has it.
                    const list =
                      next === "codex"
                        ? codexCatalogue
                        : next === "claude"
                          ? (settings?.modelCatalogue ?? [])
                          : [];
                    if (model !== "" && !list.some((entry) => entry.id === model)) {
                      setModel("");
                    }
                    setProvider(next);
                  }}
                >
                  {RUN_PROVIDERS.map((p) =>
                    // Offered disabled rather than hidden while signed out, so
                    // the option says where it comes from.
                    p === "local" && !localSignIn?.signedIn ? (
                      <option key={p} value={p} disabled>
                        {RUN_PROVIDER_LABEL[p]} — sign in under Settings
                      </option>
                    ) : (
                      <option key={p} value={p}>
                        {RUN_PROVIDER_LABEL[p]}
                      </option>
                    ),
                  )}
                </Select>
              </div>
            </ListRow>
          </ListGroup>

          {/* The disclosure this whole choice was made for, and the reason the
              provider is picked here rather than swapped at a wall: an option
              that merely appears in a list is an option nobody was told the
              price of, and a form is the only surface in this app with a person
              on it at the moment of the decision. Shown on selection rather
              than always, because it is about a run that is not the ordinary
              one.

              Every sentence below names a guarantee this app makes on the
              Claude path and cannot make here, ordered by what it costs the
              person reading it: the process-kill denial first because it is the
              one protecting the server they are standing in, spend second
              because it is the one they will look for and not find, and the
              sign-in last because it is the one that merely fails loudly. What
              is deliberately not here is anything a Codex run does *better*;
              this is a price list, and a balanced one would bury the price. */}
          {provider === "local" && (
            <Hint tone="warn" className="mb-3.5 space-y-2">
              <p>
                <strong>
                  This run&rsquo;s work cycles go to{" "}
                  <span className="mono">{localSignIn?.baseUrl ?? "your local server"}</span>
                  , not to Anthropic.
                </strong>
              </p>
              <p>
                <strong>Its branch cannot land until a frontier model approves it.</strong>{" "}
                Press Review when it finishes: Land and Deliver stay closed until
                a review of the branch as it stands says APPROVE, and any commit
                after that needs another review.
              </p>
              <p>
                <strong>Spend reads as unknown, not $0,</strong> and nothing
                reaches the usage windows, so this run needs a work-cycle limit
                or a time limit.
              </p>
            </Hint>
          )}

          {provider === "codex" && (
            <Hint tone="warn" className="mb-3.5 space-y-2">
              <p>
                <strong>
                  {RUN_PROVIDER_LABEL[provider]} runs with weaker guarantees
                  than Claude.
                </strong>
              </p>
              <p>
                <strong>The process-kill denial is weaker.</strong> Claude
                refuses <span className="mono">pkill</span> and{" "}
                <span className="mono">killall</span> per spawn, by a flag.
                Codex has no such flag, so this app writes the denial as a rules
                file in the agent&rsquo;s <span className="mono">~/.codex</span>
                : it is install-wide, so it also binds your own{" "}
                <span className="mono">codex</span> in that home, and Codex
                skips its rules for any command using substitution, a variable
                prefix or a wildcard. A cycle whose rules file cannot be written
                is refused rather than started without it.
              </p>
              <p>
                <strong>Spend reads as unknown, not $0.</strong> Codex reports
                tokens and no money, so nothing reaches this run&rsquo;s spend
                or the usage windows below. There is no per-cycle cost limit
                either, which is why this run needs a work-cycle limit or a time
                limit.
              </p>
              <p>
                <strong>The notices go in the prompt.</strong> Codex has no
                system prompt to append to, so the notice about not restarting
                the container it lives in arrives as ordinary prompt text the
                model could be argued out of. Agent roles, plugins and sub-agent
                forwarding do not cross at all.
              </p>
              {/* Said only while it is true: the switch is the operator's,
                  and a run that cannot install a package fails at a step
                  that reads like the model's mistake. */}
              {permissionMode === "acceptEdits" && settings?.codexNetworkAccess === false && (
                <p>
                  <strong>Its commands have no network.</strong> No package
                  installs or pushes unless{" "}
                  <Link href="/settings#runs">Network for Codex runs</Link> is on.
                </p>
              )}
              <p>
                <strong>The sign-in is separate.</strong> The mounted{" "}
                <span className="mono">~/.claude</span> credential is not one
                Codex can use; Codex runs on the account signed in under{" "}
                <Link href="/settings">Settings → Codex account</Link>.
              </p>
            </Hint>
          )}

          {/* A stated fallback rather than a silent one: the form starts as no
              agent, and says which setting to fix. */}
          {defaultAgentGone && (
            <Hint tone="warn" className="mb-3.5">
              The default agent in Settings is not in the registry any more, so
              this run starts as none.{" "}
              <Link href="/settings#runs">Change it</Link>
            </Hint>
          )}

          {/* Whose folder it is, and who is waiting for it. Under the group
              rather than in a row, because each of these is a condition of the
              moment rather than a description of a control. */}
          {rootOccupant && (
            <Hint tone="warn" className="mb-3.5">
              A run is already working somewhere in this workspace, so this one
              waits for it
            </Hint>
          )}
          {!rootOccupant && rootParked && (
            <Hint className="mb-3.5">
              Yours starts now; a parked run waiting in this workspace takes
              its folder back when yours finishes
            </Hint>
          )}
          {occupant && (
            <Hint tone="warn" className="mb-3.5">
              This folder is in use.{" "}
              <Link href={`/runs/${occupant}`}>See the run holding it</Link> —
              yours starts when it finishes
            </Hint>
          )}
          {!occupant && parked && (
            <Hint className="mb-3.5">
              Yours starts now; the{" "}
              <Link href={`/runs/${parked}`}>parked run</Link> waiting for this
              folder takes it back when yours finishes
            </Hint>
          )}

          {/* Not a row: a nine-line text region has nothing to align a right
              edge against, and its label belongs above it. */}
          <Field
            className="last:mb-0"
            htmlFor="prompt"
            hint={
              prompt.trim() === ""
                ? "Say what to change and how Claude will know it worked"
                : "Sent verbatim as the first turn"
            }
            error={problemFor("prompt")?.message}
          >
            <FieldHead htmlFor="prompt" marker={mark("task")}>
              Task
            </FieldHead>
            <Textarea
              id="prompt"
              rows={9}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onBlur={touch("prompt")}
              placeholder={
                "Add integration tests for the payments module and make them pass.\n\nThe suite runs with `npm test`. Do not change the public API."
              }
              required
            />
          </Field>
        </Card>

        <Card className="mb-4">
          <CardTitle>What the agent may do</CardTitle>

          {/* Applying a template or copying a run must not be the same as
              choosing. This setting decides what an unattended agent is
              allowed to do, so it is applied, named, and offered back — above
              the group that holds it, where it cannot be scrolled past. */}
          {carriedPermission && (
            <Notice tone="danger">
              <strong>
                {SEED_SOURCE[carriedPermission]} carries{" "}
                <span className="mono">bypassPermissions</span>.
              </strong>{" "}
              Claude can run any command in the folder without asking.
              <ButtonRow className="mt-2.5">
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => {
                    setPermissionMode("acceptEdits");
                    setCarriedPermission(null);
                  }}
                >
                  Edit files only
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => setCarriedPermission(null)}
                >
                  Keep it
                </Button>
              </ButtonRow>
            </Notice>
          )}

          {/* Two standing facts about the group rather than a hint under each
              control, and each is here only while it applies — a footnote that
              is true whatever the rows say is a footnote the eye stops
              reading. */}
          <ListGroup
            footnote={
              isolated || permissionMode === "bypassPermissions" ? (
                <>
                  {isolated && (
                    <>
                      An isolated run is also allowed{" "}
                      <span className="mono">git add</span> and{" "}
                      <span className="mono">git commit</span>, whatever is
                      chosen above.
                      {permissionMode === "bypassPermissions" ? " " : ""}
                    </>
                  )}
                  {permissionMode === "bypassPermissions" && (
                    <>
                      <span className="mono">pkill</span>,{" "}
                      <span className="mono">killall</span> and{" "}
                      <span className="mono">git worktree prune</span> stay
                      refused even here.
                    </>
                  )}
                </>
              ) : undefined
            }
          >
            <ListRow
              label="Where Claude writes"
              description={
                canIsolate && isolate && storeUnignored ? (
                  <>
                    <Toned tone="warn">
                      No branch of its own here:{" "}
                      <span className="mono">
                        {activeMount?.path}/.gitignore
                      </span>{" "}
                      does not list{" "}
                      <span className="mono">{WORKTREE_STORE_DIR}/</span>, so this
                      run works in the folder itself. Add that line and commit it
                      to change that.
                    </Toned>{" "}
                    {ISOLATION_CONSEQUENCE.direct}
                  </>
                ) : canIsolate ? (
                  ISOLATION_CONSEQUENCE[isolate ? "worktree" : "direct"]
                ) : folder === "" ? (
                  "This workspace is not a git repository, so a run on all of it works in place and holds the entire tree until it finishes"
                ) : (
                  "No other run can use this folder until this one finishes"
                )
              }
            >
              {canIsolate ? (
                <>
                  {mark("isolate")}
                  <SegmentedControl
                    options={ISOLATION_OPTIONS}
                    value={isolate ? "worktree" : "direct"}
                    onChange={(v) => setIsolate(v === "worktree")}
                    label="Where Claude writes"
                  />
                </>
              ) : (
                <span className="text-sm font-medium text-ink">
                  In the folder itself
                </span>
              )}
            </ListRow>

            <ListRow
              label={
                <>
                  What it may do without asking{" "}
                  {permissionMode === "bypassPermissions" && (
                    <Badge tone="danger">risky</Badge>
                  )}
                  {permissionMode === "default" && (
                    <Badge tone="warn">stalls</Badge>
                  )}
                </>
              }
              description={<Toned tone={permission.tone}>{permission.text}</Toned>}
            >
              {mark("permission")}
              <SegmentedControl
                options={PERMISSION_OPTIONS}
                value={permissionMode}
                onChange={(v) => {
                  setPermissionMode(v);
                  // Chosen here, so it is no longer inherited — the banner
                  // above would be describing a decision that is now the
                  // operator's.
                  setCarriedPermission(null);
                  // And a settings read still in flight must not answer a
                  // question the operator has just answered themselves.
                  permissionTouched.current = true;
                }}
                label="What the agent may do without asking"
              />
            </ListRow>
          </ListGroup>
        </Card>

        <Card className="mb-4">
          <CardTitle>When it stops</CardTitle>

          {/* Applied, but announced — for the same reason as bypassPermissions
              above. There is no global default for this setting precisely so
              that no single edit turns every run into a cycle-killing one, and
              a template or a copied run is the second way to inherit that
              choice. */}
          {carriedEnforcement && (
            <Notice tone="warn">
              <strong>
                {SEED_SOURCE[carriedEnforcement]} cuts cycles short.
              </strong>{" "}
              {resuming
                ? "“Stop, then resume”"
                : "“Stop mid-cycle”"}{" "}
              reads your limits and guards mid-cycle and kills the agent when one
              trips, so that cycle&rsquo;s work is thrown away.
              <ButtonRow className="mt-2.5">
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => {
                    setEnforcement("between-cycles");
                    setCarriedEnforcement(null);
                  }}
                >
                  Let cycles finish
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => setCarriedEnforcement(null)}
                >
                  Keep it
                </Button>
              </ButtonRow>
            </Notice>
          )}

          {/* What is on the controls below, read back as the sentence it
              amounts to — and it is what a press of Start run is approved
              against, which is the whole of why it leads the card.

              **It may never be folded**, at any width, and no part of it may
              move behind a disclosure: a guard whose default is "off" hidden
              one click away is an uncapped run somebody approved without
              seeing. `quiet` because it is permanently on screen and a
              standing banner drawn at alarm strength is one the eye learns to
              skip — the tone that has to be loud is inside it, on the sentence
              that says nothing would end this run. */}
          <Notice tone="info" quiet>
            <p
              className={`text-sm tabular-nums ${
                hasTerminus ? "text-ink" : "text-danger"
              }`}
            >
              {summaryLead}
            </p>
            {windowLines.map((line) => (
              <p key={line} className="mt-1 text-sm tabular-nums text-ink">
                {line}
              </p>
            ))}
            {!hasTerminus && (
              <p className="mt-1 max-w-[68ch] text-xs leading-snug text-danger">
                Nothing here only moves one way: this run&rsquo;s own spend
                stops accruing the moment a cycle is killed, and both window
                percentages can fall. Set a time limit, or cap the work cycles.
              </p>
            )}
          </Notice>

          <ListGroup
            className="mt-4"
            label="Stop conditions"
            footnote={
              liveSpendGuard
                ? "This run switches on Claude Code's own per-request reporting so its spend can be read mid-cycle; those records land a second or two behind"
                : undefined
            }
          >
            <ListRow
              htmlFor={iterationsCapped ? "iters" : undefined}
              label="Work cycles"
              description={
                <>
                  {iterationsCapped
                    ? "Each cycle picks up the same conversation where the last one left off"
                    : "Needs the time limit below"}
                  {problemFor("iters") && (
                    <Toned tone="danger">
                      <span className="mt-0.5 block">
                        {problemFor("iters")?.message}
                      </span>
                    </Toned>
                  )}
                </>
              }
            >
              {mark("cycles")}
              {/* React's onBlur is focusout, which bubbles, so one wrapper
                  catches the picker and the value alike. The width is on that
                  wrapper and never on the controls, for `Field`'s own reason,
                  and it is the same figure on all three rows so the group has
                  one right edge rather than three. */}
              <div className="w-72" onBlur={touch("iters")}>
                <LimitField
                  id="iters"
                  // The picker is the half that is there in both states, so it
                  // is what the no-terminus error sends the cursor to. The id
                  // is the switch's own, kept because nothing else names it.
                  modeId="cycles-on"
                  modeLabel="Whether the work cycles are capped"
                  onLabel="Stop after…"
                  offLabel="No cycle limit"
                  unit="cycles"
                  enabled={iterationsCapped}
                  onEnabledChange={setIterationsCapped}
                  value={maxIterations}
                  onValueChange={setMaxIterations}
                  invalid={Boolean(problemFor("iters"))}
                />
              </div>
            </ListRow>

            <ListRow
              htmlFor={costLimited ? "cost" : undefined}
              label="Spending limit for this run"
              description={
                <>
                  {!costLimited
                    ? "This run is not capped in dollars — only the cycle count, the clock and the two window guards below stop it"
                    : live
                      ? // "cap", not "ceiling": a ceiling is a number set in
                        // Settings that a *window* percentage is measured
                        // against, and this is a limit on one run. The three
                        // words are kept apart in `conventions.md`.
                        "Read mid-cycle too, and each cycle carries what is left of it as its own cap, so the run stops near this figure"
                      : "Each cycle carries what is left of it as its own cap, so the run stops near this figure"}
                  {/* Beside the control it is about, rather than at the foot of
                      the card: it is advice about *this* row being off, and a
                      reader who has to carry a sentence four blocks up the page
                      to the control it names has already stopped reading it. */}
                  {live &&
                    !costLimited &&
                    settings?.telemetryForRuns === false && (
                      <Toned tone="warn">
                        <span className="mt-0.5 block">
                          Consider turning on{" "}
                          <Link href="/settings">agent self-reporting</Link> —
                          it is the only independent record of what a cut-short
                          cycle cost
                        </span>
                      </Toned>
                    )}
                  {problemFor("cost") && (
                    <Toned tone="danger">
                      <span className="mt-0.5 block">
                        {problemFor("cost")?.message}
                      </span>
                    </Toned>
                  )}
                  {/* Where the person is, for the provider whose cost is never
                      reported: the limit is accepted, so a template carrying
                      one still starts, and it never acts. */}
                  {costLimited && provider === "codex" && (
                    <Toned tone="warn">
                      <span className="mt-0.5 block">
                        Codex reports no cost, so this never stops the run — use
                        a token limit
                      </span>
                    </Toned>
                  )}
                </>
              }
            >
              {mark("cost")}
              <div className="w-72" onBlur={touch("cost")}>
                <LimitField
                  id="cost"
                  modeLabel="Whether this run's spend is capped"
                  // "near", not "after": this one is not a terminus. A cycle
                  // killed before it reports stops the spend accruing, which
                  // is the same fact the summary at the top of the card leads
                  // with.
                  onLabel="Stop near…"
                  offLabel="No spending limit"
                  unit="USD"
                  min={0}
                  step="0.5"
                  enabled={costLimited}
                  onEnabledChange={setCostLimited}
                  value={maxRunCostUSD}
                  onValueChange={setMaxRunCostUSD}
                  invalid={Boolean(problemFor("cost"))}
                />
              </div>
            </ListRow>

            {/* The spend limit a Codex run can have. Codex reports tokens and no
                cost, so this is the figure its finished cycles are measured in
                and, under live enforcement, what its session file is read
                against mid-cycle. Offered for Codex alone: a Claude run's spend
                limit is the dollar one above, which its CLI also enforces. */}
            {provider === "codex" && (
              <ListRow
                htmlFor={tokensLimited ? "tokens" : undefined}
                label="Token limit for this run"
                description={
                  !tokensLimited
                    ? "Not capped in tokens — the cycle count, the clock and the window guards stop it"
                    : live
                      ? "Read mid-cycle from Codex's session file too, so the run stops near this figure"
                      : "Checked between work cycles, so a cycle that crosses it finishes first"
                }
              >
                {mark("tokens")}
                <div className="w-72">
                  <LimitField
                    id="tokens"
                    modeLabel="Whether this run's tokens are capped"
                    onLabel="Stop near…"
                    offLabel="No token limit"
                    unit="tokens"
                    min={1}
                    step="100000"
                    enabled={tokensLimited}
                    onEnabledChange={setTokensLimited}
                    value={maxRunTokens}
                    onValueChange={setMaxRunTokens}
                  />
                </div>
              </ListRow>
            )}

            <ListRow
              htmlFor={timeLimited ? "dur" : undefined}
              label="Time limit"
              description={
                <>
                  {!timeLimited
                    ? "The run continues until Claude reports the task complete, or another limit stops it"
                    : live
                      ? "Counts the minutes it works, not time parked; a cycle can be cut off part-way"
                      : "Counts the minutes it works, not time parked; a cycle already underway is never cut off mid-edit"}
                  {timeLimited && resuming && (effMinutes ?? 0) > 720 && (
                    <Toned tone="warn">
                      <span className="mt-0.5 block">
                        That is about {((effMinutes ?? 0) / 60).toFixed(0)} hours
                        of unattended agent working, on top of any time it parks
                      </span>
                    </Toned>
                  )}
                  {problemFor("dur") && (
                    <Toned tone="danger">
                      <span className="mt-0.5 block">
                        {problemFor("dur")?.message}
                      </span>
                    </Toned>
                  )}
                </>
              }
            >
              {mark("time")}
              <div className="w-72" onBlur={touch("dur")}>
                <LimitField
                  id="dur"
                  modeLabel="Whether this run's time is capped"
                  onLabel="Stop after…"
                  offLabel="No time limit"
                  unit="minutes"
                  enabled={timeLimited}
                  onEnabledChange={setTimeLimited}
                  value={maxDurationMinutes}
                  onValueChange={setMaxDurationMinutes}
                  invalid={Boolean(problemFor("dur"))}
                />
              </div>
            </ListRow>
          </ListGroup>

          <ListGroup
            className="mt-4"
            label="Window guards"
            footnote="Both measure your whole subscription, not this run's share"
          >
            <ListRow
              htmlFor="sess"
              label={
                resuming ? "Step aside at 5-hour usage" : "Stop at 5-hour usage"
              }
              description={
                problemFor("sess") ? (
                  <Toned tone="danger">{problemFor("sess")?.message}</Toned>
                ) : sessionUnreadable ? (
                  <Toned tone="warn">
                    Nothing to measure this guard against: Anthropic&rsquo;s
                    own reading is unavailable and no 5-hour ceiling is set, so
                    the run is refused before its first cycle —{" "}
                    <Link href="/settings">set a ceiling</Link>
                  </Toned>
                ) : (
                  <>
                    {resuming
                      ? "The run waits and picks up in the next window"
                      : "The run ends when the window reaches this"}
                    {usage
                      ? usage.snapshot.session.fraction != null
                        ? ` · now at ${fmtPct(usage.snapshot.session.fraction)}`
                        : " · no ceiling set"
                      : ""}
                    {/* What "Stop, then resume" does with this field left
                        blank, said on the field rather than under the card. */}
                    {resuming && !maxSessionFraction && (
                      <span className="mt-0.5 block">
                        With no 5-hour percentage the run carries on until
                        Claude itself refuses a cycle, then waits for the
                        allowance to refill
                      </span>
                    )}
                  </>
                )
              }
            >
              {mark("session")}
              <div className="w-24">
                <Input
                  id="sess"
                  type="number"
                  min={1}
                  max={100}
                  placeholder="off"
                  className="tabular-nums"
                  unit="%"
                  value={maxSessionFraction}
                  onChange={(e) => setMaxSessionFraction(e.target.value)}
                  onBlur={touch("sess")}
                  aria-invalid={problemFor("sess") ? true : undefined}
                />
              </div>
            </ListRow>

            <ListRow
              htmlFor="wk"
              label="Stop at weekly usage"
              description={
                problemFor("wk") ? (
                  <Toned tone="danger">{problemFor("wk")?.message}</Toned>
                ) : weeklyUnreadable ? (
                  <Toned tone="warn">
                    Nothing to measure this guard against: Anthropic&rsquo;s
                    own reading is unavailable and no weekly ceiling is set, so
                    the run is refused before its first cycle —{" "}
                    <Link href="/settings">set a ceiling</Link>
                  </Toned>
                ) : (
                  <>
                    Always ends the run
                    {usage
                      ? usage.snapshot.weekly.fraction != null
                        ? ` · now at ${fmtPct(usage.snapshot.weekly.fraction)}`
                        : " · no ceiling set"
                      : ""}
                  </>
                )
              }
            >
              {mark("weekly")}
              <div className="w-24">
                <Input
                  id="wk"
                  type="number"
                  min={1}
                  max={100}
                  placeholder="off"
                  className="tabular-nums"
                  unit="%"
                  value={maxWeeklyFraction}
                  onChange={(e) => setMaxWeeklyFraction(e.target.value)}
                  onBlur={touch("wk")}
                  aria-invalid={problemFor("wk") ? true : undefined}
                />
              </div>
            </ListRow>
          </ListGroup>

          <ListGroup
            className="mt-4"
            label="How the run ends"
            // The group's standing explanation, and the two conditions that are
            // about this group rather than about one of its rows. Both used to
            // sit below the last card, four blocks away from the control that
            // raises them; neither changes what it says or when it says it.
            footnote={
              <>
                {enforcementLine}
                {resuming && weeklyRolling && (
                  <Toned tone="warn">
                    <span className="mt-1.5 block">
                      Your weekly window is set to{" "}
                      <strong className="font-semibold">rolling 7 days</strong>:
                      this mode still waits on the 5-hour window, but a weekly
                      percentage only falls as old usage ages out, over days.
                      Set your reset day in{" "}
                      <Link href="/settings">Settings</Link> if you know it.
                    </span>
                  </Toned>
                )}
                {resuming && !isolated && (
                  <Toned tone="warn">
                    <span className="mt-1.5 block">
                      A waiting run keeps hold of its checkout. Nothing else can
                      run in <span className="mono">{folderLabel}</span> while
                      it waits, which can be up to five hours at a stretch.
                    </span>
                  </Toned>
                )}
              </>
            }
          >
            <ListRow label="When a limit or guard is reached">
              {mark("enforcement")}
              {/* Three options of prose come to 352px, which is wider than the
                  294px this row leaves on a 390px screen, and
                  `SegmentedControl` is `inline-flex`: its own
                  `max-md:flex-wrap` never fires, because a shrink-to-fit box
                  has no width to wrap against. The wrapper gives it one, and it
                  wraps to two lines instead of hanging off both edges of the
                  card.

                  The width is the column rather than a pixel figure because
                  `ListRow`'s control side may now shrink below the breakpoint;
                  until it could, a percentage here resolved against the
                  control's own 352px and this row carried a `max-md:w-72` that
                  was only right at 390px.

                  The other two segmented controls on this page fit and take no
                  wrapper. */}
              <div className="max-md:w-full">
                <SegmentedControl
                  options={ENFORCEMENT_OPTIONS}
                  value={enforcement}
                  onChange={(v) => {
                    setEnforcement(v);
                    setCarriedEnforcement(null);
                  }}
                  label="When a limit or guard is reached"
                />
              </div>
            </ListRow>

            <ListRow
              htmlFor="after-done"
              label="Keep going after DONE"
              description={
                <>
                  {continueAfterDone
                    ? "Claude is asked to verify and tighten rather than invent work, and the run can then only end at a limit or guard"
                    : "The run ends as soon as Claude replies DONE"}
                  {/* The consequence of *this* switch on *this* folder. It was
                      under the card, where it read as a fact about the run
                      rather than about the row that causes it. */}
                  {continueAfterDone && !isolated && (
                    <Toned tone="warn">
                      <span className="mt-0.5 block">
                        This run edits your folder directly and will keep
                        editing it after it believes the task is finished
                      </span>
                    </Toned>
                  )}
                </>
              }
            >
              {mark("afterDone")}
              <Switch
                id="after-done"
                checked={continueAfterDone}
                onChange={setContinueAfterDone}
              />
            </ListRow>
          </ListGroup>
        </Card>

        <Card className="mb-4" emphasis="quiet">
          <CardTitle>Save for next time</CardTitle>

          <ListGroup>
            <ListRow
              htmlFor="tpl-name"
              label="Template name"
              description={
                !prompt
                  ? "Write the task above first"
                  : nameTaken
                    ? `Replaces the template already called “${templateName.trim()}”`
                    : // The model is on this list now that the form offers one:
                      // a template that saved everything but the model would
                      // silently drop half of what was set above it. Picking
                      // the template seeds the field rather than fixing it, so
                      // it can still be changed for one run.
                      "Keeps the task, the model, the limits and how it behaves"
              }
            >
              <div className="w-56">
                <Input
                  id="tpl-name"
                  value={templateName}
                  onChange={(e) => {
                    setTemplateName(e.target.value);
                    setArmedDelete(false);
                  }}
                  placeholder="Update dependencies and fix what breaks"
                  maxLength={MAX_TEMPLATE_NAME}
                />
              </div>
              <Button
                type="button"
                variant="secondary"
                onClick={saveTemplate}
                busy={savingTemplate}
                disabled={!templateName.trim() || !prompt}
              >
                {nameTaken ? "Update" : "Save"}
              </Button>
              {templateId && (
                <Button
                  type="button"
                  variant={armedDelete ? "danger" : "ghost"}
                  onClick={removeTemplate}
                >
                  {armedDelete ? "Really delete" : "Delete"}
                </Button>
              )}
            </ListRow>

            <ListRow
              htmlFor="tpl-folder"
              label="Remember the workspace and folder"
              description={
                rememberFolder
                  ? undefined
                  : "The template asks for a folder each time"
              }
            >
              <Switch
                id="tpl-folder"
                checked={rememberFolder}
                onChange={setRememberFolder}
              />
            </ListRow>
          </ListGroup>

          {templateNote && (
            <Hint className="mt-2">
              <span role="status">{templateNote}</span>
            </Hint>
          )}
          {templateError && (
            <Hint tone="danger" className="mt-2">
              <span role="alert">{templateError}</span>
            </Hint>
          )}
        </Card>

        {/* Four blocks stand between the last card and the footer, and it is
            four rather than nine because these are the only ones about the
            *submission* rather than about a control higher up the page. The
            danger notice is the last thing read before Start run, which is
            what it is for. */}
        {permissionMode === "bypassPermissions" &&
          (resuming || continueAfterDone) && (
            <Notice tone="danger">
              This run can run any
              command without asking
              {resuming && ", will keep going across several 5-hour windows"}
              {continueAfterDone &&
                ", will not stop when it believes the work is finished"}
              , and nobody will be watching it.{" "}
              {effMinutes !== null
                ? `It ends by itself after ${humanMinutes(effMinutes)}.`
                : "Nothing here bounds it in wall-clock time."}
            </Notice>
          )}

        {formError && (
          <div role="alert">
            <Notice tone="danger">
              <strong>The run was not started.</strong> {formError}
            </Notice>
          </div>
        )}

        {started && (
          <div role="status">
            <Notice tone={started.status === "queued" ? "warn" : "info"}>
              {started.status === "queued" ? (
                <>{queuedNotice(started)} </>
              ) : (
                <>Started. </>
              )}
              <Link href={`/runs/${started.id}`}>Open it</Link>.
            </Notice>
          </div>
        )}

        {attempted && visible.length > 0 && (
          <div role="alert">
            <Notice tone="danger">
              <strong>
                {visible.length === 1
                  ? "One thing to fix first."
                  : `${visible.length} things to fix first.`}
              </strong>
              <ul className="mt-1 grid gap-4">
                {visible.map((p) => (
                  <li key={p.focus}>
                    <button
                      type="button"
                      onClick={() => focusControl(p.focus)}
                      // 44px below the breakpoint like every other control —
                      // this one is a button drawn as a link, and the app's hit
                      // target does not depend on what a control looks like.
                      className="inline-flex min-h-8 max-md:min-h-11 cursor-pointer items-center border-0 bg-transparent p-0 text-left text-sm font-normal text-accent hover:underline"
                    >
                      {p.message}
                    </button>
                  </li>
                ))}
              </ul>
            </Notice>
          </div>
        )}

        {/* The pane's footer, not a form's button row: the default action at
            the trailing edge with Cancel to its left, which is where a Mac
            window puts them. Sticky because this page is longer than the pane,
            and the negative margin has to match the shell's own gutter at each
            breakpoint or the bar is wider than the page and scrolls it
            sideways. Opaque and raised, because it spends most of its life
            lying across a card. */}
        <div className="sticky bottom-0 z-10 -mx-4 -mb-12 border-t border-line bg-canvas px-4 py-3 shadow-bar sm:-mx-5 sm:px-5">
          <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
            <p
              role="status"
              aria-atomic="true"
              className="mr-auto min-h-5 basis-full text-xs leading-5 text-ink-faint sm:basis-auto"
            >
              {submitting
                ? "Starting…"
                : occupant || rootOccupant
                  ? `Queues behind the run already working in ${folderLabel}`
                  : `Starts an unattended agent in ${folderLabel}`}
            </p>
            <Button
              type="button"
              variant="secondary"
              onClick={() => router.push("/runs")}
            >
              Cancel
            </Button>
            <Button type="submit" busy={submitting} aria-keyshortcuts="Meta+Enter">
              Start run
              <span aria-hidden="true" className="text-xs opacity-70">
                ⌘↩
              </span>
            </Button>
          </div>
        </div>
      </form>
    </>
  );
}
