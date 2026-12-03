"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import type {
  RunTemplateDTO,
  WorkflowDTO,
  WorkflowFolderDTO,
  WorkflowInstanceDTO,
} from "@/lib/apiTypes";
import { boardThresholds, variableDisplayName } from "@/lib/apiTypes";
import {
  EDGE_CHIP_LABEL,
  costBlindNote,
  fmtBoardThresholds,
  fmtDateTime,
  fmtPct,
  fmtUSD,
  guardBadge,
  INSTANCE_OUTCOME_LABEL,
  INSTANCE_OUTCOME_TONE,
  instanceOutcomeDetail,
  instanceSpendReading,
  pollFailureMessage,
} from "@/lib/format";
import { worstCaseRuns } from "@/lib/canvasGraph";
import { jsonRequest } from "@/lib/jsonRequest";
import { startPoll } from "@/lib/poll";
import { Badge } from "@/components/ui/Badge";
import { Button, ButtonLink, ButtonRow } from "@/components/ui/Button";
import { Card, CardTitle, Empty, SkeletonText } from "@/components/ui/Card";
import { Field, Select, Textarea } from "@/components/ui/Field";
import { ListGroup, ListRow } from "@/components/ui/List";
import { Notice } from "@/components/ui/Notice";
import { Sheet } from "@/components/ui/Sheet";
import {
  TBody,
  THead,
  Table,
  TableWrap,
  Td,
  Th,
  Tr,
} from "@/components/ui/Table";
import { WorkflowSchedule } from "@/components/WorkflowSchedule";

const POLL_MS = 10_000;

/**
 * A limit's value at the right edge of its row.
 *
 * "No limit" is dimmed and a configured one is not, because the difference
 * between them is the whole reason this list is on the page a press of Run
 * happens from — and a row of three identically-weighted sentences does not
 * carry it.
 */
function LimitValue({ set, children }: { set: boolean; children: ReactNode }) {
  return (
    <span className={`text-sm ${set ? "text-ink" : "text-ink-faint"}`}>
      {children}
    </span>
  );
}

/** What Run's `aria-describedby` points at while an earlier press is live. */
const LIVE_NOTICE_ID = "workflow-live-notice";

/**
 * A saved folder's identity, as the Run picker holds it. Both halves, because
 * one mount may be saved at several folders; NUL between them because neither
 * a mount id nor a path can hold one, so no two entries share a key.
 */
function folderKey(entry: Pick<WorkflowFolderDTO, "mountId" | "folder">): string {
  return `${entry.mountId}\u0000${entry.folder}`;
}

