/**
 * Wire shapes shared between the API routes and the client.
 *
 * Declared here rather than imported from the server modules so that a client
 * component never transitively pulls `node:fs` into the browser bundle.
 */

export interface TokenCountsDTO {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  /**
   * Cache creation the record declared no TTL for — see `TokenCounts`. Its own
   * member because it is neither class: the shown cost prices it at 1.25x and
   * the guard's at 2.00x, and a volume folded into either would have lost that.
   * Any sum over this shape is wrong without it.
   */
  cacheWriteUnattributed: number;
}

export interface AggregateDTO {
  tokens: TokenCountsDTO;
  costUSD: number;
  /**
   * The same turns priced as `guardCostOf` (`src/lib/pricing.ts`) prices them
   * for a limit, never below `costUSD`. The dollar figure is not shown as a
   * number; its share of a ceiling is drawn as the hatched band past the
   * displayed fill (`guardFraction`).
   */
  costGuardUSD: number;
  entryCount: number;
}

export interface WindowStateDTO {
  label: string;
  startsAt: number;
  endsAt: number;
  agg: AggregateDTO;
  tokens: number;
  costUSD: number;
  fraction: number | null;
  fractionMetric: "plan" | "cost" | "tokens" | null;
  /**
   * What Anthropic itself reports for this window, 0–1.
   *
   * Present whenever the provider answered, and then it *is* `fraction` — a
   * measured percentage outranks one derived from a typed ceiling. Null falls
   * back to the derived readings below.
   */
  planFraction: number | null;
  costFraction: number | null;
  tokenFraction: number | null;
  /**
   * What the budget guard compares. Equals `fraction` unless the guard reads
   * higher, and what raises it depends on `fractionMetric`: on a typed ceiling
   * the guard's dearer pricing (`guardCostOf`); on `"plan"` the provider's
   * reading carried forward by spend it has not seen, or a per-model weekly
   * wall, and never that pricing. The dashboard draws the gap so the guard's
   * stricter view is visible rather than surprising, and says why
   * (`BAND_HINT`).
   */
  guardFraction: number | null;
  limit: number | null;
  limitMetric: "plan" | "tokens" | "cost" | null;
  /**
   * When this window runs out at the current burn, before its own reset, or
   * null when it is not projected to. Set this against this window's reset,
   * never `SnapshotDTO.projectedExhaustionAt`, which does not say whose it is.
   */
  projectedExhaustionAt: number | null;
}

/** Mirror of `PlanWindow` in `windows.ts`. */
export interface PlanWindowDTO {
  utilization: number;
  resetsAt: number | null;
}

/** Mirror of `PlanUsage` in `windows.ts`. */
export interface PlanUsageDTO {
  session: PlanWindowDTO | null;
  weekly: PlanWindowDTO | null;
  scopedWeekly: Array<{ label: string; window: PlanWindowDTO }>;
  fetchedAt: number;
}

/** Mirror of `CodexPlanUsage` in `codexAccount.ts`. */
export interface CodexPlanUsageDTO extends PlanUsageDTO {
  /** Length of `session`, as the backend reported it (300 on the measured plan). */
  sessionMinutes: number | null;
  /** Length of `weekly` (10,080 on the measured plan). */
  weeklyMinutes: number | null;
  planType: string | null;
  /** The backend's own word for a wall it says has been hit, or null. */
  limitReached: string | null;
}

/**
 * The Codex account's usage on `GET /api/usage`.
 *
 * Its own key beside `snapshot` and never inside it: these are another
 * provider's percentages, and a field on the snapshot is one a guard or a sum
 * eventually reads as Claude's. Null when Codex has no stored sign-in.
 */
export interface CodexUsageDTO {
  /** The reading, or null when it could not be had — never a zero. */
  plan: CodexPlanUsageDTO | null;
  /** Why the latest read came back empty, or null. */
  error: string | null;
}

/**
 * One provider window on `GET /api/usage/remaining`.
 *
 * Carries the *used* fraction as the provider reported it and not "remaining":
 * subtracting is the strip's job, so the server's figure stays the one the
 * dashboard's meters print and the two can be compared by eye.
 */
export interface UsageRemainingWindowDTO {
  slot: "session" | "weekly";
  /** The window's length, so the strip names it from what was reported. */
  minutes: number | null;
  /**
   * Used, 0 upward and not capped — over the wall is a real reading. Null is
   * "no current reading": a window that closed since it was read, one the
   * provider did not name, or a provider that did not answer. Never zero.
   */
  used: number | null;
  /** Epoch ms, or null when none is named. */
  resetsAt: number | null;
}

/** One signed-in provider's allowance. Never summed with another's. */
export interface UsageRemainingProviderDTO {
  provider: "claude" | "codex";
  /** Always the session window then the weekly one, whatever was read. */
  windows: UsageRemainingWindowDTO[];
  /** When the provider last answered, or null when no reading is held. */
  fetchedAt: number | null;
  /**
   * The reading is older than one refresh, which with a cache that refreshes
   * on every call can only mean the latest refresh failed.
   */
  stale: boolean;
  /** Codex's own word for a wall it says is hit; always null for Claude. */
  limitReached: string | null;
  /** Why `windows` hold no reading, or null when at least one does. */
  note: string | null;
}

/**
 * `GET /api/usage/remaining`: the shell toolbar's readout.
 *
 * Only providers with a stored sign-in appear, and the local provider never
 * does — it has no allowance to have a remainder of. An empty list is "nothing
 * signed in", which the strip renders as nothing.
 */
export interface UsageRemainingDTO {
  providers: UsageRemainingProviderDTO[];
}

/**
 * One count on the dashboard's "waiting on you" strip, and how far it can be
 * trusted.
 *
 * Three states because two are not enough: a read that failed is not a zero,
 * and a count over a slice is not the whole. `floor` is "at least this many" —
 * the read looked at part of what it counts over and said so — and a floor of
 * zero is therefore not a zero either.
 */
export type WaitingReadingDTO =
  | { state: "exact"; count: number }
  | { state: "floor"; count: number }
  | { state: "unknown"; reason: string };

/**
 * `GET /api/waiting`: what is waiting on the operator, one reading per place
 * they act on it. Each is read on its own, so one failing leaves the others
 * standing and names itself.
 */
export interface WaitingDTO {
  /** Runs ended `needs-review` — a person is asked to look at each. */
  needsReview: WaitingReadingDTO;
  /** Runs that ended `failed` at or after `failedSince`. */
  failedRecently: WaitingReadingDTO;
  /** Branches `/branches` offers a tick box for. A floor past its first page. */
  branches: WaitingReadingDTO;
  /** Chat proposals still waiting for approval or rejection. */
  proposals: WaitingReadingDTO;
  /** Open taskboard tasks marked operator-only. */
  tasks: WaitingReadingDTO;
  /** The instant `failedRecently` is cut from, in ms. */
  failedSince: number;
}

/**
 * Mirror of `AgentOrigin` in `windows.ts` — where the definition behind an
 * agent bucket lives, as far as this install can see.
 *
 * It annotates a transcript-derived bucket and never moves one: the rollup is
 * the CLI's own `attributionAgent` through the same `groupBy` as every other
 * column, so the rows still reconcile to the window total whatever this says.
 */
export type AgentOriginDTO =
  | "main"
  | "registry"
  | "ambient"
  | "both"
  | "unknown";

/** Mirror of `ToolCompositionRow` in `toolComposition.ts`. Never money. */
export interface ToolCompositionRowDTO {
  tool: string;
  calls: number;
  /** Characters of text this tool's results placed into a context. */
  resultChars: number;
  /** Share of `totalResultChars`, 0–1. */
  share: number;
}

/**
 * Mirror of `ToolComposition` — what filled the contexts, and what filling one
 * costs.
 *
 * **Not a cost source and never summed with one.** The three breakdowns beside
 * it on `SnapshotDTO` reconcile to the window total because every turn lands in
 * exactly one bucket; this cannot, because a `tool_result` is not a billable
 * turn and carries no usage block at all. Its rows are denominated in
 * characters and carry no dollar figure by construction, and the three
 * placement figures are **rates** — a price per million tokens placed and a
 * re-read multiple — so there is nothing here that could be added to a bill
 * even by accident. The argument in full is on `toolComposition.ts`.
 */
export interface ToolCompositionDTO {
  from: number;
  rows: ToolCompositionRowDTO[];
  totalCalls: number;
  totalResultChars: number;
  /** Calls with no result recorded — interrupted, or answered in a file we could not read. */
  unansweredCalls: number;
  /** Tokens that entered a context in this window, counted once each. */
  placedTokens: number;
  /** How many times the average placed token was read back. Null when none was. */
  reReadRatio: number | null;
  /** The window's whole bill over the tokens placed into it. Null when none was. */
  costPerMillionPlacedUSD: number | null;
}

export interface SnapshotDTO {
  now: number;
  session: WindowStateDTO;
  weekly: WindowStateDTO;
  burnTokensPerHour: number;
  burnCostPerHour: number;
  projectedExhaustionAt: number | null;
  byModel: Array<{ model: string; agg: AggregateDTO }>;
  byProject: Array<{ project: string; agg: AggregateDTO }>;
  byAgent: Array<{
    agent: string;
    agg: AggregateDTO;
    /** Null when nothing looked the names up — not the same as `unknown`. */
    origin: AgentOriginDTO | null;
  }>;
  /** A composition reading, never a cost source — see `ToolCompositionDTO`. */
  byTool: ToolCompositionDTO;
  totalCostUSD: number;
  /** The provider's own reading, when it answered. Never a cost. */
  plan: PlanUsageDTO | null;
  /**
   * The part of `plan` still in force, which is what the meters were built
   * from. Read this for anything said about the windows on screen.
   */
  currentPlan: PlanUsageDTO | null;
}

export type PeriodGranularityDTO = "day" | "week" | "month";

/**
 * One calendar period's spend.
 *
 * Leaner than `WindowStateDTO` on purpose: three series ship on every poll of a
 * page that already re-reads the whole snapshot on every poll, and the
 * per-bucket token *breakdown* is the half of an `AggregateDTO` nothing on this
 * card renders.
 */
export interface PeriodBucketDTO {
  key: string;
  startsAt: number;
  /** Exclusive, and always the next bucket's `startsAt`. */
  endsAt: number;
  costUSD: number;
  tokens: number;
  entryCount: number;
  /** Share of the ceiling for a period this long. Null when none is configured. */
  fraction: number | null;
  fractionMetric: "cost" | "tokens" | null;
  guardFraction: number | null;
  limit: number | null;
  /** The bucket `now` falls in. It is still filling, so its share is partial. */
  isCurrent: boolean;
}

export interface PeriodSeriesDTO {
  granularity: PeriodGranularityDTO;
  /** IANA zone the boundaries were cut in — the browser's, echoed back. */
  timeZone: string;
  /**
   * Where a bucket's ceiling came from. `weekly` is the configured weekly
   * ceiling used as it stands; `prorated` is that ceiling spread evenly over a
   * period Anthropic publishes no allowance for, which the card has to say out
   * loud. Null when no weekly ceiling is set at all.
   */
  limitBasis: "weekly" | "prorated" | null;
  /**
   * Epoch ms before which this history may be incomplete — the transcript
   * retention horizon, when a bucket on screen starts before it. Null when
   * nothing shown is affected, which includes retention being switched off.
   */
  completeFrom: number | null;
  /** Newest first. Shorter than the granularity's span when history is. */
  buckets: PeriodBucketDTO[];
}

/**
 * One thing the boot found wrong with the environment this process was given.
 *
 * The client mirror of `ConfigProblem` in `configCheck.ts`, which imports
 * `node:fs` and so cannot be reached from a `"use client"` file.
 */
export interface ConfigProblemDTO {
  severity: "refuse" | "warn";
  variable: string;
  message: string;
}

/**
 * What confines a tool call below the uid it runs as.
 *
 * Four readings rather than a boolean, because two of them are the ways a
 * sandbox lies about itself and both must be sayable on the page: `empty` is a
 * policy that is switched on and names nothing, which runs every command
 * unwrapped, and `unknown` is a policy file that could not be read, which is not
 * evidence of absence. `none` is the stock install and is the honest word for
 * it. The client mirror of `sandbox.ts`, which imports `node:fs`.
 */
export type SandboxStateDTO = "none" | "on" | "empty" | "unknown";

/**
 * What a `sandbox` run event's matched text says happened.
 *
 * Here rather than beside the matcher because the log renders it and
 * `sandbox.ts` imports `node:fs`. Every one is a sandbox that is not working;
 * `sandbox.ts` says why a policy *denial* is not in the list.
 */
export type SandboxRefusalKindDTO =
  | "seccomp-unavailable"
  | "sandbox-unavailable"
  | "dependency-missing"
  | "bwrap-failed"
  | "sandbox-message";

export interface SandboxDTO {
  state: SandboxStateDTO;
  /** The whole sentence, in words an operator can check against the file. */
  detail: string;
  /**
   * Whether the CLI refuses to start rather than running unsandboxed. Null when
   * nothing asked for a sandbox, since there is then no such promise to report.
   */
  failIfUnavailable: boolean | null;
  /**
   * What the `sandbox` rows of the last day say, or null for none.
   *
   * A second fact and not a fifth state, because it answers a different
   * question: `state` is what the policy file says and this is whether runs
   * could live with it, and an install can honestly be `on` while every tool
   * call it wrapped died. Optional because `sandboxArrangement` does not
   * produce it — it reads a file and this reads the database, and the route is
   * where the two meet.
   */
  failureNote?: string | null;
}

/**
 * Which measure a context sample was taken in.
 *
 * `api` is `apiContextTokens` — the whole prompt as the API was billed for it.
 * `transcript` is the byte estimate that reading falls back to when the
 * conversation holds no usable `usage` frame yet, which is a different quantity
 * rather than a rougher one: the prompt carries a system prompt and tool list
 * no transcript holds.
 *
 * On the wire so a consumer can see a basis change for what it is. A series that
 * silently mixed the two would draw a step where only the measure moved, and
 * every arithmetic across that step would be wrong in a way that typechecks.
 */
export type ContextSampleBasisDTO = "api" | "transcript";

/** One reading of how full a run's context was. */
export interface ContextSampleDTO {
  ts: number;
  /** The work cycle in flight when it was taken, 1-based. */
  iteration: number;
  tokens: number;
  basis: ContextSampleBasisDTO;
  /**
   * Main-thread assistant turns behind this reading — a sub-agent's turns and
   * the CLI's `<synthetic>` refusal frames are not this conversation's context
   * and do not advance it.
   */
  turnIndex: number;
  /**
   * False when `turnIndex` is a **floor** rather than a count: the scan behind
   * it is bounded at a megabyte of transcript, so a run whose first sample
   * landed on a larger conversation cannot know what preceded it. Render the
   * distinction or render neither — a floor drawn as an axis is a graph that
   * states a number it does not have.
   */
  turnsExact: boolean;
}

/**
 * The last time the live-guard tick read a run's transcript, whatever it found.
 *
 * Separate from the newest sample, and that separation is the point. Samples are
 * deduplicated on the `usage` frame they came from, so the series only gains a
 * point when the run's **main thread** finishes another request — and a run that
 * has spent twenty minutes inside one sub-agent, whose frames this measure
 * excludes, has a newest sample twenty minutes old and a figure that is
 * nonetheless current. Labelling the sample's own timestamp as "read Xm ago" put
 * that on screen as a stalled poll, which is the one reading it must not have:
 * an operator who cannot tell "nothing has changed" from "nothing is looking"
 * has no indicator at all.
 *
 * Held in memory rather than in a row, because it describes the *process* that
 * is doing the reading and not the run: a server that has just restarted has not
 * looked at anything yet, however recently the run it inherited was read by the
 * server before it. Null until the first tick of this process, and the caller
 * then has nothing to claim.
 */
export interface ContextCheckDTO {
  ts: number;
  /**
   * What that read found — `unreadable` when the transcript could not be read at
   * all, which is a different statement from a reading that has not moved and is
   * the one an operator must not see as freshness.
   */
  basis: ContextSampleBasisDTO | "unreadable";
}

/**
 * How full one run's context has been, over the run's life.
 *
 * **Not spend and not a meter.** It is an occupancy reading, sampled off the
 * live-guard tick at whatever cadence `liveGuardIntervalSeconds` runs at, and
 * deduplicated on the `usage` frame it came from — so the gaps between points
 * are the conversation's own turns rather than a fixed interval, and two points
 * far apart in time mean one long tool call rather than missing data. That is
 * what `lastCheck` exists to say out loud: the tick's own cadence, carried
 * beside a series whose cadence is the conversation's.
 *
 * `sampleCount` is the **stored** total. Greater than `samples.length` means
 * the array is the newest tail of something longer — a tail rather than a
 * thinned series, because thinning needs a rule about which points survive and
 * a series thinned by a rule the reader cannot see misstates its own peaks.
 */
export interface ContextOccupancyDTO {
  /**
   * The context window a Codex run's CLI reported, which the chart is drawn
   * against. Null for a Claude run: nothing in this app knows a Claude model's
   * window, and a line drawn at a guess would be read as a limit.
   */
  windowTokens: number | null;
  samples: ContextSampleDTO[];
  sampleCount: number;
  /**
   * When this run's transcript was last *read*, which is not when the series
   * last gained a point — see `ContextCheckDTO`. Render the age of this and the
   * age of the newest sample as two different facts, or the routine case of a
   * long tool call reads as a poll that has died.
   */
  lastCheck: ContextCheckDTO | null;
}

export interface UsageResponse {
  snapshot: SnapshotDTO;
  /**
   * Spend cut into calendar buckets, all three granularities at once so the
   * toggle switches without a refetch.
   *
   * A history, never a guard input: `evaluateBudget` is passed windows, and a
   * day and a month have no published allowance to guard against — see the
   * `limitBasis` note above.
   */
  periods: Record<PeriodGranularityDTO, PeriodSeriesDTO>;
  meta: {
    transcriptDir: string;
    fileCount: number;
    entryCount: number;
    unpricedModels: string[];
    scannedAt: number;
    /**
     * Paths the last scan could not read, capped — `readFailureCount` is the
     * whole set. Anything here means every cost, token and percentage on this
     * response is short by an unknown amount.
     */
    readFailures: { path: string; message: string }[];
    readFailureCount: number;
    /**
     * What the transcript reader made of every line it read, per written line
     * rather than per deduplicated turn — `TranscriptRecordCounts` in
     * `transcripts.ts`. `drift` names each share past its threshold, and is
     * empty while the records look like the format this app reads. A notice
     * only: no figure on this response, and nothing a guard reads, moves with it.
     */
    records: {
      /** Assistant records, plus lines that did not parse as a JSON object. */
      seen: number;
      /** Of those, the ones that became a usage entry. */
      accepted: number;
      /** Accepted records the CLI wrote itself (`<synthetic>`), not a request. */
      synthetic: number;
      /** Accepted, not synthetic, zero in every token field. */
      zeroTokens: number;
      /** Accepted, not synthetic, missing a message id or request id. */
      unkeyed: number;
      /**
       * Records under another `type` that carried a `message.usage` object —
       * a turn the reader did not read as one, which is what a renamed
       * `"assistant"` looks like from here.
       */
      foreignUsage: number;
      /**
       * Every parsed line by its `type`, the CLI's record vocabulary on this
       * disk. A rename of `"assistant"` moves the mass to a new key while every
       * share above stays put, so this is what says what the CLI is writing.
       */
      types: Record<string, number>;
      drift: {
        kind: "rejected" | "zeroTokens" | "unkeyed" | "foreignUsage";
        count: number;
        of: number;
      }[];
    };
    /**
     * This process's own footprint, so the heap is readable without attaching a
     * debugger to a container that has usually already died by then.
     */
    memory: {
      cache: {
        /** Transcript files with a cached byte offset. */
        files: number;
        /** Parsed turns held across those files. */
        entries: number;
        /**
         * Tool calls held across those files — the composition reading's own
         * records, which are not turns and are not billable.
         */
        toolCalls: number;
        /** The bound `entries` **plus** `toolCalls` is kept at or below. */
        maxEntries: number;
        /**
         * Files dropped to stay under that bound since boot. Non-zero means the
         * history on disk no longer fits, and the excess is re-parsed from disk
         * on every scan — correct, and slower every time.
         */
        evictions: number;
        /**
         * Distinct strings the records above share rather than each holding a
         * copy of. It grows with how many checkouts and sessions this process
         * has seen rather than with `entries`, which is why it is reported
         * apart from the bound beside it.
         */
        internedStrings: number;
      };
      heapUsedBytes: number;
      /** V8's own ceiling for this process, which it derives from system memory. */
      heapLimitBytes: number;
    };
    /**
     * Whether the window can show a percentage at all — true when the provider
     * answered, whatever is or is not configured.
     */
    hasSessionCeiling: boolean;
    hasWeeklyCeiling: boolean;
    /** Whether the provider's own reading was asked for at all. */
    planUsageFromApi: boolean;
    /**
     * New work is held across the install: nothing starts, nothing in flight is
     * touched. Said on the dashboard in words, because a held fleet and an idle
     * one look identical — the meters are the same and the queue simply never
     * moves.
     */
    newWorkPaused: boolean;
    /** Headroom reserved for surfaces this tool cannot observe (0–1). */
    reservedHeadroomFraction: number;
    /**
     * The ceilings as *typed in Settings*, before reserved headroom.
     *
     * `WindowState.limit` is the effective ceiling — `limitConfig()` has already
     * taken the reserve off it — so it is the wrong number to describe as the
     * one the user set. Carried separately rather than reconstructed by
     * dividing `limit` by `1 - reserve`: that reproduces $650 as
     * $650.0000000001, and it silently invents a ceiling whenever the reserve
     * is later applied somewhere else too.
     */
    configuredCeilings: {
      sessionCost: number | null;
      weeklyCost: number | null;
      sessionTokens: number | null;
      weeklyTokens: number | null;
    };
    /**
     * Manual 5-hour reset instant, when one is configured. Present so the
     * session card can say the window was anchored by hand rather than derived
     * — a meter that silently disagrees with the transcripts is worse than no
     * override at all.
     */
    sessionResetOverrideAt: number | null;
    /** Which Claude Code entrypoints the parsed transcripts came from. */
    entrypoints: string[];
    /** Whether sub-agent turns are in these totals — the by-agent table depends on it. */
    includeSidechains: boolean;
    /**
     * The subscription the scanned transcripts belong to, when Claude Code's
     * own state files can be read. All fields null means "plan unknown", which
     * is a normal state — never an error, and never a ceiling.
     */
    account: AccountProfileDTO;
    /**
     * What the boot made of this process's own configuration — a mount that is
     * not a directory, a `CLAUDE_HOME` with no transcripts under it, a variable
     * set to the empty string, a `UF_AUTH_TOKEN` short enough to guess (which is
     * why this stays behind the gate).
     *
     * Only ever warnings in practice: a refusal exits the process before it
     * serves, so nothing that reads this can be looking at one. It rides on the
     * usage payload because that is the page an operator is on when the figures
     * are zero, and "the mount is empty" is the answer to the question they are
     * about to ask. Computed once at boot, not per request — except for the
     * one entry `loginExpiryProblems` appends while the stored Claude sign-in is
     * ten days or less from ending, which is not a variable and arrives while
     * the server is up.
     */
    configProblems: ConfigProblemDTO[];
  };
  /**
   * What runs have reported over their own telemetry inside the same 5-hour
   * window as `snapshot.session`. `null` when agent self-reporting is off or
   * nothing has reported — a normal state, not an error.
   *
   * A third reading on a page whose meters are transcript-derived, and kept
   * apart from them: it moves while a work cycle is still going, which neither
   * `runs.spent_usd` nor the guard can. Never add it to `snapshot` figures.
   */
  telemetry: TelemetryWindowDTO | null;
  /**
   * What this whole installation has spent inside the rolling window the
   * install's spend limit covers, and that limit.
   *
   * A **fourth** reading on this page and, like the third, never added to the
   * others: the meters above it are our price table over every transcript on the
   * machine, and this is the money *this app* recorded spending — one run row,
   * one block row and one chat row at a time — over a different span. Summing
   * the two would count the same work twice.
   *
   * `limitUSD` is null when no limit is configured, and the meter must be the
   * hatched indeterminate one rather than an empty 0% bar: an install whose
   * share of a limit is unknown and one that has spent nothing must not look
   * alike.
   */
  install: InstallSpendDTO;
  /**
   * The Codex account's own 5-hour and weekly readings, or null when Codex has
   * no stored sign-in. Another provider's percentages: never summed with or
   * compared against the Claude figures above.
   */
  codex: CodexUsageDTO | null;
  /**
   * Local runs active in `snapshot.weekly`'s window, in tokens, by model. A
   * separate reading: a local model's sessions are in no transcript the meters
   * read, so nothing here is in `snapshot` and nothing may be summed into it.
   */
  local: Array<{ model: string; runs: number; tokens: number }>;
}

/**
 * The install's spend limit and what has been spent against it.
 *
 * `spentUSD` is the measured floor — every figure a CLI itself reported — and
 * `spentGuardUSD` adds killed cycles' reconciled estimates and what telemetry
 * says the cycles in flight have cost so far. The same display-versus-guard
 * split a window, a run and a workflow instance already make, and drawn the same
 * way: solid fill to the measured figure, hatched band out to the guard's.
 */
export interface InstallSpendDTO {
  spentUSD: number;
  spentGuardUSD: number;
  limitUSD: number | null;
  /** The span the two figures cover. Rolling, not a calendar day. */
  windowHours: number;
  /**
   * Codex runs in the same window, and their tokens. Beside the dollar figure
   * and never in it: Codex reports no cost, and the install limit cannot bound
   * a run that has none.
   */
  codexRuns: number;
  codexTokens: number;
}

/** One run's first-party total inside the window. */
export interface TelemetryRunDTO {
  runId: string;
  /** `null` only if the run row has gone — runs are not deleted, so in practice set. */
  status: RunDTO["status"] | null;
  requests: number;
  costUSD: number;
  tokens: number;
  lastAt: number;
}

export interface TelemetryWindowDTO {
  requests: number;
  costUSD: number;
  tokens: number;
  lastAt: number;
  runCount: number;
  workingRunCount: number;
  /** Heaviest first, and shorter than `runCount` when there were more. */
  runs: TelemetryRunDTO[];
}

/**
 * First-party per-request totals for one run, from Claude Code's own OTLP
 * export. Shown beside `spent_usd`, never merged into it: the two are
 * independent measurements and their disagreement is the useful part.
 */
export interface RunTelemetryDTO {
  requests: number;
  costUSD: number;
  tokens: number;
  firstAt: number | null;
  lastAt: number | null;
}

/**
 * Whether the container's own Claude Code has a credential, and whose.
 *
 * Next to `AccountProfileDTO` and not merged into it because they answer
 * different questions from different sources. That one reads the credential
 * file to name a *plan*, and reports `UNKNOWN_ACCOUNT` for every failure — it
 * cannot tell a missing file from an unparsable one, and it is not meant to.
 * This one asks the CLI who it would authenticate as, which is the question a
 * run ending on `Not logged in` actually raises.
 */
export interface ClaudeAuthDTO {
  loggedIn: boolean;
  /** `claude.ai` for a subscription, `none` when signed out. */
  method: string | null;
  email: string | null;
  organization: string | null;
  plan: string | null;
  /**
   * The variable an API key was found in. Non-null means that key, not the
   * subscription below it, is what a work cycle will bill against.
   */
  apiKeySource: string | null;
  /**
   * When the stored claude.ai sign-in ends, epoch ms. Null is unknown, not an
   * error: the CLI dates only the credential a cycle would use, so it is null
   * under an API key, a helper or an OAuth-token variable.
   */
  loginExpiresAt: number | null;
}

/** `GET /api/claude-auth`. */
export interface ClaudeAuthStateDTO {
  /** Null exactly when the CLI could not be asked; `error` then says why. */
  auth: ClaudeAuthDTO | null;
  error: string | null;
  /**
   * A sign-in that has printed its link and is waiting for the code.
   *
   * Reported so the flow survives a page reload: the child holding the PKCE
   * verifier outlives the tab that started it, and without this the operator
   * would be shown a fresh Sign in button while the code in their clipboard
   * still belonged to the old one. `loginId` is what `login/code` must be sent
   * beside a code from this link.
   */
  pending: { url: string; startedAt: number; loginId: string } | null;
}

/**
 * What a sign-in or sign-out answers once the CLI has changed the credential:
 * the fresh status read after it, or, when that read failed, no status and why.
 *
 * `error` here is "changed, but could not confirm" and never "did not change",
 * which is a non-2xx answer instead. The page shows it where it shows a status
 * the CLI could not give, and offers no Sign in button over it.
 */
export type ClaudeAuthChangeDTO = Pick<ClaudeAuthStateDTO, "auth" | "error">;

/**
 * Whether the container's Codex has a credential, and of which kind.
 *
 * Deliberately thinner than `ClaudeAuthDTO` rather than padded out to match it.
 * `codex login status` answers with the *method* and nothing else — a
 * subscription login reports no email, no organisation and no plan — and the
 * only way to put those on the page would be to decode the id token out of
 * `auth.json` here, which is a second reader of a credential file for a sentence
 * nobody acts on.
 *
 * There is no `apiKeySource` twin either, and its absence is a measurement
 * rather than an omission: `OPENAI_API_KEY` and `CODEX_API_KEY` in the
 * environment do not change what the CLI reports, so no environment credential
 * outranks the stored one the way `ANTHROPIC_API_KEY` outranks Claude's.
 */
