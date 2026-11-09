import path from "node:path";

import { db } from "./db";
import { TERMINAL_STATUSES } from "./orchestrator";

/**
 * Dreaming's project pass: what the night's writer is shown about the work runs
 * that finished since the last night that read them, grouped by repository, so
 * it can grow each repository's project note in the vault.
 *
 * ## Why runs' own reports, and why not the error corpus
 *
 * The error half reads `is_error` results because they carry a deduplication
 * key (`halves-and-write-policy.md`); a successful run's transcript has none,
 * and widening that corpus would delete the key. This pass deduplicates on the
 * *run* instead: each run is shown to one night and claimed, so no report is
 * read twice, and what is already in the project note is the writer's to check
 * against, the way a person keeping notes would. What it reads is the one
 * place a run says what it found — its final report — beside the task it was
 * given and how it ended.
 *
 * ## What bounds it
 *
 * A repository's runs are shown newest first, at most `RUNS_PER_REPOSITORY` a
 * night, and only runs that finished within `LOOKBACK_DAYS`: on the busiest
 * repository here a hundred runs finish a day, and every run shown is part of
 * a prompt the writer re-reads on every turn. Runs the cap leaves out stay
 * unclaimed and age out of the window rather than queueing for ever — this is
 * learning, not accounting, and yesterday's runs are the ones a run starting
 * tomorrow most resembles.
 */

/** How far back a night looks for runs it has not read. Also the most a run waits to be read. */
export const LOOKBACK_DAYS = 7;

/** Runs a night shows the writer for one repository. */
export const RUNS_PER_REPOSITORY = 20;

/** How much of a run's task and of its final report the writer is shown. */
const TASK_CHARS = 400;
const REPORT_CHARS = 1_200;

/** One finished run, as the writer is shown it. */
export interface ProjectRun {
  runId: string;
  /** The repository the run's folder was in, as an absolute path. */
  repository: string;
  status: string;
  stopReason: string | null;
  needsReviewReason: string | null;
  landed: boolean;
  finishedAt: number;
  task: string;
  report: string;
}

/** One repository's runs for one night. */
export interface ProjectBatch {
  /** The repository's folder name, which is what its project note's `repo:` field holds. */
  name: string;
  runs: ProjectRun[];
}

/**
 * The night's batches: unread runs grouped by repository folder name, newest
 * first, capped per repository, and ordered by name.
 *
 * Grouped on the folder name rather than the path because the name is what the
 * note's `repo:` field holds and what `projectNotePaths` matches a run against,
 * so two checkouts of one repository at different paths grow one note. A run
 * in the vault's own repository is left out: the vault is where these notes
 * are written, not a project they are about.
 */
