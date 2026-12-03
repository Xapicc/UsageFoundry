"use client";

import { Component, type ReactNode } from "react";
// Relative, not "@/…": tsconfig.test.json emits plain CommonJS and nothing
// rewrites the path alias at runtime, so a tested component imports this way.
import { Button, ButtonRow } from "./ui/Button";
import { Notice } from "./ui/Notice";

/**
 * A thrown value in the words the console would use for it.
 *
 * Not `String(thrown)`: React rethrows whatever a component threw, and that is
 * not always an `Error` — a rejected fetch or a library can hand over a plain
 * object, which `String` turns into "[object Object]", a message that names
 * nothing an operator could report.
 */
export function describeThrown(thrown: unknown): string {
  if (thrown instanceof Error) {
    return thrown.message ? `${thrown.name}: ${thrown.message}` : thrown.name;
  }
  if (typeof thrown === "string") return thrown;
  try {
    const json = JSON.stringify(thrown);
    // `undefined` and functions serialise to nothing at all.
    if (json !== undefined) return json;
  } catch {
    // A cycle or a BigInt; `String` below still says what kind of value it was.
  }
  return String(thrown);
}

/**
 * Next's production build replaces a server-side error's message with a
 * generic sentence and keeps this hash, which is also printed beside the real
 * message in the server's log — so it is the one way to find that line.
 */
function digestOf(thrown: unknown): string | null {
  if (typeof thrown !== "object" || thrown === null || !("digest" in thrown)) return null;
  return typeof thrown.digest === "string" ? thrown.digest : null;
}

/**
 * What stands where a region was when drawing it threw.
 *
 * It says what was thrown, in the thrown value's own words, because the
 * alternative — "something went wrong" — leaves the operator nothing to report
 * and no way to tell one failure from the next. The console still has the
 * error with its stack: see `RenderBoundary` for why nothing here prints it.
 */
export function RenderFailure({
  title,
  error,
  onRetry,
}: {
  /** Omitted where a heading above already names what failed. */
  title?: string;
  error: unknown;
  onRetry: () => void;
}) {
  const digest = digestOf(error);
  return (
    <Notice tone="danger" live>
      {title && (
        <p>
          <strong>{title}</strong>
        </p>
      )}
      {/* `anywhere` because the message is usually prose around a path or a
          property name, and one unbroken token would otherwise push the pane
          sideways. */}
      <p className={`mono text-ink [overflow-wrap:anywhere] ${title ? "mt-1" : ""}`}>
        {describeThrown(error)}
      </p>
      {digest && (
        <p className="mt-1">
          Server log reference <span className="mono">{digest}</span>
        </p>
      )}
      <ButtonRow className="mt-3">
        <Button type="button" variant="secondary" onClick={onRetry}>
          Try again
        </Button>
      </ButtonRow>
    </Notice>
  );
}

type BoundaryState = { failed: false } | { failed: true; error: unknown };

/**
 * Keeps a render-time throw inside the region that threw it.
 *
 * Without one, React unmounts everything up to the nearest boundary, and on a
 * page that polls the next answer re-feeds the same data into the same throw.
 * Where it goes matters more than what it draws: it protects only what sits
 * *outside* it, so anything that must survive — the run page's Stop control,
 * above all — has to be a sibling of the boundary, never inside it, and the
 * computation that can throw has to be inside it rather than in the parent
 * that renders it.
 *
 * `failed` rather than testing `error`, because `throw undefined` is legal and
 * would otherwise read as "nothing went wrong" and re-render into the same
 * throw for ever.
 *
 * No `componentDidCatch` and no `console.error`: React hands every error a
 * boundary catches to the root's `onCaughtError`, and Next's prints it to the
 * console in production as well as in development (`error-boundary-callbacks`
 * in next 15.5.24). Printing it here as well would log every failure twice.
 *
 * Retry clears the state and draws the children again. If the data that threw
 * is still there it throws again and this comes straight back, which is the
 * honest answer — a retry that hid the region instead would be a page that
 * looks fine and is missing its log.
 */
export class RenderBoundary extends Component<
  { title: string; children: ReactNode },
  BoundaryState
> {
  state: BoundaryState = { failed: false };

  static getDerivedStateFromError(error: unknown): BoundaryState {
    return { failed: true, error };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <RenderFailure
        title={this.props.title}
        error={this.state.error}
        onRetry={() => this.setState({ failed: false })}
      />
    );
  }
}