export interface CodexAuthDTO {
  loggedIn: boolean;
  /** `chatgpt` for a subscription, `apikey` for the fallback, null when out. */
  method: "chatgpt" | "apikey" | null;
  /** The CLI's own mask of a stored key — `sk-proj-***67890`. Never the key. */
  apiKeyHint: string | null;
}

/** `GET /api/codex-auth`. */
export interface CodexAuthStateDTO {
  /** Null exactly when the CLI could not be asked; `error` then says why. */
  auth: CodexAuthDTO | null;
  error: string | null;
  /**
   * A device login that has printed its link and code and is polling OpenAI.
   *
   * Carries the **code** as well as the link, which its Claude twin has no
   * counterpart for: a Codex device flow is approved entirely in the browser, so
   * the code is something the operator has to read off this page rather than
   * something they bring back to it. Reported for the same reason as next door
   * on top of that — the child outlives the tab, and a reload must not offer a
   * fresh Sign in button that would kill a flow already half done.
   */
  pending: { url: string; code: string; startedAt: number } | null;
  /**
   * Why the last device login ended without signing in, if one did.
   *
   * Its own field because nothing else can carry it. No request comes back
   * through this app when a device flow finishes, so a failure is otherwise
   * indistinguishable from still waiting: `pending` goes null and the status
   * does not change, which is exactly what a cancelled flow looks like too.
   */
  loginError: string | null;
}

/** `ClaudeAuthChangeDTO`'s twin, for the key store and the sign-out. */
export type CodexAuthChangeDTO = Pick<CodexAuthStateDTO, "auth" | "error">;

/** Names a plan. Carries no ceiling, no email, no account UUID. */
export interface AccountProfileDTO {
  subscriptionType: string | null;
  rateLimitTier: string | null;
  label: string | null;
  fingerprint: string | null;
  source: "credentials" | "profile" | null;
}

/** One top-level directory tree the agent may be pointed at. */
export interface WorkspaceMountDTO {
  id: string;
  label: string;
  path: string;
  /** False when the configured path is missing — a bad mount, not an empty one. */
  available: boolean;
  error: string | null;
  folderCount: number;
  /** True when the listing hit its per-mount cap and is incomplete. */
  truncated: boolean;
  /**
   * The mount root is itself a working tree, so a run on the whole workspace can
   * be offered a checkout of its own. Absent from an unavailable mount.
   */
  isGitRepo?: boolean;
  /**
   * The mount root is a repository whose own rules do not ignore the checkout
   * store, so a run asking for a checkout of its own here — on the root or on a
   * repository below it — works in the folder instead (`probeIsolation`).
   * Absent where `isGitRepo` is not true.
   */
  checkoutStoreUnignored?: boolean;
  /** Run currently working here or in anything under it. */
  busyRunId?: string | null;
  /** Parked run that will want this folder back. Does not block a new run. */
  parkedRunId?: string | null;
  /** Runs waiting on this folder. */
  queuedCount?: number;
}

export interface WorkspaceFolderDTO {
  mountId: string;
  /** Path relative to the mount root. */
  path: string;
  name: string;
  isGitRepo: boolean;
  /** Run currently working here, in a parent of it, or in a child of it. */
  busyRunId?: string | null;
  /** Parked run that will want this folder back. Does not block a new run. */
  parkedRunId?: string | null;
  queuedCount?: number;
}

export interface FoldersResponse {
  /** First mount's path. Predates multiple mounts. */
  root: string;
  mounts: WorkspaceMountDTO[];
  folders: WorkspaceFolderDTO[];
}

/**
 * Duplicated from `budget.ts` rather than imported, exactly as
 * `RunDTO["status"]` duplicates `RunStatus`: this file is the client-safe
 * mirror and must not pull a server module into the browser bundle.
 */
export type EnforcementModeDTO = "between-cycles" | "live" | "live-resume";

export interface BudgetPolicyDTO {
  maxWeeklyFraction: number | null;
  maxSessionFraction: number | null;
  maxRunCostUSD: number | null;
  /** The relative guard: a multiple of this task's own median, or null. */
  maxRunCostFactor: number | null;
  maxRunTokens: number | null;
  /** null = no cap on work cycles. Legal only alongside maxDurationMinutes. */
  maxIterations: number | null;
  maxDurationMinutes: number | null;
  enforcement: EnforcementModeDTO;
  continueAfterDone: boolean;
  permissionMode?: string;
}

/**
 * One "start after that run" edge, as a run reports it.
 *
 * `satisfied` is computed on the server so that what counts as a settled
 * dependency has one definition — `edgeSatisfied` in `orchestrator.ts` — rather
 * than one there and a second one in every page that renders a waiting run.
 */
export interface RunDependencyDTO {
  /** The run this one is waiting for. */
  runId: string;
  edge: "on-success" | "on-finish" | "on-failure";
  /** That run's status right now. */
  status: RunDTO["status"];
  /** Whether it has settled in a way that lets this run start. */
  satisfied: boolean;
  /**
   * Whether this run takes that one's branch over instead of cutting its own.
   * At most one dependency of a run can, and it is what `continues_run` on the
   * run itself resolves to.
   */
  continueBranch?: boolean;
}

/**
 * The last time a restart closed runs out, as the runs list reads it.
 *
 * On the wire because the alternative was one `console.warn` at boot: twenty-
 * five runs terminated, each needing an operator to pick it up by hand, into a
 * stream nobody is tailing — and afterwards a screen full of `failed` runs with
 * nothing in this app saying they died together and why. `closed` is what the
 * boot ended; `kept` is the parked runs it deliberately spared.
 */
export interface BootReconcileDTO {
  at: number;
  closed: number;
  kept: number;
}

/**
 * Which agent CLI a run's work cycles are spawned as.
 *
 * Defined here rather than mirrored, against this file's usual direction, and
 * `budget.ts` and `POST /api/runs` import it: the form has to render the list
 * and the door has to refuse everything outside it, and two hand-kept copies of
 * a closed vocabulary is how a value the form offers becomes a value the door
 * rejects. Nothing in here is a server import, so the rule this file exists for
 * still holds.
 */
export type RunProviderDTO = "claude" | "codex" | "local";

/**
 * Why a queued run is not running — the one answer, derived in `walkQueue`.
 *
 * Three different waits used to render as one sentence about the folder, and
 * two of them were false: a run held by the install-wide pause, and a run whose
 * folder is free and which is only waiting for a slot under `maxConcurrentRuns`,
 * both read "next up — starts when the folder frees". The discriminant is here
 * rather than reconstructed on the page because the page cannot see the walk:
 * `queuePosition` counts folder-overlapping runs only, so it is 0 for a cap
 * block and saying so is the defect rather than the readout.
 */
export type QueueBlockerDTO =
  /** The install-wide hold. Neither the folder nor the cap is why it waits. */
  | { kind: "paused" }
  /**
   * A run ahead of it holds an overlapping folder, or one is running in it.
   * `ahead` counts queued runs only, so 0 means "the folder is busy, nothing is
   * queued in front of me" — the same number `queuePosition` reports.
   */
  | { kind: "folder"; ahead: number }
  /** Every slot is taken. `running` is what is live, `cap` is the ceiling. */
  | { kind: "cap"; cap: number; running: number }
  /**
   * A local-provider run, and every local slot is taken. The same two numbers,
   * counted over local runs only, under `maxConcurrentLocalRuns`.
   */
  | { kind: "localCap"; cap: number; running: number };

/** Every provider the run form offers, in the order it offers them. */
export const RUN_PROVIDERS: readonly RunProviderDTO[] = ["claude", "codex", "local"];

/** What each one is called in the interface. */
export const RUN_PROVIDER_LABEL: Record<RunProviderDTO, string> = {
  claude: "Claude Code",
  codex: "Codex",
  local: "Local model",
};

/**
 * Whether a run spawned as this provider puts money in `runs.spent_usd`.
 *
 * Here rather than beside the loop that reads it, because the loop is only one
 * of the two places that must agree. Codex's `turn.completed` carries token
 * counts and no money, so the loop withholds the `+=` and the column stays at
 * zero — and a page that then formats that zero as `$0.00` has published a
 * measurement nobody made. `metering.md`'s first rule is that unknown must not
 * render as zero, and the two halves of obeying it are a server module and a
 * client one, which is exactly what this file is for.
 *
 * `null` is a row no door named a provider for, not a claim, and those rows are
 * all Claude runs, because `selectCycleAdapter` spawns them as one.
 *
 * A local run is Claude Code and does report `total_cost_usd` — but for a model
 * it has no price for, so the figure is the CLI's guess rather than anything
 * the local server charged. `localProvider.ts` has the rest.
 */
export function providerReportsSpend(
  provider: RunProviderDTO | null,
): boolean {
  return provider !== "codex" && provider !== "local";
}

/**
 * Whether a workflow block's runs report no cost: a run block's own run, or
 * every run an orchestrator block emits (its deciding turn is Claude either
 * way). A dollar limit over such a block counts nothing it spends.
 *
 * Here for `providerReportsSpend`'s reason: the server refuses a loop's cap and
 * a schedule's bound on it, and the editor and the workflow page say it beside
 * the limit, and the two must name the same blocks. Takes a plain string
 * because the editor's draft holds `""` for the default, which is Claude.
 */
export function blockReportsNoCost(block: {
  kind: string;
  provider?: string | null;
}): boolean {
  if (block.kind !== "run" && block.kind !== "orchestrator") return false;
  const provider = RUN_PROVIDERS.find((p) => p === block.provider) ?? null;
  return !providerReportsSpend(provider);
}

/**
 * The local provider's sign-in as the page may see it: never the token, only
 * whether there is one.
 */
export interface LocalProviderDTO {
  signedIn: boolean;
  baseUrl: string | null;
  model: string | null;
  hasToken: boolean;
  /** The model's context window in tokens, or null when none was given. */
  contextTokens: number | null;
  signedInAt: number | null;
}

/**
 * Everything this run has spent parked as of `at`, open park included.
 *
 * Lives here rather than beside the guard because the browser needs the same
 * arithmetic: `maxDurationMinutes` caps worked minutes, so the time bar has to
 * subtract exactly what `evaluateBudget` subtracts or a parked run's bar creeps
 * towards a limit the guard will not act on. Clamped at zero because the two
 * instants come from different clocks — the row's from the server, `at` from
 * whichever machine is asking.
 */
export function pausedMsAt(
  run: { paused_ms?: number; paused_at?: number | null },
  at: number,
): number {
  const closed = run.paused_ms ?? 0;
  const open = run.paused_at == null ? 0 : Math.max(0, at - run.paused_at);
  return closed + open;
}

/**
 * A guard or limit a run can be ended on, by its `BudgetStopCode`.
 *
 * Every member of that union but `iterations`, which ends a run as
 * `cycle_cap` instead: running out of work cycles is the ending most runs
 * have, and the one every reading of endings asks about first. Spelled out
 * rather than imported, because this file imports nothing; `guardEnding` in
 * `budget.ts` maps the one onto the other and stops compiling when they part.
 */
export type RunEndingGuard =
  | "weekly_fraction"
  | "session_fraction"
  | "run_cost"
  | "run_cost_outlier"
  | "run_tokens"
  | "duration"
  | "instance_cost"
  | "install_cost"
  /** The install's own ceiling on one of Claude's two windows. */
  | "install_session"
  | "install_weekly"
  | "no_ceiling"
  | "no_terminus"
  | "unmetered";

/**
 * How a run ended: `runs.ending_code`, one closed set.
 *
 * `runs.status` cannot say it. `completed` covers both the agent reporting the
 * task done and the run using every work cycle it had, `stopped` covers a
 * person, a guard and a restart, and `failed` covers the provider, the CLI and
 * this app — and the sentence in `stop_reason` that does say which is copy,
 * never parsed (`db.ts`). So the branch that ends a run writes one of these
 * beside it, at the moment the answer is a local variable rather than prose.
 *
 * Read across runs, not per run: the run page already says how *this* run
 * ended in words. `reported_done` stays the field a pick-up, the run page's
 * Resume and a loop's stop read, because the code is absent from rows older
 * than itself and that boolean is not. It is present and wrong on the rows
 * that said DONE before it was added, though, so a count of finished runs
 * reads this instead, and calls the rows it cannot classify unknown.
 */
export type RunEndingCode =
  /** The agent replied DONE and the run stopped there. */
  | "done"
  /** It used every work cycle it was allowed. */
  | "cycle_cap"
  /** The agent replied NEEDS_REVIEW: it could not finish, and asked for a person. */
  | "needs_review"
  /**
   * A person stopped it: its own Stop, set aside, delete, or a stop of its
   * whole workflow or of the fleet.
   */
  | "operator_stop"
  /** Its workflow's own guard or limit; the instance names which, once. */
  | "workflow_guard"
  /** Its workflow took it down: the press could not be started or recorded in full. */
  | "workflow_stop"
  /** A guard or limit of its own, or the install's. */
  | `guard:${RunEndingGuard}`
  /** Claude Code ended the cycle at a spending limit of its own; the run had none. */
  | "cli_budget"
  /** The server restarted under it, or before it started. */
  | "restart"
  /** The work cycle went silent past its deadline and this app ended it. */
  | "deadline"
  /** The provider refused the work cycle and the run could not wait it out. */
  | "refusal"
  /** The CLI exited with an error. */
  | "exit_code"
  /** Its session could not be resumed. */
  | "resume_failed"
  /**
   * This app could not carry on: a checkout gone, a folder changed under it, a
   * workspace it could not prepare.
   */
  | "error"
  /** A run it was waiting for ended in a way it could not start on. */
  | "dependency"
  /** Its branch of the workflow was not taken. */
  | "not_needed";

export interface RunDTO {
  id: string;
  /** Absolute, canonicalised folder the operator picked. */
  folder: string;
  /** Mount the folder belongs to, or null if that mount is gone. */
  mountId?: string | null;
  mountLabel?: string | null;
  /** `folder` relative to its mount; "" means the mount root itself. */
  relPath?: string;
  prompt: string;
  model: string | null;
  /**
   * `null` is "not recorded", never "Claude": no door named a provider for this
   * row, whether it is older than the column or its door names none still
   * (`RunRow.provider` lists them). Rendering the two the same puts a claim on
   * the row that nobody made.
   */
  provider: RunProviderDTO | null;
  /**
   * Duplicated from `RunStatus` in `orchestrator.ts` rather than imported, for
   * this file's stated rule: it is the client-safe mirror and must not pull a
   * server module into the browser bundle. No compiler compares the two — the
   * three route handlers that build a run payload return anonymous objects into
   * `NextResponse.json` — so a member added on one side and not the other
   * typechecks clean and surfaces only where a client indexes a `Record` keyed
   * on this union.
   */
  status:
    | "waiting"
    | "queued"
    | "running"
    | "paused"
    | "waiting-for-stack"
    | "completed"
    | "needs-review"
    | "stopped"
    | "failed"
    | "blocked"
    | "not-needed";
  budget: BudgetPolicyDTO;
  /**
   * What this run was told to start after. Present on every run; empty for the
   * ordinary one. A `waiting` run has at least one entry with `satisfied:
   * false`, and that is what the row says it is waiting for.
   */
  dependsOn?: RunDependencyDTO[];
  /** Cap on work cycles. **0 means no cap** — see the note in db.ts. */
  max_iterations: number;
  /** Work cycles that have *finished*. A cycle in flight is not counted here. */
  iterations: number;
  /**
   * Work cycles the check on this run's task granted past `max_iterations`.
   * The guard's cap is the sum of the two, so a page that draws the cap from
   * `max_iterations` alone reads "2/1" for a run that used exactly what it was
   * allowed.
   */
  validation_cycles?: number;
  /**
   * Whether Second Guessing bought this run one more work cycle past
   * `max_iterations`, 0 or 1 — once per run, so a flag rather than a count.
   * Added into the cap exactly as `validation_cycles` is; see `grantedCycles`.
   */
  second_guess?: number;
  /**
   * The work cycle open right now, or null when no child is running. Read
   * through `fmtCycleInFlight`, which also refuses to trust it on a row that is
   * no longer running.
   */
  active_iteration?: number | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  stop_reason: string | null;
  exit_code: number | null;
  spent_usd: number;
  spent_tokens: number;
  session_id?: string | null;
  /** Where the agent ran. Differs from `folder` only for an isolated run. */
  work_dir?: string | null;
  isolation?: "none" | "worktree" | null;
  worktree_branch?: string | null;
  worktree_base?: string | null;
  /** Branch this run's work lands into. Null on rows created before it was recorded. */
  worktree_base_branch?: string | null;
  /**
   * The run whose branch this one carries on, or null for a branch of its own.
   * Its `worktree_base` is the chain's, so the diff above covers every link.
   */
  continues_run?: string | null;
  /** When this tool merged the branch into its target. Null means never. */
  landed_at?: number | null;
  landed_into?: string | null;
  landed_strategy?: string | null;
  /** Paused runs only: epoch ms at which the run next tries again. */
  resume_at?: number | null;
  paused_at?: number | null;
  pause_count?: number;
  /**
   * Parked milliseconds already closed off, excluding the park the run is in
   * right now. Carried to the browser so the time bar can draw worked minutes —
   * the same figure the duration guard acts on. See `pausedMsAt`.
   */
  paused_ms?: number;
  /** How many times the agent said DONE and was sent back in anyway. */
  done_retriggers?: number;
  /**
   * Whether the last work cycle replied DONE. Separates a run that finished
   * from one that used up its cycle cap — both are `completed`, and they are
   * picked up with different prompts.
   */
  reported_done?: number;
  /**
   * What the agent said when it reported it could not finish, clipped at the
   * write. Present only while the row records the `needs-review` ending —
   * picking the run up clears it, because it describes an ending rather than
   * the run.
   */
  needs_review_reason?: string | null;
  /**
   * How the ending this row records came about, written by the branch that
   * ended it. Null while the run is unfinished or parked, and on every row that
   * ended before the column existed — which reads as unknown, never as a code.
   */
  ending_code?: RunEndingCode | null;
  /**
   * 1 when this run ended because the server went down under it, rather than
   * for any reason of its own. Cleared when it is picked up again, so it says
   * "still waiting to be picked up" rather than "was interrupted once".
   */
  restart_closed?: number;
  /**
   * When an operator set this run aside, or null. Both bulk pick-ups skip it
   * while it is set; the run's own Resume clears it. Says nothing about how the
   * run ended — a set-aside run keeps the status and stop reason it had.
   */
  set_aside_at?: number | null;
  /**
   * Spend reconciled from transcripts for work cycles killed before Claude Code
   * reported theirs. Shown beside `spent_usd`, never folded into it.
   */
  spent_usd_est?: number;
  /**
   * Tokens counted from a Codex cycle's session log when it ended without
   * reporting. The token limit adds them to `spent_tokens`, so a display names
   * them beside it rather than showing the reported figure alone.
   */
  spent_tokens_est?: number;
  /** Queued runs only: how many are ahead of it **for its folder**. 0 means
   *  nothing queued is in front of it there — not that it is about to start. */
  queuePosition?: number;
  /**
   * Queued runs only: what it is actually waiting for. Absent on any other
   * status, and absent from a route that did not walk the queue.
   *
   * Read this before `queuePosition`, which is only meaningful under
   * `kind: "folder"` — the two come out of one walk and cannot disagree there.
   */
  queueBlocker?: QueueBlockerDTO;
  /**
   * Where this run sits in the promotion order, ±100, 0 by default. Higher goes
   * first and `created_at` breaks every tie, so the queue is oldest-first among
   * runs nobody has said anything about.
   */
  priority?: number;
  /**
   * The workflow run this one was halted with, or null for every other run —
   * one started outside a workflow, or a member of an instance still going.
   *
   * On the DTO because the run page cannot work it out: a halted member is an
   * ordinary `blocked` or `stopped` row, and the only difference is a join the
   * page has no route for. `reopenRun` refuses one, so this is what keeps the
   * page from offering a button whose whole answer is a refusal.
   */
  haltedWorkflow?: string | null;
  /**
   * The press of Run and the block this run was made for, or null for a run
   * that belongs to no workflow instance — including one whose workflow has
   * been deleted, which takes its instances with it. Mirrors `RunWorkflowOrigin`
   * in `workflows.ts`.
   *
   * Provenance beside `origin`, and like `tasks` it is resolved by the run's
   * own route only: the runs list draws no link and would pay a join a row on a
   * list polled every four seconds. A run that belongs to a workflow also
   * carries `origin` = `workflow`, `orchestrator-block` or `schedule`; this is
   * the half `origin_ref` cannot give, since that holds an instance id, a
   * schedule id or a node id depending on which.
   */
  workflowOrigin?: RunWorkflowOriginDTO | null;
  /**
   * The specialised agent this run was started with, or null for the ordinary
   * run. The run's own frozen copy, so it still names the agent it was given
   * after that agent has been renamed or deleted.
   */
  agent?: RunAgentDTO | null;
  /**
   * Which gate created this run: the form, an approved chat proposal, a press
   * of Run on a workflow, an orchestrator block's own decision, or a schedule
   * firing with nobody present. Null on runs created before it was recorded.
   */
  origin?: RunOriginDTO | null;
  /** The record that authorised it — a proposal, an instance, a schedule. */
  origin_ref?: string | null;
  /**
   * The tasks on the board this run was started for, in the order named; empty
   * for a run that came off no task.
   *
   * Provenance beside `origin`, and deliberately not authority: nothing on the
   * run's loop reads it, finishing does not close them, and the board's own
   * status is each task's. It is resolved by the route rather than being a
   * column on the row, so the titles shown are the tasks' as they stand now —
   * and null on both fields where a task has since been deleted.
   *
   * The runs list does not set it, on `agent`'s argument at a smaller size: only
   * the run's own page draws it, and a per-row resolution costs a query a row on
   * a list polled every four seconds.
   */
  tasks?: RunTaskDTO[];
  /**
   * The stack requests this run is waiting on, set only while its status is
   * `waiting-for-stack`. The run page's card is the one reader, and like `tasks`
   * the list does not set it.
   */
  stackRequests?: StackRequestDTO[];
  /** When an operator last picked this run up again. Never rewrites `origin`. */
  reopened_at?: number | null;
  /**
   * What this run's start read of its repository's git directory, and what
   * its end found changed there. Null for a run that worked outside a
   * repository, or whose start predates the check. The run's own page only.
   */
  gitDir?: GitDirDTO | null;
}

/** Why a git configuration key is watched: what makes the operator's own git run it. */
export type GitDirCommandClassDTO =
  | "fsmonitor"
  | "hooks-path"
  | "config-hook"
  | "attribute-driver"
  | "external-diff"
  | "remote"
  | "signing"
  | "interactive"
  | "gc"
  | "alias"
  | "include"
  | "http";

export type GitDirChangeDTO = "added" | "removed" | "changed";

export type GitDirFindingDTO = (
  | {
      kind: "config";
      commandClass: GitDirCommandClassDTO;
      key: string;
      change: GitDirChangeDTO;
      /** Every value the key has at the end, in git's order; empty when removed. */
      now: Array<{ scope: "local" | "worktree"; origin: string; shown: string | null }>;
    }
  | {
      kind: "hook";
      /** An entry of `<common>/hooks`, or one under `HOOKS_PATH_PREFIX`. */
      name: string;
      change: GitDirChangeDTO;
      executable: boolean;
    }
  | { kind: "attributes"; change: GitDirChangeDTO; driverLines: string[] }
) & {
  /**
   * The submodule git directory it was found in, relative to the common one
   * (`modules/<name>`); absent for the repository's own.
   */
  module?: string;
};

/**
 * What a hook entry's name starts with when it was read from the directory a
 * `core.hooksPath` names rather than from `<common>/hooks`, followed by that
 * directory's real path, a slash and the entry. The directory is in the name
 * so that a `core.hooksPath` repointed elsewhere reads as the old directory's
 * hooks going and the new one's arriving.
 */
export const HOOKS_PATH_PREFIX = "core.hooksPath:";

/**
 * The directory and entry of a hook name under `HOOKS_PATH_PREFIX`, or null
 * for one of `<common>/hooks`.
 */
export function hooksPathEntryOf(name: string): { dir: string; entry: string } | null {
  if (!name.startsWith(HOOKS_PATH_PREFIX)) return null;
  const rest = name.slice(HOOKS_PATH_PREFIX.length);
  // A directory entry has no slash in it, so the last one ends the directory.
  const slash = rest.lastIndexOf("/");
  if (slash < 0) return null;
  return { dir: rest.slice(0, slash), entry: rest.slice(slash + 1) };
}

/**
 * A run's end, compared with its start. `concurrentRunIds` is every other run
 * of this app that worked in the same repository in that time; it can never
 * include the operator, the chat or anything outside this app.
 */
export type GitDirReportDTO =
  | {
      state: "unchanged";
      commonDir: string;
      since: number;
      checkedAt: number;
      /** Where git runs hooks from that was not read, a sentence each; absent when all of it was. */
      notRead?: string[];
    }
  | {
      state: "changed";
      commonDir: string;
      since: number;
      checkedAt: number;
      findings: GitDirFindingDTO[];
      concurrentRunIds: string[];
      notRead?: string[];
    }
  | { state: "unreadable"; commonDir: string | null; reason: string; checkedAt: number };

export interface GitDirDTO {
  /** When the start read it. */
  since: number;
  commonDir: string | null;
  /** Null until the run's end has compared; a run still going has none. */
  report: GitDirReportDTO | null;
}

/**
 * How much of a run's task the *list* carries.
 *
 * Long enough that the line the table truncates at `56ch` and the `title` on it
 * are both still the task rather than a fragment of one, short enough that a
 * hundred of them are not the response. Measured before it existed: 522,541 of
 * a 696,197-byte list was prompts, on a page that polls every four seconds.
 * `GET /api/runs/[id]` is the full-text source and is what the task page reads.
 */
export const MAX_LIST_PROMPT = 400;

/**
 * The task, short enough that a hundred of them are not the response.
 *
 * `MAX_LIST_PROMPT - 1` plus the ellipsis, `clipReason`'s shape, so a clipped
 * value is the marked length rather than one character over it and cannot be
 * mistaken for a whole task. The list truncates the line it draws anyway; what
 * this bounds is the wire. Shared by the runs list and `/runs/live`.
 */
export function clipListPrompt(prompt: string): string {
  return prompt.length <= MAX_LIST_PROMPT
    ? prompt
    : `${prompt.slice(0, MAX_LIST_PROMPT - 1)}…`;
}

/**
 * A run as the runs list and quick open read it, which is less than a run.
 *
 * Its own type rather than a quietly weakened `RunDTO`, because `RunDTO` is what
 * the single-run route ships and that one must keep the whole prompt — a shared
 * shape whose `prompt` had silently become a prefix would be wrong on the page
 * that renders the task in full and correct nowhere it was checked.
 *
 * Three fields are absent rather than clipped. `budget` is the whole normalised
 * policy and `agent` the run's frozen copy of its role, 37KB between them over a
 * hundred rows, and neither list reads either: the list draws status, task,
 * folder, cycles, tokens, spend and what a run is waiting on, and quick open
 * draws an id, a status and a folder. The guards belong to the run's own page,
 * which asks the route that has them.
 *
 * `needs_review_reason` is the third and it is the same argument with a delay
 * on it. It holds up to `MAX_NEEDS_REVIEW_REASON` characters of what an agent
 * said when it could not finish, only the run's own page renders it, and it cost
 * nothing in the payload measured above **only because that capture happened to
 * hold no `needs-review` rows**. A fleet that ends that way puts it back on
 * every row of a list polled every four seconds. A field that is free on one
 * install's data and expensive on the next is not a field this list carries.
 */
export type RunListItemDTO = Omit<
  RunDTO,
  "prompt" | "budget" | "agent" | "needs_review_reason"
> & {
  /**
   * The task, clipped to `MAX_LIST_PROMPT` with a trailing `…` when it did not
   * fit — `clipReason`'s marker, so a shortened value cannot read as a whole
   * one. The hover `title` on the list is therefore a prefix on a long task.
   */
  prompt: string;
  /** Null for a run that is not on the local provider. */
  localReview: LocalReviewDTO | null;
  /** Null for a run Send back did not start. */
  fixChain: FixChainDTO | null;
};

/**
 * One page of the runs list, as `/api/runs` answers it.
 *
 * The three figures beside the rows are the whole of what makes the history
 * reachable: `total` is counted over every run matching the filter rather than
 * over this page, so a page can say what it is a slice of, and `offset`/`limit`
 * are the applied ones rather than the asked-for ones — both are clamped, so a
 * caller that pages off the end is told where it actually landed.
 *
 * `lastBootReconcile` rides along for the runs page's poll and is ignored by
 * every other reader. It is the explanation for the rows in the list, and this
 * is the request that already carries them.
 */
export interface RunListDTO {
  runs: RunListItemDTO[];
  lastBootReconcile: BootReconcileDTO | null;
  total: number;
  offset: number;
  limit: number;
}

/**
 * The model a running run is on, as `resolveLiveModel` reads it off the row.
 *
 * `label` is a model id when `source` is `run`, `local` or `agent`, and words
 * when it is `default` — never a model id this app made up for a run that named
 * none.
 */
export interface LiveRunModelDTO {
  label: string;
  source: "run" | "local" | "agent" | "default";
}

/**
 * One running run's tile on `/runs/live`, as `GET /api/runs/live` answers it.
 *
 * The figures half of the tile; the log half arrives over the page's one
 * stream. Only what the tile draws — the list's own DTO, on the rule the runs
 * list follows, because this is polled every few seconds for every run that is
 * spending.
 */