export default function WorkflowPage() {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const router = useRouter();

  const [workflow, setWorkflow] = useState<WorkflowDTO | null>(null);
  // False until a read says otherwise: the notice it gates is an addition to a
  // page that works, and a poll that has not answered yet is not a hold.
  const [newWorkPaused, setNewWorkPaused] = useState(false);
  const [instances, setInstances] = useState<WorkflowInstanceDTO[]>([]);
  // What the poll asks for, and what came back. The second is the server's own
  // reading of the first — it clamps an offset past the end — so the readout and
  // the two buttons are drawn from the answer rather than from the request, and
  // null until one has arrived rather than a second copy of the page size here.
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<{
    total: number;
    offset: number;
    limit: number;
  } | null>(null);
  // Null until the list has been read, and null for good if it cannot be:
  // `guardBadge` reads that as "unknown", where `[]` reads as "every template
  // this graph names has been deleted".
  const [templates, setTemplates] = useState<RunTemplateDTO[] | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [pollError, setPollError] = useState<string | null>(null);
  const [templatesError, setTemplatesError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"run" | "duplicate" | "delete" | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // A `folderKey`, or null for "the first saved one". Never trusted on its own:
  // `runFolder` below reads it against the folders the newest read saved.
  const [chosenFolderKey, setChosenFolderKey] = useState<string | null>(null);
  // What has been typed into each input, by the input's name, and only for an
  // input somebody has typed in. A Map rather than an object because a name is
  // any identifier, `constructor` included, and an object would answer for
  // that one before anybody typed. Never trusted on its own, for the reason
  // `chosenFolderKey` is not: the poll replaces the workflow every ten
  // seconds, and `runValues` below reads this against the inputs the newest
  // read declares.
  const [typedValues, setTypedValues] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  /** Which read is allowed to write; see `load`. */
  const loadRequest = useRef(0);

  const load = useCallback(async () => {
    // Only the newest read may write. `act` re-reads beside the poll's own
    // request, and stepping the history re-arms the poll while the old one's
    // request is still out — so an earlier answer landing last would draw the
    // state from before the press, or another page of instances under a pager
    // describing this one.
    const ticket = ++loadRequest.current;
    try {
      const res = await fetch(`/api/workflows/${id}?offset=${offset}`, {
        cache: "no-store",
      });
      const data = (await res.json().catch(() => ({}))) as {
        workflow?: WorkflowDTO;
        newWorkPaused?: boolean;
        instances?: WorkflowInstanceDTO[];
        total?: number;
        offset?: number;
        limit?: number;
        error?: string;
      };
      if (ticket !== loadRequest.current) return;
      if (!res.ok || !data.workflow) {
        setPollError(
          pollFailureMessage(res.status, data.error ?? "no workflow in the response"),
        );
        return;
      }
      setWorkflow(data.workflow);
      setNewWorkPaused(data.newWorkPaused === true);
      setInstances(data.instances ?? []);
      // No pager rather than one that steps by a guess: a payload missing either
      // figure cannot say where this page sits or how far the next one is.
      setPage(
        typeof data.total === "number" && typeof data.limit === "number"
          ? { total: data.total, offset: data.offset ?? 0, limit: data.limit }
          : null,
      );
      setPollError(null);
    } catch (err) {
      if (ticket !== loadRequest.current) return;
      setPollError(
        pollFailureMessage(null, err instanceof Error ? err.message : String(err)),
      );
    } finally {
      // Not for a dropped answer, which would end the skeleton on a page with
      // no workflow on it and draw "No such workflow" until the newer one lands.
      if (ticket === loadRequest.current) setLoaded(true);
    }
  }, [id, offset]);

  // Stepping the history re-arms the poll on the page being read, which is the
  // point of it: the newest page is what changes on its own, and an older one is
  // still worth keeping current while somebody has it open.
  useEffect(() => startPoll(load, POLL_MS), [load]);

  useEffect(() => {
    // Through `jsonRequest` because a 401 or a 500 with a body resolves
    // `r.json()` perfectly happily: read with a bare `.catch`, a refusal landed
    // on the success branch as an empty list, which is the reading that called
    // every block's template deleted. There is no retry here, so the sentence
    // says what to do about it.
    let live = true;
    void jsonRequest<{ templates?: RunTemplateDTO[] }>("/api/templates").then((res) => {
      if (!live) return;
      if (!res.ok) {
        setTemplatesError(
          `The guard sets could not be read — ${
            res.error ??
            (res.status === null
              ? "the server could not be reached"
              : `the server answered ${res.status}`)
          }. Reload to check them.`,
        );
        return;
      }
      setTemplates(res.data.templates ?? []);
      setTemplatesError(null);
    });
    return () => {
      live = false;
    };
  }, []);

  /**
   * Which loop repeats each block, by the loop's name.
   *
   * Only for the sentence on the row: whether a section is *legal* is
   * `graphRefusal`'s and was answered before this graph was saved, so this
   * walk asks nothing and refuses nothing. An id naming no block is skipped
   * rather than printed, because a saved graph cannot hold one.
   */
  const repeatedBy = useMemo(() => {
    const owner = new Map<string, string>();
    for (const n of workflow?.nodes ?? []) {
      for (const memberId of n.bodyNodeIds) owner.set(memberId, n.name);
    }
    return owner;
  }, [workflow]);

  const waitsFor = useMemo(() => {
    const map = new Map<
      string,
      Array<{ from: string; name: string; edge: string; branch: boolean }>
    >();
    if (!workflow) return map;
    const names = new Map(workflow.nodes.map((n) => [n.id, n.name]));
    for (const e of workflow.edges) {
      // Dependencies only: a `repeats` link says which loop contains a block,
      // and a block inside a section waits for nothing — its pass creates it.
      if (e.edge === "repeats") continue;
      const list = map.get(e.to) ?? [];
      list.push({
        from: e.from,
        name: names.get(e.from) ?? e.from,
        // The canvas chip's own words, so a condition an operator read while
        // drawing the link is the condition they read here — this page carried
        // a third phrasing of the same two answers.
        edge: EDGE_CHIP_LABEL[e.edge],
        branch: e.continueBranch,
      });
      map.set(e.to, list);
    }
    return map;
  }, [workflow]);

  async function act(
    kind: "run" | "duplicate" | "delete",
    path: string,
    method: string,
    body?: unknown,
  ) {
    setBusy(kind);
    setActionError(null);
    try {
      const res = await fetch(path, {
        method,
        ...(body === undefined
          ? {}
          : {
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        instance?: WorkflowInstanceDTO;
        workflow?: WorkflowDTO;
      };
      if (!res.ok) {
        // A refused press of Run is most often this page's picture being
        // stale — an input declared, renamed or made required in another tab,
        // a saved folder dropped — and the route answers with the error alone.
        // Without this the field the sentence is about stays as it was drawn
        // for up to a poll, and a second press earns the same refusal. Not
        // awaited: the message is already on its way up and the fields it
        // corrects can arrive a moment later.
        if (kind === "run") void load();
        throw new Error(data.error ?? `Request failed (${res.status})`);
      }

      if (kind === "run" && data.instance) {
        router.push(`/workflows/${id}/instances/${data.instance.id}`);
        return;
      }
      if (kind === "duplicate" && data.workflow) {
        router.push(`/workflows/${data.workflow.id}`);
        return;
      }
      if (kind === "delete") {
        router.push("/workflows");
        return;
      }
      await load();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
      // The sheet closes however this ended. `actionError` renders behind the
      // modal, so one left open over a failure shows an enabled, un-busy
      // "Delete workflow" and nothing saying the last press did not work.
      setConfirmDelete(false);
    }
  }

  if (!loaded) {
    return (
      <Card emphasis="quiet">
        <span className="sr-only">Reading this workflow…</span>
        <SkeletonText lines={4} />
      </Card>
    );
  }

  if (!workflow) {
    return (
      <>
        <div role="alert">
          {pollError && <Notice tone="danger">{pollError}</Notice>}
        </div>
        <Card emphasis="quiet">
          <Empty>
            <div className="font-medium text-ink">No such workflow</div>
            <div className="mt-3">
              <Link href="/workflows">Back to workflows</Link>
            </div>
          </Empty>
        </Card>
      </>
    );
  }

  // Derived on every render rather than reset by an effect: an edit elsewhere
  // can drop the chosen entry between two polls, and the picker then shows the
  // first saved folder — so that is what Run sends, never the stale choice the
  // server would refuse.
  const runFolder =
    workflow.folders.find((f) => folderKey(f) === chosenFolderKey) ??
    workflow.folders.at(0);
  // Per folder, because that is how `startWorkflow` refuses: a press against a
  // folder no earlier press is working in starts beside it. Matched on the
  // folder Run would send, and on null for a workflow that saves none.
  const runRefusal =
    workflow.startRefusals.find(
      (r) =>
        (r.folder ? folderKey(r.folder) : null) ===
        (runFolder ? folderKey(runFolder) : null),
    ) ?? null;
  // Derived for `runFolder`'s reason, and from the declared inputs rather than
  // from what was typed: an input renamed or removed elsewhere is neither drawn
  // nor sent, where the server would refuse the stale name, and one nobody has
  // typed in shows the default the newest read saved rather than the one this
  // page opened on. A field emptied by hand stays empty — `??` passes `""`
  // through — because an emptied field is an answer and not an absence.
  const runValues = workflow.variables.map((variable) => ({
    variable,
    value: typedValues.get(variable.name) ?? variable.defaultValue,
  }));
  const costBlind =
    workflow.instanceBudget.maxInstanceCostUSD === null
      ? null
      : costBlindNote(workflow.nodes);

  return (
    <>
      <div className="mb-6">
        {/* `inline-flex` only below the breakpoint, for `agents/page.tsx`'s
            reason: this is the page's back button under a thumb and owes the
            44px target, and above it it is pointed at and reads as the inline
            text it is. */}
        <Link
          href="/workflows"
          className="text-sm text-ink-muted max-md:inline-flex max-md:min-h-11 max-md:items-center"
        >
          ← Workflows
        </Link>
        <div className="mt-1 flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-xl font-semibold tracking-tight">{workflow.name}</h1>
          {/* One primary in the row, and it is Run: everything else here is a
              way of reaching another screen. Delete takes `danger` rather than
              `ghost` — a control that cannot be undone says so before it is
              pressed, and `ghost` drew the one destructive button here quieter
              than Duplicate beside it. The sheet behind it is unchanged and is
              still what actually confirms. */}
          <ButtonRow>
            {/* Beside Run because it is what Run is pressed with. The width is
                on the wrapper, for `RunLand`'s reason; `max-w-full` rather than
                its `shrink-0`, because a label is a path of any length and a
                select that cannot narrow past it pushes the pane sideways. */}
            {workflow.folders.length > 1 && runFolder && (
              <div className="max-w-full">
                <Select
                  value={folderKey(runFolder)}
                  onChange={(e) => setChosenFolderKey(e.target.value)}
                  aria-label="Folder to run against"
                >
                  {workflow.folders.map((f) => (
                    <option key={folderKey(f)} value={folderKey(f)}>
                      {f.label}
                    </option>
                  ))}
                </Select>
              </div>
            )}
            {workflow.folders.length === 1 && runFolder && (
              <span className="min-w-0 break-words text-sm text-ink-muted">
                Runs in {runFolder.label}
              </span>
            )}
            {/* Off while an earlier press is still going in a folder this one
                would work in, with the notice below as its stated reason. The
                refusal itself stays `startWorkflow`'s: this reads the same fact
                a poll earlier, so the 400 is left for the press that races it. */}
            <Button
              onClick={() =>
                act(
                  "run",
                  `/api/workflows/${id}/run`,
                  "POST",
                  // No body at all with neither saved folders nor inputs:
                  // that is the request every press sent before they existed,
                  // and the one the server still reads as "no choice, no
                  // values". Every declared input is sent, the untouched ones
                  // with the default drawn in their field, so what starts is
                  // what was on screen at the press even where a default was
                  // edited since the last read. A member left undefined is
                  // dropped by `JSON.stringify`.
                  runFolder || runValues.length > 0
                    ? {
                        folder: runFolder && {
                          mountId: runFolder.mountId,
                          folder: runFolder.folder,
                        },
                        values:
                          runValues.length > 0
                            ? Object.fromEntries(
                                runValues.map(({ variable, value }) => [
                                  variable.name,
                                  value,
                                ]),
                              )
                            : undefined,
                      }
                    : undefined,
                )
              }
              busy={busy === "run"}
              disabled={busy !== null || runRefusal !== null}
              aria-describedby={runRefusal ? LIVE_NOTICE_ID : undefined}
            >
              Run
            </Button>
            {/* `ButtonLink`, not a hand-rolled anchor: this one wore --bg-inset,
                which is the recess a text field sits in, so it read as the same
                object as an input at a glance. A bezeled control is --bezel. */}
            <ButtonLink href={`/workflows/${id}/edit`} variant="secondary">
              Edit
            </ButtonLink>
            <Button
              variant="secondary"
              onClick={() =>
                act("duplicate", `/api/workflows/${id}/duplicate`, "POST")
              }
              busy={busy === "duplicate"}
              disabled={busy !== null}
            >
              Duplicate
            </Button>
            {/* Not disabled by `confirmDelete`: that lands in the same commit
                that opens the sheet, so the button is blurred to <body> before
                `showModal()` records what to restore focus to — and Esc would
                then drop the operator at the top of the page. The sheet is
                modal, so a second press is impossible anyway. */}
            <Button
              variant="danger"
              onClick={() => setConfirmDelete(true)}
              disabled={busy !== null}
            >
              Delete
            </Button>
          </ButtonRow>
        </div>
      </div>

      <div role="alert">
        {pollError && <Notice tone="danger">{pollError}</Notice>}
        {/* Warn rather than danger: the graph and Run are unaffected, and the
            only thing lost is the check on whether a block's template is still
            there. */}
        {templatesError && <Notice tone="warn">{templatesError}</Notice>}
        {actionError && (
          <Notice tone="danger" live>
            {actionError}
          </Notice>
        )}
      </div>

      {/* A sheet rather than a panel under the toolbar, for the reason the
          branch purge is one: the browser gives the top layer, the inert page
          behind it and the focus trap, and a destructive sheet opens with
          Cancel focused so one Return is not a confirmation. */}
      <Sheet
        open={confirmDelete}
        onDismiss={() => setConfirmDelete(false)}
        title={`Delete “${workflow.name}”?`}
        confirmLabel="Delete workflow"
        confirmVariant="danger"
        busy={busy === "delete"}
        onConfirm={() => act("delete", `/api/workflows/${id}`, "DELETE")}
      >
        This removes the graph and the record of what it started. The runs
        themselves are untouched.
      </Sheet>

      {/* Held rather than refused, so Run stays pressable: the runs are
          recorded and wait in the queue, which is the one thing the operator
          cannot see from here without this. The wording is the dashboard's. */}
      {newWorkPaused && (
        <Notice tone="warn">
          <strong>New work is held.</strong> Run records the runs, and they wait
          in the queue until the hold is lifted.{" "}
          <Link href="/runs">Resume it on the runs page</Link>.
        </Notice>
      )}

      {runRefusal && (
        <div id={LIVE_NOTICE_ID}>
          <Notice tone="info">
            {runRefusal.reason}{" "}
            <Link href={`/workflows/${id}/instances/${runRefusal.instanceId}`}>
              Open the one still going
            </Link>
          </Notice>
        </div>
      )}

      {/* First under the notices, because it is the only thing on this page
          Run is waiting on a person for, and nothing at all for a workflow
          that declares no inputs. No refusal is drawn here: an input left
          empty is `startWorkflow`'s to refuse, and its sentence lands in the
          notice above with every other refused press. */}
      {runValues.length > 0 && (
        <>
          <CardTitle>Inputs</CardTitle>
          <Card emphasis="quiet">
            {/* `Field`'s own closing margin is cancelled on a wrapper, for the
                reason `ui/Field` gives: the last one would otherwise stand
                14px off the card's foot.

                The break rule is on the same wrapper because the label element
                is `Field`'s: `overflow-wrap` is inherited, and a label is 80
                characters of somebody's own text and a name 40 with no space
                in it, which unbroken is wider than a 390px pane that clips. */}
            <div className="-mb-3.5 min-w-0 [overflow-wrap:anywhere]">
              {runValues.map(({ variable, value }) => (
                <Field
                  key={variable.name}
                  // The word on the page as well as `aria-required`: a marker
                  // only assistive technology reads leaves everybody else to
                  // find out from the refusal.
                  label={
                    variable.required
                      ? `${variableDisplayName(variable)} (required)`
                      : variableDisplayName(variable)
                  }
                  htmlFor={`wf-input-${variable.name}`}
                >
                  {/* No `maxLength`: on a paste it cuts the text without a
                      word, and the server's refusal says the limit and the
                      length it saw. */}
                  <Textarea
                    id={`wf-input-${variable.name}`}
                    value={value}
                    aria-required={variable.required || undefined}
                    onChange={(e) => {
                      const typed = e.target.value;
                      setTypedValues((prev) =>
                        new Map(prev).set(variable.name, typed),
                      );
                    }}
                  />
                </Field>
              ))}
            </div>
          </Card>
        </>
      )}

      {/* Above the blocks, because it is the one thing on this page that bounds
          all of them, and because Run is the next thing pressed. */}
      <CardTitle className={runValues.length > 0 ? "mt-8" : ""}>
        Limits for the whole workflow
      </CardTitle>
      <Card emphasis="quiet">
        {/* Three rows of a grouped list rather than three sentences in a
            bulleted block: the value is what is being checked, so it belongs at
            the right edge where the eye can run down it. */}
        <ListGroup>
          <ListRow
            label="Spending across the blocks"
            description={
              costBlind && <span className="text-warn">{costBlind}</span>
            }
          >
            <LimitValue set={workflow.instanceBudget.maxInstanceCostUSD !== null}>
              {workflow.instanceBudget.maxInstanceCostUSD === null
                ? "No limit"
                : `Stops after ${fmtUSD(workflow.instanceBudget.maxInstanceCostUSD)}`}
            </LimitValue>
          </ListRow>
          <ListRow label="5-hour window">
            <LimitValue set={workflow.instanceBudget.maxSessionFraction !== null}>
              {workflow.instanceBudget.maxSessionFraction === null
                ? "No guard"
                : `Stops at ${fmtPct(workflow.instanceBudget.maxSessionFraction)}`}
            </LimitValue>
          </ListRow>
          <ListRow label="Weekly window">
            <LimitValue set={workflow.instanceBudget.maxWeeklyFraction !== null}>
              {workflow.instanceBudget.maxWeeklyFraction === null
                ? "No guard"
                : `Stops at ${fmtPct(workflow.instanceBudget.maxWeeklyFraction)}`}
            </LimitValue>
          </ListRow>
        </ListGroup>
      </Card>

      {/* Directly under the limits it depends on, and above the blocks, for the
          reason those limits are above them: this is the control that presses
          Run, and what it may spend is the sentence immediately before it. */}
      <WorkflowSchedule
        workflowId={id}
        schedule={workflow.schedule ?? null}
        refusal={workflow.scheduleRefusal}
        hasGate={workflow.nodes.some((n) => n.kind === "gate")}
        newWorkPaused={newWorkPaused}
        onChanged={load}
      />
      {/* A schedule has nobody to choose, so the server gives it the first
          entry whatever the picker beside Run is showing. */}
      {workflow.folders.length > 0 && (
        <div className="mt-3 text-sm text-ink-muted">
          A scheduled start works in {workflow.folders[0].label}, the first saved
          folder.
        </div>
      )}
      {/* The same absence one question along: a fire sends no values, so what
          is typed in the fields above is this press's and never a schedule's. */}
      {workflow.variables.length > 0 && (
        <div
          className={`${workflow.folders.length > 0 ? "mt-1" : "mt-3"} text-sm text-ink-muted`}
        >
          A scheduled start uses each input&rsquo;s default.
        </div>
      )}

      {/* `default` rather than `primary`, and no card on this page takes that
          weight: the subject here is the graph, and the graph is on the canvas
          one route over. Two cards asking to lead is neither of them leading. */}
      <CardTitle className="mt-8">Blocks</CardTitle>
      <Card>
        <TableWrap>
          <Table stack>
            <caption className="sr-only">
              The blocks of this workflow, and what each one waits for
            </caption>
            {/* `min-w` rather than `w` on every fixed column here, and it is a
                correctness fix rather than a preference. A `width` on a table
                cell is a *suggestion* the auto layout algorithm trades away
                against a `w-full` column's own content, so `Starts after`
                measured 93px against the 260 declared for it and wrapped one
                dependency into four lines. `min-width` is a constraint the
                algorithm may not go under, so each column gets at least what
                it was written for and `w-full` still takes whatever is left.
                It cannot reach the narrow layout either way: `THead` is
                `max-md:hidden` on a stacked table, so below the breakpoint
                these cells are not rendered at all. */}
            <THead>
              <tr>
                <Th scope="col" className="min-w-[40px]" />
                <Th scope="col" className="w-full">
                  Block
                </Th>
                <Th scope="col" className="min-w-[180px]">
                  Guards
                </Th>
                <Th scope="col" className="min-w-[260px]">
                  Starts after
                </Th>
              </tr>
            </THead>
            <TBody>
              {workflow.nodes.map((n, i) => {
                const guards = guardBadge(n.templateId, templates);
                const waits = waitsFor.get(n.id) ?? [];
                return (
                  <Tr key={n.id}>
                    <Td num className="align-top text-ink-faint">
                      {i + 1}
                    </Td>
                    <Td className="align-top">
                      <div className="font-medium text-ink">
                        <Link
                          href={`/workflows/${id}/edit?block=${encodeURIComponent(n.id)}`}
                        >
                          {n.name}
                        </Link>
                      </div>
                      {n.kind === "orchestrator" && (
                        // Said on the row rather than only in the editor: this
                        // is the page an operator presses Run from, and a block
                        // that starts up to N agents on its own judgement is
                        // not something to find out about afterwards.
                        <div className="mt-0.5 text-warn">
                          Decides what to run — starts up to {n.fanOut} run(s)
                          with no approval
                          {(n.turnRetries ?? 0) > 0
                            ? `; a failed deciding turn is started again up to ${n.turnRetries} time(s), each billed`
                            : ""}
                        </div>
                      )}
                      {n.kind === "merge" && (
                        // Same reasoning: this is the one block that writes into
                        // the operator's own checkout, and the one that can bill
                        // for a resolution nobody is watching.
                        <div
                          className={`mt-0.5 ${n.mergeAutoResolve ? "text-warn" : "text-accent"}`}
                        >
                          Lands every branch in front of it
                          {n.mergeStrategy === "squash" ? ", squashed" : ""}
                          {n.mergeAutoResolve
                            ? " — a conflict is resolved by Claude, and billed"
                            : " — a conflicting branch is left alone"}
                        </div>
                      )}
                      {n.kind === "gate" && (
                        <div className="mt-0.5 text-accent">
                          Waits for you to continue — nothing behind it starts
                          until you do
                        </div>
                      )}
                      {n.kind === "deliver" && (
                        // Said where Run is pressed, for the orchestrator's
                        // reason: it publishes branches and opens pull requests
                        // with nothing between the graph and the push.
                        <div className="mt-0.5 text-warn">
                          Pushes every branch in front of it and opens a pull
                          request for each — nothing asks first
                        </div>
                      )}
                      {n.kind === "review" && n.verdictSource?.kind === "status" && (
                        <div className="mt-0.5 text-accent">
                          Only branches whose run completed go on — judged by
                          run status, with no model and nothing billed
                        </div>
                      )}
                      {n.kind === "review" && n.verdictSource?.kind === "command" && (
                        // The command is stated where Run is pressed, because
                        // it is a program this app runs in every branch's
                        // checkout with nobody looking.
                        <div className="mt-0.5 text-accent">
                          Only branches where{" "}
                          <span className="mono break-all">{n.verdictSource.command}</span>{" "}
                          exits 0 go on — run in each branch&rsquo;s checkout,
                          with no model and nothing billed
                        </div>
                      )}
                      {n.kind === "review" && (n.verdictSource?.kind ?? "model") === "model" && (
                        // Its fix rounds are billed runs with nobody watching,
                        // so they are stated where Run is pressed.
                        <div className="mt-0.5 text-warn">
                          A frontier model reviews every branch in front of it;
                          only approved branches go on
                          {(n.fixRounds ?? 0) > 0
                            ? ` — a rejected one gets up to ${n.fixRounds} fix round(s), each billed`
                            : ""}
                        </div>
                      )}
                      {(n.kind === "run" || n.kind === "orchestrator") &&
                        n.provider &&
                        n.provider !== "claude" && (
                          <div className="mt-0.5 text-warn">
                            {n.kind === "orchestrator" ? "Its runs go to " : "Runs on "}
                            {n.provider === "local" ? "the local model" : "Codex"}
                          </div>
                        )}
                      {n.kind === "loop" && (
                        // And again: the caps are the number of runs the
                        // operator agrees to when they press Run — and this is
                        // the page Run is on, so the figure has to be the same
                        // one `BlockStatement` states in the editor. It is
                        // `worstCaseRuns` in both places rather than passes ×
                        // members, because an orchestrator member's fan-out is
                        // spent again on every pass: a section of one deciding
                        // block at 5 over 4 passes is twenty-four runs, its
                        // deciding turn among them, nobody approves one by one,
                        // and "4 blocks" says four.
                        <div className="mt-0.5 text-warn">
                          Repeats until done — up to {n.maxPasses} pass(es) over{" "}
                          {n.bodyNodeIds.length} block(s), so{" "}
                          {worstCaseRuns(
                            n.maxPasses,
                            n.bodyNodeIds
                              .map((id) =>
                                workflow.nodes.find((m) => m.id === id),
                              )
                              .filter((m) => m !== undefined)
                              // A graph saved before review blocks existed
                              // has no `fixRounds` on its nodes, and absent
                              // is no rounds, as the run loop reads it.
                              .map((m) => ({
                                ...m,
                                fixRounds: m.fixRounds ?? null,
                              })),
                          ) ?? "an unstated number of"}{" "}
                          runs
                          {n.maxLoopCostUSD !== null &&
                            `, or ${fmtUSD(n.maxLoopCostUSD)} across them`}
                          {/* The fifth ending belongs here for the same reason
                              the caps do: this line is what a run in flight is
                              read against, and a loop that stops on a board
                              while the line names only the caps reads as one
                              that stopped early. */}
                          {n.stopWhenTasks !== null &&
                            `, or once ${
                              // Its stored project is only the first saved
                              // folder, a placeholder: printed as a path it
                              // names a board a press of Run may not count.
                              n.stopWhenTasks.followsChosenFolder
                                ? "the folder chosen at Run"
                                : `${n.stopWhenTasks.mountId}${
                                    n.stopWhenTasks.folder
                                      ? ` / ${n.stopWhenTasks.folder}`
                                      : ""
                                  }`
                            }${
                              n.stopWhenTasks.includeSubfolders
                                ? " and everything under it"
                                : ""
                            } has ${fmtBoardThresholds(
                              n.stopWhenTasks.statuses,
                              boardThresholds(n.stopWhenTasks),
                            )}`}
                        </div>
                      )}
                      {/* Neither of the two kinds that start no child of their
                          own: a merge block works in whichever repository each
                          branch came from, and a loop holds no workspace and no
                          task at all — the model refuses both fields by name,
                          so printing them draws an empty path under a block
                          that never had one. */}
                      {n.kind !== "merge" &&
                        n.kind !== "deliver" &&
                        n.kind !== "loop" &&
                        n.kind !== "review" &&
                        n.kind !== "gate" && (
                        <>
                          {/* Its stored folder is only the first saved one, a
                              placeholder: printed as a path, it names a folder
                              a press of Run may well not choose. */}
                          {n.followsChosenFolder ? (
                            <div className="mt-0.5 text-ink-muted">Chosen at Run</div>
                          ) : (
                            <div className="mono mt-0.5 break-words text-ink-muted">
                              {n.mountId} / {n.folder || "."}
                            </div>
                          )}
                          <div
                            className="mt-1 max-w-[56ch] truncate text-ink-muted"
                            title={n.task}
                          >
                            {n.task}
                          </div>
                        </>
                      )}
                    </Td>
                    <Td label="Guards" className="align-top">
                      {/* A loop starts no child of its own, so it is under no
                          guard set: every run of a pass is a member's, under
                          the member's. A merge, deliver, review or gate block
                          starts no agent either, and `normalizeNode` stores no
                          template on it. A badge here would name a template
                          these blocks never reach, and for a null one it reads
                          "Settings guards", which none of them runs under. The
                          chat's approval card says "no agent" for the three
                          that card covers. */}
                      {n.kind === "loop" ? (
                        <span className="text-ink-faint">each member&rsquo;s own</span>
                      ) : n.kind === "merge" ||
                        n.kind === "deliver" ||
                        n.kind === "review" ||
                        n.kind === "gate" ? (
                        <span className="text-ink-faint">no agent</span>
                      ) : (
                        <Badge tone={guards.tone}>{guards.text}</Badge>
                      )}
                    </Td>
                    {/* Above the value: this is a list of block names with a
                        condition on each, not a reading, and in the right half
                        of a 390px row it is one word per line. */}
                    <Td
                      label="Starts after"
                      labelPlacement="above"
                      className="align-top text-ink-muted"
                    >
                      {repeatedBy.has(n.id) ? (
                        // Not "starts immediately", which is what an empty
                        // `waitsFor` used to mean and is now false for a block
                        // inside a section: instantiation deliberately creates
                        // none of them, because the loop creates one per pass
                        // instead. A block the graph never starts reading as
                        // one that starts first is the worst way round.
                        <span className="text-warn">
                          nothing — repeated by {repeatedBy.get(n.id)}
                        </span>
                      ) : waits.length === 0 ? (
                        "nothing — starts immediately"
                      ) : (
                        <ul className="m-0 list-none p-0">
                          {/* Keyed by the source block's id: two blocks may
                              carry the same name, and only the id is unique. */}
                          {waits.map((w) => (
                            <li key={w.from}>
                              {w.name} ({w.edge})
                              {w.branch && (
                                <span className="text-accent">
                                  {" "}
                                  · carries on its branch
                                </span>
                              )}
                            </li>
                          ))}
                        </ul>
                      )}
                    </Td>
                  </Tr>
                );
              })}
            </TBody>
          </Table>
        </TableWrap>
      </Card>

      <div className="mt-8">
        <CardTitle>Runs of this workflow</CardTitle>
        {/* What the reader came for, beside the blocks — the two limit cards
            above are the scaffolding a press of Run is checked against. */}
        <Card>
          {instances.length === 0 ? (
            <Empty>
              <div className="text-ink-muted">This workflow has not been run.</div>
            </Empty>
          ) : (
            <TableWrap>
              <Table stack>
                <caption className="sr-only">
                  Presses of Run, newest first
                </caption>
                <THead>
                  <tr>
                    <Th scope="col" className="min-w-[180px]">
                      Started
                    </Th>
                    <Th scope="col" className="min-w-[96px]">
                      Started by
                    </Th>
                    <Th scope="col" className="w-full">
                      Outcome
                    </Th>
                    {/* Runs, not blocks: an orchestrator block's own runs are
                        in here too, and they are not in the saved graph. */}
                    <Th scope="col" num className="min-w-[88px]">
                      Runs
                    </Th>
                    <Th scope="col" num className="min-w-[96px]">
                      Spent
                    </Th>
                  </tr>
                </THead>
                <TBody>
                  {instances.map((inst) => (
                    <Tr key={inst.id}>
                      {/* No label: when it was pressed is what identifies the
                          press, and it is the link into it. */}
                      <Td className="whitespace-nowrap align-top">
                        <Link
                          href={`/workflows/${id}/instances/${inst.id}`}
                          className="font-medium text-ink hover:text-accent max-md:inline-flex max-md:min-h-11 max-md:items-center"
                        >
                          {fmtDateTime(inst.createdAt)}
                        </Link>
                      </Td>
                      <Td
                        label="Started by"
                        className="whitespace-nowrap align-top text-ink-muted"
                      >
                        {/* "you" alone would be half of it for a press that
                            was the approval of a chat's card: the click was
                            the operator's and the input values were not. */}
                        {inst.origin === "schedule"
                          ? "schedule"
                          : inst.proposedByChat
                            ? "you, from a chat proposal"
                            : "you"}
                      </Td>
                      {/* Above the value: a badge plus a clause naming how many
                          blocks never ran is a sentence, not a reading. */}
                      <Td
                        label="Outcome"
                        labelPlacement="above"
                        className="align-top text-ink-muted"
                      >
                        <Badge tone={INSTANCE_OUTCOME_TONE[inst.status]}>
                          {INSTANCE_OUTCOME_LABEL[inst.status]}
                        </Badge>{" "}
                        {instanceOutcomeDetail(inst)}
                      </Td>
                      <Td num label="Runs" className="align-top text-ink-muted">
                        {inst.nodes.length}
                      </Td>
                      {/* Each row is its own reading and nothing sums them: a
                          column of presses is not a bill, and a total under it
                          would claim one. The figure is the measured floor, so a
                          press that is still working shows what has been
                          reported so far (its Outcome says it is working), and
                          one with a block that reported no cost says that
                          rather than passing the rest off as the whole. A
                          press where no block reported one has no figure to
                          floor, so it is `—` and not `$0.00`. */}
                      <Td
                        num
                        label="Spent"
                        className="whitespace-nowrap align-top text-ink-muted"
                      >
                        {instanceSpendReading(inst) === null ? (
                          "—"
                        ) : (
                          <>
                            {fmtUSD(inst.spentUSD)}
                            {inst.spentUnmeasured > 0 && (
                              <div className="text-xs">reported so far</div>
                            )}
                          </>
                        )}
                      </Td>
                    </Tr>
                  ))}
                </TBody>
              </Table>
            </TableWrap>
          )}
        </Card>
        {/* Which slice of the history is on screen, and the way to the rest of
            it. The count is the server's, over every press this graph has had
            rather than over what arrived — the table was the newest twenty for
            as long as it existed, and nothing on the page said so. */}
        {page && page.total > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <span className="text-sm tabular-nums text-ink-muted">
              {page.offset + 1}–{page.offset + instances.length} of {page.total}
            </span>
            <ButtonRow className="ml-auto">
              <Button
                variant="secondary"
                disabled={page.offset === 0}
                onClick={() => setOffset(Math.max(0, page.offset - page.limit))}
              >
                Previous
              </Button>
              <Button
                variant="secondary"
                disabled={page.offset + page.limit >= page.total}
                onClick={() => setOffset(page.offset + page.limit)}
              >
                Next
              </Button>
            </ButtonRow>
          </div>
        )}
      </div>
    </>
  );
}
