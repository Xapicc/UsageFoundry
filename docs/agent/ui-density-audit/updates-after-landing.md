# What changed after the five runs landed

[← UI density audit index](../ui-density-audit.md)

Holds the dated notes of 2026-11-08 and -09: where `/`'s regions went, what was deleted, and what is waiting on the operator. Read before touching `/`, `/usage`, `src/components/windowOutlook.ts` or the waiting line, and before believing §3.E.1 or §8 describes either page. Moved verbatim from the head of the single-file audit, where every reader met it first.

> **2026-11-08: `/`'s analysis regions now live on `/usage`.** The operator
> decided what the dashboard is for — what is left of each window and when it
> resets, whether it runs out first at the current rate, whether something
> this app started is spending now or is near the install limit, and whether
> the fleet is held or the reading is broken — and moved everything else to a
> page of its own. `/usage` (`src/app/usage/page.tsx`, the Usage pane) carries
> `Usage by period`, *Where it went*, *What filled the context*, `Recent
> 5-hour blocks` (since deleted; see below), the cache-read and lifetime rows of what was `Rate and
> totals`, `What each repository cost`, the *What runs keep re-deriving* and
> *Does the prior-read pointer change what runs do* regions, and the
> provenance strip. `/` keeps the banner, `FirstRun`, the window card with
> `CodexWindows`, `LiveTelemetry`, the burn rate and projected exhaustion (a
> card titled `Rate` until the note below), `InstallSpendCard` and the plan
> label. **Do not
> "restore" any of the moved cards to `/` from §3.E.1**: that section, and
> every `src/app/page.tsx` line it cites, describes the page before this
> move, and "nothing here is a feature cull" below was a premise of these
> five runs, not a rule about the dashboard. Both pages render the same
> `SourceRegion` and the same `UsageNotices`, so §5.1's region boundaries
> hold on each.
>
> **2026-11-08, later: the `Rate` card is gone and `/` fits one screen.** Each
> window in the window card now reads what is left of it, when it resets
> (absolute, then relative), its meter, and one line saying whether it runs
> out before that reset at the current burn — the burn rate rides on that
> line. Since 2026-11-09 each window carries its own `projectedExhaustionAt`
> and `windowOutlook` (`src/components/windowOutlook.ts`) sets it against that
> window's reset, so the week has its own line in every state; before that the
> line was deduced from the snapshot's one earliest instant and read "session
> or week" when it could not tell whose that was. Codex windows
> use the same layout without a projection, because Codex reports no rate.
> The prose that explained each reading moved into one `How these are read`
> fold at the foot of the card, under §1.1's rule 5. A pinned reset and a
> per-model wall stay visible, because they change what a meter means.
> `LiveTelemetry` is one line while no run is working. `InstallSpendCard`, in
> its own `What this app spent` region, moved into the right-hand column under
> it. Measured at 1280×800 over a mocked `/api/usage`, the common state ends
> 27px short of the scroll.
>
> **2026-11-08, last: `/` says what is waiting on the operator.** One line
> between the banner and the window card (`WaitingOnYou`, from
> `GET /api/waiting`), in words and counts only: runs in `needs-review`,
> runs `failed` in the last 24 hours, branches the branches page offers a tick
> box for (`isQueueableBranch`, the one rule both read), chat proposals still
> `pending`, and open operator-only tasks. A count of zero is left out; when
> every count was read in full and every one is zero the line is "Nothing is
> waiting on you."; a count that could not be read is named as unknown and is
> never drawn as zero, and neither is a floor of zero. `waitingView` is the
> pure rule and `waiting-on-you.md` under `docs/agent/testing/` is its test. It
> adds no chart, meter or badge, and the held-fleet sentence stays in the
> banner. Neither `/runs` nor `/tasks` takes the filter from its URL (`/runs`
> refuses a `?status=` that is not in flight; the board keeps its operator-only
> lane in the browser), so every link opens the whole page. The line cost 32px
> and the page had 19px, so the grid's foot margin now applies only while a
> notice follows it (`has-[+*]:mb-4`), which was 16px of dead space under the
> window card in the common state; `/` still fits 1280×800 by 3px.
>
> **2026-11-08, after that: three things on `/usage` are deleted, by the
> operator's decision.** `Recent 5-hour blocks` (`RecentBlocksCard`); the
> *Effort* and *Skill* slices of *Where it went*, which now offers *Model*,
> *Project* and *Agent*; and the *On {model}* cheaper-model column the
> *Agent* slice carried, with the sentence under the table that qualified it.
> Deleted rather than folded, hidden or moved, because the complaint was
> clutter and moving the cards had only relocated it: the block table repeated
> `Usage by period`. The data went with them — `bySkill`, `byEffort`,
> `counterfactualUSD`, `counterfactualModel` and the per-turn `effort` and
> `skill` fields — and `/api/usage` no longer ships `blocks`, which stay on
> `UsageSnapshot` only because the orchestrator's `lastSpendingWindowEnd`
> reads them. **Do not restore any of the three**: §3.E.1 and §8 describe the
> page before this.