export interface LiveRunDTO {
  id: string;
  /** Clipped to `MAX_LIST_PROMPT`, as the runs list clips it. */
  prompt: string;
  folder: string;
  work_dir: string | null;
  mountLabel: string | null;
  relPath: string;
  provider: RunProviderDTO | null;
  /**
   * Here and not on a stream frame: a run's model is fixed when it is created,
   * so there is nothing for a stream to push.
   */
  model: LiveRunModelDTO;
  started_at: number | null;
  iterations: number;
  active_iteration: number | null;
  max_iterations: number;
  validation_cycles: number;
  /** `RunDTO.second_guess`: 0 or 1, and added into the cap beside it. */
  second_guess: number;
  /** Finished cycles only, as the CLI's `result` events reported them. */
  spent_usd: number;
  /** Finished cycles' tokens — the only spend a Codex tile can show. */
  spent_tokens: number;
  /**
   * Tokens counted from a Codex cycle's session log when it ended without
   * reporting, which the token limit adds to `spent_tokens`. Shown beside it,
   * as `RunDTO.spent_usd_est` is beside `spent_usd`; 0 for every other provider.
   */
  spent_tokens_est: number;
  /**
   * A Codex cycle in flight, read off its session rollout (`codexRollout.ts`):
   * requests made and tokens used so far. **Null when nothing has been read**,
   * on `cycleTelemetry`'s rule, and always null for any other provider. Tokens
   * only — Codex reports no cost, and none is derived.
   */
  cycleCodex: { requests: number; tokens: number } | null;
  /**
   * Claude Code's own OTLP spend since the cycle in flight started.
   *
   * **Null when nothing has arrived**, never zeroes: a run whose CLI exports no
   * telemetry and a run whose cycle has cost nothing yet are different facts,
   * and only the first is the common one. Never summed with `spent_usd` — see
   * `LiveTelemetry.tsx` for why the two readings overlap.
   */
  cycleTelemetry: { requests: number; costUSD: number; tokens: number } | null;
  /**
   * `contextOccupancy`'s answer cut to what a tile draws: the newest sample.
   * The count is left as it was, so it still says how much there is; a reader that wants the series asks
   * `/api/runs/[id]`. Null when the run has no context record yet.
   */
  context: ContextOccupancyDTO | null;
}

/**
 * Lines a tile on `/runs/live` holds: what the stream opens a tail with and
 * what the page trims it back to as events arrive, one figure for both so a
 * reconnect's tail is the tail the page was already showing.
 */
export const LIVE_TAIL_EVENTS = 50;

export interface LiveRunsDTO {
  runs: LiveRunDTO[];
}

/**
 * The strip at the top of `/runs/live`, keyed on the status each count links
 * to. `waiting-for-stack` is its own count rather than folded into `paused`:
 * the strip links each count to `/runs?status=<key>`, which would not list it
 * under `paused`, and it is the park that waits on a person rather than a clock.
 */
export interface LiveCountsDTO {
  running: number;
  queued: number;
  paused: number;
  "waiting-for-stack": number;
}

/**
 * One sub-agent a running work cycle has started and not yet seen end, as
 * `liveSubagents.ts` folds it out of the CLI's stream.
 *
 * **Live only**, on `RunToolActivityDTO`'s grounds: held in the server's memory
 * for the length of one cycle and never written to `run_events`.
 */
export interface LiveSubagentDTO {
  /** The `Agent` call's own block id — the same for a foreground and a background one. */
  toolUseId: string;
  /** `subagent_type` off the call. Null when the call was not seen. */
  agentType: string | null;
  /** The call's own `description`, or the task's. Null when neither was seen. */
  description: string | null;
  /**
   * Started with `run_in_background`, or moved there by the CLI. Its
   * `tool_result` came back at once and is not its end.
   */
  background: boolean;
  /**
   * When the call was seen being made, when the CLI said its task started, or
   * what a heartbeat's own elapsed figure dates it to. **Null when none of those
   * was seen**, never when this process first heard of it: a duration measured
   * from a late sighting is smaller than the truth and drawn where a measured
   * one would be.
   */
  startedAt: number | null;
}

/** A tile's sub-agent roster: what is running, and how many ended this cycle. */
export interface LiveSubagentsDTO {
  /** Longest-running first; undated ones last. */
  running: LiveSubagentDTO[];
  /** Ended in the cycle in flight, however they ended. Back to 0 when the next one starts. */
  finished: number;
}

/**
 * One frame of `/api/runs/live/stream`.
 *
 * No frame carries an SSE `id:` — the route's docblock says why a reconnect
 * replaces each tail rather than resuming it. `join` is a run's tail whole, and
 * a client holding a tile for that run replaces it; `ready` closes the replay
 * that opens a connection and names every run that is running, so a tile whose
 * run ended while the connection was down is dropped. `tools` and `subagents`
 * are live-only sets, each sent whole whenever it changes and each carried by
 * `join` as well, because neither can be rebuilt from a tail.
 */
export type LiveFrameDTO =
  | { kind: "counts"; counts: LiveCountsDTO }
  | {
      kind: "join";
      runId: string;
      events: RunEventDTO[];
      /** Older events the tail does not hold, by either cap. */
      dropped: number;
      tools: RunToolActivityDTO[];
      subagents: LiveSubagentsDTO;
    }
  | { kind: "ready"; runIds: string[] }
  | { kind: "event"; runId: string; event: RunEventDTO }
  | { kind: "tools"; runId: string; tools: RunToolActivityDTO[] }
  | { kind: "subagents"; runId: string; subagents: LiveSubagentsDTO }
  | { kind: "leave"; runId: string };

/** Mirrors `RunWorkflowOrigin` in `workflows.ts`. */
export interface RunWorkflowOriginDTO {
  workflowId: string;
  workflowName: string;
  instanceId: string;
  nodeName: string;
}

/** Mirrors `RunOrigin` in `orchestrator.ts`; see the column note in `db.ts`. */
export type RunOriginDTO =
  | "form"
  | "chat"
  | "workflow"
  | "orchestrator-block"
  | "schedule"
  | "review-fix";

/**
 * What a run records about the agent it was started as.
 *
 * The agent's own `prompt` is deliberately absent: it is the run's own system
 * prompt, nothing on the run page acts on it, and this payload is polled every
 * three seconds. The name and the description are what a reader needs — the
 * description because it is what the operator read when they chose, so it is
 * what explains the run they are looking at.
 */
export interface RunAgentDTO {
  name: string;
  description: string;
  /** Null means the session ran on the run's own model. */
  model: string | null;
}

/** Mirror of `AgentSpendRow` in `windows.ts`. */
export interface AgentSpendRowDTO {
  agent: string;
  origin: AgentOriginDTO;
  costUSD: number;
  costGuardUSD: number;
  tokens: number;
  entryCount: number;
}

/**
 * What one run's turns cost, split by who produced them.
 *
 * A **fifth** reading of a run's spend and never a correction to any of the
 * other four. It is our price table over the transcripts this run's session
 * wrote — the same source, the same dedupe key and the same cache weighting the
 * dashboard meters use, and the same one `spent_usd_est` already comes from —
 * scoped to one session id and one time range. `runs.spent_usd` stays a floor of
 * what the CLI itself measured, telemetry stays Claude Code's own per-request
 * figure, and no two of the three are ever added: they measure the same work by
 * different routes, so a sum double-counts it.
 *
 * Null on the wire when there is nothing to read — a run with no session id yet,
 * or an unreadable transcript directory. That is "no reading", which the card
 * renders as the hatched indeterminate meter; a run whose agents spent nothing
 * and a run nobody could measure must not look alike.
 */
export interface RunAgentSpendDTO {
  costUSD: number;
  costGuardUSD: number;
  tokens: number;
  entryCount: number;
  /** Everything outside `(main thread)` — a historical name, see `AgentSpend`. */
  delegatedCostUSD: number;
  delegatedCostGuardUSD: number;
  rows: AgentSpendRowDTO[];
  /** The instants the session was read between, so the card can say what it covers. */
  from: number;
  to: number;
  /**
   * True when Settings excludes sub-agent turns from the dashboard totals.
   *
   * This card counts them regardless — it exists to say what the work outside
   * the main thread cost, and a card that silently answered $0 because of a
   * setting about the *meters* would be the worst of both. Carried so the card
   * can say so. That setting keys on the transcript's own `isSidechain`, which
   * is a genuinely delegated turn and is a different question from which agent
   * name a turn carries — so it is untouched by the move to `--agent`.
   */
  excludedFromTotals: boolean;
}

/**
 * Long enough for a sentence-shaped template name, short enough that the picker
 * stays one line. Here rather than in `templates.ts` so the form can bound the
 * input without a client component importing a module that opens SQLite.
 */
export const MAX_TEMPLATE_NAME = 80;

/**
 * A saved task prompt and the guards to run it under.
 *
 * `permissionMode` is top-level here rather than folded into `budget` the way
 * `RunDTO` folds it: on a run that key is a historical record of what was used,
 * on a template it is a setting the operator is choosing again every time they
 * apply it, and the UI has to warn about it separately.
 */
export interface RunTemplateDTO {
  id: string;
  name: string;
  prompt: string;
  /** Null means the template does not name a folder — the form asks for one. */
  mountId: string | null;
  /** Path within the mount. `""` is the mount root, and is not null. */
  folder: string | null;
  isolate: boolean;
  permissionMode: string;
  /**
   * The saved agent a run from this template is started as, by id.
   *
   * An id rather than a copy, unlike `RunDTO.agent`: a template is applied again
   * and again, so it should follow the agent as the operator edits it. A form
   * that cannot find this id in the registry must say so rather than start
   * without one — the run door refuses it by name either way.
   */
  agentId: string | null;
  /**
   * The model a run from this template is started on, or null for none.
   *
   * Free-form — an alias, a full id, or one released after this build — because
   * a list this build knows would refuse next week's. It is a seed on the run
   * form, where the field's own value is what starts the run, and it is
   * *inherited* by `planProposal` and `planNode`, where there is no field.
   */
  model: string | null;
  budget: BudgetPolicyDTO;
  createdAt: number;
  updatedAt: number;
}

/* ------------------------------------------------------------------ */
/* Agents: a saved role a run is started as                            */
/* ------------------------------------------------------------------ */

/** Bounded for the reason a template name is: it is picked out of a list. */
export const MAX_AGENT_NAME = 80;

/**
 * How long an agent's description may be.
 *
 * Not a form-tidiness bound. A registered agent's description is carried in the
 * session's context for the whole run — it is paid for on every request the run
 * makes, and an unbounded one is a cost multiplier with no ceiling on a run
 * whose spend guards are all denominated in dollars.
 */
export const MAX_AGENT_DESCRIPTION = 1_000;

/**
 * A saved agent: a role a run is started as.
 *
 * There is deliberately no tool list, no permission mode and no budget here, and
 * the absence is the design: what a run may do comes from its own guard set and
 * never from the role it takes. The reasoning is in `agents.ts` beside the
 * refusal that enforces it.
 */
export interface AgentDTO {
  id: string;
  name: string;
  description: string;
  prompt: string;
  /** Null means the session keeps whatever model the run already had. */
  model: string | null;
  /**
   * Whether this row can actually be attached to a spawn.
   *
   * False for a row whose description or prompt is empty — the CLI will not
   * register such a member, so a run started as it fails at the spawn. On the
   * DTO because nothing on the page can work it out: the row looks complete
   * either way.
   */
  usable: boolean;
  createdAt: number;
  updatedAt: number;
}

/**
 * An agent definition Claude Code finds on disk that this app did not write.
 *
 * The operator's `~/.claude/agents/` is bind-mounted into the container and a
 * repository's own `.claude/agents/` is in an isolated run's worktree, so both
 * reach every child this app spawns and always have. They are left in play
 * rather than excluded — see `agents.ts` — which makes the saved registry a
 * *part* of the set rather than the whole of it, and this is what a surface
 * reads to say so where an agent is chosen.
 */
export interface AmbientAgentDTO {
  name: string;
  description: string | null;
  /** `user` is `~/.claude/agents`; `project` is a repository's own. */
  scope: "user" | "project";
  path: string;
}

/* ------------------------------------------------------------------ */
/* Workflows: a saved graph of run blocks                              */
/* ------------------------------------------------------------------ */

/** Bounded for the reason a template name is: it is picked out of a list. */
export const MAX_WORKFLOW_NAME = 80;

/**
 * How many blocks one workflow may hold.
 *
 * Every block becomes a run in a single synchronous pass, each claiming a
 * folder, so this bounds what one click can put on the machine at once.
 */
export const MAX_WORKFLOW_NODES = 25;

/**
 * How many runs one orchestrator block may start.
 *
 * Tighter than `MAX_WORKFLOW_NODES` on purpose, and the difference is who wrote
 * them: those blocks are typed by a person one at a time, where these are chosen
 * by a model and start with no approval between the decision and the spawn. The
 * per-block cap an operator sets is what actually bounds a graph; this is the
 * limit on what they may set.
 *
 * Kept at 10 after the taskboard sweep was found filling it: a batch's later
 * siblings conflict at landing more often, and under `MAX_LOOP_RUNS` a wider
 * fan-out buys fewer passes rather than more runs. The measurement is in
 * `docs/agent/workflows-and-schedules/loop-passes.md`.
 */
export const MAX_FAN_OUT = 10;

/**
 * How many inputs one workflow may declare.
 *
 * Every one is a field a person fills in at each press of Run, so the bound is
 * on what the Run control can ask before it stops being a short form and
 * becomes the editor again. Here rather than in `workflowGraph.ts` because the
 * editor and the Run control hold a person to the same number the server does.
 */
export const MAX_WORKFLOW_VARIABLES = 12;

/**
 * The longest name an input may be declared under. It is typed again inside
 * every placeholder that uses it, so it is kept to what reads as one word in a
 * block's task.
 */
export const MAX_VARIABLE_NAME = 40;

/** The longest label Run shows above an input's field: one line, as a block's name is. */
export const MAX_VARIABLE_LABEL = 80;

/**
 * The longest value one input may carry, a saved default included.
 *
 * A value is pasted into a block's task once for every placeholder that names
 * it, and that task goes to an agent on every work cycle, so an unbounded one
 * is billed context nobody chose a size for. 8,000 characters holds a pasted
 * issue or a stack trace, which is what the field is for, and not a file.
 */
export const MAX_VARIABLE_VALUE_CHARS = 8000;

/**
 * The most files one slice on a local block may name. A sanity bound, not a
 * measured one: the prompt aims at `MAX_SLICE_FILES_AIM`, and 6 only keeps a
 * list from being the whole repository. Unmeasured; tune after the experiment.
 */
export const MAX_SLICE_FILES = 6;

/** What the planner is told to aim at: changes of 3 files or fewer are approved far more often. */
export const MAX_SLICE_FILES_AIM = 3;

/** The longest done condition a slice may carry. */
export const MAX_SLICE_DONE_CHARS = 600;

/** A set-aside reason is cut, not refused, at this length. */
export const MAX_FIT_REASON_CHARS = 400;

/** How many tasks one deciding turn may set aside. */
export const MAX_SET_ASIDE = 10;

/** The longest workComplete sentence. */
export const MAX_WORK_COMPLETE_CHARS = 500;

/**
 * How many times an orchestrator block may start its deciding turn again after
 * the turn itself failed having decided nothing.
 *
 * Small for the reason `MAX_REVIEW_FIX_ROUNDS` is: every retry is another billed
 * turn, and a turn that fails three times running is not one a fourth will fix.
 * It is the limit on what a person may set, and the number they set is what
 * actually bounds the block.
 */
export const MAX_TURN_RETRIES = 2;

/**
 * How many passes one loop block may take.
 *
 * The limit on the cap an operator sets, exactly as `MAX_FAN_OUT` is: a loop
 * unrolls into one fresh run per pass, so this bounds what one press of Run can
 * put on the machine over the life of a block whose repetitions nobody watches.
 */
export const MAX_LOOP_PASSES = 20;

/**
 * How many runs one loop block may put on the machine over its whole life.
 *
 * The limit the numbers above cannot state between them, and it exists
 * because they *multiply*. A loop frames a section and repeats the whole of it,
 * so one pass is one run for every run member — **plus, for every orchestrator
 * member, the deciding turn and every run its fan-out cap allows**, because a
 * fan-out cap is what that block may start each time it is reached and a
 * section reaches it once a pass. `MAX_LOOP_PASSES` passes over a section the
 * size of `MAX_WORKFLOW_NODES` is 500 runs before a single orchestrator is
 * counted, and one orchestrator at `MAX_FAN_OUT` adds 200 more — numbers nobody
 * would agree to and nobody typed. Refused at save with the arithmetic spelled
 * out and every factor named, because "60" on its own is a limit the operator
 * cannot act on.
 *
 * Deliberately larger than `MAX_WORKFLOW_NODES`: these runs arrive one pass at
 * a time over hours rather than in one synchronous creating pass, so what this
 * bounds is the bill rather than what a single event-loop turn claims. It is
 * not raised for the fan-out term either — three run blocks and the merge that
 * lands them, at the full 20 passes, is exactly 60, so the ordinary section
 * still clears it and what the term costs is an orchestrator's room, which is
 * the spend the operator has least visibility of.
 */
export const MAX_LOOP_RUNS = 60;

/**
 * What a block *is*.
 *
 * `run` is the original and the default: a fixed task, decided when the graph
 * was written. `orchestrator` is a short agent turn that decides, at the moment
 * the workflow reaches it, which runs to create next — and those runs start
 * without an approval step, because the approval happened when a person saved a
 * graph naming this block's folder, its guard set and its fan-out cap. `merge`
 * spawns no agent of its own: it lands the branches the blocks in front of it
 * left behind, through the same queue the Branches page uses, and its one
 * optional expense is paying a model to reconcile a conflict. `deliver` is its
 * sibling for the other exit: it pushes each branch in front of it to the
 * remote and opens a pull request, through the same `deliverRun` the Land card's
 * Deliver button calls, and spends no model money at all. `loop` repeats one
 * task until the agent reports it done, a pass fails, or one of its two caps is
 * reached — a fresh run per pass, each carrying on the previous pass's branch.
 * `gate` starts nothing and costs nothing: when the instance reaches it, it
 * waits for a person to press Continue, and holds what is behind it until then.
 */
export type WorkflowNodeKind =
  | "run"
  | "orchestrator"
  | "merge"
  | "deliver"
  | "loop"
  | "review"
  | "gate";

/** One branch a review block is judging, as the instance page draws it. */
export interface ReviewItemDTO {
  originRunId: string;
  runId: string;
  status: "reviewing" | "fixing" | "approved" | "set-aside";
  /** Fix rounds started on it so far. */
  round: number;
  /** Why it was set aside, or which fix run is working, or null. */
  note: string | null;
  /** The latest review of it, by id, for a link to its card. */
  reviewId: string | null;
  /**
   * What the repository's verify command last said on its tip, when the block
   * ran it: `ran` false is a check that could not run, which the reviewer was
   * told. Absent on a block that judges by status or command.
   */
  check?: {
    headSha: string | null;
    command: string;
    ran: boolean;
    passed: boolean;
    ending: string;
    reason: string;
    at: number;
  } | null;
  /** Files the diff touched outside its slice's list; null when the run had no slice. Stored apart from the check, which a branch with no verify command lacks. */
  outsideFiles: number | null;
  /** Fix rounds a failed verify command has cost it, at most one. */
  checkFixes?: number;
}

/**
 * How many times a review block may send a rejected branch back for a fix. Each
 * round is a billed run and a billed review per branch, so it is small and it
 * is set on the block by a person.
 */
export const MAX_REVIEW_FIX_ROUNDS = 3;

/**
 * Where a review block's verdict on each branch comes from. `model` is the
 * frontier review, billed per branch. `status` reads how each run ended: a
 * `completed` one is approved and any other ending is set aside, with no model
 * and no spend. `command` runs a verify command saved on the block in each
 * branch's own checkout: exit 0 approves, and anything else — a timeout
 * included — sets the branch aside with the tail of its output.
 *
 * An object keyed on `kind` rather than a bare word, so a source that carries a
 * setting of its own — `command`'s argv line — is one more member here rather
 * than a second field beside this one that every reader has to pair with it.
 *
 * `command` is a person's to save and nobody else's: it is a program this app
 * runs, and `propose_workflow` refuses a graph carrying one by name.
 */
export type ReviewVerdictSourceDTO =
  | { kind: "model" }
  | { kind: "status" }
  | { kind: "command"; command: string };

/** Every `ReviewVerdictSourceDTO` kind, in the order the editor offers them. */
export const REVIEW_VERDICT_KINDS: readonly ReviewVerdictSourceDTO["kind"][] = [
  "model",
  "status",
  "command",
];

/** How a branch is put onto its target. `settings.landStrategy`'s vocabulary. */
export type MergeStrategyDTO = "merge" | "squash";

/**
 * One block of work in a workflow.
 *
 * There is deliberately no budget, permission mode, isolation choice or model
 * here. Those come from `templateId`, or from `settings.chatDefaultGuards` when
 * it is null — always from something a person wrote. A block holds the *work*.
 * That holds for an orchestrator block too: the runs it emits take their guards
 * from the same two places, and nothing it emits can name a third.
 */
export interface WorkflowNodeDTO {
  id: string;
  name: string;
  kind: WorkflowNodeKind;
  /** Null means the block runs under the untemplated guards in Settings. */
  templateId: string | null;
  mountId: string;
  /** Path within the mount. `""` is the mount root, and is a real answer. */
  folder: string;
  /**
   * True when the block works in the folder a press of Run chose from the
   * workflow's `folders`; `mountId`/`folder` then hold the first saved one.
   * Absent is false. Only on a run or orchestrator block.
   */
  followsChosenFolder?: boolean;
  /**
   * A run block's task; an orchestrator block's brief for what to decide.
   */
  task: string;
  /**
   * Standing instructions replacing the template's prompt. For a run block,
   * this block's own prompt; for an orchestrator block, the prompt every run it
   * emits is started with.
   */
  promptOverride: string | null;
  /**
   * A saved agent this block's own child is started as, by id.
   *
   * On the *work* side of the block, beside the mount, the folder and the task,
   * and never on the guard side: an agent holds no tool list and no permission
   * mode, so what it changes is who the child *is* and never what the block may
   * do. It is the block's own rather than its template's — the reason is in
   * `WorkflowNode.agentId`.
   *
   * Null on a merge block always, and naming one there is refused rather than
   * dropped: that block spawns no child, so there is nothing for the agent to
   * be.
   */
  agentId: string | null;
  /**
   * How many runs an orchestrator block may start. Null on a run block, and
   * **never** null on an orchestrator one — a block that starts agents with no
   * approval and no limit is an unbounded number of billed agents from one
   * press of Run, so it is refused at save the way the `no_terminus` pair is.
   */
  fanOut: number | null;
  /**
   * How many times an orchestrator block's deciding turn is started again when
   * the turn itself failed having decided nothing, 0 to `MAX_TURN_RETRIES`.
   * Null on every other kind. Absent is 0: every graph saved before the field
   * existed says nothing here, and the other reading would bill turns nobody
   * agreed to.
   */
  turnRetries?: number | null;
  /**
   * How a merge block lands each branch. Null on every other kind, and never
   * null on a merge one: it is recorded on the graph rather than read from
   * `settings.landStrategy` at Run, so a saved workflow cannot change what it
   * does to a repository because a setting moved underneath it.
   */
  mergeStrategy: MergeStrategyDTO | null;
  /**
   * Whether a merge block may pay a model to resolve a conflict. False on every
   * other kind. On the graph rather than in settings for `merge_queue`'s
   * reason: automatic spend has to be authorised where it can be read back, and
   * saving the workflow with this on *is* that authorisation.
   */
  mergeAutoResolve: boolean;
  /**
   * How many passes a loop block may take. Null on every other kind, and
   * **never** null on a loop one.
   *
   * The `maxIterations`/`maxDurationMinutes` argument applied one level up: a
   * loop manufactures its own next unit of work, so it needs a quantity that
   * moves one way and keeps moving, and this is the only one it has. Refused at
   * save rather than at Run.
   */
  maxPasses: number | null;
  /**
   * Everything this loop's passes may spend together, or null for no cap.
   *
   * Nullable because the pass cap is already the terminus. It is a *bound on
   * repetition*, not a guard on an agent — it can only end the loop earlier, it
   * never reaches a run's own budget, a permission mode or an isolation choice,
   * and it never widens the workflow-wide limit, which still halts the whole
   * instance at every member's cycle boundary.
   */
  maxLoopCostUSD: number | null;
  /**
   * A board condition: repeat until one project's task count has fallen to one
   * of its numbers. Null on every other kind, and null on a loop that sets none.
   *
   * The third terminus and the same kind of number the two above are — it can
   * only ever end the loop earlier, it reaches no guard, and nothing a model
   * emits can widen it. What it adds is an ending an operator can state for
   * "work this project's backlog until it is empty", which the other three
   * cannot: `DONE` is the agent's own opinion and the two caps are running out
   * rather than finishing.
   *
   * Null is off, and every graph saved before this field existed says nothing
   * here — which reads as off, the same way `kind` reads as `run`.
   */
  stopWhenTasks: LoopBoardConditionDTO | null;
  /**
   * The blocks a loop repeats instead of its own task, in pass order.
   * Empty on every other kind, and empty on a loop that repeats itself.
   *
   * **Derived from the loop's `repeats` link**, when it has one, and taken as
   * sent when it has not — which is every graph saved before that link existed
   * and every graph built through the API. A graph that states both and
   * disagrees is refused by name rather than resolved in favour of one.
   *
   * **Empty is what a loop meant before this field existed**, and that reading
   * is the compatibility rule of the whole feature: a graph saved without it
   * repeats the loop block's own task, one run per pass, exactly as it always
   * did. Non-empty means the block starts no run of its own and each pass
   * creates one run per named block instead, in the order the body's own edges
   * give.
   *
   * A list of ids rather than a parent pointer on each member, because the
   * membership is a fact about the loop: the refusals that make a body safe —
   * one body per block, a linear chain, no edge across its boundary — are
   * whole-graph facts, and reading them off a field scattered over the members
   * would be reading them off the wrong record.
   */
  bodyNodeIds: string[];
  /**
   * Which agent CLI does the work: a run block's own run, or every run an
   * orchestrator block emits. Null is the ordinary Claude run. Set by a person
   * on the node and never by a model — an emitted spec cannot name one — and
   * refused on the kinds that start no run.
   */
  provider?: RunProviderDTO | null;
  /**
   * A review block's fix rounds: how many times a branch its frontier review
   * rejects is sent back for a fix and reviewed again. Null on every other kind.
   */
  fixRounds?: number | null;
  /**
   * Where a review block's verdict comes from. Absent and null are `model`, so
   * every graph saved before the field existed keeps its frontier review. Null
   * on every other kind.
   */
  verdictSource?: ReviewVerdictSourceDTO | null;
}

/**
 * One number the loop stops at, and what it counts to get there.
 *
 * `"any"` counts the project whole, which is what the condition asked before it
 * could ask anything else. A named priority counts only that priority, so
 * "under 5 normal ones left" is a sentence the condition can hold.
 */
export interface LoopBoardThresholdDTO {
  priority: TaskPriorityDTO | "any";
  /** How many may be left. An integer ≥ 0; 0 is "until there are none". */
  atMost: number;
}

/** How many thresholds one condition may carry. */
export const MAX_LOOP_BOARD_THRESHOLDS = 5;

/**
 * Which tasks a loop counts, and the numbers it stops at.
 *
 * `statuses` holds only `open` and `claimed`: `done` and `dropped` are counts
 * that only ever grow, so "at most N" against one is true the first time it is
 * asked and stops the loop before its first pass. `normalizeWorkflowInput`
 * refuses them by name rather than dropping them.
 *
 * `folder` is a path *within* the mount, as every other folder on a node is.
 * The board stores a canonical absolute path, so the reader resolves this one
 * through the board's own resolver before it counts — see `loopBoardCount`.
 *
 * **The thresholds are an "or", not an "and"**: the loop stops as soon as any
 * one of them is met. That is the operator's own word for "under 10 left, or
 * under 5 normal ones", and it is also the safe direction — a condition that
 * stops earlier ends a loop that is still billing a run per pass, where an
 * all-of reading would keep one going on a board nobody thought was full.
 */
export interface LoopBoardConditionDTO {
  mountId: string;
  /** `""` is the mount root, which the board holds as its resolved path. */
  folder: string;
  /**
   * Whether folders *under* `folder` count towards the same project.
   *
   * False is how the board itself groups one: tasks filed against
   * `…/terraServe` and `…/terraServe/docs` are two projects on that page, and a
   * loop that silently merged them would be counting a backlog the operator was
   * never shown. **Absent is false**, which is every condition saved before this
   * field existed — the reading every consumer has to take.
   */
  includeSubfolders: boolean;
  /**
   * True when this condition counts the board of the folder a press of Run
   * chose from the workflow's saved `folders`, rather than the project named
   * by `mountId`/`folder`.
   *
   * Absent is false, which is every condition saved before this existed. Like
   * `WorkflowNodeDTO.followsChosenFolder` it still *stores* a concrete
   * `mountId`/`folder` — the first saved folder, written by the normalizer and
   * never typed — so a reader of a saved graph other than instantiation sees a
   * project a person saved. A loop shared across projects needs this: without
   * it the stop rule "this project's board is clear" counts the saved
   * project's board whichever one Run chose, and that is a silent wrong answer
   * rather than an error.
   */
  followsChosenFolder?: boolean;
  statuses: TaskStatusDTO[];
  /**
   * At least one, at most `MAX_LOOP_BOARD_THRESHOLDS`, no priority twice.
   *
   * **Absent beside an `atMost` is the old single-number shape**, and reads as
   * one `any` threshold carrying that number — `boardThresholds` is the one
   * place that reading lives. Stored graphs and stored *instance* snapshots are
   * both read back as they were written, so this field is undefined on a loop
   * saved or started before it existed and nothing re-normalises it on the way.
   */
  thresholds: LoopBoardThresholdDTO[];
}

