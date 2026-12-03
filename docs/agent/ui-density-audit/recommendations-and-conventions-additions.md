# Recommended removals, and additions to conventions.md

[← UI density audit index](../ui-density-audit.md)

Holds §6, the removals and changes that need a human decision, and §7, the additions proposed for `docs/agent/conventions.md`. Read before deciding whether to act on a §6 recommendation — which no build run was to do. The dated notes that override parts of the audit are in [updates-after-landing.md](updates-after-landing.md).

## 6. Recommend removing or changing — needs a human decision

**None of these is an instruction. Every one of them stays exactly as it is in
§3's target structures.** They are the things I would put to a person, with what
I would ask.

1. **The `In your own terminal` card** (`src/app/runs/[id]/page.tsx:1386-1441`).
   Change **C7** folds it. It arrived with `6c1a270`; the Land tab that does the same
   job arrived with `36a0dbf` and supersedes most of it. *Question: does anyone
   still use the copyable commands now that Land, Review and Changes are in the
   pane?* If not, deleting it removes a whole card, two sub-headings and a
   notice from the busiest tab in the app.
2. **`Have Claude resolve conflicts` defaults to on** (`branches/page.tsx:709`).
   It spends money, unattended, on the first press of Land. Change **E10** adds a confirmation instead of changing the default, because the default is a
   behaviour decision. *Question: should it default off?*
3. **The chat's no-tool-restrictions sentence** (`chat/page.tsx:656-663` at `3172e0727`) is
   behind a closed disclosure. The comment at `:629-637` argues that trade and I
   did not override it. *Question: is "the chat itself can run commands and
   reach GitHub" a sentence that has to be read before the first message, or
   one that is read once?*
4. **`LiveTelemetry`'s missing `max-h-80`** (`LiveTelemetry.tsx:27-28`) — the
   only `LIST_VIEW` without a cap. §3.A.3 preserves it as `box="scrolling"`.
   *Question: decision or omission?* **Unverified.**
5. **A loop block draws no badge on its canvas card**
   (`WorkflowCanvas.tsx:794-804`), so `maxPasses` is not on the card while an
   orchestrator's fan-out cap is. *Question: should it carry one?* It is on
   `BlockStatement`, so nothing is hidden from the approval — but the two kinds
   are inconsistent. **Unverified whether deliberate.**
6. **`Textarea`'s forced `font-mono`, `max-w-[100ch]` and `min-h-[90px]`**
   (`Field.tsx:279`). Every textarea in the app is monospace at a 90px floor,
   including the four prose prompts in Settings and the run form's task. Changing
   it moves pixels above the breakpoint, so it is out of scope here.
7. **`Field`'s unconditional `mb-3.5`** (`:179`) — the app's form rhythm, with
   no prop to vary it. Same reason it is out of scope.
8. **`Toggle` duplicates `ListRow`'s arrangement mirrored** (`Field.tsx:479-508`).
   Documented at `:473-478`. *Question: is the second component worth it?*
9. **A count badge on the sidebar's `Runs` row.** The single most-requested
   shape of change for a shell like this, and it would put a poll behind every
   page. It is a feature, not a rearrangement.
   **Decided 2026-10-07, for a different surface: the toolbar.** The operator
   commented on the top bar — "similar on almost every page" — and asked for a
   compact readout of the usage remaining for every signed-in provider. That is
   the poll behind every page this item warns of, accepted for that one
   readout and not for a sidebar count: `src/components/shell/UsageRemaining.tsx`
   polls `GET /api/usage/remaining` every 120s, the dashboard's idle cadence.
   It reads a light route rather than `GET /api/usage`, which scans every
   transcript and sends ~52 KB per call; the light one reads the two provider
   caches `/api/usage` already fills. A `Runs` count badge is still undecided.
10. **`discard()` on Settings resets `copyGlobsText` but not
    `copyGlobsByRepoText` or `verifyToolsText`** (`settings/page.tsx:1229-1234` at `3172e0727`,
    and the same asymmetry in `save()` at `:1254`). Not a layout defect —
    recorded because run (b) will be looking at those rows.
11. **`docs/agent/agents-and-templates.md` contradicts itself** on how many
    surfaces read `GET /api/agents`: "read by five surfaces" in one paragraph,
    "one sentence four pickers share" in the next. Five is right (run form,
    Settings, canvas, chat mention popover, `/agents`).
