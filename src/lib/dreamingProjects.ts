import fs from "node:fs";
import path from "node:path";

import { CLAUDE_CONFIG_DIR } from "./config";
import { db } from "./db";
import { landedRunPaths } from "./diff";
import { MAX_RUN_PROMPT_BYTES, TERMINAL_STATUSES, type RunRow } from "./orchestrator";
import { createTask, getTask } from "./tasks";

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
 *
 * ## The board beside the reports
 *
 * Tasks closed on the board are shown too, on the same terms and with their own
 * key, because a task carries what a report often does not: why the work was
 * asked for, the notes left on it, and the earlier tasks it names. The board is
 * also never swept, where a run's events go after thirty days. A task that
 * names an earlier one is shown that task beside it, because the writer cannot
 * query the board, and a task whose text says it undid an earlier fix is what
 * the note's `## Keeps breaking` section is for. When the writer reports one,
 * `fileRegressionTasks` checks from the landed commits whether either fix
 * changed a test file and files a task for a test where neither did.
 */

/** How far back a night looks for runs it has not read. Also the most a run waits to be read. */
export const LOOKBACK_DAYS = 7;

/** Runs a night shows the writer for one repository. */
export const RUNS_PER_REPOSITORY = 20;

/** Closed tasks a night shows the writer for one repository. */
export const TASKS_PER_REPOSITORY = 30;

/**
 * How much of a run's task and of its final report the writer is shown.
 *
 * The report was 1,200 on the first night, and the writer went past it to read
 * the runs' own transcripts wherever a report was cut, which costs more than a
 * longer excerpt and reaches beyond what it was handed. 3,000 holds most of a
 * report's findings; twenty runs at that are about 17,000 tokens a repository.
 */
const TASK_CHARS = 400;
const REPORT_CHARS = 3_000;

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

/** An earlier task a closed task names by its id. */
export interface CitedTask {
  taskId: string;
  title: string;
  status: string;
  closedAt: number | null;
}

/** One task closed on the board, as the writer is shown it. */
export interface ProjectTask {
  taskId: string;
  /** The folder the task was filed against, as an absolute path. */
  folder: string;
  title: string;
  body: string;
  status: string;
  closedAt: number;
  /** Its last notes, oldest first. */
  notes: string[];
  /** The runs started for it or that completed it. */
  runIds: string[];
  /** Earlier tasks its title, text or notes name by id. */
  cites: CitedTask[];
}

/** One repository's runs and closed tasks for one night. */
export interface ProjectBatch {
  /** The repository's folder name, which is what its project note's `repo:` field holds. */
  name: string;
  runs: ProjectRun[];
  tasks: ProjectTask[];
  /**
   * The repository's Claude Code auto-memory directory, where one exists:
   * runs stopped loading it (`settings.runAutoMemory`), so what it holds
   * reaches them only once it is folded into the project note.
   */
  memoryDir?: string | null;
}

/**
 * The Claude Code auto-memory directory of a repository, by the CLI's rule:
 * the repository's path with every character outside [A-Za-z0-9] made a dash,
 * under `projects/` in its config directory. Null where it does not exist or
 * holds no memory files.
 */
