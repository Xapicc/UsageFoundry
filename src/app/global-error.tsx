"use client";

import "./globals.css";
import { RenderFailure } from "@/components/RenderFailure";
import { SAFE_AREA } from "@/components/shell/AppShell";

/**
 * What the document is replaced by when the root layout itself threw — in
 * practice `AppShell` or something it draws on every page (the source list,
 * the toolbar's usage readout, quick open). `error.tsx` cannot catch those: it
 * sits inside the layout, so the shell it keeps on screen is the thing that
 * failed.
 *
 * Next renders this *instead of* the layout, which is why it owns `<html>` and
 * `<body>` and imports the stylesheet itself. React strips every attribute
 * from `<html>` when this takes it over and the theme script does not run
 * again, so this draws in the operating system's theme and the standard skin
 * whatever was chosen — and so does the shell that Try again brings back,
 * until the next full load. Measured, not assumed: docs/verification/
 * interface-pages-and-api.md.
 *
 * The plain `<a>` is a full page load rather than a client navigation, because
 * the router this would otherwise ask is part of the tree that just failed —
 * and in an installed window, which has no browser chrome, it is the only
 * reload on screen.
 */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="en">
      <body>
        {/* The insets the shell's outer box would have given it: this is the
            whole window in an installed app, under the notch included. */}
        <main id="main" style={SAFE_AREA}>
          <div className="px-4 pt-5 pb-12 sm:px-5">
            <h1 className="mb-1 text-xl font-semibold tracking-tight">
              UsageFoundry could not be drawn
            </h1>
            <p className="mb-5 max-w-[80ch] text-sm text-ink-muted">
              Runs on the server are unaffected and keep going.{" "}
              <a href="/" className="underline underline-offset-2">
                Open the dashboard
              </a>
            </p>
            <RenderFailure error={error} onRetry={reset} />
          </div>
        </main>
      </body>
    </html>
  );
}
