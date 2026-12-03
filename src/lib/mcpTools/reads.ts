import path from "node:path";
import { fmtUSD } from "../format";
import {
  FAILURES_LISTED_DEFAULT,
  FAILURES_LISTED_MIN,
  MAX_FAILURES_LISTED,
  RECENT_ROWS_DEFAULT,
  RECENT_ROWS_MAX,
  RECENT_ROWS_MIN,
} from "../mcpLimits";
import {
  activeRuns,
  currentSnapshot,
  describeFolder,
  getRun,
  providerRecordsSpend,
  runEvents,
} from "../orchestrator";
import { diffAsText, runDiff } from "../diff";
import {
  chatOwnsRun,
  findPastProposals,
  type CapabilitySubject,
  type ProposalStatus,
} from "../chat";
import {
  getInstance,
  instanceOwnsRun,
  lastRunAt,
  listWorkflows,
  liveBlocksOf,
  liveRunsOf,
  placeholderUses,
  proposedWorkflowRunOf,
} from "../workflows";
import { getSchedule, scheduleView } from "../schedules";
import { getSettings } from "../settings";
import { scanDreaming } from "../dreaming";
import {
  ledgerCounts,
  listNotes,
  noteStillPresent,
  writtenSignatures,
} from "../dreamingLedger";
import { resolveKnowledgeRoot } from "../knowledge";
import { nonStringArg, text } from "./common";

/**
 * The readers the /api/mcp tools answer with: one run, its patch, the windows,
 * the saved workflows, other conversations' proposals and the Dreaming
 * recurrence readout.
 *
 * Beside the route that serves them rather than in it: a route file may export
 * only its HTTP methods, `runtime` and `dynamic` — `next build`'s route type
 * check fails on any other export — and the list and the handlers that serve it
 * must share one home both can import.
 */

/**
 * What one `get_run_diff` may return.
 *
 * Smaller than the reviewer's budget on purpose: a review is one call about one
 * diff, where this is a turn that may look at several runs and still has to
 * think afterwards — and `settings.chatTurnBudgetUSD` is what pays for it.
 */
const MAX_DIFF_TEXT_BYTES = 60_000;

/** How much of one error sample the tool repeats. The pane shows more. */
const FAILURE_SAMPLE_CHARS = 300;

/**
 * How much of an input's saved default `list_workflows` repeats.
 *
 * A default may be 8,000 characters and a workflow may declare twelve, on
 * every workflow in a reply the chat reads before it proposes anything. What
 * the model needs of one is whether it exists and what kind of text it is; the
 * whole of it is on the card the operator reads, resolved at the click.
 */
const DEFAULT_VALUE_SHOWN_CHARS = 300;

/** How many places `list_workflows` shows one input landing in, and how much of the text either side. */
const INPUT_USES_SHOWN = { uses: 3, around: 80 } as const;

/** How much of a past proposal's task is repeated, and of each value a start was proposed with. */
const PAST_PROPOSAL_TEXT_CHARS = 200;

/**
 * One run, as much as is worth reading in a tool result.
 *
 * The log is tailed rather than sent whole for the reason the run page tails
 * it: a run that worked for a day has tens of thousands of events, and a tool
 * result that large is spend with no information in it. `dropped` is reported
 * for the same reason a shortened diff says so.
 *
 * The diff is a *summary* here — file names and line counts — with the patch
 * itself behind `get_run_diff`. Splitting them is what keeps "what did this run
 * touch" cheap enough to ask about several runs in a row.
 */