12. **Two conventions for where a card's title sits.** `workflows/[id]`,
    `workflows/page.tsx`, the instance page and `/agents` put `CardTitle`
    *outside* the `Card` it names; the dashboard, branches, the run form and
    every component in `src/components/` put it inside. Both read fine; having
    both means a fifth page has to guess. *Question: which one, and is the
    outside form actually a different thing — a section label above a box —
    that wants its own name?* Withdrawn from run (e) as E15.
13. **Two rendered strings are compared as literals.** `chat/page.tsx:1386` at `dea960396`
    tests `b.guardsLabel === "template deleted"` and `:1396` tests
    `b.agentLabel === "agent deleted"`, against copy produced by
    `summarizeProposedGraph` (`src/lib/workflows.ts`). Rewording either drops
    the danger colour on a workflow block silently. The fix is a boolean on
    `ProposedBlockDTO`, which touches `src/lib/workflows.ts`,
    `src/lib/apiTypes.ts` and `src/lib/workflows.test.ts` — not a density
    change, and no run in this plan owns those. Withdrawn from run (e) as E13.
14. **`prompt rewritten` has no glyph** because `IconName` is a closed union of
    **nineteen** with no warning or edit glyph in it (E11 gives it a tone
    instead). It said *twenty* until §9 deleted `chevron-right`, which had no
    caller. *Question: is it worth a twentieth?* `conventions.md` says a new
    destination needs a glyph before it needs a row in `panes.ts`; this is the
    same question one layer down.
15. **`RepoSpendCard`'s sticky head has no hairline shadow**
    (`RepoSpendCard.tsx:54`) where the app's other four do. §3.A.3 preserves it
    as `STICKY_HEAD_FLAT`. *Question: decision or omission?* **Unverified**,
    exactly like item 4.


## 7. Additions to `docs/agent/conventions.md`

Four, and no more. Each is a decision this document makes — or falsifies —
that a future editor of a component would otherwise have to rediscover from
here.

1. **The grouping vocabulary**, in one paragraph: the seven affordances, the
   caps, and the closed "never" list — pointing at this document for the
   reasoning. It is kept word-for-word in step with §1.1 and §1.2; if either
   moves, that paragraph moves with it in the same commit.
2. **`ceiling` / `guard` / `limit`**, the three-word table from §3.C.1.
3. **The correction E8 forces**: `conventions.md` currently says there are
   "exactly two" hand-written controls carrying their own `text-sm` and
   therefore repeating the 16px floor. After run (e) converts the branches
   land-strategy `select` to the kit `Select`, there is **one** — the chat
   composer. Run (e) makes that edit in the same commit as the conversion.
4. **The `<summary>` paragraph, which these five runs falsify.**
   `conventions.md` currently names the three call sites that carry the
   `max-md:py-3.5` recipe and says *"the four in the run detail pane —
   `RunOutput`, `RunReview`, `RunLand` and `ui/Patch` — do not yet, and are the
   one gap this leaves."* Once `Disclosure` exists and every `<summary>` in the
   app goes through it, both halves are wrong and the gap is closed. **Run (a)
   rewrites that passage** — in the same commit as the component, describing
   the end state: the recipe lives in `Disclosure`, and the reason a
   `<summary>` cannot take `max-md:min-h-11` is what the component's own
   comment now carries. Run (a) writes it once; runs (c) and (e) migrate their
   call sites into a sentence that is already true of them.

A fifth correction is **already made** by this document, because it depends on
no code change and on nobody's schedule: `conventions.md`'s `Table`/`stack` paragraph named "the settings
page's storage report" as one of the three tables without `stack`. Measured —
`grep -c '<Table[ >]'` is 20, `<Table stack` is 17 — the counts were right and
one of the three names was not. The storage report is no longer a table at all
(`settings/page.tsx:585-662` is a `ListGroup` of `ListRow`s); the settings
page's one un-stacked `Table` is the **calibration suggestion table** at
`:1859-1911`. The sentence now says so.

Items 1 and 2 and the storage-report correction are written by this document.
Item 3 is run (e)'s and item 4 is run (a)'s, because each has to land in the
same commit as the code it describes. **No other run may edit
`conventions.md`.**
