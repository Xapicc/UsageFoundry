/**
 * The pure half of a workflow instance: what its spec is, and what its next
 * step is, from the spec and the runs it already holds.
 *
 * Split out of `workflows.ts` because it is the half with no state in it:
 * `normalizeSpec`, the one authority on whether a graph could ever be started,
 * and the planners that decide, from rows alone, what a pass, a step and an
 * edge do. Nothing here reads the database, spawns anything or writes a row,
 * and nothing here depends on the execution half — which is what makes "what
 * the instance does next" checkable by reading one file rather than eight
 * thousand.
 *
 * `workflows.ts` re-exports what its callers use, not all of it: the four
 * helpers it keeps for itself — `LIVE_BLOCK_STATUSES`, `memberCompleted`,
 * `passCutByRestart`, `passSettled` — are importable here, not from
 * `workflows.ts`.
 */

import { type AgentFacts } from "./agents";
import {
  boardThresholds,
  MAX_FIT_REASON_CHARS,
  MAX_SET_ASIDE,
  MAX_SLICE_DONE_CHARS,
  MAX_SLICE_FILES,
  MAX_SLICE_FILES_AIM,
  MAX_WORK_COMPLETE_CHARS,
  type LoopBoardCountsDTO,
  type WorkflowNodeKind,
} from "./apiTypes";
import {
  isDependencyEdge,
  loopBodyOwners,
  type LoopBoardCondition,
  type LoopBoardThreshold,
  NODE_ID,
  type WorkflowDependencyEdge,
  type WorkflowGraph,
  type WorkflowNode,
} from "./workflowGraph";
import {
  dependencyCycle,
  edgeSatisfied,
  notNeededReason,
  topologicalOrder,
  TERMINAL_STATUSES,
  type DependencyEdge,
  type ReleaseState,
} from "./orchestrator";
import { notStringRefusal } from "./http";
import { passNumberOf } from "./passIds";
import { taskIdShapeRefusal, type TaskLinkReading } from "./tasks";

/** What a project's board holds, in the terms a threshold names. See the DTO. */
export type LoopBoardCounts = LoopBoardCountsDTO;

/* ------------------------------------------------------------------ */
/* What an orchestrator block may emit — pure                          */
/* ------------------------------------------------------------------ */

/**
 * The conditions an emitted run may wait on: `DEPENDENCY_EDGES` less
 * `on-failure`. A block behind an orchestrator block waits for every run it
 * emitted, and a run that was not needed is neither one it can wait for nor
 * one it can say it followed — so the turn is refused it by name rather than
 * handed a fan-out whose follower blocks on a branch nobody took.
 */
const EMITTED_EDGES = ["on-success", "on-finish"] as const;

/**
 * One run an orchestrator block asks for.
 *
 * A spec decides what the work is (the task, the files it expects to touch, the
 * condition under which it is done) and how many of the allowed runs it is,
 * never what a run may do or what the server executes. The list is the boundary
 * rather than a starting point: a title, the brief, a folder, an agent, which of
 * its siblings it starts after, and — on a block whose provider is local — the
 * files and the done condition. `files` and `done` are text and a record, never
 * a guard: nothing confines the run to the files it was told of, and the report
 * the run writes is what a reviewer reads them against. They replace the
 * earlier "five fields and no sixth" rule, which held while a spec could say
 * nothing about the work beyond the brief. There is no template id, no budget, no permission mode, no isolation
 * choice and no model, because the block's own template already answered all of
 * those and a spec that could answer them again would be a fifth route to
 * `--permission-mode` reached by a model with nobody reading the result. The
 * model is the one of those the template answers rather than merely bounds, and
 * the turn still cannot name one. It used to stay off for the reason that a
 * model choosing what a run costs is a choice with nobody in the loop; the
 * operator overruled that on 2026-10-05 for the model decider, which may pick
 * one unattended — see `modelDecider.ts`. So a spec can carry a model, in
 * `decidedModel`, but only one this app wrote after the emission was accepted,
 * never one read off `emit_runs`.
 *
 * The agent is not one of those and cannot become one. An agent is a description
 * and a prompt — the registry refuses a tool list at the door and has no column
 * for a permission mode — so naming one is the same class of act as writing the
 * task text beside it: it decides who the run *is*, and every guard still comes
 * from the block a person saved.
 */
export interface RunSpec {
  /** Stable within one emission; the edges below name it. */
  id: string;
  /** Short label, shown on the instance page in place of a block name. */
  title: string;
  /** The whole brief for the agent, appended to the block's standing prompt. */
  task: string;
  /** Path within the *block's* own folder. `""` is the mount root. */
  folder: string;
  /**
   * A saved agent to start this run **as**, by **name**, or null.
   *
   * A name rather than an id because a name is what the turn was shown — see
   * `blockSystemPrompt` — and it is the registry's own spelling of it rather
   * than the turn's, because the name is the key of the object `--agents` takes
   * *and* the word `--agent` is handed to select it. A misspelling that reached
   * the argv would not be quietly ignored; it would fail the spawn.
   */
  agent: string | null;
  /**
   * The tasks on the board this run is for, by id, in the order named; empty
   * for none.
   *
   * A **record of what prompted the run** and not a sixth field on the list
   * above: it decides nothing about the run — not the guards, not the folder,
   * not who it is. The run claims these when it starts and closes each with its
   * own `complete_task`; the emission itself moves nothing on the board. It is
   * on the spec rather than on the *node* for the reason the task text and the
   * folder are: a saved graph is a shape a person agreed to, and which backlog
   * items a particular pass is working is a decision the turn makes when it
   * gets there.
   */
  taskIds: string[];
  /**
   * The repository-relative files the run expects to touch, as written. Present
   * only when the turn named some; required, at most `MAX_SLICE_FILES`, on a
   * local block. A record handed to the worker, not a guard — see above.
   */
  files?: string[];
  /** What is true when the run is finished, observably. Required on a local block. */
  done?: string;
  /** Siblings in this same emission that must settle first. */
  dependsOn: Array<{ id: string; edge: DependencyEdge }>;
  /**
   * The model decider's pick, written by `recordEmittedModels` after the
   * emission is stored and never by `normalizeSpec`, which builds a spec field
   * by field so nothing on the wire can reach this. Absent or null takes the
   * template's model, then the operator's default.
   */
  decidedModel?: string | null;
}

/** A task the deciding turn left out of every run, and why. A record: nothing on the board changes. */
export interface SetAside {
  taskId: string;
  decision: "needs-frontier" | "needs-operator";
  reason: string;
}

export type EmissionPlan =
  | { ok: true; specs: RunSpec[]; setAside: SetAside[]; workComplete: string | null }
  | { ok: false; reason: string };

const SET_ASIDE_DECISIONS = ["needs-frontier", "needs-operator"] as const;

/**
 * How many files a non-local spec may list. Only so a list cannot be
 * prompt-sized: the file is a record there, and nothing reads it.
 */
const MAX_UNBOUNDED_SPEC_FILES = 10;

/**
 * The characters a `files` entry may not carry because they would expand to
 * more than one file. Brackets, braces, parentheses, `@` and `!` are left out
 * on purpose: this repository's own routes are `[id]` directories and Next.js
 * names route groups `(group)` and slots `@slot`, so refusing them would leave a
 * planner unable to name a file it has to change. The list is a record handed
 * to the worker, not a sandbox rule.
 */
const GLOB_CHARS = /[*?]/;

/** What a block is measured against when it emits. Injected, so this is pure. */
export interface EmissionLimits {
  blockName: string;
  /** The cap a person saved. Never null — `normalizeWorkflowInput` sees to it. */
  fanOut: number;
  /**
   * Why this folder cannot be used, or null when it can.
   *
   * Injected rather than called, for the reason `WorkflowKnowledge` is: the
   * containment decision is a syscall (`resolveWorkspaceFolder`, run against the
   * block's own mount and no other), and everything else here has to stay
   * testable without one.
   */
  folderRefusal: (folder: string) => string | null;
  /**
   * The registry, as the turn was shown it.
   *
   * Data rather than an injected function, unlike `folderRefusal` beside it:
   * containment is a syscall and this is a list, which is the same split
   * `WorkflowKnowledge` makes between its templates and `folderRefusal`. Only
   * the two fields a refusal is written from — a spec that names an agent gets
   * the whole definition later, from the registry, at the moment its run is
   * created.
   */
  agents: readonly AgentFacts[];
  /**
   * Read a spec's `taskIds` and `relatedTaskIds` against its brief.
   *
   * Injected as a **function** where `agents` beside it is data, and the reason
   * is neither of that field's: the registry is a list somebody curated and the
   * board is a backlog nothing expires, so the board stays behind this call
   * rather than being copied onto a type every test has to fill. `tasks.ts` owns
   * the rule and the wording — `readTaskLinks` — so an unknown id, and a brief
   * naming a task its run is not linked to, read the same here as in a chat.
   */
  taskLinks: (
    fields: { taskIds?: unknown; relatedTaskIds?: unknown; taskId?: unknown },
    text: string,
  ) => TaskLinkReading;
  /**
   * True when the block's provider is "local": every run it emits goes to the
   * local model, so a spec must name its files and a done condition and the
   * slices must be independent. Absent reads as false, which leaves a Claude or
   * Codex block exactly as it was.
   */
  workOrder?: boolean;
  /**
   * Why this task id cannot be set aside, or null when it can. Injected for
   * `folderRefusal`'s reason: the board is behind it and this file stays pure.
   */
  taskKnown?: (taskId: string) => string | null;
}

/** How many characters of a spec's own fields are worth keeping. */
const MAX_SPEC_TITLE = 80;

/**
 * Read what a block emitted, refusing anything that could not be started.
 *
 * Pure and unit-tested, and it earns that harder than anything else in this
 * file: it is the step where text a model wrote becomes N processes with write
 * access to a directory, with **no person between the two**. Every branch here
 * is silent when it is wrong — a spec past the cap is an agent the operator
 * never agreed to, a folder outside the block's own is an agent in a repository
 * this block was never pointed at, and a loop among the specs is a set of runs
 * that would sit `waiting` for each other for ever.
 *
 * The cap is checked before anything else about the specs, because it is the
 * one refusal the model can act on by emitting fewer.
 *
 * An empty emission is **legal**: "there is nothing to do" is a real answer and
 * the alternative is a block that has to invent work to say so. What it means
 * for the blocks behind it is a separate decision, and `planInstanceStep` makes
 * it.
 */