export async function getRunDetail(args: Record<string, unknown>) {
  const runId = String(args.runId ?? "").trim();
  const run = getRun(runId);
  if (!run) return text(`No run with id "${runId}". Call list_runs.`, true);

  const limit = Math.min(
    Math.max(Number(args.events) || RECENT_ROWS_DEFAULT, RECENT_ROWS_MIN),
    RECENT_ROWS_MAX,
  );
  const { events, dropped } = runEvents(runId, 0, limit);
  const { mountId, relPath } = describeFolder(run.folder);
  const diff = await runDiff(runId);

  return text(
    JSON.stringify(
      {
        runId: run.id,
        status: run.status,
        mountId,
        folder: relPath,
        isolated: run.isolation === "worktree",
        branch: run.worktree_branch,
        baseBranch: run.worktree_base_branch,
        createdAt: new Date(run.created_at).toISOString(),
        iterations: run.iterations,
        // See `list_runs`: unknown is null here rather than a formatted zero.
        spent: providerRecordsSpend(run.provider) ? fmtUSD(run.spent_usd) : null,
        stopReason: run.stop_reason,
        endingCode: run.ending_code,
        landedAt: run.landed_at ? new Date(run.landed_at).toISOString() : null,
        task: run.prompt,
        changed: {
          kind: diff.kind,
          reason: diff.reason,
          filesChanged: diff.filesChanged,
          added: diff.added,
          deleted: diff.deleted,
          files: diff.files
            .slice(0, 50)
            .map((f) => `${f.status} ${f.path} (+${f.added ?? "?"} −${f.deleted ?? "?"})`),
          filesOmittedFromThisList: Math.max(0, diff.files.length - 50),
          caveat: diff.caveat,
        },
        recentLog: events.map((e) => ({
          at: new Date(e.ts).toISOString(),
          kind: e.kind,
          detail: clip(JSON.stringify(e.payload)),
        })),
        logEntriesOlderThanThese: dropped,
      },
      null,
      1,
    ),
  );
}

/**
 * One log entry's payload, bounded.
 *
 * An `assistant` event carries a whole model turn and a `tool` event carries a
 * tool's entire input, so a hundred of them unbounded is a tool result larger
 * than the conversation asking for it — and this is the one tool a model is
 * told to call repeatedly. Truncated with the size named rather than silently:
 * the same rule the diff follows.
 */
function clip(s: string, max = 600): string {
  return s.length <= max
    ? s
    : `${s.slice(0, max)}… [${s.length - max} more characters]`;
}

/**
 * The patch, bounded — and saying so when it is, for `diffAsText`'s reason.
 *
 * Scoped to the caller's own runs, which is the one tool here that is. The
 * refusal names what to do instead rather than stopping at "no": a chat and a
 * block both have `--add-dir` on every mount, so the legitimate caller can read
 * the checkout itself, and a model told only that it may not is one that stops
 * looking. What the scope removes is the *stolen* token's reach — a work-cycle
 * agent is confined to the folder it was started in, and this was the one tool
 * that handed it source from every other repository. See `chatOwnsRun`.
 */
export async function getRunPatch(
  args: Record<string, unknown>,
  subject: CapabilitySubject,
) {
  const runId = String(args.runId ?? "").trim();
  if (!getRun(runId)) return text(`No run with id "${runId}". Call list_runs.`, true);

  // Exhaustive over the union rather than "chat or else", which is what the
  // third subject makes worth writing out: a work cycle is never offered this
  // tool — `callTool`'s gate refuses it first — and `false` is the answer that
  // stays correct if one ever reached here, since another run's patch is exactly
  // what this surface must not hand it and its own is not something it needs a
  // tool to read.
  const mine =
    subject.kind === "chat"
      ? chatOwnsRun(subject.chatId, runId)
      : subject.kind === "block"
        ? instanceOwnsRun(subject.instanceId, runId)
        : false;
  if (!mine) {
    return text(
      `The patch for run ${runId} is not available here: ${
        subject.kind === "chat"
          ? "this conversation did not start that run"
          : subject.kind === "block"
            ? "that run is not part of this workflow instance"
            : "a work cycle does not read another run's work"
      }. get_run still reports its status, its spend, its log and the files it ` +
        "changed, and its folder is one you can read directly.",
      true,
    );
  }

  const diff = await runDiff(runId);
  if (diff.files.length === 0) {
    return text(diff.reason ?? "This run changed nothing.");
  }

  const { text: body, shown, truncated } = diffAsText(diff, MAX_DIFF_TEXT_BYTES);
  return text(
    `${shown} of ${diff.files.length} changed files, ` +
      `+${diff.added} −${diff.deleted}${truncated ? " (truncated)" : ""}` +
      `${diff.caveat ? `\n${diff.caveat}` : ""}\n${body}`,
  );
}

