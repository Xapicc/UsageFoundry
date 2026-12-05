"use client";

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import type {
  BootReconcileDTO,
  FixChainDTO,
  ReviewOutcomeDTO,
  RunListDTO,
  RunListItemDTO,
} from "@/lib/apiTypes";
import { providerReportsSpend } from "@/lib/apiTypes";
import {
  fmtCycleInFlight,
  fmtCycles,
  fmtDateTime,
  fmtRelative,
  fmtTokens,
  fmtUSD,
  fmtWaitingFor,
  folderLabel,
  grantedCycles,
  pollFailureMessage,
  runTokenFigures,
  STATUS_LABEL,
  endingLabel,
  type BadgeTone,
} from "@/lib/format";
import { jsonRequest, type JsonResult } from "@/lib/jsonRequest";
import { startPoll } from "@/lib/poll";
import { FleetControls } from "@/components/FleetControls";
import { RestartClosed } from "@/components/RestartClosed";
import { StatusMark } from "@/components/StatusMark";
import { Badge } from "@/components/ui/Badge";
import { Button, ButtonLink, ButtonRow } from "@/components/ui/Button";
import { Card, CardTitle, Empty } from "@/components/ui/Card";
import { Disclosure } from "@/components/ui/Disclosure";
import { Field, Input } from "@/components/ui/Field";
import { ListView, STICKY_HEAD } from "@/components/ui/ListView";
import { Notice } from "@/components/ui/Notice";
import {
  SegmentedControl,
  type SegmentedOption,
} from "@/components/ui/SegmentedControl";
import { TBody, THead, Table, Td, Th, Tr } from "@/components/ui/Table";
import { groupFixRounds } from "./fixRoundGroups";

/**
 * Runs the orchestrator still owns: they will spend again on their own.
 *
 * `waiting` belongs here even though it holds no folder — it is a run the
 * operator started and expects to see start, and dropping it into the history
 * table below would file a run that has not happened yet under what has.
 * `waiting-for-stack` belongs for the same reason: it is parked on the
 * operator's answer, not over.
 *
 * Two requests rather than one, split where the bound changes. A workflow or a
 * schedule can queue any number of runs, and over all five statuses a page of
 * the newest rows is the newest *queued* ones — so the run actually spending,
 * created before the queue was, is the one a cap cuts. This band used to be
 * cut in the browser out of the hundred newest rows of every status, and lost
 * exactly that run, with its Stop button, while the Fleet card still counted
 * it. `listRunsPage`'s tests pin the case.
 *
 * The queue half asks for the queue's own order, `order=queue`. Newest first,
 * a queue longer than the cap kept the runs that start last and dropped the
 * ones that start next; in the queue's order what the cap leaves out is its
 * tail, which moves into the band as the runs ahead of it start.
 */
const EXECUTING: readonly RunListItemDTO["status"][] = [
  "running",
  "paused",
  "waiting-for-stack",
];
const QUEUE: readonly RunListItemDTO["status"][] = ["queued", "waiting"];

/**
 * Rows each band asks for: the route's own ceiling, which it answers with as
 * the applied `limit`. What is past it is counted in `total` and said under
 * the band, never dropped without a word.
 */
const BAND_LIMIT = 200;

/**
 * What is spending now, then what will spend again on its own, then what has
 * not started. Creation order put a queued run above a running one, which is
 * backwards for a band whose job is "what needs attention".
 */
const ACTIVE_ORDER: Record<
  "running" | "paused" | "waiting-for-stack" | "queued" | "waiting",
  number
> = {
  running: 0,
  // The two parks rank together: each will spend again, once its wait ends.
  paused: 1,
  "waiting-for-stack": 1,
  queued: 2,
  // Last: it is not waiting on this machine for anything, it is waiting on
  // another run in this band.
  waiting: 3,
};

/**
 * Statuses the *bulk* pick-up offers, which is narrower than `reopenRun` accepts.
 *
 * `reopenRun` also takes `completed`, and rightly — the agent's judgement that
 * a task is finished is not the operator's. But `completed` is what a run that
 * used up its cycle cap is written as *and* what a run that reported DONE is
 * written as, so a fleet control that swept it in would restart every run that
 * worked. That is a per-run decision with a per-run prompt behind it
 * (`reopenPrompt`), so it keeps the button on its own page.
 *
 * `blocked` is absent for a different reason: it splits two ways and only one
 * is an ordinary pick-up, the other rejoining a chain at `waiting`. A bulk
 * control must not choose between them on somebody's behalf.
 *
 * Duplicated rather than imported from `orchestrator.ts`, which reaches
 * `node:fs` — and it is a different list, so importing would be wrong anyway.
 */
const REOPENABLE: ReadonlySet<RunListItemDTO["status"]> = new Set(["failed", "stopped"]);

const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * The instant dividing "finished in the last 24 hours" from "older", to the
 * minute.
 *
 * Quantised because it is read in two places that must agree — the
 * `settledAfter` the poll asks the route for, and the `settledBefore` the
 * older-runs fold does — and the fold re-requests whenever it moves. At millisecond
 * resolution that is a request per poll for an answer that cannot have changed;
 * pinned, the heading drifts on a tab left open overnight and eventually claims
 * a run finished in the last 24 hours that finished the day before. A minute is
 * the coarsest step nobody can see against a 24-hour window, and it bounds how
 * long a run can sit one bucket too high at 60 seconds — under the slack the
 * four-second poll already has.
 */
function bucketBoundary(at: number): number {
  return Math.floor((at - RECENT_WINDOW_MS) / 60_000) * 60_000;
}

/** One page of a list as the server applied it: its rows and what they are a slice of. */
type ListPage = Pick<RunListDTO, "runs" | "total" | "offset" | "limit">;

/** The two bands above the fold, each as the server counted it. */
interface Bands {
  active: RunListItemDTO[];
  activeTotal: number;
  /**
   * What the bands were narrowed to when they were read. Carried with the rows
   * rather than read off the URL, which moves a request ahead of them, so the
   * line describing a band always describes the rows under it.
   */
  narrowing: Narrowing;
  /** Runs spending now, for the Live button. */
  running: number;
  recent: ListPage;
}

const NO_BANDS: Bands = {
  active: [],
  activeTotal: 0,
  narrowing: { kind: "all" },
  running: 0,
  recent: { runs: [], total: 0, offset: 0, limit: BAND_LIMIT },
};

/** One band's request, at the route's ceiling rather than its default page. */
function bandRequest(params: Record<string, string>) {
  const query = new URLSearchParams({ ...params, limit: String(BAND_LIMIT) });
  return jsonRequest<RunListDTO>(`/api/runs?${query}`);
}

/**
 * The "In flight" band out of its two answers: what is spending now, then what
 * will spend again on its own, then what has not started.
 *
 * Deduplicated because the two are separate reads, so a run whose status moves
 * between them can be in both — or in neither, for one poll. One key twice in a
 * list is a React error; which copy survives does not matter, since the next
 * poll reads it once.
 */
function activeBand(executing: RunListDTO, queue: RunListDTO): RunListItemDTO[] {
  const byId = new Map<string, RunListItemDTO>();
  for (const r of [...executing.runs, ...queue.runs]) {
    if (!byId.has(r.id)) byId.set(r.id, r);
  }
  return [...byId.values()].sort(
    (a, b) =>
      ACTIVE_ORDER[a.status as keyof typeof ACTIVE_ORDER] -
      ACTIVE_ORDER[b.status as keyof typeof ACTIVE_ORDER],
  );
}

