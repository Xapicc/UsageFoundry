import { NextResponse } from "next/server";
// Relative, not "@/…": tsconfig.test.json emits plain CommonJS and nothing
// rewrites the path alias at runtime, so a module a test loads has to import
// the way src/lib and the chat route already do.
import { armDreaming, disarmDreaming } from "../../../lib/dreamingRun";
import {
  CODEX_EFFORT_LEVELS,
  EFFORT_LEVELS,
  getSettings,
  isCodexEffortLevel,
  isEffortLevel,
  MAX_LOCAL_FIX_ROUNDS,
  PERMISSION_MODES,
  sameValue,
  saveSettings,
  SETTINGS_KEYS,
  settingsDefaults,
  type Settings,
} from "../../../lib/settings";
import { budgetNumberRefusal, fractionAboveOneRefusal, normalizePolicy, policyNumberRefusal } from "../../../lib/budget";
import {
  isJsonObject,
  jsonKind,
  notStringRefusal,
  optionalObjectField,
  optionalStringField,
  readJsonObject,
} from "../../../lib/http";
import { normalizeSubpath } from "../../../lib/knowledge";
import { agentKnowledgeOf, agentRefusal, getAgent } from "../../../lib/agents";
import {
  modelRefusal,
  normalizeModelCatalogue,
} from "../../../lib/modelCatalogue";
import {
  authEnabled,
  hasAdminKey,
  hasGithubToken,
  githubTokenSummary,
  WORKSPACE_MOUNTS,
  WORKSPACE_ROOT,
  CLAUDE_HOME,
} from "../../../lib/config";
import { currentSandbox, sandboxFailureNote } from "../../../lib/sandbox";
import { recentSandboxFailures } from "../../../lib/db";
import { loginFailureSummary } from "../../../lib/loginAttempts";
import { activeSessionCount } from "../../../lib/sessions";
import { FIVE_HOURS_MS } from "../../../lib/windows";
import { invalidatePlanUsage } from "../../../lib/planUsage";
import { CLI_MAX_READ_TOKENS } from "../../../lib/readGuard";
import {
  isTokenEconomizerLoopguard,
  isTokenEconomizerMicroskills,
  isTokenEconomizerToolprune,
  tokenEconomizerAvailable,
} from "../../../lib/tokenEconomizer";
import {
  TOKENECONOMIZER_LOOPGUARD,
  TOKENECONOMIZER_MICROSKILLS,
  TOKENECONOMIZER_TOOLPRUNE,
} from "../../../lib/apiTypes";
import { auditMutation } from "../../../lib/requestLog";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The one key of `Settings` the settings form draws as more than one field.
 *
 * Everything else is a single control, so its key and the path that page marks
 * it by are the same string. `chatDefaultGuards` is seven controls, and
 * reporting it whole would tell the page that a fold holding one guard row
 * holds a change when what actually moved was one of the other six.
 */
const SPLIT_KEY = "chatDefaultGuards";

/** Every leaf under a fixed-shape value, as the dotted path that reaches it. */
function leafPaths(value: unknown, prefix: string): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return [prefix];
  }
  return Object.keys(value).flatMap((key) =>
    leafPaths((value as Record<string, unknown>)[key], `${prefix}.${key}`),
  );
}

function at(obj: unknown, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>(
      (v, k) =>
        v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined,
      obj,
    );
}

/**
 * Which settings this install has moved off the value this build ships.
 *
 * It exists so the settings page can fold a control that is set once per
 * install without hiding one that is *not* at its shipped value — a setting
 * behind a summary at a number the reader does not expect is the standard way
 * a fold costs more than it saves.
 *
 * Derived from `SETTINGS_KEYS` rather than copied from the page's
 * `EDITABLE_PATHS`, which lives in a `"use client"` module a route cannot
 * import: one list is the settings there are, the other is the settings that
 * page draws, and a copy of the second over here would be right on the day it
 * was written and silently short a key afterwards. The page asks about the
 * paths it draws and ignores the rest.
 *
 * The guard set is walked against `DEFAULTS`' own shape, which is safe because
 * `normalizePolicy` below fills every policy field in on the way through — a
 * stored guard set always has exactly those leaves.
 */
function nonDefaultKeys(settings: Settings): string[] {
  // `settingsDefaults()` and not `DEFAULTS`: a catalogue model discovery added
  // to is still the default, and `saveSettings` agrees, so the fold must too.
  const defaults = settingsDefaults();
  const paths: string[] = [];
  for (const key of SETTINGS_KEYS) {
    if (sameValue(settings[key], defaults[key])) continue;
    if (key !== SPLIT_KEY) {
      paths.push(key);
      continue;
    }
    for (const path of leafPaths(defaults[key], key)) {
      if (!sameValue(at(settings, path), at(defaults, path))) paths.push(path);
    }
  }
  return paths;
}

