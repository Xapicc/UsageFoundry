"use client";

import { RenderFailure } from "@/components/RenderFailure";

/**
 * What a page that threw while drawing is replaced by.
 *
 * Next mounts this inside the root layout, around the page, so `AppShell` —
 * the source list, the toolbar and quick open — stays on screen and the
 * operator can still get to any other pane, including a run's page and its
 * Stop control. Without it one render-time TypeError unmounted the whole
 * document. Next also clears it on navigation, so leaving is a way out too.
 *
 * Retry re-mounts the page, which re-reads its data from scratch; whether that
 * helps depends on whether the data that threw is still being served.
 *
 * `layout.tsx` itself is outside this boundary by Next's design, which is what
 * `global-error.tsx` is for.
 */
export default function PageError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <>
      <h1 className="mb-1 text-xl font-semibold tracking-tight">
        This page could not be drawn
      </h1>
      {/* The one fact the error itself does not say, and the one an operator
          looking at a broken page most needs: nothing stopped, and nothing
          stopped spending. */}
      <p className="mb-5 max-w-[80ch] text-sm text-ink-muted">
        Runs on the server are unaffected and keep going.
      </p>
      <RenderFailure error={error} onRetry={reset} />
    </>
  );
}
