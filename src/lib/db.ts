import fs from "node:fs";
import Database from "better-sqlite3";
import { DATA_DIR, DB_PATH } from "./config";
// Types only, and it has to stay that way: `ops.ts` imports this module, so a
// value import here would be a cycle between the schema and the thing that
// reports on it.
import type { OpsFields, OpsLevel } from "./ops";
// Types only, and for a sharper reason: `sandbox.ts` is on `privsep.ts`'s
// import path and so on `git.ts`'s, and a value import here is the cycle that
// left `serverLock.ts`'s constants `NaN`.
import type { SandboxFailureReading, SandboxRefusal } from "./sandbox";
// Types only: `mcpStatus.ts` is client-safe and has no reason to reach here.
import type { CycleInit } from "./mcpStatus";
import { heldByAnotherProcess } from "./serverLock";
// A value import, and safe to be one: `modelCatalogue.ts` imports only
// `pricing.ts`, which imports nothing at all. `settings.ts` imports both this
// module and that one, so the seed has to live where neither can reach back.
import {
  adoptModelIds,
  defaultCatalogueWith,
  discoveredEntriesOf,
  mergeSeededModels,
  MODEL_DISCOVERY_KEY,
  type ModelCatalogueEntry,
} from "./modelCatalogue";

/**
 * SQLite persistence. Single-writer, single-process — matching the fact that
 * this ships as one container serving one operator.
 *
 * The single-process part is now load-bearing rather than incidental: the
 * folder claim that keeps two agents out of one directory is a synchronous
 * check-then-insert in `createRun`, which is only atomic because one Node
 * event-loop turn runs to completion. Running two app processes against this
 * file would silently allow the collision the claim exists to prevent.
 */

const globalDb = globalThis as unknown as { __ufDb?: Database.Database };

/**
 * Written once and used twice — by `migrate()` and by the rebuild below, which
 * exists because `template_id` was NOT NULL before a proposal could go without
 * a template. Two copies of a CREATE statement drift, and the copy that drifts
 * is the one only an upgraded install ever runs.
 */
const CHAT_PROPOSALS_TABLE = `
    CREATE TABLE IF NOT EXISTS chat_proposals (
      id          TEXT PRIMARY KEY,
      chat_id     TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
      created_at  INTEGER NOT NULL,
      -- The template supplying every guard, or null for the untemplated guard
      -- set in settings. Not a foreign key: a template deleted between proposal
      -- and approval must fail the approval with a sentence, not vanish the row
      -- the operator is looking at.
      template_id TEXT,
      title       TEXT NOT NULL,
      task        TEXT NOT NULL,
      -- The prompt the task is appended to, when the chat wrote one for this
      -- run rather than taking the template's. Prompt text only: it is the half
      -- of a run a model may write, which is exactly what guards are not.
      prompt_override TEXT,
      -- Null means "whatever the template says". The empty string is a real
      -- answer here as it is on a template — the mount root.
      mount_id    TEXT,
      folder      TEXT,
      -- 'pending' | 'approved' | 'rejected' | 'failed' | 'superseded'
      status      TEXT NOT NULL DEFAULT 'pending',
      run_id      TEXT,
      decided_at  INTEGER,
      error       TEXT
    );`;

/**
 * What this build's `migrate()` produces, written to `PRAGMA user_version`.
 *
 * Not a migration framework and deliberately not one — every `addColumn` call
 * stays idempotent by reading the live schema, which is the correct check
 * for an additive change and which a version number could not replace without
 * one number per column. What this records is the two states reading the schema
 * cannot tell you: that a *rebuild* has completed, and that the file was last
 * written by a build newer than this one. Bump it whenever a migration is
 * something other than an added column or an `IF NOT EXISTS`.
 *
 * 1 is the first version. Everything shipped before it reads 0, which is also
 * what a brand-new file reads — the two are indistinguishable and it does not
 * matter, since `migrate()` is idempotent either way.
 */
export const SCHEMA_VERSION = 1;

export type SchemaVerdict = "unversioned" | "current" | "upgrade" | "downgrade";

/**
 * What the file's own version says about the build that is opening it.
 *
 * Pure, because the interesting case cannot be produced by running this build:
 * a `downgrade` is a rollback to an older image after a failed deploy, and what
 * it costs is that `migrate()` is about to run against a schema it does not
 * know. It is reported rather than refused — an older build's migrate is
 * additive and its rebuild guard is a live-schema read, so it leaves a newer
 * file alone — but a state nothing can name is a state nobody debugs.
 */
export function schemaVerdict(file: number, code: number): SchemaVerdict {
  if (file === 0) return "unversioned";
  if (file === code) return "current";
  return file < code ? "upgrade" : "downgrade";
}

/**
 * May this process write the schema?
 *
 * `open()` runs on the first `db()` call in *any* process, which is how a
 * second server — an agent's `next dev` against its own worktree, pointed at
 * the live database by an inherited `DATA_DIR` — was entitled to rebuild a
 * table under the server that owns it. `serverLock.ts` already answers who owns
 * the directory; this is the same claim gating the one write that is not
 * additive.
 *
 * The empty-file exception is what keeps that from being a new failure. A
 * process that owns nothing and finds no schema has nothing to destroy, and
 * refusing there would leave it with a database that has no tables and every
 * query throwing until a restart. The hazard is a rebuild against *existing
 * data*, and an empty file has none.
 */
function shouldMigrate(db: Database.Database): boolean {
  if (!heldByAnotherProcess()) return true;
  if (!tableExists(db, "settings")) return true;
  console.warn(
    `[usagefoundry] Another server process holds ${DATA_DIR}. Leaving the ` +
      "schema exactly as it is — migrations belong to the process that owns " +
      "this directory.",
  );
  return false;
}

function open(): Database.Database {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const db = new Database(DB_PATH);
  // WAL keeps the dashboard's frequent reads from blocking on run writes.
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  if (shouldMigrate(db)) migrate(db);
  return db;
}

/** How many `ops_events` rows are kept. Boot-frequency writes, so generous. */
const OPS_EVENT_RETENTION = 500;

/**
 * Append one `ops_events` row on a connection that is already open, and trim.
 *
 * Takes the handle rather than calling `db()` because `migrate()` is one of the
 * two callers: `db()` assigns `__ufDb` only once `open()` has *returned*, so a
 * write from inside the migration it is reporting on re-enters `open()`, opens
 * a second connection, migrates again and recurses until the stack runs out.
 * `recordOpsEvent` in `ops.ts` is the ordinary entry point and passes `db()`.
 *
 * Throws rather than swallowing. Both callers swallow, and each has its own
 * reason to.
 */
export function appendOpsEvent(
  handle: Database.Database,
  level: OpsLevel,
  event: string,
  detail: OpsFields,
): void {
  handle
    .prepare("INSERT INTO ops_events (ts, level, event, detail) VALUES (?, ?, ?, ?)")
    .run(Date.now(), level, event, JSON.stringify(detail));
  handle
    .prepare(
      "DELETE FROM ops_events WHERE id <= (SELECT MAX(id) FROM ops_events) - ?",
    )
    .run(OPS_EVENT_RETENTION);
}

/** One thing `migrate()` found wrong with the file it had just opened. */
export interface SchemaFault {
  at: number;
  level: OpsLevel;
  /** Primitives only, as `OpsFields` requires. `finding` names which one. */
  detail: OpsFields;
}

/** The one `ops_events` name every migration finding is written under. */
const SCHEMA_FAULT_EVENT = "schema.fault";

/**
 * What *this process's* migration found, beside the durable rows rather than
 * instead of them.
 *
 * The rows are the archive, and they are the point: a container's stdout is a
 * scrollback buffer that the restart destroys, and the restart is exactly when
 * an operator comes looking. But a monitor built on the archive would go red at
 * the first fault and stay red until five hundred later events pushed it out —
 * `restartClosedOutstanding` in `status.ts` is the same trap, written up. This
 * list is what `/api/status` reads instead: it is empty on a boot that found
 * nothing, so it de-latches on the only event that can clear one of these,
 * which is a boot.
 *
 * On `globalThis` for the reason every long-lived singleton here is, and under
 * its own key because `??=` would keep a pre-upgrade value of a different shape.
 */
const schemaFaults = ((
  globalThis as unknown as { __ufSchemaFaults?: SchemaFault[] }
).__ufSchemaFaults ??= []);

/** What the migration in this process found wrong, oldest first. */
export function schemaFaultsThisBoot(): SchemaFault[] {
  return schemaFaults;
}

/**
 * Report something wrong with the database `migrate()` has just opened: on
 * stdout, where all of it used to go and stop, and in `ops_events`, which a
 * restart does not erase.
 *
 * One event name for every finding rather than one each, because they answer a
 * single question — what did this boot find wrong with the file — and the
 * status endpoint reads them with the same single-name query `boot.reconciled`
 * already uses. `detail.finding` says which.
 *
 * **Never fatal, and it must not become fatal.** Reporting rather than refusing
 * is the decision `recoverStrandedProposals` and `reportOrphanTables` each
 * argue for in their own docblock; a report that could abort the boot would
 * quietly invert it.
 */
function noteSchemaFault(
  db: Database.Database,
  level: OpsLevel,
  message: string,
  detail: OpsFields,
): void {
  if (level === "error") console.error(message);
  else console.warn(message);
  schemaFaults.push({ at: Date.now(), level, detail });
  try {
    appendOpsEvent(db, level, SCHEMA_FAULT_EVENT, detail);
  } catch {
    // The same swallow `recordOpsEvent` makes and for the same reason: a
    // database that cannot take the row is the condition the line just printed
    // describes, and a boot must not die reporting on itself.
  }
}