/**
 * The windows, as the dashboard reads them.
 *
 * `guardFraction` alongside `fraction` rather than instead of it: the guard
 * prices each turn as `guardCostOf` does (an unpriced model at a fallback
 * rate, cache writes of unknown TTL at the dearer class) and the display does
 * not, so a chat told only the displayed number would confidently say there is
 * room in a window that will refuse the next run. Both, named, is the honest
 * answer.
 *
 * Every number here is for talking about *timing*. Nothing downstream reads it:
 * a proposal's guards come from a template or from settings, and `evaluateBudget`
 * re-reads the windows itself before every work cycle.
 */
export async function usageReport() {
  const snapshot = await currentSnapshot();
  const active = activeRuns();

  // Each window carries its own run-out because the one at the top level is the
  // earlier of the two and cannot say whose it is: a chat told "exhausted at
  // 02:15" with the session resetting at 02:45 reasonably says "wait for the
  // session reset", which frees nothing when it was the week that ran out.
  const window = (w: typeof snapshot.session) => ({
    startsAt: new Date(w.startsAt).toISOString(),
    endsAt: new Date(w.endsAt).toISOString(),
    spent: fmtUSD(w.costUSD),
    ceiling: w.limit === null ? null : fmtUSD(w.limit),
    fraction: w.fraction,
    guardFraction: w.guardFraction,
    projectedExhaustionAt:
      w.projectedExhaustionAt === null
        ? null
        : new Date(w.projectedExhaustionAt).toISOString(),
  });

  return text(
    JSON.stringify(
      {
        now: new Date(snapshot.now).toISOString(),
        session: window(snapshot.session),
        weekly: window(snapshot.weekly),
        burnCostPerHour: fmtUSD(snapshot.burnCostPerHour),
        projectedExhaustionAt: snapshot.projectedExhaustionAt
          ? new Date(snapshot.projectedExhaustionAt).toISOString()
          : null,
        running: active.filter((r) => r.status === "running").length,
        queued: active.filter((r) => r.status === "queued").length,
        paused: active.filter((r) => r.status === "paused").length,
        // Apart from `paused`, because a chat deciding what to start reads that
        // as "will resume on its own", and these will not until a person acts.
        waitingForStack: active.filter((r) => r.status === "waiting-for-stack").length,
        // A null ceiling is not zero and not "unlimited" — it is a number
        // Anthropic does not publish and the operator has not supplied, so
        // every fraction above it is null too. Said outright, because a model
        // reading null as 0% would report a fresh window on a spent one.
        note:
          snapshot.session.limit === null || snapshot.weekly.limit === null
            ? "A null ceiling means the operator has set none for that window, " +
              "so its fraction is unknown rather than zero."
            : null,
      },
      null,
      1,
    ),
  );
}

/**
 * The saved workflows, as much of each as is worth reading before proposing.
 *
 * The blocks are summarised rather than dumped: a graph's node ids, prompt
 * overrides and edge conditions are what the editor needs and not what a
 * decision to propose a *new* one turns on. What that decision does turn on is
 * whether this work already has a workflow, whether one is running right now,
 * and — for a graph the chat is about to extend or imitate — which guard set
 * each step uses.
 *
 * `liveRuns`/`liveBlocks` are reported for `list_runs`' reason: work already in
 * flight is worth mentioning rather than duplicating.
 */