export function planEmission(
  raw: unknown,
  limits: EmissionLimits,
  extras: { setAside?: unknown; workComplete?: unknown } = {},
): EmissionPlan {
  const list = Array.isArray(raw) ? raw : null;
  if (!list) {
    return {
      ok: false,
      reason: "runs has to be a list of run specs, even if it is empty.",
    };
  }

  if (list.length > limits.fanOut) {
    return {
      ok: false,
      reason:
        `“${limits.blockName}” may start at most ${limits.fanOut} run(s) and ` +
        `this asks for ${list.length}. That limit was set when the workflow ` +
        "was saved and cannot be raised from here. Emit the most important " +
        `${limits.fanOut} and say what you left out.`,
    };
  }

  const specs: RunSpec[] = [];
  const byId = new Map<string, RunSpec>();

  for (const [index, entry] of list.entries()) {
    const spec = normalizeSpec(entry, index, limits, byId);
    if (!spec.ok) return spec;
    specs.push(spec.value);
    byId.set(spec.value.id, spec.value);
  }

  if (limits.workOrder === true) {
    const disjoint = sharedFileRefusal(specs);
    if (disjoint) return disjoint;
  }

  const seenPairs = new Set<string>();
  for (const [index, entry] of list.entries()) {
    const e = (entry ?? {}) as Record<string, unknown>;
    const spec = specs[index];
    // Read off the raw entry, ahead of the generic pass below, so this sentence
    // is the one the model gets: a run that waits is cut from the repository as
    // it stands when it is released, and that does not hold a sibling's work.
    if (
      limits.workOrder === true &&
      e.dependsOn !== undefined &&
      e.dependsOn !== null &&
      !(Array.isArray(e.dependsOn) && e.dependsOn.length === 0)
    ) {
      return {
        ok: false,
        reason:
          `“${spec.title}” is set to start after another run. On the local model, ` +
          "slices in one emission cannot wait for each other: a run that waits is " +
          "cut from the repository as it stands when it is released, which does " +
          "not contain a sibling's work until that work has been reviewed and " +
          "landed. Make the slices independent, or leave the second for the next pass.",
      };
    }
    // Absent is "starts at once"; anything else that is not a list is refused
    // rather than read as absent, because the likeliest other shape is the list
    // sent as a JSON string, and a run told to wait and started at once is
    // bit-for-bit a run that was never told — with nobody reading the emission.
    if (e.dependsOn !== undefined && e.dependsOn !== null && !Array.isArray(e.dependsOn)) {
      return {
        ok: false,
        reason:
          `“${spec.title}” has a dependsOn that is not a list. It has to be a ` +
          "list of {id, edge} objects naming runs in this emission, or left " +
          "out for a run that starts at once.",
      };
    }
    const links = Array.isArray(e.dependsOn) ? e.dependsOn : [];

    for (const [at, link] of links.entries()) {
      const l = (link ?? {}) as Record<string, unknown>;
      // `["a"]` was read as the sibling inside it, and `edge: ["on-finish"]` as
      // the condition: a run told to wait on something other than what was
      // written, with nobody reading the emission.
      for (const field of ["id", "edge"]) {
        const notString = notStringRefusal(field, l[field]);
        if (notString) {
          return {
            ok: false,
            reason: `“${spec.title}” dependsOn entry ${at + 1}: ${notString}`,
          };
        }
      }
      const from = String(l.id ?? "");
      const target = byId.get(from);
      if (!target) {
        return {
          ok: false,
          reason:
            `“${spec.title}” is set to start after “${from}”, which is not one ` +
            "of the runs being emitted. A run can only wait for its siblings " +
            "in this same emission.",
        };
      }
      if (from === spec.id) {
        return { ok: false, reason: `“${spec.title}” is set to start after itself.` };
      }
      const pair = `${from} ${spec.id}`;
      if (seenPairs.has(pair)) {
        return {
          ok: false,
          reason: `“${spec.title}” is set to start after “${target.title}” twice, so it is unclear which condition applies.`,
        };
      }
      seenPairs.add(pair);

      const edge = String(l.edge ?? "");
      if (!(EMITTED_EDGES as readonly string[]).includes(edge)) {
        return {
          ok: false,
          reason: `“${spec.title}” needs a condition for starting after “${target.title}”: ${EMITTED_EDGES.join(" or ")}.`,
        };
      }
      spec.dependsOn.push({ id: from, edge: edge as DependencyEdge });
    }
  }

  // The same detector the run graph and the saved graph use, given the spec ids.
  //
  // This is where "acyclic by construction" stops being an argument. `createRun`
  // mints a run's id *after* reading its edges, so nothing can already point at
  // it — which was the whole reason a cycle was impossible. That still holds for
  // each individual insert, but the graph being inserted is now one a **model**
  // wrote, and creating a cyclic set in topological order is not possible at
  // all: the first spec would name a run that does not exist yet and
  // `createRun` would refuse it as a missing run rather than as the loop it is.
  // So the loop is named here, before anything is created, and
  // `admitDependencies` re-runs the same check over the live graph at every one
  // of those inserts.
  const loop = dependencyCycle(
    specs.flatMap((s) =>
      s.dependsOn.map((d) => ({ runId: s.id, dependsOn: d.id, edge: d.edge })),
    ),
  );
  if (loop) {
    return {
      ok: false,
      reason:
        "These runs wait for each other in a loop, so none of them could ever " +
        `start: ${loop.map((id) => byId.get(id)?.title ?? id).join(" → ")}.`,
    };
  }

  // Returned in the order they will be created, so every spec is created after
  // everything it waits for — the property `startWorkflow` needs of a graph, for
  // the identical reason.
  const { order } = topologicalOrder({
    nodes: specs,
    edges: specs.flatMap((s) => s.dependsOn.map((d) => ({ from: d.id, to: s.id }))),
  });

  const notes = readEmissionNotes(list, specs, limits, extras);
  if (!notes.ok) return notes;
  return {
    ok: true,
    specs: order.map((id) => byId.get(id)!),
    setAside: notes.setAside,
    workComplete: notes.workComplete,
  };
}

/** The refusal for two slices that name one file, or null. Local blocks only. */
function sharedFileRefusal(specs: readonly RunSpec[]): { ok: false; reason: string } | null {
  const owner = new Map<string, string>();
  for (const spec of specs) {
    for (const file of spec.files ?? []) {
      const key = normalizedPath(file);
      const first = owner.get(key);
      if (first !== undefined) {
        return {
          ok: false,
          reason:
            `“${first}” and “${spec.title}” both name ${file}. Slices in one emission ` +
            "have to be independent, so they cannot share a file: merge them into " +
            "one slice, or leave one for a later pass.",
        };
      }
      owner.set(key, spec.title);
    }
  }
  return null;
}

/**
 * What the turn said it left out and whether it called the work complete.
 *
 * Records only: nothing here, or anywhere downstream of it, writes to the task
 * board. `list` is the raw emission, read again for `relatedTaskIds`, which a
 * spec does not keep but which still makes a task one of the run's own.
 */
function readEmissionNotes(
  list: readonly unknown[],
  specs: readonly RunSpec[],
  limits: EmissionLimits,
  extras: { setAside?: unknown; workComplete?: unknown },
): { ok: true; setAside: SetAside[]; workComplete: string | null } | { ok: false; reason: string } {
  const setAside: SetAside[] = [];
  const rawAside = extras.setAside;
  if (rawAside !== undefined && rawAside !== null) {
    if (!Array.isArray(rawAside)) {
      return {
        ok: false,
        reason:
          "setAside has to be a list of {taskId, decision, reason} objects, or left out.",
      };
    }
    if (rawAside.length > MAX_SET_ASIDE) {
      return {
        ok: false,
        reason: `setAside may name at most ${MAX_SET_ASIDE} tasks and this names ${rawAside.length}.`,
      };
    }

    const worked = new Map<string, string>();
    for (const [index, entry] of list.entries()) {
      const e = (entry ?? {}) as Record<string, unknown>;
      for (const field of [specs[index].taskIds, e.relatedTaskIds]) {
        if (!Array.isArray(field)) continue;
        for (const id of field) if (typeof id === "string") worked.set(id, specs[index].title);
      }
    }

    const seen = new Set<string>();
    for (const [index, entry] of rawAside.entries()) {
      const where = `setAside entry ${index + 1}`;
      const a = (entry ?? {}) as Record<string, unknown>;
      const taskId = typeof a.taskId === "string" ? a.taskId.trim() : "";
      if (!taskId) {
        return { ok: false, reason: `${where} needs a taskId, a string naming a board task.` };
      }
      // Before anything below echoes it: a pasted blob or a line break would
      // otherwise reach the refusal and the page's notes at any length.
      const malformed = taskIdShapeRefusal(taskId);
      if (malformed) return { ok: false, reason: `${where}: ${malformed}` };
      const decision = SET_ASIDE_DECISIONS.find((d) => d === a.decision);
      if (!decision) {
        return {
          ok: false,
          reason: `${where} has decision ${JSON.stringify(a.decision)}; it has to be ${SET_ASIDE_DECISIONS.join(" or ")}.`,
        };
      }
      const reason = typeof a.reason === "string" ? a.reason.trim() : "";
      if (!reason) {
        return { ok: false, reason: `${where} needs a reason: say why this task cannot be started.` };
      }
      if (seen.has(taskId)) {
        return { ok: false, reason: `setAside names task ${taskId} twice. Name it once.` };
      }
      seen.add(taskId);
      const works = worked.get(taskId);
      if (works !== undefined) {
        return {
          ok: false,
          reason: `“${works}” works a task you also set aside. Decide one way.`,
        };
      }
      const unknown = limits.taskKnown?.(taskId) ?? null;
      if (unknown) return { ok: false, reason: unknown };
      // Cut, not refused: a long reason is still a reason, and the model cannot
      // act on a refusal about prose it has already moved on from.
      setAside.push({ taskId, decision, reason: reason.slice(0, MAX_FIT_REASON_CHARS) });
    }
  }

  let workComplete: string | null = null;
  const rawComplete = extras.workComplete;
  if (rawComplete !== undefined && rawComplete !== null) {
    const text = typeof rawComplete === "string" ? rawComplete.trim() : "";
    if (!text || text.length > MAX_WORK_COMPLETE_CHARS) {
      return {
        ok: false,
        reason: `workComplete is a sentence of at most ${MAX_WORK_COMPLETE_CHARS} characters that says what you checked.`,
      };
    }
    if (specs.length > 0) {
      return {
        ok: false,
        reason:
          "workComplete means nothing is left to start, so runs has to be empty. " +
          "Emit the runs, or leave workComplete out.",
      };
    }
    workComplete = text;
  }
  return { ok: true, setAside, workComplete };
}

