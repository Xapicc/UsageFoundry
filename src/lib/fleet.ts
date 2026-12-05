import {
  carriesFractionGuard,
  fractionGuardRefusal,
  guardWindowsOf,
  installWindowPolicyIsOff,
  installWindowReopenRefusal,
  spendsClaudeWindows,
  type GuardSnapshots,
  type GuardWindows,
} from "./budget";
import { installWindowPolicy } from "./installBudget";
import { db } from "./db";
import { newWorkPaused, setNewWorkPaused } from "./settings";
import {
  getRun,
  promoteQueued,
  releaseDependents,
  reopenRun,
  stopRun,
  stopWaitingRun,
  sweepPaused,
  topologicalOrder,
  type RunRow,
  type RunStatus,
} from "./orchestrator";
import { haltSteps, stopInstance, type HaltReport } from "./workflows";

/**
 * The three things an operator running a fleet can do to it at once.
 *
 * Every stop in this app was per run or per workflow instance, and at
 * twenty-five unattended runs across many repositories that is twenty-five HTTP
 * requests through twenty-five pages — so the only install-wide control was
 * stopping the container, which discards every in-flight cycle's accounting.
 * This module adds the three missing ones and *composes* them out of the
 * transitions that already exist rather than inventing a fourth way for a run to
 * end:
 *
 *   - `stopFleet` walks workflow instances through the one door they already
 *     have (`stopInstance`) and the runs outside them through `stopRun` and
 *     `stopWaitingRun`, choosing between the two with the very same
 *     `haltSteps` a workflow halt uses. There is no new status, no new signal
 *     path and no second answer to "which rows does this take down".
 *   - The hold on new work is `settings.newWorkPaused`, read by the seven places
 *     that start work and by nothing else. It is documented beside the flag.
 *   - `reopenFleet` is `reopenRun` in a loop over an explicit list of ids, with
 *     one budget laid over each run's own rather than in place of it.
 *
 * This module sits *above* both `orchestrator.ts` and `workflows.ts` and nothing
 * in either imports it, which is what keeps the graph acyclic. The flag itself
 * lives in `settings.ts` precisely because it has to be readable from below.
 */

/** Statuses a run has not finished in, including the one that holds nothing. */
const FLEET_STATUSES: readonly RunStatus[] = [
  "waiting",
  "queued",
  "running",
  "paused",
  "waiting-for-stack",
];

/**
 * What a fleet stop is recorded as, on a run that belongs to no workflow.
 *
 * A **fragment** with no full stop, `stopRun`'s rule: each of its branches
 * appends the clause saying what the run was doing when the stop landed. It says
 * "every run in flight" rather than "by operator" because that is the one thing
 * distinguishing this afterwards from twenty-five separate presses of Stop, and
 * a run page read a week later has nothing else to go on.
 */
const FLEET_CAUSE = "Stopped by the operator with every run in flight";

export interface FleetStopReport {
  /** Runs whose child got the kill ladder. */
  signalled: string[];
  /** Runs closed out before they could spawn. */
  cancelled: string[];
  /**
   * Runs that were still waiting — `haltSteps`' `block` step, whose name the
   * wire keeps — now `stopped` as their own Stop would leave them.
   */
  blocked: string[];
  /** Rows that moved between the decision and the write. */
  untouched: string[];
  /** Workflow instances halted whole, each through its own one door. */
  instances: HaltReport[];
}

/** Every run that has not finished, in creation order. */
function liveRuns(): RunRow[] {
  return db()
    .prepare(
      `SELECT * FROM runs WHERE status IN (${FLEET_STATUSES.map(() => "?").join(",")})
        ORDER BY created_at`,
    )
    .all(...FLEET_STATUSES) as RunRow[];
}

/** Workflow instances a halt would still act on. */
function startedInstances(): string[] {
  return (
    db()
      .prepare("SELECT id FROM workflow_instances WHERE status = 'started'")
      .all() as Array<{ id: string }>
  ).map((r) => r.id);
}