export async function GET(req: Request) {
  const settings = getSettings();
  return NextResponse.json({
    settings,
    // A third top-level field rather than a member of `env`: that object is
    // about the environment the container was given, and this is about the
    // stored blob.
    nonDefaultKeys: nonDefaultKeys(settings),
    env: {
      workspaceRoot: WORKSPACE_ROOT,
      workspaceMounts: WORKSPACE_MOUNTS,
      claudeHome: CLAUDE_HOME,
      adminKeyConfigured: hasAdminKey(),
      // Reported, never echoed: a run that cannot reach GitHub fails inside a
      // tool call, so the only cheap way to know beforehand is to say here
      // whether the container was given a credential at all.
      githubTokenConfigured: hasGithubToken(),
      // And *how wide* it is, which is the question at more than one
      // repository: one install-wide token reaches every repository the
      // operator points this at, and nothing else on this page says so.
      // Folders, never values.
      githubTokens: githubTokenSummary(),
      // What confines a tool call, which nothing else on any page says. The
      // reading is taken per request rather than at boot for the reason
      // `sandbox.ts` gives: a stale answer about a boundary is the failure this
      // row exists to prevent.
      sandbox: {
        ...currentSandbox(),
        // The other half of the same answer, composed here because one half
        // reads a file and the other reads `run_events`, and `currentSandbox`
        // is also what the boot line prints — before any run has failed.
        failureNote: sandboxFailureNote(recentSandboxFailures()),
      },
      authEnabled: authEnabled(),
      // How many browser sign-ins are outstanding — a question that had no
      // answer at all while the cookie was UF_AUTH_TOKEN itself.
      activeSessions: authEnabled() ? activeSessionCount() : 0,
      // Failed sign-ins, so a burst is visible after it happened. Nothing
      // anywhere recorded that anybody had ever guessed at the token, which is
      // half of what made an unbounded login route hard to notice.
      signIn: loginFailureSummary(),
      // Whether the image carries the plugin the TokenEconomizer switch loads,
      // so the switch can say so rather than read as on and do nothing.
      tokenEconomizerAvailable: tokenEconomizerAvailable(),
    },
  });
}

/**
 * A value this route will not store.
 *
 * Thrown from `optionalNumber` and the `weeklyAnchor` branch, caught once in
 * `putHandler` and answered with a 400. Throwing is the only shape that can
 * refuse on behalf of every caller at once: the parse ends in a single
 * `saveSettings`, so a throw before it refuses the whole PUT — the other
 * fields in the same body are not half-saved — the way every other 400 on
 * this route does, while a sentinel returned from the helper would need one
 * of those per field to mean the same thing.
 */
class FieldRefusal extends Error {}

async function putHandler(req: Request) {
  const read = await readJsonObject(req);
  if (!read.ok) return read.response;
  const body = read.body;

  try {
    return await applySettingsPut(body);
  } catch (error) {
    if (error instanceof FieldRefusal) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    throw error;
  }
}

