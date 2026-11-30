/**
 * The Codex wall and the content refusal, read in Codex's own words.
 *
 * Lifted out of `orchestrator.ts`. The run loop's `refusalKind` asks them
 * for a `codex` refusal, and `settleCodexNotice` in `codexStreamLine.ts`
 * keeps them latched on a turn that went on to complete.
 */

/**
 * The Codex CLI's wall, which `isUsageLimit` cannot read for it.
 *
 * Every variant the pinned 0.153.4 prints opens "You've hit your usage limit"
 * (read out of the binary), and one of them goes on "Visit …/codex/settings/usage
 * to purchase more credits" — an upsell on an allowance that refills, which the
 * credit exclusion above would file as a spend cap and end the run over. So the
 * Codex test is the opening sentence alone. The Claude predicate is untouched:
 * its credit exclusion is about Claude's own spend-cap wording.
 */
export function isCodexUsageLimit(text: string): boolean {
  return /you(?:'|’)?ve hit your usage limit/i.test(text);
}

/**
 * OpenAI refusing a Codex request on content policy, which no retry or wait
 * clears.
 *
 * Measured on a real run, 2026-10-07: "This content was flagged for possible
 * cybersecurity risk…", `codex_error_info` `cyber_policy` in the session file,
 * on a bug-hunting brief. Named so the run ends with a sentence about what to
 * change rather than "refused the request".
 */
export function isCodexPolicyRefusal(text: string): boolean {
  return /flagged for possible cybersecurity risk|cyber_policy|misalignment_policy/i.test(text);
}
