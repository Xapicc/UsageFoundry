# Verification: per-run port blocks

[← Verification index](../verification.md)

Read with [run-lifecycle/appended-notices.md](../agent/run-lifecycle/appended-notices.md), which carries the reasoning, and `portRange.ts`'s header, which carries the figures.

## Verified

Nothing here has been measured by hand. What is pinned by unit test is named under the open item below.

## Not yet verified by hand

- **No booted container has run two concurrent runs that each start a server, so
  the end-to-end claim — two runs no longer collide on the port they reach for
  from memory — is unmeasured.** The allocator, the `/proc/net/tcp` parse and
  the three providers' argv joins are pinned by `portRange.test.ts`, and
  `npm run typecheck` is green, but nothing has observed the range sentence on
  a real argv, `UF_PORT_BASE` in a real child's environment, two
  `runs.port_base` values differing, or a settled run's block going back into
  circulation. Settled by: `docker compose up --build`, start two runs in
  different folders each told to run `npm run dev` and report the port it
  bound; read `port_base` off both rows and confirm each server bound inside
  its own block; then stop one, start a third, and confirm the third's block
  does not overlap the live run's.
