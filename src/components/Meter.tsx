"use client";

// Relative, not "@/lib/format": tsconfig.test.json emits plain CommonJS and
// nothing rewrites the path alias at runtime, so a tested component has to
// import the way src/lib already does.
import { fmtPct, severityFor, type Severity } from "../lib/format";
import { AsciiBar } from "./ui/AsciiBar";

/**
 * A single limit meter.
 *
 * `fraction === null` means no ceiling is configured. That renders as a hatched
 * indeterminate bar rather than an empty one — an empty bar reads as "0% used,
 * plenty left", which is the opposite of "we don't know".
 *
 * `upperFraction` is an optional second, higher reading for the same reading's
 * subject: the figure the guard acts on, where the solid fill is what was
 * measured. It is drawn as a hatched band extending past the solid fill,
 * because that span is precisely the part we cannot put a number on. Without
 * it the budget guard would refuse a run at a threshold the visible meter has
 * not reached, with nothing on screen to explain why.
 *
 * *What* widens it differs by call site — the guard's dearer pricing
 * (`guardCostOf`) on a window meter, a work cycle that stopped before reporting
 * on a spend one — so the sentence a screen reader hears comes from the caller as
 * `upperHint`. It used to be one guess made here, and that guess was false at
 * three of this component's call sites.
 */

export type MeterSize = "compact" | "default" | "hero";

/**
 * Picked by a map, not by two competing CSS rules.
 *
 * `severityFor(null)` returns "ok", so an unknown fill used to carry both
 * `data-sev="ok"` and `data-unknown="true"` and the hatch won only because its
 * rule was declared three lines later in the stylesheet. As Tailwind variants
 * that tiebreak would move to Tailwind's internal variant sort order, which is
 * not a documented contract — and since an unknown fill is clamped to full
 * width, losing the race paints a solid green 100% bar. That is a worse lie
 * than the empty bar this component exists to avoid, so `known` short-circuits
 * before the severity map is ever consulted.
 */
const SEVERITY_FILL: Record<Severity, string> = {
  ok: "bg-ok",
  warn: "bg-warn",
  danger: "bg-danger",
};

/**
 * The same three severities as a text colour, for the skin whose fill is a run
 * of characters. Same short-circuit, for the same reason: `severityFor(null)`
 * is "ok", and an unknown bar tinted green is the lie this component exists to
 * refuse, in a second place.
 */
const SEVERITY_TEXT: Record<Severity, string> = {
  ok: "text-ok",
  warn: "text-warn",
  danger: "text-danger",
};

/**
 * Complete class strings per size, never interpolated — Tailwind scans source
 * as text, so `h-${n}` emits nothing and does it silently. Same rule the tone
 * maps in `ui/Badge` and `ui/Button` follow.
 *
 * `hero` exists for the one meter the dashboard is built around: the 5-hour
 * window. Size is how that card says it leads, so the track and the reading
 * both step up rather than the card being tinted a different colour.
 */
const SIZE: Record<
  MeterSize,
  {
    root: string;
    head: string;
    track: string;
    value: string;
    /** The guard's higher reading. Never larger than `value` at the same size. */
    upper: string;
    detail: string;
    /**
     * The ascii skin's cell count **until the bar has measured itself**, which
     * is the server's render and every meter under the default skin. After one
     * layout pass `AsciiBar` fits itself to the box it is in, because the width
     * of a cell is the reader's font and not a constant this app can budget
     * against — `fittedCells` in `ui/AsciiBar.tsx` has the two measurements that
     * differ by 40%.
     *
     * So what this ladder still decides is the *narrow* end, where a meter is
     * nearly the width of its card either way, and it keeps stepping with the
     * size for the reason the track height does: under this skin a bar is one
     * row of text and has no height to step.
     *
     * Budgeted against **one em a cell**, which is not the monospace advance:
     * the block glyphs come from a fallback face at one glyph per em where the
     * mono face does not answer for the range, and
     * `docs/agent/conventions.md`'s character-art bullet has the measurement and
     * why the failure is silent. An em here is `text-sm`, 13px. The narrowest
     * card a meter lands in is 326px — a 390px viewport, less the page's `px-4`
     * and the card's `max-md:p-4` — and `(cells + 2) * 13 <= 326` allows 23.
     * The ladder stops short of that so a browser with a larger minimum font
     * size has somewhere to go before the one unmeasured frame overflows.
     */
    cells: number;
  }
> = {
  compact: {
    root: "mt-2.5 first:mt-0",
    head: "mb-1.5",
    track: "h-1.5",
    value: "text-xs",
    upper: "text-xs",
    detail: "mt-1.5",
    cells: 12,
  },
  default: {
    root: "mt-3",
    head: "mb-1.5",
    track: "h-2",
    value: "text-sm",
    upper: "text-xs",
    detail: "mt-2",
    cells: 16,
  },
  hero: {
    root: "mt-3",
    head: "mb-2",
    track: "h-3",
    value: "text-lg",
    upper: "text-sm",
    detail: "mt-2",
    cells: 20,
  },
};