export function memoryDirOf(repository: string, configDir: string = CLAUDE_CONFIG_DIR): string | null {
  const dir = path.join(configDir, "projects", repository.replace(/\/+$/, "").replace(/[^A-Za-z0-9]/g, "-"), "memory");
  try {
    return fs.readdirSync(dir).some((f) => f.endsWith(".md")) ? dir : null;
  } catch {
    return null;
  }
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
    .map(([name, list]) => ({ name, runs: list, tasks: [] as ProjectTask[] }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * `batches` with each repository's unread closed tasks added, newest close
 * first and capped, on `groupProjectRuns`' rules: grouped by the folder's name,
 * and the vault's own tasks left out. A repository with closed tasks and no
 * unread run gets a batch of its own.
 */
export function withProjectTasks(
  batches: readonly ProjectBatch[],
  tasks: readonly ProjectTask[],
  o: { learned: ReadonlySet<string>; vaultRoot: string | null; perRepository?: number },
): ProjectBatch[] {
  const perRepository = o.perRepository ?? TASKS_PER_REPOSITORY;
  const byName = new Map(batches.map((b) => [b.name, { ...b, tasks: [...b.tasks] }]));
  for (const task of [...tasks].sort((a, b) => b.closedAt - a.closedAt)) {
    if (o.learned.has(task.taskId)) continue;
    if (o.vaultRoot !== null && insideOrEqual(o.vaultRoot, task.folder)) continue;
    const name = path.posix.basename(task.folder.replace(/\/+$/, ""));
    if (name === "") continue;
    const batch = byName.get(name) ?? { name, runs: [], tasks: [] };
    if (batch.tasks.length < perRepository) batch.tasks.push(task);
    byName.set(name, batch);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The tasks of `ids` that `text` names, by a full id or the eight-character
 * prefix runs and people write, other than `selfId`.
 *
 * A prefix that matches two tasks names neither: shown the wrong earlier task,
 * the writer would record a regression of something that never broke. A
 * commit's short hash can collide with a task's prefix, but at a few thousand
 * tasks against 2^32 prefixes that is not a rate worth a rule.
 */
export function citedTaskIds(text: string, selfId: string, ids: readonly string[]): string[] {
  const found = new Set<string>();
  const pattern = /\b[0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\b/g;
  for (const match of text.toLowerCase().matchAll(pattern)) {
    const named = ids.filter((id) => id.startsWith(match[0]));
    if (named.length === 1 && named[0] !== selfId) found.add(named[0]);
  }
  return [...found];
}

/**
 * `batches` cut until `render` of them fits `max` UTF-8 bytes: the oldest run or
 * task of the repository holding the most is dropped first, one at a time, so
 * every repository keeps its newest work. What is dropped is not shown, so not
 * claimed, and a later night reads it while it is inside the look-back.
 *
 * Measured in bytes, not characters, because that is the unit the bound is kept
 * in on both ends: the night's prompt reaches the CLI as one argument and Linux
 * refuses any single argument over 128 KiB (`MAX_ARG_STRLEN`) with `E2BIG`
 * before the CLI starts — the night of 2026-11-09 built 172,508 characters and
 * failed in nine seconds, having written nothing — and `createRun` refuses a
 * task over `MAX_RUN_PROMPT_BYTES` bytes. Counting characters here left a night
 * of multi-byte notes fitting this and being refused there, recorded as a
 * refused night with the size sentence where it used to start.
 */
export function fitBatches(
  batches: readonly ProjectBatch[],
  render: (batches: readonly ProjectBatch[]) => string,
  max: number = MAX_RUN_PROMPT_BYTES,
): ProjectBatch[] {
  let fitted = batches.map((b) => ({ ...b, runs: [...b.runs], tasks: [...b.tasks] }));
  while (fitted.length > 0 && Buffer.byteLength(render(fitted), "utf8") > max) {
    const largest = fitted.reduce((a, b) => (b.runs.length + b.tasks.length > a.runs.length + a.tasks.length ? b : a));
    if (largest.runs.length + largest.tasks.length === 0) break;
    // Runs and tasks are held newest first; the last of the longer list goes.
    if (largest.runs.length >= largest.tasks.length) largest.runs.pop();
    else largest.tasks.pop();
    fitted = fitted.filter((b) => b.runs.length + b.tasks.length > 0);
  }
  return fitted;
}

/**
 * Tasks closed within the look-back on a folder, with their last two notes,
 * their runs and the earlier tasks they name. `learned` is filtered by
 * `withProjectTasks`, so the query does not need the ledger.
 */
export function closedProjectTasks(now: number): ProjectTask[] {
  const since = now - LOOKBACK_DAYS * 86_400_000;
  const all = db().prepare("SELECT id, title, status, closed_at, created_at FROM tasks").all() as {
    id: string;
    title: string;
    status: string;
    closed_at: number | null;
    created_at: number;
  }[];
  const byId = new Map(all.map((t) => [t.id, t]));
  const ids = all.map((t) => t.id);
  const closed = db()
    .prepare(
      `SELECT id, title, body, status, folder, closed_at, created_at, completed_by_run_id
         FROM tasks
        WHERE status IN ('done', 'dropped') AND closed_at >= ? AND folder IS NOT NULL`,
    )
    .all(since) as Record<string, unknown>[];
  const notesOf = db().prepare(
    "SELECT body FROM task_comments WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 2",
  );
  const runsOf = db().prepare("SELECT run_id FROM run_tasks WHERE task_id = ? ORDER BY position");
  return closed.map((t) => {
    const id = String(t.id);
    const notes = (notesOf.all(id) as { body: string }[]).map((n) => n.body).reverse();
    const runIds = [
      ...new Set([
        ...(runsOf.all(id) as { run_id: string }[]).map((r) => r.run_id),
        ...(t.completed_by_run_id ? [String(t.completed_by_run_id)] : []),
      ]),
    ];
    const createdAt = Number(t.created_at);
    const cites = citedTaskIds([t.title, t.body, ...notes].join("\n"), id, ids)
      .map((cited) => byId.get(cited)!)
      // Only an earlier task can be one this task undid.
      .filter((c) => c.created_at < createdAt)
      .map((c) => ({ taskId: c.id, title: c.title, status: c.status, closedAt: c.closed_at }));
    return {
      taskId: id,
      folder: String(t.folder),
      title: String(t.title),
      body: String(t.body ?? ""),
      status: String(t.status),
      closedAt: Number(t.closed_at),
      notes,
      runIds,
      cites,
    };
  });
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

/** One closed task as the writer is shown it, with the earlier tasks it names. */
function renderTask(task: ProjectTask): string {
  const day = (at: number | null) => (at === null ? "not closed" : `closed ${new Date(at).toISOString().slice(0, 10)}`);
  const runs = task.runIds.length > 0 ? `, runs ${task.runIds.map((id) => id.slice(0, 8)).join(" ")}` : "";
  return [
    `#### Task ${task.taskId.slice(0, 8)}: ${task.status}, ${day(task.closedAt)}${runs}`,
    "",
    `Title: ${excerpt(task.title, 300)}`,
    ...(task.body.trim() ? ["", "Text:", "```", excerpt(task.body, TASK_CHARS), "```"] : []),
    ...(task.notes.length > 0 ? ["", "Last notes:", "```", task.notes.map((n) => excerpt(n, 500)).join("\n---\n"), "```"] : []),
    ...task.cites.map(
      (c) => `Names earlier task ${c.taskId.slice(0, 8)} (${c.status}, ${day(c.closedAt)}): ${excerpt(c.title, 200)}`,
    ),
  ].join("\n");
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
 * Beside those, the `REGRESSION` line's exact form, because
 * `fileRegressionTasks` files a board task from it, and the sentence that a
 * citation alone is not one, because most citations are not.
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
      const tasks = batch.tasks.map(renderTask).join("\n\n");
      const counts = [
        `${batch.runs.length} run${batch.runs.length === 1 ? "" : "s"}`,
        `${batch.tasks.length} closed task${batch.tasks.length === 1 ? "" : "s"}`,
      ].join(", ");
      const memory = batch.memoryDir
        ? [
            "",
            `This repository's Claude Code memory directory is \`${batch.memoryDir}\`. Runs no longer load it, so read its files, and fold into the note what a run here would still need and the note does not already say, citing the memory file it came from. Leave out what the repository's own docs now say.`,
          ]
        : [];
      return [`### ${batch.name} (${counts})`, ...memory, ...(runs ? ["", runs] : []), ...(tasks ? ["", tasks] : [])].join("\n");
    })
    .join("\n\n");

  return [
    `## Projects`,
    ``,
    `Below, grouped by repository, are work runs that finished in this install up to`,
    `the night of ${night} and that no earlier night has read, each with its task as`,
    `it was given, how it ended and its own final report, and the tasks closed on`,
    `this install's board in the same days, each with its text, its last notes and`,
    `the earlier tasks it names. The point is that a run starting in that`,
    `repository later knows what this work had to find out.`,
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
    `is marked \`Superseded\` rather than deleted or reworded.`,
    ``,
    `Every run in the repository is shown the note's \`> [!abstract]\` callout, so`,
    `keep it to **two sentences at most**, about what stays true of the repository:`,
    `what it is, how its work is checked, and the trap a run there most needs to`,
    `know. Not what the latest runs happened to work on, which is stale within days.`,
    `When you rewrite it, keep the previous one beneath it as §8 says.`,
    ``,
    `A run's report is what that run **said** it did and found; nothing has checked`,
    `it. Attribute what you take from one to its run id, say when a claim rests on a`,
    `single run, prefer what several runs agree on, and keep \`confidence\` at what`,
    `that supports. If a repository's runs taught nothing a later run could use,`,
    `write nothing for it.`,
    ``,
    `Some tasks name an earlier task by id, and that task is shown beside them.`,
    `Where a task's own text says it undid, reintroduced or regressed what the`,
    `earlier task fixed, record it in the note's \`## Keeps breaking\` section: what`,
    `broke, where, and both task ids. That section is the list of fragile spots a`,
    `run should know before it touches them. A citation alone is not a regression;`,
    `most tasks name others for other reasons. For each regression you record, also`,
    `end your final message with one line, exactly:`,
    ``,
    `REGRESSION <task id> undoes <earlier task id>`,
    ``,
    `with the 8-character ids as shown. This app then checks whether either fix`,
    `changed a test file and files a board task for a regression test where neither`,
    `did, so write the line only for a regression the task's text states.`,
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

/* ------------------------------------------------------------------ */
/*               A test for a fix that was undone                      */
/* ------------------------------------------------------------------ */

/** One `REGRESSION <task> undoes <earlier>` line a night's writer reported, ids as written. */
export interface RegressionLine {
  task: string;
  earlier: string;
}

/**
 * The `REGRESSION` lines of a night's report, tolerant of the bullet or
 * backticks a model adds, as `scanNoteLines` is. Anything else on the line is
 * a different sentence and is dropped rather than guessed at, because a line
 * read wrongly files a task on somebody's board.
 */
export function parseRegressionLines(report: string): RegressionLine[] {
  const lines: RegressionLine[] = [];
  for (const raw of report.split("\n")) {
    const line = raw.trim().replace(/^[-*]\s*/, "").replace(/`/g, "");
    const m = /^REGRESSION\s+([0-9a-f-]{8,36})\s+undoes\s+([0-9a-f-]{8,36})\s*$/i.exec(line);
    if (m) lines.push({ task: m[1].toLowerCase(), earlier: m[2].toLowerCase() });
  }
  return lines;
}

/** Whether a changed path is a test, by the layouts of the repositories this app works on. */
export function isTestPath(p: string): boolean {
  const lower = p.toLowerCase();
  return (
    /(^|\/)(tests?|__tests__|specs?)\//.test(lower) ||
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(lower) ||
    /_test\.(go|py|rs|rb)$/.test(lower) ||
    /(^|\/)test_[^/]+\.py$/.test(lower) ||
    /tests?\.swift$/.test(lower)
  );
}

export type RegressionVerdict = "tested" | "untested" | "unknown";

/**
 * Whether a regression gets a task for a test.
 *
 * Either fix having changed a test file files nothing: the earlier one shipped
 * with a test, or the second one added one. Both having changed none is the
 * case the task is for. Anything unread files nothing too, because a task
 * filed on a guess is work a loop on that board may start and pay for.
 */
export function regressionVerdict(fix: { task: boolean | null; earlier: boolean | null }): RegressionVerdict {
  if (fix.task === true || fix.earlier === true) return "tested";
  if (fix.task === false && fix.earlier === false) return "untested";
  return "unknown";
}

/**
 * Whether the landed work of a task's runs changed a test file, or null where
 * none of it can be read: a run that never landed, or commits that are gone.
 */
export async function taskFixChangedTests(taskId: string): Promise<boolean | null> {
  const runs = db()
    .prepare(
      `SELECT repo_root, worktree_base, landed_tip, landed_commit FROM runs
        WHERE landed_commit IS NOT NULL
          AND (id IN (SELECT run_id FROM run_tasks WHERE task_id = ?)
               OR id = (SELECT completed_by_run_id FROM tasks WHERE id = ?))`,
    )
    .all(taskId, taskId) as Pick<RunRow, "repo_root" | "worktree_base" | "landed_tip" | "landed_commit">[];
  let read = false;
  for (const run of runs) {
    const paths = await landedRunPaths(run);
    if (paths === null) continue;
    read = true;
    if (paths.some(isTestPath)) return true;
  }
  return read ? false : null;
}

/** The one task `token` names by full id or prefix, or null where it names none or several. */
function taskNamed(ids: readonly string[], token: string): string | null {
  const named = ids.filter((id) => id.startsWith(token));
  return named.length === 1 ? named[0] : null;
}

/**
 * File a board task for a regression test wherever a finished night reported
 * a regression and neither fix changed a test file. Returns how many it filed.
 *
 * Each regression is decided once, keyed on the task that says it undid the
 * earlier fix, and the decision is recorded whatever it was, so an unknown is
 * not asked again every minute. Only a night whose run completed is read: a
 * stopped night is the operator's veto here as it is for its branch. The task
 * is filed as a run's, the night's, under the regression task, on the
 * regression task's folder, because that is the board a run there reads.
 * Recorded and filed in one synchronous transaction after the checks, so a
 * second tick that reached the same line while the first awaited git files
 * nothing.
 */
export async function fileRegressionTasks(
  o: { now?: number; fixChangedTests?: (taskId: string) => Promise<boolean | null> } = {},
): Promise<number> {
  const now = o.now ?? Date.now();
  const check = o.fixChangedTests ?? taskFixChangedTests;
  const nights = db()
    .prepare(
      `SELECT id, origin_ref FROM runs
        WHERE origin_ref LIKE 'dreaming:%' AND status = 'completed' AND finished_at >= ?`,
    )
    .all(now - LOOKBACK_DAYS * 86_400_000) as { id: string; origin_ref: string }[];
  const lastReport = db().prepare(
    "SELECT payload FROM run_events WHERE run_id = ? AND kind = 'assistant' ORDER BY id DESC LIMIT 1",
  );
  const decided = db().prepare("SELECT 1 FROM dreaming_regressions WHERE task_id = ?");
  let ids: string[] | null = null;
  let filed = 0;
  for (const night of nights) {
    const event = lastReport.get(night.id) as { payload: string } | undefined;
    for (const line of event ? parseRegressionLines(reportText(event.payload)) : []) {
      ids ??= (db().prepare("SELECT id FROM tasks").all() as { id: string }[]).map((r) => r.id);
      const taskId = taskNamed(ids, line.task);
      const earlierId = taskNamed(ids, line.earlier);
      if (!taskId || !earlierId || taskId === earlierId || decided.get(taskId)) continue;
      const verdict = regressionVerdict({ task: await check(taskId), earlier: await check(earlierId) });
      if (recordRegression({ taskId, earlierId, nightRunId: night.id, night: night.origin_ref.slice("dreaming:".length), verdict, now })) {
        filed++;
      }
    }
  }
  return filed;
}

/** Record one decision and file its task if it is `untested`; true when a task was filed. */
function recordRegression(o: {
  taskId: string;
  earlierId: string;
  nightRunId: string;
  night: string;
  verdict: RegressionVerdict;
  now: number;
}): boolean {
  return db().transaction(() => {
    const claimed = db()
      .prepare(
        `INSERT OR IGNORE INTO dreaming_regressions
           (task_id, earlier_task_id, writer_run, outcome, filed_task_id, decided_at)
         VALUES (?, ?, ?, ?, NULL, ?)`,
      )
      .run(o.taskId, o.earlierId, o.nightRunId, o.verdict, o.now);
    if (claimed.changes === 0 || o.verdict !== "untested") return false;
    const task = getTask(o.taskId);
    const earlier = getTask(o.earlierId);
    if (!task || !earlier) return false;
    const filed = createTask({
      title: `Add a regression test for: ${oneLine(earlier.title, 160)}`,
      body: regressionTaskBody(task, earlier, o.night, o.nightRunId),
      priority: "normal",
      origin: "run",
      mountId: task.mountId,
      folder: task.folder,
      createdByRunId: o.nightRunId,
      parentTaskId: task.id,
      operatorOnly: false,
    });
    if (!filed.ok) {
      console.error(`[usagefoundry] dreaming could not file a regression test task: ${filed.error}`);
      return false;
    }
    db().prepare("UPDATE dreaming_regressions SET filed_task_id = ? WHERE task_id = ?").run(filed.task.id, o.taskId);
    return true;
  })();
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** The filed task's brief, which a future run reads with no other context. */
export function regressionTaskBody(
  task: { id: string; title: string },
  earlier: { id: string; title: string },
  night: string,
  nightRunId: string,
): string {
  const t = task.id.slice(0, 8);
  const e = earlier.id.slice(0, 8);
  return [
    `Task ${t} ("${oneLine(task.title, 200)}") says it undid what task ${e} ("${oneLine(earlier.title, 200)}") had fixed, and neither fix changed a test file: the landed commits of the runs behind ${e} and ${t} touch no path that looks like a test. Nothing stops the next change from undoing it again.`,
    ``,
    `Add a test that fails if ${e}'s fix is undone, and say in the test why it exists. Read both tasks first: the fix to protect is whatever ${t} restored.`,
    ``,
    `Filed by Dreaming's night of ${night} (run ${nightRunId.slice(0, 8)}) from that run's REGRESSION line. The regression is that run's reading of the two tasks, and "no test" is a match on file paths, so check both before working this.`,
  ].join("\n");
}

