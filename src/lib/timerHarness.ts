/**
 * Test support: lets a case not sleep through a fixed wait in the code under
 * test, without that code carrying a knob for it.
 *
 * The suite's slowest cases were not working but waiting: on a two-second poll
 * (`workflows.ts`'s `MERGE_POLL_MS`, `validation.ts`'s `VERDICT_POLL_MS`), on a
 * retry ladder (`landResolve.ts`'s `afterPassingRefusal`), on a flat delay
 * (`/api/login`'s `uniformDelay`). Measured 2026-12-04, such waits were over
 * half of the 576 s the tests summed to. A seam in each module would have put a
 * test's convenience into production paths whose timing is the product's
 * reasoning, so the shortening is done here, from outside: `setTimeout` is
 * wrapped for the process, and a timer is shortened only when it has the named
 * length *and* was set from the named function, read off the stack. Another
 * timer of the same length in the same process, a child's kill grace say,
 * keeps its length.
 *
 * What a case must not lose is its proof. Shortening a wait keeps the order of
 * events and changes how long they take, so a case that asserts an order, a
 * state or a count is unchanged, and `entered` gives it something better than
 * a clock to wait on: that the wait under test was reached, or went round
 * again. A case that asserts a duration must not shorten the wait it measures.
 *
 * The match is by a length and a name that live in another file, so it can go
 * stale: rename the function or change the constant and nothing is shortened.
 * That fails safe, the case sleeping the real wait as it did before, but
 * silently slow. A harness that shortens for a whole file therefore ends on
 * `assertEntered`, which turns the drift into a failure naming it.
 */
import assert from "node:assert/strict";

/** One installed shortening: how often it matched, and how to take it out. */
export interface ShortenedSleep {
  /** How many times the sleep has been entered since this was installed. */
  entered: number;
  /**
   * How many of those sleeps have run out. Below `entered` while one is still
   * being waited on, and for good after one that was cleared instead.
   */
  fired: number;
  /** Take the shortening out. The wrapper leaves `setTimeout` once none is installed. */
  restore(): void;
}

interface Shortening {
  lengths: readonly number[];
  calledBy: RegExp;
  to: number;
  onEnter: ((ms: number) => void) | undefined;
  handle: ShortenedSleep;
}

const installed = new Set<Shortening>();
let realSetTimeout: typeof setTimeout | null = null;

/**
 * The stack at the timer's call, read deeper than the default ten frames: the
 * promise executor, an `await`ed helper and the test runner's own frames stand
 * between the function that wanted the sleep and `setTimeout`.
 */
function stackHere(): string {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 40;
  const stack = new Error().stack ?? "";
  Error.stackTraceLimit = limit;
  return stack;
}

function wrappedSetTimeout(real: typeof setTimeout): typeof setTimeout {
  // The compiler wants `setTimeout`'s own overloads and `__promisify__`; the
  // wrapper passes every argument through and only ever changes the length.
  const wrapped = ((handler: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
    if (typeof ms === "number") {
      let stack: string | null = null;
      for (const shortening of installed) {
        if (!shortening.lengths.includes(ms)) continue;
        stack ??= stackHere();
        if (!shortening.calledBy.test(stack)) continue;
        shortening.handle.entered += 1;
        shortening.onEnter?.(ms);
        return real(
          // A function, not an arrow: a timer's handler is called with the
          // timer as `this`, and that is passed on with the arguments.
          function (this: unknown, ...args: unknown[]) {
            shortening.handle.fired += 1;
            handler.apply(this, args);
          },
          shortening.to,
          ...rest,
        );
      }
    }
    return real(handler, ms, ...rest);
  }) as typeof setTimeout;
  // `util.promisify(setTimeout)` finds the promise form on a symbol of the
  // function itself, and throws on a `setTimeout` that lacks it.
  for (const symbol of Object.getOwnPropertySymbols(real)) {
    const descriptor = Object.getOwnPropertyDescriptor(real, symbol);
    if (descriptor) Object.defineProperty(wrapped, symbol, descriptor);
  }
  return wrapped;
}

/**
 * Shorten every sleep of `ms` (one length, or any of several) that `calledBy`
 * sets, to `to` milliseconds, until `restore()`.
 *
 * `calledBy` is the name of the function whose body calls `setTimeout`, or of
 * one that called it without an `await` between, as it is declared in the
 * source. A function that only awaits the one setting the timer does not match.
 * `onEnter` runs at each matched sleep, before it starts, with the length that
 * was asked for: the place to let go of whatever the code under test is
 * waiting out, so that the release meets the wait rather than racing it.
 *
 * Restore in a `finally` or an `after`: the wrapper is on `globalThis`. Of two
 * shortenings that match one timer the first installed takes it and counts
 * it. And not beside `node:test`'s `mock.timers` on `setTimeout` in one case:
 * whichever of the two is restored second puts back what the other had
 * replaced. `util.promisify(setTimeout)` and `node:timers/promises` keep
 * working while this is installed and are never shortened by it.
 */
export function shortenSleep(
  match: { ms: number | readonly number[]; calledBy: string; onEnter?: (ms: number) => void },
  to = 20,
): ShortenedSleep {
  if (!/^[A-Za-z_$][\w$]*$/.test(match.calledBy)) {
    throw new Error(`shortenSleep: calledBy must be a function's name, got ${JSON.stringify(match.calledBy)}`);
  }
  const shortening: Shortening = {
    lengths: typeof match.ms === "number" ? [match.ms] : match.ms,
    // A frame reads "at name (", "at Object.name (" or "at new name (". Not
    // "at async name (": that is a function awaiting whatever set the timer,
    // and a callee's sleep of the same length is not the one that was named.
    calledBy: new RegExp(`^\\s*at (?:new )?(?:[\\w$]+\\.)*${match.calledBy.replace(/\$/g, "\\$")} `, "m"),
    to,
    onEnter: match.onEnter,
    handle: {
      entered: 0,
      fired: 0,
      restore(): void {
        installed.delete(shortening);
        if (installed.size === 0 && realSetTimeout) {
          globalThis.setTimeout = realSetTimeout;
          realSetTimeout = null;
        }
      },
    },
  };
  if (!realSetTimeout) {
    realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = wrappedSetTimeout(realSetTimeout);
  }
  installed.add(shortening);
  return shortening.handle;
}

/**
 * Whether this process was asked for a subset of its cases. The runner hands a
 * file's process the selection flags it was given, and a subset need not reach
 * the wait a whole file always reaches.
 */
function runsASubset(): boolean {
  const selects = /(?:^|\s)--test-(?:name-pattern|skip-pattern|only)(?:=|\s|$)/;
  return process.execArgv.some((arg) => selects.test(arg)) || selects.test(process.env.NODE_OPTIONS ?? "");
}

/**
 * The drift guard for a shortening installed for a whole file: fails when the
 * file ran and the sleep was never entered. `what` names the wait, as
 * "workflows.ts's pause() (MERGE_POLL_MS)". Call it last, in an `after` of its
 * own, so that a failure does not skip the file's cleanup; and only where every
 * whole run of the file enters the sleep. It says nothing under
 * `--test-name-pattern` and its kin, where one case run alone would otherwise
 * fail the file for a wait it has no reason to reach.
 */
export function assertEntered(sleep: ShortenedSleep, what: string): void {
  if (runsASubset()) return;
  assert.ok(
    sleep.entered > 0,
    `${what}: no such sleep was set, so nothing was shortened. The function was renamed or the ` +
      "length changed, and these cases are sleeping the real wait again; or the code under test " +
      "no longer reaches the wait at all",
  );
}
