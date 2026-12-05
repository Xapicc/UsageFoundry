// Relative, not "@/…": tsconfig.test.json emits plain CommonJS and nothing
// rewrites the path alias at runtime, so a module a test loads has to import
// the way src/lib and the chat route already do.
import { NextResponse } from "next/server";
import {
  DEPENDENCY_EDGES,
  activeRuns,
  createRun,
  currentSnapshot,
  dependenciesOf,
  describeFolder,
  isRunListOrder,
  isRunStatus,
  listRunsPage,
  queueBlockerOf,
  queueBlockers,
  queuePosition,
  queuePositions,
  type DependencyEdge,
  type RunDependencyInput,
} from "../../../lib/orchestrator";
import { recentOpsEvents } from "../../../lib/ops";
import {
  optionalObjectField,
  optionalStringField,
  readJsonObject,
} from "../../../lib/http";
import {
  clipListPrompt,
  RUN_PROVIDERS,
  type BootReconcileDTO,
  type RunListDTO,
  type RunListItemDTO,
  type RunProviderDTO,
} from "../../../lib/apiTypes";
import {
  getSettings,
  PERMISSION_MODES,
  type PermissionMode,
} from "../../../lib/settings";
import { modelRefusal } from "../../../lib/modelCatalogue";
import { codexGuardSnapshot } from "../../../lib/codexAccount";
import { installWindowPolicy } from "../../../lib/installBudget";
import { signedOutRunRefusal } from "../../../lib/claudeAuth";
import { checkLocalModelServed, getLocalSignIn, parseLocalSignIn } from "../../../lib/localProvider";
import { resolveAgentForRun, runAgentDTO } from "../../../lib/agents";
import {
  ENFORCEMENT_MODES,
  installWindowDoorRefusal,
  installWindowPolicyIsOff,
  normalizePolicy,
  policyNumberRefusal,
  providerTerminusRefusal,
  windowGuardRefusal,
} from "../../../lib/budget";
import { auditMutation, SUBJECT_HEADER } from "../../../lib/requestLog";
import { currentTaskKnowledge, readTaskLinks } from "../../../lib/tasks";
import { fixChainsOf, localReviewsOf } from "../../../lib/certifyingReview";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * One page of runs: `?offset=`, `?limit=`, `?status=` (one status or a
 * comma-separated set), `?q=`, `?settledBefore=`, `?settledAfter=`, and
 * `?order=` (`newest`, the default, or `queue`).
 *
 * These are what make the whole set reachable rather than only its newest page,
 * which is the principle `/api/branches` states at `:19-23` and this route did
 * not follow: it read no `searchParams` at all, answered with the hundred newest
 * runs, and the page that consumed it filtered *those* — so asking for the
 * failed runs showed the failed runs among the hundred newest, which looks
 * identical to the question actually asked.
 *
 * `total` is beside the rows for the reason `branchInventory` carries one: it is
 * counted over every matching row, so the page can say what it is a slice of. A
 * list that stops counting cannot say a run has fallen out of reach.
 *
 * An unknown `status` is refused rather than dropped, which is the opposite of
 * what `/api/knowledge/notes` does with an unknown `sort` — and the difference
 * is what the parameter decides. A sort it does not know is presentation with no
 * correctness behind it, so falling back beats failing to load. A status it does
 * not know changes *which rows exist*, and quietly answering "every run" to
 * "show me the failed ones" is exactly the miss-that-reads-as-an-absence this
 * route was parameterised to end.
 */
