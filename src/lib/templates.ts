import { randomUUID } from "node:crypto";
import { db } from "./db";
import {
  ENFORCEMENT_MODES,
  normalizePolicy,
  policyNumberRefusal,
  type BudgetPolicy,
} from "./budget";
import { PERMISSION_MODES, type PermissionMode } from "./settings";
import { agentRefusal, type AgentKnowledge } from "./agents";
import { MAX_TEMPLATE_NAME } from "./apiTypes";
import { optionalObjectField, optionalStringField } from "./http";

/**
 * Named run templates: a saved task prompt and the guards it should run under.
 *
 * A template is **form input, not a run**. It holds no folder claim, consumes
 * no concurrency slot, and nothing derived from `activeRuns()` can see it — the
 * only thing it ever does is pre-fill `POST /api/runs`, which stays the sole
 * authority on every value it carries. That is the whole reason a template can
 * be this cheap: it never has to be reconciled on boot, and deleting one can
 * never orphan work.
 *
 * `permissionMode` is why the narrowing below is duplicated rather than
 * deferred. It reaches `--permission-mode` on a process that edits files, and a
 * template is a *second* route to that flag — the first being the run form, and
 * `reopenRun` refuses to become a third on exactly these grounds. So it is
 * narrowed on save (here), narrowed again on read (a row outlives the build
 * that wrote it), and narrowed a third time by `POST /api/runs`. Only the last
 * is load-bearing for safety. The first is what puts the mistake where it was
 * made instead of at the first attempt to use the template; the second is what
 * stops a value this build does not recognise from ever *widening* what a saved
 * template permits.
 *
 * **The model is here, and it used to be refused.** This paragraph replaces that
 * refusal rather than deleting it, because the reasoning is what a future reader
 * needs and the premise is what changed. The refusal said `settings.defaultModel`
 * already set the model globally and the run form did not offer one at all — so
 * a saved model would be a second place to set one thing, and the second place
 * is the one nobody remembers to check. The form offers one now, which turns
 * that argument around: a template that cannot save a model silently drops half
 * of what the form was set to, and the drift the refusal was written against
 * arrives anyway, from the other direction. What makes the second place
 * tolerable is `agents.ts`'s own ground for `agents.model`: **a model moves cost
 * and never capability**. Every cost guard already covers whatever it selects,
 * because the run's spend lands on its own `result` event and in its telemetry
 * whatever model produced it, and the two routes to `--permission-mode` are
 * still exactly two — this field reaches `--model` and nothing else. Precedence
 * is stated once and applied once: the run's own model wins, then this, then
 * `settings.defaultModel` at `createRun`, and an agent's model still only fills
 * a gap where the run named none, because an explicit `--model` outranks it.
 *
 * What a template deliberately does **not** hold:
 *
 * - **A last-used timestamp.** Ordering is by name, so the picker reads the way
 *   a person scans it. Most-recently-used would need a write on every
 *   instantiation and a `templateId` on the run wire that exists for nothing
 *   else — a lot of machinery to reorder a list of five.
 * - **Placeholders in the prompt.** The text lands in an editable textarea, so
 *   substituting a branch or a ticket number is already free.
 */