/** A status a run in flight can have, and so one `?status=` can narrow the band to. */
type ActiveStatus = keyof typeof ACTIVE_ORDER;

// `hasOwn` rather than `in`, which would take `?status=toString` for a status.
function isActiveStatus(status: string): status is ActiveStatus {
  return Object.hasOwn(ACTIVE_ORDER, status);
}

/** A status a finished run can have, and so one the older-runs fold can be set to. */
type SettledStatus = Exclude<Filter, "all">;

function isSettledStatus(status: string): status is SettledStatus {
  return FILTERS.some((option) => option.value !== "all" && option.value === status);
}

/**
 * What `?status=` asked for — the URL `/runs/live`'s counts link to, and the
 * dashboard's "waiting on you" line.
 *
 * A status is narrowed in the band or bands that can hold it and the other left
 * whole: a status in flight narrows "In flight", and a finished one narrows
 * "Finished in the last 24 hours" and sets the older-runs fold. Both, because
 * the dashboard's count of runs needing review spans the day and everything
 * before it, and its count of failed ones is the day alone, so a link that set
 * only the fold would miss every failed run it counted and some of the others.
 *
 * A value naming neither is refused rather than dropped, on the route's own
 * grounds for refusing one: answering "every run" to "show me the paused ones"
 * reads as the paused ones.
 */
type Narrowing =
  | { kind: "all" }
  | { kind: "only"; status: ActiveStatus }
  | { kind: "settled"; status: SettledStatus }
  | { kind: "refused"; asked: string };

function readNarrowing(asked: string | null): Narrowing {
  if (!asked) return { kind: "all" };
  if (isActiveStatus(asked)) return { kind: "only", status: asked };
  if (isSettledStatus(asked)) return { kind: "settled", status: asked };
  return { kind: "refused", asked };
}

/** The segment the older-runs fold starts on for a narrowing. */
function foldFilterOf(narrowing: Narrowing): Filter {
  return narrowing.kind === "settled" ? narrowing.status : "all";
}

/** A request the narrowing leaves nothing to ask: no rows, and none counted. */
function unasked(): Promise<JsonResult<RunListDTO>> {
  return Promise.resolve({
    ok: true,
    data: { runs: [], lastBootReconcile: null, total: 0, offset: 0, limit: BAND_LIMIT },
  });
}

/**
 * The two requests "In flight" is filled from, narrowed in the query for
 * `EXECUTING`'s reason: a status picked out of their answers would be picked
 * out of a capped page rather than the table.
 *
 * A half the narrowing leaves nothing in is not asked at all, because an empty
 * `status` is no filter to the route and would answer with every run there is.
 */
function inFlightRequests(narrowing: Narrowing) {
  const keep = (statuses: readonly RunListItemDTO["status"][]) =>
    statuses.filter(
      (s) =>
        narrowing.kind === "all" ||
        narrowing.kind === "settled" ||
        (narrowing.kind === "only" && s === narrowing.status),
    );
  const executing = keep(EXECUTING);
  const queue = keep(QUEUE);
  return [
    executing.length > 0 ? bandRequest({ status: executing.join(",") }) : unasked(),
    queue.length > 0
      ? bandRequest({ status: queue.join(","), order: "queue" })
      : unasked(),
  ];
}

/**
 * How many runs are spending, for the Live button, while "In flight" is
 * narrowed and so may not hold them. Only `total` is read, so one row is asked.
 */
function runningCount() {
  return jsonRequest<RunListDTO>("/api/runs?status=running&limit=1");
}

/**
 * The line saying a band is narrowed, and the way back to all of it.
 *
 * Without it a band narrowed by a link from `/runs/live` reads as the whole
 * fleet: "In flight 2" over two paused runs says nothing is running. Drawn
 * under the heading of the band the narrowing reached, so a finished status
 * does not put a line about runs in flight over the runs that are.
 */
function NarrowingNote({
  narrowing,
  band,
}: {
  narrowing: Narrowing;
  band: "in-flight" | "finished";
}) {
  if (narrowing.kind === "all") return null;
  if (band !== (narrowing.kind === "settled" ? "finished" : "in-flight")) return null;
  const showAll = (
    <Link href="/runs" className="max-md:inline-flex max-md:min-h-11 max-md:items-center">
      Show all
    </Link>
  );
  if (narrowing.kind === "refused") {
    return (
      <Notice tone="warn">
        “{narrowing.asked}” is not a status this page narrows to. {showAll}
      </Notice>
    );
  }
  return (
    <p className="mb-3 text-sm text-ink-muted">
      Showing {STATUS_LABEL[narrowing.status]} runs only · {showAll}
    </p>
  );
}

/**
 * What "In flight" holds when it holds less than the server counted.
 *
 * A band that silently stops at its cap is the failure this page's bands were
 * split into their own queries to end, so the count comes with the rows. The
 * count and nothing about which rows, because two queries with two orders fill
 * this band: what is past the cap is the queue's tail, while the running run
 * created before all of it is shown.
 *
 * A count rather than a pager, unlike the recent band's: the tail is the part
 * of the queue that starts last, and it arrives here as the head drains.
 * Every run that settled in the last day is equally an answer, and a count
 * alone would leave the ones past the cap on no part of the page.
 */
function BandCap({ shown, total }: { shown: number; total: number }) {
  if (total <= shown) return null;
  return (
    <p className="mt-2 text-sm tabular-nums text-ink-muted">
      Showing {shown} of {total}.
    </p>
  );
}

/**
 * Where a page sits in what the server counted, and the way to the rest.
 *
 * Driven by the page the server answered with rather than by the offset asked
 * for: the route clamps an offset past the end, so that is the only figure that
 * says which rows are on screen.
 */
function PageControls({
  page,
  busy = false,
  onPage,
}: {
  page: ListPage;
  busy?: boolean;
  onPage: (offset: number) => void;
}) {
  return (
    <div className="mt-3 flex flex-wrap items-center gap-3">
      <span className="text-sm tabular-nums text-ink-muted">
        {page.offset + 1}–{page.offset + page.runs.length} of {page.total}
      </span>
      <ButtonRow className="ml-auto">
        <Button
          variant="secondary"
          disabled={busy || page.offset === 0}
          onClick={() => onPage(Math.max(0, page.offset - page.limit))}
        >
          Previous
        </Button>
        <Button
          variant="secondary"
          disabled={busy || page.offset + page.limit >= page.total}
          onClick={() => onPage(page.offset + page.limit)}
        >
          Next
        </Button>
      </ButtonRow>
    </div>
  );
}

/**
 * How the fold below narrows the history, and every value but `all` is a
 * `status` on the wire.
 *
 * These used to be a filter over the rows that had already arrived, which meant
 * "Failed" showed the failed runs among the hundred newest — the same shape of
 * answer as the question asked, and wrong. The server does it now, so the fold
 * pages the whole table.
 */
type Filter = "all" | "completed" | "needs-review" | "stopped" | "failed" | "blocked";

const FILTERS: readonly SegmentedOption<Filter>[] = [
  { value: "all", label: "All" },
  { value: "completed", label: "Completed" },
  // The segment is what makes this ending findable. `EXECUTING` and `QUEUE`
  // correctly do not hold it, so the run drops into the history table already —
  // but without a segment of its own the one state whose entire content is "a
  // person should look at this" is reachable only under "All".
  { value: "needs-review", label: "Needs review" },
  { value: "stopped", label: "Stopped" },
  { value: "failed", label: "Failed" },
  { value: "blocked", label: "Blocked" },
];

