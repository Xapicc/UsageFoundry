/**
 * What a halt does to one instance — pure.
 *
 * The door `workflows.ts` walks: which members a cause reaches, in what order
 * and with what action, and the report it writes. Nothing here opens a
 * transaction; `workflows.ts` keeps the door itself and re-exports what its
 * callers use, not all of this: the one helper it keeps for itself —
 * `instanceIsOpen` — is importable here, not from `workflows.ts`.
 * `LIVE_STATUSES` is still exported from `workflows.ts`, as before the
 * split.
 */

import { type RunStatus } from "./orchestrator";

/**
 * Where one press of Run has got to.
 *
 * Four of the six are read off the members rather than stored, for one reason:
 * `workflow_instances.status` records what has been *done to* an instance — it
 * was rolled back, or a halt closed its door — and never what its members have
 * got to, which is a fact about the runs and the blocks. Nothing would write
 * that second fact: a signalled child takes seconds to die, and a graph whose
 * last member settles has nobody left to run a closing pass at all, least of
 * all after a restart.
 *
 * So `stopping` and `stopped` are one halted row, told apart by whether a
 * member is still live; and `started`, `finished` and `blocked` are one unhalted
 * row, told apart by whether anything is still live and whether anything was
 * written off. `finished` says the graph reached its end, not that every member
 * succeeded — how a member ended is on the member's own row, and a word here
 * that claimed otherwise would be this app reporting a failed run as work that
 * landed.
 */
export type WorkflowInstanceStatus =
  | "started"
  | "finished"
  | "blocked"
  | "failed"
  | "stopping"
  | "stopped";

/**
 * Whether anything may still happen to this instance.
 *
 * The three unhalted readings are one fact to everything that *acts* on an
 * instance: nobody has stopped it, so it may still create runs, spend, and be
 * stopped. Each of those sites tested `status === "started"` when that was the
 * only word for an unhalted row, and each would have quietly closed a door that
 * is open the moment `finished` and `blocked` were split out of it — a stop
 * answering "this run is already stopping" over a graph that had finished on
 * its own, a deferred block never created behind a member that had settled.
 * Named rather than repeated, so widening the vocabulary again is one edit.
 */
export function instanceIsOpen(status: WorkflowInstanceStatus): boolean {
  return status === "started" || status === "finished" || status === "blocked";
}

/** Statuses a run has not finished in — it will spend, or is waiting to. */
export const LIVE_STATUSES: readonly RunStatus[] = [
  "waiting",
  "queued",
  "running",
  "paused",
  "waiting-for-stack",
];

/* ------------------------------------------------------------------ */
/* Halting — one door, whatever state the instance is in               */
/* ------------------------------------------------------------------ */

/**
 * Why an instance is being halted.
 *
 * The one thing an operator's stop and a tripped guard differ by. Everything
 * else about the halt — which members it selects, what each becomes, what it
 * refuses to touch — is identical, which is why there is one function and not
 * two: a second implementation is a second chance to forget a member, and a
 * missed member goes on spending.
 */
export type HaltCause =
  | { kind: "operator" }
  /** The guard's verdict, in full. Recorded on the instance, once. */
  | { kind: "guard"; detail: string }
  /**
   * Taken down with everything else, by one install-wide stop.
   *
   * A third kind rather than `operator` with different words, because the
   * question it answers afterwards is a different one: an operator who finds
   * twenty-five stopped runs needs to know whether somebody stopped *this*
   * workflow or reached for the switch that stops everything, and only the
   * stored cause can say so once the sentence has scrolled off.
   */
  | { kind: "fleet" };

/** One member as the decision sees it: an id, a name, and a status. */
export interface HaltMember {
  runId: string;
  nodeName: string;
  /** Null when the run row has gone — the mapping is a historical record. */
  status: RunStatus | null;
}

/**
 * What happens to one member, and what gets written on it.
 *
 * Three actions, and each is a decision this app has already made once:
 *
 *   `stop` hands it to `stopRun`. A run with a child in flight gets the kill
 *   ladder — `SIGINT` first, so a CLI that handles it can still print `result`
 *   and have its cycle *measured* rather than reconciled — and a run that has
 *   not spawned takes one of that function's pre-spawn branches. There is
 *   deliberately no second way to signal a child anywhere in this app.
 *
 *   `block` is for a member that never started and now never will: `blocked`,
 *   with nothing spent. `stopRun` would write `stopped` here, which is right
 *   when the operator is stopping *that run* — but a halted member was not
 *   singled out and it never ran, and `blocked` is what this app already writes
 *   for a run refused before its first work cycle. It also keeps it out of
 *   `REOPENABLE`, which is the honest answer: reopening one link of a chain
 *   whose predecessors were just stopped would start it on work that never
 *   happened.
 *
 *   `leave` is a member already terminal, or one whose run row has gone.
 *   Rewriting a `completed` member as stopped destroys the record of work that
 *   landed, which is the silent half of getting this wrong.
 *
 * A union rather than an optional field, so a member left alone cannot carry a
 * reason and a member being ended cannot lack one. For `block` the reason is the
 * whole sentence; for `stop` it is the attribution handed to `stopRun`, which
 * appends the clause saying what the run was doing when the halt landed.
 */