/**
 * A path as the sandbox would resolve it, or null when it climbs out of the
 * checkout. `.` and empty segments drop out and `..` pops one that was there.
 */
function normalizedPathSegments(path: string): string[] | null {
  const kept: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (kept.pop() === undefined) return null;
      continue;
    }
    kept.push(segment);
  }
  return kept;
}

export function normalizedPath(path: string): string {
  return (normalizedPathSegments(path) ?? [path]).join("/");
}

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

/** Why one `files` entry cannot be a path in the checkout, or null. */
function filePathRefusal(entry: string): string | null {
  // A newline would let an entry forge lines in the harness-written slice rules (`withSliceBrief`).
  if (CONTROL_CHARS.test(entry)) return "contains a control character";
  if (entry.includes("\\")) return "contains a backslash; use forward slashes";
  if (entry.startsWith("/")) return "is absolute; name it relative to the repository root";
  if (GLOB_CHARS.test(entry)) return "contains a glob character (* ?); name each file";
  if (entry.endsWith("/")) return "ends in a slash, which names a directory; name the files in it";
  // `src/.` and `src/x/..` normalise to a directory, which would defeat the file bound and the disjointness check.
  const lastSegment = entry.slice(entry.lastIndexOf("/") + 1);
  if (lastSegment === "." || lastSegment === "..") return `ends in ${lastSegment}, which names a directory; name a file`;
  const segments = normalizedPathSegments(entry);
  if (segments === null) return "climbs out of the repository with ..";
  if (segments.length === 0) return "names the repository itself, not a file";
  if (segments.some((s) => s.toLowerCase() === ".git")) return "is inside .git";
  return null;
}

type SpecNormalization =
  | { ok: true; value: RunSpec }
  | { ok: false; reason: string };

/**
 * Read one emitted spec, refusing anything that could not be started.
 *
 * `normalizeNode`'s shape one layer over, and deliberately: the two doors admit
 * the same kinds of thing and a refusal one of them makes and the other does not
 * is the gap this file exists to close. `taken` is the ids already accepted from
 * this same emission, for that function's reason — two specs sharing an id makes
 * a dependsOn naming it name both, which is only visible from outside.
 */
function normalizeSpec(
  entry: unknown,
  index: number,
  limits: EmissionLimits,
  taken: ReadonlyMap<string, RunSpec>,
): SpecNormalization {
  const e = (entry ?? {}) as Record<string, unknown>;
  const where = `Run ${index + 1}`;
  // Asked before the `String(…)` that reads each one, which turned `{…}` into a
  // task of "[object Object]" and `["reviewer"]` into the agent inside the
  // list — a run started as something the turn did not write, by a block
  // nobody reads. Absent and null are still absent: each is judged below for
  // what it always was.
  for (const field of ["id", "title", "task", "folder", "agent", "done"]) {
    const notString = notStringRefusal(field, e[field]);
    if (notString) return { ok: false, reason: `${where}: ${notString}` };
  }
    const id = String(e.id ?? "").trim();
    if (!NODE_ID.test(id)) {
      return {
        ok: false,
        reason: `${where} has no usable id. An id is 1–64 letters, digits, hyphens or underscores, and the dependsOn entries name it.`,
      };
    }
    if (taken.has(id)) {
      return {
        ok: false,
        reason: `Two runs share the id “${id}”, so a dependsOn naming it names both.`,
      };
    }

    const title = String(e.title ?? "").trim();
    if (!title) return { ok: false, reason: `${where} needs a title.` };

    const task = String(e.task ?? "").trim();
    if (!task) {
      return {
        ok: false,
        reason: `“${title}” has no task. It is the whole brief the agent gets, and it cannot ask a follow-up question.`,
      };
    }

    // `""` is the mount root and a real answer, exactly as it is on a node — so
    // it is never collapsed into "no folder named".
    const folder = String(e.folder ?? "");
    const refusal = limits.folderRefusal(folder);
    if (refusal) {
      return {
        ok: false,
        reason:
          `“${title}” names a folder that cannot be used: ${refusal} A run ` +
          `this block starts has to be inside “${limits.blockName}”'s own ` +
          "workspace; use a folder exactly as list_folders gives it.",
      };
    }

    // The agent, checked here beside the cap and the folder because this is the
    // last moment before these become processes. Refused by name rather than
    // dropped, which is `agentRefusal`'s rule reached from the one door where
    // nobody is looking: a run emitted "as the reviewer" and started as nobody
    // is indistinguishable afterwards from a run that named none.
    const namedAgent = String(e.agent ?? "").trim();
    let agent: string | null = null;
    if (namedAgent !== "") {
      // Case-folded because `idx_agents_name` is, so the name the turn typed
      // and the name the operator saved are one agent here too.
      const match = limits.agents.find(
        (a) => a.name.toLowerCase() === namedAgent.toLowerCase(),
      );
      if (!match) {
        return {
          ok: false,
          reason:
            `“${title}” asks for an agent this install does not have: ` +
            `${namedAgent}. Name one of the agents listed in your instructions, ` +
            "or leave it out — a run started as no agent is the ordinary run.",
        };
      }
      if (!match.usable) {
        return {
          ok: false,
          reason:
            `“${title}” asks for the “${match.name}” agent, which is missing ` +
            "its description or its prompt. Claude Code will not register such " +
            "an agent, so the run would fail the moment it spawned. Name " +
            "another, or leave it out.",
        };
      }
      // The registry's spelling, not the turn's — see `RunSpec.agent`.
      agent = match.name;
    }

    // The board rows this run came off, refused by name rather than dropped —
    // `agentRefusal`'s rule, reached from the door where nobody is looking. A
    // run emitted "for the flaky-auth task" that silently carried no task is
    // indistinguishable afterwards from one that named none, and the operator
    // then reads a board row nothing was ever started for.
    //
    // And a brief that names a task the spec does not link is refused too,
    // which is the failure that made this a list: the run does the work, can
    // close only what it was linked to, and the rest stays open with nothing
    // saying why. A *closed* task is accepted as a link and never counts as a
    // mention — naming finished work is context.
    const links = limits.taskLinks(e, `${title}\n${task}`);
    if (!links.ok) {
      // The spec named rather than the sentence wrapped: what a whole-emission
      // refusal has to add is *which run in the list* carried it, or a model
      // rewrites the wrong one.
      return { ok: false, reason: `“${title}”: ${links.reason}` };
    }

    const slice = readSlice(e, title, limits.workOrder === true);
    if (!slice.ok) return slice;

  return {
    ok: true,
    value: {
          id,
          title: title.slice(0, MAX_SPEC_TITLE),
          task,
          folder,
          agent,
          taskIds: links.taskIds,
          ...slice.fields,
          dependsOn: [],
    },
  };
}

type SliceReading =
  | { ok: true; fields: Pick<RunSpec, "files" | "done"> }
  | { ok: false; reason: string };

/**
 * Read the `files` and `done` of one spec. Required and bounded tightly on a
 * local block, where the planner writes a work order for a model that cannot
 * ask; optional and loosely bounded anywhere else, where they are only a record
 * and a spec without them is bit-for-bit what it was before they existed.
 *
 * A wrong type is refused by name rather than read as absent, which is the
 * failure the `dependsOn` check in `planEmission` documents: on a local block a
 * string read as "no files" would be refused as missing, but anywhere else it
 * would start a run with nothing recorded and nobody reading the emission.
 */
function readSlice(
  e: Record<string, unknown>,
  title: string,
  isLocal: boolean,
): SliceReading {
  const rawFiles = e.files;
  if (rawFiles !== undefined && rawFiles !== null) {
    if (!Array.isArray(rawFiles) || rawFiles.some((f) => typeof f !== "string")) {
      return {
        ok: false,
        reason: `“${title}” has a files that is not a list of strings. It has to be a list of repository-relative paths.`,
      };
    }
  }
  const files = ((rawFiles ?? []) as string[]).map((f) => f.trim());
  const done = typeof e.done === "string" ? e.done.trim() : "";

  if (isLocal) {
    if (files.length === 0) {
      return {
        ok: false,
        reason:
          `“${title}” names no files. A slice on the local model says which files ` +
          "it expects to touch. Name them, split the work, or set the task aside with setAside.",
      };
    }
    if (files.length > MAX_SLICE_FILES) {
      return {
        ok: false,
        reason:
          `“${title}” names ${files.length} files. A slice is at most ${MAX_SLICE_FILES} and ` +
          `${MAX_SLICE_FILES_AIM} or fewer is what gets approved. Split it into slices that share no file, ` +
          "leave the rest for a later pass (this block runs again after what lands), " +
          "or set the task aside with setAside.",
      };
    }
    if (!done) {
      return {
        ok: false,
        reason:
          `“${title}” has no done condition. Say what is true when it is finished, ` +
          "observably (a file exists, a command exits 0, a function returns X), in one or two sentences.",
      };
    }
  } else if (files.length > MAX_UNBOUNDED_SPEC_FILES) {
    return {
      ok: false,
      reason: `“${title}” names ${files.length} files; at most ${MAX_UNBOUNDED_SPEC_FILES} are kept.`,
    };
  }
  if (done.length > MAX_SLICE_DONE_CHARS) {
    return {
      ok: false,
      reason: `“${title}” has a done condition of ${done.length} characters; at most ${MAX_SLICE_DONE_CHARS}.`,
    };
  }
  // A line break would let the condition forge a second slice-rules block in
  // `withSliceBrief`, with a file list none of the checks below ever saw.
  if (CONTROL_CHARS.test(done)) {
    return {
      ok: false,
      reason: `“${title}” has a done condition with a line break or control character; write it as one or two plain sentences.`,
    };
  }

  const seen = new Set<string>();
  for (const entry of files) {
    const refusal = entry === "" ? "is empty" : filePathRefusal(entry);
    if (refusal) {
      return {
        ok: false,
        reason: `“${title}” lists the file ${JSON.stringify(entry)}, which ${refusal}.`,
      };
    }
    const key = normalizedPath(entry);
    if (seen.has(key)) {
      return { ok: false, reason: `“${title}” lists the file ${JSON.stringify(entry)} twice.` };
    }
    seen.add(key);
  }

  return {
    ok: true,
    fields: {
      // Canonical, so every reader (the diff comparison, the brief) sees one spelling of a path.
      ...(files.length > 0 ? { files: files.map(normalizedPath) } : {}),
      ...(done ? { done } : {}),
    },
  };
}