async function applySettingsPut(body: Record<string, unknown>): Promise<Response> {
  // A number the page or an operator typed, with the one shared refusal.
  //
  // Blank, `null` and `undefined` are "no limit", the reading every consumer
  // of a stored value takes, and that stays. Anything else that is not a
  // non-negative number is refused rather than folded to `null`: `null` is no
  // limit, so the old fold answered a typo — a -50, a "5O", a 0 a field's own
  // rule floors — with the removal of a guard and a 200 with a saved badge.
  // The normalizers in lib/ keep the total fold: they run twice over stored
  // blobs and have no error channel. This route has one.
  //
  // `zeroMeansOff` is the one per-field decision the fold leaves: for the
  // money and token limits 0 is the same request as off (and a stored 0 would
  // reach a child as `--max-budget-usd 0`, a budget nothing can satisfy),
  // while for the caps and horizons 0 is a value the call site then floors.
  const optionalNumber = (
    field: string,
    v: unknown,
    zeroMeansOff: boolean,
  ): number | null => {
    // The sentence is `budgetNumberRefusal`'s, shared with the doors that
    // take a run's, a template's and a workflow's limits.
    const refusal = budgetNumberRefusal(field, v);
    if (refusal) throw new FieldRefusal(refusal);
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return zeroMeansOff && n === 0 ? null : n;
  };

  // Refused rather than dropped: a key this route has no branch for answered
  // 200 with nothing stored, so a misspelt setting read as saved.
  const unknownKeys = Object.keys(body).filter(
    (key) => !(SETTINGS_KEYS as readonly string[]).includes(key),
  );
  if (unknownKeys.length > 0) {
    throw new FieldRefusal(
      `Not a setting: ${unknownKeys.map((key) => JSON.stringify(key)).join(", ")}.`,
    );
  }

  // The type checks every field below goes through, each refusing with the
  // field's name. `String(…)` stored an object as "[object Object]" — a billed
  // prompt on every cycle — and `Boolean(…)` read the string "false" as on.
  // Absent and `null` read as blank text, `optionalStringField`'s rule; a
  // switch and a number have no blank, so `null` is refused for them.
  const textField = (key: string): string => {
    const read = optionalStringField(body, key);
    if (!read.ok) throw new FieldRefusal(read.error);
    return read.value ?? "";
  };
  const booleanField = (key: string): boolean => {
    const v = body[key];
    if (typeof v !== "boolean") {
      throw new FieldRefusal(`"${key}" has to be true or false; got ${jsonKind(v)}.`);
    }
    return v;
  };
  const numberField = (key: string): number => {
    const v = body[key];
    if (typeof v !== "number") {
      throw new FieldRefusal(`"${key}" has to be a number; got ${jsonKind(v)}.`);
    }
    return v;
  };
  // The two shapes the list settings take: the page sends an array and a
  // person pasting into a textarea sends lines.
  const listOf = (key: string, raw: unknown): string[] => {
    if (raw === null || raw === undefined) return [];
    if (typeof raw === "string") return raw.split(/[\n,]/);
    if (Array.isArray(raw) && raw.every((item) => typeof item === "string")) return raw;
    throw new FieldRefusal(
      `"${key}" has to be a list of strings or a string of lines; got ${jsonKind(raw)}` +
        `${Array.isArray(raw) ? " holding something that is not a string" : ""}.`,
    );
  };

  const patch: Partial<Settings> = {};

  // A string, trimmed, and never validated into a pass here: `landGate` is the
  // one place that decides whether a command is runnable, and duplicating that
  // judgement in the route is how the two drift into disagreeing.
  if ("landVerifyCommand" in body)
    patch.landVerifyCommand = textField("landVerifyCommand").trim();

  // The same hands-off stance as the line above, and a blank command is dropped
  // rather than stored: it would read as "no check for this folder" when the
  // rule is that it falls back to the install-wide one, and an entry that does
  // nothing is how an operator comes to believe a gate is set.
  if ("landVerifyCommandByRepo" in body) {
    const raw = body.landVerifyCommandByRepo;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new FieldRefusal(
        `landVerifyCommandByRepo must be an object of folder to command; got ${JSON.stringify(raw)}.`,
      );
    }
    const map: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value !== "string") {
        throw new FieldRefusal(
          `landVerifyCommandByRepo[${JSON.stringify(key)}] must be a string; got ${JSON.stringify(value)}.`,
        );
      }
      const folder = key.trim().replace(/\/+$/, "");
      const command = value.trim();
      if (folder && command) map[folder] = command;
    }
    patch.landVerifyCommandByRepo = map;
  }

  if ("sessionCostLimit" in body)
    patch.sessionCostLimit = optionalNumber("sessionCostLimit", body.sessionCostLimit, true);
  if ("weeklyCostLimit" in body)
    patch.weeklyCostLimit = optionalNumber("weeklyCostLimit", body.weeklyCostLimit, true);
  if ("sessionTokenLimit" in body)
    patch.sessionTokenLimit = optionalNumber("sessionTokenLimit", body.sessionTokenLimit, true);
  if ("weeklyTokenLimit" in body)
    patch.weeklyTokenLimit = optionalNumber("weeklyTokenLimit", body.weeklyTokenLimit, true);

  if ("reservedHeadroomFraction" in body) {
    const n = optionalNumber("reservedHeadroomFraction", body.reservedHeadroomFraction, true);
    // Accept a percentage typed as 0–100 as well as a 0–1 fraction. Capped at
    // 0.95 so a slip cannot drive the effective ceiling to zero and wedge
    // every run behind a guard that can never pass.
    patch.reservedHeadroomFraction =
      n === null ? null : Math.min(n > 1 ? n / 100 : n, 0.95);
  }

  if ("weeklyAnchor" in body) {
    const a = body.weeklyAnchor;
    if (a === null) patch.weeklyAnchor = null;
    else if (!isJsonObject(a)) {
      throw new FieldRefusal(`"weeklyAnchor" has to be an object or null; got ${jsonKind(a)}.`);
    } else {
      // Not `Number(…)`, which read `true` as Monday and `"3"` as Wednesday;
      // `Number.isInteger` below refuses anything that is not a number.
      const weekday = a.weekday as number;
      const hourUTC = a.hourUTC as number;
      // Out of range is refused rather than folded to `null`: `null` is a
      // rolling seven days, so a mistyped hour would silently replace the week
      // the operator meant with a window that moves — the same silent blank
      // the numbers above used to be.
      if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) {
        throw new FieldRefusal(
          `weeklyAnchor.weekday must be an integer from 0 (Sunday) to 6; got ${JSON.stringify(a.weekday)}.`,
        );
      }
      if (!Number.isInteger(hourUTC) || hourUTC < 0 || hourUTC > 23) {
        throw new FieldRefusal(
          `weeklyAnchor.hourUTC must be an integer from 0 to 23; got ${JSON.stringify(a.hourUTC)}.`,
        );
      }
      patch.weeklyAnchor = { weekday, hourUTC };
    }
  }

  if ("sessionResetOverrideAt" in body) {
    const raw = body.sessionResetOverrideAt;
    if (raw === null || raw === undefined || raw === "") {
      patch.sessionResetOverrideAt = null;
    } else {
      // Not `Number(raw)`, which stored `true` as an anchor at epoch 1 ms.
      const at = typeof raw === "number" ? raw : Number.NaN;
      // A window resets five hours after it opens and it cannot have opened in
      // the future, so anything past now+5h describes no window at all — almost
      // always a date typo. Refusing beats storing it: it would silently blank
      // the session meter the moment its anchor arrived.
      if (!Number.isFinite(at) || at <= 0 || at > Date.now() + FIVE_HOURS_MS) {
        return NextResponse.json(
          {
            error:
              "sessionResetOverrideAt must be a past or near-future epoch " +
              `(no more than 5 hours ahead); got ${JSON.stringify(raw)}.`,
          },
          { status: 400 },
        );
      }
      patch.sessionResetOverrideAt = at;
    }
  }

  if ("defaultPermissionMode" in body) {
    const v = textField("defaultPermissionMode");
    // Refused rather than dropped. The branch had no `else`, so a mode this
    // route does not know answered 200 and the setting kept the value it
    // already had — and the settings page writes back what it shows, so a
    // mistyped mode read as saved and then came back on every later Save.
    // `PERMISSION_MODES` rather than a copy of the list: it is the one the
    // flag is narrowed against, and the sentence has to name what that is.
    if ((PERMISSION_MODES as readonly string[]).includes(v)) {
      patch.defaultPermissionMode = v as Settings["defaultPermissionMode"];
    } else {
      throw new FieldRefusal(
        `"defaultPermissionMode" has to be one of ${PERMISSION_MODES.map((mode) =>
          JSON.stringify(mode),
        ).join(", ")}; got ${JSON.stringify(v)}.`,
      );
    }
  }

  // Ahead of `defaultModel`, and read back by it below, because one Save
  // commits every field: a page that switches a model off and moves the default
  // off it in the same press must be judged against the list it is sending, not
  // the one already stored, or the only way to retire a model would be two
  // saves in an order nothing tells the operator.
  if ("modelCatalogue" in body) {
    const result = normalizeModelCatalogue(body.modelCatalogue);
    if ("error" in result) {
      return NextResponse.json({ error: result.error }, { status: 400 });
    }
    patch.modelCatalogue = result.catalogue;
  }

  if ("defaultModel" in body) {
    const model = textField("defaultModel").trim() || null;
    // `defaultAgentId`'s rule: refuse where the person is. A default naming a
    // model this install has switched off pre-fills a run form with a value
    // every other door would then refuse.
    const refusal = modelRefusal(
      patch.modelCatalogue ?? getSettings().modelCatalogue,
      model,
    );
    if (refusal) return NextResponse.json({ error: refusal }, { status: 400 });
    patch.defaultModel = model;
  }

  // The Codex pair, in the same order and for the same reason as the Claude
  // pair above. Each is judged against its own list only: a Codex slug is
  // never on the Claude list, and the two defaults never stand in for each
  // other.
  if ("codexModelCatalogue" in body) {
    const result = normalizeModelCatalogue(body.codexModelCatalogue);
    if ("error" in result) {
      return NextResponse.json({ error: `Codex models: ${result.error}` }, { status: 400 });
    }
    patch.codexModelCatalogue = result.catalogue;
  }

  if ("codexDefaultModel" in body) {
    const model = textField("codexDefaultModel").trim() || null;
    const refusal = modelRefusal(
      patch.codexModelCatalogue ?? getSettings().codexModelCatalogue,
      model,
      "codex",
    );
    if (refusal) return NextResponse.json({ error: refusal }, { status: 400 });
    patch.codexDefaultModel = model;
  }

  if ("defaultAgentId" in body) {
    const id = textField("defaultAgentId").trim();
    if (!id) {
      patch.defaultAgentId = null;
    } else {
      // Refused here rather than stored and discovered later, which is
      // `normalizeTemplateInput`'s rule: this is the door with a person behind
      // it and an error channel, and a default that names an agent Claude Code
      // will not register is a form that pre-fills a run which dies at the
      // spawn. `agentRefusal` is the one wording, so this says what the run
      // door and the template door say.
      const refusal = agentRefusal(id, agentKnowledgeOf(getAgent(id)));
      if (refusal) return NextResponse.json({ error: refusal }, { status: 400 });
      patch.defaultAgentId = id;
    }
  }

  if ("knowledgeBaseMountId" in body) {
    const id = textField("knowledgeBaseMountId").trim();
    if (!id) {
      patch.knowledgeBaseMountId = null;
    } else if (!WORKSPACE_MOUNTS.some((m) => m.id === id)) {
      // `defaultAgentId`'s rule: refuse where the person is. A mount id stored
      // now and found missing later is a knowledge base whose only symptom is
      // an empty page in a section that has no reason to be empty.
      return NextResponse.json(
        { error: `No workspace mount is configured with id "${id}".` },
        { status: 400 },
      );
    } else {
      patch.knowledgeBaseMountId = id;
    }
  }

  if ("knowledgeBaseSubpath" in body) {
    const raw = textField("knowledgeBaseSubpath");
    const subpath = normalizeSubpath(raw);
    // Refused rather than normalized away: `../vault` is a person describing a
    // place outside the mount, and silently storing `vault` would answer with a
    // different directory than the one they typed.
    if (subpath.split("/").includes("..")) {
      return NextResponse.json(
        { error: `The knowledge base subpath must stay inside the mount: "${raw}" does not.` },
        { status: 400 },
      );
    }
    patch.knowledgeBaseSubpath = subpath;
  }

  if ("dreamingEnabled" in body) {
    patch.dreamingEnabled = booleanField("dreamingEnabled");
  }

  if ("dreamingMinutes" in body) {
    const v = numberField("dreamingMinutes");
    // A time of day, so the range is the day. Refused rather than clamped:
    // `1440` is somebody meaning midnight and getting the wrong end of it, and
    // silently storing `0` would fire a day earlier than they asked for.
    if (!Number.isInteger(v) || v < 0 || v > 1439) {
      return NextResponse.json(
        { error: "The Dreaming time must be a whole number of minutes from 0 to 1439." },
        { status: 400 },
      );
    }
    patch.dreamingMinutes = v;
  }

  if ("dreamingTimeZone" in body) {
    const zone = textField("dreamingTimeZone").trim();
    // Asked of the platform rather than matched against a list this app would
    // have to keep: `defaultAgentId`'s rule, refuse where the person is. A zone
    // stored now and found unknown later silently moves every day boundary the
    // feature is denominated in to UTC, which is a readout about the wrong day.
    try {
      new Intl.DateTimeFormat("en-CA", { timeZone: zone });
    } catch {
      return NextResponse.json(
        { error: `"${zone}" is not a time zone this system knows.` },
        { status: 400 },
      );
    }
    patch.dreamingTimeZone = zone;
  }

  if ("dreamingMinDays" in body) {
    const v = numberField("dreamingMinDays");
    if (!Number.isInteger(v) || v < 1 || v > 30) {
      return NextResponse.json(
        { error: "A failure must span between 1 and 30 days before it is written." },
        { status: 400 },
      );
    }
    patch.dreamingMinDays = v;
  }

  if ("dreamingMaxCostUSD" in body) {
    const v = numberField("dreamingMaxCostUSD");
    // No way to express "no limit", on `scheduleRefusal`'s reasoning: a clock
    // removes the person who would have seen what the last run cost.
    if (!Number.isFinite(v) || v <= 0) {
      return NextResponse.json(
        { error: "Dreaming needs a spend limit above zero; it runs with nobody present." },
        { status: 400 },
      );
    }
    patch.dreamingMaxCostUSD = v;
  }

  if ("dreamingMaxPerNight" in body) {
    const v = numberField("dreamingMaxPerNight");
    if (!Number.isInteger(v) || v < 1 || v > 50) {
      return NextResponse.json(
        { error: "A night may write between 1 and 50 notes." },
        { status: 400 },
      );
    }
    patch.dreamingMaxPerNight = v;
  }

  if ("continuationPrompt" in body) {
    const v = textField("continuationPrompt").trim();
    if (v) patch.continuationPrompt = v;
  }

  if ("telemetryForRuns" in body) {
    patch.telemetryForRuns = booleanField("telemetryForRuns");
  }

  if ("taskboardForRuns" in body) {
    patch.taskboardForRuns = booleanField("taskboardForRuns");
  }

  if ("validateTaskCompletion" in body) {
    patch.validateTaskCompletion = booleanField("validateTaskCompletion");
  }

  if ("validationBudgetUSD" in body) {
    // Blank means "no cap", the reading every switchable budget rule here
    // takes. It is the only money bound on the one child this app starts
    // without being asked, so removing it is the operator's explicit act.
    patch.validationBudgetUSD = optionalNumber("validationBudgetUSD", body.validationBudgetUSD, true);
  }

  if ("maxValidationCycles" in body) {
    // Floored at zero and **never null**, unlike every budget above it: this is
    // half of a terminus, so there must be no way to type "no limit". Zero is
    // the off switch and is a real answer — the task is still held open and the
    // operator still sees the verdict; nothing buys a cycle.
    const n = optionalNumber("maxValidationCycles", body.maxValidationCycles, false);
    patch.maxValidationCycles = n === null ? 0 : Math.max(0, Math.floor(n));
  }

  if ("planUsageFromApi" in body) {
    patch.planUsageFromApi = booleanField("planUsageFromApi");
  }

  if ("includeSidechains" in body) {
    patch.includeSidechains = booleanField("includeSidechains");
  }

  if ("forwardSubAgentText" in body) {
    patch.forwardSubAgentText = booleanField("forwardSubAgentText");
  }

  // This one widens what a run may do, so a stray string must not switch it
  // on — which `booleanField` now refuses for every switch, not only this one.
  if ("codexNetworkAccess" in body) {
    patch.codexNetworkAccess = booleanField("codexNetworkAccess");
  }

  if ("runEffort" in body) {
    // Refused rather than coerced: the value lands on every work cycle's argv,
    // and a level the CLI does not know fails every spawn.
    if (body.runEffort !== null && !isEffortLevel(body.runEffort)) {
      return NextResponse.json(
        { error: `runEffort must be null or one of ${EFFORT_LEVELS.join(", ")}` },
        { status: 400 },
      );
    }
    patch.runEffort = body.runEffort;
  }

  if ("localRunEffort" in body) {
    // Refused rather than coerced, `runEffort`'s reason: the value reaches
    // every local cycle's argv.
    if (body.localRunEffort !== null && !isEffortLevel(body.localRunEffort)) {
      return NextResponse.json(
        { error: `localRunEffort must be null or one of ${EFFORT_LEVELS.join(", ")}` },
        { status: 400 },
      );
    }
    patch.localRunEffort = body.localRunEffort;
  }

  if ("localAutoReview" in body) {
    patch.localAutoReview = booleanField("localAutoReview");
  }

  if ("localFixRounds" in body) {
    // Refused rather than clamped: a cap the operator typed and did not get is
    // fix runs they did not expect, or none where they expected some.
    const n = body.localFixRounds;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > MAX_LOCAL_FIX_ROUNDS) {
      return NextResponse.json(
        { error: `localFixRounds must be a whole number from 0 to ${MAX_LOCAL_FIX_ROUNDS}; got ${JSON.stringify(n)}.` },
        { status: 400 },
      );
    }
    patch.localFixRounds = n;
  }
  if ("localAutoFixRounds" in body) {
    // Null follows the total, `settings.localAutoFixRounds`. A number past the
    // total is taken and read as the total (`autoFixRounds`), so lowering the
    // total never leaves this one refusing a save it did not make.
    const n = body.localAutoFixRounds;
    if (n !== null && (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > MAX_LOCAL_FIX_ROUNDS)) {
      return NextResponse.json(
        { error: `localAutoFixRounds must be null or a whole number from 0 to ${MAX_LOCAL_FIX_ROUNDS}; got ${JSON.stringify(n)}.` },
        { status: 400 },
      );
    }
    patch.localAutoFixRounds = n;
  }

  if ("codexRunEffort" in body) {
    // Refused rather than coerced, `runEffort`'s reason: the value reaches
    // every Codex cycle's argv.
    if (body.codexRunEffort !== null && !isCodexEffortLevel(body.codexRunEffort)) {
      return NextResponse.json(
        { error: `codexRunEffort must be null or one of ${CODEX_EFFORT_LEVELS.join(", ")}` },
        { status: 400 },
      );
    }
    patch.codexRunEffort = body.codexRunEffort;
  }

  if ("readGuard" in body) {
    patch.readGuard = booleanField("readGuard");
  }

  if ("runAutoMemory" in body) {
    patch.runAutoMemory = booleanField("runAutoMemory");
  }

  if ("tokenEconomizer" in body) {
    patch.tokenEconomizer = booleanField("tokenEconomizer");
  }

  // The three modes are refused rather than coerced: each value reaches a
  // child's environment as `TE_<MECHANISM>`, and the plugin ignores a value it
  // does not know with a warning nobody reads, falling back to its own default
  // — which for the loop guard is the one that makes unmetered model calls.
  if ("tokenEconomizerToolprune" in body) {
    if (!isTokenEconomizerToolprune(body.tokenEconomizerToolprune)) {
      return NextResponse.json(
        { error: `tokenEconomizerToolprune must be one of ${TOKENECONOMIZER_TOOLPRUNE.join(", ")}` },
        { status: 400 },
      );
    }
    patch.tokenEconomizerToolprune = body.tokenEconomizerToolprune;
  }
  if ("tokenEconomizerMicroskills" in body) {
    if (!isTokenEconomizerMicroskills(body.tokenEconomizerMicroskills)) {
      return NextResponse.json(
        { error: `tokenEconomizerMicroskills must be one of ${TOKENECONOMIZER_MICROSKILLS.join(", ")}` },
        { status: 400 },
      );
    }
    patch.tokenEconomizerMicroskills = body.tokenEconomizerMicroskills;
  }
  if ("tokenEconomizerLoopguard" in body) {
    if (!isTokenEconomizerLoopguard(body.tokenEconomizerLoopguard)) {
      return NextResponse.json(
        { error: `tokenEconomizerLoopguard must be one of ${TOKENECONOMIZER_LOOPGUARD.join(", ")}` },
        { status: 400 },
      );
    }
    patch.tokenEconomizerLoopguard = body.tokenEconomizerLoopguard;
  }
  if ("tokenEconomizerQuietMinutes" in body) {
    // Refused rather than clamped: the plugin ignores a value it cannot read
    // and falls back to its own 60, so a typo would read as saved and change
    // nothing. Zero is a real answer — write at once — and a day is the
    // plugin's own ceiling on any wait.
    const n = numberField("tokenEconomizerQuietMinutes");
    if (!Number.isInteger(n) || n < 0 || n > 1440) {
      return NextResponse.json(
        { error: "tokenEconomizerQuietMinutes must be a whole number of minutes from 0 to 1440" },
        { status: 400 },
      );
    }
    patch.tokenEconomizerQuietMinutes = n;
  }

  if ("readGuardMaxTokens" in body) {
    const n = optionalNumber("readGuardMaxTokens", body.readGuardMaxTokens, false);
    // Blank means no cap, which is the rule every switchable limit here
    // follows, and leaves the repeat-read half of the guard running alone.
    //
    // Clamped rather than refused at the top, and the ceiling is not this
    // app's: the CLI already refuses a whole read past `CLI_MAX_READ_TOKENS`
    // with the same advice, so a stored 50,000 would be a number the operator
    // typed, the page echoed back, and nothing ever acted on. One below it is
    // the largest value that still means something. The floor is a whole line
    // of guessing avoided — 500 tokens is small enough to be a deliberate
    // choice and large enough that a file of any substance is not refused
    // before the operator has seen what the guard does.
    patch.readGuardMaxTokens =
      n === null
        ? null
        : Math.min(CLI_MAX_READ_TOKENS - 1, Math.max(500, Math.floor(n)));
  }

  if ("freshStartContextTokens" in body) {
    const n = optionalNumber("freshStartContextTokens", body.freshStartContextTokens, false);
    // Blank is off, and off is `--resume` on every cycle — what every install
    // does today. Floored at 20,000 because a threshold under one cycle's
    // opening context would restart every cycle unconditionally, which is not
    // a threshold but a different feature, and one nobody asked for.
    patch.freshStartContextTokens = n === null ? null : Math.max(20_000, Math.floor(n));
  }

  if ("maxConcurrentRuns" in body) {
    const n = optionalNumber("maxConcurrentRuns", body.maxConcurrentRuns, false);
    // Blank means no limit, matching every other switchable rule. Floor at 1 so
    // a typed 0 cannot wedge every run behind a cap nothing can satisfy.
    patch.maxConcurrentRuns = n === null ? null : Math.max(1, Math.floor(n));
  }

  if ("maxConcurrentAssists" in body) {
    const n = optionalNumber("maxConcurrentAssists", body.maxConcurrentAssists, false);
    // Same two rules as the cap above, and the floor of 1 matters more here: a
    // 0 would wedge every review, resolution and chat turn behind a budget
    // nothing can satisfy, and leave a workflow's deciding blocks `waiting`
    // for a slot that can never come free.
    patch.maxConcurrentAssists = n === null ? null : Math.max(1, Math.floor(n));
  }

  if ("maxConcurrentLocalRuns" in body) {
    const n = optionalNumber("maxConcurrentLocalRuns", body.maxConcurrentLocalRuns, false);
    // The run cap's two rules: a 0 would leave every local run queued behind a
    // cap nothing can satisfy.
    patch.maxConcurrentLocalRuns = n === null ? null : Math.max(1, Math.floor(n));
  }

  if ("isolationCopyGlobs" in body) {
    patch.isolationCopyGlobs = listOf("isolationCopyGlobs", body.isolationCopyGlobs)
      .map((g) => g.trim())
      .filter(Boolean);
  }

  if ("resolveAllowedTools" in body) {
    // An empty list is the meaningful default here rather than an omission —
    // it is how an operator turns the grant back off.
    patch.resolveAllowedTools = listOf("resolveAllowedTools", body.resolveAllowedTools)
      .map((t) => t.trim())
      .filter(Boolean);
  }

  if ("resolutionBudgetUSD" in body) {
    // Blank means "no cap", as `validationBudgetUSD` reads it: the only bound on
    // a child with no clock, so removing it is the operator's explicit act.
    patch.resolutionBudgetUSD = optionalNumber("resolutionBudgetUSD", body.resolutionBudgetUSD, true);
  }

  if ("isolationCopyGlobsByRepo" in body) {
    const raw = body.isolationCopyGlobsByRepo;
    // Refused rather than read as `{}`, which cleared every repository's list.
    if (raw !== null && !isJsonObject(raw)) {
      throw new FieldRefusal(
        `"isolationCopyGlobsByRepo" has to be an object of folder to patterns; got ${jsonKind(raw)}.`,
      );
    }
    const map: Record<string, string[]> = {};
    if (raw) {
      for (const [key, value] of Object.entries(raw)) {
        const folder = key.trim().replace(/\/+$/, "");
        if (!folder) continue;
        const globs = listOf(`isolationCopyGlobsByRepo[${JSON.stringify(key)}]`, value)
          .map((g) => g.trim())
          .filter(Boolean);
        // An entry with no patterns is kept: "this repository copies nothing"
        // is a real answer, and the only way to say it — dropping it would
        // silently hand that repository the install-wide list back.
        map[folder] = globs;
      }
    }
    patch.isolationCopyGlobsByRepo = map;
  }

  if ("isolationPreamble" in body) {
    const v = textField("isolationPreamble").trim();
    if (v) patch.isolationPreamble = v;
  }

  if ("continuedWorkPrompt" in body) {
    // Blank keeps whatever is stored, the same rule the three prompts around it
    // take: what is generated beside this guidance is facts — the branch, the
    // predecessor, the two commands — so emptying it would leave a continuing
    // agent told where the work is and nothing about not undoing it.
    const v = textField("continuedWorkPrompt").trim();
    if (v) patch.continuedWorkPrompt = v;
  }

  if ("donePushbackPrompt" in body) {
    // Blank keeps whatever is stored, matching continuationPrompt: emptying it
    // would silently turn "carry on past DONE" into a wasted, contentless turn.
    const v = textField("donePushbackPrompt").trim();
    if (v) patch.donePushbackPrompt = v;
  }

  // Three switches rather than one, `Settings.secondGuessClaude`'s reason. A
  // stray string must not switch one on, which is what `booleanField` is for.
  if ("secondGuessClaude" in body) {
    patch.secondGuessClaude = booleanField("secondGuessClaude");
  }

  if ("secondGuessCodex" in body) {
    patch.secondGuessCodex = booleanField("secondGuessCodex");
  }

  if ("secondGuessLocal" in body) {
    patch.secondGuessLocal = booleanField("secondGuessLocal");
  }

  if ("secondGuessPrompt" in body) {
    // Blank keeps what is stored, `donePushbackPrompt`'s rule: emptying it
    // would leave a second-guessing cycle with a contract and no instruction,
    // and the agent would be told to check its own work with nothing said about
    // what to look for or what it may not change.
    const v = textField("secondGuessPrompt").trim();
    if (v) patch.secondGuessPrompt = v;
  }

  if ("liveGuardIntervalSeconds" in body) {
    const n = optionalNumber("liveGuardIntervalSeconds", body.liveGuardIntervalSeconds, false);
    // Blank restores the default rather than meaning "no limit", unlike
    // maxConcurrentRuns above. There is no such thing as "no interval": a live
    // run is either checked on some cadence or it is not a live run. Floored at
    // 15s because below that the server re-walks ~/.claude faster than Claude
    // Code writes to it. Not a breach of "blank disables a guard" — that rule
    // is about budget rules, and this is a cadence.
    patch.liveGuardIntervalSeconds = n === null ? 60 : Math.max(15, Math.floor(n));
  }

  if ("maxCycleSilenceMinutes" in body) {
    const n = optionalNumber("maxCycleSilenceMinutes", body.maxCycleSilenceMinutes, false);
    // Blank restores the default rather than meaning "no deadline", for the
    // reason above and one more: a work cycle with no deadline is the defect
    // this setting exists to fix, so there has to be no way to type it. The
    // floor is what keeps the other failure out — a value of a minute or two
    // kills healthy cycles, since the stream is silent for the whole of one
    // model turn and the whole of one tool call.
    patch.maxCycleSilenceMinutes = n === null ? 120 : Math.max(5, Math.floor(n));
  }

  if ("resumeGraceHours" in body) {
    const n = optionalNumber("resumeGraceHours", body.resumeGraceHours, false);
    patch.resumeGraceHours = n === null ? 24 : Math.max(1, Math.floor(n));
  }

  if ("landStrategy" in body) {
    const v = textField("landStrategy");
    // `defaultPermissionMode`'s rule and its reason: the branch had no `else`,
    // so a strategy this route does not know answered 200 having stored
    // nothing, and the next Save wrote the value the page was still showing.
    if (v === "merge" || v === "squash") patch.landStrategy = v;
    else
      throw new FieldRefusal(
        `"landStrategy" has to be one of "merge", "squash"; got ${JSON.stringify(v)}.`,
      );
  }

  if ("killProcessGroup" in body) {
    patch.killProcessGroup = booleanField("killProcessGroup");
  }

  if ("chatDefaultGuards" in body) {
    const guardsField = optionalObjectField(body, "chatDefaultGuards");
    if (!guardsField.ok) throw new FieldRefusal(guardsField.error);
    const g = guardsField.value ?? {};
    const notMode = notStringRefusal("chatDefaultGuards.permissionMode", g.permissionMode);
    if (notMode) throw new FieldRefusal(notMode);
    // Absent is the default, isolated; anything but a boolean is refused,
    // since `!== false` read the string "false" as isolated.
    if (g.isolate !== undefined && g.isolate !== null && typeof g.isolate !== "boolean") {
      throw new FieldRefusal(
        `"chatDefaultGuards.isolate" has to be true or false; got ${jsonKind(g.isolate)}.`,
      );
    }
    const budgetField = optionalObjectField(g, "budget");
    if (!budgetField.ok) {
      return NextResponse.json({ error: budgetField.error }, { status: 400 });
    }
    const rawBudget = budgetField.value ?? {};
    const mode = typeof g.permissionMode === "string" ? g.permissionMode : "";
    if (!(PERMISSION_MODES as readonly string[]).includes(mode)) {
      return NextResponse.json(
        { error: `Unknown permission mode: ${mode}` },
        { status: 400 },
      );
    }

    // Before the fold below, which reads "5O", "$5" and -5 as no limit: every
    // chat proposal without a template inherits this budget, so a typo here is
    // a run with no spending limit for each one that is approved.
    const numberRefusal = policyNumberRefusal(rawBudget, "chatDefaultGuards.budget");
    if (numberRefusal) throw new FieldRefusal(numberRefusal);

    const budget = normalizePolicy(rawBudget);
    // The same pair `POST /api/runs` and `normalizeTemplateInput` refuse, and
    // refused here for the third time rather than coerced: a proposal approved
    // under a guard set with no terminus would be admitted and then refused by
    // `evaluateBudget` seconds later, with the row flickering queued → stopped
    // and nothing said about what to change.
    if (budget.maxIterations === null && budget.maxDurationMinutes === null) {
      return NextResponse.json(
        {
          error:
            "A guard set with no work-cycle limit needs a time limit. Wall " +
            "clock is the only limit that keeps advancing whether or not the " +
            "agent reports what it spent.",
        },
        { status: 400 },
      );
    }

    patch.chatDefaultGuards = {
      permissionMode: mode as Settings["defaultPermissionMode"],
      isolate: g.isolate !== false,
      budget,
    };
  }

  if ("eventRetentionDays" in body) {
    // Blank means "keep for ever", the reading every switchable rule here
    // takes, and a typed fraction is floored to a whole day rather than
    // refused: the sweep runs four times a day, so half a day is not a horizon
    // it can express. Floored at 1 for the same reason `maxConcurrentRuns` is —
    // a typed 0 would otherwise read as "delete a finished run's log the moment
    // it finishes", which is a retention policy nobody asked for.
    const n = optionalNumber("eventRetentionDays", body.eventRetentionDays, false);
    patch.eventRetentionDays = n === null ? null : Math.max(1, Math.floor(n));
  }

  if ("checkoutRetentionDays" in body) {
    // Same reading as the horizon above. Floored at 1 for a sharper version of
    // its reason: a 0 here would reclaim a checkout the moment its run ended,
    // which is the slot the *next* run on that repository was going to reuse.
    const n = optionalNumber("checkoutRetentionDays", body.checkoutRetentionDays, false);
    patch.checkoutRetentionDays = n === null ? null : Math.max(1, Math.floor(n));
  }

  if ("transcriptRetentionDays" in body) {
    // Same reading again, and the same floor — but this one also decides how
    // far back the calendar history on `/usage` is complete, which the period
    // card states from this very number. It is not clamped up to that history:
    // making the horizon a year would defeat the retention, so the card says
    // what is incomplete instead. Nor up to the weekly window, which the guard
    // sums from these files: `transcriptCutoff` keeps the week whatever is
    // stored, which also covers a value saved before that floor existed.
    const n = optionalNumber("transcriptRetentionDays", body.transcriptRetentionDays, false);
    patch.transcriptRetentionDays = n === null ? null : Math.max(1, Math.floor(n));
  }

  if ("chatTurnBudgetUSD" in body) {
    // Blank means "no cap", the same reading every switchable budget rule here
    // takes. It is the one guard on a chat turn other than the clock, so an
    // operator turning it off should have to type the blank themselves.
    patch.chatTurnBudgetUSD = optionalNumber("chatTurnBudgetUSD", body.chatTurnBudgetUSD, true);
  }

  if ("installDailyCostLimitUSD" in body) {
    // Blank means "no cap", the same reading every switchable budget rule here
    // takes — and the shipped default, so an operator turning it *on* is the
    // deliberate act rather than turning it off.
    patch.installDailyCostLimitUSD = optionalNumber("installDailyCostLimitUSD", body.installDailyCostLimitUSD, true);
  }

  // The two share one helper rather than two branches' worth of copy, because
  // they are one setting split in two: a fraction 0–1 the way a run's window
  // guards are, refused above 1 rather than folded, and blank meaning off.
  const optionalFractionLimit = (
    field: "installSessionFractionLimit" | "installWeeklyFractionLimit",
  ): void => {
    const above = fractionAboveOneRefusal(field, "an install window limit", body[field]);
    if (above) throw new FieldRefusal(above);
    patch[field] = optionalNumber(field, body[field], true);
  };

  if ("installSessionFractionLimit" in body) {
    optionalFractionLimit("installSessionFractionLimit");
  }

  if ("installWeeklyFractionLimit" in body) {
    optionalFractionLimit("installWeeklyFractionLimit");
  }

  const planUsageWasFromApi = getSettings().planUsageFromApi;
  const settings = saveSettings(patch);

  // The cached reading outlives the setting otherwise: switching the source
  // off and reloading would keep showing provider percentages for up to five
  // minutes, which reads as the switch not working. Only on a real change,
  // though — the page re-sends every field on every Save, and dropping the
  // cache also drops the last good reading and the 429 back-off with it, so a
  // prompt edit during a refusal spell would leave the fraction guards with
  // nothing to read and send the next request straight back to the endpoint.
  if (settings.planUsageFromApi !== planUsageWasFromApi) invalidatePlanUsage();

  // After the save, because both read the stored value. `startDreaming` used to
  // run at boot alone, so switching Dreaming on here produced a switch that
  // read as on and a timer that did not exist until the next restart —
  // invisible on every surface, and the pane would simply have shown no nights
  // for ever. `armDreaming` sets the cursor only when there is none, so this
  // runs harmlessly on every save of a page that re-sends all its fields.
  if (settings.dreamingEnabled) armDreaming();
  else disarmDreaming();

  // Answered on the PUT as well as the GET: the page sets its state from this
  // response, so without it every fold's count would be stale from the moment
  // the operator pressed Save.
  return NextResponse.json({ settings, nonDefaultKeys: nonDefaultKeys(settings) });
}

/** Wrapped so the request that changed something is on the audit log. */
export const PUT = auditMutation(putHandler);