/**
 * A reading below about half a percent is a sub-pixel sliver on a 200px track,
 * so it paints as an empty bar — the same lie the hatch exists to prevent at
 * the other end of the scale. The floor is on the *drawn* width only:
 * `aria-valuenow` and the printed percentage keep reporting the true figure,
 * and a genuine zero still draws nothing.
 */
const MIN_VISIBLE_PX = 3;

/**
 * The fill's own motion, off the kit's tokens rather than the 200ms/ease-out
 * this used to hardcode.
 *
 * `--motion-slow` is the step globals.css defines as "something travelling a
 * distance the eye must follow (a meter)", and a hardcoded duration is a second
 * place that has to be remembered when that step moves. Width is the one
 * property animated here, which is also why this is not `ui-transition`: that
 * utility deliberately omits width, because a *control* must not resize between
 * its states — a level indicator is not a control, and its width is the reading.
 */
const FILL_MOTION =
  "transition-[width] duration-[var(--motion-slow)] ease-standard";

/**
 * What the hatched band is announced as when a caller names nothing.
 *
 * The one thing true at every call site is the split itself: the solid fill is
 * a floor of what was measured and the band is this app's own estimate on top
 * of it. Anything more specific — which is to say any *mechanism* — is a claim
 * about a particular meter, and a default that named one would go on being
 * spoken at the meters where it is false, which is exactly the defect this
 * replaced.
 */
const UPPER_HINT_DEFAULT =
  "counting what this app estimated as well as what it measured";