/**
 * The thresholds a stored condition states, in either shape it may be written.
 *
 * The compatibility reading of the whole feature, and it is a function rather
 * than a normalisation because nothing re-normalises a stored graph: both
 * `rowToWorkflow` and `rowToInstance` hand back the blob's nodes as they were
 * written, so a loop saved against the single-number shape reaches
 * `planLoopPass`, `loopBoardCount` and the editor still carrying it. Reading it
 * in one place is what keeps those three from each having an opinion.
 *
 * The `?.` is load-bearing despite the type: a legacy blob has no `thresholds`
 * at all, and `undefined.length` is the throw that would take the run loop with
 * it. Same reason `advanceLoop` asks `typeof node.maxPasses !== "number"`.
 */
export function boardThresholds(
  condition: LoopBoardConditionDTO,
): readonly LoopBoardThresholdDTO[] {
  if (condition.thresholds?.length) return condition.thresholds;
  const single = (condition as { atMost?: unknown }).atMost;
  return typeof single === "number" ? [{ priority: "any", atMost: single }] : [];
}

/** What a project's board holds right now, in the terms a threshold names. */
export interface LoopBoardCountsDTO {
  /** Every task in the project, whatever its priority. */
  total: number;
  /**
   * One count per priority, all four of them always.
   *
   * Every priority rather than the ones the thresholds happen to name, so the
   * reading and the decision cannot go out of step: a threshold whose count was
   * missing could only be skipped, and a skipped threshold is a loop that runs
   * on past the ending somebody wrote. They are `COUNT(*)`s over an index taken
   * once per pass decision, so the four are not a cost worth trading for that.
   */
  byPriority: Record<TaskPriorityDTO, number>;
}

/**
 * What one loop's board condition counts today, as the validate route says it.
 *
 * Beside the graph's verdict rather than behind it: a graph being drawn is
 * invalid for most of the time somebody is drawing it, and a picker that blanked
 * its figure until every *other* block was finished would show an absence
 * exactly where the number is the point. `counts` and `error` are the two halves
 * of `LoopBoardReading`, which is what the editor is being handed.
 */
export interface LoopBoardReadingDTO {
  nodeId: string;
  /** Null when this app could not count the project — `error` says why. */
  counts: LoopBoardCountsDTO | null;
  error: string | null;
}

export interface WorkflowEdgeDTO {
  /** The block that must settle first — or, on a `repeats` link, the loop. */
  from: string;
  /** The block that starts once it has — or the section's first block. */
  to: string;
  /**
   * What the arrow means. Two of the three are dependencies; `repeats` is not.
   *
   * `repeats` may only leave a loop block, and there is at most one of them per
   * loop. It states **containment**: `to` is the first block of the section the
   * loop repeats, and the section is `to` plus everything linked after it. It
   * is never a run dependency — the run it names is created once per pass by
   * the loop, so anything waiting on it would wait for ever — and it is what
   * `bodyNodeIds` is derived from.
   */
  edge: "on-success" | "on-finish" | "on-failure" | "repeats";
  /**
   * Whether `to` carries on `from`'s branch instead of cutting its own. Always
   * false on a `repeats` link, which starts no run and hands over no branch.
   */
  continueBranch: boolean;
}

/**
 * Limits on a whole press of Run, as against one block's.
 *
 * Every field nullable and `null` means off, this app's standing rule for a
 * budget field. There is deliberately no cycle or time limit here: an instance
 * is a finite graph whose members each carry their own terminus, so it needs no
 * monotone quantity of its own to be sure of ending.
 */
export interface InstanceBudgetDTO {
  maxInstanceCostUSD: number | null;
  /** 0–1. The form asks for a percentage. */
  maxSessionFraction: number | null;
  maxWeeklyFraction: number | null;
}

/**
 * How often a workflow starts itself.
 *
 * Three plain choices rather than a cron expression, so that the page can render
 * the rule back in words *and* state the instant it next means — an operator who
 * cannot verify a schedule at a glance will not leave an unattended agent behind
 * it. The mirror of `ScheduleSpec` in `schedules.ts`.
 */
export type ScheduleSpecDTO =
  | { kind: "everyHours"; hours: number; anchorAt: number }
  | { kind: "daily"; minutes: number }
  | { kind: "weekly"; weekday: number; minutes: number };

/** What the last fire decision came to. See `ScheduleOutcomeCode`. */
export type ScheduleOutcomeCodeDTO =
  | "started"
  | "overlap"
  | "unbudgeted"
  | "refused"
  | "missed";

/**
 * A workflow's schedule, and the evidence an operator needs to trust it.
 *
 * `nextFireAt` is an absolute instant rather than "in about an hour", and
 * `lastCode`/`lastReason`/`streak` are what it last did — a schedule whose
 * skips are invisible is one that looks like it is working while it does
 * nothing.
 */
export interface WorkflowScheduleDTO {
  spec: ScheduleSpecDTO;
  /** The IANA zone the wall-clock times in `spec` are read in. */
  timeZone: string;
  paused: boolean;
  /** The recurrence in words, zone included. */
  description: string;
  /** Null when it cannot be worked out — never a plausible stand-in instant. */
  nextFireAt: number | null;
  lastCode: ScheduleOutcomeCodeDTO | null;
  lastReason: string | null;
  lastAt: number | null;
  /** The occurrence `lastCode` is about, which is not when it was recorded. */
  lastFireAt: number | null;
  lastInstanceId: string | null;
  /** Consecutive outcomes with the same code, collapsed into one state. */
  streak: number;
  streakSince: number | null;
  /** Why it cannot fire as things stand — a cleared budget — or null. */
  refusal: string | null;
}

/**
 * One folder a workflow is saved against, as the Run control and the editor
 * read it. `mountId` and `folder` are what a press of Run sends back, exactly;
 * `label` is for reading and is never sent.
 */
export interface WorkflowFolderDTO {
  mountId: string;
  folder: string;
  label: string;
}

/**
 * One free-text input a workflow asks for at Run, as it is saved.
 *
 * Code calls these variables and the pages call them inputs: `WorkflowInput`
 * is already the name of the save form's own type.
 */
export interface WorkflowVariableDTO {
  /** What a placeholder names it by, `{{name}}`. Case-sensitive, unique on the workflow. */
  name: string;
  /** What Run shows above the field. `""` shows the name instead. */
  label: string;
  /** Whether a press of Run is refused while its value is empty. */
  required: boolean;
  /** What a press that sends nothing for it gets, and all a schedule ever gets. `""` is none. */
  defaultValue: string;
}

/**
 * What an input is called wherever a person reads it: its label, or its name
 * when it was saved without one. One function so a refusal, the Run control
 * and the instance page cannot name the same input two ways.
 */
export function variableDisplayName(
  variable: Pick<WorkflowVariableDTO, "name" | "label">,
): string {
  return variable.label || variable.name;
}

/**
 * The value one press of Run resolved for one input. `label` is copied at the
 * press, so the instance page reads as it did then after the workflow is edited.
 */
export interface WorkflowVariableValueDTO {
  name: string;
  label: string;
  value: string;
}

/** A press of Run that would be refused, and the earlier press it is refused on account of. */
export interface WorkflowStartRefusalDTO {
  /** The saved folder a press against would be refused, or null when none are saved. */
  folder: Pick<WorkflowFolderDTO, "mountId" | "folder"> | null;
  /** `startWorkflow`'s own sentence. */
  reason: string;
  /** The instance still going in a folder this press would share. */
  instanceId: string;
}

export interface WorkflowDTO {
  id: string;
  name: string;
  nodes: WorkflowNodeDTO[];
  edges: WorkflowEdgeDTO[];
  instanceBudget: InstanceBudgetDTO;
  /**
   * The folders Run chooses among, in saved order; the first is the one a
   * schedule uses. Empty on a workflow whose blocks each name their own.
   */
  folders: WorkflowFolderDTO[];
  /**
   * The inputs Run asks for, in saved order, which is the order it asks in.
   * Empty on a workflow that declares none, whose Run asks nothing.
   */
  variables: WorkflowVariableDTO[];
  createdAt: number;
  updatedAt: number;
  /**
   * Runs and blocks from this workflow that have not finished, across every
   * press of Run still going. Empty on most reads.
   */
  liveRunCount?: number;
  /**
   * The presses of Run that would be refused right now because an earlier one
   * still works in a folder they would — at most one per saved folder, or one
   * with a null `folder` on a workflow that saves none. Empty when Run is free
   * whichever folder is picked. A reading, never the gate: `startWorkflow`
   * asks again when Run is pressed.
   */
  startRefusals: WorkflowStartRefusalDTO[];
  /** When it was last started, or null if it never has been. */
  lastRunAt?: number | null;
  /** Null when nothing starts this workflow but a person. */
  schedule?: WorkflowScheduleDTO | null;
  /**
   * Why a schedule on this workflow would be refused as things stand, or null.
   *
   * The server's own `scheduleRefusal(workflow)`, sent so the schedule card can
   * say so before it offers a form that would only be answered with it — and so
   * the browser decides nothing about it. A reading and never the gate: the same
   * check runs again when a schedule is saved and at every fire. Distinct from
   * `schedule.refusal`, which is about a schedule that already exists.
   */
  scheduleRefusal: string | null;
}

/**
 * A workflow as the workflows list and quick open read it, which is less than a
 * workflow.
 *
 * Its own type rather than a quietly weakened `WorkflowDTO`, for the reason
 * `RunListItemDTO` is one: `WorkflowDTO` is what the detail route, the editor
 * and the duplicate route ship, and all three need the whole graph to do their
 * job — a shared shape whose `nodes` had silently become optional would be
 * wrong on the page that draws the canvas and correct nowhere it was checked.
 *
 * The graph's fields are absent rather than clipped, and a node's body is why. A node
 * holds a task prompt, so the graph is nearly the whole response: measured over
 * two saved workflows, `nodes` was 28,934 bytes of 30,290, `edges` 513 and
 * `instanceBudget` 156. Neither reader opens any of them — the list prints a
 * block count in one column and quick open prints the same count as a detail
 * line — and the list polls every ten seconds, so what was being carried was a
 * graph that grows without bound in service of one integer. `nodeCount` is that
 * integer, and the same two workflows come to 471 bytes. The graph and the
 * instance budget belong to the workflow's own pages, which ask the route that
 * has them.
 */
export type WorkflowListItemDTO = Omit<
  WorkflowDTO,
  | "nodes"
  | "edges"
  | "instanceBudget"
  | "scheduleRefusal"
  | "folders"
  | "variables"
  | "startRefusals"
> & {
  /** How many blocks the saved graph holds. Both lists print exactly this. */
  nodeCount: number;
  /**
   * The newest press of Run, null if there has never been one.
   *
   * Three fields rather than an instance: the list links it and names how it
   * ended, and nothing else. `status` is the derived reading
   * `WorkflowInstanceDTO.status` explains — read and shown here, never acted on.
   */
  lastInstance: WorkflowLastInstanceDTO | null;
};

export interface WorkflowLastInstanceDTO {
  id: string;
  createdAt: number;
  status: WorkflowInstanceDTO["status"];
}

/**
 * One thing an instance member starts after, and on what condition.
 *
 * `edge` is the condition the saved link carries — `RunDependencyDTO.edge`'s two
 * answers — and null for a wait with no link behind it: the orchestrator block
 * that decided on a run, or the loop that created the entry of a pass. The page
 * words it and never decides on it; whether the condition is met is
 * `edgeSatisfied`'s, in the run loop.
 */
export interface WorkflowInstanceWaitDTO {
  nodeId: string;
  edge: "on-success" | "on-finish" | "on-failure" | null;
}

/**
 * One block of an instance, and what became of its run.
 *
 * `run` is null when the run row has gone — the mapping is a historical record
 * and says so, rather than dropping the block out of the instance.
 *
 * `emittedBy` names the orchestrator block that created this run, for a row that
 * was not in the saved graph at all. Null for a block a person wrote.
 */
export interface WorkflowInstanceNodeDTO {
  nodeId: string;
  nodeName: string;
  position: number;
  runId: string;
  /** The files and done condition a local block's slice carried; absent for any other run. */
  slice?: { files: string[]; done: string } | null;
  run: {
    status: RunDTO["status"];
    stopReason: string | null;
    iterations: number;
    maxIterations: number;
    /** `RunDTO.validation_cycles`: the cap drawn here is the sum of the two. */
    validationCycles: number;
    /** `RunDTO.second_guess`, and in the same sum. */
    secondGuess: number;
    /** The cycle open right now. See `fmtCycleInFlight` — never added to the count. */
    activeIteration: number | null;
    startedAt: number | null;
    /** Null for a mount that has since been removed; `relPath` is then absolute. */
    mountLabel: string | null;
    relPath: string;
    /**
     * Null for a member spawned as a provider that reports no cost — see
     * `providerReportsSpend`. `runs.spent_usd` holds 0 for those and it is a
     * null in disguise; the cell draws `—`.
     */
    spentUSD: number | null;
  } | null;
  /** What this block was told to start after, from the instance's graph. */
  waitsFor: WorkflowInstanceWaitDTO[];
  /**
   * The orchestrator block that decided on this run, or null for a block of the
   * saved graph. Nobody approved the runs this names — see the orchestrator
   * block invariant — so the page lists them apart from the graph's own.
   */
  emittedBy: string | null;
  /**
   * Which loop, which pass and which block of the section this run is, or null.
   *
   * Read off the member id by `passMemberIn`, the one reader of the format
   * `passMemberId` writes — never re-derived from a count, because a member
   * whose run row has been deleted is then an empty place in its pass rather
   * than a pass that shortens every one after it. A second parser of it on the
   * page is how a three-pass loop over a two-block section comes to be drawn as
   * six passes.
   *
   * Null on a run of the saved graph and on anything an orchestrator block of
   * the graph started, which is the same "this is not part of a pass" either
   * way. A run an orchestrator *member* started carries the member's own pass,
   * because it is work that pass caused and its cost is that pass's.
   */
  passMember: PassMemberDTO | null;
  /**
   * The operator carried the workflow on past this run — its own status is
   * unchanged, and nothing in the workflow waits on it or lands its branch.
   */
  leftBehind: boolean;
}

/**
 * Which loop, which pass and which block of a section one row belongs to.
 *
 * `bodyNodeId` is null for the one spelling that names no block — what a loop
 * wrote when it held a task of its own and repeated *that*. Nothing writes it
 * any more, but an instance carries a copy of the graph it started from, so a
 * loop that has been repeating since before a loop became a region is read back
 * from one and its rows are still in the database.
 */
export interface PassMemberDTO {
  loopNodeId: string;
  pass: number;
  bodyNodeId: string | null;
}

/**
 * One block of an instance that never became a run.
 *
 * An orchestrator turn — with its own spend, which is never a run's — a merge
 * block, a loop block, which is not a run either but creates one per pass, or a
 * block that was never created because the block in front of it had nothing to
 * hand it. All four are here for the same reason: a block that simply disappears
 * from the instance is indistinguishable from one still waiting.
 */
export interface WorkflowInstanceBlockDTO {
  nodeId: string;
  nodeName: string;
  position: number;
  kind: WorkflowNodeKind;
  status:
    | "waiting"
    | "thinking"
    | "looping"
    | "emitted"
    | "failed"
    | "blocked"
    | "not-needed";
  /**
   * When a gate was reached and began waiting for a person, or null. Only a
   * gate ever has one, and it is set while the row is still `waiting`: a gate
   * that has not been reached is `waiting` with this null, which is the
   * difference between "held, press Continue" and "not there yet".
   */
  heldAt: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  /**
   * The turn's own cost. Never added to a run's spend or to a meter.
   *
   * **Null when nothing measured it** — a turn killed, crashed or timed out
   * before its `result` event never reported a cost, and the tokens it burned
   * first were still billed. The cell renders `—` for that, on the rule the
   * runs list already follows: `$0.00` is a measurement claim nobody made.
   */
  costUSD: number | null;
  /**
   * True when a turn of this block ended without reporting a cost. Set even
   * when `costUSD` is non-null, which is a block whose other turns reported:
   * the figure is then a floor rather than the block's bill.
   */
  costUnknown: boolean;
  /**
   * How many runs this block decided on — passes, for a loop block. 0 is a real
   * answer, not "not yet". An orchestrator block's figure counts every spec it
   * emitted whether or not the spec then became a run; `started` counts those
   * that did.
   */
  emitted: number;
  /**
   * How many runs exist that this block created. Below `emitted` on an
   * orchestrator block when a decided spec could not be started, and `notes`
   * then says why. A review block's fix runs and a loop's members count here
   * too, and the page reads it for neither.
   */
  started: number;
  /**
   * Whether the turn ever called `emit_runs`. The two ways a block starts
   * nothing read alike without it: one decided there was nothing worth doing,
   * the other never reached a decision.
   */
  decided: boolean;
  /** Tasks the deciding turn set aside. A record only: nothing is written to the board. */
  setAside?: {
    taskId: string;
    taskTitle: string | null;
    decision: "needs-frontier" | "needs-operator";
    reason: string;
  }[];
  /** What the turn said it checked when it declared the work complete, or null. */
  workComplete?: string | null;
  /**
   * What the turn replied, verbatim — the block's own account of what it
   * emitted and what it left out. Null on a turn that failed or said nothing.
   */
  reply: string | null;
  /**
   * What this app recorded about the turn: an `emit_runs` it refused, a tool
   * call the CLI declined, an instance guard it could not read. Separate from
   * `reply` because one is the model's voice and one is ours, and separate from
   * `error` because neither is the turn failing.
   */
  notes: string[];
  /** Branches a merge block put onto their target. 0 on every other kind. */
  branchesLanded: number;
  /**
   * Branches a merge block could not land — including the ones it never
   * attempted because the checkout stopped the whole repository. Counted apart
   * from `branchesLanded` rather than subtracted from it, because a block that
   * landed three of four is not the same fact as one that landed three of three.
   */
  branchesFailed: number;
  /**
   * A review block's branches, one per run it was handed. Empty on every other
   * kind. `runId` is the branch's current last link — a fix run once one has
   * been started — and `originRunId` the run the review began with.
   */
  reviewItems: ReviewItemDTO[];
  error: string | null;
  waitsFor: WorkflowInstanceWaitDTO[];
  /**
   * The section this loop repeats, in the order a pass creates it.
   *
   * Empty on every other kind, and on a loop read back from an instance written
   * before a loop framed a section. It is the *instance's* copy of the graph, so
   * editing the workflow afterwards cannot reorder a pass that already ran — and
   * it is what puts a pass's members in order on the page, rather than a second
   * ordering rule that could disagree with the one the pass actually used.
   */
  bodyNodeIds: string[];
  /**
   * A loop's own caps, off the same snapshot, so the page can say how far
   * through them it got. Null on every other kind — and `maxPasses` is also
   * null on a loop written before the cap was saved with it.
   */
  maxPasses: number | null;
  maxLoopCostUSD: number | null;
  /**
   * The pass this loop was asked to end after, or null for no request. Set by
   * "Stop after this pass" and cleared by "Keep going"; left on a loop that has
   * ended, where the stop sentence says whether it was what ended it.
   */
  stopAfterPass: number | null;
  /** Which pass this ledger row is a member of — see `PassMemberDTO`. */
  passMember: PassMemberDTO | null;
}

/** One thing holding a workflow run up — see `pickUpsOf`. */
export type WorkflowPickUpDTO =
  | {
      kind: "run";
      runId: string;
      nodeName: string;
      status: RunDTO["status"];
      /** Why it cannot be left behind, or null when it can. */
      leaveBehindRefusal: string | null;
    }
  | {
      /** A merge or deliver block that failed; the page words the press by `kind`. */
      kind: "merge" | "deliver";
      nodeId: string;
      nodeName: string;
      error: string | null;
      /** Why it cannot be retried, or null when it can. */
      retryRefusal: string | null;
    }
  | {
      /** An orchestrator block whose deciding turn failed. */
      kind: "orchestrator";
      nodeId: string;
      nodeName: string;
      error: string | null;
      /** Why its turn cannot be run again, or null when it can. */
      retryRefusal: string | null;
    }
  | {
      /**
       * A stopped loop whose latest pass would now go through, or `pass` 0: a
       * loop that failed before it had a pass, which carrying on releases again.
       */
      kind: "loop";
      nodeId: string;
      nodeName: string;
      pass: number;
      /** Why it cannot be carried on, or null when it can. */
      refusal: string | null;
    };

export interface WorkflowInstanceDTO {
  id: string;
  workflowId: string;
  /** The workflow's name when Run was pressed; it may have been renamed since. */
  workflowName: string;
  createdAt: number;
  /**
   * Four of the six are derived from the members rather than written, because
   * nothing would run the pass that wrote them: a signalled child takes seconds
   * to die, and a graph whose last member settles has nobody left to close it
   * out. `stopping` and `stopped` are one halted row either side of its last
   * live member; `started`, `finished` and `blocked` are one unhalted row —
   * still working, reached its end, or had part of it written off because
   * something in front of it satisfied nothing.
   *
   * `finished` is about the graph, not about the work: how a member ended is on
   * the member's own row.
   */
  status:
    | "started"
    | "finished"
    | "blocked"
    | "failed"
    | "stopping"
    | "stopped";
  error: string | null;
  /**
   * Who pressed Run: a schedule firing with nobody present, or a person. An
   * instance stored with no origin predates the column, when only a person
   * could press it, and reads `workflow`.
   */
  origin: "workflow" | "schedule";
  /**
   * Whether this press was the approval of a chat's card: the operator
   * pressed, and the text of the inputs below was written by a model. False
   * for a press typed on the workflow's page and for a schedule's.
   */
  proposedByChat: boolean;
  /** When the halt closed the door — not when the last child died. */
  stoppedAt: number | null;
  /**
   * What halted it. The way a member can end that is *not* here — stopped on
   * its own run page — is not an instance-level event and reads null.
   *
   * `fleet` is an operator's stop that was not aimed at this workflow: one
   * install-wide stop took every run in flight, this one among them. Kept apart
   * from `operator` because afterwards that is the only difference an operator
   * can still see.
   */
  stopCause: "operator" | "guard" | "fleet" | null;
  /** A guard's verdict in full. Null for an operator's stop, which needs none. */
  stopReason: string | null;
  /** Members that have not finished. Non-zero for as long as `stopping` is. */
  liveRunCount: number;
  /**
   * Members that never ran, because something in front of them did not satisfy
   * its edge. What `blocked` is counted from, and what says how much of the
   * graph is missing rather than merely that some of it is.
   */
  blockedCount: number;
  /** The limits it was started under — a copy, not the live workflow's. */
  instanceBudget: InstanceBudgetDTO;
  /** The saved folder this press of Run chose, or null if it chose none. */
  chosenFolder: WorkflowFolderDTO | null;
  /**
   * What this press of Run resolved for each input the workflow declared then,
   * in declared order. Empty when it declared none. A record: the blocks
   * already hold these values in their task text.
   */
  variableValues: WorkflowVariableValueDTO[];
  /**
   * What its blocks have spent together.
   *
   * Two figures, never one. `spentUSD` is the sum of what each block's own CLI
   * measured and is a **floor** — a cycle in flight has reported nothing and
   * contributes zero for its whole duration. `spentGuardUSD` is what the guard
   * acts on: that, plus reconciled estimates for killed cycles, plus what
   * telemetry says the cycles in flight have cost so far. Neither is ever added
   * to a dashboard meter or to `runs.spent_usd`. Both include what this
   * instance's orchestrator blocks spent deciding, which belongs to the same
   * press of Run — the part of it a CLI reported in the first figure, our own
   * price for the part none did in the second.
   */
  spentUSD: number;
  spentGuardUSD: number;
  /**
   * Members and blocks whose spend was never measured at all, and which
   * therefore appear in neither figure as themselves.
   *
   * Non-zero means `spentUSD` is not the instance's bill and the page must not
   * call it one — a block whose turn died before reporting, or a member on a
   * provider that reports no cost. Zero is a complete reading, not an absent
   * one; a graph that spent nothing still reads 0 here.
   */
  spentUnmeasured: number;
  /**
   * How many members and blocks could have reported a cost at all. The
   * denominator for the one above, so "three reported nothing" can be read as
   * coverage rather than as a number with nothing to size it against.
   */
  spentSubjects: number;
  nodes: WorkflowInstanceNodeDTO[];
  /** Blocks that are not runs: orchestrator turns, and blocks never created. */
  blocks: WorkflowInstanceBlockDTO[];
  /** What is holding this run up, one obstacle at a time — empty when nothing is. */
  pickUps: WorkflowPickUpDTO[];
}

/**
 * A tool call this run has not come back from, as of the CLI's last word on it.
 *
 * **Live only — no row in `run_events` corresponds to one of these.** Claude
 * Code says a tool is still running every 30 seconds for as long as it is, so a
 * build that ran for twenty minutes is forty statements of the same fact, and
 * an hour later every one of them is worthless. What the operator wants from it
 * — that the cycle which has printed nothing for eight minutes is inside
 * something rather than wedged — expires the moment the tool answers.
 */
export interface RunToolActivityDTO {
  /**
   * The id of the call itself, never the heartbeat's own — the CLI spells that
   * `<tool_use_id>-heartbeat-<n>` and mints a new one every 30 seconds.
   */
  toolUseId: string;
  /**
   * The name the log already used for this call where the cycle saw it made,
   * and the CLI's own word otherwise. The two disagree: a `Task` call arrives
   * on the heartbeat as `Agent`, and one page must not have two names for one
   * call.
   */
  name: string;
  /** What the call was about, as `toolArgs` renders it. Null if it was unseen. */
  command: string | null;
  /**
   * When the tool started, derived once from the first heartbeat's own elapsed
   * figure and never recomputed — see `toolProgressReading`.
   */
  startedAt: number;
  /**
   * When the last heartbeat arrived. A reading, not a claim: this app learns
   * that a tool ended from the result that answers it, and a cycle killed
   * mid-call never sends one.
   */
  seenAt: number;
  /**
   * Set while the CLI is retrying a sub-agent's API call rather than working.
   * Null on an ordinary heartbeat, which is every one this app has measured.
   */
  retry: { attempt: number; maxRetries: number } | null;
}

export interface RunEventDTO {
  id?: number;
  runId: string;
  ts: number;
  kind:
    | "status"
    | "log"
    /** The main thread's own words. Never a delegated turn's — see `subagent`. */
    | "assistant"
    /**
     * What a sub-agent said, forwarded by `--forward-subagent-text`.
     *
     * Its own kind rather than an `assistant` event with a flag on it, because
     * three readers must not be able to disagree about which voice a line is:
     * `cycleOutputs` takes the last `assistant` text as the cycle's report, the
     * log sets the two differently, and the orchestrator's `DONE` test runs
     * against the main thread's text alone.
     */
    | "subagent"
    | "tool"
    /**
     * A tool call that came back an error, named with the command it failed on.
     *
     * Its own kind rather than a flag on `tool` for `subagent`'s reason: a call
     * and its outcome are two statements, the log sets them differently, and a
     * failure filed as a call is a row an operator reads as an attempt that
     * went fine. Errors only — a successful result is not recorded at all.
     */
    | "tool_error"
    /**
     * A tool call that failed for a sandbox reason, carrying the words that
     * said so.
     *
     * Its own kind rather than a flag on `tool_error`, and emitted *beside* one
     * rather than instead of it, because the two answer different questions and
     * an operator asks the second one about a whole run: `kind = 'sandbox'` is
     * "did the policy refuse anything here", where the failure itself stays
     * where every other failed call is. It is also the one class of tool failure
     * that reaches stdout, for the reason a tripped guard does — a fleet whose
     * allowlist is too narrow fails inside tool calls nobody is reading.
     */
    | "sandbox"
    | "iteration"
    | "budget"
    | "result"
    | "handoff"
    | "land"
    // The other exit. `land` is work entering the operator's own
    // checkout; `deliver` is it leaving the machine for a remote.
    | "deliver"
    | "review"
    | "error"
    | "replay-complete"
    /**
     * What the run is inside right now, as a whole set rather than a delta.
     *
     * A frame the SSE route makes up, like `replay-complete`, and the second
     * one that is never a row: it carries `RunToolActivityDTO[]` under `tools`
     * and it is sent without an `id:` line, so it cannot advance a client's
     * replay cursor past events that *are* rows. The set is whole on every
     * frame because a page that joins late has no deltas to catch up on.
     */
    | "tool-activity";
  payload: Record<string, unknown>;
}

/* ------------------------------------------------------------------ */
/* Reviewing and landing a run's work                                  */
/* ------------------------------------------------------------------ */

export type DiffFileStatusDTO =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "changed";

export interface DiffFileDTO {
  path: string;
  oldPath: string | null;
  status: DiffFileStatusDTO;
  /** Null for a binary file — git reports no line counts for one. */
  added: number | null;
  deleted: number | null;
  binary: boolean;
  /** Null when the patch was left out, by the budget or by a read that failed. */
  patch: string | null;
  patchTruncated: boolean;
}