export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;

  // A blank `status=` is every status, not a status named "". The segmented
  // control's own "All" submits exactly that. Otherwise a comma-separated set,
  // and one unknown member refuses the whole request: dropping it would answer
  // `running,pasued` with the running runs alone, which reads as "none parked".
  const askedStatus = params.get("status");
  const statuses = askedStatus ? askedStatus.split(",") : [];
  const unknownStatus = statuses.find((s) => !isRunStatus(s));
  if (unknownStatus !== undefined) {
    return NextResponse.json(
      { error: `Unknown run status: ${JSON.stringify(unknownStatus)}` },
      { status: 400 },
    );
  }

  // Refused on `status`'s grounds rather than defaulted on a `sort`'s: over a
  // capped page the order decides which rows are on it, so reading a typo as
  // `newest` answers "what starts next" with the runs that start last.
  const askedOrder = params.get("order") || null;
  if (askedOrder !== null && !isRunListOrder(askedOrder)) {
    return NextResponse.json(
      { error: `Unknown run order: ${JSON.stringify(askedOrder)}` },
      { status: 400 },
    );
  }

  const page = listRunsPage({
    offset: Number(params.get("offset") ?? 0),
    limit: Number(params.get("limit") ?? 0),
    statuses: statuses.filter(isRunStatus),
    q: params.get("q"),
    settledBefore: Number(params.get("settledBefore") ?? 0),
    settledAfter: Number(params.get("settledAfter") ?? 0),
    order: askedOrder,
  });
  const rows = page.rows;
  const deps = dependenciesOf(rows.map((r) => r.id));
  // The queue's one read, shared by the walk and the positions below: each
  // used to take it on its own, and the positions used to take it once per row.
  // `activeRuns` is synchronous, so holding the read widens nothing the
  // no-`await` claim window already allows.
  const live = activeRuns();
  // One walk for the page. It is over every active run whatever this page holds,
  // and it is the only thing that knows a queued run is short of a slot rather
  // than short of its folder.
  const blockers = queueBlockers(live);
  // The same number for every queued run over the read above, rather than
  // `queuePosition` once per row re-reading the queue a hundred times.
  const positions = queuePositions(live);
  // One read for the page, for `dependenciesOf`'s reason.
  const localReviews = localReviewsOf(rows);
  const fixChains = fixChainsOf(rows);
  const runs: RunListItemDTO[] = rows.map((r) => {
    const { mountId, mountLabel, relPath } = describeFolder(r.folder);
    // Dropped rather than shipped and ignored. `budget` is the whole normalised
    // policy and `agent` the run's frozen copy of its role — 37KB between them
    // over a hundred rows, measured — and neither the runs list nor quick open
    // reads either. The run's own page asks the route that has them, which is
    // one row rather than a hundred. `runAgentDTO` and the budget normalisation
    // that used to happen here are still in the single-run route, and are still
    // the reason a client never sees the stored blob.
    //
    // `needs_review_reason` is the same decision with a delay on it: up to
    // `MAX_NEEDS_REVIEW_REASON` characters of an agent's own account of why it
    // stopped, read by the run's page and by nothing on this list. It measured
    // as free above only because that capture held no `needs-review` rows, and
    // a fleet that ends that way puts ~200KB back on a four-second poll.
    //
    // The two git-directory columns are the run page's alone, which is sent
    // them parsed as `gitDir`.
    //
    // `second_guess_prompt` is the loop's, not anybody's reading: the prompt a
    // boundary owes the run's next cycle, held on the row so a park cannot drop
    // it. Shipped it would be the prompt's whole text on a four-second poll of a
    // hundred rows to draw nothing. The flag beside it stays — it is one bit and
    // `grantedCycles` draws the cap with it.
    const {
      budget: _budget,
      agent: _agent,
      needs_review_reason: _needsReviewReason,
      git_dir_baseline: _gitDirBaseline,
      git_dir_report: _gitDirReport,
      second_guess_prompt: _secondGuessPrompt,
      ...rest
    } = r;
    return {
      ...rest,
      // Clipped for the reason `budget` is absent, and the reason
      // `MAX_NEEDS_REVIEW_REASON` clips at the write: the column holds whatever
      // an operator typed and this list is polled every four seconds. Measured:
      // 522,541 bytes of a 696,197-byte response.
      prompt: clipListPrompt(r.prompt),
      mountId,
      mountLabel,
      relPath,
      dependsOn: deps.get(r.id) ?? [],
      queuePosition: r.status === "queued" ? (positions.get(r.id) ?? 0) : undefined,
      queueBlocker: r.status === "queued" ? blockers.get(r.id) : undefined,
      localReview: localReviews.get(r.id) ?? null,
      fixChain: fixChains.get(r.id) ?? null,
    };
  });
  // Beside the runs rather than on a route of its own: it is the explanation
  // for the rows in that list, and this is the one the page already polls.
  const boot = recentOpsEvents(1, "boot.reconciled")[0] ?? null;
  const lastBootReconcile: BootReconcileDTO | null = boot
    ? {
        at: boot.ts,
        closed: Number(boot.detail.closed ?? 0),
        kept: Number(boot.detail.kept ?? 0),
      }
    : null;
  const body: RunListDTO = {
    runs,
    lastBootReconcile,
    total: page.total,
    offset: page.offset,
    limit: page.limit,
  };
  return NextResponse.json(body);
}