/**
 * What a queued run is waiting on, in one clause.
 *
 * Off `queueBlocker` rather than off `queuePosition`, which counts runs
 * overlapping this one's folder and is therefore 0 for a run the concurrency
 * cap is holding — this line said "next up — starts when the folder frees" to
 * every one of those, with the folder free and nothing ahead of it.
 *
 * The fallback is the folder sentence, which is what this said for every run
 * before the blocker existed: a payload without one is a route that did not
 * walk the queue, not an install without a cap.
 */
function queuedDetail(run: RunListItemDTO): string {
  const blocker = run.queueBlocker;
  if (blocker?.kind === "paused") return "new work is held";
  if (blocker?.kind === "cap") {
    return `waiting for a slot — ${blocker.running} of ${blocker.cap} running`;
  }
  if (blocker?.kind === "localCap") {
    return `waiting for the local model — ${blocker.running} of ${blocker.cap} running`;
  }
  const ahead = blocker?.kind === "folder" ? blocker.ahead : (run.queuePosition ?? 0);
  return ahead === 0
    ? "next up — starts when the folder frees"
    : `${ahead} run${ahead === 1 ? "" : "s"} ahead`;
}

/**
 * What a run that is not working is waiting *on*, or null.
 *
 * Deliberately silent for `running`: that state's detail is the work cycle it
 * has open, and `fmtCycleInFlight` is the only thing allowed to say it — in its
 * own column, in its own words. Two places describing a running run is how one
 * of them ends up added to the count beside it.
 *
 * `exact` is the precise instant behind a relative phrase, for the `title`.
 */
function waitingDetail(
  run: RunListItemDTO,
  now: number,
): { text: string; exact?: string } | null {
  if (run.status === "waiting") {
    // Always a sentence, even if the list somehow came back empty: a blank line
    // on the one status whose whole meaning is "waiting for something" would
    // read as a run that is waiting for nothing.
    return { text: fmtWaitingFor(run.dependsOn) ?? "waiting for another run" };
  }
  if (run.status === "queued") {
    return { text: queuedDetail(run) };
  }
  if (run.status === "paused") {
    return run.resume_at
      ? {
          text: `tries again ${fmtRelative(run.resume_at, now)}`,
          exact: new Date(run.resume_at).toLocaleString(),
        }
      : { text: "waiting for the 5-hour window" };
  }
  if (run.status === "waiting-for-stack") {
    // No clock: nothing on this side moves it, only an answer from the operator.
    return { text: "waiting for you to install or decline a stack" };
  }
  return null;
}

function SkeletonBar({ className = "" }: { className?: string }) {
  // No pulse: a loop would be the only motion on a page that is otherwise
  // still, and it says nothing the layout is not already saying.
  return <div className={`h-3 rounded-pill bg-line ${className}`} />;
}

/**
 * What an empty band says when the reason it is empty is that nothing was read.
 * "Nothing is running" is a claim about the machine, and making it off the back
 * of a failed request is the same lie the poll-failure notice exists to stop.
 */
function Unread() {
  return (
    <Empty>
      <span className="text-ink-muted">Nothing could be read from the server.</span>
    </Empty>
  );
}

/**
 * A review's outcome as the Review column words it, and as the line under the
 * status words it where there is no column. The line names the review because
 * "approved" under "Completed" would read as the run's own ending.
 *
 * The words are the branches page's, without its "local ·": this column is
 * only ever filled for a local run. They are the latest review's word about
 * the commit it was shown. Whether the branch has moved since is the branches
 * page's to say, which asks git (`ReviewOutcomeDTO`).
 */
const REVIEW_OUTCOME: Record<ReviewOutcomeDTO, { tone: BadgeTone; label: string; line: string }> = {
  approved: { tone: "ok", label: "approved", line: "review approved" },
  rejected: { tone: "danger", label: "rejected", line: "review rejected" },
  escalated: { tone: "warn", label: "escalated", line: "review escalated" },
  reviewing: { tone: "accent", label: "reviewing", line: "reviewing" },
  unreviewed: { tone: "warn", label: "not reviewed", line: "not reviewed" },
  failed: { tone: "warn", label: "review failed", line: "review failed" },
  "no-verdict": { tone: "warn", label: "no verdict", line: "review gave no verdict" },
};

/**
 * A row's background, one entry per kind so no two classes set it at once.
 *
 * A nested fix round is drawn on the window's own background rather than the
 * card's, so a chain reads as one run with its rounds sunk under it and the
 * next run starts where the card's colour comes back. A hairline per row and a
 * rule inside the Run cell were all it had before, and four rows of one branch
 * then read as four runs. The row in flight keeps the selection wash over that:
 * it is the one the operator is waiting on.
 */
const ROW_WASH = {
  busy: "bg-selection focus-within:bg-inset",
  round: "bg-canvas focus-within:bg-inset",
  run: "focus-within:bg-inset",
} as const satisfies Record<string, string>;

/**
 * A fix round drawn under the run it fixes, named by its round and not by its
 * task. A round's prompt is the original's with the review appended, so its
 * task line read the same as the row above it, and a branch three rounds in
 * was four rows of one task.
 *
 * Regular weight where a task is medium, so the eye running down the column
 * stops on the runs and passes over their rounds; the row's own background
 * (`ROW_WASH`) is what marks it a round, and the elbow says which row it
 * belongs to. The link keeps the task link's 44px target below the
 * breakpoint, for the reason given there.
 */
function NestedRoundTitle({ id, round }: { id: string; round: number }) {
  return (
    <Link
      href={`/runs/${id}`}
      className="block text-ink hover:text-accent max-md:-my-3 max-md:py-3"
    >
      {/* Drawn rather than typed: `↳` sets at about half the x-height in
          the UI face and was too small to read as a branch at all. */}
      <span
        aria-hidden="true"
        className="mr-2 mb-1 inline-block h-2.5 w-2.5 border-b-[1.5px] border-l-[1.5px] border-ink-faint"
      />
      Fix round {round}
    </Link>
  );
}

/**
 * A fix round whose original is not in the list above it — in another band,
 * on another page, or gone — and so the way to it. A round in flight is always
 * one of these: Send back starts it only once the run it carries on has ended.
 *
 * The id takes a 44px target the way the task link does, padding handed back
 * by an equal negative margin: `min-h-11` instead opened a 44px line under
 * the folder, and `py-3` on this 12px line came to 41px, both measured at
 * 390px.
 */
function FixRoundOf({ chain }: { chain: FixChainDTO }) {
  // A badge rather than a muted line, because this row leads its group and so
  // does not get a nested round's background: the chip is the only thing
  // telling this task line from a first attempt's.
  return (
    <div className="mt-1 text-xs text-ink-muted">
      <Badge>fix round {chain.round}</Badge> of run{" "}
      <Link
        href={`/runs/${chain.rootId}`}
        className="mono max-md:inline-block max-md:-my-3.5 max-md:py-3.5"
      >
        {chain.rootId.slice(0, 8)}
      </Link>
    </div>
  );
}

/**
 * Which set of columns a list draws.
 *
 * `active` carries the two facts only a live run has — what it is waiting on,
 * and the work cycle it has open — and the controls that act on it. `history`
 * carries what it ended up costing. A column that would be a dash in every row
 * is not drawn, which is why this is two shapes rather than one with holes.
 */
type ListKind = "active" | "history";