export interface RunDiffDTO {
  /** `range` is exact; `worktree` includes the operator's own edits. */
  kind: "range" | "worktree" | "none";
  reason: string | null;
  base: string | null;
  branch: string | null;
  /**
   * Set when the diff is measured from the target commit a merge brought into
   * the branch rather than from `base`, so the target's own changes are not
   * counted as the run's.
   */
  measuredFrom: { merge: string; commit: string; target: string } | null;
  /** The commit `branch` pointed at when the diff was taken; null without a range. */
  head: string | null;
  files: DiffFileDTO[];
  filesChanged: number;
  added: number;
  deleted: number;
  /** Files listed without a patch, for the budget or for a failed read. */
  omittedPatches: number;
  /** Why no file has a patch when git could not give them; null when only the budget left files out. */
  patchFailure: string | null;
  uncommitted: string[];
  caveat: string | null;
}

/**
 * One file a run's tool events named, collapsed over the calls that named it
 * the same way.
 *
 * A row is an *attempt*: `run_events` records a tool call when it is made and a
 * result only when it failed, so nothing here says the call worked. The header
 * carries that hedge once rather than every row carrying a mark it cannot
 * honestly draw.
 */
export interface RunTouchDTO {
  /**
   * Relative to the run's checkout where it fell inside one, and the absolute
   * path where it did not — which is what `outside` distinguishes.
   */
  path: string;
  /** Matched neither `runs.work_dir` nor `runs.folder`. */
  outside: boolean;
  /** The tool's own name, as the CLI reported it. */
  tool: string;
  /** The sub-agent's own name, when the `Task` call that opened it was seen. */
  subagent: string | null;
  /** Set on any delegated call, named or not. */
  parentToolUseId: string | null;
  calls: number;
}

/**
 * One file-naming tool call, in the order the run made it.
 *
 * The uncollapsed form of `RunTouchDTO` and deliberately not a superset of it:
 * there is no `calls`, because a step *is* one call, and a file read forty times
 * is forty of these. That is the unit the replay steps through, and it is not
 * the unit the table draws.
 *
 * **Position is the array index and is not a field.** The wire order is the
 * sequence, so a number beside it would be a second thing that can disagree
 * with the first — and the one the surface would read is the one that got it
 * wrong.
 *
 * A step is an *attempt*, on `RunTouchDTO`'s own grounds: a result is stored
 * only when the tool failed and carries no id joining it back. Nothing here may
 * grow a field that could be read as an outcome.
 */
export interface RunTouchStepDTO {
  /** Relative to the checkout, or absolute when `outside` — `RunTouchDTO`'s rule. */
  path: string;
  /** Matched neither `runs.work_dir` nor `runs.folder`. */
  outside: boolean;
  /**
   * When the call was recorded. Ordering is the array's, never this: several
   * calls routinely share a millisecond.
   */
  at: number;
  /** The tool's own name, as the CLI reported it. */
  tool: string;
  /** The sub-agent's own name, when the `Task` call that opened it was seen. */
  subagent: string | null;
  /** Set on any delegated call, named or not. */
  parentToolUseId: string | null;
}

/**
 * What a run's tool events say it touched.
 *
 * Four answers rather than one plus an empty list, because "swept", "made no
 * file-naming call" and "no such run" are three different facts that all render
 * as nothing at all. An empty list standing for any of them reads as a run that
 * touched nothing.
 */
export type RunTouchedDTO =
  | {
      /** Terminal and past `eventRetentionDays`, so its events were deleted. */
      kind: "swept";
      horizonDays: number;
    }
  | { kind: "empty"; cycles: number }
  | { kind: "none"; reason: string }
  | { kind: "report"; touches: RunTouchDTO[]; cycles: number };

/**
 * One billed Claude invocation about a run, outside its work cycles: a review
 * of what it changed, or a resolution of a merge conflict on its branch.
 */
export interface RunReviewDTO {
  id: string;
  kind: "review" | "resolve";
  createdAt: number;
  finishedAt: number | null;
  status: "running" | "completed" | "failed";
  model: string | null;
  /** Never added to `RunDTO.spent_usd` — a review is not a work cycle. */
  costUSD: number;
  tokens: number;
  text: string | null;
  error: string | null;
  diffFiles: number;
  diffShown: number;
  truncated: boolean;
  /**
   * Of the files a review asked for a verdict was not shown, the ones it did
   * not read either. Null when that was not recorded.
   */
  unread: string[] | null;
  /** The files a resolution was handed. Empty for a review. */
  paths: string[];
  /**
   * `approve`, `reject` or `escalate` from a review of a branch a local model
   * wrote on, which is the answer Land and Deliver wait for. Null for every
   * other review, and for one that gave no clear answer.
   */
  verdict: string | null;
  /**
   * `command` when the verify command failed and wrote this rejection with no
   * model asked; null for a model's review and for a resolution.
   */
  checkedBy: "command" | null;
  /**
   * What a completed resolution changed on the branch, against the branch as it
   * stood before the merge. Null while it is running, when it failed, and for a
   * review — and for resolutions made before this was recorded.
   */
  changed: ResolutionChangeDTO | null;
}

/** `GET /api/runs/[id]/review`. */
export interface RunReviewListDTO {
  reviews: RunReviewDTO[];
  /** The verify command running ahead of a review, before any row exists. */
  preReview: { checking: boolean; error: string | null };
  /**
   * Send back on the latest review: null when it is not a local model's
   * rejected branch at all, so the card draws no control; otherwise the round a
   * press would start and, when it cannot, why.
   */
  sendBack: { refusal: string | null; round: number; maxRounds: number } | null;
}

export interface ResolutionChangeDTO {
  commit: string;
  files: DiffFileDTO[];
  omittedPatches: number;
  patchFailure: string | null;
}

/** One `<<<<<<< … >>>>>>>` block, as the merge would leave it. */
export interface ConflictRegionDTO {
  text: string;
  truncated: boolean;
}

export interface ConflictFileDTO {
  path: string;
  /**
   * git's own name for the conflict, from `merge-tree -z`'s *type* field.
   *
   * Its spelling is not the one its message uses, and `conflictMap.ts` reads
   * this: a content clash arrives as `contents` (plural) where the message says
   * `CONFLICT (content)`, and an `add/add` arrives as `contents` too. The rest
   * are as they read — `modify/delete`, `rename/rename`, `file/directory`,
   * `binary`. Measured against git 2.39.5, which is what the container ships.
   */
  type: string | null;
  message: string | null;
  regions: ConflictRegionDTO[];
  regionsOmitted: number;
  /** False when the merged content was not read, so `regions` says nothing. */
  regionsRead: boolean;
}

export type MergePreviewDTO =
  | { outcome: "already-merged" }
  | { outcome: "fast-forward" }
  | { outcome: "clean" }
  | { outcome: "conflict"; files: ConflictFileDTO[] }
  | { outcome: "unknown"; reason: string };

/** One changed, uncommitted path in a run's own checkout. */
export interface PendingChangeDTO {
  path: string;
  origPath: string | null;
  /** git's two status letters — `??` untracked, `" M"` edited, `"A "` staged. */
  code: string;
}

/**
 * What a run's checkout is part-way through on its own branch. Either one
 * detaches HEAD, which is why the checkout reads as holding no branch at all.
 */
export type SlotOperationDTO = "rebase" | "bisect";

export interface PendingWorkDTO {
  path: string;
  /** Every changed path, including the ones `files` leaves out. */
  count: number;
  files: PendingChangeDTO[];
  /** False when `git status` failed, so `files` says nothing about this checkout. */
  readable: boolean;
  /** Mid-merge, so the listed paths are a resolution's half-done work and never committed. */
  merging: boolean;
  /**
   * Part-way through a rebase or bisect of the run's branch. Set even when
   * nothing is uncommitted, and never together with `merging`: the unmerged
   * paths of a stopped rebase are the rebase's, and `git merge --abort` is not
   * what ends it.
   */
  operation: SlotOperationDTO | null;
  /** The run's task as a commit subject, offered as the default. */
  suggestedMessage: string;
}

export interface LandStateDTO {
  runId: string;
  runStatus: RunDTO["status"];
  branch: string;
  target: string | null;
  /** True when the target was deduced from the base commit, not recorded. */
  targetInferred: boolean;
  branchExists: boolean;
  /** Null when git could not count them — never the same as none. */
  ahead: number | null;
  behind: number;
  merged: boolean;
  /** Landed by this tool and unchanged since — how a squash reads as done. */
  landedUnchanged: boolean;
  preview: MergePreviewDTO;
  checkout: {
    path: string;
    headBranch: string | null;
    dirty: boolean;
    readable: boolean;
  } | null;
  /** Uncommitted work in the run's own checkout. Null when there is none to see. */
  pending: PendingWorkDTO | null;
  /** Why landing is refused right now. Null means it is offered. */
  blocked: string | null;
  /**
   * The run's checkout, reused by a later run, that Land's and Deliver's verify
   * command will switch to this branch and back. Null when it need not be, and
   * when something else already refuses the land.
   */
  verifySwitch: { path: string; holds: string } | null;
  /**
   * Why a resolution of the conflict is refused before it is bought — the
   * branch carries a file seeding copied in. Null when Resolve may be offered.
   */
  resolveBlocked: string | null;
  landedAt: number | null;
  landedInto: string | null;
  landedStrategy: string | null;
}

/**
 * The branch's other exit: pushed to `origin`, with a pull request opened on
 * it. Every refusal here is one the press would give, a standing condition of
 * the install or a branch something can still commit to, which is why the card
 * can state it instead of offering a button.
 */
export interface DeliveryStateDTO {
  possible: boolean;
  /** Why not, when `possible` is false. Null when it is offered. */
  reason: string | null;
  /** `owner/repo`, once the remote is known to be a GitHub one. */
  remote: string | null;
  head: string | null;
  base: string | null;
  /** What a previous press on this branch opened. See `deliveredPullRequest`. */
  delivered: { url: string; number: number; at: number } | null;
  /**
   * The branch has commits that pull request's last push did not carry, so
   * `delivered` is not where the branch stands. See `branchMovedSincePush`.
   */
  movedSincePush: boolean;
}

/** One branch waiting to be landed, or already dealt with. */
export interface MergeQueueItemDTO {
  id: string;
  runId: string;
  branch: string | null;
  target: string | null;
  /**
   * The repository this branch belongs to.
   *
   * On the wire because the queue is drained one worker per repository, so what
   * a row is waiting behind is the unfinished rows *in its own* repository —
   * counting the rest would tell an operator their branch is sixth in line when
   * it is next.
   */
  repo: string | null;
  position: number;
  status:
    | "queued"
    | "landing"
    | "resolving"
    | "landed"
    | "already-landed"
    | "failed"
    | "skipped"
    | "cancelled";
  strategy: string;
  autoResolve: boolean;
  message: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  /** What its conflict resolution cost. Never added to the run's spend. */
  resolveCostUSD: number;
}

/** One press of Land, and every branch it queued. */
export interface MergeQueueBatchDTO {
  batchId: string;
  createdAt: number;
  items: MergeQueueItemDTO[];
}

export interface MergeQueueDTO {
  /**
   * True while the worker is between or inside merges.
   *
   * It is the worker's own flag and says nothing about which batch is in flight
   * — which is why `batches` carries every outstanding one rather than the
   * newest: the row being worked is always one of these, so the distinction has
   * nothing left to hide.
   */
  working: boolean;
  /**
   * Every batch with something still to do, oldest first, then the last one
   * that finished. Drain order: what is at the top is what lands next.
   */
  batches: MergeQueueBatchDTO[];
  /**
   * How many finished batches are *not* in `batches` — what the closed history
   * disclosure is labelled with. Counted over every earlier batch rather than
   * over the ones read, so a history that stops at its own cap still says how
   * much it stopped short of.
   */
  historyCount: number;
  /**
   * Those earlier batches, newest first, and only when they were asked for.
   *
   * `null` is "not read yet" and `[]` is "there are none" — the card says
   * different things for the two, and collapsing them would make a queue whose
   * history had not loaded read as an install that has only ever pressed Land
   * once.
   */
  history: MergeQueueBatchDTO[] | null;
}

export interface BranchSummaryDTO {
  runId: string;
  runStatus: RunDTO["status"];
  branch: string;
  target: string | null;
  repoRoot: string;
  repoLabel: string;
  createdAt: number;
  /** Null when git could not count them — never the same as none. */
  ahead: number | null;
  merged: boolean;
  landedUnchanged: boolean;
  /**
   * Uncommitted paths in the checkout holding this branch. Null when nothing
   * holds it, its status was unreadable, or the probe cap was reached — never
   * a claim that it is clean.
   */
  uncommitted: number | null;
  /**
   * Whether a checkout held this branch when the row was read.
   *
   * Read beside `uncommitted` and never on its own: it is what tells the two
   * halves of a null apart. False is "nothing to ask git about"; true with a
   * null count is "asked and unanswered" — the probe cap or a failed `git
   * status` — which is the state the page must not draw as an empty checkout.
   */
  heldByCheckout: boolean;
  /**
   * The probe saw a merge in progress in that checkout: `MERGE_HEAD`, or a
   * path git left unmerged. False is "not seen" — nothing probed it, or git
   * could not say — and never a claim about what else is in the checkout.
   */
  merging: boolean;
  /**
   * The checkout is part-way through a rebase or bisect of this branch — the
   * other state `commitRefusal` refuses. Seen only on a probed row, so null is
   * "not seen" and never a claim that nothing is in progress.
   */
  operation: SlotOperationDTO | null;
  exists: boolean;
  /** The producing run can still commit to it. */
  active: boolean;
  landedAt: number | null;
  prompt: string;
  /**
   * Where a branch a local model wrote on stands with the review that gates
   * its landing (`certificationReading`), or null for a branch no local run
   * committed to — which Land does not gate at all.
   */
  certification: CertificationReadingDTO | null;
}

/**
 * One local branch's standing with the frontier review that gates it, as
 * `certificationReading` reads it off the same state Land refuses on.
 * `approved` is exactly the state Land lets through; every other value is a
 * reason it would refuse, named by what the operator does next.
 */
export type CertificationReadingDTO =
  | "approved"
  | "rejected"
  | "escalated"
  | "reviewing"
  | "unreviewed"
  | "outdated"
  | "failed"
  | "no-verdict"
  | "unknown";

/**
 * What a run's latest review came to, read off the review alone.
 *
 * `CertificationReadingDTO` without the two answers that need the branch's
 * tip: the runs list is polled every four seconds over up to two hundred rows
 * and asks git nothing, so it cannot say a branch moved after its review. The
 * branches page can, and is where "Land would take this" is read.
 */
export type ReviewOutcomeDTO = Exclude<CertificationReadingDTO, "outdated" | "unknown">;

/** What a local run's latest review came to, as the runs list draws it. */
export interface LocalReviewDTO {
  /**
   * Null while the run is still going, and for an ended run with no review
   * that has nothing a review would read (no branch of its own, or ended
   * `failed`, `stopped` or `blocked`, which nothing reviews unasked).
   */
  outcome: ReviewOutcomeDTO | null;
}

/**
 * A run Send back started, placed in its branch's chain of fix rounds, as the
 * runs list groups it. Every provider, not only local: a Claude run carrying a
 * local branch on is sent back on its own provider.
 */
export interface FixChainDTO {
  /**
   * The run the chain began with, which every round carries on. A list may not
   * hold it — it can be in another band, on another page, or gone — so this is
   * what the list groups by and never a row it promises.
   */
  rootId: string;
  /**
   * How many send-backs are behind this run, itself included: n for the run
   * answering the branch's nth rejection. `sendBackChain`'s count, which is
   * the one the round cap is asked with.
   */
  round: number;
}

/**
 * Whether a branch can be put in the merge queue at all — the one rule the
 * branches page draws a tick box by and the dashboard's "waiting on you" count
 * reads, so the two cannot disagree about what is ready to land.
 *
 * Structural only, deliberately: whether it can be *landed* is decided at its
 * turn, from git, because the branches ahead of it change that answer. A run
 * that is still going is offered too — it may well have finished by the time
 * the queue reaches it, and if it has not, that row says so. An uncounted
 * branch (`ahead` null) is offered as well: the queue asks git again at its
 * turn, and refuses there with a sentence naming why, where a missing checkbox
 * says nothing.
 */
export function isQueueableBranch(
  b: Pick<BranchSummaryDTO, "exists" | "target" | "merged" | "landedUnchanged" | "ahead">,
): boolean {
  return b.exists && !!b.target && !b.merged && !b.landedUnchanged && b.ahead !== 0;
}

export interface DirtySlotDTO {
  /** Directory name inside the store — what the operator has to go and find. */
  name: string;
  /** Uncommitted paths in it, or null when its status could not be read. */
  uncommitted: number | null;
}

export interface CheckoutStoreDTO {
  repoRoot: string;
  repoLabel: string;
  store: string;
  ceiling: number;
  /** Slots a queued, running or paused run holds. */
  heldByRuns: number;
  /** Existing checkouts nothing holds that cannot be reused, lowest slot first. */
  dirty: DirtySlotDTO[];
  /** Slot numbers still allocatable, or null when the probe cap stopped the walk. */
  free: number | null;
}

/**
 * What one repository cost over a span.
 *
 * A rollup of `runs.spent_usd` and nothing else — reporting, never a guard, and
 * never summed with the transcript-derived meters or with telemetry: those three
 * describe overlapping work, so any sum double-counts.
 */
export interface RepoSpendRowDTO {
  key: string;
  label: string;
  /** False for the one bucket holding runs that were not in a repository. */
  isRepository: boolean;
  runCount: number;
  /**
   * A **floor**. A cycle in flight has emitted no `result` and contributes
   * nothing for its whole duration, so this only ever understates.
   */
  spentUSD: number;
  /**
   * Killed cycles reconciled from transcripts — carried beside the measured
   * figure and never inside it, the display-versus-guard split this codebase
   * makes everywhere else.
   */
  spentEstUSD: number;
  spentTokens: number;
  spentEstTokens: number;
  /** Codex runs among `runCount`: tokens only, never in the dollar columns. */
  codexRunCount: number;
  codexTokens: number;
}

export interface RepoSpendDTO {
  /** The span, in days, as the route resolved it. */
  days: number;
  since: number;
  until: number;
  rows: RepoSpendRowDTO[];
  /** The same figures over every row, so the columns can be checked against it. */
  totals: Omit<RepoSpendRowDTO, "key" | "label" | "isRepository">;
}

/**
 * What runs on one repository keep re-deriving, from `repoReading.ts`.
 *
 * Two counts and one sum of `run_reviews.cost_usd`, which is what conflict
 * resolutions were billed outside work cycles. Reporting and never a guard, and
 * never added to `runs.spent_usd`, the transcript meters or telemetry.
 */
export interface RepoReadingRepositoryDTO {
  key: string;
  label: string;
  /** False for the one bucket holding runs that were not in a repository. */
  isRepository: boolean;
  reading: {
    runs: number;
    reads: number;
    /** Reads of a path an earlier run on this repository had already read. */
    repeats: number;
    /** …by a run that edited that file too, which nothing would have saved. */
    repeatsEdited: number;
    repeatsNotEdited: number;
    /** The first few files behind `repeatsNotEdited`; the counts above are whole. */
    reReadNotEdited: Array<{ path: string; reads: number; runs: number }>;
    /** How many files that list had before it was clipped. */
    reReadFiles: number;
  } | null;
  failures: {
    rows: number;
    runs: number;
    /** The first few signatures more than one run hit, most runs first. */
    recurring: Array<{ tool: string; signature: string; sample: string; runs: number; rows: number }>;
    recurringCount: number;
    singleRun: number;
  } | null;
  contention: {
    resolutions: number;
    /** Per repository and never per file: one resolution's cost covers every file it named. */
    costUSD: number;
    firstAt: number;
    lastAt: number;
    /** Files more than one resolution named, clipped; `fileCount` is the whole list. */
    files: Array<{ path: string; resolutions: number }>;
    fileCount: number;
    namedOnce: number;
  } | null;
}

export interface RepoReadingDTO {
  until: number;
  /** The earliest log row read, or null when there was none. */
  eventsFrom: number | null;
  eventRetentionDays: number | null;
  repositories: RepoReadingRepositoryDTO[];
  queryMs: number;
}

/**
 * The prior-read pointer's holdout read back, from `holdoutReadback.ts`: three
 * questions that are different questions, over the export tables and never
 * `run_events`.
 *
 * Reporting and never a guard. The one money figure is `runs.spent_usd` (the
 * CLI's own reported cost), by name; nothing here is added to a transcript or
 * telemetry reading.
 */
export type HoldoutArmDTO = "pointer" | "holdout";

/** One arm's mean and spread on a measure taken per run. */
export interface HoldoutMeanDTO {
  n: number;
  mean: number | null;
  sd: number | null;
}

/** The pointer arm against the held-out arm on one per-run measure. */
export interface HoldoutContrastDTO {
  pointer: HoldoutMeanDTO;
  holdout: HoldoutMeanDTO;
  /** Pointer minus held out; null until both arms have two runs. */
  difference: number | null;
  /** The approximate 95% interval of `difference`. */
  low: number | null;
  high: number | null;
}

/** A sample size the proposal says an effect needs, and whether both arms hold it. */
export interface HoldoutTargetDTO {
  effect: string;
  perArm: number;
  /** Compliance is sized in (cycle, path) pairs; everything else in runs. */
  unit: "runs" | "pairs";
  reached: boolean;
}

export interface HoldoutComplianceArmDTO {
  runs: number;
  /** Cycles whose list held a path the brief did not also name. */
  cycles: number;
  pairs: number;
  opened: number;
  share: number | null;
}

/** The pointer minus held-out difference with repositories weighted by their size, so none can move the arms apart by being dealt unevenly. */
export interface HoldoutStratifiedDTO {
  difference: number | null;
  /** The approximate 95% interval of `difference`. */
  low: number | null;
  high: number | null;
  /** `difference` over its standard error: what the looks' boundaries are on. */
  z: number | null;
  /** Runs in the estimate, per arm. */
  runs: Record<HoldoutArmDTO, number>;
  strata: number;
  /** Runs in a repository where an arm held fewer than two, which has no variance to weight. */
  setAside: number;
}

/** A two-sided studentised permutation p-value, re-dealing arms within each repository. */
export interface HoldoutPermutationDTO {
  p: number | null;
  /** Arm assignments it was taken over: all of them when `exact`, otherwise a seeded sample. */
  assignments: number;
  exact: boolean;
}

/** One of the two looks, at the data as it stood when the smaller arm first held `perArm` runs. */
export interface HoldoutLookDTO {
  stage: "interim" | "final";
  perArm: number;
  /** The two-sided O'Brien-Fleming boundary on `z`. */
  boundary: number;
  /** When the smaller arm first held `perArm` settled runs; null until it does. */
  reachedAt: number | null;
  /** In the look's data, or what each arm holds so far when not reached. */
  runs: Record<HoldoutArmDTO, number>;
  z: number | null;
  /** Null until the look is reached. */
  crossed: boolean | null;
}

export type HoldoutLookVerdict =
  | "before-interim"
  | "continue"
  | "difference-at-interim"
  | "difference-at-final"
  | "none-at-final";

/** Whether the held-out arm's reading moves with the treated share of one set of neighbouring runs. */
export interface HoldoutInterferenceDTO {
  exposure: "preceding" | "overlapping" | "live";
  /** Held-out runs in the regression. */
  runs: number;
  /** Held-out runs with no neighbour of known arm, or alone in their repository. */
  setAside: number;
  /** Spread of the treated share within a repository: how little the exposure varies. */
  exposureSd: number | null;
  /** Files per unit of treated share (0 to 1). */
  slope: number | null;
  /** HC2 95% interval of `slope`. */
  low: number | null;
  high: number | null;
  /** Permutation p-value against arms re-dealt by the real rule. */
  p: number | null;
  draws: number;
}

/** Why a run the pointer considered is not in a reading. A run is counted under the first that applies. */
export type HoldoutLeftOutReason =
  | "arm-derived"
  | "earlier-list"
  | "continuation"
  | "unsettled"
  | "nothing-to-show";

export interface HoldoutReadbackDTO {
  /** When this was read. */
  until: number;
  /** When the export last ran: a run that ended since is not in any figure. */
  exportedAt: number | null;
  population: {
    read: Record<HoldoutArmDTO, number>;
    leftOut: Array<{ reason: HoldoutLeftOutReason } & Record<HoldoutArmDTO, number>>;
  };
  compliance: {
    pointer: HoldoutComplianceArmDTO;
    holdout: HoldoutComplianceArmDTO;
    /** Listed paths the brief also named, which neither arm is credited for. */
    briefNamedPairs: Record<HoldoutArmDTO, number>;
    /** Cycles whose list was not logged and so are in neither arm's figure. */
    unlistedCycles: Record<HoldoutArmDTO, number>;
    difference: number | null;
    low: number | null;
    high: number | null;
    targets: HoldoutTargetDTO[];
  };
  displacement: {
    /** Distinct files the main thread read before its first edit. */
    beforeEdit: HoldoutContrastDTO;
    /** Distinct files the main thread read in the whole run. */
    wholeRun: HoldoutContrastDTO;
    /** Runs with no edit, whose pre-edit reading is their whole run. */
    neverEdited: Record<HoldoutArmDTO, number>;
    targets: HoldoutTargetDTO[];
    /** The plan's primary: the whole-run reading, stratified by repository, read at two looks. */
    primary: {
      estimate: HoldoutStratifiedDTO;
      permutation: HoldoutPermutationDTO;
      looks: HoldoutLookDTO[];
      verdict: HoldoutLookVerdict;
    };
  };
  /** The plan's step 4: is the held-out arm a clean baseline, or does it move with the treated share around it. */
  interference: HoldoutInterferenceDTO[];
  outcome: {
    /** The share of runs that reached a second work cycle. */
    secondCycle: HoldoutContrastDTO;
    secondCycleTargets: HoldoutTargetDTO[];
    /** `runs.spent_usd`, the only spend source here. */
    spend: HoldoutContrastDTO;
    spendTargets: HoldoutTargetDTO[];
    /** `runs.ending_code` counts; a null code is a run that did not record one. */
    endings: Array<{ code: string | null } & Record<HoldoutArmDTO, number>>;
  };
  queryMs: number;
}

/** What the install is doing, and whether new work is held. */
export interface FleetStateDTO {
  /**
   * New work is held: nothing starts, nothing already started is touched.
   *
   * On the dashboard in words, because a held fleet and a quiet one look
   * identical — the meters read the same, the runs list is the same length, and
   * the only difference is that the queue never moves.
   */
  newWorkPaused: boolean;
  /** Runs not finished, by status. Every key present, including zeroes. */
  counts: Record<string, number>;
  /** Workflow instances a stop would still act on. */
  startedInstances: number;
}

/** What one install-wide stop did. */
export interface FleetStopReportDTO {
  signalled: string[];
  cancelled: string[];
  blocked: string[];
  untouched: string[];
  instances: Array<{ workflowName: string; acted: boolean; note: string | null }>;
}

/** What one bulk pick-up did, per run. */
export interface FleetReopenReportDTO {
  reopened: string[];
  refused: Array<{ id: string; reason: string }>;
}

/** One repository holding branches, for the filter. */
export interface BranchRepoDTO {
  repoRoot: string;
  repoLabel: string;
  branches: number;
}

export interface BranchInventoryDTO {
  branches: BranchSummaryDTO[];
  /**
   * Branches matching the filter that this page does not show. Counted over
   * every branch-bearing run, not over a window of the newest ones — a count
   * that is itself truncated cannot say a branch has fallen out of reach.
   */
  notShown: number;
  /** Branches matching the filter, in total. */
  total: number;
  /** Where this page starts in that list. */
  offset: number;
  /** The page size actually applied, after the per-request cap. */
  limit: number;
  /** The repository filter in force, or null for every repository. */
  repo: string | null;
  /** Every repository holding a branch, whatever the filter is set to. */
  repos: BranchRepoDTO[];
  /**
   * Checkout-slot pressure for the repositories on this page. An isolated run on
   * a repository with no slot left is refused rather than moved into the
   * operator's own checkout, so this is the reading that says a refusal is
   * coming.
   */
  checkouts: CheckoutStoreDTO[];
  /** `settings.landStrategy`, so the queue form can default to it. */
  defaultStrategy: "merge" | "squash";
}

/* ------------------------------------------------------------------ */
/* Projects: every git folder in the mounts (`projects.ts`)            */
/* ------------------------------------------------------------------ */

/** What a checkout is part-way through, read off its git directory's files. */
export type ProjectOperationDTO = "merge" | "rebase" | "bisect";

/**
 * Why Push is refused, beside the sentence that says it. `planPush` in
 * `projects.ts` is the one place each is decided, for the button and the
 * endpoint alike.
 */
export type ProjectPushRefusalDTO =
  | "unreadable"
  | "moved"
  | "operation"
  | "run-branch"
  | "detached"
  | "no-upstream"
  | "not-github"
  | "no-credential"
  | "busy"
  | "uncounted"
  | "behind"
  | "nothing-to-push"
  /** Only the press can say this one: it asks the remote, which the inventory never does. */
  | "upstream-gone";

/** Why Fetch is refused. `planFetch` decides it. */
export type ProjectFetchRefusalDTO =
  | "unreadable"
  | "detached"
  | "no-upstream"
  | "not-github"
  | "no-credential";

/** Whether a press would act, and if not, why — never something only the press finds out. */
export interface ProjectVerdictDTO<Code extends string> {
  possible: boolean;
  code: Code | null;
  reason: string | null;
}

