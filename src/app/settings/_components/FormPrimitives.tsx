"use client";

import { type ReactNode } from "react";
import { Button } from "@/components/ui/Button";
import { Card, CardTitle } from "@/components/ui/Card";
import { Disclosure } from "@/components/ui/Disclosure";
import { Field, Textarea } from "@/components/ui/Field";
import { Hint } from "@/components/ui/Hint";
import { ListGroup, ListRow } from "@/components/ui/List";
import { type SegmentedOption } from "@/components/ui/SegmentedControl";

/**
 * Least to most permissive, rather than the order the literals happen to be
 * declared in. The list is a scale, so it should read as one.
 *
 * Same four, same order and the same words as the new-run form: this is the
 * default that form is pre-filled from, and two spellings of one choice across
 * two pages is two things to keep in step.
 */
const PERMISSION_OPTIONS: readonly SegmentedOption<string>[] = [
  { value: "plan", label: "Plan only" },
  { value: "default", label: "Ask first" },
  { value: "acceptEdits", label: "Edit files" },
  { value: "bypassPermissions", label: "Anything" },
];

/**
 * A fold's summary stands exactly where the group label or field label it
 * replaced stood, so it is drawn as that label: the triangle beside it is what
 * says it opens, and the hit target and the interaction states are
 * `Disclosure`'s own. Both of those labels are this one string in the kit
 * (`List`'s and `Field`'s), so a fold cannot read as a different rank of thing
 * from the groups it sits among.
 */
const FOLD_SUMMARY = "text-xs font-medium text-ink-muted";

/** The gap between a summary and the box under it, stated once. */
const FOLD_BODY = "mt-2";

/**
 * Drops the trailing field margin so a card's bottom padding matches its top.
 *
 * `mb-0` on the last `Field` does not do this and never did: two margin
 * utilities on one element resolve by their order in the generated stylesheet,
 * and `.mb-0` is emitted before `.mb-3.5`, so the primitive's own margin wins.
 * The `last:` variant compiles to `.last\:mb-0:last-child`, which outranks a
 * bare utility, and is inert on a field that is not last.
 */
const FLUSH = "last:mb-0";

function Section({
  id,
  title,
  lede,
  lead = false,
  children,
}: {
  id: string;
  title: string;
  lede?: ReactNode;
  lead?: boolean;
  children: ReactNode;
}) {
  const headingId = `${id}-heading`;
  return (
    // `mt-0` neutralises the legacy sheet's `section + section` rule, so the
    // gap between cards is this one margin rather than that one plus this one.
    <section
      id={id}
      aria-labelledby={headingId}
      className="mt-0 mb-6 scroll-mt-4"
    >
      <Card emphasis={lead ? "primary" : "default"}>
        {lead ? (
          // Not CardTitle: the leading card is the one thing on this page that
          // should be read first, and size and weight are how that is said.
          // Overriding CardTitle's own utilities through className would be a
          // coin toss on stylesheet order — see the note in Field.tsx.
          <h2
            id={headingId}
            className={`${lede ? "mb-1" : "mb-4"} text-md font-semibold tracking-tight text-ink`}
          >
            {title}
          </h2>
        ) : (
          <CardTitle>
            <span id={headingId}>{title}</span>
          </CardTitle>
        )}
        {lede && (
          // Pulled up rather than tightening CardTitle's own `mb-3` through
          // className: two margin utilities on one element resolve by their
          // order in the generated stylesheet, not in the class attribute.
          <p
            className={`${lead ? "" : "-mt-1.5 "}mb-4 max-w-[70ch] text-xs leading-relaxed text-ink-muted`}
          >
            {lede}
          </p>
        )}
        {children}
      </Card>
    </section>
  );
}

/**
 * A field's name, marked so the search can find it without a second list.
 *
 * The alternative was an index of every field declared beside `SECTIONS` —
 * sixty entries duplicating label and help text that is already at the call
 * site, with nothing keeping the two in step. A search that names a field this
 * page no longer has is worse than no search: it sends the reader looking for a
 * control that is not there, and it looks exactly like a search that works.
 *
 * So the corpus *is* the page. A field is searchable because it rendered, and
 * the words it is found by are the words on screen, interpolated values and
 * all. The three wrappers below are where every stored setting on this page
 * gets its name, so marking them is complete by construction; the read-only
 * rows in the storage and knowledge reports go through `ListRow` directly and
 * are deliberately not settings.
 *
 * The unsaved suffix stays outside the mark, so a result reads as the field
 * rather than as its state.
 */
function SettingName({
  label,
  edited,
}: {
  label: ReactNode;
  edited: boolean;
}) {
  return (
    <>
      <span data-setting-name="">{label}</span>
      {edited && <span className="sr-only"> — edited, not saved</span>}
    </>
  );
}

/**
 * One row of a grouped list, plus the two marks that say it holds something the
 * server has not been told.
 *
 * This is the reference conversion factored, not a second pattern: it emits the
 * same `ListRow` + `EditedRail` + screen-reader suffix the "Unattended runs"
 * group was written with, and it exists because twenty-four rows repeat it
 * verbatim. Both marks stay outside flow — an absolutely-positioned rail in the
 * card's gutter and an `sr-only` suffix on the label — so a row that becomes
 * edited, or stops being, does not move a pixel of the pane.
 */