export function Meter({
  label,
  fraction,
  upperFraction,
  upperHint = UPPER_HINT_DEFAULT,
  detail,
  value,
  upperValue,
  unknownHint = "no ceiling set",
  size = "default",
}: {
  label: string;
  fraction: number | null;
  upperFraction?: number | null;
  /**
   * Completes the spoken sentence "…, up to 80.0% ___", saying what the band
   * past the solid fill is. Announced only — the sighted reading of the band is
   * the second reading in the head and the hatch on the track, and this string
   * is never drawn.
   *
   * Required in practice rather than by the type, because only the caller knows
   * what widens its own reading; `UPPER_HINT_DEFAULT` is what a caller that
   * supplies nothing promises, and it is deliberately mechanism-free.
   */
  upperHint?: string;
  detail?: string;
  /**
   * Replaces the percentage in the head, for readings where the raw pair says
   * more than the ratio does ("2/5" over "40.0%"), or to say in words what a
   * figure past the end of the track cannot show. Ignored when the fraction is
   * unknown — that state must keep saying so rather than showing any number.
   */
  value?: string;
  /**
   * How the band's own reading is spelled once `value` has replaced the
   * percentage — the dash in the head joins two ends of one range, so both ends
   * have to be the same kind of quantity. Required in practice rather than by
   * the type: a caller that overrides `value` and supplies nothing here gets no
   * band drawn at all, in the head, on the track or to a screen reader, because
   * this component has no way to spell a dollar figure from a fraction and a
   * percentage next to a dollar figure is not a range.
   */
  upperValue?: string;
  unknownHint?: string;
  size?: MeterSize;
}) {
  const known = fraction !== null && Number.isFinite(fraction);
  const clamped = known ? Math.min(Math.max(fraction, 0), 1) : 1;
  const sz = SIZE[size];

  // Only meaningful when it exceeds the known reading; equal values are the
  // normal, fully-priced case and must not draw a zero-width band.
  const bandExceedsFill =
    known &&
    upperFraction !== null &&
    upperFraction !== undefined &&
    Number.isFinite(upperFraction) &&
    upperFraction > fraction;

  const reading = known ? (value ?? fmtPct(fraction)) : null;

  /**
   * The band's reading, or `undefined` for "do not draw one".
   *
   * A caller that overrode `value` is naming some quantity that is not a
   * percentage — money, or a pair like "2/5" — and the percentage this would
   * otherwise print sits on the far side of an en dash from it, which reads as
   * one range with two units in it (`$12.40 – 18.9%`). There is nothing to fall
   * back to: only the caller knows how its own quantity is spelled. So an
   * unspellable band is dropped from the head, the track and `aria-valuetext`
   * together, because a hatch nothing explains is the same defect one step
   * quieter.
   */
  const upperReading = !bandExceedsFill
    ? undefined
    : value === undefined
      ? fmtPct(upperFraction)
      : upperValue;
  const hasUpper = upperReading !== undefined;
  const upperClamped = bandExceedsFill
    ? Math.min(Math.max(upperFraction, 0), 1)
    : clamped;

  return (
    <div className={sz.root}>
      <div
        className={`flex items-baseline justify-between gap-3 text-xs text-ink-muted ${sz.head}`}
      >
        {/* `text-balance` because the label is the part that gives (below), and
            a label that gives by one word is the worst way to: the ascii skin's
            mono face is wider than the proportional one, so at 390px "Spent by
            everything this app runs" overran its line by six pixels and left
            "runs" alone on the second. Balanced, the same wrap is two even
            lines. It does nothing to a label that fits, so the default skin
            draws what it did. */}
        <span className="text-balance">{label}</span>
        {/* An unknown reading is never scaled up with the size: it is a
            statement that there is no figure, and setting it in the headline
            weight the known reading uses makes absence look like a value. */}
        {/* `shrink-0` on both: the label is prose and the reading is a figure,
            so the label is what gives when the two do not fit on one line. Left
            shrinkable, the reading is a flex item that wraps at its own spaces —
            and this reading's spaces are inside `82.4% – 91.1%`, which broke
            after the en dash at 390px and read as two unrelated figures on two
            lines. The pair is one reading and the dash is what says so. */}
        {known ? (
          <span
            className={`shrink-0 font-semibold tabular-nums text-ink ${sz.value}`}
          >
            {reading}
            {hasUpper && (
              <span className={`font-medium text-ink-muted ${sz.upper}`}>
                {" "}
                – {upperReading}
              </span>
            )}
          </span>
        ) : (
          <span className="shrink-0 text-xs font-medium text-ink-muted">
            {unknownHint}
          </span>
        )}
      </div>
      {/* `uf-meter` on the track itself rather than a second element beside it:
          this is the node carrying `role="progressbar"` and the whole spoken
          reading, and a skin that swapped it for a different box would take the
          accessible widget off the page every time the toolbar was clicked.
          Under the ascii skin the box goes flat and its two fills stop being
          drawn — the element, its role and its value stay exactly where they
          were, and the characters are its aria-hidden child. */}
      <div
        className={`uf-meter relative overflow-hidden rounded-full border border-line bg-inset ${sz.track}`}
        role="progressbar"
        aria-valuenow={known ? Math.round(clamped * 100) : undefined}
        aria-valuemin={0}
        aria-valuemax={100}
        // Spoken instead of the bare percentage in the three cases where the
        // number alone misleads: no ceiling at all, a guard reading that sits
        // above the visible bar, and a reading at or past the end of the track,
        // where `aria-valuenow` has stopped at 100 and the head is the only
        // thing that still says how far (or, with a caller's `value`, that the
        // limit was reached at all). The second reads its explanation off the
        // caller — a sighted reader has the hatch, the two readings and the
        // card's own prose to tell the bands apart, and this sentence is all a
        // screen reader gets. It quotes the head's own two readings rather than
        // re-deriving percentages, so the sentence and the screen never name
        // two different quantities.
        aria-valuetext={
          !known
            ? unknownHint
            : hasUpper
              ? `${reading}, up to ${upperReading} ${upperHint}`
              : fraction >= 1
                ? (reading ?? undefined)
                : undefined
        }
        aria-label={label}
      >
        {/* Absolutely positioned so the hatched upper band can sit *behind* the
            solid known-spend bar. As block siblings the second would be laid
            out below the first and clipped away by overflow-hidden. */}
        {hasUpper && (
          <div
            className={`hatched uf-plain absolute inset-y-0 left-0 rounded-full ${FILL_MOTION}`}
            data-unknown="true"
            style={{ width: `${upperClamped * 100}%` }}
          />
        )}
        <div
          className={`uf-plain absolute inset-y-0 left-0 rounded-full ${FILL_MOTION} ${
            known ? SEVERITY_FILL[severityFor(fraction)] : "hatched"
          }`}
          data-sev={known ? severityFor(fraction) : undefined}
          data-unknown={!known}
          style={{
            width: `${clamped * 100}%`,
            minWidth: clamped > 0 ? MIN_VISIBLE_PX : undefined,
          }}
        />
        {/* Handed the *raw* readings, not the clamped pair above: the band is
            only drawn where it genuinely exceeds the fill, and that comparison
            is the caller's two numbers rather than two widths. `hasUpper` and
            not `bandExceedsFill`, so a band the head could not spell is absent
            from the characters exactly as it is from the pixels. */}
        <AsciiBar
          fraction={fraction}
          upperFraction={hasUpper ? upperFraction : null}
          cells={sz.cells}
          className="text-sm"
          fillClassName={known ? SEVERITY_TEXT[severityFor(fraction)] : ""}
        />
      </div>
      {/* `text-ink-muted`, not `text-ink-faint`: this line names the ceiling the
          bar above is measured against, and `--fg-faint` is 3.4:1 on the card
          surface in light and 3.6:1 in dark — under 4.5:1 at 12px in both. */}
      {/* The track spans its card and this line does not, which is `Notice`'s
          split: the bar has to be the card's width to be read against it, and
          this is a sentence. 68ch is the measure `Hint` and `ListRow` already
          state. */}
      {detail && (
        <div className={`max-w-[68ch] text-xs text-ink-muted ${sz.detail}`}>
          {detail}
        </div>
      )}
    </div>
  );
}