export interface ProjectUpstreamDTO {
  /** The remote's name, e.g. `origin`; `.` when the upstream is a local branch. */
  remote: string;
  /** The branch on that remote a push updates, e.g. `refs/heads/main`. */
  remoteRef: string;
  /** The local ref ahead and behind are counted against, e.g. `origin/main`. */
  short: string;
  /**
   * Where a fetch goes: `git remote get-url`'s first URL once git's rewrites and
   * `githubEnv`'s are applied, credentials removed. Null for a local upstream
   * or a remote git could not name a URL for.
   */
  url: string | null;
  /**
   * Every URL a push goes to — `get-url --push --all`, `pushurl` and
   * `pushInsteadOf` applied, credentials removed. Push is decided on these,
   * Fetch on every fetch URL.
   */
  pushUrls: string[];
  /** `owner/repo` when `url` is an https://github.com/ repository, else null. */
  github: string | null;
}

/** One commit, as the Push sheet names it. */
export interface ProjectCommitDTO {
  sha: string;
  /** The subject line, cut to 200 characters. */
  subject: string;
}

/** A local branch not merged into the current one, of the kind no run recorded. */
export interface ProjectBranchDTO {
  branch: string;
  tip: string;
  /** Committer date of the tip, epoch ms. */
  tipAt: number;
  /** Commits on it the current branch lacks. Null when git could not count them. */
  ahead: number | null;
}

/** A branch a run recorded, not merged into the current one and not squash-landed there. */
export interface ProjectRunBranchDTO extends ProjectBranchDTO {
  /** The run that owns the branch: a chain's last link with work on it. */
  runId: string;
  runStatus: RunDTO["status"];
  /** The branch the run was cut to land on, which need not be the current one. */
  target: string | null;
  /** The first line of the run's task, cut to 200 characters. */
  task: string;
}

export interface ProjectDTO {
  mountId: string;
  /** Relative to the mount root, as the folder picker names it. */
  folder: string;
  name: string;
  /** The absolute path git was run in. */
  path: string;
  /**
   * Why this checkout could not be read, or null. A folder whose git fails —
   * a worktree whose git directory is elsewhere, say — is listed with this
   * set and every git field below null or empty, never left out.
   */
  error: string | null;
  /** The current branch; null when HEAD is detached or the read failed. */
  branch: string | null;
  /** HEAD's commit; null on a branch with no commits yet. Push sends exactly this. */
  head: string | null;
  detached: boolean;
  operation: ProjectOperationDTO | null;
  /** Changed, unmerged and untracked paths. Null when not read. */
  uncommitted: number | null;
  upstream: ProjectUpstreamDTO | null;
  /**
   * The repository's configured remotes, read only when `upstream` is null:
   * empty is a repository with no remote at all, which is a different fix
   * from a branch with no upstream beside an `origin`. Null when an upstream
   * names the remote, or the read failed.
   */
  remotes: string[] | null;
  /**
   * Against the upstream's local ref, so as of the last fetch rather than as
   * the remote stands. Null with no upstream or when its ref is missing.
   */
  ahead: number | null;
  behind: number | null;
  /** Newest `FETCH_HEAD` mtime of this checkout and its repository, epoch ms; null for never. */
  fetchedAt: number | null;
  /**
   * The commits `head` has that the upstream's local ref lacks, newest first,
   * at most `MAX_UNPUSHED_LISTED` of `ahead`. Empty when nothing is ahead or
   * ahead is unknown; `ahead - unpushed.length` is how many were left out.
   */
  unpushed: ProjectCommitDTO[];
  /** Where this repository's GitHub credential would come from. Never the token. */
  credential: "repository" | "install" | "none";
  /** Something holding the checkout, which Push refuses on: a land or delivery, or a run. */
  holder: { landing: boolean; runId: string | null };
  runBranches: ProjectRunBranchDTO[];
  otherBranches: ProjectBranchDTO[];
  /** Unmerged branches over this request's read cap, neither listed nor claimed merged. */
  branchesNotRead: number;
  push: ProjectVerdictDTO<ProjectPushRefusalDTO>;
  fetch: ProjectVerdictDTO<ProjectFetchRefusalDTO>;
}

export interface ProjectInventoryDTO {
  projects: ProjectDTO[];
  /** Every mount, including one that is not there, which holds no projects. */
  mounts: WorkspaceMountDTO[];
  /** Git folders across every mount; the page is `offset` and `limit` into them. */
  total: number;
  /** Whether rows offer the TokenEconomizer section. */
  tokenEconomizer: TokenEconomizerSwitchDTO;
  offset: number;
  limit: number;
  notShown: number;
}

/**
 * Whether the Project manager offers a TokenEconomizer section per project:
 * `unavailable` when the image does not carry the plugin, `off` when Settings
 * has it switched off, `on` otherwise.
 */
export type TokenEconomizerSwitchDTO = "unavailable" | "off" | "on";

/**
 * What TokenEconomizer has recorded for one repository — what it did, never
 * what it saved. Nothing in it is compared against runs without the plugin, so
 * no figure here is a saving, and none is ever added to spend.
 */
export interface TokenEconomizerRepoReportDTO {
  /** Sessions it has learned from, its own; history imported before it is left out. */
  sessions: number;
  toolprune: {
    mode: TokenEconomizerToolprune;
    /** Every tool it has denied in any checkout of the repository. */
    leftOut: string[];
    /** Checkouts whose settings file carries a list it wrote. */
    checkouts: number;
    /** Tools it would deny next, waiting for the quiet period. */
    proposed: string[];
    /** Tools somebody gave back with `toolprune restore`, never denied again. */
    givenBack: string[];
  };
  microskills: {
    mode: TokenEconomizerMicroskills;
    /** Facts it currently states at a session's start. */
    facts: number;
    /** Sessions that were given them. */
    injectedSessions: number;
  };
  loopguard: {
    mode: TokenEconomizerLoopguard;
    /** Turns it judged stuck and redirected. */
    redirects: number;
    /** Turns still stuck after the redirect, which it reported and did not stop. */
    stillStuck: number;
  };
  /**
   * Its own model calls as a share of these sessions' tokens, on its own
   * cache-weighted measure. Null when no session could be priced.
   */
  overheadShare: number | null;
}

/** `GET /api/projects/token-economizer?mountId=&folder=`. */
export type ProjectTokenEconomizerDTO =
  | { state: "unavailable" | "off" }
  | { state: "failed"; reason: string }
  | { state: "ready"; report: TokenEconomizerRepoReportDTO };

/** `POST /api/projects/fetch`. */
export interface ProjectTargetRequest {
  mountId: string;
  /** Relative to the mount root, as `ProjectDTO.folder` names it. */
  folder: string;
}

/**
 * `POST /api/projects/push`: what the operator was shown — the row's `branch`,
 * `head` as `sha`, and its `upstream.remote` and `upstream.remoteRef`.
 */
export interface ProjectPushRequest extends ProjectTargetRequest {
  branch: string;
  sha: string;
  remote: string;
  remoteRef: string;
}

export interface ProjectPushResponse {
  ok: true;
  branch: string;
  sha: string;
  remote: string;
  remoteRef: string;
  github: string;
  /** Paths left uncommitted in the checkout, which a push does not carry. */
  uncommitted: number | null;
  /** Says what was not included, or null when nothing was left out. */
  note: string | null;
  project: ProjectDTO;
}

export interface ProjectFetchResponse {
  ok: true;
  remote: string;
  project: ProjectDTO;
}

/** Any refusal from those two. `code` and `project` are set when the checkout was read. */
export interface ProjectRefusalResponse {
  error: string;
  code?: ProjectPushRefusalDTO | ProjectFetchRefusalDTO | "remote";
  project?: ProjectDTO;
}

export interface RateLimitEntryDTO {
  type: string;
  group_type: string;
  models: string[] | null;
  limits: Array<{ type: string; value: number }>;
}

export interface AccountResponse {
  configured: boolean;
  reason?: string;
  error?: string;
  rateLimits?: RateLimitEntryDTO[];
  cost?: { last30dUSD: number; daily: Array<{ date: string; usd: number }> };
  usage?: { buckets: Array<{ starting_at: string; results: Array<Record<string, unknown>> }> };
}

/**
 * TokenEconomizer's three mechanisms, as this app offers them. The values are
 * the plugin's own (`tokeneconomizer/plugin/config.py`) except `on` for
 * micro-skills, which `tokenEconomizer.ts` spells out as `envfacts+distiller`
 * so the meaning cannot move with the plugin's own default for `on`.
 */
export const TOKENECONOMIZER_TOOLPRUNE = ["off", "propose", "auto"] as const;
export type TokenEconomizerToolprune = (typeof TOKENECONOMIZER_TOOLPRUNE)[number];
export const TOKENECONOMIZER_MICROSKILLS = ["off", "envfacts", "on"] as const;
export type TokenEconomizerMicroskills = (typeof TOKENECONOMIZER_MICROSKILLS)[number];
export const TOKENECONOMIZER_LOOPGUARD = ["off", "nudge"] as const;
export type TokenEconomizerLoopguard = (typeof TOKENECONOMIZER_LOOPGUARD)[number];

/**
 * A reasoning effort `claude --effort` accepts. The list is the pinned CLI's
 * own `--help`; a level it does not know fails every spawn.
 */
export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

/**
 * A reasoning effort `codex exec` takes as `model_reasoning_effort`: every
 * level the Codex CLI's `model/list` named for any model on the measured
 * account (0.153.4, 2026-10-07). Not every model lists every level — Luna has
 * no `ultra` — and a level a model does not list was measured to run rather
 * than fail.
 */
export type CodexEffortLevel = "low" | "medium" | "high" | "xhigh" | "max" | "ultra";

/**
 * One model this install may start work on.
 *
 * Mirrors `ModelCatalogueEntry`, `RunGuardsDTO`'s rule — this file imports
 * nothing, so a client can read it without dragging a module that opens a
 * database. It carries an id, a label and a switch and may never carry a
 * fourth field: a model decides what a run costs and never what it may do.
 */
export interface ModelCatalogueEntryDTO {
  /** As the CLI takes it, `[1m]` suffix and square brackets included. */
  id: string;
  label: string;
  enabled: boolean;
}

/**
 * What model discovery last did, for the line beside the catalogue.
 *
 * Success and failure are kept apart rather than as one "last result", because
 * the page needs both after a failure: when the list was last brought up to
 * date, and why today's check did not. A success clears the failure. The
 * credential is named by kind and never carried.
 */
export interface ModelDiscoveryDTO {
  /** When a whole listing was last read and merged, or null if never. */
  lastSuccessAt: string | null;
  /** Which credential that listing was read with. */
  credential: "api_key" | "claude_code" | null;
  /** How many models it listed. */
  listed: number | null;
  /** The ids it added to the catalogue. */
  added: string[];
  /** What it listed that is not the shape of a model id, refused at the door. */
  refused: string[];
  /** Why the latest check failed, in plain words, or null if it did not. */
  error: string | null;
  errorAt: string | null;
  /** Null when the check failed for want of any credential. */
  errorCredential: "api_key" | "claude_code" | null;
}

/** `POST /api/models/discovery`: the check's outcome and the list it left. */
export interface ModelDiscoveryCheckDTO {
  discovery: ModelDiscoveryDTO;
  modelCatalogue: ModelCatalogueEntryDTO[];
}

/**
 * What Codex model discovery last did — `ModelDiscoveryDTO` for the list read
 * off the Codex CLI's `model/list`. No credential kind: there is one source,
 * the container's Codex sign-in.
 */
export interface CodexModelDiscoveryDTO {
  lastSuccessAt: string | null;
  listed: number | null;
  added: string[];
  refused: string[];
  /** The model the CLI itself defaults to, for the picker's Inherit option. */
  cliDefault: { id: string; label: string } | null;
  error: string | null;
  errorAt: string | null;
}

/** `POST /api/models/codex-discovery`: the check's outcome and the list it left. */
export interface CodexModelDiscoveryCheckDTO {
  discovery: CodexModelDiscoveryDTO;
  codexModelCatalogue: ModelCatalogueEntryDTO[];
}

/**
 * The text a second-guessing cycle is sent when the install never replaced it.
 *
 * Here rather than beside the other five shipped prompts in `settings.ts`, and
 * for the reason `MAX_LIST_PROMPT` and `TOKENECONOMIZER_*` are here: the
 * settings page offers a way back to it, and a client component cannot import
 * `settings.ts` — that pulls `node:fs` in through `./db`. One definition, two
 * importers, so the button and the run loop cannot disagree about what the
 * shipped text is.
 *
 * A second look rather than a pushback, and it has to say so. The agent is told
 * it reported the task complete, because a cycle that arrives out of nowhere
 * with "check your work" reads as a correction and invites the agent to redo
 * what it did. What it is — this app spending one more cycle on purpose — is the
 * fact that keeps it from doing that.
 *
 * Biased the same way `DEFAULT_DONE_PUSHBACK_PROMPT` is, for the same reason: an
 * agent told to look for problems in finished work will otherwise invent
 * features, refactor working code and churn dependencies, and on a run that is
 * not isolated that lands in the operator's own checkout. The prohibition is
 * therefore stated rather than assumed.
 *
 * The diff is named against the base branch because that is the only thing that
 * distinguishes *this run's* work from the branch's history, and a run in the
 * operator's own folder has no such boundary — hence both shapes in one sentence
 * rather than a generated one, which would put a fact about isolation into a
 * prompt the three providers share verbatim.
 *
 * Four checks in a fixed order rather than a list of things to look for,
 * because the list did not catch what reviews reject. Of the 68 frontier
 * rejections of local branches in real repositories from 1 to 5 December 2026,
 * classified by hand from each review's Risks, 26 were a false or stale
 * statement in prose (a comment, a doc, a test name, the run's own report), 13
 * a test that fails as written or checks less than its name says — most of them
 * integration tests the run had no database to execute — 8 a task left partly
 * undone, and 21 a defect in the code. 38 of those runs had had a second look
 * under the old text, and the twelve of those looks read were not idle (13 to
 * 69 tool calls each, nine of them fixing something), yet each run was rejected
 * for what its look did not search for: the text now says how to search.
 * Whether it moves the first-review approval rate is not yet measured.
 */
export const DEFAULT_SECOND_GUESS_PROMPT =
  "You reported the task complete. This is a deliberate second look: this run " +
  "has one more work cycle, spent checking your own work before it ends. " +
  "Re-read the original task, then read the diff of what you changed — the " +
  "diff against the base branch your work started from, for a run in its own " +
  "worktree; otherwise your own commits and the working tree. Check these four " +
  "things, in this order; the first three are where most rejected work fails.\n\n" +
  "1. Every statement of fact your change adds or edits — in code comments, " +
  "docs, test names, and the report you will give at the end: a count, a path " +
  "or line, a name, who calls what, \"only\", \"every\", \"never\", \"measured\". " +
  "Check each one against the code or a command's output; reword it to what you " +
  "can show, or remove it. Then search for what your change made false " +
  "elsewhere — an index line, a pointer, a count, a doc describing the old " +
  "behaviour — and fix that too.\n" +
  "2. Every test you added or changed. Run the ones you can. For each one you " +
  "cannot run, read its assertions against the code it calls — the fields a " +
  "query returns, the exact values and boundaries, the fixtures it needs — and " +
  "fix what would fail. Its name and comments must claim only what its " +
  "assertions check, and a test meant to catch a regression must fail without " +
  "your change. Say in your report which tests you could not run.\n" +
  "3. The task, item by item, including any \"done means\". Find where the diff " +
  "meets each one. Finish what is missing; if you cannot, say so plainly, and " +
  "do not report or close the task as done.\n" +
  "4. The code: bugs, wrong edge cases, unhandled errors and type errors. Where " +
  "this project has a typecheck or a test suite, run them.\n\n" +
  "Fix what you find and commit it. Do not start new features and do not " +
  "refactor working code for its own sake. If you find nothing wrong, say so, " +
  "make no changes, and reply with exactly DONE.";

export interface SettingsDTO {
  sessionCostLimit: number | null;
  weeklyCostLimit: number | null;
  sessionTokenLimit: number | null;
  weeklyTokenLimit: number | null;
  weeklyAnchor: { weekday: number; hourUTC: number } | null;
  /** Epoch ms of a provider-side 5-hour reset the transcripts cannot show. */
  sessionResetOverrideAt: number | null;
  reservedHeadroomFraction: number | null;
  /** Read the account's own utilisation from Anthropic rather than deriving it. */
  planUsageFromApi: boolean;
  defaultPermissionMode: string;
  /** One of the enabled `modelCatalogue` ids, or null for the CLI's own default. */
  defaultModel: string | null;
  /**
   * Which models this install may start work on, in picker order.
   *
   * The one list every field naming a model is validated against. Empty means
   * no list and refuses nothing — see `modelCatalogue.ts`.
   */
  modelCatalogue: ModelCatalogueEntryDTO[];
  /** One of the enabled `codexModelCatalogue` ids, or null for the Codex CLI's own. */
  codexDefaultModel: string | null;
  /**
   * Which models a Codex run may start on. No seed: what Codex model discovery
   * listed, until the operator edits it. Empty means no list.
   */
  codexModelCatalogue: ModelCatalogueEntryDTO[];
  /** Network for an `acceptEdits` Codex run's commands. See `settings.codexNetworkAccess`. */
  codexNetworkAccess: boolean;
  /** Every Codex work cycle's reasoning effort; `null` leaves it to the model. */
  codexRunEffort: CodexEffortLevel | null;
  /**
   * The saved agent the new-run form starts on. An id, never a definition, and
   * it carries no capability — see `settings.defaultAgentId`.
   */
  defaultAgentId: string | null;
  continuationPrompt: string;
  includeSidechains: boolean;
  /** Put a delegated turn's own words in the run log. */
  forwardSubAgentText: boolean;
  /** Every work cycle's `--effort`; `null` leaves it to the CLI. See `settings.runEffort`. */
  runEffort: EffortLevel | null;
  /** A local-provider work cycle's `--effort`, in place of `runEffort`. See `settings.localRunEffort`. */
  localRunEffort: EffortLevel | null;
  /** Review a local model's branch when its run ends. See `settings.localAutoReview`. */
  localAutoReview: boolean;
  /** Send-back rounds one local branch may have, 0–5. See `settings.localFixRounds`. */
  localFixRounds: number;
  /** How many of those start without a press; null for all. See `settings.localAutoFixRounds`. */
  localAutoFixRounds: number | null;
  /**
   * Refuse a `Read` this session has already made, and cap one whole read.
   * Off by default — see `settings.readGuard`, which states what is measured
   * about it and what is not.
   */
  readGuard: boolean;
  /**
   * The most one whole `Read` may add, in tokens. Null caps nothing, and the
   * whole field is inert while `readGuard` is off.
   */
  readGuardMaxTokens: number | null;
  /** Give work cycles Claude Code's own auto-memory. See `settings.runAutoMemory`. */
  runAutoMemory: boolean;
  /** Load TokenEconomizer into Claude work cycles. See `settings.tokenEconomizer`. */
  tokenEconomizer: boolean;
  tokenEconomizerToolprune: TokenEconomizerToolprune;
  tokenEconomizerMicroskills: TokenEconomizerMicroskills;
  tokenEconomizerLoopguard: TokenEconomizerLoopguard;
  /** Minutes of quiet before a deny list is written. See `settings.tokenEconomizerQuietMinutes`. */
  tokenEconomizerQuietMinutes: number;
  /**
   * Open the next work cycle without `--resume` once the last one's context
   * passed this many tokens. Null is off, which is what every install does
   * today.
   */
  freshStartContextTokens: number | null;
  /** Work cycles only. Null means no limit. */
  maxConcurrentRuns: number | null;
  /**
   * Every `claude` child that is not a work cycle — a review, a conflict
   * resolution, a chat turn, a workflow block's deciding turn. Null means no
   * limit.
   */
  maxConcurrentAssists: number | null;
  /**
   * Work cycles on the local provider, which also count against
   * `maxConcurrentRuns`. Null means no limit.
   */
  maxConcurrentLocalRuns: number | null;
  isolationCopyGlobs: string[];
  /** Folders whose seeding list replaces the one above. */
  isolationCopyGlobsByRepo: Record<string, string[]>;
  /**
   * `--allowedTools` patterns a conflict resolution may use to check its merge.
   * Empty means none, which is what it had before this existed.
   */
  resolveAllowedTools: string[];
  /** Hard limit on one conflict resolution. Null means no cap. */
  resolutionBudgetUSD: number | null;
  /** argv that must exit 0 before Land merges. Empty is no check, not a pass. */
  landVerifyCommand: string;
  /** Folders whose check replaces the one above; a blank entry is not an entry. */
  landVerifyCommandByRepo: Record<string, string>;
  isolationPreamble: string;
  /** What a run is told when it picks up the branch the run before it had. */
  continuedWorkPrompt: string;
  telemetryForRuns: boolean;
  /** Whether a work cycle may reach the taskboard. Off unless switched on. */
  taskboardForRuns: boolean;
  /** Whether a run's claim to have finished a task is checked. Off by default. */
  validateTaskCompletion: boolean;
  /** Hard limit on one validation. Null means no cap. */
  validationBudgetUSD: number | null;
  /** How many cycles an unfinished verdict may buy one run. Never null. */
  maxValidationCycles: number;
  donePushbackPrompt: string;
  /**
   * One more work cycle to look the run's own work over after a `DONE`, per
   * provider. All three off by default. See `settings.secondGuessClaude`.
   */
  secondGuessClaude: boolean;
  secondGuessCodex: boolean;
  secondGuessLocal: boolean;
  /** What that cycle is told. `DEFAULT_SECOND_GUESS_PROMPT` when never edited. */
  secondGuessPrompt: string;
  liveGuardIntervalSeconds: number;
  /** How long a work cycle may print nothing before it is ended. Never null. */
  maxCycleSilenceMinutes: number;
  resumeGraceHours: number;
  /** How an isolated run's branch is brought into the branch it started from. */
  landStrategy: "merge" | "squash";
  killProcessGroup: boolean;
  /** Hard limit on one orchestrator-chat turn. Null means no cap. */
  chatTurnBudgetUSD: number | null;
  /** How long a settled run's event log is kept. Null keeps it for ever. */
  eventRetentionDays: number | null;
  /** How long an idle isolated checkout is kept. Null keeps it for ever. */
  checkoutRetentionDays: number | null;
  /** How long a session transcript is kept. Null keeps it for ever. */
  transcriptRetentionDays: number | null;
  /**
   * Hard limit on what this whole install may spend in a rolling 24 hours,
   * across every run, workflow block and chat turn. Null means no cap, which is
   * the shipped default — every other limit here bounds one spender.
   */
  installDailyCostLimitUSD: number | null;
  /**
   * Hard limits on Claude subscription usage as a share of the 5-hour and the
   * weekly window. A fraction 0–1; null means no cap, which is the shipped
   * default. Claude runs only — a local or Codex run spends none of it.
   */
  installSessionFractionLimit: number | null;
  installWeeklyFractionLimit: number | null;
  /** What a chat proposal runs under when it names no template. */
  chatDefaultGuards: RunGuardsDTO;
  /**
   * The mount holding the knowledge base, by id. Null is off. Names one of the
   * mounts already configured — it cannot add one — see
   * `settings.knowledgeBaseMountId`.
   */
  knowledgeBaseMountId: string | null;
  /** A directory inside that mount. `""` is the mount root. */
  knowledgeBaseSubpath: string;
  /**
   * Let a nightly run write recurring failures into that vault.
   *
   * The only field on this payload that authorises an unattended write into a
   * store this app does not own. The readout on `/dreaming` needs none of it.
   */
  dreamingEnabled: boolean;
  /** Minutes past local midnight, in `dreamingTimeZone`. */
  dreamingMinutes: number;
  /** Read twice: when the pass fires, and where a day begins. */
  dreamingTimeZone: string;
  /** Separate days a failure must span before it is written down. */
  dreamingMinDays: number;
  /** Never null — a clock removes the person who would have seen the cost. */
  dreamingMaxCostUSD: number;
  dreamingMaxPerNight: number;
}

/**
 * What each append-only store holds right now.
 *
 * A Claude Code plugin found in a workspace mount.
 *
 * Its own payload rather than a block on `SettingsDTO`, and its own row in the
 * database rather than a key of `Settings`, for one reason: the settings form
 * sends the whole object on Save, so a plugin switched on in one tab would be
 * switched back off by an unrelated save from a tab opened before it. That is a
 * nuisance for a preference and the wrong failure entirely for the list
 * deciding what code every unattended agent loads — the same reasoning that
 * keeps `newWorkPaused` out of the blob.
 */
export interface PluginDTO {
  /** Canonical absolute path as the server sees it, and the toggle's key. */
  path: string;
  /** Path relative to its mount root, which is what a person recognises. */
  relPath: string;
  mountId: string;
  mountLabel: string;
  name: string;
  version: string | null;
  description: string | null;
  /**
   * What the plugin ships — `hooks`, `skills`, `agents`, `commands`, `mcp`.
   *
   * Shown because the kinds differ in what switching one on costs. Skills,
   * agents and MCP servers put definitions into every session's context; hooks
   * and commands do not.
   */
  components: string[];
  enabled: boolean;
  /**
   * What this plugin's MCP servers did in the newest work cycle that loaded it,
   * read from that cycle's stored `system:init` (`pluginMcpSightings`). Null
   * when the plugin ships no `.mcp.json`, or none of the recent cycles loaded
   * it — which, for a plugin just switched on, is every cycle so far.
   */
  mcp: PluginMcpDTO | null;
}

/** One MCP server as a work cycle's `system:init` reported it. */
export interface McpServerStatusDTO {
  name: string;
  /** As the CLI says it: `connected`, `failed`, `needs-auth`, `pending`. */
  status: string;
  /** `dynamic` (this app's `--mcp-config`), `user`, `plugin`, `claudeai`. */
  source: string | null;
  /**
   * How many of the init's tools are this server's. A server can be connected
   * and list none: LocalModelOffload's local reader does that on purpose while
   * its model is not loaded.
   */
  tools: number;
}

export interface PluginMcpDTO {
  runId: string;
  /** When that cycle's init was stored. */
  ts: number;
  servers: McpServerStatusDTO[];
}

/** One entry of `PluginsReportDTO.problems`; mirrors `PluginProblem` in `plugins.ts`. */
export interface PluginProblemDTO {
  message: string;
  /**
   * The stored entry, when the problem is an enabled plugin the list has no row
   * for — what the problem's "Switch off" posts as `path`. Without it, a plugin
   * whose folder went or whose manifest broke would stay switched on with no
   * control anywhere to switch it off. Null when nothing is enabled.
   */
  enabledPath: string | null;
}

/** One row of Settings › Pi extensions; mirrors `PiExtension` in `piExtensions.ts`. */
export interface PiExtensionDTO {
  /** Absolute, as the applier resolved it, and the switch's key. */
  path: string;
  /** The stack that installed it. */
  stack: string;
  /** What it registers; each is named on a local cycle's `--tools` when it loads. */
  tools: string[];
  enabled: boolean;
}

/** Mirrors `PiExtensionsReport` in `piExtensions.ts`. */
export interface PiExtensionsReportDTO {
  extensions: PiExtensionDTO[];
  /**
   * Receipts that could not be read, entries refused for pointing out of their
   * stack, and switched-on extensions no stack records any more — the last with
   * `enabledPath` set, since such an extension has no row and so no switch.
   */
  problems: { message: string; enabledPath: string | null }[];
}

export interface PluginsReportDTO {
  plugins: PluginDTO[];
  /**
   * Malformed manifests, unavailable mounts, and enabled plugins that have
   * stopped resolving. Carried beside the list rather than dropped, because
   * every entry here is a plugin that is *absent* from it — and a list that
   * silently omits them cannot explain why what an operator is looking for is
   * not there.
   */
  problems: PluginProblemDTO[];
}

/** One commit GitHub has and the running build may not. */
export interface UpdateCommitDTO {
  commit: string;
  author: string;
  date: string;
  subject: string;
}

/** What GitHub's own checks said about a commit. Absent is "not known", never "passed". */
export interface UpdateCheckDTO {
  total: number;
  pending: number;
  failed: string[];
}

/** What the host's updater last read. Null commits are ones it cannot know. */
export interface UpdateReadingDTO {
  remote: string;
  branch: string;
  checkedAt: number;
  checkError: string | null;
  /** Null for a build made by hand, which records no commit. */
  running: string | null;
  runningBuiltAt: string | null;
  target: string | null;
  /** Null while `running` is. */
  behind: number | null;
  commits: UpdateCommitDTO[];
  checks: UpdateCheckDTO | null;
  blocked: string | null;
  approvals: string[];
  approveCommand: string;
}

export interface UpdateCurrentDTO {
  id: string;
  commit: string;
  phase: string;
  detail: string;
  startedAt: number;
}

export interface UpdateHistoryDTO {
  id: string;
  commit: string;
  outcome: string;
  detail: string;
  backup: string | null;
  at: number;
}

export interface UpdatesDTO {
  /** Why this install cannot update itself at all. */
  unavailable: string | null;
  connected: boolean;
  lastSeen: number | null;
  reading: UpdateReadingDTO | null;
  current: UpdateCurrentDTO | null;
  history: UpdateHistoryDTO[];
  pending: { commit: string; interrupt: boolean; go: boolean; cancelled: boolean } | null;
  inFlight: { cycles: number; assists: number; lands: number };
  queued: number;
}

/**
 * Its own payload rather than a block on `SettingsDTO` because the two answer
 * different questions — the settings are the horizons, this is what is on disk
 * inside them — and because measuring it walks directories, which a form's own
 * read must not.
 */
