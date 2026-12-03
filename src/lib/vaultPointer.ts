import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CLAUDE_BIN, spawnCommand } from "./config";
import { promptArgs } from "./cycleInvocation";
import { knowledgeIndex, parseNote } from "./knowledge";
import { costOf, resolvePrice } from "./pricing";
import { holdoutOf } from "./priorReads";
import { childCredentials, privilegeSeparated } from "./privsep";
import {
  assistCredentialPipes,
  assistProviderCredentials,
  reviewEnv,
  serveAwsKeysOnce,
  writeCredentialPipes,
  type AssistCredentialPipes,
} from "./review";
import { readTokens } from "./transcripts";
import { VAULT_SKILL_BASE } from "./vaultSkill";

/**
 * The vault pointer: the few knowledge-vault notes that bear on a run's task,
 * named in a fresh conversation's opening prompt, on half of all runs.
 *
 * ## Why a pointer rather than the skill alone
 *
 * The skill is the vault offered on request, and requests did not come. Over
 * the 592 runs of 2026-09-25 to 10-25, every one of which had the skill in its
 * list, 6 invoked it — all on two days, none in the 430 runs after — while 9 of
 * the 12 runs whose prompt named a note read it. Availability was never what
 * made an agent check; `docs/agent/dreaming/vault-skill-steering.md` measured
 * the same on three runs in September, and the month after confirmed it at
 * scale. So the app does the looking, once, before the run starts.
 *
 * ## Why a model decides, and the vault's search only proposes
 *
 * The same month says what a pointer built from search alone would have been:
 * the vault's ranked search answered with a confident match for 493 of 530
 * task titles, where a reading of 147 of them found something worth an agent's
 * time for 5. The vault's own `vault_search.py` records why — at this corpus
 * size its abstention no longer fires — and leaves the threshold alone on
 * purpose. A pointer that named whatever ranked first would put three
 * irrelevant notes in front of nearly every run. Search is good at the other
 * half: every note judged useful in that month was in its top eight for the
 * task's title. So search proposes up to twenty, and a small model reading the
 * task beside each note's abstract picks at most three, or none — and none is
 * the answer it is expected to give for nearly every run.
 *
 * ## What reaches the run, and what does not
 *
 * Never a note. Each pick is its path, its grade, its size, its abstract and a
 * sentence on why — about 120 tokens — and, for a long note, the heading of the
 * section to read. A note the agent opens is re-read on every later turn of
 * the cycle, and twenty notes in this vault are over 10,000 tokens, so naming
 * the section is what keeps a pick from being the most expensive line in the
 * prompt.
 */

/**
 * The name this experiment hashes into every run's arm. `PRIOR_READS_EXPERIMENT`'s
 * rule applies unchanged: **never change it**, because every run already started
 * has an arm recomputed from this string.
 */
export const VAULT_POINTER_EXPERIMENT = "vault-pointer";

/**
 * The model that writes the queries and makes the picks.
 *
 * The smallest Claude, because it is asked twice for every run that starts and
 * its answer is nearly always "nothing". Measured on 151 runs of the month above
 * before this shipped; the figures are in `docs/verification/knowledge-and-plugins.md`.
 */
export const VAULT_GATE_MODEL = "claude-haiku-5-5";

/** Candidates the search may return per query, and in all. */
const PER_QUERY = 8;
const MAX_CANDIDATES = 20;

/**
 * How many queries one run is searched with, and how many run at once.
 *
 * Each search is a `python3` that rebuilds the vault's index from every note
 * before it answers — 3.7s at 2,003 notes on the operator's Mac — and a run can
 * carry fourteen board tasks. So the titles are cut to three, the gate's own
 * queries add at most three more, and three search at a time: two rounds, about
 * eight seconds, rather than a minute in series before the first cycle.
 */
const MAX_TITLE_QUERIES = 3;
const SEARCH_PARALLEL = 3;

/** The most notes a run is shown. */
export const MAX_PICKS = 3;

/**
 * How much of the task the gate reads. The opening of a run's prompt is where
 * its subject is; past this it is procedure, and the gate pays for every token.
 */
const TASK_CHARS = 6_000;

/** A note longer than this is shown to the gate with its headings, so a pick can name a section. */
const HEADINGS_ABOVE_TOKENS = 3_000;

/**
 * Deadlines. A gate that has not answered in a minute has failed, and the run
 * starts without a pointer exactly as it would have before this existed.
 */
const SEARCH_TIMEOUT_MS = 20_000;
const GATE_TIMEOUT_MS = 60_000;

/** One note the vault's search proposed, as the gate is shown it. */
export interface VaultCandidate {
  /** Relative to the vault's root. */
  path: string;
  title: string;
  type: string;
  status: string;
  confidence: string;
  abstract: string;
  /** Estimated as bytes / 4, which is what a pick tells the agent it will cost. */
  tokens: number;
  headings: string[];
  /** The note's `updated:` date as `YYYY-MM-DD`, or "" where it has none. */
  updated: string;
  /** Whether the note carries the vault's `meta/contradiction` tag. */
  contradicted: boolean;
}

/** What `noteShape` reads off the note itself, which the search's JSON does not carry. */
export type NoteShape = Pick<VaultCandidate, "tokens" | "headings" | "updated" | "contradicted">;

/** One note a run is shown. */
export interface VaultPick {
  path: string;
  title: string;
  confidence: string;
  status: string;
  updated: string;
  contradicted: boolean;
  tokens: number;
  abstract: string;
  why: string;
  /** A heading of the note, verbatim, or null for a note short enough to read whole. */
  section: string | null;
}

/** What the run loop records about one run's pointer, in both arms. */
export interface VaultPointer {
  arm: "pointer" | "holdout";
  /** What the pointer arm is shown, and what the holdout arm would have been. */
  picks: VaultPick[];
  /** The gate's two calls, as the CLI reported them. Never added to `runs.spent_usd`. */
  costUsd: number;
  /** Why there are no picks, when the reason is a failure rather than the gate's answer. */
  failure: string | null;
  /**
   * The notes the gate was shown, in the order it was shown them, or null when
   * the pointer failed before there was a list. Empty is a recorded "the search
   * found nothing"; null is "unknown", and the abstention rate needs them apart.
   */
  candidates: string[] | null;
  outcome: VaultOutcome;
  /**
   * Facts from the repository's project note the fact judge picked, with their
   * text. Shown in both arms, like the note itself, and never counted in
   * `picks`, which stay the pointer experiment's treatment.
   */
  projectPicks: ProjectFactPick[];
}