export function groupProjectRuns(
  runs: readonly ProjectRun[],
  o: { learned: ReadonlySet<string>; vaultRoot: string | null; perRepository?: number },
): ProjectBatch[] {
  const perRepository = o.perRepository ?? RUNS_PER_REPOSITORY;
  const byName = new Map<string, ProjectRun[]>();
  for (const run of [...runs].sort((a, b) => b.finishedAt - a.finishedAt)) {
    if (o.learned.has(run.runId)) continue;
    if (o.vaultRoot !== null && insideOrEqual(o.vaultRoot, run.repository)) continue;
    const name = path.posix.basename(run.repository.replace(/\/+$/, ""));
    if (name === "") continue;
    const list = byName.get(name) ?? [];
    if (list.length < perRepository) list.push(run);
    byName.set(name, list);
  }
  return [...byName]
    .map(([name, list]) => ({ name, runs: list }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Whether `vaultRoot` is `repository` or sits inside it, in which case the run worked on the vault. */
function insideOrEqual(vaultRoot: string, repository: string): boolean {
  const repo = repository.replace(/\/+$/, "");
  const vault = vaultRoot.replace(/\/+$/, "");
  return vault === repo || vault.startsWith(repo + "/");
}

/**
 * Runs that ended within the look-back and are not Dreaming's own, with their
 * last report, read from the database. `learned` is filtered by
 * `groupProjectRuns`, so the query does not need the ledger.
 */
export function finishedProjectRuns(now: number): ProjectRun[] {
  const since = now - LOOKBACK_DAYS * 86_400_000;
  const rows = db()
    .prepare(
      `SELECT id, COALESCE(folder_repo, repo_root) AS repository, status, stop_reason,
              needs_review_reason, landed_at, finished_at, prompt
         FROM runs
        WHERE finished_at >= ?
          AND status IN (${TERMINAL_STATUSES.map(() => "?").join(",")})
          AND COALESCE(folder_repo, repo_root) IS NOT NULL
          AND (origin_ref IS NULL OR origin_ref NOT LIKE 'dreaming:%')`,
    )
    .all(since, ...TERMINAL_STATUSES) as Record<string, unknown>[];
  const lastReport = db().prepare(
    "SELECT payload FROM run_events WHERE run_id = ? AND kind = 'assistant' ORDER BY id DESC LIMIT 1",
  );
  return rows.map((r) => {
    const event = lastReport.get(String(r.id)) as { payload: string } | undefined;
    return {
      runId: String(r.id),
      repository: String(r.repository),
      status: String(r.status),
      stopReason: (r.stop_reason as string | null) ?? null,
      needsReviewReason: (r.needs_review_reason as string | null) ?? null,
      landed: r.landed_at !== null && r.landed_at !== undefined,
      finishedAt: Number(r.finished_at),
      task: String(r.prompt ?? ""),
      report: event ? reportText(event.payload) : "",
    };
  });
}

function reportText(payload: string): string {
  try {
    const text = (JSON.parse(payload) as { text?: unknown }).text;
    return typeof text === "string" ? text : "";
  } catch {
    return "";
  }
}

/** A run-written text cut to `max` characters, said to be cut where it was. */
function excerpt(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)} [… cut at ${max} characters]`;
}

/**
 * The project half of a night's prompt.
 *
 * Pure and tested on `buildDreamingPrompt`'s grounds: the string is the only
 * enforcement this pass has. Five things it must always say. The `repo:`
 * field, exactly the name given, because that field is the only way a run
 * finds the note and a near-miss is a note no run is ever shown. Append, as
 * the vault's `CLAUDE.md` §8 says, never "in place". Keep the note in topic
 * sections, because a run is shown the second-level headings and reads one
 * section. A report is what a run said, not what is true, so it is attributed.
 * And leave out what the repository's own docs say, because every run there
 * reads those already, which is the redundancy TokenEconomizer's manual had.
 */
export function buildProjectSection(batches: readonly ProjectBatch[], night: string): string {
  const repositories = batches
    .map((batch) => {
      const runs = batch.runs
        .map((run) => {
          const ended = [
            run.status,
            ...(run.stopReason ? [run.stopReason] : []),
            ...(run.landed ? ["landed"] : []),
          ].join(", ");
          return [
            `#### Run ${run.runId.slice(0, 8)}: ${ended}, finished ${new Date(run.finishedAt).toISOString().slice(0, 10)}`,
            "",
            "Task:",
            "```",
            excerpt(run.task, TASK_CHARS),
            "```",
            ...(run.needsReviewReason ? ["", `Sent for review because: ${excerpt(run.needsReviewReason, 300)}`] : []),
            "",
            "Final report:",
            "```",
            run.report.trim() ? excerpt(run.report, REPORT_CHARS) : "(the run left no report)",
            "```",
          ].join("\n");
        })
        .join("\n\n");
      return [`### ${batch.name} (${batch.runs.length} run${batch.runs.length === 1 ? "" : "s"})`, "", runs].join("\n");
    })
    .join("\n\n");

  return [
    `## Projects`,
    ``,
    `Below, grouped by repository, are work runs that finished in this install up to`,
    `the night of ${night} and that no earlier night has read: each run's task as it`,
    `was given, how it ended, and its own final report. The point is that a run`,
    `starting in that repository later knows what these runs had to find out.`,
    ``,
    `For each repository, find its project note: the note whose frontmatter has`,
    `\`type: project\` and \`repo:\` set to the repository's name as given in its`,
    `heading below. Search for \`repo: <name>\`. If there is none, create`,
    `\`1 Projects/<name>/<name>.md\`, a project note by the conventions you read,`,
    `with \`repo: <name>\` in its frontmatter, and add one line for it to`,
    `\`1 Projects/Projects MOC.md\`. **The \`repo:\` field must be exactly the name`,
    `given here**: it is the only way a run in that repository finds the note, and a`,
    `note it does not match is a note no run is ever shown.`,
    ``,
    `What goes in is what a run in that repository would do differently or faster`,
    `for knowing it: commands that work and ones that do not, traps and how they`,
    `were got round, decisions and the reasons given for them, where things live,`,
    `and review findings that recur. What stays out: a log of what each run did,`,
    `and anything the repository's own \`CLAUDE.md\` or docs already say, because`,
    `every run there reads those before it starts.`,
    ``,
    `Keep the note organised by topic under second-level headings (for example`,
    `\`## Build and test\`, \`## Traps\`, \`## Decisions\`, \`## Where things are\`):`,
    `a run is shown those headings and reads only the section it needs. Grow an`,
    `existing note by appending, as \`CLAUDE.md\` §8 says ("Append, do not restate"):`,
    `a dated line inside the relevant section, and a claim the new reports overturn`,
    `is marked \`Superseded\` rather than deleted or reworded. Keep the`,
    `\`> [!abstract]\` callout a true summary of what a run there most needs to know,`,
    `because runs are shown it; when you rewrite it, keep the previous one beneath`,
    `it as §8 says.`,
    ``,
    `A run's report is what that run **said** it did and found; nothing has checked`,
    `it. Attribute what you take from one to its run id, say when a claim rests on a`,
    `single run, prefer what several runs agree on, and keep \`confidence\` at what`,
    `that supports. If a repository's runs taught nothing a later run could use,`,
    `write nothing for it.`,
    ``,
    `When you are done, regenerate the vault's index if its conventions ask you to,`,
    `and end your final message with one line for each repository whose note you`,
    `wrote, exactly:`,
    ``,
    `PROJECT <name> created <path relative to this directory>`,
    ``,
    `or, when you added to a note that already existed:`,
    ``,
    `PROJECT <name> edited <path relative to this directory>`,
    ``,
    `## The repositories`,
    ``,
    repositories,
  ].join("\n");
}
