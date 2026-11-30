# The scan: days, its memo and deduplication

[← dreaming index](../dreaming.md)

Read before editing `scanDreaming`, `dayKey`, the scan memo or `forgetDreamingFiles` in `src/lib/dreaming.ts`, or how `dreamingTimeZone` is read.

**A day is the operator's day.** `dayKey` takes a zone and `dreamingTimeZone`
supplies it, read twice: it decides when the pass fires *and* where a day begins.
UTC is the wrong boundary for a feature denominated in days — a session at 01:00
in Berlin belongs to the night the operator would call it — and the failure is
silent in the expensive direction: two sightings one local evening apart read as
two days and qualify for a note. An unknown zone falls back to UTC rather than
throwing, because a boundary off by an hour beats a blank page.

**The scan keeps its own cache and must never ride `scanUsage`'s.** `/api/usage`
already pays a cold transcript walk the dashboard is waiting on, and adding a
second parse of every file to it would put this feature's latency on a page that
has nothing to do with it. So `dreaming.ts` holds a per-file memo keyed on size
and mtime under its own `globalThis` key. Measured on the real corpus: cold 3,483
ms over 1,954 files, warm **21 ms with 0 files re-read**. The retention sweep
calls `forgetDreamingFiles` beside `forgetTranscriptFiles` — two caches over one
corpus, and a sweep that forgot only the first would leave this one holding the
parse of every transcript ever deleted for the life of the process.

**The scan memo holds each observation's instant, never its day.** The day
depends on `dreamingTimeZone`, and the memo's stamp is size and mtime, which a
change of zone does not move. When `ParsedObservation` carried a day, every file
already read kept the old zone's keys and every file read after took the new
zone's, so one scan mixed two boundaries — and a single local evening read as
two days and qualified for a note, the failure "A day is the operator's day"
exists to refuse, arriving through the cache instead of through `dayKey`. So
`scanDreaming` keys every observation's day at scan time in the zone in force,
through `dayKeyer`, which builds its formatter once per zone: one per
observation measured 78 ms over 2,435 observations, nearly four times the 21 ms
warm scan it sits inside. Keying at scan time rather than putting the zone into
the stamp is deliberate — a zone change then costs no cold walk. The memo moved
to `__ufDreamingMemoV2` when its shape changed, on `CLAUDE.md`'s rule about a
`globalThis` key whose shape changed, and `dreamingScan.test.ts` scans in UTC
and then in `Europe/Berlin` with the memo warm and asserts one day and nothing
writable. It moved to `__ufDreamingMemoV3` when the probe drop landed, for
content rather than shape: the shape did not change, so that rule does not
require it, but the memo holds parsed observations, and `??=` would keep the
pre-drop parse of every unchanged file — the probes still counted — for the
life of a long-running process, and one cold walk on the key's first use is the
price the codebase already pays for a stale `globalThis` value.

**There is no eviction bound on the scan memo and that is deliberate**, which is
the one place this feature does not follow `transcripts.ts`. That cache holds
parsed turns and needs `TRANSCRIPT_CACHE_MAX_ENTRIES`; this one holds a
size/mtime stamp per file plus the error results, and the whole error corpus is
0.90 MiB across 23 days. It is bounded by the retention horizon through
`forgetDreamingFiles`. If it ever holds successful results it needs both.

**The scan deduplicates on the record, never on the signature, and the
distinction is load-bearing.** A resumed session copies its earlier records into
the new transcript, so the same failure is written twice in two different files
and a per-file pass cannot see it — `transcripts.ts` already dedupes across
files for exactly this reason. Measured: 2,567 error blocks carrying 2,435
distinct `tool_use_id`s, **132 surplus, 5.1%**. It moves the counts and not the
policy: no copied-forward record was ever found on a different day from its
original, so the same 78 signatures span two days either way. A future change
that deduplicated on the *signature* instead would silently collapse a genuine
recurrence into one sighting and stop writing notes at all, which is why
`dreamingScan.test.ts` asserts the day span as well as the instance count. This
was found by the first note the feature ever wrote — the agent re-derived the
counts from the corpus rather than trusting the ones it was handed.

**The scan drops the host's REPL `exists()` probes before it counts them, on
board task 444d4779's 2026-11-30 recount.** The macOS host's REPL tool (Claude
Code 2.1.332) asks `file().exists()` as a `Read` of the first line only — a
`tool_use` id beginning `repl_` with input `{file_path, offset: 0, limit: 1}` —
and a file that is not there yet answers with an `is_error` "File does not
exist", which is the slice this module reads. The recount the task reported
found the nightly inventory's 528-event item to be 518 of these, 511 of them
one session, and a recount run over the same corpus in the fix round reproduced
all three figures and checked the rule against them: the ten events of the item
that are not in the probe shape still count, and as of that recount the item's
two-day span was the poll's, so the family no longer recurs. The prefix is not
the mark — a real miss issued by the same tool carries it too — so the drop
requires the probe's input shape beside it: a `Read`, `limit: 1`, `offset` 0 or
absent. `parseLine` keeps the `repl_` calls it saw, per file, and judges each
`is_error` result against them before a signature is taken. A `Read` of any
other shape still counts, and so does a result whose call record its file did
not carry: the direction that over-counts rather than dropping a real failure.