export interface RunTemplate {
  id: string;
  name: string;
  prompt: string;
  /** Null means "ask when this template is used". */
  mountId: string | null;
  /** Path within the mount. `""` is the mount root — not the same as null. */
  folder: string | null;
  isolate: boolean;
  permissionMode: PermissionMode;
  /**
   * The saved agent a run from this template is started as, or null.
   *
   * An id rather than a copy, unlike `runs.agent` — see the column note in
   * `db.ts`. It carries no capability with it: an agent holds no tool list and
   * no permission mode, so this is not a fourth route to `--permission-mode`.
   *
   * What it reaches is the **new-run form**, as a seed for the picker there, the
   * same treatment `mountId`/`folder` get and not the treatment the prompt and
   * the guards get. The two server-side readers of a template deliberately do
   * not inherit it: `planProposal` takes the agent off the proposal and
   * `planNode` takes it off the node, each for its own stated reason, so a chat
   * proposal made under this template gets its prompt, its guards and its model
   * from here and its agent from itself. Saying "it carries onto the run like
   * the guards do" would be true of the form and false of both of those.
   *
   * `model` beside it is the deliberate asymmetry rather than an oversight, and
   * it survives a proposal having gained one of its own. A proposal and a node
   * each name their own agent, so inheriting one here would override an answer
   * those surfaces already gave. A node still names no model, so this is the
   * only answer it has; a chat proposal may name one, and *that* one wins —
   * which is inheritance working rather than an exception to it, since null on
   * the proposal is what falls through to here.
   */
  agentId: string | null;
  /**
   * The model a run from this template is started on, or null for none.
   *
   * Free-form, exactly as `agents.model` is: an alias (`sonnet`), a full id
   * (`claude-opus-5`) and the literal `inherit` are all accepted by the CLI, so
   * narrowing to a list this build knows would refuse the model that ships next
   * week. An unrecognised one fails inside the CLI, which is where the set is
   * actually known. **The triple narrowing `permissionMode` gets deliberately
   * does not apply here**: that one exists because a permission mode reaches a
   * flag deciding what a spawned process may *do*, so a value this build does
   * not recognise must never widen it — this one reaches `--model`, which
   * decides what a run costs and nothing else.
   *
   * Unlike `agentId`, this **is** inherited by the two server-side readers of a
   * template: `planProposal` and `planNode` take it with the prompt and the
   * guards. See the note on `agentId` above for the asymmetry and why it is one.
   * `planProposal` reads it *second*, behind a model the chat named on the
   * proposal itself; `planNode` has nothing above it to read.
   */
  model: string | null;
  budget: BudgetPolicy;
  createdAt: number;
  updatedAt: number;
}

/**
 * What a template is validated against — the registry, as of now.
 *
 * An argument rather than a read, for `normalizeWorkflowInput`'s reason: it is
 * what keeps this function pure and testable without a database, and what makes
 * "saved, then no longer startable" something the save door and the run door can
 * say in the same words at two different moments.
 */
export interface TemplateKnowledge {
  agents: AgentKnowledge;
}

/** A template stripped of its identity — everything a save or an edit supplies. */
export type TemplateInput = Omit<
  RunTemplate,
  "id" | "createdAt" | "updatedAt"
>;

export type TemplateNormalization =
  | { ok: true; value: TemplateInput }
  | { ok: false; error: string };

/* ------------------------------------------------------------------ */
/* Validation — pure, and the reason this file has a test              */
/* ------------------------------------------------------------------ */

/** The two limits whose blank box would otherwise save as no limit at all. */
const BLANK_LIMIT_REFUSALS: ReadonlyArray<readonly [keyof BudgetPolicy, string]> =
  [
    [
      "maxRunCostUSD",
      "Enter an amount above $0, or switch the spending limit off — a blank box saves a template with no spending limit at all.",
    ],
    [
      "maxDurationMinutes",
      "Enter a number of minutes, or switch the time limit off — a blank box saves a template with no time limit at all.",
    ],
  ];

/** The two window guards, and how a refusal names each one. */
const WINDOW_GUARDS: ReadonlyArray<readonly [keyof BudgetPolicy, string]> = [
  ["maxSessionFraction", "the 5-hour guard"],
  ["maxWeeklyFraction", "the weekly guard"],
];

/**
 * Read a template off the wire, refusing anything that could not be run.
 *
 * Pure and total in the sense that matters: it never throws, and every refusal
 * names something the operator can change. It is deliberately stricter than
 * `normalizePolicy`, which has no error channel and must coerce — a template is
 * saved once and used many times, so the moment to reject a value is while the
 * person who typed it is still looking at it.
 *
 * `known` is what makes that true of the agent as well: a template naming an
 * agent that is not there is refused here *and* at instantiation, in the same
 * words, rather than being saveable and then failing weeks later against a form
 * nobody remembers filling in.
 */