function migrate(db: Database.Database) {
  // A second migration in one process is a second boot — the tests reopen, and
  // `next dev` can — so what the last one found is not what this one found.
  schemaFaults.length = 0;

  // Things that happened to the *server* rather than to a run.
  //
  // `run_events` is per run and cascades with it, so the one moment there is
  // nothing to attach to is the moment worth recording: a restart that closed
  // out every run it found. That was one `console.warn` into a stream nobody
  // tails — twenty-five runs terminated, each needing a manual reopen, reported
  // once and then unanswerable. This is where it is kept so a page can say it.
  //
  // `detail` is JSON and holds counts, never prose about a folder or a prompt:
  // the status endpoint is read by a monitor, and rows here are what it reads.
  //
  // **First in this function, which is load-bearing rather than tidy.** Every
  // fault below is written here as well as to stdout, and the first of them —
  // the downgrade — is found before this file has any other table at all.
  db.exec(`
    CREATE TABLE IF NOT EXISTS ops_events (
      id     INTEGER PRIMARY KEY AUTOINCREMENT,
      ts     INTEGER NOT NULL,
      level  TEXT NOT NULL,
      event  TEXT NOT NULL,
      detail TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ops_events_event ON ops_events(event, ts);
  `);

  const found = Number(db.pragma("user_version", { simple: true }));
  if (schemaVerdict(found, SCHEMA_VERSION) === "downgrade") {
    noteSchemaFault(
      db,
      "error",
      `[usagefoundry] This database was written by a newer build (schema ` +
        `${found}; this build knows ${SCHEMA_VERSION}). Migrating anyway — ` +
        `every step below is additive or guarded by the live schema — but a ` +
        `rollback has no defined behaviour here and anything the newer build ` +
        `added is invisible to this one.`,
      {
        finding: "downgrade",
        fileVersion: found,
        buildVersion: SCHEMA_VERSION,
      },
    );
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS runs (
      id             TEXT PRIMARY KEY,
      folder         TEXT NOT NULL,
      prompt         TEXT NOT NULL,
      model          TEXT,
      status         TEXT NOT NULL,
      budget         TEXT NOT NULL,
      baseline       TEXT,
      -- 0 means "no cap". SQLite cannot drop NOT NULL without rebuilding the
      -- table and there is no migration framework here, so the sentinel is the
      -- cheaper of the two evils. 0 was previously unreachable — normalizePolicy
      -- floored at 1 — and this column is only a denormalised copy for the list
      -- view; the budget blob stays the source of truth. Every reader goes
      -- through fmtCycles() in format.ts rather than open-coding the check.
      max_iterations INTEGER NOT NULL DEFAULT 1,
      iterations     INTEGER NOT NULL DEFAULT 0,
      created_at     INTEGER NOT NULL,
      started_at     INTEGER,
      finished_at    INTEGER,
      stop_reason    TEXT,
      exit_code      INTEGER,
      spent_usd      REAL NOT NULL DEFAULT 0,
      spent_tokens   INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS run_events (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id  TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      ts      INTEGER NOT NULL,
      kind    TEXT NOT NULL,
      payload TEXT NOT NULL
    );

    -- First-party per-request telemetry, pushed by Claude Code over OTLP.
    --
    -- A third source, kept apart from the other two exactly as they are kept
    -- apart from each other: it never feeds buildSnapshot() or evaluateBudget()
    -- and is never summed with transcript-derived figures. request_id is the
    -- Anthropic request id and the natural primary key — OTLP delivery is
    -- at-least-once, so a retried batch must land as a no-op rather than
    -- double-count.
    --
    -- Note what is absent: the payload also carries user.email,
    -- user.account_uuid and organization.id. None of it is stored. This table
    -- holds cost and token facts about runs, not an identity record.
    CREATE TABLE IF NOT EXISTS otlp_requests (
      request_id            TEXT PRIMARY KEY,
      ts                    INTEGER NOT NULL,
      run_id                TEXT,
      session_id            TEXT,
      model                 TEXT,
      cost_usd              REAL NOT NULL DEFAULT 0,
      input_tokens          INTEGER NOT NULL DEFAULT 0,
      output_tokens         INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
      cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
      duration_ms           INTEGER,
      query_source          TEXT,
      speed                 TEXT,
      effort                TEXT
    );

    -- On-demand AI reviews of what a run changed.
    --
    -- Its own table rather than a column on runs, for the same reason
    -- spent_usd_est is its own column: runs.spent_usd is a floor of what
    -- Claude Code measured *for work cycles*, and folding a review's cost
    -- into it would make the run read as more expensive than the work was.
    -- Rows accumulate — a second review of the same run does not replace the
    -- first, because the interesting comparison is usually between them.
    CREATE TABLE IF NOT EXISTS run_reviews (
      id          TEXT PRIMARY KEY,
      run_id      TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      created_at  INTEGER NOT NULL,
      finished_at INTEGER,
      status      TEXT NOT NULL,
      model       TEXT,
      cost_usd    REAL NOT NULL DEFAULT 0,
      tokens      INTEGER NOT NULL DEFAULT 0,
      text        TEXT,
      error       TEXT,
      -- What the model was actually shown, so a review of a truncated diff is
      -- never mistaken for a review of the whole change.
      diff_files  INTEGER NOT NULL DEFAULT 0,
      diff_shown  INTEGER NOT NULL DEFAULT 0,
      truncated   INTEGER NOT NULL DEFAULT 0
    );

    -- A saved task prompt and the guards it should run under.
    --
    -- Its own table rather than a key in the settings blob because this is a
    -- list with identity — rows are created, renamed and deleted individually,
    -- and one of them is picked by id. A template is *form input*, never a run:
    -- it holds no folder claim, consumes no concurrency slot, and nothing
    -- derived from activeRuns() can see it. There is deliberately no foreign
    -- key to runs either — a template outlives the run it was seeded from.
    --
    -- mount_id and folder are nullable together and mean "ask when this is
    -- used". Null is not the same as "": the empty string is a real answer, the
    -- mount root, which is why the folder column cannot use it as a sentinel.
    CREATE TABLE IF NOT EXISTS run_templates (
      id              TEXT PRIMARY KEY,
      name            TEXT NOT NULL,
      prompt          TEXT NOT NULL,
      mount_id        TEXT,
      folder          TEXT,
      isolate         INTEGER NOT NULL DEFAULT 1,
      -- Stored beside the budget rather than inside it, unlike runs.budget,
      -- because this is the one field on a template that decides what a spawned
      -- agent is allowed to do. A column is greppable; a key in a JSON blob is
      -- not. See the narrowing note in templates.ts.
      permission_mode TEXT NOT NULL,
      budget          TEXT NOT NULL,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL
    );

    -- A named agent: the role a run itself takes, carried onto a spawn as an
    -- --agents definition and an --agent selection.
    --
    -- The fourth table here that holds *form input, never a run*, after
    -- run_templates, chat_proposals and workflows: no folder claim, no
    -- concurrency slot, invisible to activeRuns(), and deleting one cannot
    -- reach a child that has already been spawned, because every spawn writes
    -- the whole definition onto its own argv rather than a reference to this
    -- row.
    --
    -- No tools column, no permission_mode column and no budget. What a run may
    -- do comes from its own guard set and never from the role it takes — which
    -- matters more since --agent, because the run *is* this record; the
    -- reasoning is in agents.ts beside the refusal that enforces it, and the
    -- absence of a column is the strongest form of it — there is nothing on
    -- the wire that could carry one.
    --
    -- model is nullable and means "keep whatever model the run already had".
    -- run_templates now holds one too — see the addColumn note below and the
    -- paragraph in templates.ts that replaced the refusal — so this is no
    -- longer the only saved record that names one. What keeps *this* one from
    -- being a place that overrides a choice somebody made is measured rather
    -- than structural: an explicit --model outranks it on the pin, so it fills
    -- a gap the run left, whether the run left it or its template did.
    CREATE TABLE IF NOT EXISTS agents (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      -- What a person reads on a picker when they choose this agent. Required
      -- by the CLI, which will not register a member without one — so --agent
      -- cannot select it and the spawn fails.
      description TEXT NOT NULL,
      prompt      TEXT NOT NULL,
      model       TEXT,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );

    -- Branches waiting to be landed, one after another.
    --
    -- Landing several branches is several merges and each changes the base for
    -- the next, which is why they are a *queue* rather than a batch: exactly one
    -- is in flight, and every one of them is re-previewed against git
    -- immediately before its own merge rather than against whatever the page
    -- showed when the queue was made.
    --
    -- Its own table for the reason run_templates has one: this is a list with
    -- identity, whose rows are created, worked through and reported on
    -- individually. The position column is the operator's chosen order and is
    -- the only thing that decides what runs next — never created_at, which would
    -- silently reorder two branches queued in the same millisecond.
    CREATE TABLE IF NOT EXISTS merge_queue (
      id           TEXT PRIMARY KEY,
      batch_id     TEXT NOT NULL,
      run_id       TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      position     INTEGER NOT NULL,
      strategy     TEXT NOT NULL,
      -- Whether a conflict may be sent to Claude. Per batch, recorded per row:
      -- it authorises billed spend, and an authorisation belongs with the thing
      -- it authorises rather than in a setting that could change underneath it.
      auto_resolve INTEGER NOT NULL DEFAULT 0,
      status       TEXT NOT NULL,
      -- What happened, in the operator's words rather than git's where the two
      -- differ. Always set for a row that is no longer queued.
      message      TEXT,
      created_at   INTEGER NOT NULL,
      started_at   INTEGER,
      finished_at  INTEGER,
      -- Cost of the conflict resolution this row paid for, if it needed one.
      -- Never added to the run's spend, for the same reason run_reviews.cost_usd
      -- is not: it did no work cycle.
      resolve_cost REAL NOT NULL DEFAULT 0
    );

    -- "Start this run only after those runs have settled."
    --
    -- A join table rather than a depends_on column on runs, because fan-in is
    -- the point: "after both of these" is a list with identity, and a column
    -- would either hold one id or a JSON array nothing can index or join.
    --
    -- The edge column is the condition, per edge rather than per run: one can
    -- reasonably want "only if that one worked" from one dependency and "once
    -- that one is out of the way" from another. Both ends cascade-delete with
    -- the runs they name, so a link never outlives either of them — which is
    -- also why the dependency is a real foreign key where chat_proposals'
    -- template_id deliberately is not: a proposal that names a deleted template
    -- must fail with a sentence, whereas a dependency on a run that is not
    -- there is a graph that can never be satisfied.
    CREATE TABLE IF NOT EXISTS run_deps (
      run_id     TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      depends_on TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      -- 'on-success' | 'on-finish' | 'on-failure'
      edge       TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (run_id, depends_on)
    );

    -- A saved, re-runnable graph of run blocks.
    --
    -- The third table here that holds *form input, never a run*, after
    -- run_templates and chat_proposals: it takes no folder claim, consumes no
    -- concurrency slot, and nothing derived from activeRuns() can see it.
    --
    -- The graph is one JSON column rather than a nodes table and an edges
    -- table, which is the opposite of the choice run_deps makes — and the
    -- difference is what reads it. run_deps is queried at run time from the
    -- dependency end ("this run just finished; who was waiting on it?"), so it
    -- has to be indexable. A workflow is read and written whole by one form and
    -- joined against nothing; splitting it into two tables would buy an index
    -- nobody queries and cost a multi-statement rewrite on every save.
    --
    -- No guards, no permission mode, no model: a node names a template for
    -- those, or names none and takes settings.chatDefaultGuards. The reasoning
    -- is chat_proposals' above, and the rule is the same — the graph picks what
    -- work to do, something a person wrote picks what an agent may do. The
    -- model reads as one of those now rather than as an absence with nowhere to
    -- come from: run_templates holds one, planNode takes it with the prompt and
    -- the guards, and a node still names a template rather than carrying its
    -- own.
    CREATE TABLE IF NOT EXISTS workflows (
      id         TEXT PRIMARY KEY,
      name       TEXT NOT NULL,
      graph      TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    -- One press of Run.
    --
    -- workflow_name and graph are copies taken at that moment, not a join: the
    -- workflow is editable and its blocks are replaced wholesale on every save,
    -- so a record that read through to the live row would describe an instance
    -- that never happened. Same reasoning run_reviews.diff_shown follows in
    -- recording what the model was actually shown.
    --
    -- Cascade-deleted with the workflow, and that takes nothing but this
    -- record: the runs carry their own prompt, guards and history, exactly as
    -- runs started from a template do.
    CREATE TABLE IF NOT EXISTS workflow_instances (
      id            TEXT PRIMARY KEY,
      workflow_id   TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
      workflow_name TEXT NOT NULL,
      graph         TEXT NOT NULL,
      created_at    INTEGER NOT NULL,
      -- 'started' | 'failed' | 'stopping'. 'failed' is a graph that could not
      -- be created in full, whose partial runs were stopped again — see
      -- startWorkflow. 'stopping' is the halt's closed door: written before any
      -- member is touched, so nothing can join the instance behind it, and it
      -- is what makes a second stop a no-op rather than a second kill ladder.
      --
      -- There is deliberately no 'stopped' value. Whether the halt has finished
      -- is a fact about the member runs — a signalled child takes seconds to
      -- die — so it is derived from their statuses at read time rather than
      -- written by a second pass that nothing would run after a restart.
      status        TEXT NOT NULL DEFAULT 'started',
      error         TEXT
    );

    -- Which run each block became.
    --
    -- run_id is a plain column rather than a foreign key, the same shape
    -- chat_proposals.run_id has: this is a historical record, and a run that is
    -- no longer there should read as "the run has gone" rather than take the
    -- block out of the instance it belonged to. node_name is copied for the
    -- reason the graph is — the workflow's own block may since have been
    -- renamed or removed. position is the topological order the runs were
    -- created in, which is the order the instance is read in.
    CREATE TABLE IF NOT EXISTS workflow_instance_runs (
      instance_id TEXT NOT NULL REFERENCES workflow_instances(id) ON DELETE CASCADE,
      node_id     TEXT NOT NULL,
      node_name   TEXT NOT NULL,
      position    INTEGER NOT NULL,
      run_id      TEXT NOT NULL,
      PRIMARY KEY (instance_id, node_id)
    );

    -- Every block of an instance that is *not* a run.
    --
    -- Three kinds, and they are here together because what the scheduler needs
    -- of all of them is identical — a status it can read, and a sentence when
    -- the answer is "this will never happen":
    --
    --   'orchestrator' is a short agent turn that decides, when the workflow
    --   reaches it, which runs to create next. It is not a run and must never
    --   become one: it claims no folder, takes no checkout slot, consumes no
    --   concurrency slot, and activeRuns() cannot see it. cost_usd is its own
    --   spend, the same relation run_reviews.cost_usd and chat_sessions.cost_usd
    --   have to runs.spent_usd — never added to that column and never to a
    --   dashboard meter. It *is* added to the instance's own total, because that
    --   is money this press of Run spent; see instanceSpend.
    --
    --   'loop' repeats a *section* of the graph, instantiating it whole per
    --   pass, so the run graph stays a DAG and no edge ever points backwards.
    --   No branch or ref is carried between passes: each one lands its own work through
    --   the section's own merge block, and the next one's runs cut fresh
    --   branches from what that landed. It spawns nothing of its own, so its
    --   cost_usd stays 0 and every pass's spend is on the rows that pass
    --   caused. Its members are rows here and in workflow_instance_runs with
    --   emitted_by set to it, the same column an orchestrator block's runs use,
    --   which is what makes the instance budget guard, the halt and the
    --   second-press refusal cover a pass with no new code — and the runs a
    --   pass's own orchestrator member decides on are named under that member,
    --   which is why loopSpend sums on the id prefix rather than on emitted_by.
    --
    --   'run' is a block that was never created, because the block in front of
    --   it emitted nothing, took no passes, or could not decide. There is no run
    --   row to carry the reason, and a block that silently vanishes from the
    --   instance is the "waiting for ever" failure wearing different clothes —
    --   so the reason is recorded here instead, and the page shows it.
    --
    -- emitted_specs is what the turn's emit_runs tool accepted, held between the
    -- tool call and the moment the turn ends: the runs are created when the
    -- block settles, in one synchronous pass, for the reason startWorkflow
    -- creates a graph in one — createRun's folder claim is only atomic inside
    -- one event-loop turn.
    CREATE TABLE IF NOT EXISTS workflow_instance_blocks (
      instance_id   TEXT NOT NULL REFERENCES workflow_instances(id) ON DELETE CASCADE,
      node_id       TEXT NOT NULL,
      node_name     TEXT NOT NULL,
      position      INTEGER NOT NULL,
      -- 'orchestrator' | 'loop' | 'run'. See above.
      kind          TEXT NOT NULL,
      -- 'waiting' | 'thinking' | 'looping' | 'emitted' | 'failed' | 'blocked'
      -- | 'not-needed'.
      -- 'looping' is a loop with passes in flight or another one to decide on;
      -- it is live wherever 'thinking' is, and deliberately not a settled
      -- status — a block behind it must not be released while the loop can
      -- still commit to the branch.
      status        TEXT NOT NULL DEFAULT 'waiting',
      started_at    INTEGER,
      finished_at   INTEGER,
      cost_usd      REAL NOT NULL DEFAULT 0,
      tokens        INTEGER NOT NULL DEFAULT 0,
      session_id    TEXT,
      emitted_specs TEXT,
      error         TEXT,
      PRIMARY KEY (instance_id, node_id)
    );

    -- When a saved workflow starts itself.
    --
    -- The one row in this database that starts a billed agent with nobody
    -- present at all: every other route into createRun has a person pressing
    -- something. What bounds it is written down in CLAUDE.md; what this table
    -- has to carry is the evidence, because an operator who cannot see what a
    -- schedule last did will not leave it switched on.
    --
    -- workflow_id is UNIQUE: one schedule per workflow, which is what lets the
    -- page state a single next fire time as an absolute instant. Two schedules
    -- on one graph would fire into each other's startWorkflow refusal for ever
    -- and there is no reading of that page that says so at a glance.
    --
    -- cursor_at is the last *occurrence* this schedule has decided about —
    -- started, skipped, or recorded as missed — and is not the same fact as
    -- last_fire_at, which is what the page shows. A boot advances the cursor
    -- to the moment of the boot without firing anything, which is what makes
    -- "a missed window is not made up" true rather than merely intended.
    --
    -- streak/streak_since collapse consecutive identical outcomes into one
    -- state. An hourly schedule firing into an instance that never finishes
    -- would otherwise be fifty rows saying the same thing, which is a log
    -- nobody reads rather than a fact anybody acts on. The streak keys on
    -- last_code and not on last_reason: the sentence carries a count that
    -- moves, and a streak that broke every time the count changed would not
    -- collapse the one case it exists for.
    CREATE TABLE IF NOT EXISTS workflow_schedules (
      id               TEXT PRIMARY KEY,
      workflow_id      TEXT NOT NULL UNIQUE REFERENCES workflows(id) ON DELETE CASCADE,
      -- The recurrence, as JSON. See ScheduleSpec in schedules.ts.
      spec             TEXT NOT NULL,
      -- The IANA zone the wall-clock times in spec are read in. Stored rather
      -- than assumed: the container runs in UTC and the operator does not, and a
      -- schedule stored in the server's zone fires an hour out twice a year.
      time_zone        TEXT NOT NULL,
      paused           INTEGER NOT NULL DEFAULT 0,
      created_at       INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL,
      cursor_at        INTEGER,
      -- 'started' | 'overlap' | 'unbudgeted' | 'refused' | 'missed'.
      last_code        TEXT,
      last_reason      TEXT,
      last_at          INTEGER,
      last_fire_at     INTEGER,
      -- Plain column rather than a foreign key, the shape
      -- workflow_instance_runs.run_id already has: a record of what this
      -- schedule started, which must keep reading true after the row has gone.
      last_instance_id TEXT,
      streak           INTEGER NOT NULL DEFAULT 0,
      streak_since     INTEGER
    );

    -- The orchestrator chat: a conversation that proposes runs.
    --
    -- Its own three tables rather than columns anywhere else, because a chat is
    -- a fourth thing this app spends money on and the split between what it
    -- costs and what a run costs has to survive being looked at. cost_usd here
    -- is the chat's own spend and is never added to runs.spent_usd — the same
    -- rule run_reviews.cost_usd follows, for the same reason: no work cycle
    -- happened.
    --
    -- session_id is Claude Code's, kept so the next message continues the same
    -- conversation via --resume rather than restating the thread. Recorded the
    -- moment the CLI reports it, for the reason runs.session_id is.
    CREATE TABLE IF NOT EXISTS chat_sessions (
      id          TEXT PRIMARY KEY,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL,
      title       TEXT,
      session_id  TEXT,
      -- 'idle' | 'thinking' | 'failed'. A restart fails out 'thinking' rows for
      -- the reason reconcileReviewsOnBoot does: the child is gone with the
      -- process that started it.
      status      TEXT NOT NULL DEFAULT 'idle',
      cost_usd    REAL NOT NULL DEFAULT 0,
      tokens      INTEGER NOT NULL DEFAULT 0,
      error       TEXT
    );

    -- Browser sign-ins. One row per issued uf_session cookie, so a session has
    -- a server-side referent at all: the cookie used to *be* UF_AUTH_TOKEN, so
    -- there was nothing to count, nothing to revoke, and no answer to "how many
    -- sessions exist" short of changing the environment and restarting.
    --
    -- The id is the random handle inside the cookie, never the signature and
    -- never the token. expires_at is the same instant the cookie carries in its
    -- signed payload, kept here so a revocation sweep can drop rows that can no
    -- longer be presented.
    CREATE TABLE IF NOT EXISTS auth_sessions (
      id          TEXT PRIMARY KEY,
      created_at  INTEGER NOT NULL,
      expires_at  INTEGER NOT NULL,
      revoked_at  INTEGER
    );

    -- Failed sign-ins, per source and one row for the whole install. Durable
    -- rather than in memory for two reasons: a burst has to still be visible
    -- after the fact — nothing anywhere recorded that anyone had ever guessed
    -- at the token — and a lockout that a container restart clears is a lockout
    -- an attacker can clear by restarting the container.
    --
    -- The source column is the client address as reported to us, or '*' for
    -- the install-wide bucket. See loginLimiter.ts for why the second one has
    -- to exist at all.
    CREATE TABLE IF NOT EXISTS login_attempts (
      source       TEXT PRIMARY KEY,
      failures     INTEGER NOT NULL,
      first_at     INTEGER NOT NULL,
      last_at      INTEGER NOT NULL,
      locked_until INTEGER
    );

    CREATE TABLE IF NOT EXISTS chat_messages (
      id      TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
      ts      INTEGER NOT NULL,
      -- 'user' | 'assistant' | 'system'. 'system' is this app speaking about
      -- the chat rather than the model speaking in it — a refusal, an approval
      -- outcome — so the two are never confused for each other on re-read.
      role    TEXT NOT NULL,
      text    TEXT NOT NULL
    );

    -- A run the chat wants to start, which no agent has started.
    --
    -- The approval gate is this table. A proposal holds no folder claim,
    -- consumes no concurrency slot and nothing derived from activeRuns() can
    -- see it — exactly like run_templates, and for the same reason: until an
    -- operator approves it, it is form input.
    --
    -- What it deliberately does *not* hold: guards, a permission mode, a model.
    -- Those come from the template it names, or from settings.chatDefaultGuards
    -- when it names none, and either way from something a person wrote. The
    -- chat picks what work to do; a person decides what an agent may do.
    -- Storing a budget here would make the chat the second route to
    -- --permission-mode that reopenRun refuses to become the third.
    ${CHAT_PROPOSALS_TABLE}

    -- A question the chat put to the operator, and what came back.
    --
    -- The second approval-shaped table on this path and it holds what
    -- chat_proposals holds: nothing. No guard, no permission mode, no folder
    -- claim, no concurrency slot, and nothing derived from activeRuns() can see
    -- it. A question is a sentence and an answer is a sentence, so there is
    -- deliberately no column here a model could route a budget through.
    --
    -- It is a table at all because a turn cannot wait. CHAT_IDLE_TIMEOUT_MS
    -- kills a child that has gone silent and throws its answer away, and a tool
    -- blocked on a click is exactly that: silent, for as long as nobody is
    -- looking, and then dead with the turn that asked. Asking therefore *ends*
    -- the turn, and the answer arrives as the next turn's user message against
    -- the same resumed session.
    CREATE TABLE IF NOT EXISTS chat_questions (
      id          TEXT PRIMARY KEY,
      chat_id     TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
      created_at  INTEGER NOT NULL,
      -- What was asked, in the model's own words. Stored rather than left to be
      -- read out of the thread because the answer quotes it back: the turn that
      -- reads the answer is a fresh child, and "the second one" is not an
      -- answer to anything it can see.
      question    TEXT NOT NULL,
      -- JSON string[]: the concrete answers offered, or '[]' for a question
      -- with none. A JSON column rather than a fourth table for
      -- chat_proposals.depends_on's reason — it is written and read whole, by
      -- one module, and is never joined against.
      choices     TEXT NOT NULL DEFAULT '[]',
      -- Whether the operator may type instead of picking one of the choices.
      -- Separate from the choices being empty, because "pick one of these
      -- three" and "pick one of these three or say something else" are
      -- different questions, and a UI that inferred the second from a non-empty
      -- list would silently widen every question the model meant to close.
      allow_text  INTEGER NOT NULL DEFAULT 1,
      -- 'pending' | 'answered' | 'superseded'. The third is the operator
      -- answering by saying something else: the question was overtaken, and a
      -- card left clickable would send an answer into a conversation that has
      -- already moved past it. Kept rather than deleted, so the thread reads as
      -- what happened.
      status      TEXT NOT NULL DEFAULT 'pending',
      -- What the operator said, exactly as they said it. Null until answered,
      -- and null for ever on a superseded one.
      answer      TEXT,
      answered_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_run_events_run
      ON run_events(run_id, id);
    -- Every other reader of this table comes in by run. The settings payload
    -- asks the one question that does not — has the sandbox detector fired
    -- anywhere in the last day — and without this it scans a table that grows
    -- with every tool failure in every run. Partial, so the index holds the few
    -- hundred rows that kind ever writes rather than a copy of the table.
    CREATE INDEX IF NOT EXISTS idx_run_events_sandbox
      ON run_events(ts) WHERE kind = 'sandbox';
    CREATE INDEX IF NOT EXISTS idx_chat_messages_chat
      ON chat_messages(chat_id, ts);
    CREATE INDEX IF NOT EXISTS idx_chat_proposals_chat
      ON chat_proposals(chat_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_chat_questions_chat
      ON chat_questions(chat_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_merge_queue_batch
      ON merge_queue(batch_id, position);
    -- The worker's own query: the next queued row, across every batch. The
    -- columns are nextQueuedIn's ORDER BY in its order — one batch at a time,
    -- oldest first, in the operator's order within it. Its predecessor sorted
    -- on (status, position), which is the interleaving that ordering caused;
    -- renamed rather than redefined, because CREATE INDEX IF NOT EXISTS leaves
    -- an existing index of the same name exactly as it was. The repository the
    -- query now also filters on is not a column here: it lives on the runs
    -- table and is reached by a join, and this index still supplies the order.
    CREATE INDEX IF NOT EXISTS idx_merge_queue_next
      ON merge_queue(status, created_at, batch_id, position);
    DROP INDEX IF EXISTS idx_merge_queue_status;
    CREATE INDEX IF NOT EXISTS idx_run_reviews_run
      ON run_reviews(run_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_runs_created
      ON runs(created_at DESC);
    -- Every admission decision and every promotion pass reads the active rows.
    CREATE INDEX IF NOT EXISTS idx_runs_status
      ON runs(status);
    -- The instant a run settled, which the runs page's recent band asks for on
    -- every four-second poll and which nothing else indexes: without it that
    -- page and its count read every row the install has ever held, and nothing
    -- prunes this table. The expression is listRunsPage's character for
    -- character, because SQLite matches an expression index textually and a
    -- respelling is a scan again with nothing saying so. Measured there.
    CREATE INDEX IF NOT EXISTS idx_runs_settled_at
      ON runs(COALESCE(finished_at, started_at, created_at));
    CREATE INDEX IF NOT EXISTS idx_otlp_run
      ON otlp_requests(run_id, ts);
    -- The wake-up query reads the graph from the *dependency* end: a run has
    -- just finished, and what matters is who was waiting on it. The primary key
    -- already covers the other direction.
    CREATE INDEX IF NOT EXISTS idx_run_deps_depends_on
      ON run_deps(depends_on);
    -- Names identify a template to a person, so two that differ only in case
    -- are the same template as far as the picker is concerned. Enforced in the
    -- schema rather than checked before the insert: this process is a single
    -- writer, but a check-then-insert is still the wrong shape for a rule the
    -- database can state outright.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_run_templates_name
      ON run_templates(name COLLATE NOCASE);
    -- Same rule as a template's name, and one the CLI makes sharper: the name
    -- is the key of the object --agents takes *and* the word --agent is handed
    -- to select one, so two rows differing only in case would be two members of
    -- one JSON object that a person reads as one agent — and which of them a
    -- run was started as would be whichever the CLI resolved.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_name
      ON agents(name COLLATE NOCASE);
    -- Same rule as a template's name, for the same reason: a workflow is picked
    -- out of a list by a person, so two that differ only in case are one
    -- workflow as far as that list is concerned.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflows_name
      ON workflows(name COLLATE NOCASE);
    -- The detail page's own query: this workflow's instances, newest first.
    CREATE INDEX IF NOT EXISTS idx_workflow_instances_workflow
      ON workflow_instances(workflow_id, created_at DESC);
    -- Read from the run end by the "is anything from this workflow still
    -- going?" check, which both Run and Delete ask before they do anything.
    CREATE INDEX IF NOT EXISTS idx_workflow_instance_runs_run
      ON workflow_instance_runs(run_id);
    -- The scheduler's own query: which instances still have a block that has
    -- not settled. Asked after every terminal run transition, so it must not be
    -- a scan of every instance ever started.
    CREATE INDEX IF NOT EXISTS idx_workflow_instance_blocks_status
      ON workflow_instance_blocks(status, instance_id);
  `);

  // `CREATE TABLE IF NOT EXISTS` cannot add a column to a table that already
  // exists, and `ALTER TABLE ADD COLUMN` throws "duplicate column name" on the
  // second boot. Checking the live schema is the idempotent option, and it
  // stays the right one for these: `PRAGMA user_version` records that a
  // *rebuild* completed (see `SCHEMA_VERSION`), which is the state a schema
  // read cannot answer, but keying fifty additive columns on one number would
  // mean fifty numbers or an ordering nobody can change.
  // WHAT THE QUEUE IS ALLOWED TO CONSIDER BESIDES AGE.
  //
  // Every selection over `runs` in the orchestrator ordered by `created_at`
  // alone, so the `queuePosition` the UI showed was a report of a position
  // nothing could change: an operator who needed one run before another could
  // only cancel and recreate it, which loses the run's history and its spend.
  //
  // Higher runs first, and `created_at` still breaks every tie — so an install
  // that never touches this column queues exactly as it did before. Default 0
  // rather than NULL for the same reason: a NULL would make the ordering
  // depend on SQLite's collation of nulls, and every existing row would have
  // to be backfilled before the queue behaved predictably.
  addColumn(db, "runs", "priority", "INTEGER NOT NULL DEFAULT 0");
  // WHAT MAKES TWO RUNS THE SAME TASK, for the relative cost guard.
  //
  // A hash of folder + normalised prompt, written once at creation. Stored
  // rather than computed on read because the guard runs before every work
  // cycle and a LIKE over `prompt` would be a table scan on the hot path; and
  // hashed rather than raw because `runs.prompt` for a private repository is a
  // complete product brief, and this value ends up in an index.
  addColumn(db, "runs", "task_signature", "TEXT");
  db.exec(
    "CREATE INDEX IF NOT EXISTS runs_task_signature ON runs(task_signature, status)",
  );
  addColumn(db, "runs", "session_id", "TEXT");
  addColumn(db, "runs", "work_dir", "TEXT");
  addColumn(db, "runs", "isolation", "TEXT");
  addColumn(db, "runs", "repo_root", "TEXT");
  // The repository the run's folder is in, whether or not it got a checkout.
  // Not `repo_root`, which every landing, claim and sandbox reader takes to mean
  // "the repository a checkout was cut from"; repository spend is its one
  // reader. Not backfilled: older rows keep `repo_root`, which `repoSpend` falls
  // back to, and an older run with no checkout stays in "(not a repository)"
  // rather than being filed by a guess made from `folder` today.
  addColumn(db, "runs", "folder_repo", "TEXT");
  addColumn(db, "runs", "worktree_path", "TEXT");
  addColumn(db, "runs", "worktree_branch", "TEXT");
  addColumn(db, "runs", "worktree_base", "TEXT");

  // Pause/resume state. `resume_at` is an advisory wake hint only — the sweeper
  // re-evaluates the budget on waking rather than trusting it, because the
  // verdict depends on things that move while a run is parked.
  addColumn(db, "runs", "resume_at", "INTEGER");
  addColumn(db, "runs", "paused_at", "INTEGER");
  addColumn(db, "runs", "pause_count", "INTEGER NOT NULL DEFAULT 0");
  // The refusal parks alone, which is what `MAX_PAUSES_PER_RUN` bounds.
  // `pause_count` counts guard parks as well and is never reset, so a run that
  // had stepped aside at its own 5-hour guard was failed `pauses-spent` at its
  // first real refusal. Backfilled from `pause_count` because an existing row
  // cannot say which of its parks were refusals, and counting them all keeps
  // exactly the allowance those rows had before this column. In one transaction
  // with the ALTER so a crash between the two cannot leave the column added and
  // the backfill never run.
  db.transaction(() => {
    if (addColumn(db, "runs", "refusal_pauses", "INTEGER NOT NULL DEFAULT 0")) {
      db.exec("UPDATE runs SET refusal_pauses = pause_count");
    }
  })();
  // Work cycles a live guard cut short and the loop refunded, which
  // `MAX_PAUSES_PER_RUN` bounds so that `maxIterations` still ends a run whose
  // every cycle is cut. On the row because the bound has to outlive the park
  // each cut ends in. No backfill: a refund taken before this column was never
  // counted, and 0 grants an old row at most one more allowance.
  addColumn(db, "runs", "guard_refunds", "INTEGER NOT NULL DEFAULT 0");
  // Parks for a stack, each of which refunds the cycle it ended, so
  // `MAX_STACK_WAITS_PER_RUN` bounds them for `guard_refunds`' reason. Never
  // reset, `reopenRun` included. No backfill: no row predates the status.
  addColumn(db, "runs", "stack_waits", "INTEGER NOT NULL DEFAULT 0");
  // Work cycles the context ceiling ended early and refunded, which
  // `MAX_EARLY_ENDS_PER_RUN` bounds. It was a local of `startRun`, so the bound
  // was per segment and reset at every park, restart and pick-up. No backfill,
  // for `guard_refunds`' reason.
  addColumn(db, "runs", "early_ends", "INTEGER NOT NULL DEFAULT 0");
  // Work cycles the provider refused partway through, after they had spent,
  // which the loop refunded on a park or a transient retry. Counted only so
  // `ranWorkCycle` can see them: unbounded, because both refunds are bounded
  // already. No backfill: nothing recorded which old refusals had spent.
  addColumn(db, "runs", "worked_refunds", "INTEGER NOT NULL DEFAULT 0");
  // Milliseconds this run has spent parked, closed off every time it leaves a
  // park. `maxDurationMinutes` is a cap on *worked* minutes, so the guard
  // subtracts this from the wall clock since `started_at`; without it a run that
  // parked for four hours came back already out of time and ended on its first
  // pre-cycle check having done nothing with the window that had just refilled.
  // Rows written before this column read 0, which is the old behaviour for the
  // parks they have already served — the pause they are in right now, if any, is
  // still closed off correctly, because that arithmetic reads `paused_at`.
  addColumn(db, "runs", "paused_ms", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "runs", "done_retriggers", "INTEGER NOT NULL DEFAULT 0");

  // Whether the agent's last work cycle actually replied DONE. `completed` is
  // written for two different endings — that reply, and the cycle cap being
  // reached — and only the first of them may be answered with the DONE
  // pushback, which opens by telling the agent it reported the task complete.
  // The stop reason distinguishes them in prose, which is not something to
  // parse. Rows written before this column read as false: sending a
  // continuation into a session that did say DONE costs one billed cycle that
  // says it again, where the pushback tells a run that was cut off mid-task not
  // to start new work.
  addColumn(db, "runs", "reported_done", "INTEGER NOT NULL DEFAULT 0");

  // What the next work cycle says, when an operator has picked a finished run
  // up by hand. Consumed rather than kept: the loop clears it the moment it
  // hands it to a spawn, so a run that parks or is picked up again later does
  // not deliver the same message twice.
  addColumn(db, "runs", "follow_up", "TEXT");

  // Whether `follow_up` is the operator's own note rather than text this app
  // resolved for the session it was about to resume. A run that finds that
  // session's transcript gone keeps the first and drops the second, and the
  // text alone cannot say which it holds. Rows written before this read as
  // app text, so a queued note on one is lost only if its transcript went too.
  addColumn(db, "runs", "follow_up_is_note", "INTEGER NOT NULL DEFAULT 0");

  // The work cycle that is open right now, stamped at the spawn and cleared the
  // moment it returns. `iterations` counts cycles that *finished*, so for the
  // whole of cycle 1 — routinely tens of minutes — a working run read `0/N`,
  // which is bit-for-bit what a run that never started reads. Its own column
  // rather than an early write to `iterations`: the guard and every "cycles
  // used" reading must keep meaning completed cycles.
  addColumn(db, "runs", "active_iteration", "INTEGER");

  // Spend reconciled from transcripts for work cycles that were killed before
  // Claude Code reported their cost. Held apart from spent_usd rather than
  // added to it: spent_usd stays a floor of what the CLI itself measured, and
  // the sum of the two is the best available total. Only the unaccounted
  // portion lands here, so adding them never double-counts.
  addColumn(db, "runs", "spent_usd_est", "REAL NOT NULL DEFAULT 0");
  addColumn(db, "runs", "spent_tokens_est", "INTEGER NOT NULL DEFAULT 0");

  // The last `total_cost_usd` a work cycle reported, which is what the next
  // resumed cycle's figure is measured from. On the pinned CLI that figure is
  // the session's running total — `--resume` restores the ledger from the
  // transcript's `cost-state` record — so a cycle's own cost is the increase
  // over this, and adding the figure whole charged cycle N for cycles 1..N on
  // `spent_usd` and on every guard that reads it. Nullable rather than
  // defaulted to zero, `chat_sessions.session_cost_usd`'s reason: a run that
  // predates the column resumes a ledger that is already non-zero, and null is
  // what makes that one cycle bank the whole figure rather than subtract from
  // nothing it can name.
  addColumn(db, "runs", "session_cost_usd", "REAL");

  // Where an isolated run's work belongs, and whether it got there.
  // `worktree_base` is a commit; it says where the branch started, not which
  // branch it should be merged into. Rows written before this column existed
  // have null and the landing path infers a target rather than assuming one —
  // see `targetOf` in land.ts.
  addColumn(db, "runs", "worktree_base_branch", "TEXT");
  addColumn(db, "runs", "landed_at", "INTEGER");

  // Work cycles a validator has bought this run past its own cycle cap.
  //
  // A counter rather than a flag, and it is what keeps the terminus rule
  // intact: `maxIterations` and `maxDurationMinutes` are the only two monotone
  // termini, so a verdict that could extend the first without bound would be a
  // run nothing ends. This only ever increases, it is compared against a
  // limit the operator sets, and every other guard stays exactly as terminal
  // as it was. `MAX_EARLY_ENDS_PER_RUN` bounds the context ceiling's refund for
  // the same reason and is the precedent.
  addColumn(db, "runs", "validation_cycles", "INTEGER NOT NULL DEFAULT 0");
  // The start of the earliest work cycle whose boundary has not yet read the
  // task checks' verdicts, carried across a park. On the row because a stack
  // wait is released by a restart and every park resumes through a new
  // `startRun`. No backfill: a row parked before this column resumes as it
  // always did, reading only its resumed cycle's verdicts.
  addColumn(db, "runs", "verdicts_unread_since", "INTEGER");
  addColumn(db, "runs", "landed_into", "TEXT");
  addColumn(db, "runs", "landed_strategy", "TEXT");
  // The branch tip at the moment it was landed. A squash does not make the
  // branch's commits ancestors of the target, so git can never call it merged
  // and would refuse to delete it for ever. This records exactly which commits
  // were taken, so "the branch still points at what we squashed" is a fact
  // rather than a guess.
  addColumn(db, "runs", "landed_tip", "TEXT");
  // The commit a squash created on the target. `landed_tip` alone says what was
  // taken, never that the target still has it: an operator who undoes the land
  // with `reset --hard` leaves the tip exactly where it was, and the branch then
  // read as landed and was deleted with its work in no other ref. So a squash is
  // trusted only while this commit is still an ancestor of the target. Null on
  // a merge, whose own ancestry answers the question, and on a squash landed
  // before it was recorded, which is therefore read as not landed — the keep.
  addColumn(db, "runs", "landed_commit", "TEXT");
  // Every squash a run made, where the two columns above hold only its newest.
  // A reopened run can squash-land again, and once that second squash was
  // reset away nothing recorded the first: `squashBase` measured the next land
  // from the chain's base and put back a change the operator had reverted
  // after the first. No backfill, because all a run landed before this table
  // recorded is the one squash those columns still name, and `squashesOnChain`
  // reads both.
  // Additive, so no `SCHEMA_VERSION` bump.
  db.exec(`
    CREATE TABLE IF NOT EXISTS run_squashes (
      run_id        TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      landed_tip    TEXT NOT NULL,
      landed_commit TEXT NOT NULL,
      landed_at     INTEGER NOT NULL,
      PRIMARY KEY (run_id, landed_commit)
    );
  `);

  // The pull request Deliver opened, on the row for the reason `landed_*` is:
  // the card withdraws its button on it, and the `deliver` event it used to be
  // read from is swept after `eventRetentionDays`, after which the card offered
  // the press again. Backfilled once, from the newest `deliver` event each run
  // still has, so a run delivered before this column existed keeps its link
  // past the next sweep. `json_valid` guards the reads because `json_extract`
  // on a malformed payload is an error, and an error here refuses the boot.
  // One transaction with the ALTERs, for `refusal_pauses`' reason above.
  db.transaction(() => {
    const added = addColumn(db, "runs", "delivered_pr_url", "TEXT");
    addColumn(db, "runs", "delivered_pr_number", "INTEGER");
    addColumn(db, "runs", "delivered_at", "INTEGER");
    if (!added) return;
    db.exec(`
      UPDATE runs
         SET delivered_pr_url = d.url, delivered_pr_number = d.number, delivered_at = d.ts
        FROM (SELECT e.run_id, e.ts,
                     CASE WHEN json_valid(e.payload)
                          THEN json_extract(e.payload, '$.url') END AS url,
                     CASE WHEN json_valid(e.payload)
                          THEN json_extract(e.payload, '$.number') END AS number
                FROM run_events e
               WHERE e.kind = 'deliver'
                 AND e.id = (SELECT MAX(id) FROM run_events
                              WHERE run_id = e.run_id AND kind = 'deliver')) AS d
       WHERE runs.id = d.run_id
         AND typeof(d.url) = 'text' AND d.url <> ''
         AND typeof(d.number) = 'integer'
    `);
  })();

  // The branch tip the newest push to that pull request carried, so the card
  // can tell a branch that has moved since from one the remote has. Null on a
  // row delivered before this column existed, and read as "not known to have
  // moved": nothing records what such a press pushed, and no backfill is
  // possible, because the `deliver` event carries the address and not the commit.
  addColumn(db, "runs", "delivered_tip", "TEXT");

  // The agent this run was started **as**, frozen as the whole definition
  // rather than as a reference to an `agents` row.
  //
  // A reference is what this looks like it wants and it is wrong twice over,
  // more so since --agent. A run spawns a child per work cycle, so an agent
  // deleted between cycle 3 and cycle 4 would leave cycle 4 selecting a name
  // nothing on its argv defines — which the CLI refuses at the spawn, so the run
  // stops being what it was started as and then stops running at all. And a run
  // picked up by hand days later would lose it the same way. So it is a copy,
  // the treatment runs.budget already gives permissionMode and the reason
  // deleting a template cannot reach a run started from one.
  //
  // Null is the ordinary run. It is display as well as spawn input, and the
  // display is honest about what the flag does: sessionAgentArgs emits both
  // --agents (the definition) and --agent (the selection), so the saved prompt
  // is this run's own system prompt and not a role inside it.
  addColumn(db, "runs", "agent", "TEXT");

  // What this run's largest files cost to read, generated once and never again.
  //
  // A frozen copy for `runs.agent`'s reason turned up one notch. That column is
  // frozen so a run's later cycles open as the agent it was started as; this one
  // is frozen because **the appended system prompt is part of the cached
  // prefix**, so text that differed between cycle 1 and cycle 2 would leave
  // every token behind it cold on cycle 2. On the context sizes this app runs at
  // that costs far more than the notice can ever save, and nothing about the run
  // would look wrong while it happened — the failure is a bill, not an error.
  // Both of its inputs move under a recomputation: the read counts change as the
  // fleet works, and the file sizes change as this very run edits them.
  //
  // Null is the whole of the backward-compatible case and there is no backfill.
  // A run created before this column reads null, `buildArgs` drops an empty
  // notice from the joined prompt, and its argv is byte-identical to what it was
  // spawned with — which is what a run mid-flight across a deploy needs, for
  // exactly the prefix reason above. See `fileCostNotice.ts` for what the text
  // is and why it is worth its tokens.
  addColumn(db, "runs", "file_cost_notice", "TEXT");

  // What `$TMPDIR` holds in this run's sandboxed Bash commands, frozen for the
  // column above's reason: it joins the appended system prompt, which is part of
  // the cached prefix, and the policy, uid and environment it is derived from can
  // change between two cycles of one run. Null is the whole of the backward-
  // compatible case, with no backfill — a run created before this column, a Codex
  // run, and any run for which the value was not known all read null, and
  // `buildArgs` drops an absent notice, so each keeps the prompt it had. See
  // `tmpdirNotice.ts` for what the text is and when it is withheld.
  addColumn(db, "runs", "tmpdir_notice", "TEXT");

  // The base of this run's reserved port block (`portRange.ts`), allocated once
  // at creation. Frozen for the two columns above' reason — the range joins the
  // appended system prompt, which is part of the cached prefix — and because it
  // is a claim: re-taking it per cycle could collide with a claim taken between
  // two cycles of this run. Null is the whole of the backward-compatible case
  // and there is no backfill: a run created before the column reads null, gets
  // no `UF_PORT_BASE` and no range sentence, and its argv is byte-identical to
  // what it was spawned with.
  addColumn(db, "runs", "port_base", "INTEGER");

  // A local run's path-scoped operator rules that matched none of its
  // repository's files when it began, as a JSON array of rule file names. Frozen
  // for the two columns above's reason: the rules ride the appended system
  // prompt, and a rule that joined it when a run wrote its first matching file
  // would move the prompt under a resumed Pi session. Null skips nothing, which
  // is what every run before the column and every run that is not local reads.
  addColumn(db, "runs", "pi_skipped_rules", "TEXT");

  // The agent a template names, by id — and this one *is* a reference, which is
  // the opposite of the column above for a reason. A template is form input
  // applied again and again, so an operator who fixes their reviewer's prompt
  // expects the next run from that template to use the fixed one; a run is a
  // record of work that happened, so it keeps what it was actually given.
  // A template naming an agent that has since gone is refused at both doors by
  // name — see `agentRefusal` — rather than falling back to none.
  addColumn(db, "run_templates", "agent_id", "TEXT");

  // The model a run from this template is started on. Null means the template
  // names none, which is every row that existed before this column and is the
  // right answer for all of them — there is no backfill, because a template
  // that named nothing is not a template that named today's default.
  //
  // This is the column `templates.ts` argued against holding for as long as the
  // run form did not offer a model; the paragraph there records why the refusal
  // stood and what changed. What keeps it from being a route to anything a
  // template may not reach is that a model moves cost and never capability: it
  // reaches `--model` and nothing else, every cost guard already covers it
  // because the run's spend lands on its own `result` event whatever model
  // produced it, and the two routes to `--permission-mode` are still two.
  addColumn(db, "run_templates", "model", "TEXT");

  // The run whose branch this one carries on, so a second agent extends the
  // first one's commits instead of branching from the target again.
  //
  // Written at *admission*, unlike every other isolation column, and that
  // asymmetry is the point. The others are claims on disk — a checkout slot, a
  // branch name — and a waiting run must hold none of them. This one is an id
  // and a sentence of intent: it costs nothing, it is the operator's own
  // answer, and the landing rules need it before the branch exists in order to
  // know that a chain is coming. `worktree_branch` is still null until the run
  // is released, which is when the predecessor's branch is finally known.
  addColumn(db, "runs", "continues_run", "TEXT");

  // The same fact as the operator stated it: "and take that one's branch".
  //
  // On the edge rather than on the run because only an edge can say *which*
  // dependency hands the branch over — a fan-in has several, and a column on
  // `runs` naming an id that is not among them is a state nothing checks.
  // `runs.continues_run` above is the resolved decision the rest of the app
  // reads, exactly as `isolation` is the decision and `isolate` was the
  // request.
  addColumn(db, "run_deps", "continue_branch", "INTEGER NOT NULL DEFAULT 0");

  // What a `run_reviews` row is: a read-only review, or a conflict resolution.
  // One table because the lifecycle is identical — spawn, poll, record cost,
  // fail out on restart — and because both are the same accounting fact:
  // money spent on a run *outside* its work cycles.
  addColumn(db, "run_reviews", "kind", "TEXT NOT NULL DEFAULT 'review'");

  // What a conflict resolution produced. The merge commit is the only handle on
  // it: the checkout it was made in is removed as soon as the row is written,
  // and the row's text is the agent's account of the work rather than the work.
  // The paths are the files it was handed, kept so that what is shown afterwards
  // is the resolution rather than everything the merge brought across.
  addColumn(db, "run_reviews", "resolved_commit", "TEXT");
  addColumn(db, "run_reviews", "resolved_paths", "TEXT");

  // What a validation decided, and what it decided about.
  //
  // `text` already holds the prose; this is the machine-readable half, because
  // a verdict that has to be re-parsed out of a paragraph by every reader is a
  // verdict each of them can read differently. Three values and no default —
  // NULL is the fourth state and it is a real one: a validation that was
  // refused, crashed, timed out or is still running has **no verdict**, which
  // must never be defaulted to either answer.
  addColumn(db, "run_reviews", "verdict", "TEXT");

  // Which claim it was judging. A validation is started by a run asking to
  // close a task, and the close it authorises has to name the same row it was
  // asked about — a verdict that landed while the operator moved the task on is
  // a verdict about work nobody is waiting for.
  addColumn(db, "run_reviews", "task_id", "TEXT");

  // What was judged, on `resolved_commit`'s precedent, by a validation and a
  // review alike. A verdict outlives the checkout by 23 days and the branch
  // possibly for ever, and one that cannot name the commits it read is an
  // opinion nobody can re-check. A review's `head_sha` is also what a local
  // branch's land gate compares with its tip, so an approval certifies the
  // commit the reviewer read and nothing committed after it.
  addColumn(db, "run_reviews", "base_sha", "TEXT");
  addColumn(db, "run_reviews", "head_sha", "TEXT");

  // When a validation was *asked for*, as against `created_at`, which is when
  // its child spawned. A claim queued behind another check is asked for in one
  // segment and may spawn in a later one, after a needs-review ending and a
  // pick-up, and the segment floor (`runs.reopened_at`) has to be read against
  // the request or that claim is waited for and acted on as though the pick-up
  // had made it. Nullable rather than defaulted: a row written before this
  // column, and every review and resolution, has no request time, and readers
  // take `COALESCE(asked_at, created_at)` so those keep the comparison they
  // always made.
  addColumn(db, "run_reviews", "asked_at", "INTEGER");

  // Who wrote a review's verdict: null for a model, as every row before this
  // column was, and 'command' for the verify command failing before any model
  // was asked. Read by the land gate so a command's rejection is never worded,
  // or counted, as a frontier model's.
  addColumn(db, "run_reviews", "checked_by", "TEXT");

  // Which of the files a certifying review was not shown it did not read
  // either, as a JSON array. Null is "not measured", as every row before this
  // column is, and the land gate does not take it for "none".
  addColumn(db, "run_reviews", "unread_paths", "TEXT");

  // A run's `complete_task` claims waiting for that run's check in flight to
  // settle, oldest first. A run is checked one task at a time, and a second
  // claim used to be closed unchecked; queued instead, it is checked when the
  // one ahead of it settles, so a run may close every task it holds in one
  // turn rather than spending a work cycle on each. A row, not a `globalThis`
  // list, because a restart has to find these: the settle that would start
  // them dies with the process, and a claim nobody starts is a task left
  // claimed for good — so the boot closes each on the run's word, as it does a
  // check that was cut off mid-read. Neither end is a foreign key, for
  // `run_tasks`' reasons, and a row lives only until its check starts. A new
  // table, so no `SCHEMA_VERSION` bump. See
  // docs/agent/taskboard/completion-validation.md.
  db.exec(`
    CREATE TABLE IF NOT EXISTS validation_queue (
      run_id   TEXT NOT NULL,
      task_id  TEXT NOT NULL,
      asked_at INTEGER NOT NULL,
      PRIMARY KEY (run_id, task_id)
    );
  `);

  // A proposal may now name no template at all, which the column above was
  // declared NOT NULL to forbid. SQLite cannot relax that with ALTER, so the
  // table is rebuilt — once, only where the old shape is still there.
  relaxProposalTemplate(db);

  // The prompt the chat wrote for one specific run. Added rather than rebuilt,
  // because a nullable column is the one change ALTER does support.
  addColumn(db, "chat_proposals", "prompt_override", "TEXT");

  // What this proposal is a proposal *of*. 'run' is the original and the
  // default, and it has to be: every row written before a workflow could be
  // proposed says nothing here, and the other reading would turn a queued run
  // into a graph nobody wrote. 'workflow' is the second, and approving one
  // saves a workflow rather than starting anything — see `planWorkflowProposal`.
  addColumn(db, "chat_proposals", "kind", "TEXT NOT NULL DEFAULT 'run'");

  // The chat's own label for a proposal, and the labels it says this one starts
  // after. Both null on a proposal that neither names itself nor waits for
  // anything, which is every proposal made before dependencies existed.
  //
  // The label is the chat's, not this app's: the model writes several proposals
  // in one turn and has to be able to point one at another before either has an
  // id. It is resolved to a *run* id at approval, against the proposals of this
  // chat, and a label that resolves to nothing fails that one proposal with a
  // sentence rather than starting it with no dependency at all — which is the
  // silent failure `releasableRuns` exists to have none of.
  addColumn(db, "chat_proposals", "spec_id", "TEXT");
  addColumn(db, "chat_proposals", "depends_on", "TEXT");

  // The graph a workflow proposal carries, normalized by the same
  // `normalizeWorkflowInput` the save route runs, and the workflow approving it
  // created. Null on a run proposal, exactly as `run_id` is null on a workflow
  // one — the two kinds settle onto different rows and neither should be read
  // off the other's column.
  addColumn(db, "chat_proposals", "graph", "TEXT");
  addColumn(db, "chat_proposals", "workflow_id", "TEXT");

  // A schedule proposal's target workflow and recurrence, as JSON, and null on
  // every other kind for `graph`'s reason. The recurrence is frozen here
  // because the card spells it out; the workflow is an id read live, because it
  // is a handle the operator can open. Approving one settles onto `workflow_id`
  // above — the workflow it scheduled — and never onto `run_id`.
  //
  // Deliberately not in PROPOSAL_BASE_COLUMNS, for the reason `guards_json`
  // below states — `relaxProposalTemplate` runs before every `addColumn` here.
  addColumn(db, "chat_proposals", "schedule", "TEXT");

  // The saved agent a proposed run is started as, by id — and an **id**
  // rather than the frozen copy `runs.agent` holds, for `run_templates`'
  // reason: a proposal is form input that a person reads and decides on, so it
  // should still name the agent as it stands at the click rather than as it
  // stood when the model wrote the card. The copy is taken where it always is,
  // by `createRun`, at the moment the run exists.
  //
  // Not a foreign key, exactly as `template_id` above is not: an agent deleted
  // between the proposal and the approval must fail the approval with a
  // sentence naming it, not silently take the row the operator is looking at
  // with it — and never fall back to no agent, which is bit-for-bit the run the
  // whole registry exists to stop.
  //
  // It carries no capability. An agent holds no tool list and no permission
  // mode, so this is not a route to `--permission-mode` reached by a model;
  // every guard on a proposed run still comes from `template_id` above or from
  // the untemplated guard set in settings.
  addColumn(db, "chat_proposals", "agent_id", "TEXT");

  // The model a proposed run is started on, as the chat named it, or null for
  // "whatever the template or the operator's default says".
  //
  // **This is not the rule below lapsing.** A model is not a guard, and the
  // argument is `agents.ts`': it moves cost rather than capability, and every
  // cost guard already covers it, since the run's spend lands on its own
  // `result` event and in its telemetry whatever model produced it. So a model
  // the chat names changes what the run costs and nothing about what it may do:
  // the budget, the work-cycle limit, the permission mode and the isolation
  // choice still come from `template_id` or from `settings.chatDefaultGuards`,
  // and there is still no field on `propose_run` and no argument anywhere that
  // reaches one. That is also why the run page refuses to draw a model inside
  // the guard group — a value under the shield claims to bound something.
  //
  // Free-form, exactly as `run_templates.model` and `agents.model` are: an
  // alias, a full id, or `inherit`. Narrowing it to a list this build knows
  // would refuse the model that ships next month, and getting it wrong is a
  // spawn that fails loudly rather than a run that quietly runs wider.
  //
  // Precedence is stated once and applied once, in `planProposal`: this, then
  // the template's, then `settings.defaultModel` at `createRun`.
  //
  // Deliberately not in PROPOSAL_BASE_COLUMNS, for the reason `guards_json`
  // below states — `relaxProposalTemplate` runs before every `addColumn` here.
  addColumn(db, "chat_proposals", "model", "TEXT");

  // The model decider's sentence about this proposal — its pick, its
  // abstention, or why it could not be asked — and null where it was not
  // asked. Written by this app, never by a tool argument, so the card can say
  // a model the decider chose was not one the chat named.
  addColumn(db, "chat_proposals", "model_note", "TEXT");

  // The untemplated guard set as it stood when the proposal was written, as
  // JSON, and null on a templated one — whose guards are a *handle* the
  // operator can go and read, so that one is read live at the click and stays
  // that way. An untemplated card spells the values out instead, and a card
  // that spells values out is a promise: the set is frozen here so that editing
  // `chatDefaultGuards` between the render and the click cannot start a run
  // under rules no card ever stated.
  //
  // It carries nothing a model wrote. `createProposal` fills it from
  // `chatGuards()` server-side; there is no field on `propose_run` and no
  // argument anywhere that can reach it, which is `prompt_override`'s rule above
  // — prompt text is the half of a run a model may write, and this is exactly
  // what guards are not.
  //
  // Deliberately not in PROPOSAL_BASE_COLUMNS, and it must not be added there:
  // `relaxProposalTemplate` runs before every `addColumn` on this table, so a
  // file still carrying the NOT NULL that rebuild exists to drop has never had
  // this column at all, and naming a column the old table does not have would
  // fail the copy for every install that has one to make.
  addColumn(db, "chat_proposals", "guards_json", "TEXT");

  // Which agent CLI the proposed run is spawned as, or null for the ordinary
  // Claude run — the same reading `runs.provider` gives a null, and the one
  // every proposal written before this column keeps. Written by the model and
  // shown on the card, which is where the new-run form's argument for keeping
  // the choice with a person is met: the person reading the card is the one
  // who approves it. Not in PROPOSAL_BASE_COLUMNS, for `guards_json`'s reason.
  addColumn(db, "chat_proposals", "provider", "TEXT");

  // The task on the board this proposal is for, by id, or null for work nobody
  // wrote down first.
  //
  // A **record of what prompted the run**, and it is neither a guard nor a
  // trigger. It reaches nothing: no budget, no permission mode, no isolation
  // choice, and no status on the row it names — approving a proposal that
  // carries one does not claim the task, and the run finishing does not close
  // it. Completion belongs to the run that did the work or to the operator, and
  // `taskTransitionRefusal` is where that is decided; a column here that moved a
  // task would be a route around it that no test of that function would see.
  //
  // Not a foreign key, `runs.origin_ref`'s rule: the operator deletes tasks, and
  // a proposal that named one has to keep reading true afterwards rather than
  // taking the row the operator is looking at with it. A dangling id is read as
  // "the task this was for has been deleted", which is what the card and the run
  // page both say.
  //
  // Read live rather than frozen, and it is the one field on a proposal that is
  // neither: the guards are frozen because a card that spells values out is a
  // promise, the template and the agent are read at the click *and gate it*, and
  // this is read at the click for what the card **says** and gates nothing. See
  // docs/agent/chat.md.
  //
  // Deliberately not in PROPOSAL_BASE_COLUMNS, for `guards_json`' reason above.
  //
  // Superseded by `task_ids`, beside `run_tasks` further down, and no longer
  // written or read; everything above applies to that column unchanged.
  addColumn(db, "chat_proposals", "task_id", "TEXT");

  // The proposal that replaced this one, by id, and null on every other row.
  //
  // The state it records is `chat_questions.status = 'superseded'` one table
  // over, and for that column's reason: the orchestrator wrote a card that
  // turned out to be wrong, and the correction is one tool call rather than a
  // rejection, a sentence and another turn. Kept rather than deleted, so the
  // thread still reads as what happened — a card that vanished reads as one
  // nobody was ever shown.
  //
  // It carries no capability and cannot start anything. `superseded` is not
  // `pending`, so every door that offers a proposal for decision — the route's
  // `pendingProposals`, `planProposal`'s first refusal — already refuses it,
  // and the replacement it names went through the same `createProposal` and the
  // same guard freeze as any other proposal.
  //
  // Not a foreign key, `task_id`'s and `template_id`'s rule: the row it names
  // is in the same chat and dies with it by cascade, but a dangling id must
  // read as "the replacement is gone" rather than taking this row with it.
  //
  // Deliberately not in PROPOSAL_BASE_COLUMNS, for `guards_json`' reason above.
  addColumn(db, "chat_proposals", "superseded_by", "TEXT");

  // A proposal to press Run on a saved workflow: the workflow it names, the
  // text the chat wrote for that workflow's declared inputs, and which of its
  // saved folders the press works in, as one JSON blob
  // `{workflowId, values, folder}`. Null on every other kind, for `graph`'s
  // reason. The values and the folder are frozen here because the card spells
  // them out; the workflow is an id read live, `schedule`'s split.
  //
  // The target is in the blob rather than in `workflow_id`, although that is
  // where it ends up: that column says what an approval *became*, every reader
  // links to it as something that exists, and `markProposal` rewrites it on
  // every decision — so a card that failed would lose the one thing saying
  // which workflow it was about.
  //
  // `instance_id` is what approving one became: the `workflow_instances` row
  // that press of Run created, beside the `workflow_id` it was a press of.
  // Not a foreign key, `run_id`'s rule: deleting a workflow takes its
  // instances with it, and a dangling id must read as "that record is gone"
  // rather than take the proposal with it.
  //
  // Neither carries a guard. A value is work text — `startWorkflow` pastes it
  // into a run or orchestrator block's task and standing instructions and
  // nowhere else — and the folder is refused unless it is exactly an entry a
  // person saved on the workflow.
  //
  // Deliberately not in PROPOSAL_BASE_COLUMNS, for `guards_json`' reason above.
  addColumn(db, "chat_proposals", "workflow_run", "TEXT");
  addColumn(db, "chat_proposals", "instance_id", "TEXT");

  // A template-edit proposal's template id and its name, prompt and model as
  // they read when the card was written and as the chat would have them, as
  // one JSON blob `{templateId, before, after}`. Null on every other kind, for
  // `graph`'s reason. Both halves are frozen because the card is a diff: the
  // "after" is exactly what approval writes, and the "before" is what it
  // requires the template still to say, so a template edited while the card
  // waited is refused rather than overwritten with text nobody compared it to.
  // The id is in the blob rather than in `template_id`, which every reader
  // takes for the template a *run* inherits its guards from.
  //
  // Deliberately not in PROPOSAL_BASE_COLUMNS, for `guards_json`' reason above.
  addColumn(db, "chat_proposals", "template_edit", "TEXT");

  // The order a chat's messages were written in, because `ts` does not decide
  // it: `finishTurn` appends the reply, an error and a denial note inside one
  // synchronous block, so they routinely share a millisecond, and the primary
  // key they were then ordered by is a random UUID — a coin toss rather than a
  // tiebreak, which rendered a footnote above the message it annotates and so
  // reversed what the operator was being told. Recorded rather than taken from
  // `rowid`, which SQLite is free to renumber on a VACUUM or a table rebuild.
  //
  // The backfill is the *existing* rows' order: `rowid` on a table nothing has
  // rebuilt is the order they were inserted, so a deployed thread keeps the
  // order it was written in. It runs on every boot rather than only on the one
  // that adds the column — it is a scan of a small table, and it repairs a null
  // rather than leaving a message to sort to the top of a thread. `seq` must be
  // set by every insert; `appendMessage` is the only one there is.
  addColumn(db, "chat_messages", "seq", "INTEGER");
  db.exec("UPDATE chat_messages SET seq = rowid WHERE seq IS NULL");

  // Here rather than beside the other indexes above, because `seq` is a column
  // this function adds and the block up there runs before it exists.
  //
  // It is what makes the chat page's cursor a bound rather than a filter. The
  // page polls one thread every three seconds for as long as it is open, and
  // asks for the messages past the highest `seq` it holds; on
  // `idx_chat_messages_chat(chat_id, ts)` SQLite answers that by walking every
  // row of the thread, discarding all but the new ones and then sorting what
  // survives in a temp B-tree — so the work per poll still grew with the
  // conversation and only the *response* was small. Measured on a 500-message
  // thread: `SEARCH … USING INDEX idx_chat_messages_chat (chat_id=?)` plus
  // `USE TEMP B-TREE FOR ORDER BY` for both the cursored and the whole-thread
  // read. With `(chat_id, seq)` both become a range scan in `seq` order over
  // exactly the rows asked for, and the sort disappears.
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_chat_messages_seq" +
      " ON chat_messages(chat_id, seq)",
  );

  // When the turn now in flight began, so a bound on a chat turn is enforceable
  // by something outside the closure that spawned it. Not `updated_at`, which
  // looks like the same instant and is not: the chat's own `save_template` tool
  // appends a system message mid-turn, and every such append would push a
  // deadline out by however long the turn has already run. Null whenever no turn
  // is in flight. Since the bound became silence rather than duration this is
  // the page's elapsed clock and `staleTurn`'s fallback until the child's first
  // event lands in `partial_at`.
  addColumn(db, "chat_sessions", "turn_started_at", "INTEGER");

  // Which turn the row is in, so a settle can say which turn it belongs to.
  //
  // `finishTurn` latched on `status='thinking'` alone, and that is not an
  // identity: `endTurn` settles the row to `failed` and returns without waiting
  // for the child it signalled, `claimTurn` admits any status that is not
  // `thinking`, so a message sent inside the eight seconds of the signal ladder
  // puts the row back to `thinking` — and the *previous* turn's child then walks
  // through the latch and settles the new turn's row with its text, its cost and
  // its session id. The live turn is then unwatched (the sweeper reads
  // `thinking` rows), its own answer is discarded against an `idle` row, and the
  // one-billed-child guard is open because that guard reads the row.
  //
  // A counter rather than `turn_started_at`, which is otherwise written and
  // cleared in exactly the right places: it is `Date.now()`, and two turns
  // claimed inside one millisecond would share it. That is not hypothetical
  // here — a Stop and a re-send are both synchronous once `assistRefusal()`
  // has answered — and the failure it would reintroduce is the silent one this
  // column exists to close. Monotone per chat, so no value is ever reused.
  //
  // `NOT NULL DEFAULT 0` so every existing row already has a turn number, and
  // the rows that were `thinking` when it was added are failed out by
  // `reconcileChatsOnBoot` on the same boot: their children died with the
  // process that spawned them and no settle is coming for them.
  addColumn(db, "chat_sessions", "turn_seq", "INTEGER NOT NULL DEFAULT 0");

  // What the turn in flight has produced so far.
  //
  // The chat child used to print one JSON object when it exited, so all three
  // of these existed only in one process's memory until it did: a restart in
  // the middle lost the assistant's text entirely, lost the row that tells the
  // install's spend limit the money was spent, and lost the thread's running
  // total — while the money stayed spent. The child streams now, and these are
  // where each event lands before anything publishes it, which is `emit()`'s
  // persist-then-publish order arriving at the one path that never had it.
  //
  // All four are **per turn** and are cleared by `claimTurn` and by
  // `finishTurn`. `partial_text` is a live view and is never the stored
  // message: the settled thread still takes the CLI's own `result` string, so
  // what a finished turn looks like is unchanged.
  addColumn(db, "chat_sessions", "partial_text", "TEXT");
  addColumn(db, "chat_sessions", "partial_at", "INTEGER");
  addColumn(db, "chat_sessions", "turn_tokens", "INTEGER NOT NULL DEFAULT 0");
  // Priced by this app from the tokens above, so it is a **guard** figure and
  // is kept apart from `cost_usd` everywhere, exactly as `runs.spent_usd_est`
  // is kept out of `runs.spent_usd`. The CLI's own `total_cost_usd` is the
  // shown figure and only arrives with the final event.
  addColumn(db, "chat_sessions", "turn_cost_est", "REAL NOT NULL DEFAULT 0");
  // And what those estimates came to for turns that never settled at all —
  // accumulated across the thread's life, shown *beside* the total and never
  // folded into it, because no measured figure is ever coming for them.
  addColumn(db, "chat_sessions", "cost_usd_est", "REAL NOT NULL DEFAULT 0");
  // The last `total_cost_usd` the CLI reported under `session_id`, or null when
  // there is none to trust. On the pinned CLI that figure is cumulative across
  // a `--resume`d session — the ledger is restored from the transcript's
  // `cost-state` record — so a turn's own cost is the increase over this, and
  // banking the figure whole charged turn N for turns 1..N: a thread total
  // that grew quadratically and a `chat_turn_spend` that closed the install's
  // limit on money nobody spent. Nullable rather than defaulted to zero,
  // because zero is a figure: a thread that predates this column resumes a
  // session whose ledger is already non-zero, and null is what makes that one
  // turn bank the whole figure — the old over-count, once — rather than
  // subtracting from nothing it can name.
  addColumn(db, "chat_sessions", "session_cost_usd", "REAL");

  // That this instance was halted, by what, and when.
  //
  // `stopped_at` is the moment the door was closed rather than the moment the
  // last child died: a halt marks the row `stopping` and then walks the
  // members, and what the operator needs to know is when nothing further could
  // join. `stop_cause` is 'operator' or 'guard' and is what makes the three
  // ways a member run can end tellable apart on sight — the third is a run
  // stopped on its own page, which no instance records at all. `stop_reason`
  // carries a guard's verdict in full, here rather than copied onto every
  // member row, because it is one fact about one instance.
  addColumn(db, "workflow_instances", "stopped_at", "INTEGER");
  addColumn(db, "workflow_instances", "stop_cause", "TEXT");
  addColumn(db, "workflow_instances", "stop_reason", "TEXT");

  // Limits on a whole press of Run rather than on one block, as JSON — the
  // shape `runs.budget` already uses. Null on a row written before this
  // existed, which `normalizeInstanceBudget` reads as every limit off, the same
  // thing a saved workflow that sets none stores.
  //
  // Held in **two** places on purpose. `workflows.instance_budget` is the saved
  // configuration a person edits; `workflow_instances.instance_budget` is the
  // copy the instance was started under, taken once at instantiation. That is
  // the rule the graph blob beside it already follows, and it is what makes
  // editing a workflow unable to reach an instance that is already running —
  // including the guard the running instance is being measured against. There
  // is deliberately no route that writes the instance's copy.
  addColumn(db, "workflows", "instance_budget", "TEXT");
  addColumn(db, "workflow_instances", "instance_budget", "TEXT");

  // When the cycle named by `active_iteration` was spawned.
  //
  // The other half of the fact that column already carries, and it exists for
  // one reason: `telemetrySpendSince(runId, since)` needs a lower bound that
  // excludes the cycles already folded into `spent_usd`, and until now the only
  // thing holding one was a local variable inside `startRun`'s frame — reachable
  // by that run's own live guard and by nothing else. A workflow instance's
  // guard has to read the same figure for a *different* run, so the bound moves
  // onto the row. Stamped and cleared in exactly the three places
  // `active_iteration` is, and read only for a `running` row, since nothing
  // clears either when the container dies mid-cycle.
  addColumn(db, "runs", "active_started_at", "INTEGER");

  // The `--max-budget-usd` that cycle was spawned with, or null when it was
  // handed none. Stamped and cleared with `active_started_at`, for the one
  // reader that needs it: the install and instance limits sum every running
  // run's cycle in flight from telemetry the cycle can post itself, and this is
  // the most that cycle could really have spent — see `inFlightCostForOthers`.
  // Stored rather than recomputed from the row, because the guard figure the
  // remainder was taken from is a local in `startRun`'s frame.
  addColumn(db, "runs", "active_budget_usd", "REAL");

  // The orchestrator block that started this run, or the loop block whose pass
  // it is — null for a block a person wrote into the graph. A plain column
  // rather than a foreign key, the shape the run_id beside it already has: this
  // is a record of where a run came from, and it must keep reading true after
  // the block's row has gone.
  //
  // A loop's passes carry no pass number of their own: they are ordered by
  // `position`, which only ever increases, so pass N is the Nth row. Derived
  // rather than stored, the same choice `workflow_instances.status` makes for
  // 'stopped' — and it means nothing has to parse a number back out of a
  // node_id, which is the mistake `splitPatches` exists to avoid.
  addColumn(db, "workflow_instance_runs", "emitted_by", "TEXT");

  // The merge batch a merge block queued, or null for every other kind.
  //
  // The block's own row records that it merged and whether that worked; this
  // records *which branches*, by pointing at the rows the queue already writes
  // per branch. Kept rather than copied into the block, because those rows carry
  // git's own answer for each one and a second copy would be a second thing to
  // keep in step. A plain column for `emitted_by`'s reason: it must keep reading
  // true after the batch has been pruned.
  addColumn(db, "workflow_instance_blocks", "merge_batch_id", "TEXT");

  // What an orchestrator turn said, and what this app refused it — the two
  // halves of "why did this block start nothing", neither of which was recorded
  // anywhere.
  //
  // The turn's own system prompt asks it to reply with what it emitted and what
  // it deliberately left out, and that reply was read off stdout and dropped on
  // the floor: a block that spent money and started no runs left a row saying
  // `emitted`, zero runs, no error and no sentence, which is bit-for-bit what a
  // block that decided there was nothing to do leaves. `reply` is the model's
  // own voice, verbatim; `notes` is this app's — an emit_runs call it refused,
  // a tool call the CLI declined, an instance guard it could not read. Kept
  // apart on purpose, and apart from `error`, which means the turn *failed*:
  // "it said there was nothing worth doing" and "it tried and we said no" are
  // different answers to the operator's question and only one of them is about
  // the model.
  addColumn(db, "workflow_instance_blocks", "reply", "TEXT");
  addColumn(db, "workflow_instance_blocks", "notes", "TEXT");
  // What a deciding turn recorded beside its runs, written in the same UPDATE as
  // `emitted_specs` so there is one place a decision lives: JSON
  // `{"setAside":[{taskId,decision,reason}],"workComplete":string|null}`. NULL is
  // none, and is every row from before the column existed.
  addColumn(db, "workflow_instance_blocks", "plan_notes", "TEXT");

  // What a block turn cost when the CLI never got as far as saying.
  //
  // `runs.spent_usd_est` for a block, and held apart from `cost_usd` for the
  // same reason: a turn whose child was killed, crashed or timed out produces
  // no `result` event, so `total_cost_usd` never arrives, and the tokens it
  // burned before dying were still billed. `cost_usd` stays a floor of what a
  // CLI itself measured; this is our own price for the usage the stream did
  // report, and only the guard adds the two.
  //
  // `cost_unreported` counts those turns rather than deriving the fact from a
  // zero, because both readings can legitimately be 0: a turn killed before its
  // first assistant event leaves no usage to price either, and "nothing was
  // measured" must not read as "it cost nothing".
  addColumn(db, "workflow_instance_blocks", "cost_usd_est", "REAL NOT NULL DEFAULT 0");
  addColumn(
    db,
    "workflow_instance_blocks",
    "cost_unreported",
    "INTEGER NOT NULL DEFAULT 0",
  );

  // The pass after which a looping loop block ends, when the operator asked it
  // to finish the pass in flight and start no more.
  //
  // A column rather than a field of the graph blob: the instance's graph is a
  // frozen copy of what was saved, and this is a fact about the press of Run
  // that no edit of the workflow may reach. Persisted rather than held in
  // memory because a restart reconciles a `looping` block, and a request that
  // lived only in the process would be lost across it — the loop would carry on
  // taking passes the operator had already said to stop. Null is "keep going",
  // and every row written before the column existed reads that way.
  addColumn(db, "workflow_instance_blocks", "stop_after_pass", "INTEGER");

  // When a gate block was reached and began waiting for a person. A gate is a
  // `waiting` row for the whole of that wait, so the status cannot say whether
  // it has been reached yet; this can, and it is what lets the notification go
  // out once, the boot sweep spare the row, and the page offer Continue. Null
  // on every other kind and on a gate not yet reached.
  addColumn(db, "workflow_instance_blocks", "held_at", "INTEGER");

  // Whether a restart failed this block, rather than its own work: a merge,
  // deliver or deciding turn the boot found `thinking`, or a loop whose pass
  // the restart cut off. `runs.restart_closed` one table over and for its
  // reason — `error` is prose, and a failed merge, deliver or loop satisfies
  // `on-finish`, so without a fact the scheduler can read, a restart that
  // spared the instance (a gate held, a member kept, new work held) left the
  // next advance to start what was behind it on work that died with the
  // container. Read only beside `status = 'failed'`; a retry or pick-up that
  // puts the block back clears it.
  addColumn(
    db,
    "workflow_instance_blocks",
    "restart_closed",
    "INTEGER NOT NULL DEFAULT 0",
  );

  // Whether this run was closed out because the server went down under it,
  // rather than for any reason of its own.
  //
  // A flag rather than a reading of `stop_reason`, which is prose: it is
  // user-visible copy and the one thing in this codebase that must never
  // become a parse — `reported_done` exists as its own column for exactly that
  // reason one table over. And it has to be a *fact about the ending* rather
  // than a status, because a restart now produces two of them: a run the
  // shutdown handler stopped cleanly, and a run `reconcileOnBoot` failed
  // because the process never got that far.
  //
  // What reads it is the one thing an operator could not do before — see that
  // twenty-five runs are sitting recoverable, and pick them all up, without
  // opening twenty-five pages. `reopenRun` clears it, so the count is what is
  // still outstanding rather than a history of every restart this install has
  // ever had.
  addColumn(db, "runs", "restart_closed", "INTEGER NOT NULL DEFAULT 0");

  // Whether the shutdown that closed this run out cut off a work cycle, rather
  // than catching the run between cycles or in its pre-cycle scan.
  //
  // Its own column because `restart_closed` cannot say it and the status cannot
  // either: `shutdownRuns` marks every `running` row, and every one whose loop
  // then ends on the shutdown's interrupt ends `stopped` through
  // `interruptOutcome`, whether its child was mid-tool-call or it had not
  // spawned one yet. `reopenRun` tells only the first kind that
  // its cycle did not finish, and saying so to the second would be false. Rows
  // `reconcileOnBoot` fails are not flagged here — `failed` with
  // `restart_closed` already names them — so this is written by the shutdown
  // alone and cleared by `reopenRun` beside `restart_closed`.
  addColumn(db, "runs", "restart_cut_cycle", "INTEGER NOT NULL DEFAULT 0");

  // When an operator set this run aside — "leave this one alone".
  //
  // Both bulk pick-ups act on a *set*: the restart notice on every
  // `restart_closed` row, and the fleet's on every terminal run the page is
  // displaying. So a run somebody had deliberately stopped was swept back into
  // work by a press aimed at the twenty-four beside it, and there was nothing
  // an operator could say to stop that short of never using either button.
  //
  // A fact about the operator's intent, and deliberately not about the ending:
  // it leaves `status`, `stop_reason` and `restart_closed` exactly as they were,
  // so putting the run back restores the row it already had rather than a state
  // it was never in. Which is also why the two bulk readers *filter* on it
  // rather than clearing anything — a run set aside and then put back is in the
  // restart notice again, because the restart is still holding it up.
  //
  // Nullable rather than a flag, for `reopened_at`'s reason: when somebody
  // decided this is the only thing separating a run held back on purpose from
  // one nobody has looked at yet. `reopenRun` clears it, because picking a run
  // up by hand is that decision being taken back.
  addColumn(db, "runs", "set_aside_at", "INTEGER");

  // Which gate this run came through, and the record that authorised it.
  //
  // Runs arrive from five routes and three of them start an agent with nobody
  // at the keyboard, so "who started this" had no answer at all: provenance was
  // a deduction across chat_proposals, workflow_instance_runs and
  // workflow_instance_runs.emitted_by, absence in all three was ambiguous
  // between the run form and a run picked up by hand, and none of it survived
  // deleting the chat or workflow it came from.
  //
  // Written once, by `createRun`, and never rewritten — `origin` answers "which
  // route created this", so a query grouped by it over a time range has to keep
  // meaning that. Picking a finished run up again is a different act and gets
  // `reopened_at` below rather than overwriting this. The single exception is
  // the one-off correction after the instance columns below.
  //
  // Plain columns, `emitted_by`'s rule: a proposal id or an instance id here is
  // a record of where a run came from and must keep reading true after that row
  // has gone, so neither is a foreign key and neither cascades.
  addColumn(db, "runs", "origin", "TEXT");
  addColumn(db, "runs", "origin_ref", "TEXT");
  // When a person last put this terminal run back in the queue. The other half
  // of the question `origin` answers: a run created by the form at 09:00 and
  // reopened at 02:00 is two authorisations, and overwriting the first with the
  // second would lose the one the column exists for.
  addColumn(db, "runs", "reopened_at", "INTEGER");
  // When this run last entered `queued`, which `/api/status` ages its oldest
  // queued run from. Not `created_at`: a parked run that resumes, a dependent
  // released, a stack wait that ends and a pick-up all rejoin the queue with
  // `created_at` deliberately untouched so `promoteQueued` keeps them in FIFO
  // order, and aged from it a run that worked two cycles three days ago read as
  // "queued and never started" the second it came back. A row created or picked
  // up into `waiting` is stamped when it is released, not before. Backfilled
  // from `created_at`, the only entry an older row can name, in one transaction
  // with the ALTER for `refusal_pauses`' reason.
  db.transaction(() => {
    if (addColumn(db, "runs", "queued_at", "INTEGER")) {
      db.exec("UPDATE runs SET queued_at = created_at");
    }
  })();

  // What the agent said when it reported it could not finish — the whole content
  // of the `needs-review` ending, and the reason an operator was asked to look.
  //
  // `runs.status` carries no CHECK constraint, so the new status itself is
  // additive at the schema level and this column is the only statement the
  // migration needs: `addColumn` reads the live schema, is not keyed on
  // `SCHEMA_VERSION` and destroys nothing, so it needs no transaction and no
  // version bump — that constant records that a *rebuild* completed, and this is
  // not one.
  addColumn(db, "runs", "needs_review_reason", "TEXT");

  // How the run ended, as one of `RunEndingCode`'s members, written by the
  // branch that ended it — because `status` cannot say it and `stop_reason`,
  // which can, is prose that must never be parsed (see `restart_closed` above).
  //
  // Nullable with no default, and that is the load-bearing part. `reported_done`
  // arrived `NOT NULL DEFAULT 0`, so a row written before it that did report
  // DONE reads as one that did not, and nothing can tell the two apart. Null
  // here says "not recorded" and nothing else, so a row older than this column
  // reads as an unknown ending rather than as any code — and so does a row a
  // later `break` forgot to label, which is the failure to look for. Not
  // backfilled for the same reason: the only source for it is the prose.
  addColumn(db, "runs", "ending_code", "TEXT");

  // Superseded by `run_tasks` below and no longer written or read; kept because
  // dropping it is a rebuild and a rolled-back image still reads it. What
  // follows is what it was.
  //
  // The task on the board this run was started for, by id, or null.
  //
  // The other end of `chat_proposals.task_id` and of an emitted spec's own
  // `taskId`: the proposal or the spec records which task the work came off, and
  // this is what survives into the run so the run's page and the board row can
  // both name the other. Written once, beside the insert, by the two doors that
  // create a run from something naming a task — never by `createRun`, which
  // knows nothing about the board and must keep knowing nothing: a run's loop,
  // its guards, its occupancy and its budget do not read this column and adding
  // one that did is the day a task starts being a run.
  //
  // A record and not a trigger. Nothing derives a task's status from the run
  // named here — a run can complete and still not have done the thing, so
  // closing stays with the run that did the work (through
  // `taskTransitionRefusal`, in its own name) or with the operator.
  //
  // Not a foreign key, `origin_ref`'s rule: the operator deletes tasks and
  // nothing deletes runs, so a cascade here would describe a deletion that never
  // happens in one direction and destroy a run's provenance in the other.
  addColumn(db, "runs", "task_id", "TEXT");
  // What this run's repository git directory held at its start — the
  // command-bearing configuration keys, `hooks/` and `info/attributes` — and
  // what its end found changed there (`gitDirWatch.ts`). JSON, and on the row
  // rather than in a file or in memory: a run parks and resumes across
  // restarts, and the baseline must still be the one taken before its first
  // cycle when the run finally ends; on the row it is also gone when retention
  // deletes the run, with nothing of its own to expire. Written outside
  // `createRun`, by the loop's start and after its terminal status write, so
  // neither read is inside the folder claim's no-`await` window.
  addColumn(db, "runs", "git_dir_baseline", "TEXT");
  addColumn(db, "runs", "git_dir_report", "TEXT");
  // "Which runs were started for this task", which is the board row's own read
  // and the one that must not be a scan of every run the install has ever held.
  // Partial, because the column is null on nearly every row: the index then
  // holds one entry per run that came off the board rather than one per run.
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_id) WHERE task_id IS NOT NULL",
  );

  // The same pair for an instance, so a node created *later* — a deferred one,
  // behind an orchestrator block's decision — records the trigger the press of
  // Run had rather than guessing. A scheduled instance's late nodes are still
  // the schedule's.
  addColumn(db, "workflow_instances", "origin", "TEXT");
  addColumn(db, "workflow_instances", "origin_ref", "TEXT");

  // The folders a press of Run may choose among, as a JSON list of
  // `{mountId, folder}`, and the one an instance was started against. Null on
  // every row written before this, which reads as "no list" and "no choice":
  // such a workflow's blocks each name their own folder and Run asks nothing,
  // exactly as before. Two places for the instance budget's reason — the
  // workflow's is what a person edits, the instance's is what this press of
  // Run chose, and no route writes the instance's copy.
  addColumn(db, "workflows", "folders", "TEXT");
  addColumn(db, "workflow_instances", "chosen_folder", "TEXT");

  // The free-text inputs a workflow asks for at Run, as a JSON list of
  // `{name, label, required, defaultValue}`, and what one press resolved for
  // them, as a JSON list of `{name, label, value}`. Null on every row written
  // before this, which reads as "declares none" and "resolved none": such a
  // workflow's Run asks nothing and `{{x}}` in its blocks is literal text,
  // exactly as before. The instance's column is a record and nothing more —
  // the values are already in its `graph` blob, pasted in once at
  // `startWorkflow` — kept so the page can say what was typed after the
  // workflow's inputs have been edited, and no route writes it.
  addColumn(db, "workflows", "variables", "TEXT");
  addColumn(db, "workflow_instances", "variable_values", "TEXT");

  // The chat proposal whose approval was this press of Run, or null for a
  // press typed on the workflow's page, a schedule's, and every instance from
  // before the column. Beside `origin` rather than a value of it: such a press
  // *is* a press of Run on a workflow, and everything keyed on
  // `origin = 'workflow'` — its members' own `runs.origin`, the backfill below
  // — has to go on reading it as one. What the column adds is which gate the
  // text came through, recorded at the press rather than deduced: the same
  // instance with input text a model wrote must not read, months later, as one
  // a person typed. A plain TEXT and deliberately not a foreign key,
  // `runs.origin_ref`'s rule — `chat_proposals` rows go by cascade when their
  // chat is deleted, and this has to outlive that. No route writes it.
  addColumn(db, "workflow_instances", "proposal_id", "TEXT");

  // The one correction ever made to `runs.origin` after the fact, and the only
  // rewrite of it that should exist. Until `INSTANCE_COLUMNS` selected the
  // instance's own `origin`, every run a *scheduled* instance created after
  // `startWorkflow` returned — a node behind an orchestrator or merge block, a
  // loop pass member — was written `workflow` with the instance id as its
  // reference, so the run page told the operator a person had pressed Run for
  // work nobody was there for. In such an instance no member can legitimately
  // read `workflow` (the pass creator writes `schedule`, a block's emissions
  // `orchestrator-block`), so this join selects exactly the wrong rows.
  //
  // It keys on the instance's *own* `origin = 'schedule'` and nothing looser:
  // an instance whose origin is NULL predates the column and really was a press
  // of Run, and a `workflow` one was too. Idempotent because the rows it writes
  // no longer match its WHERE, so every later boot changes nothing — which is
  // also why it needs no `SCHEMA_VERSION` bump and no transaction (one
  // statement).
  db.exec(`
    UPDATE runs
       SET origin = 'schedule',
           origin_ref = (SELECT i.origin_ref FROM workflow_instances i
                          WHERE i.id = runs.origin_ref)
     WHERE origin = 'workflow'
       AND origin_ref IN (SELECT id FROM workflow_instances
                           WHERE origin = 'schedule')
  `);

  // Mutating HTTP requests: what was asked, of what, by whom, from where.
  //
  // Nothing recorded an authenticated request anywhere, so a burst of runs
  // created with a stolen token was indistinguishable from a busy afternoon and
  // a compromise could not be scoped after the fact.
  //
  // What it deliberately does *not* hold: request bodies, query strings,
  // cookies, tokens, prompts. A body here would carry the prompt of every run
  // and the password of every login, and a query string is where a credential
  // ends up when somebody puts one there by mistake. `actor` names *how* a
  // caller authenticated and never with what.
  db.exec(`
    CREATE TABLE IF NOT EXISTS request_log (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      ts          INTEGER NOT NULL,
      method      TEXT NOT NULL,
      path        TEXT NOT NULL,
      status      INTEGER NOT NULL,
      -- The id the request named, or the one it created. Null where a route
      -- affects no single row.
      subject     TEXT,
      -- 'session' | 'bearer' | 'capability' | 'open' — how, never with what.
      actor       TEXT NOT NULL,
      address     TEXT,
      duration_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_request_log_ts ON request_log(ts);
  `);

  // What one chat turn cost, and when.
  //
  // `chat_sessions.cost_usd` beside it is a running total over the whole life
  // of a thread, and it was the only chat figure recorded anywhere — so the
  // install's spend limit, which is a reading over a rolling 24 hours, summed
  // that column bounded on `updated_at` and charged a fortnight of
  // conversation to the window the moment one four-cent message was sent into
  // an old thread. Over-counting is the safe direction for a limit (see
  // `installSpend`), but that is over-counting with no upper bound at all:
  // a limit on the install's whole history wearing a 24-hour label, closing
  // every door in the app and ending the runs already in flight at their next
  // pre-cycle guard.
  //
  // The running total stays exactly what it is. The chat page displays it, and
  // a column that quietly began meaning something narrower would be the worse
  // repair. This is written beside it inside the same `finishTurn` latch, so a
  // late settle that moves no total writes no row here either.
  //
  // A thread that predates this table has no rows in it, and reading that as
  // "$0 spent" would *widen* the limit on the boot that upgrades — the one
  // direction a limit must never move by accident. So every thread with a
  // total is backfilled as a single turn at its `updated_at`, which is
  // bit-for-bit what the old query counted, and ages out of the window within a
  // day on its own. The probe and the CREATE are one transaction because they
  // are one decision: a crash between them would leave the table present, the
  // backfill skipped for ever, and the reading short by everything this install
  // had spent on chat before the upgrade.
  const chatTurnSpendExisted = tableExists(db, "chat_turn_spend");
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS chat_turn_spend (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id  TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
        -- When the turn settled, which is the instant the window bound is
        -- applied to. Not the chat's updated_at, which moves again every time
        -- anything at all is appended to the thread.
        ts       INTEGER NOT NULL,
        cost_usd REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chat_turn_spend_ts ON chat_turn_spend(ts);
    `);
    // A row the CLI never reported a cost for, priced by this app instead.
    //
    // Before the chat child streamed, a turn lost to a restart wrote no row
    // here at all, so the install's rolling limit never learned that the
    // money had been spent — the one direction a limit must never move by
    // accident. `reconcileChatsOnBoot` writes the estimate it was left with
    // instead, and marks it, so `installSpend` can put it in the guard figure
    // and keep it out of the shown one. Both readings stay honest and neither
    // has to guess which rows are which.
    addColumn(db, "chat_turn_spend", "estimated", "INTEGER NOT NULL DEFAULT 0");
    if (!chatTurnSpendExisted) {
      db.prepare(
        `INSERT INTO chat_turn_spend (chat_id, ts, cost_usd)
         SELECT id, updated_at, cost_usd FROM chat_sessions WHERE cost_usd > 0`,
      ).run();
    }
  })();

  // One row per outbound notification attempt — see `notify.ts`.
  //
  // The table is what makes the webhook safe to depend on rather than a thing
  // that appears to work. Delivery is fire-and-forget by construction (an
  // `await` on that path would put a run ending behind a receiver's DNS
  // lookup), so a receiver that has been answering 404 for a week produces
  // exactly the same silence as a fleet with nothing wrong — and an operator who
  // stopped watching the runs page because the notifications were arriving is
  // precisely the person that silence misleads. `webhookHealth` derives the
  // consecutive-failure count `/api/status` reports from these rows, from the
  // table rather than from a counter in memory, because "dead since Tuesday" has
  // to survive a restart.
  //
  // `http_status` is 0 when the request never got one at all: DNS, a refused
  // connection, the five-second timeout. `error` is truncated and never a stack.
  // Bounded on every insert in `recordDelivery`, `request_log`'s pattern.
  db.exec(`
    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      ts          INTEGER NOT NULL,
      -- The run the notification was about. A plain column and not a foreign
      -- key: nothing deletes a runs row (see retention.ts), so a cascade would
      -- describe a deletion that does not happen, and this table outliving a run
      -- it names is the harmless direction.
      run_id      TEXT NOT NULL,
      event       TEXT NOT NULL,
      http_status INTEGER NOT NULL,
      ok          INTEGER NOT NULL,
      error       TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_ok ON webhook_deliveries(ok, id);
  `);

  // **The context pruner's tables, kept for their history only.** `winnow` was
  // removed on 2026-11-08. Nothing writes or reads `prune_receipts`,
  // `context_compositions`, `context_composition_children`, `resume_probes`,
  // `fork_attempts` or `prune_decisions` since, except the
  // retention sweep that ages the composition rows out. Their statements stay
  // because this function is idempotent DDL over an existing store: dropping
  // the tables would delete measurements `docs/verification/` cites, and that
  // is the operator's call, not a migration's. The comments below describe
  // what was written while the pruner ran.
  //
  // What a context prune took out, per prune.
  //
  // Its own table rather than a `run_events` row, and the reason is retention:
  // events expire on their own horizon (`retention.ts`), and the KPI these rows
  // answer is a weekly one. A figure that silently stopped covering the whole
  // week because the evidence behind its first days had been swept is worse than
  // no figure — it would read as pruning having got less effective.
  //
  // **Tokens, never bytes.** Measured on this install, winnow frees 3.4× more
  // file than it removes from what is actually sent, because most of what it
  // takes out is the `toolUseResult` envelope the CLI writes and never
  // transmits. `contextPruning.ts` computes both readings from `message` content
  // alone and only those land here.
  //
  // `tokens_after` is stored rather than derived from the other two because it
  // is what the next cycle actually carries, and a later change to how removal
  // is counted must not silently move a figure already written. It is *not* what
  // the payback test reads — that one wants `tokens_before`, the suffix as it
  // stood before the cut (contextPruning.ts's `paybackTurns`).
  //
  // `model` so a receipt can be priced at the rate that actually applied: a
  // rate looked up at read time prices last week's prune at this week's list.
  db.exec(`
    CREATE TABLE IF NOT EXISTS prune_receipts (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      ts             INTEGER NOT NULL,
      -- A plain column, on webhook_deliveries.run_id's reasoning: nothing
      -- deletes a runs row, so a cascade would describe a deletion that never
      -- happens.
      run_id         TEXT NOT NULL,
      -- 'boundary' or 'early-end'. Load-bearing rather than descriptive: only
      -- the second one pays an invalidation, because the first rides a rewrite
      -- that was going to happen anyway.
      trigger        TEXT NOT NULL,
      tier           TEXT NOT NULL,
      tokens_before  INTEGER NOT NULL,
      tokens_after   INTEGER NOT NULL,
      tokens_removed INTEGER NOT NULL,
      model          TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_prune_receipts_ts ON prune_receipts(ts);
    CREATE INDEX IF NOT EXISTS idx_prune_receipts_run ON prune_receipts(run_id, ts);
  `);

  // The two pointer holdouts' evidence, kept where no sweep reaches it.
  //
  // `run_events` is where a holdout's outcome lives — what a run's prompt
  // named, and what it then opened — and `sweepRunEvents` deletes it thirty days
  // after it was written. The analysis needs the first month of the experiment
  // at its end, so `holdoutExport.ts` copies the facts out before the sweep and
  // these tables are on `prune_decisions`' ticket, not `context_samples`': they
  // are never swept. A row is a settled fact about a permanent `runs` row, and a
  // tool event keeps five short fields of the payload, not the payload.
  //
  // Plain `run_id` columns with no REFERENCES, on `prune_receipts`' reasoning: a
  // cascade would describe a deletion that never happens, and the one thing
  // these tables must not do is lose their rows with anything.
  //
  // JSON columns are arrays or objects written once and read whole
  // (`json_each` reaches inside). A column that is NULL was never recorded; an
  // empty array is a recorded "none". The two are different answers and the
  // abstention rate is the difference.
  db.exec(`
    CREATE TABLE IF NOT EXISTS holdout_runs (
      run_id                   TEXT PRIMARY KEY,
      exported_at              INTEGER NOT NULL,
      -- Set once the run was settled when it was last exported. A run with this
      -- set is skipped until it is picked up again, so a pass made after its
      -- events were swept cannot overwrite what an earlier one kept.
      finalized_at             INTEGER,
      -- The earliest event of this run that survived to the first export. Older
      -- than created_at + the run's first cycle means the run was whole; later
      -- means the sweep had already taken its head.
      first_event_ts           INTEGER,
      repository               TEXT,
      folder                   TEXT NOT NULL,
      folder_repo              TEXT,
      repo_root                TEXT,
      provider                 TEXT,
      model                    TEXT,
      status                   TEXT NOT NULL,
      stop_reason              TEXT,
      created_at               INTEGER NOT NULL,
      started_at               INTEGER,
      finished_at              INTEGER,
      max_iterations           INTEGER NOT NULL,
      iterations               INTEGER NOT NULL,
      spent_usd                REAL NOT NULL,
      spent_tokens             INTEGER NOT NULL,
      reported_done            INTEGER NOT NULL,
      continues_run            TEXT,
      origin_ref               TEXT,
      isolation                TEXT,
      prompt_chars             INTEGER NOT NULL,
      -- runs.live_siblings: the runs live on the repository when this one started.
      live_siblings            TEXT,
      -- The prior-read pointer. NULL arm means the run was not considered.
      prior_read_arm           TEXT,
      -- 'logged' when an iteration event said it, 'derived' when the arm was
      -- recomputed from the id because the event is gone.
      prior_read_arm_source    TEXT,
      -- 'id' when the arm is a hash of this run's own id, 'parent' when it was
      -- inherited down a continues_run chain. NULL on an event from before the
      -- distinction existed, which is always 'id'.
      prior_read_arm_basis     TEXT,
      prior_read_arm_by_id     TEXT,
      -- 'rolling' for the ranking that drifted with the last hundred runs,
      -- 'snapshot@<ms>' for the fixed object each repository has been shown since.
      prior_read_treatment     TEXT,
      -- The top-20 as [{path, runs}], for both arms. 'logged' is what the run was
      -- shown or held back from; 'recomputed' is rebuilt from the events that
      -- survived, without the existence filter the run itself applied.
      prior_read_ranking       TEXT,
      prior_read_ranking_source TEXT,
      prior_read_ranking_runs  INTEGER,
      prior_read_ranking_reads INTEGER,
      -- The vault pointer. NULL arm means no iteration event recorded one.
      vault_arm                TEXT,
      -- [[id, arm|null]] of the hundred preceding runs on the repository, and
      -- [[id, arm|null]] of those whose [started_at, finished_at] overlapped.
      preceding_runs           TEXT,
      overlapping_runs         TEXT,
      tool_error_count         INTEGER NOT NULL DEFAULT 0,
      subagent_count           INTEGER NOT NULL DEFAULT 0,
      -- [{ts, subtype, costUSD, numTurns, durationMs}] of the run's result events.
      results                  TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_holdout_runs_repo ON holdout_runs(repository, created_at);

    CREATE TABLE IF NOT EXISTS holdout_cycles (
      -- run_events.id of the iteration event, which is what makes a re-export a no-op.
      event_id                 INTEGER PRIMARY KEY,
      run_id                   TEXT NOT NULL,
      ts                       INTEGER NOT NULL,
      n                        INTEGER,
      resuming                 TEXT,
      prompt_chars             INTEGER NOT NULL,
      prior_read_arm           TEXT,
      -- How many files the block named or would have named, and which, as [{path, runs}].
      prior_read_count         INTEGER,
      prior_read_files         TEXT,
      prior_read_snapshot_at   INTEGER,
      -- Repository-relative paths the prompt names: the pointer's own block, and
      -- everything else in it, which is the brief's.
      prompt_block_paths       TEXT,
      prompt_brief_paths       TEXT,
      vault_arm                TEXT,
      vault_paths              TEXT,
      vault_cost_usd           REAL,
      -- The notes the gate was shown, [path], or NULL when the event did not say.
      vault_candidates         TEXT,
      -- 'picked', 'none-no-candidates', 'none-declined', 'none-unsplit' (an event
      -- from before the two were told apart), 'failed' or NULL for no vault record.
      vault_outcome            TEXT,
      vault_failure            TEXT,
      vault_root               TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_holdout_cycles_run ON holdout_cycles(run_id, ts);

    CREATE TABLE IF NOT EXISTS holdout_tool_events (
      event_id                 INTEGER PRIMARY KEY,
      run_id                   TEXT NOT NULL,
      ts                       INTEGER NOT NULL,
      name                     TEXT NOT NULL,
      -- file_path, notebook_path or path, as the call carried it: absolute.
      path                     TEXT,
      pattern                  TEXT,
      glob                     TEXT,
      -- NULL for the main thread; a sub-agent's call carries its Task call's id.
      parent_tool_use_id       TEXT,
      in_vault                 INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_holdout_tool_events_run ON holdout_tool_events(run_id, ts);
  `);

  // The ranking the prior-read pointer shows a repository, fixed the first time
  // a run on it asks. One row per repository and never swept: it is the
  // experiment's treatment, and the analysis reads it beside the runs that were
  // shown it. `taken_at` is the stated time; `source_runs`/`source_reads` say how
  // much untreated history it was ranked from.
  db.exec(`
    CREATE TABLE IF NOT EXISTS prior_read_snapshots (
      repository   TEXT PRIMARY KEY,
      taken_at     INTEGER NOT NULL,
      ranking      TEXT NOT NULL,
      source_runs  INTEGER NOT NULL,
      source_reads INTEGER NOT NULL
    );
  `);

  // The runs live on the repository when this run started, as a JSON array of
  // ids. NULL is "not recorded" (the run predates the column, or has no
  // repository); '[]' is a recorded "none". Written once, by the run loop, at
  // the start of the run's first segment: realised concurrency is the thing the
  // holdout's interference test needs, and reconstructing it from
  // [started_at, finished_at] afterwards counts a parked run as live.
  addColumn(db, "runs", "live_siblings", "TEXT");

  // 'none' for a run started without the knowledge this install hands runs: no
  // Claude Code auto-memory, no vault project note and no vault pointer. NULL
  // is the default, every run before the column included. It exists so the
  // same task can be run with and without that knowledge and the two compared;
  // between different tasks the cost varies far more than any note moves it.
  addColumn(db, "runs", "knowledge", "TEXT");

  // How full a live run's context was, sampled over the run's life.
  //
  // A run in flight had no readable answer to that at all: the reading was
  // already being taken once a live-guard tick per run and then thrown away by
  // the ceiling comparison, which discards every value *below* the ceiling —
  // which is every value an occupancy graph is made of.
  //
  // **`tokens` is the API-visible currency (`apiContextTokens`), the same basis
  // the ceiling acts on** — never `contextTokens`, which `prune_receipts` uses.
  // The two are tens of thousands of tokens apart **in either direction** on
  // this install and the codebase treats mixing them in one arithmetic as a
  // bug, so the basis is named on the row rather than left to the reader:
  // `basis` is 'api' when a `usage` frame produced the number and 'transcript'
  // when `apiContextTokens` fell back to the byte estimate because the
  // conversation holds no usable frame yet. A series that silently mixed the
  // two would draw a cliff where only the measure changed.
  //
  // `frame_id` is the assistant `message.id` the reading came from, and it is
  // what makes the series a series rather than a flat duplicate: the tick is
  // time-based and one tool call can outlast several of them, so consecutive
  // reads routinely return the identical frame. A row is written only when the
  // underlying frame moves. Null when the frame carried no id, or under the
  // 'transcript' basis where there is no frame at all — those dedupe on
  // (basis, tokens) instead, which is the same statement one measure down.
  //
  // `turn_index` counts main-thread assistant turns, sidechain and `<synthetic>`
  // frames excluded exactly as `apiContextTokens` excludes them: a sub-agent's
  // turns are not this conversation's context. `turns_exact` is 0 when the
  // count is a **floor** — the tail scan is bounded at a megabyte, so a run
  // whose first sample lands on a transcript larger than that cannot know how
  // many turns preceded it. Once a floor, always a floor, since every later
  // advance is added to it. Carried rather than folded into the number, on
  // `metering.md`'s rule that an unknown must not render as a fact.
  //
  // Bounded twice: `CONTEXT_SAMPLES_PER_RUN` caps what one run may hold, oldest
  // first, and `sweepRunEvents` drops a settled run's samples on the same
  // horizon as the log they sit beside on the same page. Unlike `prune_receipts`
  // — a weekly KPI whose evidence must outlive the run — these are read only
  // while somebody is looking at that run, so they expire with its log rather
  // than outliving it.
  db.exec(`
    CREATE TABLE IF NOT EXISTS context_samples (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      ts          INTEGER NOT NULL,
      -- A plain column, on webhook_deliveries.run_id's reasoning: nothing
      -- deletes a runs row, so a cascade would describe a deletion that never
      -- happens.
      run_id      TEXT NOT NULL,
      -- The work cycle in flight when the reading was taken, 1-based. The
      -- loop's own counter rather than the runs row, which is written after a
      -- cycle ends and so lags a live sample by one.
      iteration   INTEGER NOT NULL,
      tokens      INTEGER NOT NULL,
      basis       TEXT NOT NULL,
      frame_id    TEXT,
      turn_index  INTEGER NOT NULL,
      turns_exact INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_context_samples_run ON context_samples(run_id, id);
    CREATE INDEX IF NOT EXISTS idx_context_samples_ts ON context_samples(ts);
  `);
  // The whole context window a Codex sample was measured against, as that CLI
  // reported it (`model_context_window`). Null on every Claude sample, which is
  // drawn against this app's own cycle ceiling instead — the two are different
  // lines and a chart must not draw one labelled as the other.
  addColumn(db, "context_samples", "window_tokens", "INTEGER");

  // What the window was made of when a reading was taken — `winnow context`,
  // at depth 1, one row per provenance per reading.
  //
  // A **second measure of the same window**, and the two anchor differently:
  // `context_samples.tokens` is read off the last main-thread `usage` frame
  // with sidechains excluded, where winnow anchors on the last priced request
  // in the file whatever wrote it. A sub-agent's own frames live in that same
  // file, so the two figures come apart for exactly as long as a sub-agent
  // runs — which on this install has been measured at 22 minutes. `window`
  // therefore stores winnow's own total rather than the sample's, so a
  // composition can be drawn against the total it actually apportions and a
  // divergence is visible instead of being averaged away. Nothing subtracts
  // one from the other.
  //
  // `label` and `kind` are winnow's own strings, stored rather than mapped to
  // an enum here: the tool owns that vocabulary, and a label this app did not
  // anticipate must render as itself rather than be binned as 'other' — the
  // same rule `PRUNE_TRIGGER` follows on the component side. `kind` is one of
  // exact / derived / estimated / residual and says how the figure was
  // reached, which is the one thing a stacked band cannot show.
  //
  // Bounded exactly as `context_samples` is: `CONTEXT_COMPOSITIONS_PER_RUN`
  // caps a run oldest-first, and the same `sweepRunEvents` horizon drops a
  // settled run's rows. The cap counts *readings* rather than rows, since one
  // reading writes a row per provenance and a cap on rows would truncate a
  // reading down the middle — a stacked area whose bands stop at different
  // moments is a picture of a conversation that never happened.
  db.exec(`
    CREATE TABLE IF NOT EXISTS context_compositions (
      id       INTEGER PRIMARY KEY AUTOINCREMENT,
      ts       INTEGER NOT NULL,
      -- Plain, on context_samples' reasoning: nothing deletes a runs row.
      run_id   TEXT NOT NULL,
      -- Which reading this row belongs to. One winnow context call writes
      -- several rows sharing this, and it is what lets the cap and every read
      -- treat a reading as the unit rather than the row.
      reading  INTEGER NOT NULL,
      -- The work cycle in flight, on context_samples.iteration's reasoning.
      iteration INTEGER NOT NULL,
      -- Winnow's own exact window on the request it anchored to. Not the
      -- sample's figure; see above.
      window   INTEGER NOT NULL,
      label    TEXT NOT NULL,
      tokens   INTEGER NOT NULL,
      kind     TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_context_compositions_run
      ON context_compositions(run_id, reading);
    CREATE INDEX IF NOT EXISTS idx_context_compositions_ts
      ON context_compositions(ts);
  `);

  // Every residual row taken again against its reading's window, on every boot.
  //
  // `parseComposition` used to floor every band at zero, the residual included,
  // and winnow's residual is negative wherever its estimates over-explain the
  // window — a third of sessions by winnow's own count, and every reading of a
  // run here once it carried tool traffic. A reading whose residual was clamped
  // has bands summing past its window, which the stack drew by clipping its top
  // bands to nothing, and the rows that repair it are the rows already here: the
  // window and every provenance on the reading are what winnow printed, so the
  // residual is the window less their sum (the derivation `parseComposition`
  // states, and why it differs from winnow's own node). Idempotent, since the
  // value is a function of rows this statement never changes; a scan per boot
  // of a table capped per run and swept with it, on `chat_messages.seq`'s terms.
  db.exec(`
    UPDATE context_compositions
       SET tokens = window - (
             SELECT COALESCE(SUM(o.tokens), 0)
               FROM context_compositions o
              WHERE o.run_id = context_compositions.run_id
                AND o.reading = context_compositions.reading
                AND o.kind <> 'residual'
           )
     WHERE kind = 'residual'
  `);

  // What one band is made of, for the newest reading of a run and no other.
  //
  // Its own table rather than more rows in the one above, and the separation is
  // the bound rather than tidiness. The series is capped in *readings* because
  // one reading is a handful of rows; putting the tree in it would make a
  // reading a hundred rows or a thousand, and every figure derived from that
  // table — the per-run cap's MAX(reading), the sweep's own row count, the
  // three-second poll's scan — would go on meaning what it meant before while
  // measuring something else.
  //
  // Replaced whole on every reading (recordComposition deletes the run's rows
  // and rewrites them in the same transaction), which is what bounds this by
  // *runs* rather than by readings × paths. Nothing caps how many distinct files
  // a run may touch, so a tree per reading is the one dimension with no ceiling
  // anywhere on this path. The trade is stated rather than hidden: this answers
  // what is in the window now and cannot answer what was in an earlier reading.
  //
  // Two levels, matching COMPOSITION_DEPTH's 3: `parent` is empty on a node
  // hanging straight off a provenance and carries the second level's own label
  // on the artefact below it. A label rather than a row id because the rows are
  // rewritten wholesale and an id would be a reference into a set that no longer
  // exists by the time anything read it.
  //
  // `repeat_count` is winnow's ×N, lifted off the label rather than left in it
  // — see `splitRepeat`. NULL where winnow attached none, which is every node
  // above the artefact level and every artefact seen once. NULL is "winnow said
  // nothing here"; a 1 in its place would be this app asserting a count winnow
  // never printed.
  db.exec(`
    CREATE TABLE IF NOT EXISTS context_composition_children (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      ts         INTEGER NOT NULL,
      -- Plain, on context_compositions' reasoning.
      run_id     TEXT NOT NULL,
      -- The reading these belong to, so a read can refuse a tree that describes
      -- a stack it did not return rather than hang it on the wrong one.
      reading    INTEGER NOT NULL,
      -- The top-level band, which is context_compositions.label for this run
      -- and reading. Not a foreign key: the two are written together and the
      -- tree is deleted on its own schedule.
      provenance TEXT NOT NULL,
      -- The second level's label, or '' when this row is the second level.
      parent     TEXT NOT NULL,
      label      TEXT NOT NULL,
      tokens     INTEGER NOT NULL,
      kind       TEXT NOT NULL,
      repeat_count INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_context_composition_children_run
      ON context_composition_children(run_id, reading);
    CREATE INDEX IF NOT EXISTS idx_context_composition_children_ts
      ON context_composition_children(ts);
  `);

  // Every cycle boundary, pruned or not — and the `not` is the point.
  //
  // A prune receipt records what was cut. It cannot record what a resume would
  // have cost had nothing been cut, because the cut breaks the cache itself: the
  // turn after a pruned resume is cold whether or not the boundary would have
  // been. The counterfactual only exists on a boundary where no prune ran, so
  // those have to be written down at the time. Nothing about them is derivable
  // afterwards — a boundary that pruned nothing leaves no trace in either the
  // transcript or `prune_receipts`.
  //
  // `session_id` is stored rather than joined from `runs`, unlike the receipt
  // table: a run that adopts a new session mid-flight (`adoptSession`) would
  // otherwise have its earlier probes matched against a transcript that never
  // carried them, and this row's whole value is that it points at one specific
  // resume.
  db.exec(`
    CREATE TABLE IF NOT EXISTS resume_probes (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      ts            INTEGER NOT NULL,
      run_id        TEXT NOT NULL,
      session_id    TEXT,
      -- 1 when a prune ran at this boundary, 0 when one did not. Only the 0 rows
      -- are the control; the 1 rows are kept so the mix is legible and so a
      -- period with no controls at all is visibly that rather than empty.
      pruned        INTEGER NOT NULL,
      -- The context as it stood at the boundary, in the API-visible currency
      -- (apiContextTokens), which is what the loop has in hand there. Not the
      -- same basis as prune_receipts.tokens_before, which is the transcript's
      -- own turns through contextTokens — the two are tens of thousands of
      -- tokens apart in either direction. Recorded for context on a probe, and
      -- deliberately not used in any arithmetic that also touches a receipt.
      tokens_before INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_resume_probes_ts ON resume_probes(ts);
    CREATE INDEX IF NOT EXISTS idx_resume_probes_clean ON resume_probes(pruned, ts);
  `);

  // `plan_observations` held what winnow's newer rule engine would have removed
  // at each boundary, against what the inherited one actually did. It took a row
  // at every cycle boundary and every early end, for the life of the install,
  // and no query in this app ever read one back — not a route, not a page, not
  // `retention.ts`, which is also why it had no horizon. The comparison it was
  // collecting for ended with winnow itself, removed on 2026-11-08: nothing in
  // this app asks a rule engine what it would have removed any more, so neither
  // the question nor the store that gathered an answer for it survives.
  //
  // Dropped rather than swept. A horizon is how this schema bounds *evidence* —
  // rows something reads until they go stale — and a sweeper here would have
  // been an expiry policy for a table with no consumer to serve.
  //
  // In a `db.transaction` on the convention every destructive statement in
  // `migrate` follows. This one is a single atomic statement and does not need
  // it; the second destructive step added beside it would, and doing that
  // without one is what stranded every row in `chat_proposals_old`.
  db.transaction(() => {
    db.exec("DROP TABLE IF EXISTS plan_observations");
  })();

  // Every attempt by the fork engine, refusals included.
  //
  // `resumed` is the column this table exists for. Winnow's milestone 2 asks
  // that a forked session resume — 100 forks, 0 failures — and that guardrail
  // has never been run. Switching this engine on collects it a production cycle
  // at a time, because the orchestrator's next `--resume` IS the test: if it
  // fails, the run rolls back to the original session and 0 goes in this column.
  // A 0 here is winnow's own kill condition, arriving from a real resume the
  // run actually needed rather than from a harness.
  //
  // Refusals are rows too. The expected outcome at a cycle boundary is
  // `cold-age`, and an operator who switched the engine on and saw nothing
  // happen has to be able to read why rather than find the table empty.
  //
  // `min_cold_age` is stored per row rather than read from settings later,
  // because it is the one number that decides whether a fork was economically
  // defensible and settings move.
  db.exec(`
    CREATE TABLE IF NOT EXISTS fork_attempts (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      ts                INTEGER NOT NULL,
      run_id            TEXT NOT NULL,
      source_session_id TEXT,
      -- Null when nothing was written, which is every refusal.
      new_session_id    TEXT,
      written           INTEGER NOT NULL,
      -- The guard that stood: 'cold-age', 'compacted', 'G4', 'parse', or a G5
      -- pairing failure. Null when the fork was written, or when winnow broke
      -- rather than refused -- those carry a reason and no guard.
      refused_by        TEXT,
      reason            TEXT,
      removed_bytes     INTEGER NOT NULL,
      net_bytes         INTEGER NOT NULL,
      -- S in the break-even formula T* = 19*(S/D) - 20: the suffix standing
      -- after the cut line, from the fork's own plan. Stored because the netting
      -- needs it and it cannot be recovered later -- it is a property of where
      -- the cut fell, not of the file. Without it tokens_before has to be
      -- guessed, and that guess feeds the counterfactual read which decides
      -- whether a fork over a warm cache shows a loss.
      suffix_bytes      INTEGER NOT NULL DEFAULT 0,
      break_even_turns  REAL,
      cold_age_seconds  REAL,
      min_cold_age      INTEGER,
      -- Null until a cycle has tried to resume the fork: 1 it did, 0 it could
      -- not and the run rolled back.
      resumed           INTEGER,
      -- Which of the two moments this fork was taken at: 'boundary' for the
      -- natural handover between work cycles, 'early-end' for the one this app
      -- manufactures by cutting a cycle short at the context ceiling. The same
      -- column prune_receipts carries, and for the same reason -- it decides how
      -- the netting prices the cut. Without it every fork was read as a
      -- boundary, so a fork at an early end was priced free while the identical
      -- operation under the legacy engine was charged its whole rewrite.
      -- Null on rows written before the column existed; see forkCutFromRow.
      trigger           TEXT,
      -- The forked conversation, measured the way prune_receipts.tokens_after is
      -- measured -- contextTokens over the written transcript. It is what the
      -- next resume has to write, and the early-end branch of netReceipt prices
      -- exactly that until a real turn lands to be read instead.
      --
      -- Not derivable from the columns beside it: suffix_bytes is S, the tail
      -- standing after the cut line, which on this install runs 70-90k against
      -- conversations of 180k. Estimating the rewrite from S understated it by
      -- about a third.
      context_tokens_after INTEGER,
      -- The two readings that say whether the cut reached the wire, both on
      -- apiContextTokens' basis -- input + cache_creation + cache_read.
      --
      -- They exist because the byte columns above cannot answer it. winnow
      -- fork rewrites message.content and leaves toolUseResult untouched, and
      -- the resumed CLI rebuilds its tool results from that field, so bytes
      -- that left the file need not have left the request. Measured on the five
      -- forks this install wrote before these columns existed, none of them did:
      -- the API window after the resume was 1,153 to 5,238 tokens *higher* than
      -- before the cut while net_bytes claimed 4,678 to 17,594 tokens removed.
      --
      -- before is read off the source session at the fork; after is the first
      -- billed turn of the cycle that resumed the fork, written back by
      -- markForkResumed. Null on either means the removal is unknown and the
      -- netting credits nothing for it -- never that it removed nothing.
      api_context_before INTEGER,
      api_context_after  INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_fork_attempts_ts ON fork_attempts(ts);
    CREATE INDEX IF NOT EXISTS idx_fork_attempts_run ON fork_attempts(run_id, ts);
  `);

  // Every cycle boundary's outcome, including the ones that removed nothing.
  //
  // **A count of events and never a cost source.** Nothing in the netting reads
  // this table, and an `outcome = 'cut'` row is not a receipt -- the receipt is
  // in prune_receipts or fork_attempts and is the only thing money is derived
  // from. The two must not be joined to make a figure.
  //
  // A table of its own rather than a column on prune_receipts, which is read by
  // pricedCuts, contextOccupancy and countFor: a non-cut row landing in there
  // would corrupt all three, and it would do it silently -- every one of them
  // would still return a number.
  //
  // It exists because five outcomes at a boundary -- a cut, a payback decline,
  // nothing worth removing, a fork refusal, a missing tool -- were one absent
  // section on two screens, and an absent section reads as "the feature never
  // ran". Four of the five left no durable trace anywhere at all.
  //
  // **Never swept by retention.ts, on prune_receipts' rule and for its reason.**
  // /api/usage reads this table span-scoped and slices it into the dashboard's
  // session and weekly windows, so it answers a weekly KPI. It was on the
  // run_events horizon until 2026-09-08, which meant an install with
  // eventRetentionDays below 7 -- accepted, the settings route clamps only at 1
  // -- printed a weekly boundary count covering fewer days than the savings
  // figure beside it, with nothing on the card saying so.
  db.exec(`
    CREATE TABLE IF NOT EXISTS prune_decisions (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      ts              INTEGER NOT NULL,
      run_id          TEXT NOT NULL,
      -- 'boundary' or 'early-end', the same pair prune_receipts carries.
      trigger         TEXT NOT NULL,
      -- Which engine was configured when this boundary was decided. Stored per
      -- row rather than read back off settings later, on min_cold_age's
      -- grounds: it is the fact that explains the outcome, and settings move.
      engine          TEXT NOT NULL,
      -- 'cut', 'nothing', 'declined', 'refused', 'unavailable' or 'failed'.
      outcome         TEXT NOT NULL,
      -- The server's own reason, so the page and the run log cannot word the
      -- same failure two different ways.
      detail          TEXT,
      -- What the payback gate read, for 'declined'. Null on every other row.
      predicted_turns REAL
    );
    CREATE INDEX IF NOT EXISTS idx_prune_decisions_ts ON prune_decisions(ts);
    CREATE INDEX IF NOT EXISTS idx_prune_decisions_run ON prune_decisions(run_id, ts);
  `);

  // `suffix_bytes` arrived one commit after the table did, and it arrived inside
  // the CREATE above — which is a no-op against an install that already has the
  // table, so the column never appeared on any database created in between.
  // Both the INSERT and the SELECT name it, and `recordForkAttempt` swallows its
  // own failures, so the symptom is silence: the engine's first fork writes no
  // row, `markForkResumed` has no id to update and `pendingForkFor` finds
  // nothing to recover a restarted run with.
  addColumn(db, "fork_attempts", "suffix_bytes", "INTEGER NOT NULL DEFAULT 0");
  // Same story, same fix, and the reason the two are worth naming separately:
  // the CREATE above is a no-op on every install that already has the table, so
  // a column added to it reaches new databases only.
  addColumn(db, "fork_attempts", "trigger", "TEXT");
  addColumn(db, "fork_attempts", "context_tokens_after", "INTEGER");
  // Same story again, and these two are the ones that decide whether a fork is
  // credited at all: a row without them is a cut nobody measured against the
  // API's window, and `forkCutFromRow` reads that as unknown rather than as the
  // byte figure beside it.
  addColumn(db, "fork_attempts", "api_context_before", "INTEGER");
  addColumn(db, "fork_attempts", "api_context_after", "INTEGER");

  // What Dreaming has written into the operator's vault, and when.
  //
  // **This table is the retraction mechanism, and it is why the feature can
  // ship at all.** The vault is not a git repository: no history, no author
  // field, no diff of what last night added, and nothing in a note marks it as
  // machine-written. So "which files did this app write" is not a question the
  // destination can answer, and without a row here the only retraction is a
  // person noticing a wrong note months later. It is not version control. It is
  // the list a person deletes *from*.
  //
  // `signature` is the primary key rather than an id, and that is the
  // deduplication mechanism rather than a normalisation choice: the write
  // policy is "has this app already written this signature", which is a lookup
  // on this column. An id with a unique index beside it would be the same
  // statement with a second way to get it wrong.
  //
  // `days_seen` and `instances` are the readings *at the moment of writing*,
  // frozen deliberately — `run_templates`' rule. The note in the vault says
  // "seen on 3 days"; re-deriving that later would leave the row disagreeing
  // with the file it points at.
  //
  // `note_path` is vault-relative and nullable: a night can select a signature,
  // spawn a run, and have the run write nothing. A row with a null path and a
  // non-null `written_at` is exactly that, and is the difference between "this
  // was never attempted" and "this was attempted and produced no file" — which
  // the pane must not conflate.
  db.exec(`
    CREATE TABLE IF NOT EXISTS dreaming_notes (
      signature   TEXT PRIMARY KEY,
      -- The machine's own words, clipped. Shown beside the note so an operator
      -- can see what it was about without opening the vault.
      sample      TEXT NOT NULL,
      written_at  INTEGER NOT NULL,
      -- The night that wrote it, as YYYY-MM-DD in the operator's zone.
      night       TEXT NOT NULL,
      -- The run that did the writing, so the pane can link to its log. A plain
      -- column on webhook_deliveries.run_id's reasoning: nothing deletes a runs
      -- row, so a cascade would describe a deletion that never happens.
      run_id      TEXT,
      -- Vault-relative. Null when the run wrote nothing for this signature.
      note_path   TEXT,
      days_seen   INTEGER NOT NULL,
      instances   INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_dreaming_notes_night ON dreaming_notes(night);
  `);

  // Which numbered item of its run's prompt this row was, so a report's
  // `NOTE n` finds its row by number rather than by position. Position among a
  // run's remaining rows shifts the moment `forgetNote` deletes an earlier one,
  // and the next reconcile then attaches a real path to the row about a
  // different failure. Nullable with no default: a row claimed before the
  // column existed has no number anybody recorded, and `reconcileDreamingNotes`
  // falls back to position for those. Additive, so no version bump.
  addColumn(db, "dreaming_notes", "prompt_item", "INTEGER");

  // One row per night Dreaming decided anything, whether or not it wrote.
  //
  // A night that selected nothing is the *success* case for a write-on-
  // recurrence policy — six of the 23 measured days had no signature reach a
  // second day — and it must not render as a failure or as an empty page. That
  // is the whole reason this table exists separately from the one above: the
  // notes table cannot record a night that produced no notes, and "ran and
  // wrote nothing" and "never ran" are two of the three kinds of nothing the
  // pane is required to keep apart.
  db.exec(`
    CREATE TABLE IF NOT EXISTS dreaming_nights (
      night       TEXT PRIMARY KEY,
      started_at  INTEGER NOT NULL,
      -- 'selected' when signatures qualified and a run was created, 'quiet'
      -- when none did, 'refused' when something declined to start it, 'failed'
      -- when runDreamingNight threw (run_id is then null: no run is recorded).
      -- A run that was created and then fails stays 'selected' — this row is not
      -- rewritten from the run's status. Never a success mark on a row: the
      -- run's own status is the authority, exactly as it is for a review.
      outcome     TEXT NOT NULL,
      -- Why, for 'refused' and 'failed'. A full sentence, never a code.
      reason      TEXT,
      run_id      TEXT,
      selected    INTEGER NOT NULL
    );
  `);

  // A night whose run worked on a branch, between the run starting and its
  // notes reaching the vault. The signatures it selected are **not** in
  // `dreaming_notes` yet: that table is the deduplication key, and a branch
  // that has not landed has put nothing in the vault, so claiming for it would
  // suppress a signature whose note does not exist. This row holds what the
  // claim needs: the night and the exact array the prompt numbered, since
  // `prompt_item` is a place in it, until `settleDreamingLandings` sees the
  // branch land and moves it across, or sees the branch gone and lets it go.
  //
  // `run_id` is the key because a night has at most one run in flight at a time
  // (a second is refused while this row exists), and it is a plain column on
  // `dreaming_notes.run_id`'s reasoning. `attempted_at` is null until the first
  // try at putting the branch in the merge queue, which is what stops the
  // minute tick retrying a refusal sixty times an hour; only the next night's
  // pass tries again.
  db.exec(`
    CREATE TABLE IF NOT EXISTS dreaming_pending (
      run_id       TEXT PRIMARY KEY,
      night        TEXT NOT NULL,
      -- JSON array of SignatureRollup, in the order buildDreamingPrompt numbered them.
      selected     TEXT NOT NULL,
      created_at   INTEGER NOT NULL,
      attempted_at INTEGER
    );
  `);

  // The runs a night's project pass showed its writer, so that no run's report
  // is read by two nights. Claimed on `dreaming_notes`' rule: when the night's
  // branch lands, or at the start for a night that works in the vault itself,
  // whether or not the writer found anything worth a line. `repository` is the
  // path the run worked in, kept so a person can see which note a night grew.
  // Never pruned: one short row per run, and a run older than the pass's look-
  // back is never asked about again.
  db.exec(`
    CREATE TABLE IF NOT EXISTS dreaming_project_runs (
      run_id      TEXT PRIMARY KEY,
      night       TEXT NOT NULL,
      writer_run  TEXT,
      repository  TEXT NOT NULL,
      claimed_at  INTEGER NOT NULL
    );
  `);
  // A night on a branch holds its project runs here until the land, beside its
  // signatures. JSON array of `{ runId, repository }`; null on rows written
  // before the project pass, which held signatures only.
  addColumn(db, "dreaming_pending", "project_runs", "TEXT");

  // The closed board tasks a night's project pass showed its writer, on
  // `dreaming_project_runs`' rule and claimed with it. `folder` is the task's.
  db.exec(`
    CREATE TABLE IF NOT EXISTS dreaming_project_tasks (
      task_id     TEXT PRIMARY KEY,
      night       TEXT NOT NULL,
      writer_run  TEXT,
      folder      TEXT NOT NULL,
      claimed_at  INTEGER NOT NULL
    );
  `);
  addColumn(db, "dreaming_pending", "project_tasks", "TEXT");

  // A regression a night's writer reported, decided once: the task that says
  // it undid an earlier task's fix, whether either fix changed a test file
  // (`tested`, `untested`, `unknown`), and the board task filed for a test when
  // neither did. Keyed on the regressing task so a later night, or a second
  // tick, never files a second test task for it; an `unknown` is recorded too,
  // so it is not asked again every minute.
  db.exec(`
    CREATE TABLE IF NOT EXISTS dreaming_regressions (
      task_id          TEXT PRIMARY KEY,
      earlier_task_id  TEXT NOT NULL,
      writer_run       TEXT NOT NULL,
      outcome          TEXT NOT NULL,
      filed_task_id    TEXT,
      decided_at       INTEGER NOT NULL
    );
  `);

  // Dreaming's cursor was a `YYYY-MM-DD` day key and is now an instant under a
  // different key, because a day key closed the whole day a boot landed in and
  // so stopped the nightly pass firing at all on any day the server restarted.
  // Nothing reads the old key; it is deleted rather than left behind so the
  // next reader greping for it finds the live one and not a fossil.
  db.prepare("DELETE FROM settings WHERE key = 'dreaming.cursor'").run();

  // Which agent CLI this run's work cycles are spawned as, chosen once at
  // admission and never per cycle. `createRun` writes it, from whatever its
  // door passed; `CreateRunInput.provider` lists the doors.
  //
  // Nullable with no default, and that is the whole point of the column: NULL
  // means no door named a provider — a row older than the column, or one whose
  // door names none still, `RunRow.provider` lists which. Defaulting to
  // 'claude' would put a claim on every such row that nothing ever recorded,
  // and the run page is required to keep the two apart — the reason
  // `provider IS NULL` renders as "not recorded" there and never as "Claude".
  // It is still spawned as Claude Code; `selectCycleAdapter` says why.
  //
  // Additive, so no version bump: `addColumn` reads the live schema and
  // destroys nothing, and `SCHEMA_VERSION` records that a *rebuild* finished.
  addColumn(db, "runs", "provider", "TEXT");

  // Whether this run has already had its Second Guessing cycle — the one extra
  // cycle a `DONE` buys when the operator turned that on for the run's
  // provider. A flag rather than `validation_cycles`' counter, because it is
  // once per run and there is no second one to count to: a reopened run does
  // not get another, so the row has to carry the fact past the ending.
  //
  // Counted into the cycle cap the way `validation_cycles` is, at every site
  // that reads it, and for the same reason — `maxIterations` and
  // `maxDurationMinutes` are the only two monotone termini and a grant that
  // resets on a restart is a cap nothing enforces. Written before the cycle it
  // pays for opens, `recordValidationCycle`'s rule, so a restart cannot hand a
  // run its second guess back.
  addColumn(db, "runs", "second_guess", "INTEGER NOT NULL DEFAULT 0");

  // The prompt for the cycle `second_guess` bought, and the difference between
  // a second guess that has been *delivered* and one that has only been
  // granted. The grant is written at the boundary and the cycle it pays for is
  // the next pass, so a guard can park the run in between — and a park tears
  // down the loop's frame, where the prompt lived. Held here instead, on the
  // row and cleared when the cycle is charged, exactly as `follow_up` is: an
  // owed message has to outlive the segment that owes it, or the run resumes
  // on the plain continuation prompt with its once-per-run look already spent
  // and nothing to show for it.
  //
  // NULL also means "nothing owed", which is the second half of what the run's
  // ending claims: a row with the flag set and this still set has been granted
  // its look and not given it, and `closeRun` must not say otherwise.
  addColumn(db, "runs", "second_guess_prompt", "TEXT");

  // The taskboard: one board across every mount, holding units of work that a
  // chat turn, an orchestrator block or a work cycle can read and write.
  //
  // **A task is not a run and must never become one.** `run_templates`' rule,
  // and it is what keeps this table out of every occupancy, budget and
  // concurrency decision in the app: a row here claims no folder, consumes no
  // slot, spawns nothing, and `activeRuns()` cannot see it. The three run id
  // columns are *records of what happened*, never handles the scheduler acts
  // on, which is why none of them is a foreign key — see below.
  //
  // `status` is the closed set `open | claimed | done | dropped`, and which
  // actor may move a row between which two of them is the whole of what
  // `taskTransitionRefusal` in tasks.ts decides. It lives there rather than in
  // a CHECK constraint because the rule is about *who is asking* as much as
  // about the pair, and a constraint cannot see the asker.
  //
  // `mount_id` and `folder` are nullable **together**: a task tied to no
  // project is the ordinary case for a board that spans every mount, and half a
  // pair is refused at the door rather than stored. `folder` holds the
  // canonical absolute path `resolveWorkspaceFolder` returned — the same shape
  // `runs.folder` holds, and deliberately so, since the read that matters to a
  // work cycle is "tasks for the folder I am working in" and a run knows its
  // own folder as an absolute path.
  //
  // `priority` stores the word rather than a rank, on `runs.status`' grounds: a
  // closed set is legible in a hand-read of the table and greppable in the
  // codebase, where an integer is a number whose meaning lives somewhere else.
  // What that costs is stated at the index below.
  //
  // The three run id columns are plain columns, `dreaming_notes.run_id`'s
  // reasoning: nothing in this app deletes a `runs` row, so a cascade would
  // describe a deletion that never happens, and a `RESTRICT` would let a task
  // block something it has no business blocking. `parent_task_id` **is** a
  // foreign key, because tasks *are* deleted — by the operator, and by nobody
  // else — and `ON DELETE SET NULL` is what keeps a task filed by a run while
  // it worked another from disappearing with its parent. Losing the link is the
  // right loss; losing the task is not.
  //
  // `closed_at` is set on the move into `done` or `dropped` and cleared on the
  // move back out, so "is this closed" has one answer whichever of the two
  // terminal words it wears.
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id                  TEXT PRIMARY KEY,
      title               TEXT NOT NULL,
      -- The brief a future agent reads with no other context. Free text, and
      -- the reason the list route ships a clipped copy rather than this.
      body                TEXT NOT NULL,
      status              TEXT NOT NULL,
      mount_id            TEXT,
      folder              TEXT,
      priority            TEXT NOT NULL,
      -- Who put it on the board: operator | chat | block | run. Recorded
      -- rather than derived, because the two model-driven origins are the ones
      -- an operator reads the board differently for.
      origin              TEXT NOT NULL,
      created_by_run_id   TEXT,
      -- Which run holds it. A record, never a lock: nothing expires it, and
      -- see docs/agent/taskboard.md for why a clock here would be worse than
      -- the stale claim it would be trying to fix.
      claimed_by_run_id   TEXT,
      completed_by_run_id TEXT,
      parent_task_id      TEXT REFERENCES tasks(id) ON DELETE SET NULL,
      created_at          INTEGER NOT NULL,
      updated_at          INTEGER NOT NULL,
      closed_at           INTEGER
    );
    -- The board's own listing: narrow to a status, newest movement first.
    --
    -- It deliberately does **not** carry \`priority\`, and that is a decision
    -- rather than an omission. The listing orders by priority *before*
    -- \`updated_at\`, and priority is stored as a word — so an index on
    -- (status, priority, updated_at) would supply the run of a lexical order
    -- (high, low, normal, urgent) that is not the board's, which is the worst
    -- kind of index: one the planner will happily use to produce a wrong
    -- order. \`listTasks\` sorts on a CASE over the word instead. The cost is a
    -- sort over the rows matching the status filter, which is a backlog rather
    -- than an event log; the day that stops being true the answer is a stored
    -- rank column written by tasks.ts and backfilled here, never a widening of
    -- this index.
    CREATE INDEX IF NOT EXISTS idx_tasks_board
      ON tasks(status, updated_at DESC);
    -- "What is on the board for the folder I am working in", which is the read
    -- a work cycle makes and the one that must not be a scan of every task the
    -- install has ever held.
    CREATE INDEX IF NOT EXISTS idx_tasks_folder
      ON tasks(mount_id, folder);
  `);

  // Notes on a task: what the operator, a chat turn or a run has to say about a
  // brief without changing what the brief is.
  //
  // **Append-only, and there is no column that would let it be anything else.**
  // No `updated_at`, no `deleted_at`, no `edited_by`: a thread three parties
  // write to is a record of what was said, and an edit would leave a run acting
  // on text that is no longer there with nothing anywhere saying it changed.
  // What that costs is that a mistaken note stays, answered by the next one.
  //
  // `ON DELETE CASCADE` is the one way a comment goes away, and it is the only
  // foreign key on this path that could be a cascade: unlike the three run id
  // columns above, the row it points at *is* deleted — by the operator, and by
  // nobody else — and a thread outliving its task is orphaned prose no surface
  // can place. `parent_task_id`'s `SET NULL` is the opposite case for the
  // opposite reason: there the child is the thing worth keeping.
  //
  // `author` is the closed set `operator | chat | block | run`, recorded from
  // the door the write arrived at and never read off a request — `origin`'s rule
  // on the row above, and see `normalizeTaskCommentInput` in taskComments.ts.
  // `author_run_id` is set only when a run wrote it, and it is the capability
  // token's id rather than an argument; a note claiming to be another run's is
  // the failure that column exists to make impossible.
  //
  // Deliberately **no** `task_id` write-back: a comment does not touch
  // `tasks.updated_at`. That column means the task moved and the board sorts on
  // it, so a note would reorder the board and read as a move — see
  // docs/agent/taskboard.md.
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_comments (
      id            TEXT PRIMARY KEY,
      task_id       TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      author        TEXT NOT NULL,
      author_run_id TEXT,
      body          TEXT NOT NULL,
      created_at    INTEGER NOT NULL
    );
    -- One thread, oldest first, which is the only read this table has. The pair
    -- is what keeps a task's own notes together on disk and the ordering off a
    -- sort, and \`created_at\` is ascending here because that is the direction a
    -- thread is read in — the cap takes from the old end instead.
    CREATE INDEX IF NOT EXISTS idx_task_comments_thread
      ON task_comments(task_id, created_at);
  `);

  // "This task waits for that one." Two ids and a timestamp, and the columns
  // that are *not* here are the whole design.
  //
  // Two columns rather than a JSON blob on `tasks`, which is run_deps' choice
  // above for run_deps' reason: this is queried from **both** ends — "what is
  // this task waiting for" draws a row, and "what does closing this release"
  // is the question an operator asks before they close anything — so it has to
  // be indexable, and a blob would make the second end a scan of every task
  // the install has ever filed. The primary key over the pair is what makes a
  // repeated write idempotent rather than a second edge; see `addTaskDep`.
  //
  // **No `edge` column, and its absence is the decision.** run_deps carries
  // 'on-success' | 'on-finish' because it gates a *start*: something is waiting
  // on the answer, so the condition has to be explicit. This edge gates
  // nothing — it is advisory, a task whose dependencies are open is *shown* as
  // blocked and nothing anywhere refuses to claim, start or close it — so
  // there is one kind of edge and no condition to state. The day something
  // here holds a task back is the day that stops being true, and it is a
  // decision about the board's authority model rather than a column.
  //
  // **No author and no `created_by`.** An edge is not a claim about who
  // noticed the ordering, and the three doors that can write one (the
  // operator's route, a chat turn, a work cycle) all write the same fact. What
  // *is* gated is removal, and it is gated by there being only one door that
  // does it — see docs/agent/taskboard.md.
  //
  // `parent_task_id` on the row above is a different relation and stays one: a
  // run filed a task while working another. That is provenance, not "this
  // blocks that", and nothing reads the two together.
  //
  // Both ends cascade, run_deps' reasoning: a task *is* deleted — by the
  // operator, and by nobody else — and an edge naming a row that is gone is a
  // dependency no reader can place and no walker can resolve.
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_deps (
      task_id    TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      depends_on TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (task_id, depends_on)
    );
    -- The other end. The primary key already indexes (task_id, depends_on),
    -- which answers "what is this waiting for"; this one answers "what is
    -- waiting for this", which is the read a board makes for every row it
    -- draws and the one that would otherwise be a table scan per row.
    CREATE INDEX IF NOT EXISTS idx_task_deps_depends_on
      ON task_deps(depends_on);
  `);

  // The tasks a run was started for — every one of them, in the order the
  // proposal or the emission named them.
  //
  // It replaces `runs.task_id`, which could hold one, and the failure that
  // column produced is why this exists: a chat batched two or three board tasks
  // into one run's brief, linked the first, and the run — which claims only what
  // it is linked to and may complete only what it claimed — did all the work and
  // closed one task. The rest stayed open with nothing anywhere saying why.
  // `runs.task_id` and `chat_proposals.task_id` are left in place and are no
  // longer written or read; dropping them is a table rebuild, and an older image
  // rolled back onto this file still reads them.
  //
  // Neither end is a foreign key, for `runs.task_id`'s reasons: nothing deletes
  // a run, and a deleted task must leave the run's provenance standing rather
  // than cascade it away. `position` keeps the order the caller named, which is
  // the order the claim is written in and the order every surface draws.
  //
  // The backfills are idempotent and destroy nothing — `INSERT OR IGNORE` on the
  // primary key, and an `UPDATE` only where the new column is still null — so,
  // like `addColumn`, they need no `SCHEMA_VERSION` bump: that constant records
  // that a rebuild completed, and this is not one.
  db.exec(`
    CREATE TABLE IF NOT EXISTS run_tasks (
      run_id   TEXT NOT NULL,
      task_id  TEXT NOT NULL,
      position INTEGER NOT NULL,
      PRIMARY KEY (run_id, task_id)
    );
    -- "Which runs were started for this task": the board row's read, which must
    -- not be a scan of every link the install has ever written.
    CREATE INDEX IF NOT EXISTS idx_run_tasks_task ON run_tasks(task_id);
    INSERT OR IGNORE INTO run_tasks (run_id, task_id, position)
      SELECT id, task_id, 0 FROM runs WHERE task_id IS NOT NULL;
  `);
  // 1 once the run has asked to claim this task, which it does once, when it
  // first starts. `claimTasksForRun` used to ask again at every pick-up, and an
  // open task it had given back — by its own `release_task` or by the
  // operator's release — was silently claimed for it again. Backfilled for every
  // run that has started, because the claim runs synchronously beside the write
  // that sets `started_at`, so such a run has asked; a row reopened since
  // (`started_at` cleared) is left at 0 and asks once more, which is what it
  // would have done before. In one transaction with the ALTER for
  // `refusal_pauses`' reason. See docs/agent/taskboard/runs-from-tasks.md.
  db.transaction(() => {
    if (addColumn(db, "run_tasks", "claim_asked", "INTEGER NOT NULL DEFAULT 0")) {
      db.exec(
        "UPDATE run_tasks SET claim_asked = 1 WHERE run_id IN (SELECT id FROM runs WHERE started_at IS NOT NULL)",
      );
    }
  })();
  // Whether the work needs the operator rather than a run: a Mac, a GUI,
  // hardware, credentials only they hold, a physical action. A flag rather than
  // a fifth status, because it says who may do the work and not where the task
  // is — an operator-only task is still `open` to every count and every group
  // that reads the status. `taskTransitionRefusal` refuses a claim on one and
  // `operatorOnlyRefusal` decides who may set and clear it; see
  // docs/agent/taskboard.md.
  //
  // `NOT NULL DEFAULT 0` rather than nullable, unlike `runs.provider` above: a
  // row that predates the column was filed as agent work, because there was no
  // other kind, so the default is what those rows always meant rather than a
  // claim nothing recorded. Additive, so no version bump.
  addColumn(db, "tasks", "operator_only", "INTEGER NOT NULL DEFAULT 0");

  // A local model's work on this task was set aside by a workflow's review
  // block, so no local-model run may take it on. `NOT NULL DEFAULT 0` for
  // `operator_only`'s reason: every older row was work anyone could do.
  addColumn(db, "tasks", "needs_frontier", "INTEGER NOT NULL DEFAULT 0");

  // The operator holds this claim themselves. A column beside
  // `claimed_by_run_id` rather than a sentinel run id in it, because that
  // column is read as a run everywhere — `tasksForRun`, completion validation,
  // the run link on the board — and a made-up id would be a run no `runs` row
  // answers for. A `claimed` task has exactly one holder, this or the run
  // column; `updateTask` is the writer that keeps that. `NOT NULL DEFAULT 0`
  // because before this column the operator could not claim at all.
  addColumn(db, "tasks", "claimed_by_operator", "INTEGER NOT NULL DEFAULT 0");

  // JSON `string[]`, read through `proposalTaskIds`, for `depends_on`'s reason:
  // nothing queries a proposal by task, so a table would be a join for no read.
  addColumn(db, "chat_proposals", "task_ids", "TEXT");
  db.exec(
    `UPDATE chat_proposals SET task_ids = json_array(task_id)
      WHERE task_id IS NOT NULL AND task_ids IS NULL`,
  );

  // When the operator picked a workflow up past this run rather than through
  // it, or null. A column on the membership row rather than a run status: the
  // run's own ending stays exactly as it was — a `needs-review` row is still the
  // question it asked — and only this workflow stops waiting on it.
  addColumn(db, "workflow_instance_runs", "left_behind_at", "INTEGER");

  // The local provider's sign-in: one row or none. Here rather than in
  // `settings` because `settings` is what `GET /api/settings` serves, and the
  // token must never reach a page. `localProvider.ts` says why it is under
  // /data at all, where Codex's credential is not.
  db.exec(`
    CREATE TABLE IF NOT EXISTS local_provider (
      id            INTEGER PRIMARY KEY CHECK (id = 1),
      base_url      TEXT NOT NULL,
      token         TEXT,
      model         TEXT NOT NULL,
      signed_in_at  INTEGER NOT NULL
    );
  `);
  // The server's context window, or null for the CLI's own assumption. A row
  // signed in before this column existed keeps working exactly as it did.
  addColumn(db, "local_provider", "context_tokens", "INTEGER");
  // 1 when the server took a `tool_reference` at sign-in. Null on a row signed
  // in before the probe existed, which reads as no: its cycles keep tool search
  // off, as every local cycle had it.
  addColumn(db, "local_provider", "tool_references", "INTEGER");

  // One row per branch a workflow's review block is judging: which run the
  // branch started from, which link of it is current, how many fix rounds it
  // has had and where it stands. Keyed on the block's own id — a pass member's
  // spelling inside a loop — so two passes never share a row. What the block
  // hands on is read from here (`approved` rows' current run), not from the
  // runs it started, because the fix runs are not all of what it approved.
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_review_items (
      instance_id    TEXT NOT NULL REFERENCES workflow_instances(id) ON DELETE CASCADE,
      block_id       TEXT NOT NULL,
      origin_run_id  TEXT NOT NULL,
      run_id         TEXT NOT NULL,
      position       INTEGER NOT NULL,
      round          INTEGER NOT NULL DEFAULT 0,
      status         TEXT NOT NULL,
      review_id      TEXT,
      note           TEXT,
      cost_usd       REAL NOT NULL DEFAULT 0,
      updated_at     INTEGER NOT NULL,
      PRIMARY KEY (instance_id, block_id, origin_run_id)
    );
  `);
  // Set on a branch set aside because its run committed nothing. A loop reads
  // it: such a branch lost no work, so the DONE its run reported still ends the
  // loop, where any other set-aside is work turned down and the loop carries on.
  // A row from before the column reads as work turned down — one more pass,
  // bounded by the loop's caps, rather than a loop claiming work it never landed.
  addColumn(db, "workflow_review_items", "committed_nothing", "INTEGER NOT NULL DEFAULT 0");
  // What the repository's verify command last said on this branch's tip, as the
  // JSON `StoredCheck` (reviewBlock.ts) reads, and how many fix rounds a failure
  // of it has already cost. NULL is a row whose block does not run the check, or
  // that has not reached it. `check_fixes` is capped at `CHECK_FIX_ROUNDS`; the
  // item's `round` counts them as well, so the block's fix-round bound holds.
  addColumn(db, "workflow_review_items", "check_json", "TEXT");
  addColumn(db, "workflow_review_items", "check_fixes", "INTEGER NOT NULL DEFAULT 0");
  // How many files the branch's diff touched outside its slice's list, kept
  // apart from `check_json` because that is NULL whenever no verify command ran
  // and the count must not depend on one. NULL is a run with no slice contract
  // (or an item not yet prepared); 0 is a slice and nothing outside it.
  addColumn(db, "workflow_review_items", "outside_files", "INTEGER");
  // The review whose cost is already on its block's row, so each review is
  // banked exactly once by whichever reaches it first — its own branch's poll,
  // any guard read of the instance, or the boot (`bankSettledReviews`). A row
  // from before the column reads as banked unless its review is still
  // `running`, which here can only be one the old process died under: the old
  // poll banked a review in the same step that saw it end, so banking a settled
  // one again would count it twice. What that leaves out, once, is a review
  // that ended inside the poll's last two seconds before the upgrade's restart.
  if (addColumn(db, "workflow_review_items", "banked_review_id", "TEXT")) {
    db.exec(`
      UPDATE workflow_review_items SET banked_review_id = review_id
       WHERE review_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM run_reviews rv
                          WHERE rv.id = workflow_review_items.review_id
                            AND rv.status = 'running')
    `);
  }

  // What runs have asked the operator to install, and which runs are waiting.
  // `stackRequests.ts` carries the design; the part that belongs beside the
  // schema is what is absent. There is no `installed` state and no column that
  // could hold one: whether a stack is installed is read from the applier's
  // receipts, every time, so this cannot become a second record of what is
  // installed that disagrees with the directory — `stacks.ts`'s reason for
  // having no `stacks` table at all. One `pending` row per name, enforced by
  // the index rather than by a read, so a second run asking for the same stack
  // waits on the first run's request and the operator answers once.
  //
  // The attachment is per run because a run's reason and binaries are its own;
  // the request's `binaries` is their union, which is what the operator is
  // asked to install. `released_at` is set on every way out of a wait, so an
  // unreleased row means exactly "this run is between asking and being
  // answered". The run end cascades for `run_deps`' reason.
  db.exec(`
    CREATE TABLE IF NOT EXISTS stack_requests (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      binaries    TEXT NOT NULL,
      draft       TEXT,
      -- 'pending' | 'declined'
      state       TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL,
      declined_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_stack_requests_pending_name
      ON stack_requests(name) WHERE state = 'pending';
    CREATE TABLE IF NOT EXISTS stack_request_runs (
      request_id  TEXT NOT NULL REFERENCES stack_requests(id) ON DELETE CASCADE,
      run_id      TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      reason      TEXT NOT NULL,
      binaries    TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      released_at INTEGER,
      PRIMARY KEY (request_id, run_id)
    );
    -- The cycle boundary's read: is this run waiting on anything?
    CREATE INDEX IF NOT EXISTS idx_stack_request_runs_run
      ON stack_request_runs(run_id, released_at);
  `);

  // A Cancel that reached a row the merge worker had already taken.
  //
  // `cancelBatch` and `cancelQueuedFor` reach `queued` rows by design, because
  // interrupting a merge into the operator's checkout or a resolution holding a
  // run's own is worse than the second it takes to finish — and so, before this
  // column, a Cancel pressed between `drainRepo` marking a row `landing` and its
  // answer landed on nothing at all. What undid it was `requeue`: `landRun`
  // refusing a held checkout put the row back at the head of the line whatever
  // Cancel had asked for, so the branch merged as soon as the hold cleared.
  // The flag is the request, and the worker reads it at that one point and
  // answers the row `cancelled`. A row already merging is still left to finish,
  // and one caught `resolving` is not flagged, since that merge is in the run's
  // own checkout and only the resolution ends it.
  addColumn(db, "merge_queue", "cancel_asked", "INTEGER NOT NULL DEFAULT 0");

  adoptModelsInUse(db);
  // After it, and never instead of it: the two answer different questions and an
  // install that needs adopting needs it done before there is a list to merge
  // into. `adoptModelsInUse` writes at most once, this runs every boot.
  mergeSeededModelsInto(db);

  // Anything still wearing the rebuild suffix after the one rebuild above has
  // run. Last, so a leftover this boot has just completed is not reported as
  // one it left behind.
  reportOrphanTables(db);

  // Give the planner something to plan with. Without `sqlite_stat1` SQLite
  // guesses selectivity from the schema alone, and on the runs table it guesses
  // wrong in a specific way: told to find `status = ?` ordered by `created_at
  // DESC`, it believes the status is selective, seeks `idx_runs_status`, and
  // then sorts every matching row into a temp B-tree — rather than walking
  // `idx_runs_created`, which is already in the order asked for, and stopping at
  // LIMIT+OFFSET. The indices to do it right are all present; only the estimate
  // was missing.
  //
  // Measured through `listRunsPage` against 5,000 runs / 250,000 events:
  //
  //   status filter, first page      9.48 ms -> 0.44 ms
  //   history page (settledBefore)  15.01 ms -> 4.19 ms
  //
  // and the unfiltered first page — then the only one of these on the
  // four-second poll — is unmoved at 0.41 ms, as is the `LIKE` search, which nothing can
  // index. So this buys the filtered pages and risks nothing on the hot one.
  //
  // Unconditional rather than gated on the stats being absent: they are an
  // estimate of a table that grows, and a boot is both the moment they are
  // cheapest to take and the only recurring event this process is guaranteed.
  // 27 ms on the fixture above, against a `migrate()` that has just executed
  // every CREATE in this file.
  db.exec("ANALYZE");

  // Stamped only once everything above has returned, which is what makes it
  // mean "a build of this version finished migrating this file" rather than
  // "one started".
  db.pragma(`user_version = ${SCHEMA_VERSION}`);
}

/**
 * The columns a proposal had before any of this — the ones a table left behind
 * by an interrupted rebuild is guaranteed to hold, and therefore the only ones
 * either the rebuild or the recovery may name. Everything added since
 * (`prompt_override`, `kind`, `spec_id`, …) arrives through `addColumn` and is
 * null on a row this moves.
 */
const PROPOSAL_BASE_COLUMNS = [
  "id",
  "chat_id",
  "created_at",
  "template_id",
  "title",
  "task",
  "mount_id",
  "folder",
  "status",
  "run_id",
  "decided_at",
  "error",
] as const;

function tableExists(db: Database.Database, name: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) !== undefined
  );
}

