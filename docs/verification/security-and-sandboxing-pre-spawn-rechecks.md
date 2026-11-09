# Verification: Security and sandboxing, what the run loop asks again immediately before a cycle's spawn

[← Verification index](../verification.md)

The rule is [`docs/agent/security/pre-spawn-rechecks.md`](../agent/security/pre-spawn-rechecks.md). The slot's own re-check, board task `2dbe18b7`, is in [security-and-sandboxing-server-git-slots.md](security-and-sandboxing-server-git-slots.md).

## Verified

- **A link planted at an isolation-off run's folder, or at an isolated
  run's repository root, during the TokenEconomizer catalog wait is
  refused before the spawn, 2026-11-09.** Board task `c5254d9b`, branch
  off `d6bc737b`. Driven through the real `createRun` and run loop on
  `slotLinkBeforeSpawn.test.ts`' harness, with
  `globalThis.__ufTokenEconomizerCatalogV1.pending` replaced by a getter
  that returns a promise the test held: once the loop read it, the folder
  was replaced by a link to a directory outside the mount, and then the
  promise released. With the folder check removed from the compiled
  build, the agent was spawned with the link as its cwd and
  `--permission-mode acceptEdits`, and the link's target gained a
  `.claude/` of thirteen mount points and the agent's `note.md`. With the
  change no child was spawned through the link, the target's listing was
  unchanged, and the run failed "Refusing to spawn this work cycle: its
  working directory … changed underneath the run" with `iterations` 0.
  For an isolated run whose repository root was moved aside and replaced
  by such a link in the same wait, the agent was spawned in its slot with
  the check removed, and with it the run failed "… its repository root …
  changed underneath the run", no agent spawned, `iterations` 0. Each
  check fails only its own test when removed alone. Drive with `npx tsc
  -p tsconfig.test.json --outDir .test-build/<tag> && node --test
  .test-build/<tag>/lib/slotLinkBeforeSpawn.test.js`. Caveat: not run as
  root, so `chownForChild` was not exercised; the link was planted by the
  test rather than by a chat turn or another run; a Codex cycle's home
  wait was not driven, though both checks come after it; and a link
  planted in the synchronous lines between the check and `spawn` still
  gets through.

## Not yet verified by hand

- **Whether the refusal holds in the image, as root, with the real
  `te`.** Inferred: yes, since the check is synchronous and comes before
  `ensureSandboxMountPoints`, whatever uid that runs as. Settle in the
  container: start an isolation-off run on a scratch folder with
  TokenEconomizer on in a fresh server process, so the first cycle waits
  on `te toolprune refresh-catalog`; in that wait replace the folder with
  a link to a directory outside the mount, and check that the run fails
  with "its working directory … changed underneath the run" and that the
  target has no `.claude/`.
