"use client";

import Link from "next/link";
// Relative, not "@/…": tsconfig.test.json emits plain CommonJS and nothing
// rewrites the path alias at runtime, so a tested component has to import the
// way `Meter` and `UsagePeriods` already do.
import type { InstallSpendDTO } from "../lib/apiTypes";
import { fmtTokens, fmtUSD } from "../lib/format";
import { Meter } from "./Meter";
import { Card, CardTitle } from "./ui/Card";
import { Hint } from "./ui/Hint";

/**
 * The one limit on the dashboard that is about the *install* rather than
 * about a window Anthropic enforces, so it sits outside the meters: its span is
 * a rolling 24 hours, its figures are money this app recorded spending rather
 * than our price table over every transcript on the machine, and the two must
 * never be added.
 *
 * Always shown — with no limit configured the meter is the hatched
 * indeterminate one, which is this app's standing answer to a reading with no
 * denominator, and the hint is where the operator finds out the limit exists at
 * all.
 *
 * Its own component rather than a block of `src/app/page.tsx` because the card
 * draws two figures that must agree, and there was no way to assert that from a
 * page whose every reading arrives over a fetch.
 *
 * ## Which of the two figures each part prints
 *
 * `spentUSD` is the measured floor and `spentGuardUSD` adds killed cycles'
 * reconciled estimates and what telemetry says the cycles in flight have cost
 * so far, so the second is over the first whenever anything is running — the
 * ordinary state. The bar draws the split the way every other meter does, solid
 * to the measured figure and hatched out to the guard's, and the head reports
 * both as percentages.
 *
 * The line under it therefore has to print the **measured** figure, or the two
 * printed dollar amounts divide out to the upper reading and the meter's own
 * head contradicts its detail. The guard's figure is named beside it rather
 * than in place of it, in the wording the workflow instance page already uses,
 * and only while it is genuinely higher: `Meter` draws no band for an equal
 * reading, so on a settled window a second amount would be a figure with
 * nothing on the bar to explain it, reading as two measurements that happen to
 * agree rather than as one.
 *
 * ## What the head says once the bar is full
 *
 * `Meter` clamps the solid fill and the hatched band to the track, so an install
 * whose measured spend has reached its limit draws two bars of the same length:
 * the band has no room to be seen. The head used to go on printing the pair —
 * "125.0% – 134.0%" — and a reader who has learnt that a second figure in a head
 * is a hatched span on the bar (the window meters beside it draw one) was left
 * looking for a span the bar cannot show, with nothing in words saying the limit
 * was exceeded: the one sentence that did was the detail line below.
 *
 * From `spentUSD >= limitUSD` the head therefore says **"Limit reached"** in
 * place of both percentages, and the band is not passed at all. The condition
 * is the guard's own (`budget.ts` refuses a run once the guard's reading is at
 * the limit) applied to the measured figure, because that is the one the solid
 * fill is drawn to; the guard can refuse earlier, which is the partly drawn
 * band below. A percentage was not kept beside the words because the detail
 * line under the bar already divides out to it ("$12.50 of $10.00; the guard
 * reads $13.40") and the head has no room to spare: at 390px the ascii skin's
 * label and this reading share one line.
 *
 * Below the limit nothing changes, including a guard reading that is past it
 * while the measured figure is not: that band is partly on the track, from the
 * fill to the end, and its head still prints both ends.
 *
 * ## Why the over-count caveat is not in the branch
 *
 * Both figures count a run that was alive inside the window in full — an
 * over-count by construction, which `installBudget.ts` calls the safe direction
 * for a limit and the wrong one for a report. It used to be explained only
 * where a limit was configured, which is the branch an install does *not* ship
 * in, so the shipped default printed the over-count with the caveat stripped.
 * It is one sentence for both branches now, and what differs between them is
 * only what there is to do about it.
 */
export function InstallSpendCard({ install }: { install: InstallSpendDTO }) {
  const { limitUSD, spentUSD, spentGuardUSD, windowHours, codexRuns, codexTokens } = install;
  const guarded = spentGuardUSD > spentUSD;
  const limitReached = limitUSD !== null && spentUSD >= limitUSD;

  const detail =
    limitUSD === null
      ? guarded
        ? `${fmtUSD(spentUSD)} measured, up to ${fmtUSD(spentGuardUSD)} counting cycles in flight`
        : `${fmtUSD(spentUSD)} measured`
      : guarded
        ? `${fmtUSD(spentUSD)} of ${fmtUSD(limitUSD)}; the guard reads ${fmtUSD(spentGuardUSD)}`
        : `${fmtUSD(spentUSD)} of ${fmtUSD(limitUSD)}`;

  return (
    <Card className="mb-4">
      <CardTitle>This install, last {windowHours} hours</CardTitle>
      <Meter
        label="Spent by everything this app runs"
        fraction={limitUSD === null ? null : spentUSD / limitUSD}
        upperFraction={
          limitUSD === null || limitReached ? null : spentGuardUSD / limitUSD
        }
        value={limitReached ? "Limit reached" : undefined}
        unknownHint="no install limit set"
        detail={detail}
      />
      <Hint>
        Runs, workflow blocks and chat turns. A run alive inside the window
        counts its whole spend, so this is an upper bound: it over-counts rather
        than under-counts.{" "}
        {limitUSD === null ? (
          <>
            Nothing bounds this total until you{" "}
            <Link href="/settings">set an install limit</Link>.
          </>
        ) : (
          <>
            Not comparable with the window meters, which cover every transcript
            on this machine.
          </>
        )}
      </Hint>
      {/* Said only when there are some: Codex reports no cost, so its runs are
          in this figure as $0 and no limit set here can stop one. */}
      {codexRuns > 0 && (
        <Hint>
          Plus {codexRuns} Codex {codexRuns === 1 ? "run" : "runs"} using{" "}
          {fmtTokens(codexTokens)} tokens — Codex reports no cost, so this limit
          does not bound {codexRuns === 1 ? "it" : "them"}.
        </Hint>
      )}
    </Card>
  );
}