/**
 * Stop everything: every workflow instance, then every run outside one.
 *
 * **Instances first, and each through `stopInstance`.** A workflow is not merely
 * a set of runs — it has orchestrator blocks, which *create* runs, and a block
 * left `thinking` while this walk ran could emit into a fleet that is being
 * taken down, every one of those runs arriving behind the walk. `stopInstance`
 * already closes that door before it signals anything, and reusing it is also
 * what keeps `workflow_instance_blocks`, the queued merges and the instance's
 * own recorded cause in step with the members.
 *
 * **Then waiting rows, before any live run is signalled**, which is `walkMembers`'
 * ordering for `walkMembers`' reason: stopping a run releases its dependents,
 * and a dependent released a moment before this reached it would be admitted,
 * promoted and spawned — a run starting *because* the fleet was stopped. The
 * whole walk is synchronous from the first instance to the last run, so nothing
 * can interleave with it.
 *
 * Those rows are written `stopped`, as Stop on each one's page would write
 * them, and not `blocked` as a workflow halt writes its members. A halted
 * member is kept from revival by its instance's `stopping`; a run outside one
 * has nothing like it, so a `blocked` row was woken by picking up the run in
 * front of it — undoing the fleet's stop of a run nobody had picked up.
 *
 * The one exposure this shares with a workflow halt is a queued run promoted by
 * an earlier stop inside the same turn: `promoteQueued` claims the row
 * synchronously, so the pass below sees it as `running` and `stopRun` reaches
 * it, and `startRun`'s pre-spawn checkpoint sees the interrupt before any child
 * exists. It costs a transcript scan, not a billed cycle.
 *
 * It does **not** set the hold on new work. That is a separate control and a
 * separate decision: an operator stopping a fleet to re-point it wants the
 * queue to carry on afterwards, and one that wants both presses both. The route
 * offers them together; this function does one thing.
 */
export function stopFleet(): FleetStopReport {
  const report: FleetStopReport = {
    signalled: [],
    cancelled: [],
    blocked: [],
    untouched: [],
    instances: [],
  };

  for (const instanceId of startedInstances()) {
    const outcome = stopInstance(instanceId, { kind: "fleet" });
    if (outcome.ok) report.instances.push(outcome.report);
  }

  // Re-read, because the walk above has just moved most of them — and because a
  // dependent of a halted member may have been released into the queue by it.
  const steps = haltSteps(liveRuns(), FLEET_CAUSE);

  for (const step of steps) {
    if (step.action !== "block") continue;
    if (stopWaitingRun(step.id, step.reason, "operator_stop")) {
      report.blocked.push(step.id);
    } else {
      report.untouched.push(step.id);
    }
  }

  for (const step of steps) {
    if (step.action !== "stop") continue;
    const outcome = stopRun(step.id, FLEET_CAUSE);
    if (outcome === "signalled") report.signalled.push(step.id);
    else if (outcome === "cancelled") report.cancelled.push(step.id);
    else report.untouched.push(step.id);
  }

  return report;
}

/**
 * Set or clear the hold on new work.
 *
 * Clearing it re-asks both questions the hold suppressed, in the order the
 * ordinary path asks them: `releaseDependents` first, because a run it admits
 * joins the queue rather than starting there, and then `promoteQueued`, which is
 * where folder reservation, FIFO order and the concurrency cap live. Without
 * this pair the queue would sit still until the next terminal transition
 * happened to wake it, which on a fleet that has just been stopped is never.
 *
 * Then the sweeper, because the hold kept every park whose wait ended under it
 * parked rather than queued — a restart closes the queue out — and its own
 * timer is a minute. It promotes what it re-queues itself, and a run parked on
 * a window needs a usage snapshot first, so it rejoins a moment after this
 * returns rather than inside it.
 *
 * An orchestrator block the hold left `waiting` needs no call of its own here:
 * `releaseDependents` ends by advancing every workflow instance, which claims
 * it, so it is decided a turn after this returns.
 *
 * `tickSchedules` needs nothing here: its timer keeps running throughout and
 * decides again on its own cadence. Deliberately so — a schedule's missed
 * windows are recorded and not made up, and resuming the fleet is not a reason
 * to press Run for an occurrence that passed while it was held.
 */
export function setFleetPaused(paused: boolean): void {
  setNewWorkPaused(paused);
  if (!paused) {
    releaseDependents();
    promoteQueued();
    void sweepPaused();
  }
}

export interface FleetState {
  newWorkPaused: boolean;
  /** Runs not finished, by status. Every key is present, including zeroes. */
  counts: Record<RunStatus, number>;
  /** Workflow instances a stop would still act on. */
  startedInstances: number;
}