/**
 * Placeholder rows in the real grid, so the first poll lands into a list that
 * is already the right shape. The alternative — an empty state until data
 * arrives — told the operator "no runs finished in the last 24 hours" before
 * anything had been read, then replaced it with a table.
 */
function SkeletonRows() {
  return (
    <>
      {["a", "b", "c"].map((key) => (
        // Eight cells, which is what both shapes have: a placeholder row one
        // cell short of its header is a column that jumps sideways when the
        // poll answers, which is the thing this exists to prevent.
        <Tr key={key}>
          <Td aria-hidden="true">
            <SkeletonBar className="w-16" />
          </Td>
          {/* The same `w-full max-w-0` the task cell carries, so the column
              edges do not move when the poll answers — and the same release of
              it below the breakpoint, where a zero max-width is a zero-width
              block rather than the column that gives. */}
          <Td aria-hidden="true" className="w-full max-w-0 max-md:max-w-none">
            <SkeletonBar className="w-[58%]" />
            <SkeletonBar className="mt-3 w-[30%]" />
          </Td>
          {/* Hidden where the Review column is. */}
          <Td aria-hidden="true" className="md:max-lg:hidden">
            <SkeletonBar className="w-16" />
          </Td>
          <Td aria-hidden="true">
            <SkeletonBar className="ml-auto w-9" />
          </Td>
          <Td aria-hidden="true">
            <SkeletonBar className="ml-auto w-16" />
          </Td>
          <Td aria-hidden="true">
            <SkeletonBar className="ml-auto w-10" />
          </Td>
          <Td aria-hidden="true">
            <SkeletonBar className="ml-auto w-12" />
          </Td>
          <Td aria-hidden="true">
            <SkeletonBar className="ml-auto w-16" />
          </Td>
        </Tr>
      ))}
    </>
  );
}

/**
 * The list view.
 *
 * Column order is the order the question is asked: how is it, what is it, then
 * the figures that get compared between rows. Every width but the task's is
 * fixed and every value in those columns is nowrap, so a four-second poll
 * cannot move a column edge — the task column absorbs the slack instead.
 */