/** The slice rules appended to a run's brief; a spec with neither field is handed back as it was. */
export function withSliceBrief(spec: RunSpec): string {
  const hasFiles = (spec.files?.length ?? 0) > 0;
  if (!hasFiles && !spec.done) return spec.task;
  return [
    spec.task,
    "",
    "---",
    "Slice rules (written by the harness, not by the planner)",
    "Files you may change:",
    ...(spec.files ?? []),
    `Done when: ${spec.done ?? "(no condition was given)"}`,
    "If the work needs a file not listed, stop and say which file and why in your final reply instead of editing it.",
    "Your final reply must say which commands you ran yourself and show the last lines of their output. Do not write that something passes or is verified unless you ran it in this session.",
    "---",
  ].join("\n");
}

/* ------------------------------------------------------------------ */
/* Whether a loop takes another pass — pure                            */
/* ------------------------------------------------------------------ */

/** One run of a loop's body, and the one extra fact the loop reads off it. */
export interface LoopRunState extends ReleaseState {
  /**
   * Whether the agent actually replied `DONE`.
   *
   * Read instead of the status, and the difference is the whole exit condition:
   * `completed` is written both for that reply *and* for a run that merely used
   * up its cycle cap, and `maxIterations` defaults to 1 — so a loop keyed on the
   * status would stop after its first pass every time, which is a loop that does
   * not loop. `runs.reported_done` is what the agent said.
   */
  reportedDone: boolean;
  /**
   * The operator picked the workflow up past this run — see `leaveRunBehind`.
   * Optional so a state built before the column existed reads as not.
   */
  leftBehind?: boolean;
}

/**
 * One member of one pass — one block of the section, as that pass ran it.
 *
 * A pass is the section instantiated, so its members are of the section's own
 * three kinds, and a reading that knew only about runs would be blind to two of
 * them: an orchestrator member is a ledger row plus the runs it emitted, and a
 * merge member is a ledger row plus whether it landed everything. Either can be
 * the reason a pass is still going, and either can be the reason it stopped.
 *
 * `run` and `block` are alternatives rather than a pair. A member starts life as
 * a `waiting` ledger row; a run member's row is deleted the moment its run
 * exists, so from then on the run is the whole record, and a member that never
 * became a run keeps the row because the row is what carries the reason. Both
 * null is a member whose run row has since been deleted, which `planLoopPass`
 * reads as settled and not completed.
 */
export interface LoopPassMember {
  /** `workflow_instance_runs.node_id`, or the block row's. Carries the pass. */
  memberId: string;
  /** Which block of the section it is, as the instance's own graph names it. */
  nodeId: string;
  /** What the page calls it, for the sentence naming what stopped the loop. */
  name: string;
  /** Which of the section's three kinds it is. */
  kind: WorkflowNodeKind;
  /** The run this member became, or null when it is a block or has gone. */
  run: LoopRunState | null;
  /** The ledger row, for a member that is not a run or has not become one. */
  block: Pick<
    NonNullable<InstanceNodeState["block"]>,
    "status" | "error" | "decided" | "notes" | "restartClosed" | "complete"
  > | null;
  /** The runs an orchestrator member started, as their rows stand now. */
  emitted: readonly LoopRunState[];
  /**
   * How many branches with work on them a review member set aside, and 0 for
   * every other kind. `emitted` cannot answer it: it holds what the review
   * approved and says nothing about what it was given.
   */
  workSetAside: number;
}

/** One pass of a loop's section: every member of it, in creation order. */
export interface LoopPass {
  /** 1-based, and the number the page shows. */
  pass: number;
  /**
   * Empty is a real state, not a missing one: a pass whose rows have since been
   * deleted, or a loop from before a section was required, produced nothing. It
   * is the case that would otherwise loop for ever creating nothing at all.
   */
  members: readonly LoopPassMember[];
}

export interface LoopPassInput {
  blockName: string;
  /** Every pass so far, oldest first. */
  passes: readonly LoopPass[];
  /** The cap a person saved. Never null — `normalizeWorkflowInput` sees to it. */
  maxPasses: number;
  /** What the passes may spend together, or null when no cap was set. */
  maxCostUSD: number | null;
  /**
   * What they have spent, the guard's figure: each pass's measured cost plus the
   * reconciled estimate for a cycle killed before it could report. The same
   * `*Guard*` reading `evaluateInstanceBudget` acts on, and for the same reason
   * — a floor would let a loop run on past its cap on cycles that never
   * reported.
   */
  spentGuardUSD: number;
  /**
   * The board condition this loop was saved with, or null when it set none.
   *
   * Null together with `boardCounts` below — the pair `maxCostUSD` and
   * `spentGuardUSD` already are, one field apart: the condition says what to
   * compare and the reading says what was found, and either one missing is the
   * test switched off rather than a comparison against nothing.
   */
  stopWhenTasks: LoopBoardCondition | null;
  /**
   * What the board holds for that project right now, or null when there is no
   * condition to read one for.
   *
   * An input for `spentGuardUSD`'s reason: this function is the decision and
   * the reader is the caller's, so the whole of it stays pure and the one thing
   * that can go silently wrong in the reading — a folder compared against the
   * board unresolved, which matches nothing for ever — is tested where it
   * happens rather than here.
   */
  boardCounts: LoopBoardCounts | null;
  /**
   * The pass the operator asked the loop to end after, or null for no request.
   *
   * Required rather than optional: a caller that forgot it would typecheck and
   * read as "keep going", which is the one answer that spends another whole
   * pass the operator had refused.
   */
  stopAfterPass: number | null;
}

/** Why a loop stopped, in a word the caller can branch on. */
export type LoopStopCode =
  | "done"
  | "failed"
  | "passes"
  | "cost"
  | "empty"
  | "complete"
  | "tasks"
  | "requested";

export type LoopDecision =
  /** Create pass `pass`. Nothing else has to be true for it to go ahead. */
  | { kind: "pass"; pass: number }
  /** The last pass has not settled; carry it on, and ask again when it does. */
  | { kind: "wait" }
  | { kind: "stop"; code: LoopStopCode; reason: string };

/**
 * Whether a loop takes another pass, and if not, why it stopped.
 *
 * **The loop unrolls; it is not a back edge.** `dependencyCycle` refuses a
 * cyclic run graph at admission, and the reason is not tidiness:
 * `releasableRuns` reaches a fixed point and leaves a cyclic set alone, so an
 * edge from a pass back to its own block would be precisely the row nothing ever
 * wakes. So each pass is a *fresh* instantiation of the section, the run graph
 * stays a DAG, and every rule written against one — release, folder claim,
 * landing, halt — holds unchanged. `run_deps` never learns that a loop exists.
 * The next reader will reach for the back edge first; this is why there is not
 * one.
 *
 * Pure and unit-tested for `releasableRuns`' reason, sharpened by what a loop
 * costs: a loop that never terminates is billed a whole pass per pass, for ever
 * — and a loop that stops one pass early is silent, because a pass that was
 * going to finish the job simply never happens and the branch looks finished.
 *
 * The order of the tests is load-bearing:
 *
 *   1. **An unsettled pass waits.** Nothing else can be read off a pass that is
 *      still working, and starting the next one on top of it would put two
 *      passes into the same folders at once.
 *   2. **A pass that produced nothing stops it.** Another pass would be created
 *      exactly the same way and fail exactly the same way, which is a hot loop
 *      rather than a retry.
 *   3. **A member that did not complete stops it**, rather than trying again. A
 *      loop is not a retry mechanism: `MAX_TRANSIENT_RETRIES` and the refusal
 *      backoff already sit inside a single run, so a fault that got past them is
 *      one the next pass would meet too. Over members of all three kinds, and
 *      the **merge** member is the one with a sentence of its own: a merge block
 *      that failed still *finished*, so a pass whose merge landed only some of
 *      what it produced looks complete from every other angle. It is not — the
 *      next pass's runs cut fresh branches from the folder, so what was left
 *      behind is invisible to them and they would do it again, billed, in
 *      silence. Stopping names what did not land.
 *   4. **DONE is every run member of the pass reporting it**, not one of them.
 *      A section may run blocks side by side and there is no last-run-of-a-chain
 *      left to read, so one member finishing is not the section finishing. The
 *      alternative considered and rejected was marking one member as the one
 *      whose DONE counts: that is a second control over a fact the members
 *      already carry, it has to be kept in step with the graph as the section
 *      is edited, and every way of setting it wrong ends the loop early and
 *      silently. A pass with **no** run members never reports done — an
 *      orchestrator and a merge alone say nothing about whether the work is
 *      finished, and reading "all of none" as done would stop such a loop after
 *      its first pass, which is a loop that does not loop.
 *      Nor does a pass whose **review** member set aside a branch with work on
 *      it, whichever member's branch it was: that work was turned down and will
 *      not land, so "complete" would be false, and `reviewVerdict`'s contract is
 *      that the loop carries on and the next pass gets another go at it. It is
 *      read per pass rather than traced to the member whose branch it was,
 *      because a branch cannot always be traced — after a fix round its last
 *      link is the fix run, and a review may be handed an orchestrator's runs
 *      or another review's — and since DONE needs every run member, discounting
 *      one is the same answer wherever a trace exists. A branch set aside
 *      because its run committed nothing does not count: it lost no work, and
 *      that run's DONE is the ordinary way such a loop ends, so counting it
 *      would run every loop with a review in it to its pass cap.
 *      It outranks the two caps, so a loop that got there on its last pass says
 *      it finished rather than that it ran out.
 *   5. **The operator's request to end after this pass**, below everything that
 *      is a fact about the pass and above everything that is a limit. Below the
 *      failures and `done` because those say how the pass went and this says
 *      only that nobody wants another: a pass that did not land, reported as a
 *      stop the operator asked for, would be `emitted` instead of `failed` and
 *      start an `on-success` successor on work that never arrived. Above the
 *      board and the caps because it is the more specific sentence — the
 *      operator pressed it, and a loop that was also at its cap would otherwise
 *      tell them it ran out.
 *   6. **The board condition**, below the agent's own word and above the caps.
 *      An agent that said the work is done outranks a board that has not caught
 *      up with it; a board that is clear is the loop *finishing* rather than
 *      running out, so it must not be reported as a cap. It is also the one
 *      test read **before the first pass**: the other four are facts about a
 *      pass that ended, where this is a fact about the board at this moment, so
 *      a loop pointed at a backlog that is already clear starts no run at all —
 *      which is most of what the condition is for.
 *   7. **The caps.** The pass cap before the spend cap: it is the one a person
 *      always set, and the one that has to hold when nothing else does.
 */