/** What the fleet is doing, for a page that has to say whether it is held. */
export function fleetState(): FleetState {
  const counts = {} as Record<RunStatus, number>;
  for (const status of FLEET_STATUSES) counts[status] = 0;
  for (const run of liveRuns()) counts[run.status] = (counts[run.status] ?? 0) + 1;
  return {
    newWorkPaused: newWorkPaused(),
    counts,
    startedInstances: startedInstances().length,
  };
}

/**
 * The ids in the order they have to be picked up: every run after any run in the
 * same list that it waits for, and otherwise oldest first.
 *
 * The page sends its ids newest first, which puts a dependent ahead of the run it
 * waits for, and taken in that order the pair can end up working at once. A
 * dependent that never started goes back to `waiting` and is decided on the
 * spot, and at that moment its dependency is still exactly as it ended — a run
 * that did a cycle and failed or was stopped, which is everything an `on-finish`
 * edge asks for — so it is admitted to the queue, and then the dependency is
 * queued beside it. Picked up first, the dependency has left the terminal set by
 * the time the dependent is decided, and the dependent stays behind it.
 *
 * `topologicalOrder` over the `run_deps` rows among these ids rather than a sort
 * on `created_at`, although a dependency is always created first: the stamp is a
 * millisecond and a workflow creates a chain inside one, so a tie would leave
 * the order to `id`, which is random. `created_at` is the tie-break instead —
 * `restartClosedRuns`' order, and the one the queue promotes in, since each pick
 * up promotes before the next is decided — and `rowid`, the write order, breaks
 * a shared millisecond exactly as `queueCompare` does: a fan-out lands in one,
 * and ordered on `id` its runs would be picked up, and so started, in UUID order.
 * Only edges inside the list matter: a run that is not being picked up does not
 * change while this loop runs, except through `reviveBlockedDependents`, which
 * already follows a chain transitively.
 *
 * Ids with no row come last, where `reopenFleet` refuses them by name.
 */
function dependenciesFirst(ids: readonly string[]): string[] {
  const unique = [...new Set(ids)];
  if (unique.length < 2) return unique;
  const marks = unique.map(() => "?").join(",");
  const nodes = db()
    .prepare(`SELECT id FROM runs WHERE id IN (${marks}) ORDER BY created_at, rowid`)
    .all(...unique) as Array<{ id: string }>;
  const edges = db()
    .prepare(
      `SELECT depends_on AS "from", run_id AS "to" FROM run_deps
        WHERE run_id IN (${marks}) AND depends_on IN (${marks})`,
    )
    .all(...unique, ...unique) as Array<{ from: string; to: string }>;
  // `unplaced` can only be a loop, which admission refuses; kept rather than
  // dropped, because an id the page sent must come back reopened or refused.
  const { order, unplaced } = topologicalOrder({ nodes, edges });
  const known = new Set(nodes.map((n) => n.id));
  return [...order, ...unplaced, ...unique.filter((id) => !known.has(id))];
}

export interface FleetReopenReport {
  reopened: string[];
  refused: Array<{ id: string; reason: string }>;
}

/** The readings `reopenFleet` judges a pick-up's fraction guards against. */
export type FleetGuardSnapshots = GuardSnapshots;

/**
 * The budget a pick-up hands one run: the sheet's fields laid over that run's
 * own stored blob, with the cycle cap rebuilt from what it has used.
 *
 * One function because two things read it and must never disagree — the refusal
 * that asks whether the guards in it can be read, and `reopenRun`, which writes
 * it to the row. A fraction in the stored blob is carried forward by the merge
 * exactly as a spending limit is, so what the run will be bound by is whatever
 * this returns, and nothing else is the thing to check.
 */
function pickUpBudget(
  run: RunRow,
  wire: Record<string, unknown>,
  moreIterations: unknown,
): Record<string, unknown> {
  // The sheet's fields over this run's own, never in place of them. Parsed
  // unguarded for `reopenRun`'s reason: every `runs.budget` this app writes
  // is JSON it wrote itself, and a row that is not is a corrupted database
  // rather than a refusal to word.
  const stored = JSON.parse(run.budget) as Record<string, unknown>;
  const cycles =
    moreIterations === undefined
      ? {}
      : {
          maxIterations:
            moreIterations === null
              ? null
              : run.iterations -
                  run.validation_cycles -
                  (run.second_guess ?? 0) +
                  Number(moreIterations),
        };
  return { ...stored, ...wire, ...cycles };
}