/**
 * Read `dependsOn` off the wire.
 *
 * The condition is required rather than defaulted, and that is deliberate:
 * whichever way a silent default fell it would be wrong half the time and
 * silent both times. Defaulting to `on-success` terminates a chain the operator
 * meant to run regardless of the outcome; defaulting to `on-finish` starts a
 * run on top of a dependency that crashed. So a dependency states its condition
 * or the request is refused, the same treatment `permissionMode` and
 * `enforcement` get above and for the same reason.
 *
 * `continueBranch` is the one field here that *is* defaulted, and to false.
 * Unlike the condition, it has a reading that was true of every dependency
 * before it existed, and the two mistakes are not symmetric: unset, a second
 * agent starts from the target branch and its first `git log` says so; set
 * wrongly, a run commits onto a branch nobody put it on. So absence is the safe
 * answer rather than an ambiguous one.
 *
 * Everything else about the list — unknown ids, a dependency that has already
 * failed, a self-reference, a loop, two dependencies both handing over a
 * branch — is refused by `createRun`, which is the single admission door and is
 * reached from the chat's approval path too. Its messages arrive here as the
 * 400 below.
 */
function readDependencies(
  raw: unknown,
): { ok: true; value: RunDependencyInput[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, error: "dependsOn must be a list of dependencies." };
  }

  const value: RunDependencyInput[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) {
      return {
        ok: false,
        error: `Each dependency must name a run and a condition, as {"runId": "…", "edge": "${DEPENDENCY_EDGES[0]}"}.`,
      };
    }
    const { runId, edge, continueBranch } = entry as {
      runId?: unknown;
      edge?: unknown;
      continueBranch?: unknown;
    };
    if (typeof runId !== "string" || runId === "") {
      return { ok: false, error: "Each dependency needs a runId." };
    }
    if (!(DEPENDENCY_EDGES as readonly unknown[]).includes(edge)) {
      return {
        ok: false,
        error:
          `Dependency on run ${runId.slice(0, 8)} needs a condition: ` +
          `"on-success" (only if that run completes), "on-finish" ` +
          `(once it has finished, whatever the outcome) or "on-failure" ` +
          `(only if that run fails).`,
      };
    }
    // `=== true`, for the reason `continueAfterDone` and `auto_resolve` are read
    // that way: it decides which branch a billed agent commits to, so a string
    // `"false"` off the wire has to fail safe.
    value.push({
      runId,
      edge: edge as DependencyEdge,
      continueBranch: continueBranch === true,
    });
  }
  return { ok: true, value };
}

