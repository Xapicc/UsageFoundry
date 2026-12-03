"use client";

import { usePathname } from "next/navigation";
import { ButtonLink } from "@/components/ui/Button";

/**
 * Any address no route answers, drawn inside the shell like every other page
 * rather than as Next's bare default, which has neither the source list nor
 * the app's type.
 *
 * The path is printed because an installed window has no address bar: without
 * it, a mistyped or stale link leaves nothing on screen saying what was asked
 * for.
 */
export default function NotFound() {
  const pathname = usePathname();
  return (
    <>
      <h1 className="mb-1 text-xl font-semibold tracking-tight">
        Page not found
      </h1>
      <p className="mb-5 max-w-[80ch] text-sm text-ink-muted [overflow-wrap:anywhere]">
        Nothing here answers <span className="mono">{pathname}</span>
      </p>
      {/* The pane's page box is a flex column, which would stretch a bare
          link to the full width of the window. */}
      <div>
        <ButtonLink href="/">Dashboard</ButtonLink>
      </div>
    </>
  );
}