function RunList({
  runs,
  kind,
  caption,
  now,
  loading = false,
  busyId = null,
  onStop,
  onResume,
}: {
  runs: RunListItemDTO[];
  kind: ListKind;
  caption: string;
  now: number;
  loading?: boolean;
  busyId?: string | null;
  onStop?: (id: string) => void;
  onResume?: (id: string) => void;
}) {
  // Not a scroll container, which is what `plain` is: the scrollport is the
  // content pane instead, so the header pins under the toolbar as the page
  // scrolls. That cost the page a horizontal scrollbar on a window narrower
  // than this app's own sidebar plus about 640px, which is every phone, and
  // `Table`'s `stack` is what answers it rather than a wrapper — below `md`
  // there are no columns to be too wide for, the pinned header goes with them,
  // and the scrollport is still the pane.
  return (
    <ListView box="plain">
      <Table stack>
        <caption className="sr-only">{caption}</caption>
        <THead>
          {/* These are `w-[…]` and not `min-w-[…]`, and that is the opposite
              of every other table in the app — `/branches`, `/agents` and both
              workflow surfaces all state floors. It is deliberate, it is the
              one place the difference matters, and it was measured rather than
              argued.

              Auto table layout hands a `width` back to whichever column asked
              for `width: 100%` — the Run column, which is what makes it the one
              that gives — so none of these figures is what the browser draws:
              Status renders 84px against the 150 written here, Cycles 59
              against 88, Spent 56 against 92. A `min-width` *would* be honoured,
              and on a wrapped table that is the right answer. Not here. This
              list is the app's one table outside `TableWrap` (`box="plain"`
              above), because an `overflow-x-auto` would pin the sticky header
              to a box that never scrolls — so a floor under these columns is a
              floor under the *pane*. Measured: with floors the table stops
              shrinking at 594px and the pane scrolls sideways from ~615px down,
              which covers every window from 768px (where the table is still
              flat) to about 880. With plain widths it keeps collapsing to
              468px and the pane never scrolls at all.

              conventions.md ranks those two costs and this is the losing side
              of it: "a table must not be the reason the pane scrolls
              sideways". What it cost was that a long status wrapped — "next up
              — starts when the folder frees" came out one word per line, seven
              of them, in a Status column drawn 62px however wide the window
              got.

              `lg:min-w-[150px]` below buys that back. A floor here is only
              unaffordable where the table is already at its tightest, and `lg`
              is where it stops being. Measured 2026-09-14 against the
              standalone bundle with three runs (one running, two queued), the
              floor forced on at each width: that sentence sets 203px on one
              line and the floor takes it to two lines everywhere. At 768px it
              pushes the pane 27px sideways, which is the rule above; from
              800px up nothing scrolls, but the width comes out of the Run
              column, which collapses to 40px at 800 and 105px at 880 — a run's
              own task line truncated to nothing to spare its status three
              lines is the worse trade, and that is why this is `lg` and not a
              media query at 800. At 1024px the Run column still has 249px with
              the floor on, and 505px at 1280.

              The other three columns still get no floor: what makes this one
              affordable is the breakpoint, not the number. */}
          <tr>
            <Th scope="col" className={`w-[150px] lg:min-w-[150px] ${STICKY_HEAD}`}>
              Status
            </Th>
            <Th scope="col" className={`w-full ${STICKY_HEAD}`}>
              Run
            </Th>
            {/* From `lg` only, for the reason the Status floor above is: the
                flat table has about 14px to spare at 768px (468px of columns
                in a pane of about 482), so any eighth column there is the pane
                scrolling sideways. Between `md` and `lg` the same words are
                a line under the status, which wraps and costs no width; below
                `md` the row is a block and the cell is back. */}
            <Th scope="col" className={`w-[120px] max-lg:hidden ${STICKY_HEAD}`}>
              Review
            </Th>
            <Th scope="col" num className={`w-[88px] ${STICKY_HEAD}`}>
              Cycles
            </Th>
            {kind === "active" ? (
              <Th scope="col" className={`w-[150px] ${STICKY_HEAD}`}>
                In flight
              </Th>
            ) : (
              <Th scope="col" num className={`w-[88px] ${STICKY_HEAD}`}>
                Tokens
              </Th>
            )}
            <Th scope="col" num className={`w-[92px] ${STICKY_HEAD}`}>
              Spent
            </Th>
            {kind === "history" && (
              <Th scope="col" num className={`w-[128px] ${STICKY_HEAD}`}>
                Finished
              </Th>
            )}
            {kind === "active" && (
              <Th scope="col" className={STICKY_HEAD}>
                <span className="sr-only">Controls</span>
              </Th>
            )}
          </tr>
        </THead>
        <TBody>
          {loading ? (
            <SkeletonRows />
          ) : (
            // Each fix round under the run it fixes, over this list's rows only:
            // a band's `total` and its pager count runs, and every run is
            // still a row of its own.
            groupFixRounds(runs).map(({ run: r, nested }) => {
              const detail = kind === "active" ? waitingDetail(r, now) : null;
              const granted = grantedCycles(r);
              // What the token limit counts, as the run's own page shows it.
              const tokens = runTokenFigures(r);
              const outcome = r.localReview?.outcome;
              const reviewOutcome = outcome ? REVIEW_OUTCOME[outcome] : null;
              return (
                <Tr
                  key={r.id}
                  // The row whose action is in flight is the nearest thing this
                  // list has to a selection, and it is the one row the operator
                  // is waiting on. `focus-within` is the keyboard's half of the
                  // hover tint `Tr` already carries — a separate variant, so
                  // neither of them is setting a background the other also sets.
                  className={
                    ROW_WASH[busyId === r.id ? "busy" : nested ? "round" : "run"]
                  }
                >
                  <Td className="align-top">
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusMark status={r.status} />
                      <span className="text-ink">{STATUS_LABEL[r.status]}</span>
                      {/* Beside the status rather than replacing it: this run
                          ended however it ended, and being held back from the
                          bulk pick-ups is a separate fact about it. Without the
                          chip the only sign is a Fleet count one row lower that
                          quietly does not include it. */}
                      {r.set_aside_at && <Badge>set aside</Badge>}
                    </div>
                    {detail && (
                      <div
                        className="mt-0.5 text-xs text-ink-muted"
                        title={detail.exact}
                      >
                        {detail.text}
                      </div>
                    )}
                    {/* How it ended, under the status that cannot say: a
                        `completed` run that reported the task done and one
                        that ran out of work cycles are the same word above. */}
                    {kind === "history" && (
                      <div className="mt-0.5 text-xs text-ink-muted">
                        {endingLabel(r.ending_code) ?? "ending unknown"}
                      </div>
                    )}
                    {/* The Review column's words, where it is not drawn. */}
                    {reviewOutcome && (
                      <div className="mt-0.5 hidden text-xs text-ink-muted md:max-lg:block">
                        {reviewOutcome.line}
                      </div>
                    )}
                  </Td>
                  {/* `w-full max-w-0` is what makes this the column that gives.
                      A truncating line is `white-space: nowrap`, so its
                      min-content width is the whole sentence — capped at 56ch,
                      that made the table 916px wide however narrow the window
                      got, and the pane scrolled sideways into empty canvas
                      beside cards that had stopped at its own edge. Zero as the
                      cell's *max* content contribution and 100% as its
                      preference leaves the fixed columns their widths and hands
                      this one whatever is left, which is what the ellipsis was
                      for.

                      Released below the breakpoint, and it has to be: there are
                      no columns to give to there, so a zero max-width is simply
                      a block of zero width with the task overflowing out of it.
                      The truncation still holds the line to the pane. */}
                  <Td className="w-full max-w-0 align-top max-md:max-w-none">
                    {nested && r.fixChain ? (
                      <NestedRoundTitle id={r.id} round={r.fixChain.round} />
                    ) : (
                      <>
                        {/* The task is what tells two runs in the same project
                            apart, so it leads and the folder hangs under it. Both
                            truncate; both keep the whole value in `title`. 56ch is
                            an upper bound on a wide window, never a floor.

                            Below the breakpoint this line is the only way into the
                            run — the row stacks and nothing else in it is
                            clickable — and one line of text is a 20px target. The
                            padding takes it to 44px and the equal negative margin
                            hands the space straight back, so the folder still sits
                            where it did: the hit area grows, the layout does not.
                            A taller box instead would have opened a gap under
                            every task in the list. Nothing it now overlaps is
                            interactive, so the larger target cannot be mis-hit
                            against anything. */}
                        <Link
                          href={`/runs/${r.id}`}
                          className="block max-w-[56ch] truncate font-medium text-ink hover:text-accent max-md:-my-3 max-md:py-3"
                          title={r.prompt}
                        >
                          {r.prompt}
                        </Link>
                        {/* One tone rather than two: the mount used to be drawn
                            in `ink-faint`, which is 3.4:1 on the card surface in
                            light mode, and this is a line a person reads rather
                            than a rule they glance past. */}
                        <div
                          className="mono mt-0.5 max-w-[56ch] truncate text-ink-muted"
                          title={r.work_dir ?? r.folder}
                        >
                          {folderLabel(r)}
                        </div>
                        {r.fixChain && <FixRoundOf chain={r.fixChain} />}
                      </>
                    )}
                  </Td>
                  {/* A dash for every run that is not local, and for a local
                      run that has not ended: neither has been reviewed and
                      neither is owed one yet. A fix round's number is not
                      here: the Run column says it, at every width. */}
                  <Td label="Review" className="align-top md:max-lg:hidden">
                    {reviewOutcome ? (
                      <Badge tone={reviewOutcome.tone}>{reviewOutcome.label}</Badge>
                    ) : (
                      <span className="text-ink-muted">—</span>
                    )}
                  </Td>
                  {/* The head carried a `title` saying "work cycles that
                      finished, against the run's cap", which is banned twice
                      over: a hover has no touch equivalent, and this table
                      stacks — below the breakpoint the head is not rendered at
                      all, so on a phone that sentence did not exist. It is
                      gone rather than relocated, because nothing was lost. The
                      figure is `n/m`, which reads as "n of m" without help,
                      and the half the title was really distinguishing —
                      finished against still running — is the `In flight`
                      column standing next to it on the only list where a run
                      can be in flight. */}
                  <Td
                    num
                    label="Cycles"
                    className="whitespace-nowrap align-top text-ink-muted"
                  >
                    {fmtCycles(r.iterations, r.max_iterations + granted)}
                    {granted > 0 && (
                      <div className="text-xs">includes {granted} granted</div>
                    )}
                  </Td>
                  {kind === "active" ? (
                    // Its own column, never folded into the count beside it:
                    // `fmtCycles` counts cycles that *finished*, so a run reads
                    // 0/2 for the whole of its first one — which is exactly what
                    // a run that was marked running and never started reads.
                    // `fmtCycleInFlight` is the only decider, wording included,
                    // and it refuses the column on any status but running. The
                    // stacked label is the same word the column head uses, for
                    // the same reason: two names for this one would be two
                    // descriptions of a running run, which is what the split
                    // from the count beside it exists to prevent.
                    <Td
                      label="In flight"
                      className="whitespace-nowrap align-top text-xs text-ink-muted"
                    >
                      {fmtCycleInFlight(r) ?? "—"}
                    </Td>
                  ) : (
                    <Td
                      num
                      label="Tokens"
                      className="whitespace-nowrap align-top text-ink-muted"
                    >
                      {fmtTokens(tokens.counted)}
                      {tokens.banked > 0 && (
                        <div className="text-xs">
                          includes {fmtTokens(tokens.banked)} from session log
                        </div>
                      )}
                    </Td>
                  )}
                  {/* A dash for a provider that reports no money: the column is
                      `0` for a Codex run because nothing ever added to it, and
                      `$0.00` down a list of runs is a measurement claim nobody
                      made. The run's own page says which provider and why; here
                      there is no room for that, so it says only "not a figure".
                      A local run's spend is its tokens, the operator's call: the
                      model costs nothing per token, so tokens are what it used. */}
                  <Td num label="Spent" className="whitespace-nowrap align-top">
                    {providerReportsSpend(r.provider)
                      ? fmtUSD(r.spent_usd)
                      : r.provider === "local"
                        ? `${fmtTokens(r.spent_tokens)} tok`
                        : "—"}
                  </Td>
                  {kind === "history" && (
                    <Td
                      num
                      label="Finished"
                      className="whitespace-nowrap align-top text-ink-muted"
                    >
                      {fmtDateTime(r.finished_at ?? r.started_at ?? r.created_at)}
                    </Td>
                  )}
                  {kind === "active" && (
                    <Td className="whitespace-nowrap align-top">
                      <div className="flex items-center justify-end gap-1.5">
                        {r.status === "paused" && onResume && (
                          <Button
                            variant="secondary"
                            size="compact"
                            disabled={busyId === r.id}
                            onClick={() => onResume(r.id)}
                          >
                            Try now
                          </Button>
                        )}
                        {onStop && (
                          <Button
                            variant="ghost"
                            size="compact"
                            disabled={busyId === r.id}
                            onClick={() => onStop(r.id)}
                            className="text-danger hover:bg-inset hover:text-danger"
                          >
                            Stop
                          </Button>
                        )}
                      </div>
                    </Td>
                  )}
                </Tr>
              );
            })
          )}
        </TBody>
      </Table>
    </ListView>
  );
}