async function postHandler(req: Request) {
  const read = await readJsonObject(req);
  if (!read.ok) return read.response;
  const body = read.body;

  // Refused by name rather than run through `String()`, which made an object
  // prompt the task "[object Object]" on a run that was admitted and billed.
  const text: Partial<Record<"prompt" | "folder" | "mountId" | "model", string>> = {};
  for (const key of ["prompt", "folder", "mountId", "model"] as const) {
    const field = optionalStringField(body, key);
    if (!field.ok) return NextResponse.json({ error: field.error }, { status: 400 });
    text[key] = field.value;
  }

  // This value reaches `--permission-mode` on a process that edits files, so it
  // is narrowed against the allowed set rather than trusted from the wire.
  let permissionMode: PermissionMode | undefined;
  if (body.permissionMode !== undefined && body.permissionMode !== null) {
    const candidate = String(body.permissionMode);
    if (!PERMISSION_MODES.includes(candidate as PermissionMode)) {
      return NextResponse.json(
        { error: `Unknown permission mode: ${candidate}` },
        { status: 400 },
      );
    }
    permissionMode = candidate as PermissionMode;
  }

  // Which agent CLI to spawn as, narrowed against the closed set for the same
  // reason the mode above is: this decides which binary runs unattended over the
  // operator's files, and a value nothing recognises must not become a run that
  // quietly spawned Claude Code instead. Absent is "not recorded" and stays
  // null on the row — only a person who picked may write one, which is this
  // door and an approved chat proposal whose card named it.
  let provider: RunProviderDTO | undefined;
  if (body.provider !== undefined && body.provider !== null) {
    const candidate = String(body.provider);
    if (!(RUN_PROVIDERS as readonly string[]).includes(candidate)) {
      return NextResponse.json(
        { error: `Unknown provider: ${candidate}` },
        { status: 400 },
      );
    }
    provider = candidate as RunProviderDTO;
  }

  // Refused here rather than at the spawn, `defaultAgentId`'s rule: this is the
  // door with a person behind it, and a model id this machine does not have is
  // a run that dies at its first cycle with the operator's prompt already
  // written. Trimmed first because `--model "  "` is a spawn the CLI refuses and
  // a blank has to keep meaning "named none" so the fallback rungs still run.
  //
  // Each provider against its own list. The Claude catalogue is seeded from a
  // table of Anthropic prices and holds Claude Code's own id spellings; a Codex
  // run is held to `codexModelCatalogue`, which is what the Codex CLI's own
  // `model/list` named — and which, empty until that first listing, refuses
  // nothing, so a Codex model stays free text exactly as long as this build
  // has not been told the set.
  let model = text.model?.trim() || null;
  if (provider === "local") {
    // Refused here rather than at the first cycle, which would refuse it too:
    // a person is at this door, and a run admitted with no endpoint to go to is
    // a prompt written for nothing.
    const signIn = getLocalSignIn();
    if (!signIn) {
      return NextResponse.json(
        { error: "The local provider is signed out. Sign in under Settings first." },
        { status: 400 },
      );
    }
    // Free text, because the catalogue holds Claude ids and nothing lists a
    // local server's models — but held
    // to the sign-in's own argv rule, and frozen onto the row so the run keeps
    // its model when the sign-in later names another.
    const namedOnForm = model !== null;
    if (model) {
      const checked = parseLocalSignIn({ baseUrl: signIn.baseUrl, model });
      if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });
    }
    model ??= signIn.model;
    // Asked of the server at the door only: a run admitted for an id it no
    // longer serves ends on a 404 in every cycle. Not asked in the orchestrator,
    // where a refusal would fail review-fix and scheduled runs instead of
    // letting them wait.
    const notServed = await checkLocalModelServed(signIn, model, fetch, namedOnForm ? "form" : "sign-in");
    if (notServed) return NextResponse.json({ error: notServed }, { status: 400 });
  } else if (provider === "codex") {
    const refusal = modelRefusal(getSettings().codexModelCatalogue, model, "codex");
    if (refusal) return NextResponse.json({ error: refusal }, { status: 400 });
  } else {
    const refusal = modelRefusal(getSettings().modelCatalogue, model);
    if (refusal) return NextResponse.json({ error: refusal }, { status: 400 });
  }

  // Narrowed against the registry the way the mode above is narrowed against
  // its four literals, and refused rather than dropped when it names nothing:
  // the operator started the run that said "and hand the review to the reviewer
  // agent", and a run silently started without it is bit-for-bit a run that was
  // never given one. What crosses the wire is an id — a definition would be a
  // route to an agent nobody saved.
  if (body.knowledge !== undefined && body.knowledge !== "default" && body.knowledge !== "none") {
    return NextResponse.json({ error: 'knowledge must be "default" or "none"' }, { status: 400 });
  }
  const agent = resolveAgentForRun(body.agentId);
  if (!agent.ok) {
    return NextResponse.json({ error: agent.error }, { status: 400 });
  }

  const budgetField = optionalObjectField(body, "budget");
  if (!budgetField.ok) {
    return NextResponse.json({ error: budgetField.error }, { status: 400 });
  }
  const rawBudget = budgetField.value ?? {};

  // Narrowed for the same reason permissionMode is: this value decides whether
  // a running agent is killed part-way through a work cycle, so an unrecognised
  // one is reported rather than quietly downgraded to the safe default.
  if (rawBudget.enforcement !== undefined && rawBudget.enforcement !== null) {
    const candidate = String(rawBudget.enforcement);
    if (!(ENFORCEMENT_MODES as readonly string[]).includes(candidate)) {
      return NextResponse.json(
        { error: `Unknown enforcement mode: ${candidate}` },
        { status: 400 },
      );
    }
  }

  // Before the fold below, which reads "5O", "$5" and -5 as no limit and `true`
  // as 1: this is the door with a person behind it, and a run started without
  // the spending limit they typed is the one that bills.
  const numberRefusal = policyNumberRefusal(rawBudget);
  if (numberRefusal) {
    return NextResponse.json({ error: numberRefusal }, { status: 400 });
  }

  // Normalised here so the rules below read the same values the run will. The
  // wire form carries strings and blanks, and "5" is not > null. createRun
  // normalises again, which is a no-op by construction.
  const policy = normalizePolicy(rawBudget);

  // Before the generic refusal below and testing the same condition, because
  // for a provider this app cannot meter the *reason* is a different and
  // stronger one — the fractions and the spending limit are not weaker limits
  // there, they are no limits at all. `providerTerminusRefusal` says why.
  const terminus = providerTerminusRefusal(provider ?? null, policy);
  if (terminus) {
    return NextResponse.json({ error: terminus }, { status: 400 });
  }

  if (policy.maxIterations === null && policy.maxDurationMinutes === null) {
    return NextResponse.json(
      {
        error:
          "A run with no work-cycle limit needs a time limit. Wall-clock time " +
          "is the only limit that keeps advancing whether or not the agent " +
          "reports what it spent, so it is the only thing that would end this run.",
      },
      { status: 400 },
    );
  }

  const deps = readDependencies(body.dependsOn);
  if (!deps.ok) {
    return NextResponse.json({ error: deps.error }, { status: 400 });
  }

  // Board links are read only when the body names some, so a form run whose
  // prompt merely mentions a task id is not refused by the mention check — the
  // form has no field to put it in. A caller that does name links (the
  // operator's MCP session) gets the chat's rules whole: the same reader, so a
  // task this door links is one a proposal could have linked.
  let taskIds: string[] = [];
  if (body.taskIds !== undefined || body.relatedTaskIds !== undefined || body.taskId !== undefined) {
    const links = readTaskLinks(
      { taskIds: body.taskIds, relatedTaskIds: body.relatedTaskIds, taskId: body.taskId },
      text.prompt ?? "",
      currentTaskKnowledge(),
      { localRun: provider === "local" },
    );
    if (!links.ok) return NextResponse.json({ error: links.reason }, { status: 400 });
    taskIds = links.taskIds;
  }

  // A 5-hour percentage used to be required here, on the reasoning that without
  // one nothing could ever ask the run to step aside. That is no longer true:
  // the run also steps aside when Claude itself refuses a cycle for want of
  // allowance, which needs no percentage and no configured ceiling. Requiring
  // one now would reject exactly the setup that needs this mode most — the
  // default one, where no ceiling is known and the wall arrives unannounced.

  // A Claude run on a signed-out container, refused at the one door with a
  // person behind it, as a local run is above. Awaited here, ahead of
  // `createRun`'s no-`await` stretch, and usually without a spawn: see
  // `signedOutRunRefusal`. A Codex or local run signs in elsewhere.
  if (provider !== "codex" && provider !== "local") {
    const signedOut = await signedOutRunRefusal();
    if (signedOut) return NextResponse.json({ error: signedOut }, { status: 400 });
  }

  // A fraction guard with nothing to read is refused **here**, and nowhere
  // after: `RUN_ENFORCEABLE_CODES` keeps the pre-cycle guard from ending a run
  // over it, because the reading it needs is the provider's own percentage and
  // an unreachable Anthropic host would otherwise stop every fraction-guarded
  // run in the install at its next cycle boundary. This is the moment with a
  // person and an error channel, which is what makes refusing right here and
  // logging everywhere else the same decision `startWorkflow` already makes for
  // an instance. The snapshot is awaited before `createRun` rather than inside
  // it: that function runs from entry to INSERT with no `await` at all, and one
  // here would silently reintroduce two agents in one directory.
  //
  // **The install's ceiling on Claude's windows is asked off the same reading,**
  // which is why the fetch below is not conditioned on the run's own guards:
  // that limit is install-wide and is set on its own two settings. A `local` or a
  // `codex` run is never refused by it, so that run fetches the reading only when
  // its own guards need one, and the Claude reading is fetched only for the two
  // providers that spend from it.
  const windowPolicy = installWindowPolicy();
  const windowLimitOn = !installWindowPolicyIsOff(windowPolicy);
  const installWindowQuestion =
    windowLimitOn && provider !== "codex" && provider !== "local";
  if (
    policy.maxWeeklyFraction !== null ||
    policy.maxSessionFraction !== null ||
    installWindowQuestion
  ) {
    // A Codex run's guards read the Codex account's windows, so that is the
    // reading whose absence refuses it here.
    const snapshot =
      provider === "codex" ? await codexGuardSnapshot() : await currentSnapshot();
    const refusal = windowGuardRefusal(policy, snapshot, provider);
    if (refusal) return NextResponse.json({ error: refusal }, { status: 400 });
    if (installWindowQuestion) {
      const overWindow = installWindowDoorRefusal(provider ?? null, windowPolicy, {
        session: snapshot.session,
        weekly: snapshot.weekly,
      });
      if (overWindow) return NextResponse.json({ error: overWindow }, { status: 400 });
    }
  }

  try {
    // createRun admits or queues the run and starts whatever is now startable.
    // It never blocks on the agent: the run loop reports through the event
    // stream, and the response should not last the lifetime of a session.
    const run = createRun({
      folder: text.folder ?? "",
      mountId: text.mountId || null,
      prompt: text.prompt ?? "",
      model,
      provider: provider ?? null,
      permissionMode,
      isolate: body.isolate === undefined ? undefined : body.isolate !== false,
      agent: agent.agent,
      budget: policy,
      dependsOn: deps.value,
      knowledge: body.knowledge === "none" ? "none" : undefined,
      taskIds,
      // The one route a person reaches with a form in front of them. There is
      // no authorising record beyond the request itself, which the request log
      // holds — see the `x-uf-subject` header set on the response below.
      origin: "form",
    });

    const storedBudget = JSON.parse(run.budget) as Record<string, unknown>;
    // The audit line's subject. Every other mutating route names the row it
    // acts on in its own path; this one mints the id inside the handler, and
    // the wrapper will not read a response body to find it. Stripped before the
    // response leaves.
    const response = NextResponse.json({
      run: {
        ...run,
        budget: {
          ...normalizePolicy(storedBudget),
          permissionMode: storedBudget.permissionMode,
        },
        agent: runAgentDTO(run.agent),
        dependsOn: dependenciesOf([run.id]).get(run.id) ?? [],
        queuePosition: run.status === "queued" ? queuePosition(run.id) : undefined,
        // Sent on the admission response too: the new-run form says what just
        // happened to the run it created, and "queued behind N for that folder"
        // is the same false sentence there when the cap is what caught it.
        queueBlocker: run.status === "queued" ? queueBlockerOf(run.id) : undefined,
      },
    });
    response.headers.set(SUBJECT_HEADER, run.id);
    return response;
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 400 },
    );
  }
}

/** Wrapped so the request that changed something is on the audit log. */
export const POST = auditMutation(postHandler);