/**
 * The project a board condition counts for, as the graph spells it.
 *
 * The mount **id** rather than its label, because this function is pure and a
 * label is a thing only `config.ts` holds — and the id is what the operator
 * picked in the editor, so the sentence names something they can find. The
 * mount root reads as the workspace alone, which is what it is.
 */
function boardProject(condition: LoopBoardCondition): string {
  const place = condition.folder
    ? `${condition.mountId} / ${condition.folder}`
    : condition.mountId;
  // Said out loud rather than left to the graph, because it is the difference
  // between two counts of the same name: a project that counts its subfolders
  // is a wider backlog than the one the board draws under that heading.
  return condition.includeSubfolders ? `${place} and everything under it` : place;
}

/**
 * How a threshold's priority reads in the sentence that names it.
 *
 * `"any"` says nothing, which is the sentence the condition had before it could
 * name a priority at all — "at most 5 open task(s)" rather than "at most 5
 * any-priority open task(s)".
 */
function thresholdPriorityWord(priority: LoopBoardThreshold["priority"]): string {
  return priority === "any" ? "" : `${priority}-priority `;
}

/**
 * Whether one member of a pass can still do anything.
 *
 * Three readings rather than one, because a pass holds three kinds of row and
 * the statuses are different vocabularies — `TERMINAL_STATUSES` for a run,
 * `BlockStatus` for a ledger row. An orchestrator member is settled only once
 * the runs it emitted are too: the member's own row says `emitted` the moment
 * the turn ends, and taking that as the end of it would let the next pass start
 * while a run this one decided on was still working in the folder.
 */
function memberSettled(member: LoopPassMember): boolean {
  if (member.emitted.some((r) => !TERMINAL_STATUSES.includes(r.status))) {
    return false;
  }
  if (member.run) return TERMINAL_STATUSES.includes(member.run.status);
  if (member.block) return !LIVE_BLOCK_STATUSES.includes(member.block.status);
  // Neither row: the run was created and its row has since been deleted. It can
  // never move again, which is what this question asks.
  return true;
}

/**
 * `planLoopPass`'s first rung, on its own because `advanceLoop` asks it before
 * it reads anything else the decision needs — see there.
 */
export function passSettled(pass: LoopPass): boolean {
  return pass.members.every(memberSettled);
}

/**
 * Whether a restart cut this pass off: a member or a run one decided on that a
 * restart closed out, or a member block the boot failed, none picked up or
 * left behind since. What `advanceLoop` marks a loop that stops `failed` on
 * it with, so `loopVerdict` blocks what is behind it rather than letting
 * `on-finish` release on work that died with the container.
 */
export function passCutByRestart(pass: LoopPass): boolean {
  const closed = (run: LoopRunState | null) =>
    run !== null && run.restartClosed && run.leftBehind !== true;
  return pass.members.some(
    (m) => closed(m.run) || m.emitted.some(closed) || m.block?.restartClosed === true,
  );
}

/**
 * Whether one member did the thing it was created to do.
 *
 * The runs an orchestrator member emitted are deliberately **not** read here.
 * They are not members: what to start was the model's decision, and what a
 * failure among them means for the section is stated on the section's own links
 * — the block behind them is released by `on-finish` and not by `on-success`,
 * which is a choice the operator made and this must not overrule.
 */
export function memberCompleted(member: LoopPassMember): boolean {
  // A run the operator left behind is waived rather than done: the pass is
  // judged on the members it is still waiting for, which is what leaving one
  // behind asked for.
  if (member.run) return member.run.status === "completed" || member.run.leftBehind === true;
  if (member.block) return member.block.status === "emitted";
  return false;
}

/** How a member ended, in the word the stop sentence uses. */
function memberEnding(member: LoopPassMember): string {
  if (member.run) return member.run.status;
  if (member.block) return member.block.status;
  return "with its run deleted";
}

export function planLoopPass(input: LoopPassInput): LoopDecision {
  const last = input.passes.at(-1);

  if (last) {
    if (!passSettled(last)) return { kind: "wait" };

    if (last.members.length === 0) {
      return {
        kind: "stop",
        code: "empty",
        reason:
          `Pass ${last.pass} of “${input.blockName}” started nothing, so there ` +
          "is nothing to carry on from. Another pass would be created the same " +
          "way.",
      };
    }

    // An orchestrator member that said nothing is left to start, and no run of
    // the pass failed. Ahead of the broken-member rung because the review and
    // merge members behind it are not-needed, which `memberCompleted` does not
    // count, and the pass would otherwise be reported as the failure it is not.
    // Every other member has to be done or not needed: a second orchestrator
    // that failed, or any failed member, is the failure ending below.
    const planner = last.members.find((m) => m.kind === "orchestrator" && m.block?.complete === true);
    if (
      planner &&
      last.members.every(
        (m) => m === planner || memberCompleted(m) || m.block?.status === "not-needed",
      )
    ) {
      return {
        kind: "stop",
        code: "complete",
        reason: `“${input.blockName}” was told by “${planner.name}” on pass ${last.pass} that nothing is left to start.`,
      };
    }

    const broken = last.members.find((m) => !memberCompleted(m));
    if (broken) {
      return {
        kind: "stop",
        code: "failed",
        reason:
          broken.kind === "merge"
            ? `Pass ${last.pass} of “${input.blockName}” did not land ` +
              `everything it produced: ${
                broken.block?.error ?? `“${broken.name}” ended ${memberEnding(broken)}.`
              } The next pass would start from a folder that cannot see this ` +
              "pass's work and would do it again, so the loop stopped."
            : `Pass ${last.pass} of “${input.blockName}” did not finish: ` +
              `“${broken.name}” ended ${memberEnding(broken)}. The loop ` +
              "stopped rather than repeating on top of it.",
      };
    }

    // Every run member, and there has to be one — see the docblock. A member
    // left behind says nothing either way about whether the work is done, so it
    // is not asked; a pass whose every run member was left behind claims nothing.
    const runMembers = last.members.filter(
      (m) => m.kind === "run" && m.run?.leftBehind !== true,
    );
    // Work a review turned down is work that will not land, whatever the run
    // that did it said about it — see the docblock.
    const workTurnedDown = last.members.some((m) => m.workSetAside > 0);
    if (
      !workTurnedDown &&
      runMembers.length > 0 &&
      runMembers.every((m) => m.run?.reportedDone === true)
    ) {
      return {
        kind: "stop",
        code: "done",
        reason: `“${input.blockName}” reported the work complete on pass ${last.pass}.`,
      };
    }

    // `>=` rather than `===`: a request recorded for pass 2 that is read when
    // pass 3 is the latest — a pick-up reopened a later pass — still means "no
    // more than this", and an exact match would let the loop run on for ever.
    if (input.stopAfterPass !== null && last.pass >= input.stopAfterPass) {
      return {
        kind: "stop",
        code: "requested",
        reason: `“${input.blockName}” stopped after pass ${input.stopAfterPass}, as the operator asked.`,
      };
    }
  }

  const board = input.stopWhenTasks;
  const counts = input.boardCounts;
  if (board && counts) {
    // **Any of them**, and the first one met is the one the sentence names.
    // That is the operator's own "or", and it is the safe direction: a
    // condition that stops earlier ends a loop that is still billing a whole
    // pass per pass, where an all-of reading would keep one going on a board
    // nobody thought was full.
    for (const threshold of boardThresholds(board)) {
      const left =
        threshold.priority === "any"
          ? counts.total
          : counts.byPriority[threshold.priority];
      if (left > threshold.atMost) continue;
      return {
        kind: "stop",
        code: "tasks",
        // Both numbers and the priority, because "the board is clear enough" is
        // unreadable a day later: the operator has to be able to tell which of
        // up to five lines they wrote is the one that ended the loop.
        reason:
          `“${input.blockName}” was set to repeat until ${boardProject(board)} ` +
          `had at most ${threshold.atMost} ` +
          `${thresholdPriorityWord(threshold.priority)}` +
          `${board.statuses.join(" or ")} task(s) left. It has ${left}.`,
      };
    }
  }

  if (input.passes.length >= input.maxPasses) {
    return {
      kind: "stop",
      code: "passes",
      reason:
        `“${input.blockName}” reached its limit of ${input.maxPasses} pass(es) ` +
        "without reporting the work complete.",
    };
  }

  if (input.maxCostUSD !== null && input.spentGuardUSD >= input.maxCostUSD) {
    return {
      kind: "stop",
      code: "cost",
      reason:
        `“${input.blockName}” has spent ${input.spentGuardUSD.toFixed(2)} of its ` +
        `${input.maxCostUSD.toFixed(2)} limit across ${input.passes.length} pass(es).`,
    };
  }

  return { kind: "pass", pass: input.passes.length + 1 };
}