export function workflowReport() {
  const workflows = listWorkflows();
  if (workflows.length === 0) {
    return text(
      "No workflows are saved. propose_workflow proposes one; the operator " +
        "approves it, which saves it, and then presses Run themselves.",
    );
  }
  return text(
    JSON.stringify(
      workflows.map((w) => {
        const last = lastRunAt(w.id);
        const stored = getSchedule(w.id);
        const view = stored ? scheduleView(stored, w) : null;
        return {
          workflowId: w.id,
          name: w.name,
          lastRunAt: last === null ? null : new Date(last).toISOString(),
          liveRuns: liveRunsOf(w.id).length,
          liveBlocks: liveBlocksOf(w.id),
          instanceBudget: w.instanceBudget,
          // The saved folders Run chooses among. Reported so a model reading a
          // block that follows the choice does not take the stored first folder
          // for the only one it works in.
          folders: w.folders ?? [],
          // The inputs Run asks for, as saved. What `propose_workflow_run`
          // fills in is keyed by these names, and a model shown none would be
          // guessing at names the tool then refuses. Empty is a workflow that
          // tool refuses outright, which its description says. A default is
          // clipped, and says so; `usedIn` is the sentence each value is
          // pasted into, without which the model writes a value blind.
          variables: (w.variables ?? []).map((variable) => ({
            ...variable,
            defaultValue: clip(variable.defaultValue, DEFAULT_VALUE_SHOWN_CHARS),
            usedIn: placeholderUses(w.graph, variable.name, INPUT_USES_SHOWN),
          })),
          // Reported so a schedule is proposed against what is already there
          // rather than beside it: a workflow holds one, and a proposal for a
          // scheduled workflow replaces its recurrence on approval.
          schedule: view && {
            description: view.description,
            paused: view.paused,
            nextFireAt:
              view.nextFireAt === null ? null : new Date(view.nextFireAt).toISOString(),
            lastOutcome: view.lastCode,
            lastReason: view.lastReason,
            refusal: view.refusal,
          },
          blocks: w.graph.nodes.map((n) => ({
            id: n.id,
            name: n.name,
            kind: n.kind,
            templateId: n.templateId,
            mountId: n.mountId || null,
            folder:
              n.kind === "merge" || n.kind === "deliver" || n.kind === "gate"
                ? null
                : n.folder,
            ...(n.followsChosenFolder ? { followsChosenFolder: true } : {}),
            fanOut: n.fanOut,
            after: w.graph.edges
              // A `repeats` link is containment, not a wait: the loop it names
              // creates this block once per pass.
              .filter((e) => e.to === n.id && e.edge !== "repeats")
              .map((e) => `${e.from} (${e.edge})`),
          })),
        };
      }),
      null,
      1,
    ),
  );
}

/**
 * What became of the press of Run an approved workflow-run proposal made, as a
 * member to spread into a proposal's report — nothing for a row that made none.
 *
 * One function for `list_proposals` and `list_past_proposals`, so the chat
 * that proposed a start is told no less about it than every other chat is.
 * `approved` says a person agreed; whether the graph is still working, ended
 * or could not be built is the instance's, and with only an id beside
 * `approved` a card that started a graph reads as an approval nothing is known
 * about. An instance that went with its workflow is said to be gone rather
 * than left as an id naming nothing, for the reason a purged run is.
 */
export function proposedStartOutcome(p: { instance_id: string | null }) {
  if (!p.instance_id) return {};
  const instance = getInstance(p.instance_id);
  return {
    instance: instance
      ? {
          instanceId: instance.id,
          status: instance.status,
          liveRuns: instance.liveRunCount,
          error: instance.error,
        }
      : { instanceId: p.instance_id, gone: true },
  };
}

/** A workflow-run proposal's record with each value clipped, or null where it cannot be read. */
function pastWorkflowRun(p: { workflow_run: string | null }) {
  const stored = proposedWorkflowRunOf(p);
  if (!stored) return null;
  return {
    ...stored,
    values: Object.fromEntries(
      Object.entries(stored.values).map(([name, value]) => [
        name,
        clip(value, PAST_PROPOSAL_TEXT_CHARS),
      ]),
    ),
  };
}