export function normalizeTemplateInput(
  raw: unknown,
  known: TemplateKnowledge,
): TemplateNormalization {
  const o = (raw ?? {}) as Record<string, unknown>;

  const nameField = optionalStringField(o, "name");
  if (!nameField.ok) return { ok: false, error: nameField.error };
  const name = (nameField.value ?? "").trim();
  if (!name) return { ok: false, error: "A template needs a name." };
  if (name.length > MAX_TEMPLATE_NAME) {
    return {
      ok: false,
      error: `A template name is at most ${MAX_TEMPLATE_NAME} characters.`,
    };
  }

  // `String()` would save "[object Object]" as the task every run started from
  // this template is given.
  const promptField = optionalStringField(o, "prompt");
  if (!promptField.ok) return { ok: false, error: promptField.error };
  const prompt = (promptField.value ?? "").trim();
  if (!prompt) {
    return {
      ok: false,
      error:
        "A template needs a task. The prompt is the part worth saving — the " +
        "guards take seconds to re-set, a prompt that took three attempts to " +
        "get right does not.",
    };
  }

  // Narrowed against the same four literals `POST /api/runs` uses, and for the
  // same reason: this value reaches `--permission-mode` on a process that edits
  // files. Refused here as well so it lands where the mistake was made.
  const permissionMode = String(o.permissionMode ?? "acceptEdits");
  if (!(PERMISSION_MODES as readonly string[]).includes(permissionMode)) {
    return { ok: false, error: `Unknown permission mode: ${permissionMode}` };
  }

  const budgetField = optionalObjectField(o, "budget");
  if (!budgetField.ok) return { ok: false, error: budgetField.error };
  const rawBudget = budgetField.value ?? {};

  // Same narrowing as the run route: this decides whether a running agent is
  // killed part-way through a work cycle, so an unrecognised mode is reported
  // rather than quietly downgraded to the safe default.
  if (rawBudget.enforcement !== undefined && rawBudget.enforcement !== null) {
    const candidate = String(rawBudget.enforcement);
    if (!(ENFORCEMENT_MODES as readonly string[]).includes(candidate)) {
      return { ok: false, error: `Unknown enforcement mode: ${candidate}` };
    }
  }

  // The wire says "switched on, box left blank" as `""` and "off" as `null`,
  // and `normalizePolicy` reads both as no limit — the `null`/`""`/`0` rule it
  // keeps for every other caller. Here the difference is kept: the run form
  // refuses a blank box at Start, and a template saved from the same form
  // would otherwise carry no cap into the chat and the canvas, which inherit
  // its guards with no form in front of them. `maxIterations` is not on this
  // list because a blank one already fails closed, to one cycle.
  const blankLimit = BLANK_LIMIT_REFUSALS.find(
    ([key]) =>
      typeof rawBudget[key] === "string" &&
      (rawBudget[key] as string).trim() === "",
  );
  if (blankLimit) return { ok: false, error: blankLimit[1] };

  // After the blank box, which has a sentence of its own, and before anything
  // reads a number: `normalizePolicy` folds "5O", "$5" and -5 to no limit and
  // `true` to 1, so a template could be saved that spends without a guard its
  // author typed. Off stays `null`, `0` and an absent key; this refuses the rest.
  const numberRefusal = policyNumberRefusal(rawBudget);
  if (numberRefusal) return { ok: false, error: numberRefusal };

  // The form sends a window guard as a 0–1 fraction, and `normalizePolicy`
  // reads anything above 1 as a percentage and divides it by a hundred — the
  // dual reading every other caller keeps. At this door that second division
  // is silent and permanent: 1.5 from an old build of the form, meaning 150%,
  // is stored as a 1.5% guard that parks every run the template hands out
  // almost at once. Nothing on the wire says which reading was meant, so a
  // value `normalizePolicy` would fold is refused rather than guessed at.
  const foldedGuard = WINDOW_GUARDS.find(([key]) => {
    const n = Number(rawBudget[key]);
    return Number.isFinite(n) && n > 1;
  });
  if (foldedGuard) {
    const [key, label] = foldedGuard;
    return {
      ok: false,
      error:
        `${key} (${label}) is ${String(rawBudget[key])}, but a window guard is ` +
        "a fraction from 0 to 1 — 0.8 for 80%. Above 1 it would be read as a " +
        "percentage and divided by 100.",
    };
  }

  const budget = normalizePolicy(rawBudget);

  // The pair `POST /api/runs` refuses, refused again at the door. Validating
  // only at POST would let a template be saved that can never be instantiated,
  // and the failure would surface weeks later against a form the operator has
  // no memory of filling in.
  if (budget.maxIterations === null && budget.maxDurationMinutes === null) {
    return {
      ok: false,
      error:
        "A template with no work-cycle limit needs a time limit. Wall-clock " +
        "time is the only limit that keeps advancing whether or not the agent " +
        "reports what it spent, so it is the only thing that would end a run " +
        "started from this template.",
    };
  }

  // A folder is a path *within* a mount, so the two are stored together or not
  // at all — a folder with no mount names nothing. Null is "ask when used"; the
  // empty string is a real answer (the mount root), and collapsing the two
  // would silently turn "no folder recorded" into "the whole workspace", which
  // is the one selection that blocks every other run in the tree.
  //
  // Refused rather than read through `String()`, which saved `{path: "api"}`
  // as the folder "[object Object]" and `["api"]` as the folder inside it — and
  // the same for the agent and the model below.
  const mountField = optionalStringField(o, "mountId");
  if (!mountField.ok) return { ok: false, error: mountField.error };
  const folderField = optionalStringField(o, "folder");
  if (!folderField.ok) return { ok: false, error: folderField.error };
  const mountId = mountField.value || null;
  const folder = mountId === null ? null : (folderField.value ?? "");

  // Blank is "no agent", the way every optional string here is. A named one is
  // checked against the registry rather than stored on trust: instantiation
  // refuses an agent that is not there, so saving a template that names one
  // would be saving something that can never be run.
  const agentField = optionalStringField(o, "agentId");
  if (!agentField.ok) return { ok: false, error: agentField.error };
  const agentId = agentField.value?.trim() || null;
  if (agentId !== null) {
    const refusal = agentRefusal(agentId, known.agents);
    if (refusal) return { ok: false, error: refusal };
  }

  // Blank is "this template names no model", the way every optional string here
  // is, and whitespace is blank rather than a value — `--model "  "` is a spawn
  // the CLI refuses where a template naming none is a run that starts. Still
  // not narrowed against a list of models, unlike the permission mode above,
  // and `settings.modelCatalogue` did not change that: the reason was never
  // that no list could exist, it was that a template outlives the build that
  // wrote it and the operator who switches a model off has not asked for their
  // saved prompts to start refusing. The catalogue is read at the doors that
  // start work — `POST /api/runs` and the chat's two tools — in front of the
  // person who can act on the refusal.
  const modelField = optionalStringField(o, "model");
  if (!modelField.ok) return { ok: false, error: modelField.error };
  const model = modelField.value?.trim() || null;

  return {
    ok: true,
    value: {
      name,
      prompt,
      mountId,
      folder,
      agentId,
      model,
      // Matches `POST /api/runs`: anything but an explicit false asks for the
      // isolated checkout, which is the choice that cannot damage the
      // operator's own working tree.
      isolate: o.isolate !== false,
      permissionMode: permissionMode as PermissionMode,
      budget,
    },
  };
}