/**
 * Rows stranded in `chat_proposals_old` by a rebuild that was interrupted
 * before this function was transactional.
 *
 * The interruption that matters is the one after the `RENAME`. `migrate`'s own
 * `CREATE TABLE IF NOT EXISTS` then recreates `chat_proposals` empty on the
 * next boot, `relaxProposalTemplate` reads the new schema, sees the NOT NULL
 * already gone and returns — so the guard that makes the migration idempotent
 * is also what makes the loss permanent. Every decided proposal, which is the
 * record of what the operator approved and which run it became, is still on
 * disk and is unreachable by every query in `chat.ts`.
 *
 * Completed rather than reported, because completing it is unambiguous: the
 * rows are the same rows, `INSERT OR IGNORE` cannot overwrite anything the app
 * has written since, and the alternative is a database that boots into an empty
 * table for ever. A leftover whose shape this build does not recognise is the
 * one case that cannot be completed, and that one is said out loud and left
 * alone — see below.
 */
function recoverStrandedProposals(db: Database.Database) {
  if (!tableExists(db, "chat_proposals_old")) return;

  const cols = new Set(
    (
      db.prepare("PRAGMA table_info(chat_proposals_old)").all() as {
        name: string;
      }[]
    ).map((c) => c.name),
  );
  const missing = PROPOSAL_BASE_COLUMNS.filter((c) => !cols.has(c));
  if (missing.length > 0) {
    // Loud, and not fatal. A table this build cannot read is not one it can
    // safely drop either, and refusing to boot over it would strand the whole
    // install rather than one table — where leaving it in place costs nothing
    // but the disk it is already using.
    noteSchemaFault(
      db,
      "error",
      `[usagefoundry] chat_proposals_old is present and does not have the ` +
        `columns this build knows (missing: ${missing.join(", ")}). It has ` +
        `been left alone; nothing in the app reads it. This is the residue of ` +
        `an interrupted migration and needs a hand.`,
      {
        finding: "proposals_unreadable",
        table: "chat_proposals_old",
        // Column names, which are schema rather than anything an operator or an
        // agent wrote — the line this payload may not cross.
        missing: missing.join(", "),
      },
    );
    return;
  }

  const list = PROPOSAL_BASE_COLUMNS.join(", ");
  const moved = db.transaction(() => {
    // OR IGNORE rather than a plain INSERT: a boot interrupted between the
    // INSERT and the DROP leaves both tables populated, and re-running must be
    // a no-op rather than a primary-key failure that stops every later boot.
    const res = db
      .prepare(
        `INSERT OR IGNORE INTO chat_proposals (${list})
         SELECT ${list} FROM chat_proposals_old`,
      )
      .run();
    db.exec("DROP TABLE chat_proposals_old");
    // A rename carries the table's indexes with it under their own names, so
    // `migrate`'s own `CREATE INDEX IF NOT EXISTS` earlier in this same boot
    // found the name taken by the *old* table and did nothing — and the DROP
    // above has just taken it away. Recreated here rather than left to the next
    // boot, which is the shape the rebuild itself uses and for the same reason.
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_chat_proposals_chat
         ON chat_proposals(chat_id, created_at)`,
    );
    return res.changes;
  })();

  // Recorded as well, though this branch is the one that ends well: what it
  // reports is still that an interrupted migration happened, and an operator
  // reading the archive after a bad ending needs the boot that moved rows back
  // for them at least as much as the boot that could not.
  noteSchemaFault(
    db,
    "warn",
    `[usagefoundry] Recovered ${moved} chat proposal(s) stranded in ` +
      `chat_proposals_old by an interrupted migration.`,
    { finding: "proposals_stranded", table: "chat_proposals_old", recovered: moved },
  );
}

/**
 * Drop the NOT NULL from `chat_proposals.template_id`, preserving the rows.
 *
 * The alternative — dropping the table and letting it be recreated — would take
 * the decided proposals with it, which are the record of what the operator
 * approved and what came of it. A rebuild costs fifteen lines and keeps that.
 *
 * **One transaction, and that is the whole of issue #94.** `db.exec` maps to
 * `sqlite3_exec`, which runs each statement in autocommit: the four statements
 * used to commit independently, so a crash, an OOM kill or a `docker compose
 * down` between the first and the last left the rows in an orphan table that no
 * query in this app reads, permanently — see `recoverStrandedProposals` for why
 * the next boot could not notice. DDL is transactional in SQLite, so the
 * statements below either all land or none of them do. The steps stay separate
 * `exec` calls rather than one blob because a transaction is only worth having
 * if a failure part-way through is a real state, and this is the shape that
 * lets the test put one there.
 *
 * The index is recreated at the end rather than before: renaming a table brings
 * its indexes along under their own names, so `CREATE INDEX` would collide with
 * the copy still attached to the old table until that table is dropped.
 */
export function relaxProposalTemplate(db: Database.Database) {
  recoverStrandedProposals(db);

  const column = (
    db.prepare("PRAGMA table_info(chat_proposals)").all() as {
      name: string;
      notnull: number;
    }[]
  ).find((c) => c.name === "template_id");
  if (!column || column.notnull === 0) return;

  const list = PROPOSAL_BASE_COLUMNS.join(", ");
  const steps = [
    "ALTER TABLE chat_proposals RENAME TO chat_proposals_old",
    CHAT_PROPOSALS_TABLE,
    `INSERT INTO chat_proposals (${list}) SELECT ${list} FROM chat_proposals_old`,
    "DROP TABLE chat_proposals_old",
    `CREATE INDEX IF NOT EXISTS idx_chat_proposals_chat
       ON chat_proposals(chat_id, created_at)`,
  ];

  db.transaction(() => {
    for (const sql of steps) db.exec(sql);
  })();
}

/**
 * Every model this install already runs on, onto the catalogue it now validates
 * against.
 *
 * `settings.modelCatalogue` arrived after four surfaces had been storing model
 * ids as free text for as long as they had existed, and the seed is what
 * *this build* knows — so an operator running on something it has never heard
 * of would find their own configuration refused by the door that was supposed
 * to protect it. Their working setup is not this migration's to reset, so it is
 * adopted instead: every model a template or a saved agent names, plus the
 * install's own default, becomes an enabled entry.
 *
 * Three sources and not four. `runs.model` is deliberately absent: a run is a
 * record of work that happened rather than a thing that starts more of it, and
 * adopting from it would refill the list with every model the install has ever
 * touched. `chat_proposals.model` is absent for a different reason — approval
 * does not consult this list at all (see `docs/agent/chat.md`), so a pending
 * proposal has nothing to be refused by.
 *
 * Runs at most once per install, gated on the blob not carrying the key at all
 * rather than on the adoption being a no-op — the difference matters, because an
 * operator who later switches a model off, or removes an entry they added, has a
 * template or an agent still naming it, and a pass that ran every boot would put
 * it back by morning. Writing at all pins the list into the stored blob, which
 * costs this install `DEFAULTS`' future seed additions: the trade `saveSettings`
 * describes, taken deliberately here because a silently-dropped model is the
 * worse half of it. An install with nothing to adopt writes nothing and keeps
 * following the shipped seed.
 */
function adoptModelsInUse(db: Database.Database) {
  const raw = db
    .prepare("SELECT value FROM settings WHERE key = 'settings'")
    .get() as { value: string } | undefined;

  let stored: Record<string, unknown> = {};
  if (raw) {
    try {
      const parsed = JSON.parse(raw.value) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        stored = parsed as Record<string, unknown>;
      }
    } catch {
      // An unparseable blob is `getSettings()`' problem and it answers it by
      // falling back to the defaults. Adding a key to something this cannot
      // read would be writing over whatever is in there.
      return;
    }
  }

  // The whole of what makes this run-once. An install that has stored a list has
  // an operator who owns it, and re-adopting from the templates and agents on
  // every boot would switch a model back on the morning after they switched it
  // off — silently, and for exactly the models they were most deliberate about.
  // Absent means pre-catalogue, which is the one state this exists for.
  if (stored.modelCatalogue !== undefined) return;

  const inUse = [
    typeof stored.defaultModel === "string" ? stored.defaultModel : "",
    ...(db
      .prepare("SELECT DISTINCT model FROM agents WHERE model IS NOT NULL")
      .all() as { model: string }[]).map((row) => row.model),
    ...(db
      .prepare("SELECT DISTINCT model FROM run_templates WHERE model IS NOT NULL")
      .all() as { model: string }[]).map((row) => row.model),
  ];

  // Onto the list this install is actually following, which is the seed plus
  // whatever model discovery has added. Adopting onto the bare seed would pin a
  // list that lacks every discovered model, and since discovery never offers an
  // id twice, each of them would be gone for good — set off by nothing more than
  // a template naming one of them.
  const following = defaultCatalogueWith(discoveredEntriesOf(discoveryRecord(db)));
  const adopted = adoptModelIds(following, inUse);
  if (adopted.length === following.length) return;

  db.prepare(
    `INSERT INTO settings (key, value) VALUES ('settings', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(JSON.stringify({ ...stored, modelCatalogue: adopted }));
}

/** Model discovery's stored record, or null when it is absent or unreadable. */
function discoveryRecord(db: Database.Database): unknown {
  const raw = db
    .prepare("SELECT value FROM settings WHERE key = ?")
    .get(MODEL_DISCOVERY_KEY) as { value: string } | undefined;
  if (!raw) return null;
  try {
    return JSON.parse(raw.value) as unknown;
  } catch {
    return null;
  }
}

/**
 * Whatever this release added to the seed, onto a list this install has pinned.
 *
 * The keeping of a promise the settings page already makes — a seeded row has no
 * Remove button because "the seed comes back on the next release" — and which
 * nothing was keeping. `mergeSeededModels` carries the reasoning and the safety
 * argument; this is its call site.
 *
 * Runs every boot, unlike `adoptModelsInUse` above, and is idempotent: the
 * second boot finds nothing to add and writes nothing. The unchanged test is
 * length **and** labels, because the merge does two things — a longer list, and
 * a stored entry whose label is still the raw id getting the name the seed now
 * knows. A length-only gate would silently never apply the second.
 *
 * Only for an install that stores a list. One that does not is still following
 * `DEFAULTS.modelCatalogue`, which *is* the seed and already has everything —
 * writing here would pin the blob and cost that install every future seed
 * addition, which is the trap this exists to undo.
 */
function mergeSeededModelsInto(db: Database.Database) {
  const raw = db
    .prepare("SELECT value FROM settings WHERE key = 'settings'")
    .get() as { value: string } | undefined;
  if (!raw) return;

  let stored: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw.value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    stored = parsed as Record<string, unknown>;
  } catch {
    // `getSettings()` answers an unreadable blob with the defaults, and writing
    // over it here would destroy whatever an operator might still recover.
    return;
  }

  const held = stored.modelCatalogue;
  if (!Array.isArray(held)) return;

  const entries = held as ModelCatalogueEntry[];
  const merged = mergeSeededModels(entries);
  const unchanged =
    merged.length === entries.length &&
    merged.every((entry, i) => entry.label === entries[i]?.label);
  if (unchanged) return;

  db.prepare(
    `INSERT INTO settings (key, value) VALUES ('settings', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(JSON.stringify({ ...stored, modelCatalogue: merged }));
}

/**
 * Every `*_old` table this build did not just create, named on stdout.
 *
 * `recoverStrandedProposals` completes the one interrupted rebuild this app has
 * ever shipped. Anything else wearing that suffix is either a future migration
 * that was interrupted or a table somebody made by hand, and neither is
 * something to drop — so this reports and boots. Reporting rather than refusing
 * for the reason `configCheck.ts` gives about a mount: a state worth a person's
 * attention is not the same as a state worth taking the install away over.
 */
function reportOrphanTables(db: Database.Database) {
  const rows = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%\\_old' ESCAPE '\\'",
    )
    .all() as { name: string }[];
  for (const row of rows) {
    noteSchemaFault(
      db,
      "error",
      `[usagefoundry] ${row.name} is present and nothing in this app reads it. ` +
        `It is the residue of an interrupted migration — the rows in it are not ` +
        `visible anywhere in the UI.`,
      { finding: "orphan_table", table: row.name },
    );
  }
}

function addColumn(
  db: Database.Database,
  table: string,
  col: string,
  decl: string,
): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as {
    name: string;
  }[];
  if (cols.some((c) => c.name === col)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`);
  return true;
}

export function db(): Database.Database {
  return globalDb.__ufDb ?? (globalDb.__ufDb = open());
}

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

export function getSetting(key: string): string | null {
  const row = db()
    .prepare("SELECT value FROM settings WHERE key = ?")
    .get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setSetting(key: string, value: string): void {
  db()
    .prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(key, value);
}

export function getJSON<T>(key: string, fallback: T): T {
  const raw = getSetting(key);
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function setJSON(key: string, value: unknown): void {
  setSetting(key, JSON.stringify(value));
}

/* ------------------------------------------------------------------ */
/* What the sandbox detector has recorded lately                       */
/* ------------------------------------------------------------------ */

/**
 * How far back `recentSandboxFailures` looks.
 *
 * A day, because the settings payload this feeds is read on a page an operator
 * opens rather than watches, and a window shorter than one would go quiet
 * overnight and show a working sandbox in the morning. It is also the horizon
 * the install limit already rolls on, so two figures on that page mean the
 * same span of time.
 */
const SANDBOX_FAILURE_WINDOW_HOURS = 24;

/**
 * The `sandbox` rows of the last day, for the settings row that would otherwise
 * say `on` over an install where every wrapped tool call died.
 *
 * Here rather than beside the matcher because `sandbox.ts` is on `privsep.ts`'s
 * import path and therefore on `git.ts`'s: importing this module from there put
 * `serverLock.ts` into a cycle with `git.ts` and left its stale-lock constant
 * `NaN`, with the suite green everywhere else. The words that go with this
 * reading are `sandboxFailureNote`, which stays over there and stays pure.
 *
 * The index this needs is partial — `idx_run_events_sandbox` in `migrate()` —
 * because `run_events` grows with every tool failure in every run and this is
 * the one question about it that does not come in by run.
 */
export function recentSandboxFailures(now = Date.now()): SandboxFailureReading {
  const rows = db()
    .prepare(
      "SELECT payload FROM run_events WHERE kind = 'sandbox' AND ts >= ? ORDER BY ts DESC",
    )
    .all(now - SANDBOX_FAILURE_WINDOW_HOURS * 3_600_000) as {
    payload: string | null;
  }[];

  let latest: SandboxFailureReading["latest"] = null;
  for (const row of rows) {
    try {
      const payload = JSON.parse(row.payload ?? "") as Partial<SandboxRefusal>;
      if (typeof payload.matched === "string" && typeof payload.reason === "string") {
        latest = { matched: payload.matched, reason: payload.reason };
        break;
      }
    } catch {
      // A row whose payload does not parse still counts as a failure — the
      // count comes off the rows and not off this loop — and the next one down
      // supplies the words. Dropping the whole reading over one unreadable row
      // would be the silent zero this pair of functions exists to refuse.
    }
  }

  return { count: rows.length, hours: SANDBOX_FAILURE_WINDOW_HOURS, latest };
}

/**
 * The newest work cycles' `system:init` events, newest first, across runs.
 *
 * No index: the scan runs backwards over the primary key and stops at `limit`,
 * and a cycle stores about one init per 150 rows, so fifty of them cost about
 * 7,500 rows — 25 ms, parse included, against a 140,000-row table on
 * 2026-09-27. A row that does not parse is skipped rather than failing the
 * reading; the next one down is as good.
 */
export function recentCycleInits(limit: number): CycleInit[] {
  const rows = db()
    .prepare(
      "SELECT run_id, ts, payload FROM run_events" +
        " WHERE kind = 'log' AND json_extract(payload, '$.message') = 'system:init'" +
        " ORDER BY id DESC LIMIT ?",
    )
    .all(limit) as { run_id: string; ts: number; payload: string }[];
  const inits: CycleInit[] = [];
  for (const row of rows) {
    try {
      const payload = JSON.parse(row.payload) as { raw?: unknown };
      inits.push({ runId: row.run_id, ts: row.ts, raw: payload.raw });
    } catch {
      continue;
    }
  }
  return inits;
}
