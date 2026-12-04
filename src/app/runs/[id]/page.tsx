"use client";

import {
  Fragment,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";
import Link from "next/link";
import { RUN_PROVIDER_LABEL, pausedMsAt, providerReportsSpend } from "@/lib/apiTypes";
import type {
  ContextOccupancyDTO,
  EnforcementModeDTO,
  RunDTO,
  RunEventDTO,
  RunTelemetryDTO,
  RunToolActivityDTO,
} from "@/lib/apiTypes";
import {
  STATUS_TONE,
  fmtBankedTokens,
  fmtClock,
  fmtCycleInFlight,
  fmtCycles,
  fmtDateTime,
  fmtDuration,
  fmtPct,
  fmtRelative,
  fmtRunOrigin,
  fmtTokens,
  fmtUSD,
  grantedCycles,
  pollFailureMessage,
  runTokenFigures,
  shortPath,
  STATUS_LABEL,
  endingLabel,
} from "@/lib/format";
import { Badge } from "@/components/ui/Badge";
import { Button, ButtonRow } from "@/components/ui/Button";
import { Card, Empty, Stat, type CardEmphasis } from "@/components/ui/Card";
import { Field, Input, Select, Textarea } from "@/components/ui/Field";
import { Hint } from "@/components/ui/Hint";
import { ListGroup, ListRow } from "@/components/ui/List";
import { Log, LogLine, Spinner } from "@/components/ui/Log";
import { Meter } from "@/components/Meter";
import { Notice } from "@/components/ui/Notice";
import {
  SegmentedControl,
  type SegmentedOption,
} from "@/components/ui/SegmentedControl";
import { StatusMark } from "@/components/StatusMark";
import { StackRequestDetail } from "@/components/StackRequestDetail";
import { ContextOccupancy } from "@/components/ContextOccupancy";
import { cycleOutputs } from "@/lib/cycles";
import {
  LOG_FILTER_OPTIONS,
  describeEvent,
  folderHolder,
  logFilterActive,
  matchesLogFilter,
  parkTrigger,
  stopCause,
  type LogFilterKind,
  type ParkTrigger,
  type StopCause,
} from "@/lib/logLine";
import { actionFailureMessage, jsonRequest } from "@/lib/jsonRequest";
import { startPoll } from "@/lib/poll";
import { RunAgentCost } from "@/components/RunAgentCost";
import { RunDiff } from "@/components/RunDiff";
import { RunActivity } from "@/components/RunActivity";
import { RunHandoff } from "@/components/RunHandoff";
import { RunLand } from "@/components/RunLand";
import { RunGitDirNotice } from "@/components/RunGitDirNotice";
import { RunOutput } from "@/components/RunOutput";
import { RunReview } from "@/components/RunReview";
import { RunTaskComments } from "@/components/RunTaskComments";
import { RunTasks } from "@/components/RunTasks";
import { RenderBoundary } from "@/components/RenderFailure";

/* ------------------------------------------------------------------ */
/* What state the run is in, said once                                 */
/* ------------------------------------------------------------------ */

/**
 * Runs the orchestrator still owns: they will spend again on their own.
 *
 * `waiting` is one of them. It holds no folder, but it is a run that has not
 * happened yet rather than one that is over, so the page keeps its Stop button
 * and its live log. `waiting-for-stack` will not spend again until a person
 * answers it, and is here for the same reason: parked is not over, and the poll
 * is what sees it released.
 */
const ACTIVE_STATUSES: ReadonlySet<RunDTO["status"]> = new Set([
  "running",
  "queued",
  "paused",
  "waiting",
  "waiting-for-stack",
]);

/**
 * The two parks: no process, its checkout kept, its folder yielded. Stopping
 * one is giving up on a run that would otherwise carry on, and the copy says so.
 */
const PARKED_STATUSES: ReadonlySet<RunDTO["status"]> = new Set([
  "paused",
  "waiting-for-stack",
]);

/**
 * The line under a headline figure.
 *
 * `StatSub` is the kit's version and takes no `className`, so it cannot be made
 * tabular at a call site — and every one of these carries a figure that moves
 * as the page polls. Stated once here rather than repeated inline.
 */
const SUB = "mt-0.5 text-xs tabular-nums text-ink-muted";

type StateTone = "neutral" | "info" | "ok" | "warn" | "danger";

/**
 * The inspector's leading edge, tinted by how much attention the state wants.
 *
 * A complete class string per tone, never `border-l-${tone}`: Tailwind scans
 * source as plain text, so an interpolated name emits no rule at all and the
 * edge silently disappears in the shipped container. Same rule as `Badge`.
 *
 * The card also carries `uf-state-edge`, which is the only thing keeping this
 * edge under the ascii skin: `Card`'s `uf-unboxed` paints every border out
 * there, this one with it. `globals.css` says why, beside the rule.
 */
const STATE_ACCENT: Record<StateTone, string> = {
  neutral: "border-l-line-strong",
  info: "border-l-accent",
  ok: "border-l-ok",
  warn: "border-l-warn",
  danger: "border-l-danger",
};

/**
 * The inspector's scroll box, stretched back out over `Card`'s own padding.
 *
 * Only above `lg`, where the card is capped and the box scrolls. The negative
 * margin cancels the padding `Card`'s `EMPHASIS` gives each rung at that width
 * and the padding puts it back inside, so the box's edges are the card's
 * padding box: the scrollbar sits against the border and the content is cut
 * there, exactly where the card cut it when it scrolled itself. That is
 * `conventions.md`'s move for cancelling a component's spacing — on a wrapper,
 * never a caller class on the component — and it means these two figures must
 * follow `EMPHASIS` if it changes. `quiet` is absent because the inspector is
 * never quiet.
 */
const INSPECTOR_SCROLL: Record<Exclude<CardEmphasis, "quiet">, string> = {
  primary: "lg:-m-5 lg:min-h-0 lg:overflow-y-auto lg:p-5",
  default: "lg:-m-4 lg:min-h-0 lg:overflow-y-auto lg:p-4",
};

/**
 * Publish how far down the pane the split starts, as `--split-top` on the
 * split, for the inspector's cap to take off.
 *
 * Measured rather than written as a figure because it is the heading above the
 * split, which is as tall as its lede wraps and as whatever notice is showing.
 * Read against the pane's scroll origin, so a pane that is scrolled when this
 * runs publishes what an unscrolled one would. Compared before it is written
 * because it runs after every render, and the page renders every second while
 * the run can move.
 */
function publishSplitTop(split: HTMLElement, pane: HTMLElement) {
  const top =
    split.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop;
  const value = `${top}px`;
  if (split.style.getPropertyValue("--split-top") !== value) {
    split.style.setProperty("--split-top", value);
  }
}

/**
 * When this run's limits and guards are acted on — in the run form's own words,
 * verbatim.
 * An operator who chose "Stop, then resume" on that form should read it back
 * here rather than a synonym they have to map onto what they picked.
 */
const ENFORCEMENT: Record<EnforcementModeDTO, string> = {
  "between-cycles": "Between cycles",
  live: "Stop mid-cycle",
  "live-resume": "Stop, then resume",
};

interface RunState {
  tone: StateTone;
  /** What happened, in a phrase. */
  headline: string;
  /** What it means, in a sentence. Never repeats `run.stop_reason`, which is
   *  rendered underneath it verbatim. */
  detail: ReactNode;
}

/**
 * Which of the three queue waits this run is in, in the words of that one.
 *
 * All three used to render as the folder: `queuePosition` counts runs
 * overlapping this one's folder and is 0 for a run the concurrency cap is
 * holding, so "Waiting for its folder / Next in line — it starts as soon as the
 * run ahead of it finishes" was shown with the folder free and no run ahead.
 *
 * Falling back to the folder wording is deliberate — it is what this said
 * before `queueBlocker` existed, and a response without one has not walked the
 * queue rather than found no cap.
 */
function describeQueued(run: RunDTO): RunState {
  const blocker = run.queueBlocker;

  if (blocker?.kind === "paused") {
    return {
      tone: "warn",
      headline: "New work is held",
      detail: (
        <>
          Lift it with <Link href="/runs">Resume new work</Link>.
        </>
      ),
    };
  }

  if (blocker?.kind === "cap") {
    return {
      tone: "info",
      headline: "Waiting for a run slot",
      detail: (
        <>
          {blocker.running} of {blocker.cap} running. The cap is{" "}
          <Link href="/settings#runs">Runs at the same time</Link>.
        </>
      ),
    };
  }

  if (blocker?.kind === "localCap") {
    return {
      tone: "info",
      headline: "Waiting for the local model",
      detail: (
        <>
          {blocker.running} of {blocker.cap} local model runs going. The cap is{" "}
          <Link href="/settings#runs">Local model runs at the same time</Link>.
        </>
      ),
    };
  }

  const ahead = blocker?.kind === "folder" ? blocker.ahead : (run.queuePosition ?? 0);
  return {
    tone: "info",
    headline: "Waiting for its folder",
    detail:
      ahead === 0
        ? "Next in line."
        : `${ahead} other run${ahead === 1 ? " is" : "s are"} ahead of it.`,
  };
}

function grantedCyclesNote(granted: number): string {
  return `includes ${granted} granted past its limit`;
}

/**
 * What a parked run holds meanwhile, the sentence both parks end on.
 *
 * Not "still holding" its folder, which is what this said and the opposite of
 * the rule: a parked run keeps its worktree slot and yields its folder, so a
 * run started meanwhile works there, and telling the operator to stop this one
 * — terminal, and its place lost — freed a folder that was already free.
 */
function whileParked(run: RunDTO): ReactNode {
  return run.isolation === "worktree" && run.worktree_branch ? (
    <>
      It keeps its checkout on <span className="mono">{run.worktree_branch}</span>{" "}
      meanwhile.
    </>
  ) : (
    <>
      Other runs can use{" "}
      <span className="mono" title={run.work_dir ?? run.folder}>
        {run.relPath || run.mountLabel || shortPath(run.folder, 2)}
      </span>{" "}
      meanwhile; it waits for any still there to finish.
    </>
  );
}

function describeRun(
  run: RunDTO,
  ctx: {
    now: number;
    cycleInFlight: string | null;
    stoppedBy: StopCause | null;
    parkedBy: ParkTrigger | null;
    /** The run the sweeper is holding this parked one behind, if any. */
    heldBy: string | null;
  },
): RunState {
  switch (run.status) {
    case "waiting": {
      const pending = (run.dependsOn ?? []).filter((d) => !d.satisfied);
      return {
        tone: "info",
        headline: "Waiting for another run",
        detail: (
          <>
            It starts once{" "}
            {pending.length === 1 ? (
              <>
                run{" "}
                <Link className="mono" href={`/runs/${pending[0].runId}`}>
                  {pending[0].runId.slice(0, 8)}
                </Link>{" "}
                has {pending[0].edge === "on-success" ? "completed" : "finished"}
              </>
            ) : (
              `all ${pending.length} runs it was told to start after have finished`
            )}
            . It holds no folder or checkout meanwhile.
          </>
        ),
      };
    }

    case "queued":
      return describeQueued(run);

    case "running":
      return {
        tone: "info",
        headline: "Working",
        detail: ctx.cycleInFlight
          ? `On ${ctx.cycleInFlight}.`
          : "Starting its first work cycle.",
      };

    case "paused":
      if (ctx.heldBy) {
        // The window has cleared, so this is the queued card's folder wait in
        // the queued card's words and tone, and `resume_at` is not printed:
        // it is already past. "took" rather than "holds", because the id is
        // whoever held the folder when the hold began, and another run can
        // have taken it since.
        return {
          tone: "info",
          headline: "Waiting for its folder",
          detail: (
            <>
              Run{" "}
              <Link className="mono" href={`/runs/${ctx.heldBy}`}>
                {ctx.heldBy.slice(0, 8)}
              </Link>{" "}
              took{" "}
              <span className="mono" title={run.work_dir ?? run.folder}>
                {run.relPath || run.mountLabel || shortPath(run.folder, 2)}
              </span>{" "}
              while this run waited. This run rejoins the queue once the folder is
              free.
            </>
          ),
        };
      }
      return {
        tone: "warn",
        headline: "Waiting for the next 5-hour window",
        detail: (
          <>
            {/* Which park, off the event that parked it. Neither sentence when
                that event has not arrived: the headline already says what the
                run is waiting for, and a guessed cause is the defect this
                replaced — every park blamed a guard a stock install cannot
                fire. */}
            {ctx.parkedBy === "guard" &&
              "Your 5-hour window reached this run's guard. "}
            {ctx.parkedBy === "refusal" &&
              `${run.provider ? RUN_PROVIDER_LABEL[run.provider] : "The provider"} refused a work cycle because the account's 5-hour allowance ran out. `}
            {run.resume_at ? (
              <>
                It tries again at {fmtDateTime(run.resume_at)},{" "}
                <strong className="font-semibold text-ink">
                  {fmtRelative(run.resume_at, ctx.now)}
                </strong>
                .
              </>
            ) : (
              "It tries again when the window rolls over."
            )}{" "}
            {whileParked(run)}
          </>
        ),
      };

    case "waiting-for-stack":
      // No clock and no "tries again": nothing on this side moves it, and the
      // requests drawn under this card say what will.
      return {
        tone: "warn",
        headline: "Waiting for stack",
        detail: (
          <>
            It carries on in the same session once you install what it asked
            for and restart, or decline it.{" "}
            {whileParked(run)}
          </>
        ),
      };

    case "blocked":
      return {
        tone: "warn",
        headline: "Refused to start",
        detail: "It has spent nothing.",
      };

    case "not-needed":
      return {
        tone: "neutral",
        headline: "Not needed",
        detail:
          "It was on the branch for a failure that did not happen, so it never started and has spent nothing.",
      };

    case "failed":
      return {
        tone: "danger",
        headline: "It failed",
        detail:
          run.exit_code === null || run.exit_code === undefined
            ? "A work cycle ended without finishing."
            : `A work cycle exited ${run.exit_code}.`,
      };

    case "stopped":
      // A guard or a limit is not a fault, and must not be dressed as one. The
      // signal is the budget event's own payload, never the wording of
      // `stop_reason`. The two are told apart because the way on differs: the
      // reopen form raises a limit and carries the window guards over as they
      // were. It raises only this run's own limits, so a stop on the install's
      // or the workflow's says where that one is set instead.
      switch (ctx.stoppedBy) {
        case "guard":
          return {
            tone: "neutral",
            headline: "Stopped by a window guard",
            detail:
              "Resuming keeps its window guards, so wait for the window to fall back below the guard.",
          };
        case "limit":
          return {
            tone: "neutral",
            headline: "Stopped by one of your limits",
            detail: "Resume it with more room to carry on.",
          };
        case "install_limit":
          return {
            tone: "neutral",
            headline: "Stopped by the install's spending limit",
            detail: (
              <>
                That limit is set in Settings, not on this run:{" "}
                <Link href="/settings#guards">Install limit, rolling 24 hours</Link>.
                Raise it, or wait for spend to age out of the window, before
                resuming.
              </>
            ),
          };
        case "install_window_limit":
          return {
            tone: "neutral",
            headline: "Stopped by the install's window limit",
            detail: (
              <>
                The share of Claude's window this install stops spending at is set
                in Settings, not on this run:{" "}
                <Link href="/settings#guards">Install 5-hour and weekly guards</Link>. Raise
                them, or wait for the window to fall back below the one that tripped, before resuming.
              </>
            ),
          };
        case "workflow_limit":
          return {
            tone: "neutral",
            headline: "Stopped by its workflow's spending limit",
            detail:
              "That limit is the workflow's, set in its editor, and each workflow run keeps the one it started with.",
          };
        case null:
          return {
            tone: "neutral",
            headline: "Stopped",
            detail: "It will not start another work cycle on its own.",
          };
      }

    case "needs-review":
      // Says what the state means and what to do about it, never what the agent
      // said — that is rendered verbatim underneath, which is the contract on
      // `RunState.detail` above.
      //
      // And which CLI produced it, because this is the one card in the app read
      // at the moment somebody decides whether to act on a diff, and that is
      // the fact the diff itself does not carry. Once, here and in `How it was
      // set up`, and nowhere between — a provider on every card would be noise
      // on the states where nobody is being asked to judge anything.
      //
      // Not recorded is said as not recorded. A row no door named a provider
      // for was never asked, and answering "Claude Code" on its behalf is
      // exactly the false assurance this sentence exists to avoid.
      return {
        tone: "warn",
        headline: "Needs review",
        detail: (
          <>
            It hit something it could not get past on its own.{" "}
            {run.provider
              ? `${RUN_PROVIDER_LABEL[run.provider]} produced what is here.`
              : "Which agent CLI produced what is here was not recorded."}
          </>
        ),
      };

    case "completed":
      if (run.reported_done) {
        return {
          tone: "ok",
          headline: "Reported the task complete",
          detail: "Read what changed before you land it.",
        };
      }
      // `completed` is also what a run that used up its cycle cap is written
      // as, and the cap defaults to 1 — so this is the ordinary case, not the
      // rare one, and calling it "complete" would be a lie.
      //
      // The grant is not spelled out here because the stop reason printed
      // under this card is `cycleCapReason`'s, which already names it; a second
      // copy of that sentence one line above it says nothing new.
      if (run.max_iterations > 0) {
        const cap = run.max_iterations + grantedCycles(run);
        return {
          tone: "neutral",
          headline: `Used all ${cap} work cycle${cap === 1 ? "" : "s"}`,
          detail:
            "It never reported the task complete, so there is probably more to do.",
        };
      }
      return {
        tone: "neutral",
        headline: "Finished",
        detail: "It stopped without reporting the task complete.",
      };
  }
}

/* ------------------------------------------------------------------ */
/* The inspector                                                       */
/* ------------------------------------------------------------------ */

/**
 * One block of the inspector.
 *
 * A `div`, never a `<section>`: the legacy stylesheet still carries
 * `section + section { margin-top: 24px }`, which would fire between every pair
 * of these — the trap `Card` already documents.
 *
 * Sentence case at a weight step, not 11px uppercase with tracking. macOS names
 * a group in the same voice as the group; the shouting was the web dashboard
 * this page is being moved off.
 */
function Section({
  title,
  children,
  action,
}: {
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    // The `first:` half is what makes a block sit directly under the heading of
    // the region it opens rather than under a hairline drawn a line below one.
    // It is a `:first-child` rule rather than a prop so that it follows
    // whichever block leads, gated ones included, without the region saying
    // which — and it only fires because `Region` puts its blocks in a box of
    // their own. With the region's `<h2>` as their first sibling it never did,
    // and every region opened on two hairlines with its heading between them.
    <div className="mt-4 border-t border-line pt-4 first:mt-0 first:border-t-0 first:pt-0">
      <h3 className="mb-2 flex items-center gap-2 text-xs font-semibold text-ink">
        {title}
        {action && <span className="ml-auto">{action}</span>}
      </h3>
      {children}
    </div>
  );
}

/**
 * A named group of blocks in the inspector, and the reason they sit together.
 *
 * Eleven blocks at one weight is a column where a state you see constantly and
 * one most operators never see are peers. The heading is a step above a
 * block's own — `text-sm` against `text-xs`, the two-step `conventions.md`
 * already has — and nothing here folds: every block that was in the column is
 * still in it, still with its own heading.
 *
 * A `div`, never a `<section>`. `section + section { margin-top: 24px }` is
 * still in the legacy layer and would fire between every pair of these, which
 * reads as a spacing decision somebody made rather than as a stylesheet rule
 * nobody meant to trigger. `Section` above and `Card` both document the same
 * trap.
 */
function Region({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mt-5 border-t border-line pt-4">
      <h2 className="mb-2 text-sm font-semibold text-ink">{title}</h2>
      {/* A box of their own so the first block is a `:first-child` — see
          `Section`, whose opening hairline depends on it. */}
      <div>{children}</div>
    </div>
  );
}

/**
 * Where the run sits against each limit that is actually configured.
 *
 * The spend bar is the one that needs saying: the solid fill is `spent_usd`,
 * which is a floor of what Claude Code itself measured, and the hatched band
 * past it is what a cycle killed before it reported has been *estimated* at.
 * Summing the two into one fill would present the estimate as a correction to
 * the measurement; the band is the app's established vocabulary for a span it
 * cannot put a number on, and it is also what the guard reads — so the meter
 * shows the threshold that will actually stop the run without claiming the
 * estimate is money the CLI reported.
 */
function guardBars(run: RunDTO, now: number) {
  const bars: Array<{
    label: string;
    fraction: number;
    upperFraction?: number | null;
    /** What the band means, said to a screen reader; see `Meter`. */
    upperHint?: string;
    value: string;
    /** How the band's end of the range is spelled; see `Meter`. */
    upperValue?: string;
    detail?: string;
  }> = [];

  if (run.max_iterations > 0) {
    const granted = grantedCycles(run);
    const cap = run.max_iterations + granted;
    bars.push({
      label: "Work cycles",
      fraction: run.iterations / cap,
      value: fmtCycles(run.iterations, cap),
      detail: granted > 0 ? grantedCyclesNote(granted) : undefined,
    });
  }

  // A meter needs a numerator, and a provider that reports no cost supplies
  // none. Drawing this bar for such a run would fill it from a `spent_usd` the
  // loop deliberately never adds to, so a cap nothing can enforce would render
  // as a cap with all of its room left. The row below the meters says so in
  // words instead, which is where this page already puts a limit that is not in
  // force.
  const costCap = providerReportsSpend(run.provider)
    ? run.budget.maxRunCostUSD
    : null;
  if (costCap !== null && costCap > 0) {
    const estimated = run.spent_usd_est ?? 0;
    const spentFraction = run.spent_usd / costCap;
    const guardReading = estimated > 0 ? run.spent_usd + estimated : null;
    // At the cap (`Meter`'s own `fraction >= 1`) the bar is full and the band
    // has no room, so a band's reading would name a span nothing draws: the
    // head keeps `$12.00 / $10.00`. The guard's reading moves to the detail
    // line rather than going, because this meter is the one place a stopped
    // run's page prints the estimate (the reopen form's two mentions are only
    // drawn while reopening), and it decides nothing at that point: the
    // guard's reading is never below the measured one, so the run stopped on
    // its own cap on either.
    const atCap = spentFraction >= 1;
    const bandReading = atCap ? null : guardReading;
    bars.push({
      label: "Spend",
      fraction: spentFraction,
      upperFraction: bandReading === null ? null : bandReading / costCap,
      // `spent_usd_est` is only ever a killed cycle's reconciled spend, so this
      // is the one thing the band can mean here — not the unpriced-model gap
      // the dashboard's window meters draw under the same hatch.
      upperHint: "including work cycles that stopped before reporting their cost",
      // The cap rides whichever reading ends the head, so the pair still reads
      // as "spent of cap" once a band splits it across an en dash: with no band
      // that is `$3.20 / $10.00`, with one it is `$3.20 – $4.50 / $10.00`.
      // Naming the cap twice would be the longest head on the page, and this is
      // a compact meter on a 390px column.
      value:
        bandReading === null
          ? `${fmtUSD(run.spent_usd)} / ${fmtUSD(costCap)}`
          : fmtUSD(run.spent_usd),
      upperValue:
        bandReading === null
          ? undefined
          : `${fmtUSD(bandReading)} / ${fmtUSD(costCap)}`,
      detail:
        atCap && guardReading !== null
          ? `The guard reads ${fmtUSD(guardReading)}`
          : undefined,
    });
  }

  const minutes = run.budget.maxDurationMinutes;
  if (minutes !== null && minutes > 0 && run.started_at) {
    // `finished_at` first: the clock only ticks while the run can still move,
    // so on a run that is over `now` is whenever the page happened to be
    // opened, and the bar would read how long ago that was.
    //
    // Then the same subtraction `evaluateBudget` makes, from the same fields:
    // the cap is on worked minutes, so a parked run's bar is frozen at what it
    // read when the run parked rather than creeping towards a limit that will
    // not fire. A bar and a guard disagreeing about the one number they are both
    // drawing is the failure this shares an arithmetic to avoid.
    const at = run.finished_at ?? now;
    const elapsed = at - run.started_at - pausedMsAt(run, at);
    bars.push({
      label: "Time",
      fraction: elapsed / (minutes * 60_000),
      value: `${fmtDuration(elapsed)} / ${minutes}m`,
    });
  }

  return bars;
}

/**
 * A value in one of the inspector's lists — a guard, or the fact that it is not
 * set, and the model, provider and agent rows below them.
 *
 * Capped and allowed to break anywhere because `ListRow` keeps its control side
 * `shrink-0` above the breakpoint, which is right for a switch and wrong for a
 * string nobody here chose the length of. A Bedrock model id is 42 characters:
 * under the ascii skin it drew 4px past the card's content edge, over a label
 * squeezed to one word a line. Under the cap it wraps inside its own column and
 * the label keeps the rest; every value this page writes itself is well short
 * of it, so those rows do not move.
 *
 * The cap is `lg:` only, because that is the one width where the inspector is a
 * fixed 21rem column. Below `md` the row already wraps and lets its control
 * shrink, so the break alone fits the value to the line — capped there it wrapped
 * at 192px on a line with nothing else on it — and between the two the card is
 * the pane's width and a long value fits beside its label.
 */
function GuardValue({ children }: { children: ReactNode }) {
  return (
    <span className="text-right text-sm tabular-nums text-ink [overflow-wrap:anywhere] lg:max-w-48">
      {children}
    </span>
  );
}

/* ------------------------------------------------------------------ */
/* The main pane                                                       */
/* ------------------------------------------------------------------ */

/**
 * What the pane shows. The log leads because that is what this page is for —
 * nothing switches it on its own, so a run that finishes while you are reading
 * one tab never moves you to another.
 */
type RunTab = "log" | "report" | "changes" | "review" | "land";

/* ------------------------------------------------------------------ */

/** Shaped like the page it is standing in for, so nothing jumps on arrival. */
function RunSkeleton() {
  return (
    <div aria-busy="true" aria-live="polite">
      <span className="sr-only">Loading this run…</span>
      <div className="mb-1 h-7 w-52 rounded-sm bg-inset" />
      <div className="mb-5 h-4 w-80 rounded-sm bg-inset" />
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_21rem] lg:items-start">
        <div>
          <div className="mb-3 h-8 w-64 rounded-sm bg-inset" />
          <div className="h-72 w-full rounded-sm bg-inset" />
        </div>
        <Card className="border-l-[3px] border-l-line-strong">
          <div className="mb-2 h-5 w-44 rounded-sm bg-inset" />
          <div className="h-4 w-full rounded-sm bg-inset" />
          <div className="mt-4 grid grid-cols-2 gap-4 border-t border-line pt-4">
            <div className="h-8 w-20 rounded-sm bg-inset" />
            <div className="h-8 w-20 rounded-sm bg-inset" />
          </div>
        </Card>
      </div>
    </div>
  );
}