/**
 * Which readings a pick-up of these runs has to have in hand before the
 * synchronous loop starts, so the route can fetch them and `reopenFleet` need
 * not await.
 *
 * A reading is asked for only when some run in the batch would carry a fraction
 * guard under the budget it is about to be handed: the page's sheet sends
 * neither fraction, so for nearly every batch this answers nothing and no
 * transcript scan is paid for. Ids with no row are skipped here and refused by
 * name in the loop.
 *
 * **And a second reason to fetch Claude's reading**, on installs that turned the
 * ceiling on Claude's windows: `reopenFleet` asks that limit of every run it
 * picks up, and it is install-wide and set on its own two settings rather than
 * on anything in the budget the sheet sends. `POST /api/runs` widened its own
 * fetch the same way for the same reason. A `local` or `codex` run is never
 * refused by that limit, so a batch of nothing but those still fetches nothing.
 */
export function fleetGuardWindows(
  ids: readonly string[],
  budget: unknown,
): GuardWindows[] {
  const { moreIterations, ...wire } = (budget ?? {}) as Record<string, unknown>;
  const windowLimitOn = !installWindowPolicyIsOff(installWindowPolicy());
  const needed = new Set<GuardWindows>();
  for (const id of ids) {
    const run = getRun(id);
    if (!run) continue;
    if (carriesFractionGuard(pickUpBudget(run, wire, moreIterations))) {
      needed.add(guardWindowsOf(run));
    }
    if (windowLimitOn && spendsClaudeWindows(run.provider)) needed.add("claude");
  }
  return [...needed];
}

/**
 * Pick up several finished runs at once, under one budget.
 *
 * The list is the ids **the page displayed**, which is `POST /api/chat/[id]/approve`'s
 * rule and the same reasoning: a run that reached a terminal state between the
 * render and the click must not be swept into a reopen nobody saw. So there is
 * no "reopen everything failed" selector on the wire — the caller says which,
 * and `reopenRun` still refuses each one on its own terms and by name.
 *
 * The ids the page displayed are still only the page's answer, though, and one
 * of them may be a run the operator has since held back: `set_aside_at` is
 * checked here, against the row, at the moment of the write. Same rule the
 * server lock follows — a list is a reading, and a reading is stale.
 *
 * One budget for all of them, because the usual reason a fleet needs picking up
 * is one thing that ended all of it — a restart, a wall, a spending limit set too
 * low — and re-entering the same numbers twenty-five times is what makes the
 * existing route unusable at this scale rather than merely tedious. The per-run
 * refusals are unchanged: a run that has already used the cycles this budget
 * allows is still refused, and still says so.
 *
 * That one budget is **merged over each run's own stored blob rather than
 * substituted for it**, and the difference is the whole of this function's
 * correctness. `reopenRun` writes `budget=?` from the policy it is handed, so
 * handing it the sheet's two fields would rewrite every run's limits to the
 * two the sheet happens to expose and silently drop the rest — a time limit, a
 * token limit, an enforcement mode the operator chose per run, gone on a press
 * aimed at the cycle cap. Spreading the wire over the stored blob keeps an
 * explicit answer explicit (a blank cycle cap arrives as `null` and means "no
 * cycle limit" here exactly as it does anywhere else) while a field the sheet
 * never asked about keeps the value that run was started with. `permissionMode`
 * is untouched by this: it rides on the stored blob, `normalizePolicy` drops it,
 * and `reopenRun` reads it back off the row — reopening is not a second route
 * to `--permission-mode` and merging must not make it one.
 *
 * The sheet's cycle field is **more work cycles**, `moreIterations` on the wire,
 * and it becomes a cap per run: what that run has used plus the answer. One
 * total cannot mean the same thing for twenty-five runs at different points —
 * the sheet opened at 1, sent as `maxIterations`, and refused every run that
 * had finished a cycle, which is nearly every run this exists for. The cycles a
 * task check granted are taken off what was used, because the guard reads the
 * cap as `maxIterations + validation_cycles` and adding them again would buy
 * each one a second time — and so is the one Second Guessing bought, since
 * `reopenRun` widens the cap by `validation_cycles + second_guess` and a run
 * picked up with "1 more" after a second look would otherwise get two.
 * A `maxIterations` on the wire is still a total, and
 * `moreIterations` wins over it; `null` is "no cycle limit" either way.
 *
 * Sequential and synchronous, `approveProposal`'s rule: `createRun`'s folder
 * claim and `reopenRun`'s checkout check are only atomic inside one event-loop
 * turn, and two runs reopened into one checkout is exactly what that check
 * exists to stop. And in dependency order rather than the order the page sent,
 * for the reason `dependenciesFirst` gives.
 *
 * A run whose merged budget carries a fraction guard that has nothing to read is
 * refused here, per run and by its short id, and left as it was: `POST
 * /api/runs/[id]/reopen` refuses the same condition, and `reopenRun` carries a
 * stored fraction forward without asking. Asking needs a usage reading, which is
 * async, so the route fetches the ones `fleetGuardWindows` names *before* this
 * loop and hands them in as `snapshots` — the loop itself still awaits nothing.
 * A caller that passes none gets every fraction-guarded run refused, which is
 * the safe way to be wrong.
 *
 * The install's ceiling on Claude's windows is asked of every run in the same
 * loop, off the same `snapshots.claude`, and refused the same way. Without it a
 * pick-up of stopped Claude runs over the limit answered 200 and queued them,
 * each one then ended at its first pre-cycle guard on `install_session` — so the
 * limit held, but the operator got N stopped runs and a torn-down checkout
 * instead of one refusal at the button.
 */
