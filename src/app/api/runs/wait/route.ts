import { NextResponse } from "next/server";
// Relative, not "@/…": the test beside this file loads it, and the test build
// emits plain CommonJS that nothing rewrites the alias in.
import { subscribe, type PersistedRunEvent } from "../../../../lib/orchestrator";
import { RUN_WAIT_HEADER, readRunWait, redeemRunWait } from "../../../../lib/runWait";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * How often a held wait reads its runs again without being told to.
 *
 * The status event is what ends a wait promptly. This is for a status written
 * without one, because a wait that misses its run's ending never returns, and
 * the session it was meant to wake looks exactly like one whose run is still
 * going.
 */
const RECHECK_MS = 30_000;

/**
 * One held request that answers when the first of its runs stops working. See
 * `runWait.ts`.
 *
 * **Exempted from the edge gate in `middleware.ts`**, because its credential is
 * the capability `POST /api/runs/watch` minted, and only this process can check
 * it. Keep the two together: without the check below, this route is an open
 * read of any run's status.
 *
 * The headers go out at once and the body only at the end, as one JSON line,
 * because the reader is a `curl` whose output a model reads whole when it
 * exits, and a heartbeat would be noise in it. A connection that dies is the
 * client's to notice, through curl's TCP keepalive, and curl then exits
 * non-zero, which wakes the session with an error rather than leaving it
 * waiting for ever.
 */
export async function GET(req: Request) {
  const capability = req.headers.get(RUN_WAIT_HEADER) ?? "";
  const runIds = capability === "" ? null : redeemRunWait(capability, Date.now());
  if (!runIds) {
    return NextResponse.json(
      { error: "This wait is unknown, already used or expired. Call watch_runs for a new one." },
      { status: 401 },
    );
  }

  const encoder = new TextEncoder();
  let end: (line?: string) => void = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let ended = false;
      const unsubscribes: (() => void)[] = [];
      const recheck = setInterval(() => check(), RECHECK_MS);
      // One held wait must not be a reason the process stays alive.
      recheck.unref?.();

      end = (line) => {
        if (ended) return;
        ended = true;
        clearInterval(recheck);
        for (const unsubscribe of unsubscribes) unsubscribe();
        try {
          if (line !== undefined) controller.enqueue(encoder.encode(line));
          controller.close();
        } catch {
          // The client has gone, and there is nobody left to tell.
        }
      };
      const check = () => {
        const reading = readRunWait(runIds);
        if (reading.finished.length > 0) end(`${JSON.stringify(reading)}\n`);
      };

      // Subscribed before the first read, with nothing awaited between them: a
      // status written in that gap would otherwise wait for the recheck.
      for (const runId of runIds) {
        unsubscribes.push(
          subscribe(runId, (e: PersistedRunEvent) => {
            if (e.kind === "status") check();
          }),
        );
      }
      req.signal.addEventListener("abort", () => end());
      // A signal that aborted before the listener was added never fires it.
      if (req.signal.aborted) end();
      else check();
    },
    cancel() {
      end();
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    },
  });
}