/**
 * Where a queued run sits in the promotion order.
 *
 * A number rather than "move up", for the reason `PUT /api/runs/:id/priority`
 * gives: the value is idempotent, two operators pressing at once end with what
 * they both asked for, and a relative move over a queue being promoted
 * underneath is a race with no correct answer.
 *
 * The draft is separate from the row on purpose. This page re-reads the run
 * every few seconds, so a single piece of state would have the poll erase
 * whatever was half-typed; `draft === null` means "show what the server says".
 */
function QueuePriority({
  runId,
  priority,
  onError,
}: {
  runId: string;
  priority: number;
  onError: (message: string | null) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  async function commit() {
    if (draft === null) return;
    const wanted = draft.trim() === "" ? 0 : Number(draft);
    setDraft(null);
    if (!Number.isFinite(wanted) || wanted === priority) return;
    onError(null);
    const res = await jsonRequest<{ priority: number }>(
      `/api/runs/${runId}/priority`,
      { method: "PUT", body: { priority: wanted } },
    );
    if (!res.ok) {
      onError(actionFailureMessage(res, "Could not change this run's place."));
      return;
    }
    setSaved(true);
  }

  return (
    <div className="mt-2">
      <div className="flex flex-wrap items-center gap-2">
        <label className="text-xs text-ink-muted" htmlFor="queue-priority">
          Priority
        </label>
        <div className="w-24">
          <Input
            id="queue-priority"
            type="number"
            min={-100}
            max={100}
            step={1}
            className="tabular-nums"
            value={draft ?? String(priority)}
            onChange={(e) => {
              setSaved(false);
              setDraft(e.target.value);
            }}
            onBlur={() => void commit()}
            onKeyDown={(e) => {
              if (e.key === "Enter") void commit();
            }}
          />
        </div>
        {saved && draft === null && (
          <span className="text-xs text-accent">saved</span>
        )}
      </div>
      <Hint>Higher starts first; runs on the same number keep their order</Hint>
    </div>
  );
}

/**
 * Everything the run *produced* — the tab strip, the log, the report, the
 * files, the review, the land tab — and everything read out of the event
 * stream to draw it.
 *
 * Its own component for one reason: the run page wraps it in a
 * `RenderBoundary` beside the inspector, so that a throw while drawing what the
 * run produced leaves what the run *is* on screen, Stop included. A boundary
 * protects only what is outside it and catches only what is thrown inside it,
 * so the derivations (`describeEvent` over the whole stream, `cycleOutputs`)
 * have to be computed in here rather than in `RunDetail` and passed down: there
 * they would throw in the page itself, past every boundary below it, and the
 * stream would replay the same event into the same throw on every reconnect.
 *
 * The tab is the page's rather than this component's, so a retry after a
 * failure draws the tab the reader was on — nothing switches tabs on its own.
 * The filter and the scroll position are this component's and start over.
 */
function RunPane({
  run,
  events,
  active,
  connected,
  liveTools,
  nowTick,
  isolated,
  tab,
  onSelectTab,
}: {
  run: RunDTO;
  events: RunEventDTO[];
  active: boolean;
  connected: boolean;
  liveTools: readonly RunToolActivityDTO[];
  nowTick: number;
  isolated: boolean;
  tab: RunTab;
  onSelectTab: (next: RunTab) => void;
}) {
  // The log's filter. Over the events already in client state and nowhere near
  // the route: this narrows what is drawn, it does not ask for more.
  const [logQuery, setLogQuery] = useState("");
  const [logKind, setLogKind] = useState<LogFilterKind>("all");
  const logRef = useRef<HTMLDivElement>(null);
  const pinnedToBottom = useRef(true);
  // Mirrors `pinnedToBottom` into render, because the way back to the live edge
  // has to be a control the reader can see. The ref stays the source of truth
  // for the autoscroll effect: it is read during an effect that must not wait
  // for a re-render.
  const [atLiveEdge, setAtLiveEdge] = useState(true);
  const [missed, setMissed] = useState(0);
  const seenLines = useRef(0);
  // Which filter `seenLines` was counted under, so a change to it is told apart
  // from lines arriving. Both move the same number.
  const seenFilter = useRef("");

  // Rendered once rather than per paint: `describeEvent` runs over the whole
  // stream, and the log's header counts the lines it will draw.
  const lines = useMemo(
    () =>
      events.flatMap((e, i) => {
        const entry = describeEvent(e);
        return entry === null
          ? []
          : [{ key: e.id ?? `${e.ts}-${i}`, ts: e.ts, kind: e.kind, entry }];
      }),
    [events],
  );

  const logFilter = useMemo(
    () => ({ query: logQuery, kind: logKind }),
    [logQuery, logKind],
  );
  const filtering = logFilterActive(logFilter);
  // The kind leads and a space separates: the union has no spaces in it, so no
  // two filters can produce one key however the query is worded.
  const filterKey = `${logKind} ${logQuery}`;
  const shown = useMemo(
    () =>
      filtering
        ? lines.filter((l) => matchesLogFilter(l.kind, l.entry, logFilter))
        : lines,
    [lines, logFilter, filtering],
  );

  /**
   * How many events the replay never sent, as the stream route counted them.
   *
   * Summed rather than taken from the newest notice: a reconnect replays from
   * the last event this page saw, so each notice is about a different gap, and
   * every one of them is events the filter below has no way to search.
   */
  const droppedEvents = useMemo(
    () =>
      events.reduce(
        (n, e) =>
          n +
          (typeof e.payload?.droppedEvents === "number"
            ? e.payload.droppedEvents
            : 0),
        0,
      ),
    [events],
  );

  // Computed here rather than inside `RunOutput` because the tab bar has to
  // know whether there is a report before it offers a tab for one.
  const cycles = useMemo(() => cycleOutputs(events), [events]);
  // Follow the tail, but stop fighting the user if they scroll up to read.
  // Keyed on the tab as well: the pane is unmounted while another tab is up, so
  // returning to it lands a fresh scroll container at the top, and this is what
  // puts it back on the live edge.
  useEffect(() => {
    const el = logRef.current;
    if (!el || tab !== "log") return;
    // Narrowing the log is a new view of it, so what counts as "arrived while
    // you were reading" starts again. Without this, clearing a filter reports
    // every line it had been hiding as new — a "300 new" badge on a button
    // that jumps to a tail nothing has been added to.
    if (seenFilter.current !== filterKey) {
      seenFilter.current = filterKey;
      seenLines.current = shown.length;
      setMissed(0);
      if (pinnedToBottom.current) el.scrollTop = el.scrollHeight;
      return;
    }
    if (pinnedToBottom.current) {
      el.scrollTop = el.scrollHeight;
      seenLines.current = shown.length;
      setMissed(0);
    } else {
      setMissed(Math.max(0, shown.length - seenLines.current));
    }
    // `liveTools.length` too: the activity rows are pinned to the bottom of the
    // same scroll container, so a call opening or answering changes how much of
    // the pane the feed has — and a reader following the tail would otherwise
    // have the newest line slide behind the bar the moment one appears.
  }, [shown.length, tab, filterKey, liveTools.length]);

  function onScroll() {
    const el = logRef.current;
    if (!el) return;
    const pinned = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    pinnedToBottom.current = pinned;
    // Bails out of the re-render when the answer has not changed, so dragging
    // the scrollbar does not re-render the page on every frame.
    setAtLiveEdge((prev) => (prev === pinned ? prev : pinned));
    if (pinned) {
      seenLines.current = shown.length;
      setMissed(0);
    }
  }

  const jumpToLive = useCallback(() => {
    const el = logRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    pinnedToBottom.current = true;
    setAtLiveEdge(true);
    seenLines.current = shown.length;
    setMissed(0);
  }, [shown.length]);

  /** Coming back to the log lands on the live edge, not where you left it. */
  function selectTab(next: RunTab) {
    if (next === "log") {
      pinnedToBottom.current = true;
      setAtLiveEdge(true);
    }
    onSelectTab(next);
  }

  const handoff = [...events].reverse().find((e) => e.kind === "handoff");

  // Review and Land exist only for a run with a branch, and Report only once
  // the agent has said something. A tab that would be empty is not offered —
  // and if the selected one is not on the list, the log is.
  const tabs: SegmentedOption<RunTab>[] = [
    { value: "log", label: "Log" },
    ...(cycles.length > 0
      ? [{ value: "report" as const, label: "Report" }]
      : []),
    // "Files" rather than "Changes": three of the four groups under the diff
    // are about files that did *not* change — read and never written, changed
    // by something that named no file, touched outside the checkout — and a
    // label has to cover what is under it. `ui-density-audit.md` §3.C.2 (C12)
    // freezes this strip at "five labels, the order", and this changes
    // neither: the `RunTab` value stays `"changes"`, so every stored
    // selection and every reader of it is untouched.
    { value: "changes", label: "Files" },
    ...(isolated
      ? [
          { value: "review" as const, label: "Review" },
          { value: "land" as const, label: "Land" },
        ]
      : []),
  ];
  const activeTab = tabs.some((t) => t.value === tab) ? tab : "log";

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <SegmentedControl
          label="What to show for this run"
          options={tabs}
          value={activeTab}
          onChange={selectTab}
        />
        {activeTab === "log" && (
          <div className="flex items-center gap-2 text-xs tabular-nums text-ink-muted">
            {/* The filter's own readout, because the count is what says a
                filter is on: "12 of 431" is the fact, and a bare 12 beside
                a box with words in it is the same number as a run that
                only wrote twelve lines. */}
            {filtering && `${shown.length} of `}
            {lines.length} line{lines.length === 1 ? "" : "s"}
            {/* Only while the run can still produce output: a finished run
                whose stream has closed is not "disconnected", it is over. */}
            {active &&
              (connected ? (
                <Badge tone="ok">live</Badge>
              ) : (
                <Badge tone="warn">reconnecting</Badge>
              ))}
          </div>
        )}
      </div>

      {/* Keyed on the tab, so a tab that threw is left behind by choosing
          another one: the strip above is outside this boundary and stays
          usable. A throw in the derivations above it is the page's boundary
          to catch, and that one takes the strip with it. */}
      <RenderBoundary key={activeTab} title="This tab could not be drawn">
        {activeTab === "log" && (
          <>
            {/* Above the filter and outside the log's scroll container, both
                deliberately: the tasks are the log's header rather than lines
                in it, so Find/Show narrows the feed below and leaves this
                alone, and it stays put while the feed scrolls. Renders
                nothing on a run that backgrounded nothing. */}
            <RunTasks
              events={events}
              droppedEvents={droppedEvents}
              active={active}
              now={nowTick}
            />

            {/* Over the events already in client state, and that is the whole
                of what it is: no route, no query, nothing fetched. The
                Field's own bottom margin is the gap to the log below it —
                a caller's `mb-0` on a Field is a no-op, since Tailwind emits
                a numeric utility's values ascending and the component's own
                `mb-3.5` wins whatever the call site writes. */}
            {/* `items-start`, not `items-end`: the text field grows a hint
                when the replay was truncated, and aligned on their bottoms
                the picker would drop a line lower the moment it appeared. */}
            <div className="flex flex-wrap items-start gap-3">
              <div className="min-w-0 flex-1 basis-56">
                <Field
                  label="Find in this log"
                  htmlFor="log-filter-text"
                  // Only while a filter is on, and only when the replay was
                  // cut: the log's own truncation line already says the log
                  // is not all of it, and what this adds is that the *filter*
                  // searched only what is here. A filter that finds nothing
                  // in a truncated log otherwise reads as proof of absence.
                  hint={
                    filtering && droppedEvents > 0
                      ? `${droppedEvents.toLocaleString()} earlier events were never sent to this page, so nothing in them can match`
                      : undefined
                  }
                  hintTone="warn"
                >
                  <Input
                    id="log-filter-text"
                    type="search"
                    placeholder="Text in a line"
                    value={logQuery}
                    onChange={(e) => setLogQuery(e.target.value)}
                  />
                </Field>
              </div>
              {/* The width is on a wrapper, never on the control, and it goes
                  full width once the two have wrapped — a 224px picker on a
                  390px line reads as a control that failed to stretch. */}
              <div className="w-56 max-md:w-full">
                <Field label="Show" htmlFor="log-filter-kind">
                  <Select
                    id="log-filter-kind"
                    value={logKind}
                    onChange={(e) =>
                      setLogKind(e.target.value as LogFilterKind)
                    }
                  >
                    {LOG_FILTER_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>
            </div>

            {/* The log narrows in place and nothing moves focus, so a reader
                who cannot see the count in the header above has no signal
                that the filter did anything. Same sr-only shape as the runs
                history's own filter. */}
            <p className="sr-only" aria-live="polite">
              {filtering
                ? `${shown.length} of ${lines.length} lines shown`
                : ""}
            </p>

            <div className="relative lg:min-h-[18rem] lg:flex-1">
              <Log
                ref={logRef}
                onScroll={onScroll}
                size="pane"
                label="Run event log"
              >
                {shown.length === 0 && (
                  <div className="font-sans">
                    <Empty>
                      {filtering
                        ? "No line here matches."
                        : active
                          ? "Waiting for the first turn…"
                          : "This run produced no output."}
                    </Empty>
                  </div>
                )}
                {shown.map((l) => (
                  <LogLine
                    key={l.key}
                    entry={l.entry}
                    timestamp={fmtClock(l.ts)}
                  />
                ))}

                {/* The last rows of the feed, and the only ones in it that
                    are not `run_events`: passed beside `shown` rather than
                    through it, because a filter narrowing the feed must not
                    be able to hide a call that has not come back. It pins
                    itself to the pane's bottom edge for the same reason a
                    scroll position must not either — the component says why
                    both are load-bearing. */}
                <RunActivity
                  tools={liveTools}
                  active={active}
                  now={nowTick}
                />
              </Log>

              {/* The way back. Autoscroll stops the moment the reader scrolls
                  up, which is right — but without this the only way to rejoin
                  the tail of a long log is to drag to the bottom by hand.

                  It floats over the same corner the activity rows pin
                  themselves to, and the two are shown together exactly when
                  a call is open and the reader is away from the tail. Later
                  in the DOM than the pane, so it paints over them rather than
                  under — losing the way back to the tail behind a bar would
                  be the worse of the two, and this overlap answers itself:
                  pressing it is what un-pins those rows and takes the button
                  away. The rows are packed so that what it can cover is the
                  right of a command that was already truncating — measured at
                  390px, where the command is on its own line and the spinner,
                  the elapsed figure and the tool name are all clear of it.

                  The opaque backing is a wrapper because the ascii skin's
                  `.uf-button` is unlayered and takes the button's own fill to
                  `none`, which over a row is text on text. `bg-inset` is the
                  pane's own colour, so it is invisible except where it clears
                  the line underneath. */}
              {!atLiveEdge && shown.length > 0 && (
                <span className="absolute bottom-3 right-4 flex rounded-sm bg-inset">
                  <Button
                    variant="secondary"
                    className="shadow-e2"
                    onClick={jumpToLive}
                  >
                    Jump to live
                    {missed > 0 && (
                      <span className="ml-1.5 tabular-nums text-ink-muted">
                        {missed} new
                      </span>
                    )}
                  </Button>
                </span>
              )}
            </div>
          </>
        )}

        {activeTab === "report" && <RunOutput cycles={cycles} />}

        {activeTab === "changes" && <RunDiff run={run} />}

        {activeTab === "review" && <RunReview run={run} />}

        {activeTab === "land" && (
          <>
            <RunLand run={run} />

            {/* The generation of this feature that `RunLand` above replaced,
                kept whole and moved one click away. Why it is a fold rather
                than a duplicate, and what it withholds while the operator's
                checkout is dirty, are stated on the component. */}
            <RunHandoff handoff={handoff} />
          </>
        )}
      </RenderBoundary>
    </>
  );
}

export default function RunDetail({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = use(params);
  const [run, setRun] = useState<RunDTO | null>(null);
  const [telemetry, setTelemetry] = useState<RunTelemetryDTO | null>(null);
  // Rides the run poll below rather than a route of its own: this is the row's
  // own state and arrives with the rest of it, so a second timer would only add
  // a way for the indicator and the run header to disagree about the same run.
  const [context, setContext] = useState<ContextOccupancyDTO | null>(null);
  const [events, setEvents] = useState<RunEventDTO[]>([]);
  const [connected, setConnected] = useState(false);
  /**
   * The tool calls the run has not come back from, as the last live frame said.
   *
   * Replaced whole rather than merged: the frame carries the entire open set,
   * so a dropped one corrects itself on the next rather than leaving a call on
   * screen that has already answered.
   */
  const [liveTools, setLiveTools] = useState<readonly RunToolActivityDTO[]>([]);
  const [pollError, setPollError] = useState<string | null>(null);
  const [stopNote, setStopNote] = useState<string | null>(null);
  // Held apart from `stopNote` rather than folded into it: that one renders in
  // the accent tone as a statement about the run, and a press that may or may
  // not have landed is neither.
  const [actionError, setActionError] = useState<string | null>(null);
  // Which stack request a Decline is in flight for, so only its button spins.
  const [decliningStack, setDecliningStack] = useState<string | null>(null);
  // The reopen form. Held as strings because blank is meaningful — it is what
  // `normalizePolicy` reads as "no limit" — and a number input cannot hold it.
  const [reopenOpen, setReopenOpen] = useState(false);
  const [reopenBusy, setReopenBusy] = useState(false);
  const [reopenError, setReopenError] = useState<string | null>(null);
  const [reopenCycles, setReopenCycles] = useState("");
  const [reopenCost, setReopenCost] = useState("");
  const [reopenMinutes, setReopenMinutes] = useState("");
  const [reopenNote, setReopenNote] = useState("");
  // `RunPane`'s, held out here so its boundary's retry does not reset it.
  const [tab, setTab] = useState<RunTab>("log");

  const status = run?.status;
  const active = status !== undefined && ACTIVE_STATUSES.has(status);

  /**
   * Whether this page still has a reason to ask the row again.
   *
   * A row nobody has read yet is one of them — the first load is not gated on
   * anything, or a page opened on a finished run would never read it. A row the
   * orchestrator still owns is the other.
   */
  const polling = run === null || active;
  // Read by the SSE handler, which is created once per run id and would
  // otherwise close over the first render's answer for the life of the page.
  const pollingRef = useRef(true);
  useEffect(() => {
    pollingRef.current = polling;
  }, [polling]);
  // Bumped to re-arm the poll after it has stood down — see the third edge in
  // the note below.
  const [woken, setWoken] = useState(0);

  // Poll the run row for status/spend; the SSE stream carries the log.
  //
  // The interval is for a run that can still move. A terminal row cannot change
  // on its own, and this route is polled every three seconds for as long as the
  // tab is left open — on a finished run that is an unbounded number of requests
  // asking a question whose answer was settled hours ago.
  //
  // Three edges, and which of them the code relies on rather than hopes for.
  // The first load sits above the gate, so opening a finished run still reads
  // it. A run that finishes while the page is open flips `active` false only
  // *because* a poll said so, and this effect re-runs on that flip and loads
  // once more before declining to re-arm — that last read is what catches a
  // `finished_at`, a stop reason or a spend figure written between the two. And
  // a run picked up again from another tab reaches this page over SSE, which
  // stays subscribed to the bus whatever the row says: the first event to
  // arrive after the poll has stood down bumps `woken`, which re-runs this
  // effect, and the load it does sees the row running again and re-arms. So the
  // page is never frozen on an ending that has since been undone.
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch(`/api/runs/${id}`, { cache: "no-store" });
        const json = (await res.json().catch(() => ({}))) as {
          run?: RunDTO;
          telemetry?: RunTelemetryDTO | null;
          context?: ContextOccupancyDTO | null;
          error?: string;
        };
        if (!alive) return;
        if (!res.ok || !json.run) {
          // A 404 or a lapsed session used to leave the loading state on screen
          // for ever, which is indistinguishable from a slow request.
          setPollError(
            pollFailureMessage(res.status, json.error ?? (res.ok ? "no run in the response" : null)),
          );
          return;
        }
        setRun(json.run);
        setTelemetry(json.telemetry ?? null);
        setContext(json.context ?? null);
        setPollError(null);
      } catch (err) {
        if (!alive) return;
        setPollError(
          pollFailureMessage(null, err instanceof Error ? err.message : String(err)),
        );
      }
    };
    if (!polling) {
      void load();
      return () => {
        alive = false;
      };
    }
    const stop = startPoll(load, 3000);
    return () => {
      alive = false;
      stop();
    };
  }, [id, polling, woken]);

  useEffect(() => {
    const es = new EventSource(`/api/runs/${id}/stream`);
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.onmessage = (msg) => {
      try {
        const e = JSON.parse(msg.data) as RunEventDTO;
        if (e.kind === "replay-complete") return;
        // Live state, not history: it never joins `events`, because everything
        // downstream of that array — the feed, the filter's counts, the report
        // tabs, the background-task panel — is a projection of what the run
        // *did*, and this is a statement about what it is doing that will be
        // false in a minute.
        if (e.kind === "tool-activity") {
          const tools = e.payload?.tools;
          setLiveTools(Array.isArray(tools) ? (tools as RunToolActivityDTO[]) : []);
          return;
        }
        setEvents((prev) => [...prev, e]);
        // An event on a run this page had written off means somebody picked it
        // up. Guarded on the ref rather than sent unconditionally: while the
        // poll is running this would tear the interval down and re-create it on
        // every log line the agent writes.
        if (!pollingRef.current) setWoken((n) => n + 1);
      } catch {
        /* malformed frame — skip rather than tear down the stream */
      }
    };
    return () => es.close();
  }, [id]);

  // Only ticks while the run can still move, so a finished run's page does no
  // work. Must sit above the `if (!run)` early return — hooks cannot live
  // behind one.
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);

  // What the inspector's cap takes off, kept current: after every render,
  // because everything standing above the split is this page's own output, and
  // on every resize of the pane, because that is what rewraps the lede without
  // one. A layout effect so the first frame with a split in it is already
  // capped right. Above the early return for the same reason `nowTick` is.
  const splitRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const split = splitRef.current;
    const pane = split?.closest("main");
    if (split && pane) publishSplitTop(split, pane);
  });
  const hasRun = run !== null;
  useEffect(() => {
    const split = splitRef.current;
    const pane = split?.closest("main");
    if (!split || !pane) return;
    const observer = new ResizeObserver(() => publishSplitTop(split, pane));
    observer.observe(pane);
    return () => observer.disconnect();
  }, [hasRun]);

  // A finished run is inside nothing. The orchestrator clears the set at the
  // end of every cycle and the page would normally be told — this is for the
  // case where it is not, a container that went down mid-call under a page that
  // stayed open, where the last frame received says a tool was running and
  // nothing will ever contradict it.
  useEffect(() => {
    if (!active) setLiveTools([]);
  }, [active]);

  // Whether a guard or a limit ended this run, read off the budget event's own
  // payload rather than off the wording of `stop_reason` — that is user-facing
  // prose and parsing it would break the first time it is reworded.
  const stoppedBy = useMemo(() => stopCause(events), [events]);

  const parkedBy = useMemo(() => parkTrigger(events), [events]);

  /**
   * Both of these read an *outcome* out of a 200 and say what it means, so a
   * request that never got one must not fall through to that sentence: "This
   * run is not active." is what the page says about a run that is over, and
   * printing it because a 401 or a dropped connection came back tells the
   * operator their agent has stopped while it goes on spending. `jsonRequest`
   * is what puts that failure on its own branch — and in its own tone, because
   * the accent note beside these buttons is the success voice.
   */
  async function stop() {
    setActionError(null);
    const res = await jsonRequest<{ outcome?: string }>(`/api/runs/${id}`, {
      method: "DELETE",
    });
    if (!res.ok) {
      setStopNote(null);
      setActionError(actionFailureMessage(res, "Could not stop this run."));
      return;
    }
    // Between work cycles there is no child to signal, but the run still stops
    // at the next check — say so rather than leaving the button looking inert.
    setStopNote(
      res.data.outcome === "signalled"
        ? "Stopping the current work cycle…"
        : res.data.outcome === "cancelled"
          ? run && PARKED_STATUSES.has(run.status)
            ? "Stopped — it will not resume."
            : "Stopping — it will not start another work cycle."
          : "This run is not active.",
    );
  }

  async function tryNow() {
    setActionError(null);
    const res = await jsonRequest<{ outcome?: string }>(
      `/api/runs/${id}/resume`,
      { method: "POST" },
    );
    if (!res.ok) {
      setStopNote(null);
      setActionError(actionFailureMessage(res, "Could not ask this run to try now."));
      return;
    }
    // Deliberately does not bypass the guard — it rejoins the queue and the
    // ordinary pre-cycle check decides. Asking early while the window is still
    // full parks it again, which is the honest outcome; a button that spends
    // past a limit the operator set would be worse than no button.
    // `not-owner` is its own sentence for the reason the comment above these
    // two handlers gives: it arrives as a 200 carrying an outcome, and falling
    // through to "This run is not waiting" would be a false statement about a
    // row that is waiting, on a server that simply cannot act on it. The pid
    // that can is in the notice above every page rather than repeated here.
    setStopNote(
      res.data.outcome === "requeued"
        ? "Trying now — if the 5-hour window is still too full it steps aside again."
        : res.data.outcome === "not-owner"
          ? "This server does not own the data directory, so it cannot start anything. See the notice above."
          : "This run is not waiting.",
    );
  }

  /**
   * Say no to a stack this run asked for.
   *
   * The route releases the waiting runs before it answers, so the next poll
   * normally shows this one queued. `declined: false` is a 200 rather than a
   * failure — somebody answered it first, from here or from Settings — and is
   * said as that, not as an error.
   */
  async function declineStack(requestId: string) {
    setActionError(null);
    setDecliningStack(requestId);
    const res = await jsonRequest<{ declined?: boolean }>(
      `/api/stack-requests/${encodeURIComponent(requestId)}/decline`,
      { method: "POST" },
    );
    setDecliningStack(null);
    if (!res.ok) {
      setStopNote(null);
      setActionError(actionFailureMessage(res, "Could not decline that stack."));
      return;
    }
    setStopNote(
      res.data.declined
        ? "Declined — it rejoins the queue and is told to carry on without it."
        : "That request was already answered.",
    );
  }

  /**
   * Hold this run back from the two bulk pick-ups, or put it back among them.
   *
   * The one control on this page that does not change what the run *is*. A live
   * run is stopped by the same request, in that order and for the reason on
   * `setRunAside`; a finished one is only marked. Either way the row keeps the
   * status and the stop reason it had, which is what makes the undo an undo.
   */
  async function setAside(aside: boolean) {
    setActionError(null);
    const res = await jsonRequest<{ stopped?: string }>(
      `/api/runs/${id}/set-aside`,
      { method: aside ? "POST" : "DELETE" },
    );
    if (!res.ok) {
      setStopNote(null);
      setActionError(
        actionFailureMessage(
          res,
          aside ? "Could not set this run aside." : "Could not put this run back.",
        ),
      );
      return;
    }
    // `stopped` says which of the two things just happened, and the operator
    // pressed one button for both — a run that was still working needs to hear
    // that its agent is going, not only that a list will skip it.
    setStopNote(
      !aside
        ? "Bulk pick-ups include this run again."
        : res.data.stopped === "signalled"
          ? "Stopping the current work cycle, and set aside — no bulk pick-up will start it."
          : res.data.stopped === "cancelled"
            ? "Stopped and set aside — no bulk pick-up will start it."
            : "Set aside — no bulk pick-up will start it.",
    );
  }

  function openReopen() {
    if (!run) return;
    const blankIfNull = (v: number | null) => (v === null ? "" : String(v));
    setReopenCycles(blankIfNull(run.budget.maxIterations));
    setReopenCost(blankIfNull(run.budget.maxRunCostUSD));
    setReopenMinutes(blankIfNull(run.budget.maxDurationMinutes));
    setReopenNote("");
    setReopenError(null);
    setStopNote(null);
    setActionError(null);
    setReopenOpen(true);
  }

  async function submitReopen() {
    if (!run) return;
    setReopenError(null);
    setReopenBusy(true);
    const asLimit = (v: string) => (v.trim() === "" ? null : Number(v));
    // Same reason as `stop` above, one step further on: this one already
    // checked `res.ok`, so a refusal was explained — but a rejected `fetch`
    // escaped the `onClick` after `setReopenError(null)` had run, leaving the
    // panel open with nothing said and the button looking inert.
    const res = await jsonRequest(`/api/runs/${id}/reopen`, {
      method: "POST",
      body: {
        // Everything not on this form carries over untouched — the window
        // percentages, the enforcement mode, and what happens after DONE.
        budget: {
          ...run.budget,
          maxIterations: asLimit(reopenCycles),
          maxRunCostUSD: asLimit(reopenCost),
          maxDurationMinutes: asLimit(reopenMinutes),
        },
        followUp: reopenNote,
      },
    });
    setReopenBusy(false);
    if (!res.ok) {
      setReopenError(actionFailureMessage(res, "Could not pick this run up."));
      return;
    }
    setReopenOpen(false);
    setStopNote(
      reopenNote.trim()
        ? "Back in the queue — your note is the first thing it reads."
        : "Back in the queue — it carries on from where it stopped.",
    );
  }

  if (!run) {
    return (
      <>
        {pollError && <Notice tone="warn">{pollError}</Notice>}
        {!pollError && <RunSkeleton />}
      </>
    );
  }

  // Finished, but with somewhere to carry on from — including `completed`: the
  // agent's judgement that a task is done is not the operator's, and seeing
  // what it built is usually what shows up the next thing to ask for.
  // Blocked before it ever got a workspace — its dependency ended in a way that
  // could not satisfy the edge. That verdict is not revisited on its own, so if
  // the dependency has since been picked up and succeeded, this is the only way
  // back. `work_dir` is what separates it from a run its own guard refused,
  // which is `blocked` too and already holds a checkout — pickable as well, but
  // through the queue rather than back into `waiting`, so it is a different
  // sentence in the panel below rather than a different button.
  const blockedBeforeStart = run.status === "blocked" && run.work_dir === null;
  const guardRefused = run.status === "blocked" && run.work_dir !== null;
  const pickupable =
    run.status === "failed" ||
    run.status === "stopped" ||
    run.status === "completed" ||
    // Mirrors `REOPENABLE`, and the mirror is silent: leaving it out would take
    // the Resume button off the one page whose whole job is getting a run that
    // asked for a person moving again, while `reopenRun` went on accepting it.
    run.status === "needs-review" ||
    // Both shapes of `blocked`, mirroring `reopenRun`: the guard-refused kind is
    // the one whose whole fix is raising a limit and pressing this button.
    run.status === "blocked";
  // Except when a whole workflow was halted on top of it. `reopenRun` refuses a
  // member of a stopped instance — a halt is terminal for the instance, and the
  // guard that bounds its spending is inert once it leaves `started` — so the
  // button's only possible answer is that refusal. Said in words where the
  // button would have been, because a control that is silently absent is a dead
  // end on the page whose whole job is getting the run moving again.
  const haltedWith = pickupable ? (run.haltedWorkflow ?? null) : null;
  const resumable = pickupable && !haltedWith;
  // What blank sends, which is the one thing this form's copy has to get right.
  // A `completed` run that used up its cycle cap never reported anything, and
  // is continued rather than pushed back on — same branch as `reopenPrompt`.
  const saidDone = run.status === "completed" && Boolean(run.reported_done);
  /**
   * One name for one act, said once.
   *
   * The button that opens the panel and the button that commits it are the same
   * decision, and they read as two while one said `Resume run` and the other
   * said whichever of these three applied. Both kinds of `blocked` never
   * started a work cycle, so "Resume" would name something that never happened.
   */
  const resumeLabel =
    run.status === "blocked"
      ? "Try again"
      : saidDone
        ? "Ask for more"
        : "Resume";
  // Orthogonal to every other flag here: a run can be set aside in any status,
  // and it changes nothing this page offers — only what the two bulk pick-ups
  // on the runs page will act on.
  const setAsideAt = run.set_aside_at ?? null;
  const cycleInFlight = fmtCycleInFlight(run);
  const state = describeRun(run, {
    now: nowTick,
    cycleInFlight,
    stoppedBy,
    parkedBy,
    // Only for a paused run, because on any other the walk runs back to the
    // last status event through every line since, once a second.
    heldBy: run.status === "paused" ? folderHolder(events, run.resume_at, nowTick) : null,
  });
  const isolated = run.isolation === "worktree" && Boolean(run.worktree_branch);
  // Read in three places below, all of them money: the figure, its footnote and
  // the guard meter. One local so a provider added to the list cannot leave one
  // of them formatting a zero as a measurement.
  const reportsSpend = providerReportsSpend(run.provider);
  const tokenFigures = runTokenFigures(run);
  const bars = guardBars(run, nowTick);
  const cyclesGranted = grantedCycles(run);
  // The columns themselves rather than `grantedCycles`: `reopenRun` adds them
  // to whatever limit is typed, so a run picked up from no cap still gets its
  // grants on top, though no cap was there for them to widen when it ran. Both
  // of them, because that is the sum it widens by — a hint counting only the
  // task check's would tell the operator a smaller number than the server
  // admits, and the pick-up would be refused against a figure the page never
  // showed.
  const reopenGranted =
    (run.validation_cycles ?? 0) + (run.second_guess ?? 0);
  // Read by the card and by the scroll box inside it, which has to cancel the
  // padding this picks — one local so the two cannot disagree.
  const inspectorEmphasis: CardEmphasis = active ? "primary" : "default";

  return (
    <>
      <h1 className="mb-1 flex flex-wrap items-center gap-2 text-xl font-semibold tracking-tight">
        Run <span className="mono text-lg">{run.id.slice(0, 8)}</span>
        <StatusMark status={run.status} />
        <Badge tone={STATUS_TONE[run.status]}>{STATUS_LABEL[run.status]}</Badge>
        {setAsideAt && <Badge>set aside</Badge>}
      </h1>
      <p className="mb-5 max-w-[80ch] text-sm text-ink-muted">
        {run.mountLabel && <>{run.mountLabel} · </>}
        <span className="mono" title={run.folder}>
          {run.mountLabel ? run.relPath || "." : shortPath(run.folder, 3)}
        </span>{" "}
        ·{" "}
        {run.started_at
          ? `started ${fmtDateTime(run.started_at)}`
          : `created ${fmtDateTime(run.created_at)}`}{" "}
        ·{" "}
        {/* Which gate authorised this run. Three of the five start an agent
            with nobody at the keyboard, so on a page about an unexpected run
            this is the first question — and it was answerable only by joining
            three tables, none of which survived deleting the chat or workflow
            it came from. Picking a run up again is a separate act and says so
            separately, because it does not change where the run came from.
            A workflow member links to its press of Run, which is the trip the
            instance page's pick-up card already makes the other way. */}
        {run.workflowOrigin ? (
          <>
            <Link
              href={`/workflows/${run.workflowOrigin.workflowId}/instances/${run.workflowOrigin.instanceId}`}
            >
              {fmtRunOrigin(run.origin)}
            </Link>{" "}
            ({run.workflowOrigin.workflowName}, block {run.workflowOrigin.nodeName})
          </>
        ) : (
          fmtRunOrigin(run.origin)
        )}
        {run.reopened_at ? ` · picked up again ${fmtRelative(run.reopened_at, nowTick)}` : ""}
        {/* The board rows this run was started for. Beside the origin because
            they answer the second half of the same question — that line says
            which gate authorised the run, this says what prompted it — and they
            are a record rather than a state: this run finishing does not close a
            task, so nothing here reports on one. A task deleted since says so
            rather than linking, because the row it would open is not there. */}
        {run.tasks && run.tasks.length > 0 && (
          <>
            {" · for "}
            {run.tasks.map((task, index) => (
              <Fragment key={task.id}>
                {index > 0 && ", "}
                {task.title ? (
                  <Link href={`/tasks/${task.id}`}>{task.title}</Link>
                ) : (
                  "a task since deleted"
                )}
              </Fragment>
            ))}
          </>
        )}{" "}
        ·{" "}
        {/* Not a resume: this opens the new-run form pre-filled from this
            run's stored config — same task, same folder, same guards, same
            permission mode — and changes nothing until it is submitted. It is
            also how a template gets seeded from something already known to
            work, since the form can save whatever it is holding. */}
        <Link href={`/runs/new?from=${run.id}`}>Start another like this</Link> ·{" "}
        <Link href="/runs">Back to runs</Link>
      </p>

      {pollError && <Notice tone="warn">{pollError}</Notice>}

      {/* The split. The pane holds what the run produced; the inspector beside
          it holds what the run *is* — its state, its money, its guards — and
          stays put while the log runs off the bottom of the pane. Explicit
          column and row placement rather than source order, so the inspector
          can lead on a narrow window (where there is one column and the state
          is what you came for) and sit on the right on a wide one.

          `lg:flex-1` is what fills the pane, and it is the split's own rule
          rather than decoration: the inspector is the taller column whenever
          the log is what the pane is showing, and with the row sized to it and
          the log a fixed 62vh box the column beside it ended in a screen-deep
          band of nothing, which the page then scrolled through. That is also
          why the inspector's cap is measured from where the split starts and
          not from the top of the pane: a cap taller than the room the split
          loads in stretches the row past the pane just as the log did.
          Stacked, at one column, there is no second column to be shorter than
          and the page is meant to scroll. */}
      <div
        ref={splitRef}
        className="grid gap-5 lg:flex-1 lg:grid-cols-[minmax(0,1fr)_21rem]"
      >
        <Card
          emphasis={inspectorEmphasis}
          // `max-lg:min-w-0` is the pane column's own `min-w-0` on the other
          // half of the split, and it is missing rather than withheld. Below
          // `lg` the two stack into one implicit `auto` track, whose floor is
          // this card's min-content — and the Task block inside it is
          // `whitespace-pre-wrap break-words`, where `overflow-wrap:break-word`
          // deliberately does *not* shorten a min-content measurement. So one
          // unbroken token in a prompt — a path, a URL, which is most of them —
          // is a floor under the whole grid, and the page scrolls sideways for
          // it. With the floor at 0 the box is the pane's width and its own
          // `overflow-auto` scrolls the line, which is what that class is for.
          // Scoped to `max-lg:` rather than stated plainly: above the
          // breakpoint the track is a fixed 21rem and this would change which
          // way a pathological prompt overflows.
          //
          // `lg:flex lg:flex-col` and no overflow of its own: the cap is the
          // card's, and the box inside it is what gives way to it and scrolls.
          //
          // The cap is the pane less where the split starts less the pane's
          // `pb-12`, so the card ends where the split does. Measured from the
          // top of the pane instead (`--pane-h` less 2rem), it was a heading
          // taller than the room it loads in: at 1920x963 its last 77px sat
          // below the window until the pane was scrolled, and as the tallest
          // thing in the row it took the log down with it and was the whole
          // of why the log tab scrolled at all. Leaving out the `pb-12` also
          // put its top 16px under the toolbar at the foot of every scroll.
          // The price is paid once it sticks on a long tab: it keeps the
          // height it loaded at, and the heading's depth stands empty below
          // it. Growing into that as the pane scrolls would mean resizing it
          // from a scroll handler, which runs a frame behind the compositor,
          // so its bottom edge would chase the scroll. The fallback is the
          // `top-4` it sticks at, so an unmeasured cap still fits once stuck.
          className={`uf-state-edge max-lg:min-w-0 border-l-[3px] ${STATE_ACCENT[state.tone]} lg:col-start-2 lg:row-start-1 lg:sticky lg:top-4 lg:self-start lg:flex lg:flex-col lg:max-h-[calc(var(--pane-h)-var(--split-top,1rem)-3rem)]`}
        >
          {/* The scroll is this box's and not the card's, because the card is
              what the ascii frame is drawn against. `AsciiFrame` is positioned
              on the card's padding box and lays its stroke on the border, and
              a scroll container clips at its padding box: with the card
              scrolling, all four edges were cut away at every width that has
              the split (measured at 1920x963: frame box 1559.5 to 1906.5
              around a padding box of 1567 to 1899, not one stroke drawn), and
              a frame that had survived would have scrolled off with the
              content. Here the card keeps its edge still and this box scrolls
              inside it, which is what the border already did in the default
              skin. `INSPECTOR_SCROLL` is why it reaches the card's edges. */}
          <div className={INSPECTOR_SCROLL[inspectorEmphasis]}>
            {/* Announced, because it is the one thing on the page that changes
                on its own and matters. The detail below it is not: while the
                run is parked it carries a countdown that reticks every second,
                and a live region there would read it out every second.

                `mb-1` stated rather than left unset, because unset is not
                zero here: the legacy sheet gives every `h2` a 12px bottom
                margin, which beat the detail's `mt-1` and stood the headline
                three steps off the sentences it heads while each of those sat
                one step off the next. `/settings` sets its lede the same way. */}
            <h2
              aria-live="polite"
              className="mb-1 flex items-center gap-2 text-md font-semibold tracking-tight text-ink"
            >
              {run.status === "running" && <Spinner />}
              {state.headline}
            </h2>
            <p className="mt-1 text-sm text-ink-muted">{state.detail}</p>
            {run.stop_reason && (
              <p className="mt-1 text-xs text-ink-muted">{run.stop_reason}</p>
            )}
            {/* What a count across runs files this ending under, which the
                headline above is not: it is read off `reported_done`, and a
                run older than `ending_code` says "unknown" here however its
                headline reads. Gated on `finished_at`, which a park leaves
                null, because a parked run has not ended. */}
            {run.finished_at != null && (
              <p className="mt-1 text-xs text-ink-muted">
                Ending: {endingLabel(run.ending_code) ?? "unknown"}
              </p>
            )}
            {/* In the state block rather than a block of its own: what the run
                waits on is its state, and region 1 is where the audit puts
                everything the headline needs said under it. */}
            {run.status === "waiting-for-stack" && run.stackRequests && (
              <div className="mt-3 space-y-4">
                {run.stackRequests.map((request) => (
                  <StackRequestDetail
                    key={request.id}
                    request={request}
                    runId={id}
                    declining={decliningStack === request.id}
                    onDecline={() => void declineStack(request.id)}
                  />
                ))}
              </div>
            )}
            {/* The agent's own account of what stopped it, verbatim and clipped
                only at the write. Gated on the column rather than on the status:
                it is cleared by every other ending and by a pick-up, so its
                presence already means this row records that ending.
                `whitespace-pre-wrap` because the agent writes paragraphs and the
                three facts it was asked for are usually on separate lines. */}
            {run.needs_review_reason && (
              <p className="mt-2 whitespace-pre-wrap border-l-2 border-l-warn pl-2 text-xs text-ink">
                {run.needs_review_reason}
              </p>
            )}
            {haltedWith && (
              <p className="mt-1 text-xs text-ink-muted">
                Stopping a workflow run is final, so this run cannot be picked up
                on its own — start “{haltedWith}” again to do this work.
              </p>
            )}
            {/* In the state block because it is part of how the run ended: what
                it left in the repository's git directory, which nothing in the
                pane's branch or diff shows. */}
            <RunGitDirNotice
              gitDir={run.gitDir}
              settled={!ACTIVE_STATUSES.has(run.status)}
              placement="inspector"
            />

            {/* Where the run says it is being held back, next to the Resume
                button that still works. The chip in the heading is the glance;
                this is the sentence, because what an operator needs to know is
                which press it changes — and the answer is not this page's. */}
            {setAsideAt && (
              <p className="mt-1 text-xs text-ink-muted">
                Set aside {fmtRelative(setAsideAt, nowTick)}. Bulk pick-ups skip
                it; Resume here still works and puts it back.
              </p>
            )}

            {/* The only place the promotion order can be changed. Here rather
                than on the runs list because this is the page that already says
                how many runs are ahead of it, and a number is only meaningful
                beside the position it moves. */}
            {run.status === "queued" && (
              <QueuePriority
                runId={id}
                priority={run.priority ?? 0}
                onError={setActionError}
              />
            )}

            {/* Up to four of these render together, and the variants are what say
                which one the page is for. **At most one `primary` in every
                reachable state**, and the pick-up is the one that gets it: a run
                still working has none, because the only thing to do to it is stop
                it. `Try now` never becomes a second one — it and the pick-up
                cannot co-render, because it is offered only on `paused` and
                neither park is pickupable — and it is deliberately the quieter
                of the two, since the run rejoins the queue on its own and
                pressing it does not bypass the guard that parked it. */}
            <ButtonRow className="mt-3">
              {run.status === "paused" && (
                <Button variant="secondary" onClick={tryNow}>
                  Try now
                </Button>
              )}
              {resumable && !reopenOpen && (
                <Button onClick={openReopen}>{resumeLabel}</Button>
              )}
              {active && (
                <Button variant="danger" onClick={stop}>
                  {PARKED_STATUSES.has(run.status) ? "Give up" : "Stop run"}
                </Button>
              )}
              {/* Last, and `ghost`, because this is the one control here that does
                  not change what the run *is* — it changes which runs the two bulk
                  pick-ups will act on, and nothing else. A live run's press also
                  ends a billed agent, and the label says so in words rather than
                  in a colour that would put a second red button beside Stop. The
                  undo takes the same slot and is `secondary`: a run already set
                  aside has nothing else to offer from this row, so it is the one
                  thing there is to press. */}
              {setAsideAt ? (
                <Button variant="secondary" onClick={() => void setAside(false)}>
                  Put back
                </Button>
              ) : (
                <Button variant="ghost" onClick={() => void setAside(true)}>
                  {active ? "Stop and set aside" : "Set aside"}
                </Button>
              )}
            </ButtonRow>

            {/* Transient feedback for a button that was just pressed. The region
                is always in the DOM so a screen reader announces what arrives. */}
            <div aria-live="polite">
              {stopNote && <p className="mt-3 text-sm text-accent">{stopNote}</p>}
              {actionError && (
                <Notice tone="danger" className="mt-3">
                  {actionError}
                </Notice>
              )}
            </div>

            {reopenOpen && (
              <Section
                title={
                  blockedBeforeStart
                    ? "Put this run back behind the ones it waits on"
                    : guardRefused
                      ? "Start this run again, under the limits below"
                      : !run.session_id
                        ? "Start this run again from its original task"
                        : saidDone
                          ? "Send this run back into the same session"
                          : "Carry on from where this run stopped"
                }
              >
                <Field label="What else needs doing?" htmlFor="re-note">
                  <Textarea
                    id="re-note"
                    value={reopenNote}
                    onChange={(e) => setReopenNote(e.target.value)}
                    placeholder="The retry logic is missing a test for the timeout path."
                  />
                  <Hint>
                    {blockedBeforeStart
                      ? "It starts by itself if the runs ahead of it have since succeeded, and says so again if they have not"
                      : guardRefused
                        ? // The one fact this run's operator needs and no other
                          // branch carries: nothing here overrides the guard that
                          // refused it, and a window percentage is not on this form.
                          "Added to its original task; its limits and guards are checked again first, so raise whatever refused it or it stops again"
                        : !run.session_id
                          ? "Added to the end of the original task"
                          : saidDone
                            ? "Blank asks it to re-check the original task, run the tests and fix what fails"
                            : "Blank just tells it to continue"}
                  </Hint>
                </Field>

                <Field label="Work cycles" htmlFor="re-cycles">
                  <div className="flex items-center gap-2">
                    <Input
                      id="re-cycles"
                      type="number"
                      min={1}
                      className="w-full min-w-0 flex-1"
                      value={reopenCycles}
                      onChange={(e) => setReopenCycles(e.target.value)}
                    />
                    <span className="whitespace-nowrap text-xs text-ink-muted">
                      in total
                    </span>
                  </div>
                  {reopenGranted > 0 ? (
                    <Hint>
                      Includes {run.iterations - reopenGranted} of the{" "}
                      {run.iterations} it has had; the {reopenGranted} granted to it{" "}
                      past that limit {reopenGranted === 1 ? "is" : "are"} added on
                      top; blank means no cycle limit, which needs a time limit
                    </Hint>
                  ) : (
                    <Hint>
                      Includes the {run.iterations} it has had; blank means no cycle
                      limit, which needs a time limit
                    </Hint>
                  )}
                </Field>

                <Field label="Spending limit" htmlFor="re-cost">
                  <div className="flex items-center gap-2">
                    <span className="text-sm text-ink-muted">$</span>
                    <Input
                      id="re-cost"
                      type="number"
                      min={0}
                      step="0.5"
                      className="w-full min-w-0 flex-1"
                      value={reopenCost}
                      onChange={(e) => setReopenCost(e.target.value)}
                    />
                  </div>
                  {/* The field stays offered for a provider that reports no
                      cost, because a run never changes provider and a reopen is
                      the same run: hiding it would leave an operator wondering
                      where it went. What changes is the promise under it, which
                      would otherwise count a $0.00 nobody measured and imply a
                      limit this run's loop will never test. */}
                  {reportsSpend ? (
                    <Hint>
                      Includes the {fmtUSD(run.spent_usd + (run.spent_usd_est ?? 0))}{" "}
                      already spent; blank means no limit
                    </Hint>
                  ) : (
                    <Hint tone="warn">
                      Not enforced:{" "}
                      {RUN_PROVIDER_LABEL[run.provider ?? "claude"]} reports no
                      cost
                    </Hint>
                  )}
                </Field>

                <Field label="Time limit" htmlFor="re-minutes">
                  <div className="flex items-center gap-2">
                    <Input
                      id="re-minutes"
                      type="number"
                      min={1}
                      className="w-full min-w-0 flex-1"
                      value={reopenMinutes}
                      onChange={(e) => setReopenMinutes(e.target.value)}
                    />
                    <span className="whitespace-nowrap text-xs text-ink-muted">
                      minutes
                    </span>
                  </div>
                  <Hint>Counts from when it starts again; blank means no limit</Hint>
                </Field>

                <Hint>
                  Everything else carries over: the window guards, how limits and
                  guards are enforced, what happens after DONE, the permission mode
                  {run.agent ? `, the ${run.agent.name} agent` : ""}, its folder
                  {isolated ? ` and its checkout on ${run.worktree_branch}` : ""}
                </Hint>

                {reopenError && <Hint tone="danger">{reopenError}</Hint>}

                <ButtonRow className="mt-3">
                  {/* The same word the button that opened this panel used. It
                      read `Resume run` under a `Try again`, which is two names
                      for one act on one screen. */}
                  <Button onClick={submitReopen} busy={reopenBusy}>
                    {resumeLabel}
                  </Button>
                  <Button
                    variant="secondary"
                    onClick={() => setReopenOpen(false)}
                    disabled={reopenBusy}
                  >
                    Cancel
                  </Button>
                </ButtonRow>
              </Section>
            )}

            {/* Named for neither word, because it holds both and a third thing:
                the limits, the two window guards, and a context reading that is
                neither. It was `Against its limits`, which the guard rows under
                it contradicted. */}
            <Region title="What bounds it">
              <Section title="Limits and guards">
                {bars.length > 0 && (
                  <div className="mb-3">
                    {bars.map((b) => (
                      <Meter
                        key={b.label}
                        size="compact"
                        label={b.label}
                        fraction={b.fraction}
                        upperFraction={b.upperFraction}
                        upperHint={b.upperHint}
                        value={b.value}
                        upperValue={b.upperValue}
                        detail={b.detail}
                      />
                    ))}
                  </div>
                )}
                <ListGroup>
                  <ListRow label="5-hour window">
                    <GuardValue>
                      {run.budget.maxSessionFraction === null
                        ? "no guard"
                        : fmtPct(run.budget.maxSessionFraction)}
                    </GuardValue>
                  </ListRow>
                  <ListRow label="Weekly window">
                    <GuardValue>
                      {run.budget.maxWeeklyFraction === null
                        ? "no guard"
                        : fmtPct(run.budget.maxWeeklyFraction)}
                    </GuardValue>
                  </ListRow>
                  {!reportsSpend && (run.budget.maxRunCostUSD ?? 0) > 0 && (
                    <ListRow label="Spending limit">
                      <GuardValue>
                        {fmtUSD(run.budget.maxRunCostUSD ?? 0)}, not enforced
                      </GuardValue>
                    </ListRow>
                  )}
                  <ListRow label="When a limit or guard is reached">
                    <GuardValue>{ENFORCEMENT[run.budget.enforcement]}</GuardValue>
                  </ListRow>
                  <ListRow label="After DONE">
                    <GuardValue>
                      {run.budget.continueAfterDone ? "sent back in" : "stops"}
                    </GuardValue>
                  </ListRow>
                  <ListRow label="Permission mode">
                    <GuardValue>{run.budget.permissionMode ?? "—"}</GuardValue>
                  </ListRow>
                </ListGroup>
              </Section>

              {/* Here rather than under `What it has spent`: its token count is
                  not money, and that heading says every figure below it is. */}
              {context && (
                <Section title="Context">
                  <ContextOccupancy
                    context={context}
                    now={nowTick}
                    live={active}
                  />
                </Section>
              )}
            </Region>

            {/* Three readings of overlapping money, and the region is what says
                they are three. **No figure, meter, badge or total may be drawn at
                this level.** Any sum of two of them double-counts: `spent_usd` is
                what a work cycle's own `result` event reported, `Agent work` is
                this app's price table over the transcripts, and telemetry is
                Claude Code's own per-request cost. A subtotal here would break a
                correctness invariant that will not throw and will not fail a
                typecheck. */}
            <Region title="What it has spent">
              {/* The two figures that belong to the run itself: both come from what
                  Claude Code reported for a finished work cycle. Telemetry is a
                  different measurement and stays in a block of its own. */}
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <div className="text-xs font-semibold text-ink">Spent</div>
                  {/* **A provider that reports no cost gets no figure at all.**
                      `metering.md`'s first rule is that unknown must not render
                      as zero, and this is the one place in the app where the two
                      are indistinguishable in the data: the loop withholds the
                      `+=` for such a run, so the column really does hold 0, and
                      formatting it would publish a measurement nobody made. The
                      dash is the mark this page already uses for a reading it
                      does not have — see `exit —` one column over. Tokens are
                      measured on both providers and are shown on both. */}
                  {/* A local run's spend is its tokens, which is what the
                      operator reads a local model's cost in. */}
                  {reportsSpend ? (
                    <Stat>{fmtUSD(run.spent_usd)}</Stat>
                  ) : run.provider === "local" ? (
                    <Stat>{fmtTokens(tokenFigures.counted)} tokens</Stat>
                  ) : (
                    <Stat>&mdash;</Stat>
                  )}
                  {/* What the token limit counts, with the part Codex never
                      reported named, so a run ended on that limit does not read
                      under it. The reported-only sentence stands whenever
                      nothing was banked. */}
                  <div className={SUB}>
                    {tokenFigures.banked > 0 ? (
                      <>
                        {fmtTokens(tokenFigures.counted)} tokens,{" "}
                        {fmtBankedTokens(tokenFigures.banked)}
                      </>
                    ) : run.provider === "local" ? (
                      "as Pi reported them, over finished cycles"
                    ) : (
                      <>
                        {fmtTokens(run.spent_tokens)} tokens, as{" "}
                        {RUN_PROVIDER_LABEL[run.provider ?? "claude"]} reported them
                      </>
                    )}
                  </div>
                  {tokenFigures.banked > 0 && (
                    <Hint tone="warn">
                      Codex reported {fmtTokens(tokenFigures.reported)}; a cycle cut
                      short reports none
                    </Hint>
                  )}
                  {!reportsSpend && run.provider !== "local" && (
                    <div className={SUB}>
                      {RUN_PROVIDER_LABEL[run.provider ?? "claude"]} reports no
                      cost, so this is unknown rather than $0
                    </div>
                  )}
                  {/* $0.00 on a run eight minutes into its first cycle is
                      documented behaviour rather than a broken counter — Claude
                      Code reports what a cycle cost in its terminal `result`
                      event and nowhere earlier. */}
                  {cycleInFlight && reportsSpend && (
                    <div className={SUB}>
                      excludes the cycle in flight, which is reported when it ends
                    </div>
                  )}
                  {/* Held apart from the measured figure above, not added to it. */}
                  {(run.spent_usd_est ?? 0) > 0 && (
                    <Hint tone="warn">
                      {fmtUSD(run.spent_usd_est ?? 0)} more is estimated from your
                      transcripts for cycles that were cut short
                    </Hint>
                  )}
                </div>

                <div>
                  <div className="text-xs font-semibold text-ink">Work cycles</div>
                  <Stat>
                    {run.iterations}
                    {/* 0 is the stored sentinel for "no cap" — see db.ts. */}
                    <span className="text-lg font-medium text-ink-muted">
                      {run.max_iterations > 0
                        ? `/${run.max_iterations + cyclesGranted}`
                        : " · no limit"}
                    </span>
                  </Stat>
                  {cyclesGranted > 0 && (
                    <div className={SUB}>{grantedCyclesNote(cyclesGranted)}</div>
                  )}
                  <div className={SUB}>
                    {PARKED_STATUSES.has(run.status)
                      ? "parked between cycles"
                      : (cycleInFlight ?? (active ? "starting" : "finished"))}
                  </div>
                  {!active && (
                    <div className={SUB}>exit {run.exit_code ?? "—"}</div>
                  )}
                  {(run.done_retriggers ?? 0) > 0 && (
                    <div className={SUB}>
                      {run.done_retriggers} sent back after it reported done
                    </div>
                  )}
                </div>
              </div>

              {/* Who did the work, and what their share of it cost. The two
                  figures above say what the run spent and neither can say this:
                  only the transcript records which agent produced a turn, which
                  is why this is the same source the dashboard meters come from
                  rather than a fourth one. Its own poll and its own route — see
                  the component.

                  `startedAs` changes nothing about the arithmetic and only what
                  the card is allowed to say. Under `--agent` this split has two
                  readings an operator would otherwise take for a bug: every row
                  under the agent's name and nothing in `(main thread)`, or the
                  reverse, on a page whose region below says the run is the
                  reviewer. Which one the CLI writes is unmeasured and no branch
                  here depends on it, so the card names the run's agent and lets
                  the rows say what they say. */}
              <Section title="Agent work">
                {/* A Codex run has nothing this split is made of: its session
                    is not a Claude Code transcript, it names no sub-agents, and
                    it reports tokens without cost. A local run's transcripts are
                    written under its own config directory, which the reading
                    behind this card does not look in, and its model has no
                    price. Each is said in a sentence rather than left as an
                    empty card, which would read as a run whose agents did
                    nothing. */}
                {run.provider === "codex" ? (
                  <p className="max-w-[68ch] text-xs leading-snug text-ink-muted">
                    Not split for a Codex run: Codex reports tokens, not cost, and
                    names no sub-agents. It has used{" "}
                    <span className="tabular-nums">{fmtTokens(tokenFigures.counted)}</span>{" "}
                    tokens over its{" "}
                    {tokenFigures.banked > 0
                      ? `work cycles, ${fmtBankedTokens(tokenFigures.banked)}.`
                      : "finished work cycles."}
                  </p>
                ) : run.provider === "local" ? (
                  <p className="max-w-[68ch] text-xs leading-snug text-ink-muted">
                    Not split for a local run: its turns are kept apart from the
                    transcripts this split is read from, and its model has no
                    price here. It has used{" "}
                    <span className="tabular-nums">{fmtTokens(run.spent_tokens)}</span>{" "}
                    tokens over its finished work cycles.
                  </p>
                ) : (
                  <RunAgentCost
                    runId={run.id}
                    active={active}
                    now={nowTick}
                    startedAs={run.agent?.name ?? null}
                  />
                )}
              </Section>

              {/* A separate measurement, deliberately not folded into the figures
                  above. It counts every API request the agent made, including any
                  belonging to a work cycle that ended before the CLI reported its
                  cost — so a higher number here is the expected outcome of an
                  interrupted run, not a discrepancy to reconcile away. */}
              {telemetry && (
                <Section title="Telemetry — first-party">
                  <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <Stat>{fmtUSD(telemetry.costUSD)}</Stat>
                    <div className="text-xs tabular-nums text-ink-muted">
                      {telemetry.requests} API{" "}
                      {telemetry.requests === 1 ? "request" : "requests"} ·{" "}
                      {fmtTokens(telemetry.tokens)} tokens
                    </div>
                  </div>
                  {/* The source, which the heading only calls first-party. */}
                  <p className="mt-2 text-xs leading-snug text-ink-muted">
                    Claude Code&rsquo;s own per-request cost.
                  </p>
                </Section>
              )}

            </Region>

            {/* What was decided before it started, and the region is what keeps
                `Model` and `Agent` *beside* the guards rather than among them —
                two regions away from `What bounds it`. A row inside that
                guard group would claim they bound something, and each bounds
                strictly nothing: a model moves cost, which every guard in that
                group already measures rather than being set by, and `--agent`
                sets the session's system prompt, and its model
                where the run named none, while the permission mode, the isolation
                grant and the deny list are all argued at the spawn and untouched
                by it, which `orchestrator.test.ts` asserts again with one
                selected. Tidying it into the guards is a change nothing would
                report. */}
            {/* The notes on the brief, beside the brief: the region below holds
                `Task`, which is the prompt the agent was handed, and this is what
                has been said about it since without changing it. Gated on the run
                naming a board task at all — a run started from the form names
                none, and an empty region on every one of those costs more than
                the block is worth on the few that have one, which is the rule the
                background-task panel already follows. */}
            {run.tasks && run.tasks.length > 0 && (
              <Region title="On the board">
                <RunTaskComments runId={id} tasks={run.tasks} active={active} />
              </Region>
            )}

            <Region title="How it was set up">
              {/* Both models in one place, in precedence order, because that is
                  the only order in which either row answers anything: the run's
                  own reaches `--model` and outranks the agent's, so the agent's
                  is what a run that named none falls back to. Off the run's row
                  rather than from Settings — a per-run choice read back from a
                  global setting is a choice nobody can check, and the two stopped
                  being the same answer the moment the form offered a model.

                  What it says is what was sent: `runs.model` was resolved once,
                  at creation, so this still names the model the run was started
                  with after Settings has moved on. Same for the agent, which is
                  the run's own frozen copy and still names it after that agent
                  has been renamed or deleted. */}
              <Section title="Model">
                <ListGroup>
                  <ListRow label="This run">
                    <GuardValue>
                      {run.model ??
                        (run.provider === "codex"
                          ? "Codex's own default"
                          : "Claude Code's own default")}
                    </GuardValue>
                  </ListRow>
                  {run.agent && (
                    <ListRow label="Its agent">
                      <GuardValue>
                        {run.agent.model ?? "the run's own"}
                      </GuardValue>
                    </ListRow>
                  )}
                </ListGroup>
              </Section>

              {/* Which CLI ran it — its own section rather than a third row under
                  `Model`, because a provider is not one: the two rows above are a
                  model and a fallback model, and a third headed by a word that
                  names neither would read as one.

                  In this region for the model's own reason, though. A provider
                  bounds nothing, so the same argument that keeps `Model` out of
                  the guard group keeps this out of it.

                  `null` is "not recorded" and is never drawn as "Claude Code":
                  no door named a provider for this row, whether it is older
                  than the column or its door names none still, so it was never
                  asked. That is `git-and-review.md`'s distinction
                  between a question answered "none" and a question nobody put,
                  and collapsing the second into the first would put a claim on
                  history that nothing in this app can support. */}
              <Section title="Provider">
                <ListGroup>
                  <ListRow label="Spawned as">
                    <GuardValue>
                      {run.provider
                        ? RUN_PROVIDER_LABEL[run.provider]
                        : "not recorded"}
                    </GuardValue>
                  </ListRow>
                </ListGroup>
                {/* Here rather than beside the spend figure, and the reason is
                    which question a reader is asking in each place. Beside the
                    figure they are asking what this run cost; the honest answer
                    is a blank, and a blank with a paragraph attached reads as an
                    error. Here they are asking what kind of run this is, and
                    "its costs were never reported" is an answer to that. The
                    Costs region is where the figure is missing; this is where it
                    says why.

                    Drawn off `run.provider` rather than off a zero spend so it
                    is never confused with a run that genuinely cost nothing, and
                    never shown for `null`, which is a row no door named a
                    provider for rather than a row that was asked. */}
                {run.provider === "codex" && (
                  <Hint tone="warn" className="mt-2.5">
                    <strong>This run reports no cost.</strong> Codex sends token
                    counts and no money, so nothing reached this run&rsquo;s
                    spend or the usage windows. Two guarantees are weaker than on
                    a Claude run. The denial that stops the agent killing its
                    supervising server misses commands written with substitution
                    or a wildcard, and the notices about where it runs rode the
                    prompt rather than a system prompt.
                  </Hint>
                )}
                {run.provider === "local" && (
                  <Hint tone="warn" className="mt-2.5">
                    <strong>This run went to a local model.</strong> Its spend is
                    unknown rather than $0 and nothing reached the usage windows.
                    Its branch cannot land or be delivered until a frontier
                    model&rsquo;s review of the branch as it stands says APPROVE.
                  </Hint>
                )}
              </Section>

              {run.agent && (
                <Section title="Agent">
                  <ListGroup>
                    <ListRow label="Started as">
                      <GuardValue>{run.agent.name}</GuardValue>
                    </ListRow>
                  </ListGroup>
                </Section>
              )}

              {isolated && (
                <Section title="Checkout">
                  <div className="mono break-all text-sm text-ink">
                    {run.worktree_branch}
                  </div>
                  {/* The link rather than the sentence it was in: which run this
                      branch carries on is a fact the Changes and Land tabs both
                      act on, and it is the one thing here the branch name does
                      not already say. */}
                  {run.continues_run && (
                    <div className={SUB}>
                      carries on{" "}
                      <Link
                        href={`/runs/${run.continues_run}`}
                        className="mono underline underline-offset-2"
                      >
                        {run.continues_run.slice(0, 8)}
                      </Link>
                    </div>
                  )}
                </Section>
              )}

              <Section title="Task">
                <div
                  tabIndex={0}
                  role="group"
                  aria-label="Task given to the agent"
                  className="mono max-h-52 overflow-auto whitespace-pre-wrap break-words rounded-sm border border-line bg-inset p-2.5 text-ink-muted"
                >
                  {run.prompt}
                </div>
              </Section>
            </Region>
          </div>
        </Card>

        <div className="min-w-0 lg:col-start-1 lg:row-start-1 lg:flex lg:flex-col">
          {/* What the run produced, behind a boundary of its own so that a
              throw while drawing it leaves the inspector beside it — and its
              Stop — on screen. `RunPane` says why the event stream is read in
              there rather than here. */}
          <RenderBoundary title="This run's output could not be drawn">
            <RunPane
              run={run}
              events={events}
              active={active}
              connected={connected}
              liveTools={liveTools}
              nowTick={nowTick}
              isolated={isolated}
              tab={tab}
              onSelectTab={setTab}
            />
          </RenderBoundary>
        </div>
      </div>
    </>
  );
}