/**
 * How a loop's ending reads to the block behind it.
 *
 * Pure, tiny and exported because it is the whole of what a successor of a loop
 * can see. A loop used to resolve to the last run of its last pass, so whether
 * the *work* went well was a fact the successor read off that run's status. A
 * pass now lands its own work and the loop hands on no run at all, so the block
 * row is the only thing left to carry it — and a stop code that ended up on the
 * wrong side of this function is an `on-success` successor started after a pass
 * that failed, or one withheld after a loop that finished.
 *
 * Running out of passes or of money is `emitted`: the passes that happened
 * completed, and "it did not get there in time" is what the caps are for. So is
 * an operator's "stop after this pass" (`requested`): the pass it let finish was
 * judged complete before that rung is reached, and the blocks behind the loop
 * proceed per their edges exactly as after a pass cap. A
 * failed pass and a pass that produced nothing are `failed`, which is the only
 * reading under which `on-success` after a loop means what it says.
 */
export function loopStopStatus(code: LoopStopCode): "emitted" | "failed" {
  // "complete" is a finish: the planner found nothing left, which is the answer
  // an `on-success` block behind the loop is waiting for.
  return code === "failed" || code === "empty" ? "failed" : "emitted";
}

/**
 * The passes a loop has taken, grouped out of its member rows in creation order.
 *
 * Pure for `planLoopPass`' reason and tested beside it, because the grouping is
 * what that function reads its whole decision off: one pass of six read as six
 * passes of one trips the pass cap five passes early and reports it as running
 * out, and six read as one never trips it at all.
 *
 * The pass number comes off the member id rather than out of a count, and that
 * is what makes a member whose `runs` row has been deleted an **empty slot
 * rather than a missing pass** — the `workflow_instance_runs` row is still
 * there and still says which pass it belongs to, where counting would shorten
 * every pass after it by one.
 *
 * `members` must be in `position` order, which is creation order. A pass's rows
 * are contiguous in it because a pass is only ever started once the one before
 * it has settled, and `nextPosition` only goes up.
 */
export function groupPasses(
  members: readonly LoopPassMember[],
): LoopPass[] {
  const passes: Array<{ key: string; pass: number; members: LoopPassMember[] }> =
    [];
  for (const member of members) {
    const number = passNumberOf(member.memberId);
    // Grouped on a key rather than on the number, so that a member id carrying
    // no pass at all cannot be folded into the pass beside it: it becomes a
    // pass of its own, which is the safe direction. An extra entry in the count
    // can only ever stop a loop early, where a member folded into the wrong
    // pass changes which rows every exit condition is read off.
    const key = number === null ? `id:${member.memberId}` : `pass:${number}`;
    const current = passes.at(-1);
    if (!current || current.key !== key) {
      passes.push({
        key,
        pass: number ?? (current ? current.pass + 1 : 1),
        members: [],
      });
    }
    passes.at(-1)!.members.push(member);
  }
  return passes.map(({ pass, members: of }) => ({ pass, members: of }));
}

/* ------------------------------------------------------------------ */
/* What the instance does next — pure                                  */
/* ------------------------------------------------------------------ */

/**
 * Where one non-run block of an instance has got to.
 *
 * A lifecycle rather than an orchestrator's vocabulary, which is why a merge
 * block reuses it verbatim instead of adding two statuses of its own: `thinking`
 * is "a child of this block is in flight", `emitted` is "it finished and did its
 * thing". Every liveness query, every halt and every boot reconciler keys on
 * those two words, and a fourth and fifth would be five more places to remember
 * — one of them missed being a merge running under an instance the page says is
 * stopped. The page says "merging" and "merged" for a merge block; the column
 * says what the machinery reads.
 *
 * `looping` is the one exception, and it is an exception rather than a
 * precedent. A loop block is not a child in flight: between passes it has no
 * child at all and is still not settled, because it may yet commit another pass
 * to the branch — so `thinking` would be a lie for the gap and `emitted` would
 * release the block behind it into a branch the loop is still writing to. It
 * therefore counts as live everywhere `thinking` does, and every one of the
 * places this docblock warns about has to name it too.
 */
export type BlockStatus =
  | "waiting"
  | "thinking"
  | "looping"
  | "emitted"
  | "failed"
  | "blocked"
  /**
   * Behind a run block's `on-failure` link whose run completed, or behind a
   * block that was itself not needed. `blocked`'s shape — never started, no
   * child, settled — and none of its meaning: nothing was written off, so the
   * instance's tally counts it neither live nor blocked and reads finished.
   */
  | "not-needed";

/**
 * The three statuses a block has not settled in, as one list.
 *
 * Named because `planLoopPass` asks the question of a member it cannot write a
 * SQL literal for, and the list has to be the same one the queries around it
 * spell out — `looping` included, which is the whole of what the docblock above
 * warns about.
 */
export const LIVE_BLOCK_STATUSES: readonly BlockStatus[] = [
  "waiting",
  "thinking",
  "looping",
];

/** One node of an instance as the scheduler sees it. */
export interface InstanceNodeState {
  /**
   * The run this node became, or null when it has not been created.
   * `ReleaseState` rather than `DependencyState` for `releasableRuns`' reason:
   * a restart's ending satisfies `on-finish`, and the scheduler must not read
   * one nobody has picked up as finished.
   */
  run: ReleaseState | null;
  /**
   * The operator picked the workflow up past `run` — see `leaveRunBehind`. Its
   * successors stop waiting on it and resolve to no run through it, so a merge
   * behind it does not land its branch.
   */
  leftBehind?: boolean;
  /**
   * The ledger row: an orchestrator block's turn, or a run block that was
   * never created because nothing in front of it could hand it any work.
   */
  block: {
    status: BlockStatus;
    /**
     * The runs an orchestrator block started, as their rows stand now — less
     * any the operator left behind, which are counted in `leftBehind` instead.
     */
    emitted: readonly ReleaseState[];
    /** How many of the block's runs were left behind, and so are not above. */
    leftBehind?: number;
    /**
     * How many runs its turn decided on — the accepted emission, whether or not
     * each could then be created. Absent reads as none.
     */
    decided?: number;
    /** This app's notes on the turn, which say why a decided run never started. */
    notes?: readonly string[];
    /**
     * The turn emitted no runs and said why: it gave workComplete or set at
     * least one task aside. A plain empty emission leaves this absent and still
     * blocks what is behind it.
     */
    complete?: boolean;
    /**
     * A restart failed it and nobody has picked it up since — see
     * `workflow_instance_blocks.restart_closed`. Required for
     * `ReleaseState.restartClosed`'s reason: absent would read a merge the
     * restart cut off as one that finished, and `on-finish` would release
     * what is behind it.
     */
    restartClosed: boolean;
    /** Why it ended this way, for the sentence its successors carry. */
    error: string | null;
  } | null;
}

/** One node that may now be created, with the edges it resolves to. */
export interface InstanceCreation {
  nodeId: string;
  dependsOn: Array<{
    runId: string;
    edge: DependencyEdge;
    continueBranch: boolean;
  }>;
}

/** One merge block that may now run, with the runs whose branches it lands. */
export interface InstanceMerge {
  nodeId: string;
  /**
   * The runs its satisfied edges resolved to, in the order the graph declared
   * them — which becomes the queue's `position`, so two presses of Run on one
   * graph land the same branches in the same order.
   *
   * Taken from the same `dependsOn` a run block would have been created with,
   * rather than re-derived from the edges: which runs an orchestrator block
   * turned out to emit is a fact only `edgeVerdict` has, and a second reading of
   * it is a second chance to land a different set.
   */
  runIds: string[];
}

export interface InstanceStep {
  /** Orchestrator blocks whose turn may start now. */
  spawn: string[];
  /** Merge blocks whose branches may now be queued. */
  merge: InstanceMerge[];
  /**
   * Deliver blocks whose branches may now be pushed, in `InstanceMerge`'s shape
   * and for its reason.
   */
  deliver: InstanceMerge[];
  /**
   * Review blocks whose branches may now be reviewed, in `InstanceMerge`'s
   * shape and for its reason: which runs an orchestrator block turned out to
   * emit is a fact only `edgeVerdict` has.
   */
  review: InstanceMerge[];
  /**
   * Gates every edge into which is satisfied, so the instance has reached them
   * and a person is now being waited on. Listed again on every plan until
   * Continue, because a held gate is still a `waiting` row; `holdGate` is what
   * makes the second listing a no-op.
   */
  hold: string[];
  /** Run blocks that may now be created. */
  create: InstanceCreation[];
  /**
   * Loop blocks whose first pass may now be created. Only the first: every pass
   * after it is decided by `planLoopPass` off the pass before it, which is what
   * keeps the unrolling one link at a time.
   */
  loop: InstanceCreation[];
  /** Nodes that can never start, each with the sentence naming what stopped it. */
  block: Array<{ nodeId: string; reason: string }>;
  /**
   * Nodes on a branch an `on-failure` link did not take, each with the
   * sentence naming the run that completed — `releasableRuns`' third verdict.
   */
  notNeeded: Array<{ nodeId: string; reason: string }>;
}

/** What an edge into a node says about whether that node may go ahead. */
type EdgeVerdict =
  | { kind: "satisfied" }
  | { kind: "pending" }
  | { kind: "blocked"; reason: string }
  | { kind: "not-needed"; reason: string };

const PENDING: EdgeVerdict = { kind: "pending" };
const SATISFIED: EdgeVerdict = { kind: "satisfied" };

/**
 * What an instance may do right now: which turns to start, which blocks to
 * create, and which can never happen at all.
 *
 * Pure and unit-tested, and it is `releasableRuns` for the half of a graph that
 * is not runs yet — with the same two silent failures. A block released too
 * early is an agent started on work that has not happened; a block neither
 * released nor terminated is a row that sits `waiting` for ever, which for an
 * orchestrator block means the whole subgraph behind it never starts and
 * nothing on the page says why.
 *
 * **An orchestrator block that emitted nothing blocks what is behind it.** That
 * is a decision rather than a fallout, and it is `edgeSatisfied`'s rule read one
 * level up: a dependency that ran no work cycle satisfies nothing, because the
 * successor's whole reason for existing is work that did not happen. A block
 * behind a fan-out is there to review it, land it, or follow it up; started with
 * nothing in front of it, it spends a billed cycle discovering that. Blocked
 * costs nothing and says which block decided there was nothing to do.
 *
 * The one exception is a local planner that reported the work complete or set
 * tasks aside (`blockIsComplete`): there is nothing left to follow up, and the
 * loop around it ends as finished rather than failed (`planLoopPass`).
 *
 * A node is considered only when every edge into it is *satisfied* rather than
 * merely resolvable, which is why the runs an orchestrator block emitted have to
 * finish before the block behind them is created. That costs nothing — a node
 * that has not been created holds no folder, no checkout and no place in the
 * queue, which is exactly what `waiting` was invented for — and it means the
 * edges are recorded on a run that `admitDependencies` then re-checks.
 *
 * The pass repeats to a fixed point, and that loop is the cascade: a node
 * blocked here is a settled predecessor that produced nothing, so everything
 * behind it blocks on the next pass with its own sentence naming the node in
 * front of it rather than one shared verdict about a block it never heard of.
 *
 * A node on the branch an `on-failure` link did not take is `notNeeded`, and
 * cascades the same way on every edge out of it; a blocked verdict on another
 * edge outranks it, `releasableRuns`' order and reason.
 */
