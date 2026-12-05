import { NextResponse } from "next/server";
// Relative, not "@/…" — see the note in the login route.
import { currentSnapshot, getRun, reopenRun } from "../../../../../lib/orchestrator";
import { codexGuardSnapshot } from "../../../../../lib/codexAccount";
import {
  ENFORCEMENT_MODES,
  installWindowPolicyIsOff,
  installWindowReopenRefusal,
  normalizePolicy,
  policyNumberRefusal,
  spendsClaudeWindows,
  windowGuardRefusal,
} from "../../../../../lib/budget";
import { installWindowPolicy } from "../../../../../lib/installBudget";
import {
  optionalObjectField,
  optionalStringField,
  readJsonObject,
} from "../../../../../lib/http";
import { auditMutation } from "../../../../../lib/requestLog";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * Put a finished run back in the queue, under a budget the operator has had a
 * chance to raise, and optionally with something further to say to it.
 *
 * Sibling of `POST /api/runs`, and the budget rules are deliberately the same
 * ones: a reopened run spawns the same agent under the same loop, so anything
 * that would refuse it as a new run has to refuse it here. `permissionMode` is
 * the one field not accepted from the wire — `reopenRun` carries the stored
 * value forward, because reopening is not a reason to open a second route to
 * `--permission-mode`.
 *
 * `followUp` is optional and blank is a legitimate answer, not an error: a run
 * stopped mid-task usually needs nothing said to it, and one that reported
 * itself complete gets the DONE pushback instead. `reopenRun` decides which.
 *
 * Refusals are 400 with a message rather than the 200-plus-outcome shape the
 * sibling stop/resume routes use: every one of them names something the
 * operator can change, and the form has to show it.
 */
async function postHandler(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  if (!getRun(id)) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const read = await readJsonObject(req);
  if (!read.ok) return read.response;
  const body = read.body;
  const budgetField = optionalObjectField(body, "budget");
  if (!budgetField.ok) {
    return NextResponse.json({ error: budgetField.error }, { status: 400 });
  }
  const rawBudget = budgetField.value ?? {};
  // What the reopened run is told next, so refused for the reason a prompt is
  // in `POST /api/runs` rather than sent to the agent as "[object Object]".
  const followUp = optionalStringField(body, "followUp");
  if (!followUp.ok) {
    return NextResponse.json({ error: followUp.error }, { status: 400 });
  }

  // Narrowed rather than trusted, for the reason given in `POST /api/runs`:
  // this decides whether a running agent is killed part-way through a cycle.
  if (rawBudget.enforcement !== undefined && rawBudget.enforcement !== null) {
    const candidate = String(rawBudget.enforcement);
    if (!(ENFORCEMENT_MODES as readonly string[]).includes(candidate)) {
      return NextResponse.json(
        { error: `Unknown enforcement mode: ${candidate}` },
        { status: 400 },
      );
    }
  }

  // Before the fold below, for the reason given in `POST /api/runs`: "5O", "$5"
  // and -5 would reopen a finished run with no spending limit, and the operator
  // retyping a budget here is exactly who makes that typo.
  const numberRefusal = policyNumberRefusal(rawBudget);
  if (numberRefusal) {
    return NextResponse.json({ error: numberRefusal }, { status: 400 });
  }

  const policy = normalizePolicy(rawBudget);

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

  // The other door, and the same refusal for the same reason: a fraction guard
  // with nothing to read is answered where there is a person, because the
  // pre-cycle guard no longer ends a run over it. Refused before `reopenRun`
  // touches the row, so a run whose guard cannot be read is left exactly as it
  // was rather than flickering queued → stopped.
  //
  // **The install's ceiling on Claude's windows is asked off the same reading,**
  // which is why the fetch below no longer hangs off this run's own guards alone:
  // that limit is install-wide and set on its own two settings. `POST /api/runs`
  // widened its fetch the same way; the dollar limit is *not* asked here either —
  // `installBudgetRefusal` sits inside `createRun`, which a put-back does not
  // pass through.
  //
  // The provider stays in the condition, and that is not an oversight: the limit
  // bounds a share of a Claude subscription and a `local` or `codex` run is never
  // refused by it, so where the budget carries no fraction guard — the case the
  // third clause exists for — the only reading it could fetch is one nothing
  // asks for. Where the budget *does* carry one the read is still taken whatever
  // the provider, because `windowGuardRefusal` has no provider gate and reads a
  // `local` run's guards against Claude's windows. `fleetGuardWindows` holds the
  // same line for the bulk door, through `spendsClaudeWindows`.
  const windowPolicy = installWindowPolicy();
  const windowQuestion = !installWindowPolicyIsOff(windowPolicy);
  const provider = getRun(id)?.provider ?? null;
  if (
    policy.maxWeeklyFraction !== null ||
    policy.maxSessionFraction !== null ||
    (windowQuestion && spendsClaudeWindows(provider))
  ) {
    // The run's own provider's windows, as both guards will read them.
    const snapshot =
      provider === "codex" ? await codexGuardSnapshot() : await currentSnapshot();
    const refusal = windowGuardRefusal(policy, snapshot, provider);
    if (refusal) return NextResponse.json({ error: refusal }, { status: 400 });
    if (windowQuestion) {
      const overWindow = installWindowReopenRefusal(provider, windowPolicy, snapshot);
      if (overWindow) return NextResponse.json({ error: overWindow }, { status: 400 });
    }
  }

  const outcome = reopenRun(id, policy, followUp.value ?? "");
  if (!outcome.ok) {
    return NextResponse.json({ error: outcome.reason }, { status: 400 });
  }
  return NextResponse.json({ ok: true });
}

/** Wrapped so the request that changed something is on the audit log. */
export const POST = auditMutation(postHandler);