export function reopenFleet(
  ids: readonly string[],
  budget: unknown,
  snapshots: FleetGuardSnapshots = {},
): FleetReopenReport {
  const report: FleetReopenReport = { reopened: [], refused: [] };
  const { moreIterations, ...wire } = (budget ?? {}) as Record<string, unknown>;
  // Once for the pick-up rather than once per run: it is a settings read, and
  // `installWindowReopenRefusal` answers `null` for an off limit either way.
  const windowPolicy = installWindowPolicy();

  for (const id of dependenciesFirst(ids)) {
    const run = getRun(id);
    if (!run) {
      report.refused.push({ id, reason: "No such run." });
      continue;
    }
    // Refused here rather than inside `reopenRun`, and that split is the whole
    // design of the flag: setting a run aside answers the *bulk* pick-ups, so
    // its own page must go on offering Resume — and pressing that is the
    // decision being taken back, which is why `reopenRun` clears the column
    // instead of reading it. Named in the report rather than skipped, because
    // the count on the button came from a list rendered before this press and
    // an operator who set one aside a moment ago is owed the sentence saying so.
    if (run.set_aside_at !== null) {
      report.refused.push({
        id,
        reason: "Set aside. Pick it up on its own page if you want it back.",
      });
      continue;
    }
    const merged = pickUpBudget(run, wire, moreIterations);
    // After the set-aside check and before `reopenRun`, which would carry a
    // stored fraction forward unread; refused here so the row is left exactly as
    // it was and the report names the run, not the batch.
    const unreadable = fractionGuardRefusal(run, merged, snapshots);
    if (unreadable) {
      report.refused.push({ id, reason: unreadable });
      continue;
    }
    // Then the install's own ceiling, which is install-wide and so is asked of
    // every run rather than only of the ones whose budget carries a fraction.
    // `installWindowReopenRefusal` holds the provider line: a `local` or `codex`
    // run in this batch is admitted whatever the window says.
    const overWindow = installWindowReopenRefusal(run.provider, windowPolicy, snapshots.claude);
    if (overWindow) {
      report.refused.push({ id, reason: overWindow });
      continue;
    }
    const outcome = reopenRun(id, merged);
    if (outcome.ok) report.reopened.push(id);
    else report.refused.push({ id, reason: outcome.reason });
  }

  return report;
}

/**
 * The answer to a pick-up that refused every run it was given: each one by its
 * short id and its own sentence. The route used to send only the first
 * refusal, which named no run, so twenty-five refused for twenty-five reasons
 * read as one run refused for one.
 */
export function allRefusedMessage(refused: FleetReopenReport["refused"]): string {
  const count = refused.length;
  return (
    `None of ${count === 1 ? "that run" : `those ${count} runs`} could be picked up. ` +
    refused.map((r) => `${r.id.slice(0, 8)}: ${r.reason}`).join(" ")
  );
}