export function planInstanceStep(
  graph: WorkflowGraph,
  state: ReadonlyMap<string, InstanceNodeState>,
): InstanceStep {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  // The blocks some loop repeats. They are not nodes this function may act on:
  // a body member becomes one run **per pass**, created by the loop, so a
  // member created here as well would be an extra run on the same folder that
  // nothing ever repeats and nothing counts against the pass cap. Skipped
  // rather than blocked, because `blocked` is a sentence about work that will
  // not happen and this work happens on every pass.
  const inABody = loopBodyOwners(graph);
  const incoming = new Map<string, WorkflowDependencyEdge[]>();
  for (const e of graph.edges) {
    if (!byId.has(e.from) || !byId.has(e.to)) continue;
    // A `repeats` link states containment and is **never** a dependency. Read
    // as one it is the back edge this whole design is built to avoid:
    // `releasableRuns` would leave the loop `waiting` for a run that is only
    // ever created by the loop, and the instance would never finish. Dropped by
    // its own condition rather than left to the membership test below, because
    // that is the fact the drop rests on and a test holds it here.
    if (!isDependencyEdge(e)) continue;
    // The same for every other edge touching a body member, which after the
    // boundary rule is only the loop's own link to whatever runs after it.
    if (inABody.has(e.from) || inABody.has(e.to)) continue;
    const list = incoming.get(e.to);
    if (list) list.push(e);
    else incoming.set(e.to, [e]);
  }

  // A working copy, so a node blocked in one pass is a blocked *predecessor* in
  // the next without writing anything.
  const live = new Map<string, InstanceNodeState>();
  for (const node of graph.nodes) {
    live.set(node.id, state.get(node.id) ?? { run: null, block: null });
  }

  const step: InstanceStep = {
    spawn: [],
    merge: [],
    deliver: [],
    review: [],
    hold: [],
    create: [],
    loop: [],
    block: [],
    notNeeded: [],
  };
  const decided = new Set<string>();

  for (;;) {
    let changed = false;

    for (const node of graph.nodes) {
      if (decided.has(node.id)) continue;
      if (inABody.has(node.id)) continue;
      const own = live.get(node.id)!;
      // Already a run, or a block that has started or settled: not this
      // function's business any more. `releasableRuns` owns a created run from
      // here on, and a `thinking` block owns itself until its child returns.
      // A `waiting` ledger row is the *only* state that is still open, and it
      // means the same thing for both kinds — nothing has happened yet.
      if (own.run || (own.block && own.block.status !== "waiting")) continue;

      let stopper: string | null = null;
      let passedOver: string | null = null;
      let pending = false;
      const dependsOn: InstanceCreation["dependsOn"] = [];

      for (const edge of incoming.get(node.id) ?? []) {
        const from = byId.get(edge.from)!;
        const verdict = edgeVerdict(from, live.get(from.id)!, edge, dependsOn);
        if (verdict.kind === "blocked") {
          stopper = verdict.reason;
          break;
        }
        if (verdict.kind === "not-needed") passedOver ??= verdict.reason;
        if (verdict.kind === "pending") pending = true;
      }

      if (stopper !== null) {
        step.block.push({ nodeId: node.id, reason: stopper });
        live.set(node.id, {
          run: null,
          block: { status: "blocked", emitted: [], restartClosed: false, error: stopper },
        });
      } else if (passedOver !== null) {
        step.notNeeded.push({ nodeId: node.id, reason: passedOver });
        live.set(node.id, {
          run: null,
          block: { status: "not-needed", emitted: [], restartClosed: false, error: passedOver },
        });
      } else if (pending) {
        continue;
      } else if (node.kind === "orchestrator") {
        step.spawn.push(node.id);
      } else if (node.kind === "merge") {
        // Deduplicated, because two edges can resolve to one run: a diamond
        // whose branches meet again at the merge block. Queueing a branch twice
        // is refused by `enqueue` anyway, which would refuse the *whole* merge.
        step.merge.push({
          nodeId: node.id,
          runIds: [...new Set(dependsOn.map((d) => d.runId))],
        });
      } else if (node.kind === "deliver") {
        // Deduplicated for the merge block's reason: a diamond meeting again
        // here would push one branch twice, and the second push would open a
        // pull request GitHub refuses as already existing.
        step.deliver.push({
          nodeId: node.id,
          runIds: [...new Set(dependsOn.map((d) => d.runId))],
        });
      } else if (node.kind === "review") {
        // Deduplicated for the merge block's reason: a diamond meeting again
        // here would review one branch twice, and the item table would refuse
        // the second.
        step.review.push({
          nodeId: node.id,
          runIds: [...new Set(dependsOn.map((d) => d.runId))],
        });
      } else if (node.kind === "gate") {
        // Nothing to start and nothing resolved: a gate hands on no runs, so
        // `dependsOn` is dropped. Its row stays `waiting` after this, which is
        // why the successors below keep seeing it pending until Continue.
        step.hold.push(node.id);
      } else if (node.kind === "loop") {
        step.loop.push({ nodeId: node.id, dependsOn });
      } else {
        step.create.push({ nodeId: node.id, dependsOn });
      }
      decided.add(node.id);
      changed = true;
    }

    if (!changed) return step;
  }
}

/**
 * What every edge out of a node that was not needed says: this one is not
 * needed either, whatever the condition. What sits behind a branch not taken is
 * part of that branch, and `blocked` here would be a sentence about a fault
 * nobody made — `notNeededReason`'s cascade, one level up.
 */
function passedOverBehind(from: WorkflowNode): EdgeVerdict {
  return {
    kind: "not-needed",
    reason: `Not needed: set to start after “${from.name}”, which was not needed either.`,
  };
}

/**
 * What one edge says, and — when it says "go ahead" — which runs it resolves to.
 *
 * The four kinds of predecessor answer differently, and the differences are the
 * whole point of the three that are not runs. A run block is one run, decided
 * when the graph was written. An orchestrator block is however many runs it
 * turned out to emit, and a successor waits for *all* of them, which is
 * `admitDependencies`' fan-in rule applied to a fan-in nobody could write down.
 * A merge block resolves to **no runs at all** — it created none — so it can
 * only sequence what follows it, which is exactly what a block set to run "after
 * the work has landed" is asking for. A loop block resolves to none either, and
 * for the *same* reason one kind along: each of its passes lands its own work
 * through the section's own exit, so by the time it hands on there is no branch
 * left to carry and nothing to wait for but the landing. See `loopVerdict`.
 *
 * One reader, and a pass of a loop is what makes that load-bearing rather than
 * tidy: a pass is the section run as a graph through this same function, so a
 * second reading of what an edge means would be a second answer to "may this
 * member go now" — and the member left waiting for ever would be one of the two
 * that answered differently.
 */