export type HaltStepOf<T> =
  | (T & { action: "stop" | "block"; reason: string })
  | (T & { action: "leave"; reason: null });

export type HaltStep = HaltStepOf<HaltMember>;

/** What a halt does to one member, for a caller that wants to name it. */
export type HaltAction = HaltStep["action"];

export interface HaltDecision {
  /** False when there is nothing to do: already stopping, or never started. */
  act: boolean;
  /** Why not, in the operator's words. Null when `act` is true. */
  note: string | null;
  /** The attribution every stopped member carries. */
  cause: string;
  /** Empty when `act` is false — an instance is halted once. */
  steps: HaltStep[];
}

/**
 * Who stopped this run, in the words that go on the row.
 *
 * A **fragment**, because `stopRun` completes it with the clause naming what the
 * run was doing ("… before it started."). Three endings have to be tellable
 * apart on sight, and these are two of them; the third is `stopRun`'s own
 * default, `Stopped by operator`, which is what a run stopped on its own page
 * says. A guard's verdict is deliberately *not* pasted in here — it is one fact
 * about one instance and lives on the instance row, rather than repeated across
 * ten member rows where it would read as ten separate findings.
 */
export function haltCause(cause: HaltCause, workflowName: string): string {
  if (cause.kind === "fleet") {
    return `Stopped by the operator with every run in flight, workflow “${workflowName}” among them`;
  }
  return cause.kind === "operator"
    ? `Stopped by the operator with all of workflow “${workflowName}”`
    : `Stopped by the budget guard on workflow “${workflowName}”`;
}

/**
 * What a halt does to each member — the whole decision, and nothing that writes.
 *
 * Pure and unit-tested for the reason `releasableRuns` and `selectPromotable`
 * are: both ways of being wrong are silent and expensive. A member the selection
 * misses goes on spending under a workflow the operator believes is stopped; a
 * `completed` member rewritten as stopped destroys the record of work that
 * landed, and there is nothing on the page afterwards to say it ever happened.
 *
 * `members` is the instance's run list *as it stands*, which is what makes a
 * stop arriving mid-instantiation a non-event: a block whose `createRun` has not
 * happened is not in the table, so it is not selected — and it is never created
 * either, because `startWorkflow` holds the event-loop turn from its first
 * `createRun` to its last and a rolled-back pass leaves the instance `failed`,
 * which this refuses.
 */
export function haltPlan(
  instance: {
    status: WorkflowInstanceStatus;
    workflowName: string;
    /**
     * Orchestrator blocks still deciding, or still waiting to. Counted here
     * because "nothing is live, so there is nothing to halt" must not be
     * answered from the runs alone: a graph whose only remaining member is a
     * block with a billed child in flight would otherwise be told it had
     * already finished, and the child would go on to start runs.
     */
    liveBlocks: number;
  },
  members: readonly HaltMember[],
  cause: HaltCause,
): HaltDecision {
  const attribution = haltCause(cause, instance.workflowName);

  // Idempotence, stated as a decision rather than left to the UPDATE that
  // enforces it: a second stop must be a no-op, not a second kill ladder run
  // over children that are already dying.
  if (!instanceIsOpen(instance.status)) {
    const note =
      instance.status === "failed"
        ? "This workflow run never started — its blocks were rolled back when it was created."
        : instance.status === "stopped"
          ? "This workflow run has already been stopped."
          : "This workflow run is already stopping.";
    return { act: false, note, cause: attribution, steps: [] };
  }

  // Nothing is live, so there is no door to close: every member has settled and
  // no block is left to create another, so nothing can move again. Recording a
  // halt here would put "stopped by the operator" on a run of a workflow that
  // finished on its own, which is a false thing to say about work that landed.
  if (
    instance.liveBlocks === 0 &&
    !members.some((m) => m.status && LIVE_STATUSES.includes(m.status))
  ) {
    return {
      act: false,
      note: "Every block of this workflow run has already finished.",
      cause: attribution,
      steps: [],
    };
  }

  return {
    act: true,
    note: null,
    cause: attribution,
    steps: haltSteps(members, attribution),
  };
}

/**
 * What happens to each row, given the attribution it will be recorded under.
 *
 * Generic over the row, and exported, because "which rows does this take down"
 * now has a second caller: an install-wide stop covers runs that belong to no
 * workflow at all. A second copy of these three branches would be a second
 * chance to rewrite a `completed` row as stopped, or to hand `stopRun` a member
 * that never ran and record it as though it had — and both are silent.
 */
export function haltSteps<T extends { status: RunStatus | null }>(
  members: readonly T[],
  attribution: string,
): Array<HaltStepOf<T>> {
  return members.map((member): HaltStepOf<T> => {
    if (member.status === null) {
      return { ...member, action: "leave" as const, reason: null };
    }
    if (member.status === "waiting") {
      return {
        ...member,
        action: "block" as const,
        reason: `${attribution} while it was waiting for another run.`,
      };
    }
    if (LIVE_STATUSES.includes(member.status)) {
      return { ...member, action: "stop" as const, reason: attribution };
    }
    return { ...member, action: "leave" as const, reason: null };
  });
}