const PAST_PROPOSAL_STATUSES: readonly ProposalStatus[] = [
  "pending",
  "approved",
  "rejected",
  "failed",
];

/**
 * Other conversations' proposals, and how the work they started ended.
 *
 * The run outcome is read off the run row rather than off the proposal, because
 * `approved` only says a person agreed: whether the work then happened is the
 * run's `status` and `reported_done`, and a model told only "approved" proposes
 * the same job again believing it is done. A run since purged is said to be
 * gone rather than dropped, for the reason a deleted task is.
 *
 * An approved start of a saved workflow became no run row of its own but a
 * press of Run, so it is reported as `instance` on the same ground: with only
 * `run: null` beside `approved`, a card that started a whole graph reads as an
 * approval nothing came of.
 */
export function pastProposalsTool(args: Record<string, unknown>, chatId: string) {
  const notString = nonStringArg(args, "mountId", "folder", "query");
  if (notString) return notString;
  const status = args.status === undefined ? null : String(args.status);
  if (status !== null && !PAST_PROPOSAL_STATUSES.includes(status as ProposalStatus)) {
    return text(`status must be one of ${PAST_PROPOSAL_STATUSES.join(", ")}.`, true);
  }
  const mountId = String(args.mountId ?? "").trim() || null;
  const folder = String(args.folder ?? "").trim() || null;
  if (folder !== null && mountId === null) {
    return text("folder needs the mountId it is in, from list_folders.", true);
  }
  const query = String(args.query ?? "").trim();

  const { proposals, total } = findPastProposals({
    excludeChatId: chatId,
    status: status as ProposalStatus | null,
    mountId,
    folder,
    q: query,
    limit: Number(args.limit) || undefined,
  });
  if (total === 0) {
    const filtered = status !== null || mountId !== null || query !== "";
    return text(
      filtered
        ? "No proposal in any other conversation matches that."
        : "No other conversation has proposed anything yet.",
    );
  }

  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
  return text(
    JSON.stringify(
      {
        total,
        shown: proposals.length,
        proposals: proposals.map((p) => {
          const run = p.run_id ? getRun(p.run_id) : null;
          return {
            proposalId: p.id,
            conversation: p.chat_title,
            kind: p.kind,
            title: p.title,
            status: p.status,
            proposedAt: iso(p.created_at),
            decidedAt: iso(p.decided_at),
            mountId: p.mount_id,
            folder: p.folder,
            templateId: p.template_id,
            task: p.task.slice(0, PAST_PROPOSAL_TEXT_CHARS),
            // Why it failed, in the approval's own words. A rejection has none.
            error: p.error,
            workflowId: p.workflow_id,
            // What a workflow-run proposal asked for — the workflow, the text
            // the chat wrote and the folder — off the row, so a card still
            // waiting or rejected says which workflow it was about;
            // `workflowId` above is set only once an approval settles there.
            // Each value clipped to the task's bound: this is another
            // conversation's text, read to recognise the work and not to
            // repeat it, and a value may be forty times the task beside it.
            ...(p.kind === "workflow-run" ? { workflowRun: pastWorkflowRun(p) } : {}),
            ...proposedStartOutcome(p),
            run: !p.run_id
              ? null
              : run
                ? {
                    runId: run.id,
                    status: run.status,
                    reportedDone: run.reported_done === 1,
                    stopReason: run.stop_reason,
                    spent: providerRecordsSpend(run.provider) ? fmtUSD(run.spent_usd) : null,
                  }
                : { runId: p.run_id, gone: true },
          };
        }),
      },
      null,
      1,
    ),
  );
}

/**
 * The recurrence readout and the Dreaming ledger, joined for a turn to read.
 *
 * Two lists rather than one, and `docs/agent/dreaming.md`'s three kinds of
 * nothing are why: a failure with no note is either one no night has qualified
 * yet or one on an install where Dreaming is off, and a note whose failure no
 * longer recurs is still what is known about it. Merged, an empty notes column
 * reads as "nothing is known" on an install that simply never turned the writer
 * on.
 *
 * A note's path is handed over only when `noteStillPresent` proves it is a file
 * inside the vault now — the row's path is what a run *reported*, and a stored
 * path is not evidence about the filesystem it is read back into.
 */