function SettingRow({
  edited = false,
  label,
  description,
  htmlFor,
  children,
}: {
  edited?: boolean;
  label: ReactNode;
  description?: ReactNode;
  htmlFor?: string;
  children: ReactNode;
}) {
  return (
    <ListRow
      htmlFor={htmlFor}
      label={<SettingName label={label} edited={edited} />}
      description={description}
    >
      <EditedRail on={edited} />
      {children}
    </ListRow>
  );
}

/**
 * A field whose control is a nine-line text region, which has nothing to align
 * a right edge against — so its label goes above it and the row treatment does
 * not apply. The same exception the new-run form's task field makes.
 */
function FormField({
  edited = false,
  label,
  htmlFor,
  className = "",
  children,
}: {
  edited?: boolean;
  label?: ReactNode;
  htmlFor?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Field
      className={`relative ${className}`}
      htmlFor={htmlFor}
      label={
        label === undefined ? undefined : (
          <SettingName label={label} edited={edited} />
        )
      }
    >
      <EditedRail on={edited} />
      {children}
    </Field>
  );
}

/**
 * One prompt behind its own fold.
 *
 * Four independent folds and deliberately not an accordion: opening one must
 * not close another, which would be a second state machine nothing else in this
 * app has, and a lost scroll position each time.
 *
 * The summary carries the label, so the field inside renders none — a
 * `<summary>` is the disclosure's own control and cannot also be the `<label>`
 * for the box under it, so the textarea takes the same words as its accessible
 * name. The unsaved-edit suffix and a rail both go on the summary, which is the
 * one line still on screen when the fold is shut: a rail drawn only on the field
 * disappears with the body, and the save bar would then count a change that is
 * marked nowhere. The field keeps its own rail for when the fold is open. Both
 * sit in the same gutter column, so an open fold reads as one stroke down its
 * label and its text box rather than as two marks for two settings.
 *
 * Factored for the reason `SettingRow` is: four call sites repeat it verbatim,
 * and the label is stated once here rather than twice at each of them.
 */
function PromptFold({
  label,
  id,
  edited,
  count,
  defaultOpen,
  value,
  onChange,
  className = "",
  hint,
  reset,
}: {
  label: string;
  id: string;
  /** Differs from what the server last confirmed. */
  edited: boolean;
  /** How many of this fold's settings differ from what the build ships. */
  count: number | undefined;
  defaultOpen: boolean;
  value: string;
  onChange: (next: string) => void;
  /** The textarea's own height. The four differ, and always have. */
  className?: string;
  hint: ReactNode;
  /**
   * A way back to the text the build ships, for a caller that has one to give.
   *
   * One optional object rather than an `onReset` and a `resetValue` beside it:
   * the button is disabled at `value` and nothing else, so a caller that passed
   * the handler without the text would get a button that is always live and
   * does nothing, which is the interface defect this app records rather than
   * ships.
   *
   * It puts the text back in the box rather than storing anything — a Save
   * stores only what differs from `DEFAULTS`, so pressing Save on the restored
   * text is what drops the key out of the stored blob again.
   */
  reset?: { value: string; onReset: () => void };
}) {
  return (
    <Disclosure
      className="mb-3.5 last:mb-0"
      // `relative` so the rail is drawn against this line rather than
      // against whichever positioned ancestor sits further up the page.
      summaryClassName={`relative ${FOLD_SUMMARY}`}
      summary={
        <>
          <EditedRail on={edited} />
          <SettingName label={label} edited={edited} />
        </>
      }
      count={count}
      defaultOpen={defaultOpen}
    >
      <FormField edited={edited} className={`${FOLD_BODY} ${FLUSH}`}>
        <Textarea
          id={id}
          aria-label={label}
          className={className}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
        <Hint>{hint}</Hint>
        {reset && (
          <div className="mt-2 flex justify-end">
            <Button
              variant="secondary"
              size="compact"
              disabled={value === reset.value}
              onClick={reset.onReset}
            >
              Reset to default
            </Button>
          </div>
        )}
      </FormField>
    </Disclosure>
  );
}

function EditedRail({ on }: { on: boolean }) {
  return (
    <span
      aria-hidden
      className={`pointer-events-none absolute inset-y-0 -left-3 w-0.5 rounded-pill transition-colors duration-150 ${
        on ? "bg-accent" : "bg-transparent"
      }`}
    />
  );
}

/**
 * The summary of a fold that holds several settings, marked when any of them is
 * unsaved. Pair it with `summaryClassName` carrying `relative`, so the rail is
 * drawn against the summary line.
 *
 * Not `SettingName`: that plants a `data-setting-name` mark, and a fold is not a
 * setting. The field search takes the block two levels above a mark as the
 * field's help text, which here would be the whole fold body — every query that
 * matches a row inside would also list the fold, spending hits of the
 * `MAX_FIELD_HITS` cap on a result that is not a field.
 */
function FoldSummary({ label, edited }: { label: string; edited: boolean }) {
  return (
    <>
      <EditedRail on={edited} />
      {label}
      {edited && <span className="sr-only"> — edited, not saved</span>}
    </>
  );
}

export {
  FOLD_BODY,
  FOLD_SUMMARY,
  FLUSH,
  FormField,
  EditedRail,
  FoldSummary,
  PERMISSION_OPTIONS,
  PromptFold,
  Section,
  SettingName,
  SettingRow,
};