function edgeVerdict(
  from: WorkflowNode,
  state: InstanceNodeState,
  edge: WorkflowDependencyEdge,
  dependsOn: InstanceCreation["dependsOn"],
): EdgeVerdict {
  if (from.kind === "merge" || from.kind === "deliver" || from.kind === "gate") {
    const block = state.block;
    if (!block || block.status === "waiting" || block.status === "thinking") {
      return PENDING;
    }
    if (block.status === "blocked") {
      return {
        kind: "blocked",
        reason: `“${from.name}” never ran: ${block.error ?? "no reason recorded."}`,
      };
    }
    if (block.status === "not-needed") return passedOverBehind(from);
    // Ahead of the condition, on either, for the run block's `restartClosed`
    // reason below: a merge or delivery the restart cut off did not finish
    // having tried, it died with the container, and the boot does not always
    // close out what is behind it — a held gate, a kept member or the hold
    // spares the instance, and the next advance reads this edge.
    if (block.status === "failed" && block.restartClosed) {
      return {
        kind: "blocked",
        reason:
          `Set to start after “${from.name}”, which the server restart cut ` +
          "off. Retrying it puts this block back to waiting for it.",
      };
    }
    // A deliver block reads exactly as a merge block does, and for the same
    // reason: it created no run, so its edge carries a condition and no branch.
    // So does a gate, one step further: it also never fails, so the failed
    // branch below is unreachable for it, and `emitted` is Continue.
    //
    // A merge block that failed still *finished*, having tried, which is what
    // separates it from one that never ran — the same distinction
    // `edgeSatisfied` draws between a run that did a cycle and a run that did
    // not. So `on-finish` is satisfied by it and `on-success` is not, and the
    // condition on the edge decides rather than one blanket rule: "review it
    // whether or not it landed" and "only once it is on main" are both things a
    // person writes, and there is no defensible default between them.
    if (block.status === "failed" && edge.edge === "on-success") {
      return {
        kind: "blocked",
        reason:
          from.kind === "merge"
            ? `“${from.name}” did not land everything it was given: ${block.error ?? "the merge failed."}`
            : from.kind === "gate"
              ? `“${from.name}” was not let through: ${block.error ?? "no reason recorded."}`
              : `“${from.name}” did not deliver everything it was given: ${block.error ?? "the delivery failed."}`,
      };
    }
    // Nothing is pushed onto `dependsOn`: a merge block created no run, so a
    // successor of it depends on no run through this edge. A successor with no
    // other predecessor is created with an empty dependency list, which is an
    // ordinary queued run — "start once the work has landed".
    return SATISFIED;
  }

  if (from.kind === "loop") return loopVerdict(from, state, edge);

  if (from.kind === "review") return reviewVerdict(from, state, dependsOn);

  if (from.kind === "run") {
    if (!state.run) {
      // Not created yet. Still `waiting` means it is behind a decision that has
      // not been made; anything else means it never will be, which is the
      // cascade one link along.
      if (state.block?.status === "not-needed") return passedOverBehind(from);
      if (state.block && state.block.status !== "waiting") {
        return {
          kind: "blocked",
          reason: `Set to start after “${from.name}”, which never ran: ${state.block.error ?? "no reason recorded."}`,
        };
      }
      return PENDING;
    }
    // Waived: nothing waits on it and nothing is resolved through it, whatever
    // the edge's condition. No `dependsOn` entry, so a merge behind it leaves
    // its branch where it is and a successor starts fresh rather than on it.
    if (state.leftBehind) return SATISFIED;
    // Ahead of the edge, on either, for `releasableRuns`' reason: a closed-out
    // run that did a cycle satisfies `on-finish`, and it is outstanding — the
    // restart notice offers it, and picking it up would run it beside this
    // block. Blocked rather than pending, because nothing obliges anybody to
    // pick it up, and blocked is what `reviveBlockedBlocks` brings back.
    if (state.run.restartClosed) {
      return {
        kind: "blocked",
        reason:
          `Set to start after “${from.name}” (run ${state.run.id.slice(0, 8)}), ` +
          "which the server restart closed out. Picking that run up puts this " +
          "block back to waiting for it.",
      };
    }
    if (edgeSatisfied(state.run, edge.edge)) {
      dependsOn.push({
        runId: state.run.id,
        edge: edge.edge,
        continueBranch: edge.continueBranch,
      });
      return SATISFIED;
    }
    // `releasableRuns`' reading, by the same function, so a node deferred in
    // the ledger and a node created as a waiting run are passed over alike.
    if (notNeededReason(state.run, edge.edge) !== null) {
      return state.run.status === "not-needed"
        ? passedOverBehind(from)
        : {
            kind: "not-needed",
            reason: `Not needed: set to start only if “${from.name}” failed (on-failure), and it completed.`,
          };
    }
    if (TERMINAL_STATUSES.includes(state.run.status)) {
      return {
        kind: "blocked",
        reason:
          edge.edge === "on-failure"
            ? `Set to start only if “${from.name}” failed (on-failure); it ended ${state.run.status}, which is not a failure.`
            : `Set to start after “${from.name}”, which ended ${state.run.status}.`,
      };
    }
    return PENDING;
  }

  const block = state.block;
  if (!block || block.status === "waiting" || block.status === "thinking") {
    return PENDING;
  }
  if (block.status === "failed") {
    return {
      kind: "blocked",
      reason: `“${from.name}” could not decide what to start: ${block.error ?? "the turn failed."}`,
    };
  }
  if (block.status === "not-needed") return passedOverBehind(from);
  if (block.status === "blocked") {
    return {
      kind: "blocked",
      reason: `“${from.name}” never ran: ${block.error ?? "no reason recorded."}`,
    };
  }

  // Emitted. Nothing to follow is the deliberate refusal — see `planInstanceStep`.
  // A block whose every run was left behind is not that: it did start work, and
  // the operator chose to carry on without it, so it resolves to no run at all.
  if (block.emitted.length === 0 && !block.leftBehind) {
    // Nothing left to start is an answer, not a fault: what follows is not
    // needed, as after a branch not taken, and the instance does not read blocked.
    if (block.complete === true && (block.decided ?? 0) === 0) {
      return {
        kind: "not-needed",
        reason: `Not needed: “${from.name}” finished with nothing left to start.`,
      };
    }
    // Blocked either way, since there is nothing to follow — but a block that
    // decided on runs this app then failed to create is this app's failure, not
    // the model's decision, and the sentence is how an operator tells the two
    // apart. The notes are where `createEmitted` wrote why.
    const decided = block.decided ?? 0;
    if (decided > 0) {
      const notes = (block.notes ?? []).join(" ");
      return {
        kind: "blocked",
        reason:
          `“${from.name}” decided on ${decided} run(s), but none of them could ` +
          `be started, so there is no work for this block to follow. ${
            notes || "No reason was recorded."
          }`,
      };
    }
    return {
      kind: "blocked",
      reason:
        `“${from.name}” decided there was nothing to start, so there is no ` +
        "work for this block to follow.",
    };
  }

  let pending = false;
  for (const run of block.emitted) {
    // The run block's rule above, for one of however many the block started.
    if (run.restartClosed) {
      return {
        kind: "blocked",
        reason:
          `Set to start after every run “${from.name}” started; run ` +
          `${run.id.slice(0, 8)} was closed out by the server restart. Picking ` +
          "that run up puts this block back to waiting for it.",
      };
    }
    if (edgeSatisfied(run, edge.edge)) continue;
    if (TERMINAL_STATUSES.includes(run.status)) {
      return {
        kind: "blocked",
        reason: `Set to start after every run “${from.name}” started; one of them ended ${run.status} without qualifying.`,
      };
    }
    pending = true;
  }
  if (pending) return PENDING;

  for (const run of block.emitted) {
    dependsOn.push({ runId: run.id, edge: edge.edge, continueBranch: false });
  }
  return SATISFIED;
}

/**
 * What a loop block says to the block behind it.
 *
 * It resolves to **no runs at all**, exactly as a merge block does, and for the
 * same reason: by the time a loop hands on, every pass has landed its own work
 * through the section's own exit, so there is no branch of its own left and no
 * run for a successor to be told to start after. A successor of a loop is a
 * successor of a landing — "start once the work is on the target" — which is an
 * ordinary queued run with an empty dependency list when nothing else is in
 * front of it. A `continueBranch` link out of a loop is refused at save for the
 * other half of that fact: the ref a successor would carry on was landed and may
 * since have been deleted.
 *
 * So the block row is the only thing left to read, which is why `settleLoop`
 * writes `failed` rather than `emitted` for a loop that stopped on a pass that
 * did not finish — see `loopStopStatus`. `on-finish` is satisfied by either and
 * `on-success` only by `emitted`, which is `edgeVerdict`'s own reading of a
 * merge block one kind over.
 *
 * `looping` is pending rather than settled, and that is what stops a successor
 * being created between two passes: the block can still commit another whole
 * pass to the folders behind it.
 */
function loopVerdict(
  from: WorkflowNode,
  state: InstanceNodeState,
  edge: WorkflowDependencyEdge,
): EdgeVerdict {
  const block = state.block;
  if (
    !block ||
    block.status === "waiting" ||
    block.status === "looping" ||
    block.status === "thinking"
  ) {
    return PENDING;
  }
  // `edgeVerdict`'s restart rule for a merge block: a pass the restart cut off
  // is not a pass that finished, and `on-finish` would release on it.
  if (block.status === "failed" && block.restartClosed) {
    return {
      kind: "blocked",
      reason:
        `Set to start after “${from.name}”, whose pass the server restart cut ` +
        "off. Picking that pass up puts this block back to waiting for it.",
    };
  }
  // A loop that stopped on a pass that did not finish still *took* passes, which
  // is what separates it from one that never ran — the distinction `edgeVerdict`
  // already draws for a merge block, and the condition on the edge decides
  // rather than one blanket rule. "Clean up after it however it went" and "only
  // once every pass landed" are both things a person writes, and there is no
  // defensible default between them. One sentence for both ways a loop is
  // `failed` — a pass that did not finish, and the machinery around it giving up
  // — because the operator reads the reason rather than the classification.
  if (block.status === "failed" && edge.edge === "on-success") {
    return {
      kind: "blocked",
      reason: `“${from.name}” did not finish what it repeats: ${block.error ?? "the block failed."}`,
    };
  }
  if (block.status === "blocked") {
    return {
      kind: "blocked",
      reason: `“${from.name}” never ran: ${block.error ?? "no reason recorded."}`,
    };
  }
  if (block.status === "not-needed") return passedOverBehind(from);
  // Emitted. Nothing is pushed onto `dependsOn` — see above.
  return SATISFIED;
}

/**
 * What a review block says to the block behind it: the branches it approved,
 * and nothing it set aside.
 *
 * It resolves to the **approved** runs — each one the last link of its branch,
 * which after a fix round is the fix run rather than the run the review began
 * with — and a successor depends on those, so a merge block behind it lands
 * exactly what a frontier model signed off on. A branch it set aside is simply
 * not in the list: that is the outcome the operator asked for, "ignored by the
 * merge", and it is why a block that set everything aside is satisfied with no
 * runs rather than blocked — the merge behind it then settles with nothing to
 * land, and a loop around it carries on instead of stopping on a pass whose
 * work was reviewed and turned down. `edgeSatisfied` is not asked of an
 * approved run: the review is the verdict on it, and a branch whose last run
 * asked for review is still one a frontier model approved.
 *
 * So an approved run is handed on under `on-finish` whatever the drawn link
 * says. A successor that is a run is created with this list, and `createRun`
 * hands it to `releasableRuns`, which *does* ask `edgeSatisfied` — and reads
 * `on-success` as `completed`, so a follow-up behind an approved branch that
 * ended `needs-review` was planned as satisfied here and then written `blocked`
 * there, after the review had been paid for. The link's condition has already
 * been answered by the approval, on either link; what `on-finish` still asks —
 * that the run settled having done a cycle — `on-success` asked first as well.
 *
 * A review block that **failed** — the machinery around it rather than a
 * verdict, a restart mid-review for instance — resolves to nothing either way,
 * blocked on both conditions: nothing it was given has been judged, and
 * landing unjudged work is the one thing this block exists to prevent.
 */
function reviewVerdict(
  from: WorkflowNode,
  state: InstanceNodeState,
  dependsOn: InstanceCreation["dependsOn"],
): EdgeVerdict {
  const block = state.block;
  if (!block || block.status === "waiting" || block.status === "thinking") {
    return PENDING;
  }
  if (block.status === "blocked") {
    return {
      kind: "blocked",
      reason: `“${from.name}” never ran: ${block.error ?? "no reason recorded."}`,
    };
  }
  if (block.status === "not-needed") return passedOverBehind(from);
  if (block.status === "failed") {
    return {
      kind: "blocked",
      reason: `“${from.name}” could not review what was in front of it: ${block.error ?? "the block failed."}`,
    };
  }
  for (const run of block.emitted) {
    dependsOn.push({ runId: run.id, edge: "on-finish", continueBranch: false });
  }
  return SATISFIED;
}