export async function recurringFailuresTool(args: Record<string, unknown>) {
  const notString = nonStringArg(args, "query");
  if (notString) return notString;
  const settings = getSettings();
  const limit = Math.min(
    Math.max(Math.trunc(Number(args.limit)) || FAILURES_LISTED_DEFAULT, FAILURES_LISTED_MIN),
    MAX_FAILURES_LISTED,
  );
  const query = String(args.query ?? "").trim().toLowerCase();
  const matches = (signature: string, sample: string) =>
    !query ||
    signature.toLowerCase().includes(query) ||
    sample.toLowerCase().includes(query);

  const readout = await scanDreaming({
    timeZone: settings.dreamingTimeZone,
    sinceDays: settings.transcriptRetentionDays,
  });
  const root = resolveKnowledgeRoot(settings);
  const recurring = new Map(readout.recurring.map((r) => [r.signature, r]));

  // `listNotes` stops at `NOTE_LIMIT`; the suppression set must not, or a note
  // past the cut would list its failure as never written.
  const ledger = listNotes();
  const ledgerCut = ledgerCounts().notes > ledger.length;
  const written = writtenSignatures();
  const notes = ledger.filter((n) => matches(n.signature, n.sample));
  const unwritten = readout.recurring.filter(
    (r) => !written.has(r.signature) && matches(r.signature, r.sample),
  );

  return text(
    JSON.stringify(
      {
        caveat:
          "A signature is normalised error text, not a cause: one cause can " +
          "appear as several signatures and one signature can carry several " +
          "causes. A note's diagnosis is a hypothesis to check.",
        window: {
          daysWithErrors: readout.days.length,
          since: readout.days[0] ?? null,
        },
        vault: root.ok ? { path: root.root } : { path: null, reason: root.reason },
        notes: {
          total: notes.length,
          shown: Math.min(notes.length, limit),
          ...(ledgerCut
            ? { searchedNewest: ledger.length, olderNotesNotSearched: true }
            : {}),
          // Which of the three kinds of nothing, because an empty list reads as
          // "nothing is known" on an install that simply never turned the writer
          // on — and as "Dreaming is off" to a query that matched no note.
          ...(notes.length === 0
            ? {
                why:
                  ledger.length > 0
                    ? "No note matches this query."
                    : settings.dreamingEnabled
                      ? "Dreaming is on and has not written a note yet."
                      : "Dreaming is off, so no notes have been written. The failures below are still counted.",
              }
            : {}),
          items: notes.slice(0, limit).map((n) => {
            const present = root.ok ? noteStillPresent(root.root, n.notePath) : null;
            const now = recurring.get(n.signature);
            return {
              signature: n.signature,
              sample: n.sample.slice(0, FAILURE_SAMPLE_CHARS),
              notePath:
                present === true && root.ok && n.notePath
                  ? path.resolve(root.root, n.notePath)
                  : null,
              // null is "no path recorded, or the vault is unreachable" — never
              // "deleted", which is `false`.
              present,
              writtenFor: n.night,
              recurringNow: now
                ? { days: now.days.length, instances: now.instances, lastSeen: now.days.at(-1) }
                : null,
            };
          }),
        },
        notYetWritten: {
          total: unwritten.length,
          shown: Math.min(unwritten.length, limit),
          items: unwritten.slice(0, limit).map((r) => ({
            signature: r.signature,
            sample: r.sample.slice(0, FAILURE_SAMPLE_CHARS),
            days: r.days.length,
            firstSeen: r.days[0],
            lastSeen: r.days.at(-1),
            instances: r.instances,
          })),
        },
      },
      null,
      1,
    ),
  );
}