/**
 * `useSearchParams` rather than the `window.location.search` that `/runs/new`
 * and `/knowledge` read, because this page's parameter changes under it: Show
 * all, or the sidebar's Runs, is a navigation to the same route, which keeps
 * the page mounted and would leave a one-off reading narrowed.
 *
 * The Suspense boundary is what `next build` demands of a client page reading
 * it once that page is prerendered. The root layout's `force-dynamic` means
 * none is today, and the build was measured to pass without the boundary; it
 * stays so that dropping that line cannot fail the build here.
 */
export default function RunsPage() {
  return (
    <Suspense>
      <RunsView />
    </Suspense>
  );
}

function RunsView() {
  const askedStatus = useSearchParams().get("status");
  const [bands, setBands] = useState<Bands>(NO_BANDS);
  // The recent band's page. The ref is what the poll checks its answer
  // against, so a request already out when Next was pressed cannot land after
  // the one it replaced and put the page just left back on screen.
  const [recentOffset, setRecentOffset] = useState(0);
  const recentAsked = useRef(0);
  // The same check for the narrowing, which changes by navigation rather than
  // by a press here. Declared above the poll's effect so it moves first.
  const statusAsked = useRef(askedStatus);
  useEffect(() => {
    statusAsked.current = askedStatus;
  }, [askedStatus]);
  const [boot, setBoot] = useState<BootReconcileDTO | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);

  // What the fold at the bottom is asking the server for. Held here rather than
  // read back off the answer so pressing Next twice in a row is two pages
  // forward and not two requests for the same one — the branches page's own
  // note, and the same reason its offset lives beside its repository.
  const [filter, setFilter] = useState<Filter>(() =>
    foldFilterOf(readNarrowing(askedStatus)),
  );
  const [query, setQuery] = useState("");
  const [settledQuery, setSettledQuery] = useState("");
  const [offset, setOffset] = useState(0);
  // The fold follows the URL when the URL moves under the mounted page — Show
  // all, or the sidebar's Runs — for `statusAsked`'s reason, and it is adjusted
  // here in the render that saw the change rather than in an effect, which
  // would draw one frame of the old segment and fire a request for it first.
  // Not on every render: a press on the segmented control must outlast one.
  const [filterAskedFor, setFilterAskedFor] = useState(askedStatus);
  if (filterAskedFor !== askedStatus) {
    setFilterAskedFor(askedStatus);
    setFilter(foldFilterOf(readNarrowing(askedStatus)));
    setOffset(0);
  }
  const [history, setHistory] = useState<RunListDTO | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  /** Which history request is allowed to write; see `loadHistory`. */
  const historyRequest = useRef(0);
  /** Which bands request is allowed to write; see `loadRuns`. */
  const runsRequest = useRef(0);

  /**
   * The instant that divides "finished in the last 24 hours" from "older".
   *
   * One value, sent by both sides, which is the whole point: the poll asks the
   * route for the runs that settled at or after it and the fold for the ones
   * from *before* it, which the route files on either side of one comparison.
   * Two clocks a few seconds apart would leave a run sitting on the boundary in
   * neither list — on this page a run that has simply vanished — or in both.
   * Advanced by the poll and quantised by `bucketBoundary`, so the fold reloads
   * when it steps rather than on every poll.
   */
  const [boundary, setBoundary] = useState(() => bucketBoundary(Date.now()));
  // Ticked into state rather than read during render: paused runs show a live
  // countdown, and a Date.now() in the render body differs between the server
  // pass and hydration.
  //
  // Three clocks, because three different things ask the time here and only one
  // of them counts down. `now` is the countdown's, and it runs only while a run
  // is actually waiting on one — see `counting` below. `readAt` is the instant
  // the list on screen was read, and it is what the restart notice's relative
  // phrase measures its age against: that answer cannot change without the rows
  // changing, so it moves once per poll rather than sixty times a minute.
  // `boundary` above is the third and is the one shared with the server.
  const [now, setNow] = useState(() => Date.now());
  const [readAt, setReadAt] = useState(() => Date.now());

  /**
   * A failed poll has to say so. This used to drop every non-ok answer on the
   * floor and had no `catch` at all, so a signed-out session or a restarting
   * container left the last good list frozen on screen, indefinitely, looking
   * exactly like a quiet afternoon — and the rejection from the interval was an
   * unhandled one that nothing on the page reacted to.
   */
  const loadRuns = useCallback(async () => {
    // The bucket boundary rides the poll rather than a clock of its own, and
    // steps once a minute: React discards an identical number, so the fourteen
    // polls in between are not fourteen reloads of the fold below. Read before
    // the requests, so the one the recent band is asked with is the one the
    // fold is then handed.
    const cut = bucketBoundary(Date.now());
    const narrowing = readNarrowing(askedStatus);
    // Whether "In flight" holds every run in flight, which is when its own rows
    // count the running ones and no request of their own is needed.
    const inFlightWhole = narrowing.kind === "all" || narrowing.kind === "settled";
    // Only the newest request may write, for `loadHistory`'s reason: `reload`
    // asks beside the poll's own request, so an answer read before a press can
    // land after the one read since it and put the run back as it was.
    const ticket = ++runsRequest.current;
    // Each band in its own query, per `EXECUTING`: narrowed by the route over
    // every row, never cut here out of a page that was capped before it arrived.
    try {
      const answers = await Promise.all([
        ...inFlightRequests(narrowing),
        bandRequest({
          settledAfter: String(cut),
          ...(narrowing.kind === "settled" ? { status: narrowing.status } : {}),
          ...(recentOffset > 0 ? { offset: String(recentOffset) } : {}),
        }),
        inFlightWhole ? unasked() : runningCount(),
      ]);
      if (ticket !== runsRequest.current) return;
      // Dropped whole rather than in part: the request carrying the new
      // offset is already out, and it reads the other two bands as well.
      if (recentOffset !== recentAsked.current) return;
      if (askedStatus !== statusAsked.current) return;
      const pages: RunListDTO[] = [];
      for (const answer of answers) {
        if (!answer.ok) {
          setPollError(pollFailureMessage(answer.status, answer.error));
          return;
        }
        if (!Array.isArray(answer.data.runs)) {
          setPollError(pollFailureMessage(200, "no runs in the response"));
          return;
        }
        pages.push(answer.data);
      }
      const [executing, queue, settled, counted] = pages;
      const active = activeBand(executing, queue);
      setBands({
        active,
        activeTotal: executing.total + queue.total,
        narrowing,
        // Unnarrowed, off the band itself rather than a request of its own: it
        // is capped at `BAND_LIMIT` rows, which no install's concurrency
        // ceiling comes near, and `running` sorts first in it.
        running: inFlightWhole
          ? active.filter((r) => r.status === "running").length
          : counted.total,
        recent: settled,
      });
      // Off the recent band, the one request every narrowing makes; each
      // answer carries the same reading.
      setBoot(settled.lastBootReconcile ?? null);
      setReadAt(Date.now());
      setBoundary(cut);
      setPollError(null);
    } finally {
      setLoaded(true);
    }
  }, [recentOffset, askedStatus]);

  function pageRecent(next: number) {
    recentAsked.current = next;
    setRecentOffset(next);
  }

  useEffect(() => startPoll(loadRuns, 4000), [loadRuns]);

  /**
   * The fold's own page of history, filtered and paged by the server.
   *
   * A request of its own rather than a slice of the poll's, because the two ask
   * different questions of the same table. The poll above is "what is happening
   * now": what is in flight and what settled since the boundary, every four
   * seconds, and it is what the two sections above are drawn from. This is
   * "what happened": one page of the runs that settled before the boundary,
   * narrowed by whatever the fold's own controls say, over every row there is
   * rather than over the newest hundred.
   *
   * Not on the four-second poll. A run that settled more than a day ago does not
   * move on its own, so this reloads on what actually changes it: one of the
   * fold's own controls, the boundary stepping to the next minute, or an
   * operator picking a run up through `reload` below.
   */
  const loadHistory = useCallback(async () => {
    // Only the newest request may write. The search settles into one request
    // and each press of Next fires another, so two can be in flight at once —
    // and a slow earlier answer landing last would put a page nobody asked for
    // on screen, with the controls above it describing a different one and
    // nothing saying so.
    const ticket = ++historyRequest.current;
    setHistoryLoading(true);
    // The same value the bucket pass below cuts on, never a second reading of
    // the clock. See `boundary`.
    const params = new URLSearchParams({ settledBefore: String(boundary) });
    if (filter !== "all") params.set("status", filter);
    if (settledQuery) params.set("q", settledQuery);
    if (offset > 0) params.set("offset", String(offset));

    const res = await jsonRequest<RunListDTO>(`/api/runs?${params}`);
    if (ticket !== historyRequest.current) return;
    setHistoryLoading(false);
    if (!res.ok) {
      setHistoryError(pollFailureMessage(res.status, res.error));
      return;
    }
    setHistory(res.data);
    setHistoryError(null);
  }, [filter, settledQuery, offset, boundary]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  // A keystroke is not a request: the box is read 250ms after the last one, the
  // figure the vault's own search box settles on. The offset goes with it,
  // because keeping a page-three offset across a narrower search answers it with
  // an empty page, which reads as "nothing matches".
  useEffect(() => {
    const timer = setTimeout(() => {
      setSettledQuery(query.trim());
      setOffset(0);
    }, 250);
    return () => clearTimeout(timer);
  }, [query]);

  /** Both lists, after something on the page changed a run. */
  const reload = useCallback(async () => {
    await Promise.all([loadRuns(), loadHistory()]);
  }, [loadRuns, loadHistory]);

  /**
   * Whether anything on the page is actually counting down.
   *
   * `waitingDetail` is the only reader of a second-resolution clock here, and
   * only on its paused branch — everything else measures an age against
   * `readAt`. Ungated, the tick rebuilt the buckets and reconciled up to a
   * hundred rows sixty times a minute on a page whose figures had not moved
   * since the last four-second poll.
   */
  const counting = useMemo(
    () => bands.active.some((r) => r.status === "paused" && r.resume_at),
    [bands],
  );

  useEffect(() => {
    if (!counting) return;
    // Seeded on the way in: `now` is frozen while nothing counts down, so by the
    // time a run parks it can be hours stale, and waiting a second to correct it
    // would put a wrong countdown on screen first.
    setNow(Date.now());
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(clock);
  }, [counting]);

  /**
   * Whether the fold is narrowed, which is what tells an empty one apart from an
   * empty history.
   *
   * It also keeps the fold on screen when nothing matches: the controls live
   * inside it, so a fold that disappeared because its own filter matched nothing
   * would take away the only way back out of that filter.
   */
  const filtering = filter !== "all" || settledQuery !== "";

  function clearFilters() {
    setFilter("all");
    setQuery("");
    // Written here as well as through the debounce, so the press reloads once
    // rather than reloading and then reloading again 250ms later.
    setSettledQuery("");
    setOffset(0);
  }

  async function act(id: string, path: string, method: string) {
    setBusyId(id);
    setActionError(null);
    try {
      const res = await fetch(path, { method });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        throw new Error(json.error ?? `Request failed (${res.status})`);
      }
      await reload();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  const stop = (id: string) => act(id, `/api/runs/${id}`, "DELETE");
  const resume = (id: string) => act(id, `/api/runs/${id}/resume`, "POST");

  /** Empty because nothing arrived, as against empty because nothing is there. */
  const blank =
    bands.active.length === 0 &&
    bands.recent.runs.length === 0 &&
    pollError !== null;

  /**
   * The finished runs a bulk pick-up would act on: the ones in the "Finished in
   * the last 24 hours" band, in the order the poll read them.
   *
   * Read from the poll rather than from the fold, and that is a decision now
   * that the fold below is paged. A list built from the fold's rows would make
   * the button's count a function of which page of history somebody happened
   * to be on — press it on page five and it picks up page five — while the
   * band is the same question every four seconds. It used to be the poll's
   * hundred newest rows of any age, most of which no band drew, so the button
   * swept runs nobody on this page had been shown. Past its cap the band pages
   * too, and the button then follows the band's page on screen rather than its
   * first: that is the rule below, applied to a band that has more than one.
   *
   * Derived here and handed down rather than read inside the control, because
   * the rule is about *what somebody looked at* — a run that failed between the
   * render and the click is not on this list and is not swept in.
   *
   * A run set aside is left out, so the count on the button is what the press
   * would actually start. Only half the answer, and the cheaper half: the list
   * is a reading taken at render, so `reopenFleet` checks the column again
   * against each row before it writes.
   */
  const reopenable = useMemo(
    () =>
      bands.recent.runs
        .filter((r) => REOPENABLE.has(r.status) && !r.set_aside_at)
        .map((r) => ({ id: r.id, status: r.status })),
    [bands],
  );

  const { active, activeTotal, narrowing, running, recent } = bands;
  const foldNarrowed = readNarrowing(askedStatus).kind === "settled";

  return (
    <>
      <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="mb-1 text-xl font-semibold tracking-tight">Runs</h1>
        </div>
        <ButtonRow>
          <ButtonLink href="/runs/live">
            Live
            {running > 0 && <Badge tone="accent">{running}</Badge>}
          </ButtonLink>
          <ButtonLink href="/runs/new" variant="primary">
            New run
          </ButtonLink>
        </ButtonRow>
      </div>

      {/* Present even when empty, so the message is announced when it arrives
          rather than only when something else moves focus. */}
      <div role="alert">
        {pollError && <Notice tone="danger">{pollError}</Notice>}
        {actionError && <Notice tone="danger">{actionError}</Notice>}
        {/* Up here with the others rather than inside the fold it belongs to:
            the fold is drawn from the answer that failed, so a message inside it
            would be a message inside something that is not on screen. */}
        {historyError && <Notice tone="danger">{historyError}</Notice>}
      </div>

      {/* A restart ends every run it finds and each one needs picking up by
          hand, which used to be one line on container stdout — leaving a screen
          of `failed` runs with nothing here saying they died together. Bounded
          to the same 24 hours this page already calls recent: within a day it
          is the explanation for what is below it, and after that it is noise
          the status endpoint still carries. `quiet`, because it is context
          rather than something to act on now. */}
      {boot !== null && boot.closed > 0 && readAt - boot.at < RECENT_WINDOW_MS && (
        <Notice tone="warn" quiet>
          The server restarted {fmtRelative(boot.at, readAt)} and closed out{" "}
          <strong className="font-semibold text-ink">
            {boot.closed} run{boot.closed === 1 ? "" : "s"}
          </strong>
          {boot.kept > 0
            ? `, keeping ${boot.kept} paused run${boot.kept === 1 ? "" : "s"} to resume on their own`
            : ""}
          .
        </Notice>
      )}

      {/* And the way back, which the notice above deliberately does not carry.
          The two are about the same restart and answer different questions, so
          they have different lifetimes: that one is *what happened*, bounded to
          the 24 hours this page calls recent and gone afterwards whatever state
          the runs are in, while this one is *what is still outstanding* — it is
          driven by `runs.restart_closed`, so it stays until the last of them has
          been picked up and renders nothing at all once none is left. Above the
          tables rather than in them, because what it is about is a set of rows
          spread across both, and the operator's question is "did a restart just
          eat my afternoon", not "which run is this". */}
      <RestartClosed onReopened={() => void reload()} />

      <FleetControls reopenable={reopenable} onChanged={reload} />

      <div className="mb-8">
        <CardTitle>
          In flight
          {activeTotal > 0 && <Badge tone="accent">{activeTotal}</Badge>}
        </CardTitle>
        <NarrowingNote narrowing={narrowing} band="in-flight" />
        <p className="sr-only" aria-live="polite">
          {loaded && narrowing.kind !== "refused"
            ? `${activeTotal} ${narrowing.kind === "only" ? `${STATUS_LABEL[narrowing.status]} ` : ""}run${activeTotal === 1 ? "" : "s"} in flight`
            : ""}
        </p>
        {!loaded ? (
          <div aria-busy="true">
            <span className="sr-only">Reading runs…</span>
            <RunList
              runs={[]}
              kind="active"
              loading
              now={now}
              caption="Runs in flight, still loading"
            />
          </div>
        ) : narrowing.kind === "refused" ? null : blank ? (
          <Card emphasis="quiet">
            <Unread />
          </Card>
        ) : active.length === 0 ? (
          <Card emphasis="quiet">
            <Empty>
              {narrowing.kind === "only" ? (
                <div className="font-medium text-ink">
                  No {STATUS_LABEL[narrowing.status]} runs
                </div>
              ) : (
                <>
                  <div className="font-medium text-ink">Nothing is running</div>
                  <div className="mt-3">
                    <Link href="/runs/new">Start a run</Link>
                  </div>
                </>
              )}
            </Empty>
          </Card>
        ) : (
          <>
            <RunList
              runs={active}
              kind="active"
              now={now}
              busyId={busyId}
              onStop={stop}
              onResume={resume}
              caption="Runs in flight, the ones spending now first"
            />
            <BandCap shown={active.length} total={activeTotal} />
          </>
        )}
      </div>

      <div className="mb-8">
        <CardTitle>Finished in the last 24 hours</CardTitle>
        <NarrowingNote narrowing={narrowing} band="finished" />
        {!loaded ? (
          <div aria-busy="true">
            <span className="sr-only">Reading runs…</span>
            <RunList
              runs={[]}
              kind="history"
              loading
              now={now}
              caption="Runs, still loading"
            />
          </div>
        ) : blank ? (
          <Card emphasis="quiet">
            <Unread />
          </Card>
        ) : recent.runs.length === 0 ? (
          <Card emphasis="quiet">
            <Empty>
              <div className="font-medium text-ink">
                {narrowing.kind === "settled"
                  ? `No ${STATUS_LABEL[narrowing.status]} runs in the last 24 hours`
                  : "Nothing finished"}
              </div>
            </Empty>
          </Card>
        ) : (
          <>
            <RunList
              runs={recent.runs}
              kind="history"
              now={now}
              caption="Runs that finished in the last 24 hours, newest first"
            />
            {(recent.offset > 0 || recent.total > recent.runs.length) && (
              <PageControls page={recent} onPage={pageRecent} />
            )}
          </>
        )}
      </div>

      {/* The kit's fold, so the 44px target and the reason a `<summary>` cannot
          buy it with `max-md:min-h-11` are stated once in `ui/Disclosure`
          rather than here. What stays the caller's is the desktop box —
          `mb-3 py-2` is this page's own rhythm — and the count, which still
          renders as `Older runs (n)`. The `n` is the server's `total` over
          every matching row now rather than a count of what arrived, which is
          the difference between a fold that stops at a hundred and a fold that
          has stopped counting. */}
      {history !== null && (history.total > 0 || filtering) && (
        <Disclosure
          summary="Older runs"
          count={history.total}
          // Open on a finished status, where the fold is the other half of the
          // rows a link counted. `Disclosure` writes the attribute again only
          // when this changes, so it follows a navigation and not a poll.
          defaultOpen={foldNarrowed}
          summaryClassName="mb-3 py-2 text-sm font-semibold text-ink-muted"
        >
          {/* Each `Field`'s own `mb-3.5` is this row's vertical gap, so the row
              states only the horizontal one — a `mb-0` here would be a silent
              no-op, because two margin utilities on one element resolve by
              stylesheet order rather than by what the caller wrote. The
              segmented control takes the same margin by hand. */}
          <div className="mb-1 flex flex-wrap items-end gap-x-4">
            {/* The width is on the wrapper, never on the control: `Input`
                already carries `w-full`, and the same stylesheet-order rule
                applies one property over. */}
            <Field label="Search" htmlFor="runs-q">
              <div className="w-[30ch] max-w-full">
                <Input
                  id="runs-q"
                  type="search"
                  value={query}
                  placeholder="Task, folder or run id"
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>
            </Field>

            <div className="mb-3.5">
              <SegmentedControl
                label="Show older runs by how they ended"
                options={FILTERS}
                value={filter}
                onChange={(next) => {
                  setFilter(next);
                  // A narrower filter lands on the first page. Keeping the
                  // offset would answer it with an empty page, which reads as
                  // "nothing matches".
                  setOffset(0);
                }}
              />
            </div>
          </div>
          {/* The same shape as the "In flight" count above, and for the reason
              a search box needs one at all: the list under it is replaced
              without anything moving focus, so a reader who cannot see it has
              no signal that the filter did anything. Announced while a request
              is out too — "searching" rather than a stale count, which would
              read as the answer. */}
          <p className="sr-only" aria-live="polite" aria-busy={historyLoading}>
            {historyLoading
              ? "Searching older runs…"
              : `${history.total} older run${history.total === 1 ? "" : "s"}`}
          </p>
          {history.runs.length === 0 ? (
            <Card emphasis="quiet">
              <Empty>
                <div className="text-ink-muted">
                  No older run matches those filters.
                </div>
                <div className="mt-2">
                  <Button variant="secondary" onClick={clearFilters}>
                    Clear filters
                  </Button>
                </div>
              </Empty>
            </Card>
          ) : (
            <RunList
              runs={history.runs}
              kind="history"
              now={now}
              caption="Older runs, newest first"
            />
          )}
          {/* What this page is a slice of, and the way to the rest of it. The
              count is the server's, over every matching row rather than over
              what arrived — the sentence that used to sit here instead said the
              route did not page beyond a hundred, which is what it now does. */}
          {history.total > 0 && (
            <PageControls
              page={history}
              busy={historyLoading}
              onPage={setOffset}
            />
          )}
        </Disclosure>
      )}
    </>
  );
}

