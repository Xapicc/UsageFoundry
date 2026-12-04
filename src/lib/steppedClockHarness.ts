import { mock } from "node:test";

/**
 * Lets a test pass a production wait that is a `setTimeout` (and, where the
 * code polls against `Date.now()`, the clock) without spending it, while the
 * children the test spawned keep running in real time.
 *
 * Time is moved in small steps with a real pause between them rather than in
 * one jump, because what ends a wait here is usually an event from a child (its
 * exit, its pipe closing) that arrives in real time and *then* schedules the
 * next timer. A jump past that timer would also fire every later one, the
 * overall deadlines that settle a call on the timeout's word included, and the
 * case would pass without the path it names being the one that settled.
 */

/** The real timer, taken before any mock replaces the global, for the pauses and polls a test itself makes. */
const realSetTimeout = globalThis.setTimeout;

export function realPause(ms: number): Promise<void> {
  return new Promise((resolve) => realSetTimeout(resolve, ms));
}

export interface DriveOptions {
  /** Time is not moved until this is true, so a wait that has not started cannot be run out before its child exists. */
  ready?: () => boolean;
  /** Moved in one tick once `ready`, for a wait that nothing real can end early. */
  jumpMs?: number;
  stepMs: number;
  pauseMs: number;
  /** The most mocked time that may pass; past it the case fails rather than ticking for ever. */
  limitMs: number;
}

export interface SteppedClock {
  /** Mocked milliseconds passed so far. */
  readonly ticked: number;
  /** Moves time until `work` settles, and returns what it settled with. */
  drive<T>(work: Promise<T>, options: DriveOptions): Promise<T>;
  restore(): void;
}

export function steppedClock(apis: ReadonlyArray<"setTimeout" | "Date">): SteppedClock {
  mock.timers.enable({ apis: [...apis], now: Date.now() });
  let ticked = 0;
  return {
    get ticked() {
      return ticked;
    },
    async drive<T>(work: Promise<T>, options: DriveOptions): Promise<T> {
      let settled = false;
      const outcome = work.finally(() => {
        settled = true;
      });
      outcome.catch(() => {});
      let jumped = options.jumpMs === undefined;
      while (!settled) {
        await realPause(options.pauseMs);
        if (settled || (options.ready && !options.ready())) continue;
        const move = jumped ? options.stepMs : options.jumpMs!;
        jumped = true;
        if (ticked + move > options.limitMs) {
          throw new Error(`still pending after ${ticked}ms of mocked time (limit ${options.limitMs}ms)`);
        }
        mock.timers.tick(move);
        ticked += move;
      }
      return outcome;
    },
    restore() {
      mock.timers.reset();
    },
  };
}