export interface StorageReportDTO {
  database: {
    path: string;
    bytes: number;
    /** The write-ahead log and its index, which are the same store. */
    walBytes: number;
    runEvents: number;
    telemetryRows: number;
  };
  /**
   * One entry per mount's `.uf-worktrees`. `measured: false` is a store this
   * process could not read, or would not because it is a link, not a directory
   * or outside its mount — every one a store a run start refuses — and it
   * carries no figures, because zero would say empty.
   */
  checkouts: Array<
    { mountId: string; label: string; path: string } & (
      | {
          measured: true;
          count: number;
          bytes: number;
          /** The walk hit its budget: `bytes` is a floor, never a total. */
          partial: boolean;
        }
      | {
          measured: false;
          /** Why, as a clause that reads after the store's path. */
          reason: string;
        }
    )
  >;
  /**
   * `measured: false` is a projects directory this process could not list. It
   * carries no figures, because zero would say no sessions; a directory that is
   * not there yet is a true zero and is measured.
   */
  transcripts: { path: string } & (
    | {
        measured: true;
        files: number;
        bytes: number;
        partial: boolean;
      }
    | {
        measured: false;
        /** Why, as a clause that reads after the directory's path. */
        reason: string;
      }
  );
  /**
   * The one store a recovery depends on, and the only one here the app does not
   * write. `readable: false` says this process could not look — a missing bind
   * mount or a root-owned directory — which is not the same as no backups.
   */
  backups: {
    path: string;
    readable: boolean;
    count: number;
    bytes: number;
    /** Epoch ms of the newest snapshot, or null when there is not one. */
    newestAt: number | null;
    /** More snapshots than one reading stats: `count` and `bytes` are floors. */
    partial: boolean;
  };
  lastSweep: {
    at: number;
    events: number;
    telemetry: number;
    /** Absent on a sweep recorded before `context_samples` was swept at all. */
    samples?: number;
    /** Absent on a sweep recorded before `context_compositions` was swept at all. */
    compositions?: number;
    checkouts: number;
    transcripts: number;
    transcriptBytes: number;
  } | null;
}

/** What an agent may do, as against what it is asked to do. */
export interface RunGuardsDTO {
  permissionMode: string;
  isolate: boolean;
  budget: BudgetPolicyDTO;
}

/* ------------------------------------------------------------------ */
/* Orchestrator chat                                                   */
/* ------------------------------------------------------------------ */

export interface ChatMessageDTO {
  id: string;
  ts: number;
  /**
   * Insert order, and the cursor the page's poll asks for the next batch from.
   *
   * Carried rather than left on the server because the page has to say where to
   * resume from, and the only honest answer is the last number it actually
   * merged — a count of what it holds would be wrong the moment two polls
   * overlap. Ordering is still the server's: nothing on the client re-sorts by
   * it, for the reason stated over `threadItems`.
   */
  seq: number;
  role: "user" | "assistant" | "system";
  text: string;
}

/**
 * One block of a workflow the chat proposed, as the approval card reads it.
 *
 * Guard-shaped facts only. The graph itself is on the row and the canvas will
 * draw it after approval; what a card has to carry is what a person is
 * agreeing to — where each block runs, what it may do, how many agents a
 * deciding block may start, and whether a merge block may spend on a conflict.
 * An approval gate that does not show those is a gate that gets clicked
 * through, which is `spellGuards`' reasoning one level up.
 */
export interface ProposedBlockDTO {
  name: string;
  kind: WorkflowNodeKind;
  /** The template's name, or the untemplated guard set written out. */
  guardsLabel: string;
  /**
   * The agent this block's child is started as, or null for none.
   *
   * Beside the guards and never inside them: an agent holds no tool list and no
   * permission mode, so it says who the child is rather than what the block may
   * do. `"agent deleted"` for an id the registry no longer has, which approval
   * refuses by name.
   */
  agentLabel: string | null;
  /** Where it runs. Null on a merge block, which names no workspace. */
  folderLabel: string | null;
  /** How many runs a deciding block may start, with nobody looking. */
  fanOut: number | null;
  /** How many times its failed turn is started again, each one billed. 0 elsewhere. */
  turnRetries: number;
  mergeAutoResolve: boolean;
  /** The blocks it starts after, by name. */
  after: string[];
}

/** A template's three fields the chat may write, as a card draws them. */
export interface TemplateTextDTO {
  name: string;
  prompt: string;
  /** Null is a template naming no model, so its runs take the operator's default. */
  model: string | null;
}

/**
 * What approving a template-edit proposal writes, beside what it replaces.
 *
 * Both halves are the row's frozen copies rather than the template read live:
 * the card is a diff the operator approves, and the click writes `after` only
 * while the template still reads as `before`. `refusal` is
 * `planTemplateEditProposal`'s verdict as of this read, so a card whose
 * template was edited or deleted since says so before anyone presses Approve.
 */
export interface ProposedTemplateEditDTO {
  templateId: string;
  before: TemplateTextDTO;
  after: TemplateTextDTO;
  /**
   * How many saved workflows have a block naming this template now, which is
   * how far an approval reaches past the run form. Null once the card is
   * decided, when it no longer describes a click.
   */
  workflowCount: number | null;
  /** Why approving would be refused now, or null. */
  refusal: string | null;
}

/**
 * What a schedule proposal would put in place, as the card has to state it.
 *
 * Every field is a fact the approval is taken on: how often, from when, under
 * which workflow-wide limits, and what it replaces. The cadence is the row's
 * own and frozen; the workflow's name, limits and current schedule are read
 * live, because the workflow is a handle the operator can open.
 */
export interface ProposedScheduleDTO {
  workflowId: string;
  /** Null when the workflow has since been deleted, which approval refuses. */
  workflowName: string | null;
  /** The recurrence in words, zone included — `describeSchedule`'s. */
  description: string;
  /**
   * The first start if approved now, or null where it cannot be worked out.
   * For an every-N-hours schedule this moves with every poll, because the
   * interval counts from the approval — see `intervalHours`.
   */
  nextFireAt: number | null;
  /** Set on an every-N-hours schedule, whose first start is N hours after approval. */
  intervalHours: number | null;
  /** The workflow-wide limits each start runs under, written out. */
  limitsLabel: string | null;
  /** The schedule this would replace, or null for a workflow with none. */
  replaces: { description: string; paused: boolean } | null;
  /** Why approving would be refused as things stand, or null. */
  refusal: string | null;
}

/**
 * What a proposal to start a saved workflow would start it with, as the card
 * has to state it.
 *
 * The values the chat wrote and the folder it chose are the row's own and
 * frozen; the workflow's name, its inputs' labels and their saved defaults are
 * read live, because the workflow is a handle the operator can open. So
 * `values` is every input the workflow declares **as this click would resolve
 * it** — a default the chat left alone included — because each one is pasted
 * into an unattended agent's instructions and a card that showed only what the
 * chat typed would leave the rest to be found out from the run.
 */
export interface ProposedWorkflowRunDTO {
  workflowId: string;
  /** Null when the workflow has since been deleted, which approval refuses. */
  workflowName: string | null;
  /**
   * The saved folder this start works in, with the picker's words for it, or
   * null for a workflow that saves none to choose from.
   */
  folder: { mountId: string; folder: string; label: string } | null;
  /**
   * Each declared input in declared order. `label` is "" where the workflow
   * saves none, and `variableDisplayName` is what a reader is shown.
   * `fromDefault` marks a value the chat did not write: the workflow's saved
   * default, which a person typed in the editor — or `""`, where the input is
   * optional and saves none, which is no default and must not be drawn as one.
   *
   * Where approval would be refused, and on a card already decided, this is
   * what the chat wrote and nothing resolved: a refused card still shows the
   * text its refusal is about, and a decided one is not re-read against a
   * workflow that may have been edited since.
   */
  values: Array<{ name: string; label: string; value: string; fromDefault: boolean }>;
  /**
   * Whether the workflow sets no limit for a whole press of Run, read live.
   * Approving this card is that press, so a card that starts a graph nothing
   * bounds has to be able to say so. False on a card already decided, which is
   * asked nothing of the live workflow, and where the workflow has gone.
   */
  limitOff: boolean;
  /** Why approving would be refused as things stand, or null. */
  refusal: string | null;
}

export interface ChatProposalDTO {
  id: string;
  createdAt: number;
  /**
   * What approving this does. `run` queues a run; `workflow` **saves** a
   * workflow and starts nothing — the press of Run is still the operator's;
   * `schedule` puts a saved workflow on a recurrence, so it starts itself later
   * with nobody present; `workflow-run` presses Run on a workflow a person
   * saved, with the input values on the card, so its agents start at the click;
   * `template-edit` rewrites a saved template's name, prompt and model to the
   * text on the card, which every workflow block naming it then starts with.
   */
  kind: "run" | "workflow" | "schedule" | "workflow-run" | "template-edit";
  /** Null when the proposal runs under the operator's default guard set. */
  templateId: string | null;
  /** Null when there is no template, or when it has since been deleted. */
  templateName: string | null;
  /**
   * Where the guards come from. `missing` is a named template that has been
   * deleted since — approval will refuse it rather than fall back.
   */
  guardsSource: "template" | "defaults" | "missing";
  /** The template's name, or the default guards written out. */
  guardsLabel: string;
  /**
   * A *templated* proposal's guards written out, or null.
   *
   * Built by the same function that writes out the untemplated set, so the two
   * cannot come to disagree about what a limit means. Null where there is
   * nothing left to write: an untemplated proposal already carries the figures
   * in `guardsLabel`, and a deleted template has no values to read.
   *
   * This is deliberately *not* on the card. The name is the card's answer —
   * a template is a thing the operator wrote and can go and read — and the
   * numbers go behind the fold, because `Bug fix` on its own does not say that
   * approving it authorises twelve cycles and $4.00.
   */
  guardsDetail: string | null;
  /**
   * The prompt the chat wrote for this run in place of the template's, or null
   * where the template's own prompt stands.
   *
   * The text rather than a flag, which is what it was: the card said *that* the
   * one half of a run a model may write had been rewritten, and offered no way
   * to read it.
   */
  promptOverride: string | null;
  /**
   * The saved agent this run would be started as, by name, or null for none.
   *
   * Null when the id names nothing, because the row holds only an id — the card
   * then says the agent is gone from `agentMissing` rather than inventing a
   * name. The two are separate fields for the same reason `guardsSource` is
   * separate from `guardsLabel`: "no agent was asked for" and "the one that was
   * asked for is gone" are different facts, and approval refuses only the
   * second.
   */
  agentName: string | null;
  /**
   * This proposal names an agent that is gone, or one the CLI will not
   * register. Approval refuses it by name rather than starting the run as none.
   */
  agentMissing: boolean;
  /**
   * The model the chat named for this run, or null where it named none.
   *
   * The proposal's own, never the template's resolved through it: a templated
   * card's answer is the template's name, which the operator can go and read,
   * and drawing a figure the proposal did not choose would be this card making
   * a promise about a value that is free to change before the click. Null draws
   * nothing at all — the run then uses the template's model, or the operator's
   * default, which is what every card said before this field existed.
   *
   * Beside the agent rather than inside the guard mark, and for its reason: a
   * model bounds nothing, so a figure under the shield would claim it did.
   *
   * The model decider may have written it rather than the chat, and then
   * `modelNote` says so.
   */
  model: string | null;
  /**
   * The model decider's sentence — its pick, its abstention, or why it could
   * not be asked — or null where it was not asked.
   */
  modelNote: string | null;
  /**
   * The agent CLI the run is spawned as, or null for the ordinary Claude run.
   * The card states anything else with the new-run form's warning, because the
   * person approving it is the person being told its price.
   */
  provider: RunProviderDTO | null;
  title: string;
  task: string;
  /**
   * The tasks on the board this proposal is for, in the order named; empty for
   * none. Title and status as they stand now, null together where a row has
   * gone.
   *
   * `RunTaskDTO` for `agentName`/`agentMissing`'s reason: "no task was named"
   * and "the one that was named has been deleted" are different facts. Unlike
   * the agent, **neither refuses the click** — the link is a record of what
   * prompted the work, approving it moves nothing on the board, and it changes
   * nothing about what the run may do.
   */
  tasks: RunTaskDTO[];
  /** Where it would run, as a person reads it. Null means "as the template says". */
  folderLabel: string | null;
  /**
   * The chat's own label for this proposal, which is the name a sibling's
   * `dependsOn` holds. Null where the model gave it none.
   *
   * On the card for `dependsOn`'s own reason: "Starts after `auth-fix`" is an
   * instruction with no referent unless the card being waited for says which
   * one it is, and the label resolves to a run at approval and nowhere else.
   */
  specId: string | null;
  /**
   * What this run waits for, by the chat's own labels. Empty on nearly every
   * proposal. Shown rather than only acted on, because a dependency that
   * silently did not survive approval reads exactly like one that was never
   * asked for — and the runs then work in the same checkout in whatever order
   * the queue felt like.
   */
  dependsOn: Array<{ label: string; edge: "on-success" | "on-finish" | "on-failure"; continueBranch: boolean }>;
  /** A workflow proposal's blocks. Empty on a run proposal. */
  blocks: ProposedBlockDTO[];
  /** A schedule proposal's recurrence and target. Null on every other kind. */
  schedule: ProposedScheduleDTO | null;
  /**
   * A workflow-run proposal's target, folder and input values. Null on every
   * other kind, and on a row whose record of them cannot be read — which the
   * card draws as a refusal, because approval refuses it.
   */
  workflowRun: ProposedWorkflowRunDTO | null;
  /**
   * A template-edit proposal's template and its text before and after. Null on
   * every other kind, and on a row whose record cannot be read — which the card
   * draws as a refusal, because approval refuses it.
   */
  templateEdit: ProposedTemplateEditDTO | null;
  /**
   * `superseded` is the chat having replaced this card with a corrected one,
   * and — like a superseded question — it is not a failure and should not read
   * as one. It is decided: approval refuses it, and `supersededBy` is the card
   * that took its place.
   */
  status: "pending" | "approved" | "rejected" | "failed" | "superseded";
  runId: string | null;
  /**
   * The workflow an approved workflow proposal saved, the one an approved
   * schedule proposal scheduled, or the one an approved workflow-run proposal
   * started. Never a run.
   */
  workflowId: string | null;
  /**
   * The press of Run an approved workflow-run proposal made, by instance id,
   * and null on every other row. With `workflowId` it is the page that shows
   * what the approval started — so it is null too once that record has gone,
   * which deleting the workflow takes with it: an id here is a link.
   */
  instanceId: string | null;
  /**
   * The proposal that replaced this one, by id, or null where none did.
   *
   * Both directions are carried rather than one, for the reason `list_proposals`
   * reports both: a replaced card on its own reads as work that never happened,
   * and the card that reads as its answer is the one that replaced it.
   */
  supersededBy: string | null;
  /** The proposal this one replaced, by id, or null where it replaced none. */
  supersedes: string | null;
  error: string | null;
}

/**
 * One question the chat put to the operator, as the panel reads it.
 *
 * Every question the thread has ever held is carried, decided ones included,
 * for `ChatProposalDTO`'s reason: a card that vanished when it was answered
 * reads as one nobody was ever asked, and the answer is part of what the
 * conversation *was*. `status` is what a reader keys on — `pending` is the only
 * one with anything left to do.
 *
 * Note what this deliberately does not carry, and cannot be made to: a guard, a
 * budget, a permission mode, a run. A question is a sentence and an answer is a
 * sentence, and the only thing answering one starts is another chat turn.
 */
export interface ChatQuestionDTO {
  id: string;
  createdAt: number;
  question: string;
  /** Concrete answers offered. Empty when the question has no shortlist. */
  choices: string[];
  /**
   * The operator may type instead of picking. Separate from `choices` being
   * empty: "pick one of these three" and "pick one of these three or say
   * something else" are different questions, and only the second may be
   * answered with prose.
   */
  allowText: boolean;
  /**
   * `superseded` is the operator having answered by saying something else. It
   * is not a failure and should not read as one — the question was overtaken.
   */
  status: "pending" | "answered" | "superseded";
  /** What the operator said, verbatim. Null unless `status` is `answered`. */
  answer: string | null;
  answeredAt: number | null;
}

export interface ChatDTO {
  id: string;
  createdAt: number;
  updatedAt: number;
  title: string | null;
  status: "idle" | "thinking" | "failed";
  /** This chat's own spend. Never added to any run's, or to the meters. */
  costUSD: number;
  /**
   * What turns that never settled are believed to have cost.
   *
   * Beside `costUSD` and never folded into it, which is `runs.spent_usd_est`'s
   * rule: this is priced by the app from the tokens the CLI reported, where the
   * figure above is the CLI's own. Zero on every thread that has never had a
   * turn cut off by a cancel, a timeout, a restart or the install limit.
   */
  costEstUSD: number;
  tokens: number;
  error: string | null;
  /**
   * What the turn in flight has said so far, or null.
   *
   * Persisted by the server every half-second while the turn produces output,
   * so it survives the process that produced it — which is the whole of why it
   * is a column rather than a stream. Null the moment the turn settles, because
   * the settled answer is an ordinary message in `messages` and drawing both
   * would say it twice.
   */
  partialText: string | null;
  /**
   * When the turn in flight was claimed, null when there is none.
   *
   * The clock the page draws beside "Thinking…" is measured from this and not
   * from the last message in the thread. A turn writes into the thread itself —
   * `save_template` appends a note mid-turn — and reading the thread restarted
   * the elapsed time at zero on the one surface whose job is to say how long
   * this has been going. It is the same instant `staleTurn` measures the
   * deadline against, which is what lets the page state that deadline.
   */
  turnStartedAt: number | null;
  /**
   * When the turn in flight was last heard from, null when there is none.
   *
   * The instant `staleTurn` measures the silence bound against — the row's
   * `partial_at`, falling back to the claim before the first event arrives —
   * and it is sent for the same reason `turnStartedAt` is: the page states the
   * deadline, so it must read the figure the server acts on rather than one it
   * derived. The two are different questions and the page asks both: how long
   * this has been going, and whether anything is still coming.
   */
  turnHeardAt: number | null;
  /**
   * `CHAT_IDLE_TIMEOUT_MS`, carried rather than imported.
   *
   * The page says the limit in words, so the number has to be the one the
   * server enforces rather than a copy that can drift from it — and the
   * constant lives in `chat.ts`, which reaches SQLite and
   * `node:child_process`, so a `"use client"` file may not import it even for
   * a plain number.
   *
   * It bounds **silence and not duration**, which is a difference the page has
   * to draw in words: a turn may run for as long as it keeps working, so "of
   * up to 15 min" beside a rising clock would be the one number on this surface
   * that is simply false.
   */
  turnIdleTimeoutMs: number;
  messages: ChatMessageDTO[];
  /**
   * The cursor this read started after. Zero means `messages` is the thread.
   *
   * The payload says which of the two it is, rather than the caller remembering
   * what it asked: the chat page has polls, a send, a cancel, an answer and a
   * decision all setting the same state, only one of them carries a cursor, and
   * a reader that had to match responses to requests would be one race away from
   * replacing a thread with a two-message tail. Above zero the client appends;
   * at zero it replaces, which is what every route but the poll answers with.
   */
  messagesFrom: number;
  proposals: ChatProposalDTO[];
  /**
   * Every question this thread has asked, oldest first.
   *
   * A pending question is derived from these rather than from `status`, which
   * stays the three states a *turn* can be in — see the note above
   * `listQuestions`. A chat waiting on an answer is `idle`: there is no child,
   * the operator may type anything they like into the composer, and doing so
   * supersedes what is open.
   */
  questions: ChatQuestionDTO[];
}

export interface ChatListEntryDTO {
  id: string;
  title: string | null;
  updatedAt: number;
  status: "idle" | "thinking" | "failed";
  costUSD: number;
  pendingCount: number;
  /**
   * Questions waiting on this thread. Beside `pendingCount` rather than added
   * to it: both are things waiting for the operator, but one is approving work
   * and the other is answering a sentence, and a list that summed them would
   * send the reader to the wrong half of the page.
   */
  pendingQuestionCount: number;
}

/* ------------------------------------------------------------------ */
/*                           Knowledge base                            */
/* ------------------------------------------------------------------ */

/**
 * What one node in the link graph is.
 *
 * `phantom` is the one that carries a decision. A link naming a note that does
 * not exist is how a vault records an intention, and Obsidian draws it — so it
 * is a node here rather than a dropped edge, flagged separately so a count of
 * "notes" never quietly includes the ones nobody has written.
 */
export type KnowledgeNodeKindDTO = "note" | "phantom" | "tag" | "attachment";

/** How an edge was written. `tag` is an edge from a note to a `tag` node. */
export type KnowledgeLinkKindDTO = "wikilink" | "embed" | "markdown" | "tag";

export interface KnowledgeNodeDTO {
  /** Namespaced by kind, so a tag named like a path can never collide. */
  id: string;
  kind: KnowledgeNodeKindDTO;
  title: string;
  /** Vault-relative path. `null` on a tag and on a phantom, which have none. */
  path: string | null;
  tags: string[];
  aliases: string[];
  inDegree: number;
  outDegree: number;
}

export interface KnowledgeEdgeDTO {
  from: string;
  to: string;
  kind: KnowledgeLinkKindDTO;
  /** The target as it was written, which is what a broken link is reported by. */
  target: string;
  label: string | null;
  heading: string | null;
  block: string | null;
  line: number;
  /** `false` means `to` is a phantom. The edge is still on the wire. */
  resolved: boolean;
  /**
   * The target's vault-relative path when the target is a **note**, and `null`
   * for everything else.
   *
   * One field rather than a path plus a kind, because the three states a reader
   * has to tell apart are exactly the three this makes: a path is somewhere the
   * page can open, `null` beside `resolved: true` is a real target the page
   * does not open (a tag, an attachment), and `null` beside `resolved: false`
   * is a link that goes nowhere. A plain `toPath` carrying an attachment's path
   * would put the third and the second on the same footing and render an
   * embedded image as a broken link.
   */
  toNotePath: string | null;
}

/**
 * An edge into the open note, with the note it was written in.
 *
 * Every field of `KnowledgeEdgeDTO` that names a note (`target`, `label`,
 * `toNotePath`) names the far end, which for an incoming edge is the note
 * being viewed; the linking note is only in `from`, as a node id. A Backlinks
 * panel drawn from the edge alone listed the open note once per link, each row
 * a link to the page it was already on. A second shape beside the edge rather
 * than two more fields on it, because the graph route ships every edge and
 * nothing that reads it needs them.
 */
export interface KnowledgeBacklinkDTO extends KnowledgeEdgeDTO {
  /** Vault-relative path of the note the link was written in. */
  fromNotePath: string;
  fromTitle: string;
}

export interface KnowledgeHeadingDTO {
  level: number;
  text: string;
  line: number;
}

export interface KnowledgeBrokenLinkDTO {
  /** Vault-relative path of the note the link was written in. */
  from: string;
  fromTitle: string;
  target: string;
  kind: KnowledgeLinkKindDTO;
  line: number;
}

export interface KnowledgeNoteDTO {
  path: string;
  title: string;
  /** Whatever the note's frontmatter held, arbitrary keys included. */
  frontmatter: Record<string, unknown>;
  tags: string[];
  aliases: string[];
  headings: KnowledgeHeadingDTO[];
  /** The note's text with its frontmatter block removed. */
  body: string;
  outgoing: KnowledgeEdgeDTO[];
  incoming: KnowledgeBacklinkDTO[];
}

export interface KnowledgeSearchHitDTO {
  path: string;
  title: string;
  tags: string[];
  score: number;
  /** Where the query matched, which is the whole of this search's ranking. */
  matched: "title" | "alias" | "tag" | "path";
}

/**
 * Whether a knowledge base is configured, whether it can be read, and what is
 * in it.
 *
 * `configured` and `available` are separate because the settings page has to
 * tell them apart: nothing chosen yet is a prompt to choose, and a mount that
 * has gone is a fault to fix. Every count is `null` rather than `0` when the
 * vault could not be read, so an unreachable mount and an empty one never
 * render alike.
 */
export interface KnowledgeStatusDTO {
  configured: boolean;
  available: boolean;
  /** A full sentence naming what is wrong, or `null` when nothing is. */
  error: string | null;
  mountId: string | null;
  mountLabel: string | null;
  /** Vault-relative to the mount. `""` is the mount root. */
  subpath: string;
  noteCount: number | null;
  orphanCount: number | null;
  brokenLinkCount: number | null;
  tagCount: number | null;
  attachmentCount: number | null;
  /**
   * Notes whose content is not on this disk yet — iCloud placeholders being
   * read in the background. Counted in `noteCount`, but their links, tags and
   * frontmatter are not in any figure above until this reaches 0.
   */
  pendingCount: number | null;
  /** Epoch ms of the scan these figures came from. */
  scannedAt: number | null;
  /**
   * The walk hit its cap, so every figure above is a floor rather than a
   * total. Reported rather than swallowed: a partial graph reads as complete.
   */
  truncated: boolean;
  /** Are runs handed the vault-lookup skill? Its own settings row, not a field
   * of `Settings`, for the reason `plugins.enabled` is: the settings page saves
   * the whole object, so a stale tab pressing Save would silently clear it. */
  skillEnabled: boolean;
  /**
   * The vault's own ranked search, vault-relative, or `null` if it has none.
   *
   * On the wire because the skill's behaviour turns on it and nothing else
   * would tell the operator which one they got: with a script the skill ranks,
   * without one it greps and says so. Reported even when the skill is off, so
   * the answer is visible before the switch is pressed rather than after.
   */
  skillSearchScript: string | null;
}

/**
 * One link of `GET /api/knowledge/graph`: two positions in the same answer's
 * `nodes`.
 *
 * Its own type rather than a quietly weakened `KnowledgeEdgeDTO`, because that
 * one is what `knowledgeNoteView` ships and the reader genuinely needs all ten
 * of its fields — `target`, `resolved` and `toNotePath` are the three answers a
 * wikilink in a body resolves to, and `label`, `heading`, `block` and `line`
 * are what the backlink lists draw. A shared shape whose fields had silently
 * gone would be wrong on the page that renders those links and correct nowhere
 * it was checked. The graph reads two: which node each end is.
 *
 * Positions rather than the ids, and a pair rather than an object, because the
 * ratio is what makes this the payload: measured on the vault this was written
 * against, on the URL `KnowledgeGraphView` actually requests, 26,886 edges over
 * 1,134 nodes — so every node id, which is a vault path, was on the wire an
 * average of forty-seven times. 9,864,990 bytes whole; 4,601,846 with the eight
 * unread fields dropped and the ids kept; 1,056,865 as `{ from, to }` positions;
 * 734,233 as a pair.
 *
 * Nothing past the fetch ever sees one. `expandGraph` turns them back into ids
 * at the boundary, so every filter, the local-graph walk, `capGraph` and the
 * canvas keep reading `from`/`to` as the ids they always were — see the note on
 * `GraphLink` for why an index must not survive a stage that drops nodes.
 */
export type KnowledgeGraphEdgeDTO = readonly [from: number, to: number];

export interface KnowledgeGraphDTO {
  nodes: KnowledgeNodeDTO[];
  edges: KnowledgeGraphEdgeDTO[];
  /** The vault walk hit its cap — not everything was indexed. */
  truncated: boolean;
  /** This answer hit its node cap — not everything indexed was sent. */
  capped: boolean;
}

/** One note as the browse list draws it. The body is deliberately not here. */
export interface KnowledgeListEntryDTO {
  path: string;
  title: string;
  /** The directory the note sits in. `""` is the vault root. */
  folder: string;
  tags: string[];
  /** Frontmatter `type`, which is how a vault classifies a note, or `null`. */
  type: string | null;
  /** Degrees in the **whole** graph, not in the filtered page. */
  inDegree: number;
  outDegree: number;
  /** The file's mtime, epoch ms. */
  updatedAt: number;
  /** No frontmatter block at all, which is one of the three health lists. */
  missingFrontmatter: boolean;
}

/**
 * One value a filter offers, with how many notes carry it.
 *
 * The count is over the **whole vault** and not over the current result set,
 * which is the branches page's rule: a filter that hides the values you would
 * use to change it is a filter you cannot get out of.
 */
export interface KnowledgeFacetDTO {
  value: string;
  count: number;
}

/** How the browse list is ordered. */
export type KnowledgeSortDTO = "title" | "updated" | "links";

export interface KnowledgeBrowseDTO {
  notes: KnowledgeListEntryDTO[];
  /** Notes matching the filter, before the page window is applied. */
  total: number;
  offset: number;
  limit: number;
  /** Every folder and every ancestor of one, in path order — it is a tree. */
  folders: KnowledgeFacetDTO[];
  /** Most-used first: a tag list has no order of its own to preserve. */
  tags: KnowledgeFacetDTO[];
  types: KnowledgeFacetDTO[];
  sort: KnowledgeSortDTO;
  /** The vault walk hit its cap, so `total` is a floor rather than a total. */
  truncated: boolean;
  /** `KnowledgeStatusDTO.pendingCount`, for the page that has no status. */
  pendingCount: number;
}

/** A note named by one of the health lists. */
export interface KnowledgeNoteRefDTO {
  path: string;
  title: string;
  folder: string;
}

/**
 * What is wrong with the vault, in the three shapes an operator can act on.
 *
 * Each list is cut to `listLimit` and each count is the whole of it, derived in
 * the same pass — the count and the list can therefore never disagree, which is
 * `restartClosedRuns`' rule: a badge computed by a second query is a badge that
 * drifts from the list it opens onto.
 */