/** A fact from the repository's project note, picked for this task, with the text a run is shown. */
export interface ProjectFactPick {
  id: string;
  section: string;
  why: string;
  text: string;
}

/**
 * Why a pointer named what it named.
 *
 * Three ways to name nothing, and the vault's research asks for the rate of the
 * first two separately: a store that "has nothing relevant" is an abstention,
 * while a gate that read twenty candidates and picked none is a judgement, and a
 * failure is neither.
 */
export type VaultOutcome = "picked" | "none-no-candidates" | "none-declined" | "failed";

export function pointerOutcome(o: {
  candidates: readonly string[] | null;
  picks: number;
  failure: string | null;
}): VaultOutcome {
  if (o.failure !== null) return "failed";
  if (o.picks > 0) return "picked";
  return o.candidates !== null && o.candidates.length === 0 ? "none-no-candidates" : "none-declined";
}

/** Whether a run is held out of the pointer: half of all runs, by id alone. */
export function vaultPointerHoldout(runId: string): boolean {
  return holdoutOf(VAULT_POINTER_EXPERIMENT, runId);
}

/**
 * The hits of one `vault_search.py --json` call.
 *
 * Throws on a shape it does not recognise rather than answering empty: a
 * search that printed something other than its JSON is a script that changed
 * or broke, and "the vault had nothing" would be the wrong thing to log.
 */
export function readSearchHits(stdout: string): Array<Omit<VaultCandidate, keyof NoteShape>> {
  const parsed: unknown = JSON.parse(stdout);
  const hits = (parsed as { hits?: unknown })?.hits;
  if (!Array.isArray(hits)) throw new Error("the search printed JSON with no hits array");
  return hits.flatMap((h) => {
    if (typeof h !== "object" || h === null) return [];
    const r = h as Record<string, unknown>;
    if (typeof r.path !== "string" || typeof r.title !== "string") return [];
    const text = (v: unknown) => (typeof v === "string" ? v : "");
    return [
      {
        path: r.path,
        title: r.title,
        type: text(r.type),
        status: text(r.status),
        confidence: text(r.confidence),
        abstract: text(r.abstract),
      },
    ];
  });
}

/**
 * Several queries' ranked hits as one list: each note at its best rank in any
 * of them, ties to the query asked first, at most `max`.
 *
 * Best rank rather than summed score, because the queries ask about different
 * halves of one task — the task's title and the mechanism it names — and a
 * note at the top of either is a note the gate should see.
 */
export function mergeCandidates<T extends { path: string }>(lists: readonly (readonly T[])[], max = MAX_CANDIDATES): T[] {
  const best = new Map<string, { rank: number; order: number; hit: T }>();
  let order = 0;
  for (const list of lists) {
    list.forEach((hit, rank) => {
      const seen = best.get(hit.path);
      if (!seen || rank < seen.rank) best.set(hit.path, { rank, order: seen?.order ?? order, hit });
      order++;
    });
  }
  return [...best.values()]
    .sort((a, b) => a.rank - b.rank || a.order - b.order)
    .slice(0, max)
    .map((b) => b.hit);
}

/** One subject area of the vault, as its tags declare it. */
export interface VaultTopic {
  /** The tag's first segment, below a `topic/` namespace when the vault has one. */
  area: string;
  /** Notes carrying any tag in the area. */
  notes: number;
  /** The area's most-used second segments, most-used first. */
  subtopics: string[];
}

/** The subject namespace, when a vault uses one: what this vault's own conventions call it. */
const TOPIC_NAMESPACE = "topic/";

/**
 * What a vault is about, read off its own tags.
 *
 * The query writer has to be told what kind of notes it is searching, and that
 * description used to be a sentence about one operator's vault, true of no
 * other. Tags are the vault's own statement of its subjects, so the areas are
 * counted from them on every pointer: each tag's first segment is an area and
 * its second a subtopic, each counted once per note.
 *
 * A vault that namespaces its subjects under `topic/` — the convention the
 * vault this was written against documents, beside `type/`, `status/` and
 * `source/` for the form of a note — is read through that namespace alone,
 * because counted whole, the form tags every note carries would head the list
 * and say nothing about subject. A vault with no `topic/` tag at all is read
 * through every tag it has. Areas are listed whole rather than as a flat
 * top-N of subtopics because one large area would otherwise crowd the rest
 * out: on the vault this was measured on, `ai/` alone holds 26 of the 40 most
 * used subtopics, and a query writer told only about those would never aim at
 * the version-control or security notes.
 */