interface TemplateRow {
  id: string;
  name: string;
  prompt: string;
  mount_id: string | null;
  folder: string | null;
  isolate: number;
  permission_mode: string;
  agent_id: string | null;
  model: string | null;
  budget: string;
  created_at: number;
  updated_at: number;
}

/**
 * A stored row as the rest of the app sees it.
 *
 * Pure — it takes the row rather than reading one — so the narrowing it does is
 * testable without a database.
 */
export function rowToTemplate(row: TemplateRow): RunTemplate {
  // Read-time narrowing must never *widen* what a saved template permits, so an
  // unrecognised mode degrades to `plan`, the only one of the four that cannot
  // write. Symmetric with `normalizePolicy` degrading an unknown enforcement
  // mode to `between-cycles` instead of throwing: a row can outlive the build
  // that wrote it, and the safe reading of a value this build does not
  // understand is the least it could have meant, never the most.
  const permissionMode = (PERMISSION_MODES as readonly string[]).includes(
    row.permission_mode,
  )
    ? (row.permission_mode as PermissionMode)
    : "plan";

  let rawBudget: unknown = {};
  try {
    rawBudget = JSON.parse(row.budget);
  } catch {
    // An unreadable blob normalises to a single work cycle and no other guard,
    // which is the smallest thing this app knows how to run.
  }

  return {
    id: row.id,
    name: row.name,
    prompt: row.prompt,
    mountId: row.mount_id,
    folder: row.folder,
    isolate: row.isolate !== 0,
    permissionMode,
    // Read back as it was written, including an id whose agent has since been
    // deleted: the surfaces that instantiate this refuse such a template by
    // name, and repairing it to null here would turn that refusal into a run
    // quietly started as nobody. A blank column and a blank string are the same
    // absence, which is the one thing collapsed.
    agentId: (row.agent_id ?? "").trim() === "" ? null : row.agent_id,
    // Narrowed on read as well as on save, for the reason the permission mode
    // is: a row outlives the build that wrote it. There is nothing to *narrow*
    // here — a model this build has never heard of is still the right answer —
    // so the whole of it is collapsing the two spellings of absence, a null
    // column and a blank string, into the one the rest of the app reads.
    model: row.model?.trim() || null,
    budget: normalizePolicy(rawBudget),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/* ------------------------------------------------------------------ */
/* Storage                                                             */
/* ------------------------------------------------------------------ */

const COLUMNS = `id, name, prompt, mount_id, folder, isolate, permission_mode,
                 agent_id, model, budget, created_at, updated_at`;

/**
 * Turn SQLite's unique-index violation into the sentence the form should show.
 *
 * The constraint is the check — see the index comment in `db.ts` — so this is
 * where "already exists" becomes readable, rather than a check-then-insert
 * upstream that would say the same thing less reliably.
 */
function withNameConflict<T>(name: string, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    const code = String((err as { code?: unknown } | null)?.code ?? "");
    if (code.startsWith("SQLITE_CONSTRAINT")) {
      throw new Error(
        `A template called “${name}” already exists. Rename this one, or ` +
          `pick that template and update it.`,
      );
    }
    throw err;
  }
}

export function listTemplates(): RunTemplate[] {
  // By name, case-insensitively: the picker is a list a person scans, and the
  // order they scan it in should not depend on which one they last touched.
  const rows = db()
    .prepare(
      `SELECT ${COLUMNS} FROM run_templates ORDER BY name COLLATE NOCASE`,
    )
    .all() as TemplateRow[];
  return rows.map(rowToTemplate);
}

export function getTemplate(id: string): RunTemplate | null {
  const row = db()
    .prepare(`SELECT ${COLUMNS} FROM run_templates WHERE id = ?`)
    .get(id) as TemplateRow | undefined;
  return row ? rowToTemplate(row) : null;
}

/**
 * The template other than `exceptId` that holds `name`, compared as
 * `idx_run_templates_name` compares it, or null.
 *
 * Asked by a chat's template rewrite at the tool and again at the click, so a
 * card that renames a template is refused in a sentence before the index
 * refuses the write — and the catch around that write is never asked to tell
 * a taken name from a failure it cannot handle.
 */
export function templateHoldingName(
  name: string,
  exceptId: string | null,
): RunTemplate | null {
  const row = db()
    .prepare(
      `SELECT ${COLUMNS} FROM run_templates
        WHERE name = ? COLLATE NOCASE AND id IS NOT ?`,
    )
    .get(name, exceptId) as TemplateRow | undefined;
  return row ? rowToTemplate(row) : null;
}

export function createTemplate(input: TemplateInput): RunTemplate {
  const id = randomUUID();
  const now = Date.now();
  withNameConflict(input.name, () =>
    db()
      .prepare(
        `INSERT INTO run_templates
           (id, name, prompt, mount_id, folder, isolate, permission_mode,
            agent_id, model, budget, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.prompt,
        input.mountId,
        input.folder,
        input.isolate ? 1 : 0,
        input.permissionMode,
        input.agentId,
        input.model,
        JSON.stringify(input.budget),
        now,
        now,
      ),
  );
  return getTemplate(id)!;
}

/** Null when there is no such template — the caller answers 404. */
export function updateTemplate(
  id: string,
  input: TemplateInput,
): RunTemplate | null {
  if (!getTemplate(id)) return null;
  withNameConflict(input.name, () =>
    db()
      .prepare(
        `UPDATE run_templates
            SET name = ?, prompt = ?, mount_id = ?, folder = ?, isolate = ?,
                permission_mode = ?, agent_id = ?, model = ?, budget = ?,
                updated_at = ?
          WHERE id = ?`,
      )
      .run(
        input.name,
        input.prompt,
        input.mountId,
        input.folder,
        input.isolate ? 1 : 0,
        input.permissionMode,
        input.agentId,
        input.model,
        JSON.stringify(input.budget),
        Date.now(),
        id,
      ),
  );
  return getTemplate(id);
}

/**
 * Deleting a template touches nothing else. Runs started from one carry their
 * own copy of every value, so there is no cascade to think about and no run
 * that becomes unreadable afterwards.
 */
export function deleteTemplate(id: string): boolean {
  const res = db().prepare("DELETE FROM run_templates WHERE id = ?").run(id);
  return res.changes > 0;
}