export interface KnowledgeHealthDTO {
  /** Notes joined to no other note in either direction. Tags do not count. */
  orphans: KnowledgeNoteRefDTO[];
  orphanCount: number;
  /** Every link that resolved to nothing, with the note that wrote it. */
  brokenLinks: KnowledgeBrokenLinkDTO[];
  brokenLinkCount: number;
  /** Notes with no frontmatter block at all. */
  missingFrontmatter: KnowledgeNoteRefDTO[];
  missingFrontmatterCount: number;
  /** Notes indexed, which every count above is a share of. */
  noteCount: number;
  /** How many rows each list above was cut to. */
  listLimit: number;
  truncated: boolean;
  scannedAt: number;
}

/* ------------------------------------------------------------------ */
/*                             Dreaming                                */
/* ------------------------------------------------------------------ */

/**
 * One normalised failure signature, everywhere it has appeared.
 *
 * **`signature` is a string, not a cause**, and every surface that renders one
 * has to say so somewhere the reader will see it. Normalisation collapses
 * numbers, hex runs and path interiors, so one cause routinely appears as
 * several rows — the four `bwrap` denials at four different files are one
 * denial — and one row routinely carries many causes, of which `Exit code N` is
 * the worst in this corpus. A count here is a count of strings that recurred.
 */
export interface DreamingSignatureDTO {
  signature: string;
  /** The machine's own words, clipped. Never a description of them. */
  sample: string;
  /** Distinct days it appeared on, ascending. */
  days: string[];
  instances: number;
  /** Sessions it was seen in, cut to a link list rather than an audit. */
  sessions: string[];
  /** Whether this app has already written a note for it. */
  written: boolean;
}

/** A note this app wrote, and whether the file is still there. */
export interface DreamingNoteDTO {
  signature: string;
  sample: string;
  writtenAt: number;
  night: string;
  runId: string | null;
  /** Vault-relative. Null when the run wrote nothing for this signature. */
  notePath: string | null;
  daysSeen: number;
  instances: number;
  /**
   * `true` when the file is on disk, `false` when it is gone, `null` when there
   * is no path to check or the vault is unreachable.
   *
   * Three values rather than two because the vault has no version control: a
   * note deleted in Obsidian leaves no trace except its absence, and "we cannot
   * tell" must not render as "it is gone".
   */
  present: boolean | null;
}

export type DreamingNightOutcomeDTO = "selected" | "quiet" | "refused" | "failed";

export interface DreamingNightDTO {
  night: string;
  startedAt: number;
  outcome: DreamingNightOutcomeDTO;
  reason: string | null;
  runId: string | null;
  selected: number;
  /**
   * How `runId`'s run ended, as `RunDTO["status"]`; null while it is still live.
   * Also null when the night created no run or its run row has been deleted.
   *
   * Ended runs only, because the pane reads once on mount and never polls: a
   * `running` shown here would be a claim about a moment that has passed, and an
   * ending cannot go stale. `outcome` above is the night's decision and stays
   * `selected` whatever happens to the run; this is the run's own word. It
   * belongs to the **latest** run of the night — a second pass that also selects
   * replaces `runId`, and this follows it.
   */
  runEnding: RunDTO["status"] | null;
}

/**
 * A night whose notes are on a branch that is not in the vault yet.
 *
 * Its own list rather than a field on `DreamingNightDTO`: the ledger has no rows
 * for it (the signatures are held until the branch lands), so the notes tab has
 * nothing to hang it on, and a night cut from the nights list must still show.
 * Mirrors `LandingWait` in `dreamingLanding.ts`.
 */
export interface DreamingLandingDTO {
  night: string;
  /** The run page, where Land and Purge are. */
  runId: string;
  /** Signatures selected, so an upper bound on the notes on the branch. */
  selected: number;
  /** In `settleDreamingLandings`' words, lower-case and without a full stop. */
  why: string;
  /**
   * `true` when the reason moves by itself within minutes (run live, in the
   * merge queue, landed and not yet recorded). Read once, so it is drawn as true
   * when the pane loaded and never as where the night ended.
   */
  settling: boolean;
  /**
   * How the newest merge queue row ended without landing. Null for an active row
   * or none, because an active status is stale the moment it is read.
   */
  queueEnding: { status: "failed" | "skipped" | "cancelled"; message: string | null } | null;
}

/**
 * What `/dreaming` reads.
 *
 * `writerConfigured` and `refusal` are separate from `enabled` on purpose: the
 * readout half needs no configuration at all and is always available, so a page
 * that conflated them would tell an operator with no vault that there is
 * nothing to see.
 */
export interface DreamingDTO {
  /** Signatures spanning two or more days, by days spanned then instances. */
  recurring: DreamingSignatureDTO[];
  totalSignatures: number;
  totalInstances: number;
  recurringInstances: number;
  /** Days in the scanned window that carried at least one error. */
  days: string[];
  filesWalked: number;
  filesRead: number;
  /**
   * Records dropped as copies of one already counted.
   *
   * A resumed session rewrites its earlier records into the new transcript.
   * Reported rather than absorbed, because it is the difference between this
   * readout and a naive count of the same corpus, and the first note this
   * feature ever wrote flagged that gap by re-deriving the numbers.
   */
  duplicates: number;
  scannedInMs: number;
  scannedAt: number;

  /** The write half. */
  enabled: boolean;
  /** Why a night would refuse right now, or null if it would run. */
  refusal: string | null;
  /** Local time of day the nightly pass fires, and the zone it is read in. */
  fireAtMinutes: number;
  timeZone: string;
  minDays: number;
  maxPerNight: number;
  maxCostUSD: number;
  /** The vault it would write into, as a label rather than a container path. */
  vaultLabel: string | null;

  notes: DreamingNoteDTO[];
  nights: DreamingNightDTO[];
  /** Oldest first; empty when every night's notes are in the vault. */
  awaitingLanding: DreamingLandingDTO[];
  /**
   * Whether either list above was cut, and to what.
   *
   * `git-and-review.md`'s rule: a shortened list must say it is shortened. A
   * ledger that silently stopped at 500 would read as the complete record of
   * what this app has written into somebody's vault, which is the one thing it
   * must never be wrong about.
   */
  noteLimit: number;
  notesTruncated: boolean;
  nightLimit: number;
  nightsTruncated: boolean;
}

/* ------------------------------------------------------------------ */
/* The taskboard                                                       */
/* ------------------------------------------------------------------ */

/** Mirrors `TaskStatus` in `tasks.ts`; see the column note in `db.ts`. */
export type TaskStatusDTO = "open" | "claimed" | "done" | "dropped";

/** Mirrors `TaskPriority` in `tasks.ts`. Four words, and never a number. */
export type TaskPriorityDTO = "urgent" | "high" | "normal" | "low";

/** Mirrors `TaskOrigin` in `tasks.ts`: who put the task on the board. */
export type TaskOriginDTO = "operator" | "chat" | "block" | "run";

/**
 * The other end of a dependency edge, as much of it as a reader needs.
 *
 * `status` is here because the blocked reading is derived from it and a surface
 * that had the count but not the statuses could not say *which* neighbour is in
 * the way. The three project fields are here because **an edge may cross
 * projects** — a task in one folder blocking one in another is exactly the case
 * an operator needs shown — and they are split by the same `describeFolder` the
 * task itself is, so no two of them can split a path differently.
 */
export interface TaskDepRefDTO {
  id: string;
  title: string;
  status: TaskStatusDTO;
  mountId: string | null;
  mountLabel: string | null;
  /** The folder within its mount, or null when that task names no folder. */
  relPath: string | null;
}

/**
 * One task's edges, in both directions, and the reading derived from them.
 *
 * **Advisory throughout.** Nothing in this shape gates anything: a task whose
 * `blockedByCount` is not zero can still be claimed, started, commented on and
 * closed by exactly the actors that could before, and `taskTransitionRefusal` —
 * which is the whole of the board's authority model — has never heard of it.
 * `blockedByCount` is *shown*, derived at read time and never stored, so a
 * surface drawing it is reporting an ordering somebody wrote down rather than a
 * rule the app enforces. See `docs/agent/taskboard.md` for what making it
 * enforcing would cost.
 *
 * The two lists are capped at `MAX_TASK_DEP_LINKS` and the three counts are
 * not, on `runCount`'s rule: a row showing three of eleven and saying nothing
 * would report a task waiting on eleven things as one waiting on three. A
 * reader with a clipped list can always tell — `dependsOnCount` exceeds
 * `dependsOn.length` — and **anything drawing the graph itself must check
 * that** rather than treat these lists as the edge set.
 */
export interface TaskDepsDTO {
  /**
   * Tasks this one waits for. Blocking ones first, so what a cap drops is what
   * has already been done — the mirror of a clipped thread losing its oldest
   * end, and for the same reason: a clipped list showing four `done`
   * dependencies beside a `blockedByCount` of 3 names nothing a reader can act
   * on.
   */
  dependsOn: TaskDepRefDTO[];
  /** Edges out of this task, however many. May exceed `dependsOn.length`. */
  dependsOnCount: number;
  /** Tasks waiting for this one, oldest edge first. Capped the same way. */
  dependents: TaskDepRefDTO[];
  /** Edges into this task, however many. May exceed `dependents.length`. */
  dependentCount: number;
  /**
   * Dependencies that are not `done`, counted over **every** edge rather than
   * over the capped list. Zero is ready and anything else is blocked, which is
   * the one derived reading on this shape and the only one a surface may draw
   * without re-deriving it from the lists.
   *
   * `dropped` counts as blocking and that is deliberate: a task somebody
   * decided should not happen has not been done, and the ordering its dependent
   * was given still says it comes first. What the board shows is the
   * dependency's own status beside it, so the operator can see that the thing
   * in the way is one they dropped and remove the edge.
   */
  blockedByCount: number;
}

/**
 * What `GET /api/tasks/[id]/deps` answers with, at whichever depth was asked for.
 *
 * The anchor's own neighbourhood, unchanged and still at the top level, plus —
 * for `?depth=2` only — each of its level-one neighbours' own. That is exactly
 * the `ReadonlyMap<string, TaskDepsDTO>` `taskNeighbourhoodGraph` already takes
 * as its second argument, which is why the depth belongs to the **route** rather
 * than to the caller: a page that read the anchor and then asked for its
 * neighbours by id would be making the same round trip with the ids written down
 * in between, and the ids it would send are ones the route just handed it.
 *
 * A neighbour with no edges of its own is **absent** from `beyond` rather than
 * present and empty — `depsForTasks`' rule, which the graph builder already
 * treats as nothing to expand. So is a neighbour deleted between the two reads,
 * and that is now the truth rather than a gap: `ON DELETE CASCADE` took its edges
 * with it.
 */
export interface TaskDepsReplyDTO extends TaskDepsDTO {
  /** Keyed by level-one neighbour id. Absent unless `?depth=2` was asked for. */
  beyond?: Record<string, TaskDepsDTO>;
}

/**
 * One task on the board, whole.
 *
 * `mountId` and `folder` are null together or set together — the wire shape of
 * the column pair, and the reason a client may branch on either one alone.
 * `folder` is the canonical absolute path, which is what `runs.folder` holds;
 * `relPath` and `mountLabel` are what a surface actually draws, resolved here
 * so that no two of them can split the path differently.
 */
export interface TaskDTO {
  id: string;
  title: string;
  /** The brief a future agent reads with no other context. Whole, here. */
  body: string;
  status: TaskStatusDTO;
  priority: TaskPriorityDTO;
  origin: TaskOriginDTO;
  mountId: string | null;
  mountLabel: string | null;
  folder: string | null;
  /** The folder within its mount, or null when the task names no folder. */
  relPath: string | null;
  createdByRunId: string | null;
  claimedByRunId: string | null;
  /**
   * The operator holds it, doing the work themselves. Only ever set on a
   * `claimed` task, and never beside `claimedByRunId`.
   */
  claimedByOperator: boolean;
  completedByRunId: string | null;
  parentTaskId: string | null;
  /**
   * Work no run in this container can do, left for the operator. Not a status:
   * an operator-only task is still `open`, and no run may claim it — the
   * operator may, for themselves.
   */
  operatorOnly: boolean;
  /**
   * A local model's work on it was rejected by a frontier review after every
   * fix round, so no local-model run may take it on. Only the operator clears it.
   */
  needsFrontier: boolean;
  /**
   * Runs started *for* this task, newest first, capped at `MAX_TASK_RUN_LINKS`.
   *
   * The fourth relationship between a task and a run and the only one that is
   * not on the `tasks` table: the other three are records the board writes about
   * itself, and this one is `run_tasks` read back. It says nothing about
   * whether the work happened — a run named here can have completed without
   * doing the thing, which is why nothing derives this task's status from it.
   */
  runIds: string[];
  /** Runs naming this task. May exceed `runIds.length`, which is capped. */
  runCount: number;
  /**
   * Notes written on this task, so a board can draw the count without a second
   * request per row.
   *
   * Uncapped, because it is a count rather than a list: `runCount`'s rule, and
   * the thread itself is what `GET /api/tasks/[id]/comments` answers with. Zero
   * and "nobody has read the thread" are deliberately not told apart — there is
   * nothing to tell apart, since a task with no notes and a task whose notes
   * were not asked for are the same row.
   */
  commentCount: number;
  /**
   * What this task waits for and what waits for it.
   *
   * On `TaskDTO` rather than on a shape of its own for the list, so that the
   * board can draw one line of text per row without a second request — the
   * board deliberately fetches the whole page in one go, and a per-row
   * neighbourhood request would be an N+1 on a ten-second poll. That is only
   * affordable because the lists inside are capped; see `TaskDepsDTO`.
   */
  deps: TaskDepsDTO;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
}

/** Mirrors `TaskCommentAuthor` in `taskComments.ts`: which door wrote a note. */
export type TaskCommentAuthorDTO = "operator" | "chat" | "block" | "run";

/**
 * One note on a task.
 *
 * `authorRunId` is set **only** when `author` is `"run"`, and it is the run's
 * capability token's id rather than anything the write named — see
 * `normalizeTaskCommentInput`. A surface drawing a note attributes it to the
 * author and never to a run id it found beside one, because that pairing is what
 * the column exists to make checkable.
 *
 * There is no `updatedAt` and there will not be one: the thread is append-only,
 * so a note's only timestamp is when it was written.
 */
export interface TaskCommentDTO {
  id: string;
  taskId: string;
  author: TaskCommentAuthorDTO;
  authorRunId: string | null;
  body: string;
  createdAt: number;
}

/**
 * One task's thread, as `GET /api/tasks/[id]/comments` answers it.
 *
 * `TaskListDTO`'s shape without an `offset`, and the absence is the decision:
 * a thread is read whole from the top, so there is no second page to ask for and
 * `total` above `limit` is a notice rather than a cursor. What a cap drops is
 * the **oldest** end — the reply still reads oldest first, and the notes it
 * loses are the ones already answered. The day a thread needs paging is the day
 * that trade stops holding, and the answer then is an offset from the new end
 * rather than a larger cap.
 */
export interface TaskCommentListDTO {
  comments: TaskCommentDTO[];
  total: number;
  limit: number;
}

/**
 * Notes one request for a thread may carry, whatever it asks for.
 *
 * Here rather than in `taskComments.ts` for `MAX_TASK_PAGE`'s reason: the page
 * that draws a thread asks for exactly this many and then says whether `total`
 * was larger, and written twice it would report a whole thread it had not been
 * sent. Well above any thread a person writes, because what it bounds is the
 * pathological case — a run and an operator answering each other for a week —
 * rather than the ordinary one.
 */
export const MAX_TASK_COMMENTS = 200;

/**
 * One task a run or a proposal was for, as `GET /api/runs/[id]` and the chat's
 * proposal cards answer for it.
 *
 * `title` and `status` are null **together**, and that is a third state rather
 * than a missing one: the id is a record and the operator may delete a task, so
 * a run whose task has gone still names it. A surface that collapsed that into
 * "no task" would lose the provenance the column exists to hold.
 */
export interface RunTaskDTO {
  id: string;
  title: string | null;
  status: TaskStatusDTO | null;
}

/**
 * The newest notes on one task a run was started for, as
 * `GET /api/runs/[id]/task-comments` answers for it.
 *
 * A shape and a route of its own rather than a field on `RunTaskDTO`, and the
 * separation is the affordability rule `TaskDTO.deps` states the other way
 * round. There, a bounded thing rides the payload because a second request would
 * be an N+1; here the payload is the run detail route, which the run page polls
 * every three seconds for the life of a run, and a note's body runs to
 * `MAX_TASK_COMMENT` characters — so `MAX_RUN_TASKS` threads a poll is what
 * riding it would cost. `RunAgentCost`'s route makes the same trade for the same
 * page and says so.
 *
 * There is no entry for a task the operator has since deleted: `ON DELETE
 * CASCADE` took its notes with it, and a row saying "0 notes" about a task that
 * is not there would answer a question the surface never asked.
 */
export interface RunTaskNotesDTO {
  taskId: string;
  /** Oldest first, and the newest `MAX_RUN_TASK_NOTES` of them. */
  newest: TaskCommentDTO[];
  /** Notes on this task, counted over the table; may exceed `newest.length`. */
  total: number;
}

/**
 * Notes the run page draws per board task before it stops and links to the rest.
 *
 * Three rather than the whole thread, because the run page's copy is a block in
 * a column beside ten others and a thread drawn whole would be the column. Three
 * is the last exchange — a note, an answer and a reply — which is the span that
 * makes the newest one readable; a longer thread is a page of its own and there
 * is one, one link away.
 */
export const MAX_RUN_TASK_NOTES = 3;

/**
 * Characters of a task's brief the list carries.
 *
 * `MAX_LIST_PROMPT`'s decision one table over: the brief is what a future agent
 * is handed and can run to a page, where a board draws a line of it. A hundred
 * whole briefs is the payload `RunListItemDTO` was written to stop being.
 */
export const MAX_LIST_TASK_BODY = 200;

/**
 * Runs a task carries the ids of, however many name it.
 *
 * A board row draws a line, so this is what fits beside the other three run
 * links already on it rather than a limit anything asks for. `runCount` is not
 * capped, on the rule a shortened diff follows: a row showing three of eleven
 * runs and saying nothing would report a task worked eleven times as one worked
 * three times.
 */
export const MAX_TASK_RUN_LINKS = 5;

/**
 * Neighbours a task carries the refs of, each way, however many edges it has.
 *
 * Twice `MAX_TASK_RUN_LINKS` because this one is read on two surfaces with
 * different needs and one payload has to serve both: a board row draws a line
 * of text off the counts, where a task's own page draws the neighbours
 * themselves and a second request for them would be the N+1 the whole page
 * fetch exists to avoid. Ten is above any hand-drawn ordering and well below
 * the number at which `MAX_TASK_PAGE` rows carrying two of these lists becomes
 * a payload worth worrying about — which is the failure this constant exists
 * for, since nothing bounds how many edges one task may accumulate.
 *
 * The counts beside the lists are **not** capped, on `MAX_TASK_RUN_LINKS`' own
 * rule, and `blockedByCount` in particular is counted over every edge: a row
 * that showed ten neighbours and said nothing about the eleventh would report a
 * task as ready while something it waits on is still open.
 */
export const MAX_TASK_DEP_LINKS = 10;

/**
 * Rows one board request may take, whatever it asks for.
 *
 * `MAX_RUN_PAGE`'s reasoning at a third of the size: a task carries a clipped
 * brief rather than a whole run's worth of columns, and nothing expires an open
 * task, so the ceiling is what stops a board that has grown for two years being
 * one request that serialises the whole table.
 *
 * A ceiling per request and not on the board: the board pages each status to
 * its end in steps of this — see `readStatus` in `src/app/tasks/page.tsx` — so
 * a bigger board is more requests, never a larger number here. Here rather than
 * in `tasks.ts` because the dependency picker asks for exactly this many and
 * then says whether `total` was larger; written twice, it would ask for a
 * number the route silently reduced and report a whole list it had not been
 * sent.
 */
export const MAX_TASK_PAGE = 300;

/**
 * One row of the board's listing.
 *
 * The brief is clipped rather than dropped, `RunListItemDTO`'s shape: a board
 * shows enough of a task to tell two of them apart, and the route that answers
 * about one task has the rest. A clipped value carries the `…` marker so it
 * cannot be mistaken for a whole one.
 */
export type TaskListItemDTO = Omit<TaskDTO, "body"> & { body: string };

/**
 * One page of the taskboard, as `GET /api/tasks` answers it.
 *
 * `RunListDTO`'s shape and its reasoning: `total` is counted over every row
 * matching the filter rather than over the page, so a board can say what it is
 * a slice of, and `offset`/`limit` are the applied ones after the clamp rather
 * than the asked-for ones.
 */
export interface TaskListDTO {
  tasks: TaskListItemDTO[];
  total: number;
  offset: number;
  limit: number;
}

/* ------------------------------------------------------------------ */
/* What the agents can run                                             */
/* ------------------------------------------------------------------ */

/**
 * Where a tool on this install came from.
 *
 * Its own field rather than a prefix on the name, because the three sources
 * differ in what a failure costs and in what fixes one. A `gh` extension that
 * did not install says `unknown command` inside a tool call; a Python tool that
 * did not is a plugin hook ending in `|| true`, which exits 0 having done
 * nothing — measured at 213 sessions on one install (`.env.example:245-249`).
 * A `stack` is the third, and it is the only one with an applier of its own: it
 * fixes by editing a file on the host and restarting, and its failure is
 * recorded in a receipt rather than only in a boot log a restart destroys.
 */
export type ToolSourceDTO = "python" | "gh-extension" | "stack";

/**
 * What the app is willing to say about one tool.
 *
 * Seven readings and not a switch, for `SandboxDTO`'s reason: three of them —
 * `broken`, `failing`, `shadowed` — are the ways an install lies about itself,
 * and in every one of them the install record says nothing is wrong.
 * `installed` is the only word that requires all four layers to agree, because
 * it is the one an operator acts on without reading further.
 */
export type ToolStateDTO =
  | "installed"
  | "unverified"
  | "shadowed"
  | "failing"
  | "broken"
  | "failed"
  | "unknown";

/** One declared tool, and the four readings composed into one word. */
export interface ToolRowDTO {
  source: ToolSourceDTO;
  /**
   * What an operator recognises this entry by: the line as it stands in `.env`
   * for the two list variables, and the stack's directory name for a stack.
   *
   * Not unique. A stack that links three binaries is three rows sharing one
   * `spec`, because the layer that keeps the others honest resolves one command
   * at a time and a stack with one binary gone is not a stack that is fine.
   */
  spec: string;
  /** What an agent would type, or `null` when the entry names no command. */
  command: string | null;
  /** The version or tag the entry pins, or `null`. */
  pin: string | null;
  /**
   * The tag actually installed, when the source can say.
   *
   * Beside `pin` rather than instead of it, and the two disagreeing is the
   * point: an entry whose `@tag` has moved is deliberately **not** reinstalled
   * (`.env.example:229-232`), so a bumped pin and an unchanged binary is a
   * correct install that nothing in this app could see until this field.
   */
  installedPin: string | null;
  state: ToolStateDTO;
  /** Where it resolved, or `null`. A path, so this never reaches `/api/status`. */
  resolvedAt: string | null;
  calls: number;
  failures: number;
  /**
   * The server's sentence for this row.
   *
   * Written here rather than on the page for `SandboxRow`'s reason — *"a second
   * copy written here is a second thing to keep honest"* — and it names what
   * was counted and over what window, never why a call failed.
   */
  detail: string;
}

/** What `GET /api/tools` answers. */
export interface ToolInventoryDTO {
  tools: ToolRowDTO[];
  /**
   * Commands in a toolbox that no declaration claims.
   *
   * This is how installing something by hand becomes visible rather than
   * silent. Nothing removes these — the appliers touch only what their own
   * declarations name — so an unclaimed command outlives every restart.
   *
   * It over-reports in one known way and the page says so: a Python package
   * whose console script is named something other than the package lands here,
   * because a declaration carries the package name and nothing in the app joins
   * the two.
   */
  unclaimed: string[];
  /**
   * The window the invocation counts cover, in days, or `null` on an install
   * that keeps events for ever. On the page, never implied: *"nothing has
   * invoked it"* means *"not in the retained window"*.
   */
  observedWindowDays: number | null;
  /**
   * What could not be read at all — an unreadable toolbox, not an empty one.
   *
   * `PluginsReportDTO`'s reasoning: every entry here is a tool that is *absent*
   * from the list, and a list that silently omits them cannot explain why what
   * an operator is looking for is not there.
   */
  problems: string[];
  /**
   * What runs have asked the operator to install and nobody has answered.
   *
   * On this payload rather than a route of its own because the Tools section is
   * the one place it is drawn, and a list route ships the list's own DTO. A
   * request a receipt has since answered is left out once no run waits on it:
   * "installed" is never written to the request, so that test is the only way
   * an answered one stops being listed.
   */
  stackRequests: StackRequestDTO[];
}

/**
 * One request a run made through `request_stack`, as the operator reads it.
 *
 * Every string on it except `id`, `hostPath` and the verdicts is a model's
 * output — `name` and `binaries` validated to plain command names, `reason` and
 * `draft` not validated at all — so it is drawn as text and never as markup or
 * markdown, and `draft` in a preformatted block and nowhere else.
 */
export interface StackRequestDTO {
  id: string;
  name: string;
  /** Every binary any run asked for under this name. */
  binaries: string[];
  draft: string | null;
  /**
   * What the boot's own parser says about `draft`, recomputed each time this is
   * served so it is always this image's parser speaking. Null with no draft;
   * `unchecked` when the parser could not be loaded, never a guess.
   */
  draftVerdict:
    | { kind: "accepted" }
    | { kind: "refused"; reason: string }
    | { kind: "unchecked"; reason: string }
    | null;
  state: "pending" | "declined";
  /** Read from the receipts when this was served. Never stored on the request. */
  receipt:
    | { kind: "installed"; stacks: { name: string; binaries: string[] }[]; missing: string[] }
    | { kind: "failed"; reason: string }
    | { kind: "absent" };
  /**
   * Where the declaration goes, relative to the directory holding
   * `docker-compose.yml`: the default of `UF_STACKS_DIR`, which the container
   * cannot read back because it is a host path.
   */
  hostPath: string;
  createdAt: number;
  declinedAt: number | null;
  runs: {
    runId: string;
    /** Null for a run no longer on record. */
    status: RunDTO["status"] | null;
    reason: string;
    binaries: string[];
    createdAt: number;
    /** When it stopped waiting on this request; null while it still does. */
    releasedAt: number | null;
  }[];
}

/** One step of one stack's install, as the applier recorded it. */
export interface StackStepDTO {
  kind: string;
  status: "ok" | "failed";
  detail: string;
}

/**
 * One stack's whole receipt — what `GET /api/stacks/[name]` answers.
 *
 * Its own route and its own DTO rather than a field on `ToolInventoryDTO`,
 * because the list deliberately does not carry the 4 KB of stderr and a row
 * that could hold it would have stopped being a row (`01e-` §2.1). The page is
 * never filled from the list row for the same reason.
 *
 * **The three ways of having nothing are three answers and not one.** A name
 * nothing has ever written a receipt for, a receipt this build cannot read, and
 * a stack whose install failed are different facts with different fixes, and
 * collapsing them into an absent `receipt` would leave the page unable to say
 * which one the operator is looking at.
 */
export interface StackDetailDTO {
  /** Echoed from the request, so a page has something to head itself with. */
  name: string;
  receipt: StackReceiptDTO | null;
  /**
   * The container path this stack's declaration is read from.
   *
   * The **host** path is `UF_STACKS_DIR`'s compose interpolation and never
   * enters the container's environment, so the page says this and hedges the
   * host side as the default. Forwarding the variable would mean adding one the
   * entrypoint does not read to the `environment:` block, which
   * `deployment.test.ts` asserts against in both directions.
   */
  declaredAt: string;
  /** Where the tools' own caches live for this stack, whatever is in it. */
  stateDir: string;
  /**
   * What `state/<name>` is holding, in bytes, or `null` when nothing walked it.
   *
   * `null` is a real answer and not a zero: a stack that declared no `state`
   * and one whose cache could not be measured are different facts, and a zero
   * would tell an operator they have nothing to lose when nothing looked.
   */
  stateBytes: number | null;
  /**
   * Why there is no receipt to show, or `null` when there is one.
   *
   * Two shapes: `missing` is a name no receipt claims, which on this surface
   * means a stack that was never declared or one whose directory has gone;
   * `unreadable` is a file that is there and is not a receipt, which is what a
   * container killed part-way through a boot leaves behind.
   */
  absence: { kind: "missing" | "unreadable"; reason: string } | null;
}

/** Mirror of `StackReceipt` in `stacks.ts`. Paths, so it never reaches `/api/status`. */
export interface StackReceiptDTO {
  name: string;
  digest: string;
  status: "ok" | "failed" | "conflicted";
  appliedAt: string | null;
  summary: string;
  bin: { name: string; path: string }[];
  /** Commands a work cycle may not run. Empty means the stack denies nothing. */
  deny: string[];
  env: Record<string, string>;
  state: string[];
  /** The Pi extensions the install left, resolved, and the tools each registers. */
  piExtensions: { path: string; tools: string[] }[];
  steps: StackStepDTO[];
  /**
   * The last 4 KB of a failing step's stderr, and how many bytes there were.
   *
   * The two are separate because a truncated message that does not say it is
   * truncated is `status.ts:41-46`'s *"plausible number that is quietly a third
   * of the real one"*. On an `ok` receipt this is either `null` or a note about
   * something the applier declined, such as an environment key another stack
   * had already exported.
   */
  error: { text: string; bytes: number } | null;
}