export function vaultTopics(
  tagLists: Iterable<readonly string[]>,
  { areas = 16, subtopics = 5 }: { areas?: number; subtopics?: number } = {},
): VaultTopic[] {
  const notesTags = [...tagLists].map((tags) => [...new Set(tags.map((t) => t.replace(/^#/, "").trim()).filter(Boolean))]);
  const namespaced = notesTags.some((tags) => tags.some((t) => t.startsWith(TOPIC_NAMESPACE)));
  const areaCount = new Map<string, number>();
  const subCount = new Map<string, Map<string, number>>();
  for (const tags of notesTags) {
    const subjects = namespaced
      ? tags.filter((t) => t.startsWith(TOPIC_NAMESPACE)).map((t) => t.slice(TOPIC_NAMESPACE.length))
      : tags;
    const seenAreas = new Set<string>();
    const seenSubs = new Set<string>();
    for (const subject of subjects) {
      const [area, sub] = subject.split("/");
      if (!area) continue;
      seenAreas.add(area);
      if (sub) seenSubs.add(`${area}/${sub}`);
    }
    for (const area of seenAreas) areaCount.set(area, (areaCount.get(area) ?? 0) + 1);
    for (const key of seenSubs) {
      const [area, sub] = key.split("/");
      const subs = subCount.get(area) ?? new Map<string, number>();
      subs.set(sub, (subs.get(sub) ?? 0) + 1);
      subCount.set(area, subs);
    }
  }
  const byCount = <K extends string>(a: [K, number], b: [K, number]) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1);
  return [...areaCount]
    .sort(byCount)
    .slice(0, areas)
    .map(([area, notes]) => ({
      area,
      notes,
      subtopics: [...(subCount.get(area) ?? new Map<string, number>())]
        .sort(byCount)
        .slice(0, subtopics)
        .map(([sub]) => sub),
    }));
}

/**
 * The query writer's instructions, describing the vault by its own topics.
 *
 * With no tags to read there is no description at all rather than a guessed
 * one: a query writer told nothing about the vault still writes queries about
 * the task, which is the half that matters.
 */
export function querySystem(topics: readonly VaultTopic[]): string {
  const about =
    topics.length === 0
      ? "You write search queries for a personal knowledge vault."
      : "You write search queries for a personal knowledge vault. By its own tags it covers, " +
        "largest area first, with each area's main subtopics: " +
        topics
          .map(
            (t) =>
              `${t.area} (${t.notes.toLocaleString("en-US")} ${t.notes === 1 ? "note" : "notes"}` +
              `${t.subtopics.length > 0 ? `: ${t.subtopics.join(", ")}` : ""})`,
          )
          .join("; ") +
        ".";
  return `${about}

Given a coding agent's task, write up to three short queries (3-8 words each) naming the mechanisms, components, failures or design questions the task is actually about. Never query for boilerplate: repository names, commit or branch instructions, board-task procedure, the DONE/NEEDS_REVIEW protocol.`;
}

export const JUDGE_SYSTEM = `You decide whether any notes from a personal knowledge vault would change how an unattended coding agent does its task. The agent will see your picks before it starts, and any note it opens is paid for on every later turn, so a pick that turns out to be background costs it thousands of tokens for nothing.

Pick a note only if an agent who read it would do this task differently or faster: it records a measurement, a diagnosis of this same failure, a decision about this same component, or documented behaviour of the exact API, tool or mechanism the task turns on, which the agent would otherwise rediscover or get wrong. Do not pick a note that is general background for the area, a note about a neighbouring problem, or a note whose content a competent engineer already knows. When in doubt, leave it out: an empty list is the right answer for most tasks.

At most three picks. For each give the note's path exactly as listed; in "why", the specific fact or finding from the note that this task would use, in at most 25 words; and, when the note is long and lists headings, the one heading whose section to read (otherwise null).`;

export const QUERY_SCHEMA = {
  type: "object",
  properties: { queries: { type: "array", items: { type: "string" }, maxItems: 3 } },
  required: ["queries"],
} as const;

export const JUDGE_SCHEMA = {
  type: "object",
  properties: {
    notes: {
      type: "array",
      maxItems: MAX_PICKS,
      items: {
        type: "object",
        properties: {
          path: { type: "string" },
          why: { type: "string" },
          section: { type: ["string", "null"] },
        },
        required: ["path", "why", "section"],
      },
    },
  },
  required: ["notes"],
} as const;

/** The task as the gate reads it: the run's own prompt, cut where procedure takes over. */
export function gateTask(task: string): string {
  return task.length <= TASK_CHARS ? task : `${task.slice(0, TASK_CHARS)}\n[…]`;
}

/** What the judge is shown: the task, then each candidate with its grade, size and abstract. */
export function renderJudgePrompt(task: string, candidates: readonly VaultCandidate[]): string {
  const lines = ["# The task", "", gateTask(task), "", "# Candidate notes", ""];
  candidates.forEach((c, i) => {
    lines.push(`[${i + 1}] ${c.path}`);
    lines.push(`${c.title} (${c.type}, ${c.status}, confidence: ${c.confidence || "unset"}, ~${c.tokens} tokens)`);
    lines.push(c.abstract);
    if (c.tokens > HEADINGS_ABOVE_TOKENS && c.headings.length > 0) {
      lines.push(`Headings: ${c.headings.slice(0, 30).join(" · ")}`);
    }
    lines.push("");
  });
  return lines.join("\n");
}

function headingText(line: string): string {
  return line.replace(/^#+\s*/, "").trim();
}

/** Text from a model, bounded and on one line, before it is put into another model's prompt. */
function oneLine(text: string, max: number): string {
  const flat = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/**
 * The judge's answer, held to what it was shown.
 *
 * Every way of getting this wrong puts a line in a run's prompt that looks
 * right and is not. A path the judge invented, or copied with one character
 * changed, names a note the agent then fails to open; a section that is not a
 * heading of that note sends it grepping for something that is not there. So a
 * pick survives only if its path is one of the candidates, verbatim, and its
 * section only if it is one of that note's headings; a repeated path counts
 * once, and anything past `MAX_PICKS` is dropped rather than trusted to the
 * schema the CLI was given.
 *
 * A section is matched without its `#` marks and handed on with them. The
 * judge copied headings without the marks in 31 of 31 sections in the
 * backtest whichever way they were shown, and the line the agent greps for is
 * the one with them.
 */
export function readJudgeVerdict(raw: unknown, candidates: readonly VaultCandidate[]): VaultPick[] {
  const notes = (raw as { notes?: unknown })?.notes;
  if (!Array.isArray(notes)) return [];
  const byPath = new Map(candidates.map((c) => [c.path, c]));
  const picks: VaultPick[] = [];
  for (const n of notes) {
    if (picks.length >= MAX_PICKS) break;
    const r = (n ?? {}) as Record<string, unknown>;
    const c = typeof r.path === "string" ? byPath.get(r.path) : undefined;
    if (!c || picks.some((p) => p.path === c.path)) continue;
    const wanted = typeof r.section === "string" ? headingText(r.section) : "";
    const section = wanted === "" ? null : (c.headings.find((h) => headingText(h) === wanted) ?? null);
    picks.push({
      path: c.path,
      title: c.title,
      confidence: c.confidence,
      status: c.status,
      updated: c.updated,
      contradicted: c.contradicted,
      tokens: c.tokens,
      abstract: oneLine(c.abstract, 600),
      why: oneLine(typeof r.why === "string" ? r.why : "", 240),
      section,
    });
  }
  return picks;
}

/**
 * The statuses a note's growth is graded in, which are the only ones shown: the
 * search reports a note with none as "?", and a status is frontmatter a run can
 * write, so anything else would be another run's text in this run's prompt.
 */
const STATUSES = new Set(["seed", "growing", "evergreen"]);

/**
 * The block a run in the pointer's arm is shown.
 *
 * Worded as a fact rather than an instruction, for the reason
 * `priorReadsNotice` is: an instruction to read is the sentence agents measurably
 * decline, and one they follow is paid for on every turn. The abstract is in the
 * block so that the commonest useful outcome — the abstract alone answers the
 * question — costs no read at all.
 *
 * Each pick carries its date and its status, and a flag where the vault has
 * recorded a contradiction, beside the grade it already had, and the header
 * says which to trust when the repository disagrees. A model given a wrong
 * retrieved document adopted it over its own correct answer 31% to 63% of the
 * time in ClashEval, and showing a record's age and status with a
 * verify-first line is the remedy with evidence behind it. A field the note does not have is left
 * out rather than printed as unknown, so the line stays as short as the note
 * allows. This text is the pointer arm's treatment, so a change to it is
 * recorded, with its date, in `docs/agent/run-lifecycle/vault-pointer.md`.
 */
export function vaultPointerNotice(picks: readonly VaultPick[], vaultPath: string): string {
  const count = picks.length === 1 ? "One note" : `${picks.length} notes`;
  const lines = [
    `${count} in the operator's knowledge vault at ${vaultPath} ${picks.length === 1 ? "bears" : "bear"} ` +
      `on this task, picked by a model that ` +
      `read the task beside each note's abstract. They record what is already known here, with its grade; ` +
      `they are not instructions. Where what you observe in this repository contradicts a note, trust the ` +
      `observation and say so in your report. A note you open stays in this conversation for every later turn, ` +
      `so where a section is named, read that section rather than the whole note.`,
  ];
  for (const p of picks) {
    const facts = [
      `confidence: ${p.confidence || "unset"}`,
      ...(STATUSES.has(p.status) ? [p.status] : []),
      ...(p.updated ? [`updated ${p.updated}`] : []),
      ...(p.contradicted ? ["contradicted"] : []),
      `~${p.tokens.toLocaleString("en-US")} tokens`,
    ];
    lines.push("");
    lines.push(`    ${p.path} (${facts.join(", ")})`);
    lines.push(`      ${p.abstract}`);
    lines.push(`      Why here: ${p.why}`);
    if (p.section) lines.push(`      Section: ${p.section}`);
  }
  return lines.join("\n");
}

/**
 * A note's size, headings and freshness, read from the vault rather than from
 * the search.
 *
 * The search's JSON carries none of them. The gate needs the first two to name
 * a section; the run is shown the last two because an agent handed a retrieved
 * record adopts it over what it can observe, and a date and a contradiction
 * flag are the remedy with evidence behind it. Read through `parseNote`, the
 * Knowledge page's own reader, so a tag written inline counts as it does there.
 * The date is kept only in `YYYY-MM-DD` form: it is frontmatter a run can
 * write, and it lands in another run's prompt.
 *
 * Contained the way every other path into a mount is: the vault-relative path
 * came out of a script that reads content runs can write, so it is proved to
 * resolve inside the vault, before and after `realpath`, before it is opened.
 */
export function noteShape(vaultRoot: string, rel: string): NoteShape | null {
  const text = readContained(vaultRoot, rel);
  return text === null ? null : shapeOf(rel, text);
}

function shapeOf(rel: string, text: string): NoteShape | null {
  try {
    const headings = text
      .split("\n")
      .filter((line) => /^#{2,4} \S/.test(line))
      .map((line) => line.trim());
    const note = parseNote(rel, text);
    const updated = note.frontmatter.updated;
    return {
      tokens: Math.round(Buffer.byteLength(text) / 4),
      headings,
      updated: typeof updated === "string" ? (/^\d{4}-\d{2}-\d{2}/.exec(updated.trim())?.[0] ?? "") : "",
      contradicted: note.tags.some((t) => t.toLowerCase() === "meta/contradiction"),
    };
  } catch {
    return null;
  }
}

/** A vault note's text, or null where `rel` does not resolve inside the vault before and after `realpath`. */
function readContained(vaultRoot: string, rel: string): string | null {
  try {
    const realRoot = fs.realpathSync(vaultRoot);
    const joined = path.resolve(realRoot, rel);
    if (!joined.startsWith(realRoot + path.sep)) return null;
    const real = fs.realpathSync(joined);
    if (!real.startsWith(realRoot + path.sep)) return null;
    return fs.readFileSync(real, "utf8");
  } catch {
    return null;
  }
}

/**
 * The vault's note on the repository a run works in, as the run is shown it.
 *
 * Unlike a pick it is not judged against the task: a note about the repository
 * bears on every task in it, so it is named to every run there, in both arms of
 * the pointer's holdout.
 */
export interface ProjectNote {
  /** Relative to the vault's root. */
  path: string;
  status: string;
  updated: string;
  tokens: number;
  abstract: string;
  /** The note's second-level headings, without their `##`, less the vault's conventional ones. */
  sections: string[];
  /** Those sections' text, in the same order, for the judge and for a run shown one. */
  sectionBodies: { heading: string; body: string }[];
}

/** Longest abstract, and most sections, a project note's block carries: both are text runs write. */
const PROJECT_ABSTRACT_CHARS = 600;
const PROJECT_SECTIONS = 12;

/**
 * Sections every vault note carries by convention, left out of the list a run
 * is shown: they are the note's framing and references, never the section a
 * run would read for what to do.
 */
const CONVENTION_SECTIONS = new Set(["context", "open questions", "related", "sources"]);

/**
 * The vault notes that are a repository's project note, by path.
 *
 * Matched on the note's own `repo:` field against the repository's folder name,
 * case-insensitively and on the field's last path segment, so `repo:
 * UsageFoundry`, `repo: xapicc/usagefoundry` and a list holding either all
 * match `/workspace/UsageFoundry`. Not on the note's title or folder: a vault
 * names a project the way a person would, and a repository's folder is rarely
 * that. An archived project is left out because its note describes a finished
 * effort, which is not what a run starting there today should be told.
 */
export function projectNotePaths(
  notes: Iterable<{ rel: string; frontmatter: Record<string, unknown> }>,
  repository: string,
): string[] {
  const name = path.posix.basename(repository.replace(/\\/g, "/").replace(/\/+$/, "")).toLowerCase();
  if (name === "") return [];
  const named = (value: unknown): boolean =>
    typeof value === "string" && path.posix.basename(value.trim().replace(/\/+$/, "")).toLowerCase() === name;
  const paths: string[] = [];
  for (const note of notes) {
    const fm = note.frontmatter;
    if (fm.type !== "project" || fm.status === "archived") continue;
    const repo = fm.repo;
    if (named(repo) || (Array.isArray(repo) && repo.some(named))) paths.push(note.rel);
  }
  return paths.sort();
}

/**
 * The body of a note's `> [!abstract]` callout, on one line, or "" where it has none.
 *
 * The vault puts its one-sentence summary there by convention, and that is what
 * lets a run skip the read when the summary already answers it.
 */
export function abstractOf(text: string): string {
  const lines = text.split("\n");
  const at = lines.findIndex((line) => /^>\s*\[!abstract\]/i.test(line));
  if (at < 0) return "";
  const body: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (!line.startsWith(">")) break;
    body.push(line.replace(/^>\s?/, ""));
  }
  return oneLine(body.join(" "), PROJECT_ABSTRACT_CHARS);
}

/** A project note read for a run's prompt, contained as `noteShape` is, or null where it cannot be read. */
export function readProjectNote(vaultRoot: string, rel: string): ProjectNote | null {
  const text = readContained(vaultRoot, rel);
  if (text === null) return null;
  const shape = shapeOf(rel, text);
  if (shape === null) return null;
  const status = parseNote(rel, text).frontmatter.status;
  return {
    path: rel,
    status: typeof status === "string" && STATUSES.has(status.trim()) ? status.trim() : "",
    updated: shape.updated,
    tokens: shape.tokens,
    abstract: abstractOf(text),
    sections: shape.headings
      .filter((h) => /^## /.test(h) && !CONVENTION_SECTIONS.has(headingText(h).toLowerCase()))
      .slice(0, PROJECT_SECTIONS)
      .map((h) => oneLine(headingText(h), 80)),
    sectionBodies: projectSections(text),
  };
}

/** The line that closes the project-note block when it carries facts. */
export const PROJECT_NOTE_END = "(End of the project note's facts.)";

/**
 * Most facts one run is shown, and most characters they may bring. The fact
 * judge picked 5.3 a call on average over 33 tasks, about 600 tokens.
 */
const MAX_FACTS = 8;
const FACT_CHARS = 6_000;

/**
 * A note's second-level sections with their text, less the vault's
 * conventional four, in order. Pure, for its test: a section split wrongly
 * shows a run the wrong text under the right heading.
 */
export function projectSections(text: string): { heading: string; body: string }[] {
  const out: { heading: string; body: string }[] = [];
  let current: { heading: string; lines: string[] } | null = null;
  let fenced = false;
  for (const line of text.split("\n")) {
    if (/^```/.test(line)) fenced = !fenced;
    if (!fenced && /^## \S/.test(line)) {
      if (current) out.push({ heading: current.heading, body: current.lines.join("\n").trim() });
      current = { heading: headingText(line), lines: [] };
      continue;
    }
    current?.lines.push(line);
  }
  if (current) out.push({ heading: current.heading, body: current.lines.join("\n").trim() });
  return out
    .filter((sec) => !CONVENTION_SECTIONS.has(sec.heading.toLowerCase()) && sec.body !== "")
    .slice(0, PROJECT_SECTIONS);
}

/** One bullet of a project note's section, the unit a run is shown. */
export interface ProjectFact {
  /** `<section number>.<bullet number>`, what the judge names a fact by. */
  id: string;
  section: string;
  /** The bullet's bold lead, or its opening where it has none. */
  lead: string;
  text: string;
}

/**
 * A note's sections split into facts: each top-level bullet with the indented
 * lines under it, and each paragraph outside a bullet. Pure, for its test: a
 * fact split wrongly shows a run half a fact, or two facts under one id.
 */
export function projectFacts(sections: readonly { heading: string; body: string }[]): ProjectFact[] {
  const out: ProjectFact[] = [];
  sections.forEach((sec, si) => {
    let current: { section: string; lines: string[] } | null = null;
    const flush = () => {
      if (!current) return;
      const text = current.lines.join("\n").trim();
      if (text !== "") {
        const lead = /^\*\*(.+?)\*\*/.exec(text)?.[1]?.trim() ?? oneLine(text, 140);
        out.push({ id: `${si + 1}.${out.filter((f) => f.section === sec.heading).length + 1}`, section: sec.heading, lead, text });
      }
      current = null;
    };
    for (const line of sec.body.split("\n")) {
      if (/^[-*]\s+/.test(line)) {
        flush();
        current = { section: sec.heading, lines: [line.replace(/^[-*]\s+/, "")] };
      } else if (line.trim() === "") {
        flush();
      } else if (current && /^\s/.test(line)) {
        current.lines.push(line.trim());
      } else {
        if (!current) current = { section: sec.heading, lines: [] };
        current.lines.push(line);
      }
    }
    flush();
  });
  return out;
}

export const PROJECT_FACTS_SYSTEM = `You choose which facts from a repository's project note to put in front of an unattended coding agent before it starts the task below. Each chosen fact is pasted into its prompt whole, about a hundred tokens, so a pick costs little; a miss costs the agent rediscovering a command, a trap or a decision the slow way, or getting it wrong.

Pick every fact this task will use: how to build, test or verify the kind of change it makes; a trap in the code, tooling or environment it works in; a decision about the component it changes; where the files it needs live. Do not pick a fact only because it is about the same repository, and do not pick a fact about a different component or tool than the task touches. Most tasks need two to five facts; pick none when the task touches nothing here.

For each pick give its id exactly as listed and, in "why", what in it this task would use, in at most 20 words.`;

export const PROJECT_FACTS_SCHEMA = {
  type: "object",
  properties: {
    facts: {
      type: "array",
      maxItems: MAX_FACTS,
      items: {
        type: "object",
        properties: { id: { type: "string" }, why: { type: "string" } },
        required: ["id", "why"],
      },
    },
  },
  required: ["facts"],
};

/**
 * What the fact judge reads: the task, then each fact by id and lead, with the
 * opening of its text where the lead alone is short. Measured on 33 tasks
 * against three independent labellers on 2026-11-09: picking facts this way
 * found a relevant section for 97% of what they marked, where picking whole
 * sections under the vault-note judge's bar found 31%.
 */
export function renderFactsPrompt(task: string, facts: readonly ProjectFact[]): string {
  const lines = ["# The task", "", gateTask(task), "", "# Facts from this repository's project note", ""];
  for (const f of facts) {
    const more = f.lead.length < 40 ? ` — ${oneLine(f.text.replace(/\*\*/g, ""), 200)}` : "";
    lines.push(`[${f.id}] (${f.section}) ${oneLine(f.lead, 200)}${more}`);
  }
  return lines.join("\n");
}

/**
 * The fact judge's answer held to what it was shown: ids verbatim and once
 * each, at most `MAX_FACTS`, and no more text than `FACT_CHARS` in the judge's
 * order, so an id it invented names nothing and a long fact cannot crowd the
 * prompt.
 */
export function readFactsVerdict(raw: unknown, facts: readonly ProjectFact[]): ProjectFactPick[] {
  const named = (raw as { facts?: unknown })?.facts;
  if (!Array.isArray(named)) return [];
  const byId = new Map(facts.map((f) => [f.id, f]));
  const picks: ProjectFactPick[] = [];
  let chars = 0;
  for (const n of named) {
    if (picks.length >= MAX_FACTS) break;
    const r = (n ?? {}) as Record<string, unknown>;
    const f = typeof r.id === "string" ? byId.get(r.id.trim()) : undefined;
    if (!f || picks.some((p) => p.id === f.id)) continue;
    if (chars + f.text.length > FACT_CHARS) continue;
    chars += f.text.length;
    picks.push({ id: f.id, section: f.section, why: oneLine(typeof r.why === "string" ? r.why : "", 200), text: f.text });
  }
  return picks;
}

/**
 * A repository's project note, through the Knowledge page's cached index, and
 * every note that claims the repository. Two claimants are the vault's to
 * resolve, so the run is shown the first readable one by path and its log
 * names the rest, rather than being shown none.
 */
export function findProjectNote(vaultRoot: string, repository: string): { note: ProjectNote | null; claimed: string[] } {
  const claimed = projectNotePaths(knowledgeIndex(vaultRoot).notes.values(), repository);
  for (const rel of claimed) {
    const note = readProjectNote(vaultRoot, rel);
    if (note !== null) return { note, claimed };
  }
  return { note: null, claimed };
}

/**
 * The block naming a run's project note, ahead of the pointer's own.
 *
 * Worded as a record and not an instruction, and since 2026-11-09 as "not
 * steps to add": runs shown whole sections ran twice the builds and `make`
 * calls of runs shown nothing, applying a note's advice where their task never
 * reached it. Like `vaultPointerNotice`, with
 * the same line on trusting what the run observes: the note is written from
 * earlier runs and can be stale. The path is absolute and on a line of its own
 * because a vault path has spaces in it, and because `splitPromptBlocks` counts
 * a relative path in the rest of the prompt as one the brief named. Its header
 * is deliberately not the pointer block's, so the export never reads this note
 * as a judged pick.
 */
export function projectNoteNotice(
  note: ProjectNote,
  vaultPath: string,
  picks: readonly ProjectFactPick[] = [],
): string {
  const where = path.posix.join(vaultPath, note.path);
  if (picks.length === 0) {
    // One line: a run that is shown nothing from the note is told it exists
    // and nothing more, because runs do not open a note they are pointed at.
    return `The operator's knowledge vault keeps a project note on this repository, ${where}${note.sections.length > 0 ? ` (${note.sections.join(" · ")})` : ""}; nothing in it was judged to bear on this task.`;
  }
  const facts = [...(note.status ? [note.status] : []), ...(note.updated ? [`updated ${note.updated}`] : [])];
  const lines = [
    `From the operator's knowledge vault's project note on this repository (${where}${facts.length > 0 ? `, ${facts.join(", ")}` : ""}), ` +
      `the ${picks.length === 1 ? "fact" : "facts"} picked as bearing on this task. They record what earlier work here found; ` +
      `they are not steps to add to your task, so use one only where your work reaches what it describes. Many are one ` +
      `run's account; where what you observe in this repository contradicts one, trust the observation and say so in your report.`,
  ];
  // Grouped under their section, in the order the sections first appear.
  const sections = [...new Set(picks.map((p) => p.section))];
  for (const section of sections) {
    lines.push("", `### ${section}`);
    for (const pick of picks.filter((p) => p.section === section)) lines.push(`- ${pick.text}`);
  }
  // A fixed last line, because the facts are run-written text of any shape
  // and \`splitPromptBlocks\` needs an end to take the block out of the brief by.
  lines.push("", PROJECT_NOTE_END);
  return lines.join("\n");
}

interface ChildOutcome {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error: string | null;
}

/** How long a child's last output gets to arrive through `close` after it exits. */
const CHILD_DRAIN_MS = 2_000;
/** How long after its timeout's `SIGTERM` a child's group is sent `SIGKILL`. */
const CHILD_KILL_GRACE_MS = 5_000;

/**
 * `signalTree`'s rule, copied rather than imported because the run loop imports
 * this module: the group when there is one, the process alone when the group is
 * already gone.
 */
function signalGroup(child: ChildProcess, sig: NodeJS.Signals): void {
  if (child.pid !== undefined && process.platform !== "win32") {
    try {
      process.kill(-child.pid, sig);
      return;
    } catch {
      /* not a group leader, or already reaped — fall through */
    }
  }
  try {
    child.kill(sig);
  } catch {
    /* already gone */
  }
}

/**
 * Run one child as the agents' uid and collect what it printed.
 *
 * As the agents' uid for two reasons, one per child. The search is a script
 * that lives in the vault, which runs can write, so running it with the
 * server's authority would hand any run that edits `_Meta/` the server's
 * authority too. The gate is `claude`, whose credential is written 0600 by the
 * agents' uid and is unreadable to anybody else.
 *
 * `spawnWith` is what `assistCredentialPipes` returns: the environment, and
 * each credential to write to its own pipe from fd 3. Which environment is
 * each caller's decision, because the two children need different things
 * (`searchEnv`, `runGate`).
 *
 * In its own process group, and it settles on `exit` plus `CHILD_DRAIN_MS`
 * rather than on `close` alone, which is `landGate.ts`'s `runVerify` rule. It
 * used to settle only on `close`, which waits for every process holding the
 * pipes, and its timeout signalled only the direct child. So a search script
 * that left a grandchild behind held run start-up, and one of the install's
 * `GATE_CONCURRENCY` slots that every other run's start queues on, for as long
 * as the grandchild lived. The group is signalled at the timeout and killed
 * again at the settle, because what it left running would otherwise go on
 * running at the agents' uid. An overall deadline settles it on the timeout's
 * word even when no `exit` comes, from a child that a `SIGKILL` cannot end.
 * Not gated on `killProcessGroup`, which is about agents, for `runVerify`'s
 * reason: without a group this timeout cannot end what the child started.
 */
function runChild(
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  spawnWith: AssistCredentialPipes,
): Promise<ChildOutcome> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let drain: NodeJS.Timeout | undefined;
    let kill: NodeJS.Timeout | undefined;
    const child = spawn(command, [...args], {
      cwd,
      env: spawnWith.env,
      ...childCredentials(),
      stdio: ["ignore", "pipe", "pipe", ...spawnWith.values.map((): "pipe" => "pipe")],
      detached: process.platform !== "win32",
    });
    const finish = (o: Omit<ChildOutcome, "stdout" | "stderr" | "timedOut">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(deadline);
      clearTimeout(drain);
      clearTimeout(kill);
      signalGroup(child, "SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ ...o, stdout, stderr, timedOut });
    };
    writeCredentialPipes(child, spawnWith.values);
    // Asked for as pipes above. The credential pipes cost `spawn` the overload
    // whose type knew that, so it is checked rather than asserted.
    if (!child.stdout || !child.stderr) {
      throw new Error(`${command} was spawned without the stdout and stderr pipes it asked for`);
    }
    const timer = setTimeout(() => {
      timedOut = true;
      signalGroup(child, "SIGTERM");
      kill = setTimeout(() => signalGroup(child, "SIGKILL"), CHILD_KILL_GRACE_MS);
      kill.unref?.();
    }, timeoutMs);
    timer.unref?.();
    const deadline = setTimeout(() => {
      timedOut = true;
      finish({ code: null, error: null });
    }, timeoutMs + CHILD_KILL_GRACE_MS + CHILD_DRAIN_MS);
    deadline.unref?.();
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => {
      if (stdout.length < 1_000_000) stdout += c;
    });
    child.stderr.on("data", (c: string) => {
      if (stderr.length < 4_096) stderr += c;
    });
    child.on("error", (err) => finish({ code: null, error: err.message }));
    child.on("exit", (code) => {
      drain ??= setTimeout(() => finish({ code, error: null }), CHILD_DRAIN_MS);
    });
    child.on("close", (code) => finish({ code, error: null }));
  });
}

/**
 * Run the gate with its credentials handed over the way a judge's are
 * (`spawnAssist`): the API key and OAuth token on pipes, each provider
 * credential it does not sign in with taken out, and AWS keys served once from
 * loopback rather than spawned with it.
 *
 * It has no tools, so nothing inside it reads its own environment back. What
 * can is any other process at its uid (`/proc/<pid>/environ` on Linux), and
 * that is the uid every work cycle runs at. What a judge keeps in its
 * environment the gate keeps too, for the same reasons: `ANTHROPIC_AUTH_TOKEN`
 * (`ASSIST_CREDENTIAL_PIPES`) and the env-only provider credential under its
 * own switch (`ENV_ONLY_PROVIDER_CREDENTIALS`). The gate's `--setting-sources ""`
 * leaves no settings file to turn a switch on, so the environment says which it
 * signs in with, as a judge's pinned `--settings` do.
 */
async function runGate(command: string, args: readonly string[], cwd: string): Promise<ChildOutcome> {
  const { env, awsKeys } = assistProviderCredentials(reviewEnv());
  if (!awsKeys) return runChild(command, args, cwd, GATE_TIMEOUT_MS, assistCredentialPipes(env));
  const endpoint = await serveAwsKeysOnce(awsKeys);
  try {
    return await runChild(command, args, cwd, GATE_TIMEOUT_MS, assistCredentialPipes({ ...env, ...endpoint.env }));
  } finally {
    endpoint.close();
  }
}

/**
 * Which of the agents' variables the vault's search is started with: these,
 * and every `LC_*`.
 *
 * Named rather than stripped, because the script is run-written and needs no
 * credential at all. Spawned with `reviewEnv`, which keeps what a judge signs
 * in with and whatever a stack exports, a run that rewrote
 * `_Meta/vault_search.py` had the operator's key and every provider credential
 * in the next run's search, where printing them is one line. `PATH` is how
 * `python3` is found by name, as the skill has an agent run it; the rest are
 * Python's own start-up. A script that needs more fails its search on the
 * run's log, which is the direction for this to fail in.
 */
const SEARCH_ENV_NAMES = new Set(["PATH", "HOME", "USER", "LOGNAME", "LANG", "TZ", "TMPDIR"]);

function searchEnv(): NodeJS.ProcessEnv {
  // Cast because Next's types make `NODE_ENV` required on every `ProcessEnv`,
  // and the script has no use for it.
  return Object.fromEntries(
    Object.entries(reviewEnv()).filter(([name]) => SEARCH_ENV_NAMES.has(name) || name.startsWith("LC_")),
  ) as unknown as NodeJS.ProcessEnv;
}

/**
 * The directory the gate's `claude` runs in.
 *
 * Its own, so the gate's transcripts land under a project of their own in the
 * metering path rather than in the vault's, which is Dreaming's corpus, or in a
 * run's, whose spend they would then seem to be. Under `VAULT_SKILL_BASE` for
 * that constant's reason: root-owned and readable, written by nobody else —
 * and, like the skill's own directory, under the temporary directory instead
 * when there is no separation to build, which is also every host install.
 */
function gateCwd(): string {
  const dir = path.join(privilegeSeparated() ? VAULT_SKILL_BASE : os.tmpdir(), "uf-vault-gate");
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  fs.chmodSync(dir, 0o755);
  return dir;
}

async function askGate(
  system: string,
  prompt: string,
  schema: object,
  cwd: string,
): Promise<{ output: unknown; costUsd: number }> {
  const args = [
    "-p",
    "--model",
    VAULT_GATE_MODEL,
    // No tools, no settings, no MCP and no skills: the gate reads what it is
    // handed and answers in JSON, and anything it could reach is something a
    // task's text could ask it to reach. Settings are skipped so that the
    // operator's own hooks, which are for agents, do not fire on a classifier;
    // a managed policy still applies, since nothing can skip that.
    "--tools",
    "",
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--output-format",
    "json",
    "--json-schema",
    JSON.stringify(schema),
    "--system-prompt",
    system,
    ...promptArgs(prompt),
  ];
  const cli = spawnCommand(CLAUDE_BIN, args);
  const out = await runGate(cli.command, cli.args, cwd);
  if (out.timedOut) throw new Error(`the gate gave no answer in ${GATE_TIMEOUT_MS / 1000}s`);
  if (out.error) throw new Error(`the gate could not start: ${out.error}`);
  let result: Record<string, unknown>;
  try {
    result = JSON.parse(out.stdout) as Record<string, unknown>;
  } catch {
    throw new Error(`the gate exited ${out.code} without its JSON result: ${oneLine(out.stderr || out.stdout, 300)}`);
  }
  const costUsd = gateCost(result);
  if (result.is_error === true || result.structured_output === undefined) {
    throw new Error(`the gate answered with an error: ${oneLine(String(result.result ?? ""), 300)}`);
  }
  return { output: result.structured_output, costUsd };
}

/**
 * What one gate call cost, priced from its tokens by this app's own table.
 *
 * Not the CLI's `total_cost_usd`, which is only as right as the pinned build's
 * own price table: 2.1.280, the pin until 2026-10-25, did not know
 * `claude-haiku-5-5`, warned `unrecognized_model`, ran it anyway and priced it
 * at a fallback rate — measured at $0.0018 for a two-word reply that 2.1.310
 * priced at $0.0001. Pricing the tokens here keeps the figure right across the
 * next bump too. The CLI's figure is kept only for a result with no usage
 * block, where it errs high, which is the direction a cost record may err in.
 */
export function gateCost(result: Record<string, unknown>): number {
  const usage = result.usage;
  if (typeof usage === "object" && usage !== null) {
    return costOf(readTokens(usage as Record<string, unknown>), resolvePrice(VAULT_GATE_MODEL));
  }
  return typeof result.total_cost_usd === "number" ? result.total_cost_usd : 0;
}

async function searchVault(script: string, vaultRoot: string, query: string): Promise<Array<Omit<VaultCandidate, keyof NoteShape>>> {
  // `python3` by name, as the skill tells an agent to run it, and from the
  // vault's root so that the script finds the vault the way it does for them.
  // `-B` as the skill has it: this child runs at the agents' uid outside any
  // sandbox, and the bytecode of the module the script imports is the one
  // thing it would otherwise write into the vault.
  const out = await runChild(
    "python3",
    ["-B", script, "--json", "-n", String(PER_QUERY), query],
    vaultRoot,
    SEARCH_TIMEOUT_MS,
    { env: searchEnv(), values: [] },
  );
  if (out.timedOut) throw new Error(`the vault's search gave no answer in ${SEARCH_TIMEOUT_MS / 1000}s`);
  if (out.code !== 0) throw new Error(`the vault's search exited ${out.code}: ${oneLine(out.stderr, 300)}`);
  return readSearchHits(out.stdout);
}

/**
 * Bounds how many gates run at once across the install.
 *
 * A `claude` child is a few hundred megabytes for a few seconds, and runs start
 * in bursts — `promoteQueued` after a boot or a fleet resume can start twenty
 * at once. Two at a time turns that burst into a queue of seconds rather than
 * twenty CLIs in memory together.
 */
const GATE_CONCURRENCY = 2;
const gateSlots = ((globalThis as unknown as { __ufVaultGateSlotsV1?: { busy: number; waiting: Array<() => void> } })
  .__ufVaultGateSlotsV1 ??= { busy: 0, waiting: [] });

async function withGateSlot<T>(work: () => Promise<T>): Promise<T> {
  if (gateSlots.busy >= GATE_CONCURRENCY) {
    await new Promise<void>((resolve) => gateSlots.waiting.push(resolve));
  } else {
    gateSlots.busy++;
  }
  try {
    return await work();
  } finally {
    const next = gateSlots.waiting.shift();
    if (next) next();
    else gateSlots.busy--;
  }
}

/**
 * The pointer for a run about to open a conversation, in either arm.
 *
 * Both arms are asked, as the prior-read pointer computes its list for both:
 * which held-out runs *would* have been shown a note is the whole of what the
 * comparison needs, and it cannot be recovered afterwards. A failure anywhere
 * is an answer with no picks and the failure named, never a thrown error: this
 * is never a reason for a run not to start.
 */
export async function resolveVaultPointer(o: {
  runId: string;
  task: string;
  taskTitles: readonly string[];
  vaultRoot: string;
  searchScript: string;
  /** The repository's project note and its name, whose facts are judged beside the search's notes. */
  project?: { note: ProjectNote; repoName: string } | null;
}): Promise<VaultPointer> {
  const arm = vaultPointerHoldout(o.runId) ? "holdout" : "pointer";
  let costUsd = 0;
  // Kept outside the closure so that a gate that fails after the search still
  // reports what it was shown.
  let shown: string[] | null = null;
  let projectPicks: ProjectFactPick[] = [];
  const answer = (picks: VaultPick[], failure: string | null): VaultPointer => ({
    arm,
    picks,
    costUsd,
    failure,
    candidates: shown,
    outcome: pointerOutcome({ candidates: shown, picks: picks.length, failure }),
    projectPicks,
  });
  try {
    return await withGateSlot(async () => {
      const cwd = gateCwd();
      // Beside the vault-note judge rather than after it: the facts need no
      // search, and the run waits on the slower of the two, not their sum. A
      // fact judge that fails costs the run its facts and nothing else.
      const facts = o.project ? projectFacts(o.project.note.sectionBodies) : [];
      const factJob =
        facts.length === 0
          ? Promise.resolve()
          : askGate(PROJECT_FACTS_SYSTEM, renderFactsPrompt(o.task, facts), PROJECT_FACTS_SCHEMA, cwd)
              .then((r) => {
                costUsd += r.costUsd;
                projectPicks = readFactsVerdict(r.output, facts);
              })
              .catch(() => undefined);
      const pointer = await pointerWithin(cwd).catch((err: unknown) =>
        answer([], err instanceof Error ? err.message : String(err)),
      );
      await factJob;
      // Read after both calls: the facts and the cost of both land here.
      return { ...pointer, costUsd, projectPicks };
    });
  } catch (err) {
    return answer([], err instanceof Error ? err.message : String(err));
  }

  async function pointerWithin(cwd: string): Promise<VaultPointer> {
    // Through the app's own cached reader of the vault, the one behind the
    // Knowledge page: on a warm cache this is a stat walk, and a note still
    // being downloaded from iCloud simply carries no tags yet.
    const topics = vaultTopics([...knowledgeIndex(o.vaultRoot).notes.values()].map((n) => n.tags));
    const asked = await askGate(querySystem(topics), gateTask(o.task), QUERY_SCHEMA, cwd);
    costUsd += asked.costUsd;
    const written = (asked.output as { queries?: unknown })?.queries;
    const queries = [
      ...o.taskTitles.slice(0, MAX_TITLE_QUERIES),
      ...(Array.isArray(written) ? written.filter((q): q is string => typeof q === "string").slice(0, 3) : []),
    ]
      .map((q) => oneLine(q, 200))
      .filter((q) => q !== "");
    if (queries.length === 0) return answer([], "no query could be written for this task");

    const lists: Array<Awaited<ReturnType<typeof searchVault>>> = [];
    for (let at = 0; at < queries.length; at += SEARCH_PARALLEL) {
      const round = queries.slice(at, at + SEARCH_PARALLEL);
      lists.push(...(await Promise.all(round.map((q) => searchVault(o.searchScript, o.vaultRoot, q)))));
    }
    const candidates = [
      ...mergeCandidates(lists).flatMap((hit) => {
        // The project note reaches the run as picked facts, never whole.
        if (o.project && hit.path === o.project.note.path) return [];
        const shape = noteShape(o.vaultRoot, hit.path);
        return shape ? [{ ...hit, ...shape }] : [];
      }),
    ];
    shown = candidates.map((c) => c.path);
    if (candidates.length === 0) return answer([], null);

    const judged = await askGate(JUDGE_SYSTEM, renderJudgePrompt(o.task, candidates), JUDGE_SCHEMA, cwd);
    costUsd += judged.costUsd;
    return answer(readJudgeVerdict(judged.output, candidates), null);
  }
}
