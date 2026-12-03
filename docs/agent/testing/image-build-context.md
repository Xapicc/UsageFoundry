# The image's build context

[← testing index](../testing.md)

Read before editing `.dockerignore`, or a `COPY` in `Dockerfile` that takes a file from the build context.

`deployment.test.ts`'s *the build context leaves out what the image never reads* holds `.dockerignore` to listing `docs`, `proposals`, `scratch`, `bench` and `scripts/validator-spike`, and to removing nothing a `COPY` without `--from=` takes from the context (audit L64). The builder stage's `COPY . .` is the layer `npm run build` sits on, so a commit touching only prose rebuilt the Next bundle; nothing fails when an entry goes missing, and the image comes out the same, minutes later on every update. The second half catches the opposite mistake, an entry wide enough to take one of the four `scripts/` files the runner stage copies by name. With the five entries removed it fails naming `docs`, measured against the compiled build on 2026-12-03. What it cannot see is a module that starts reading one of those directories at run time; nothing in `src/` did when they were added, Tailwind's `@source` scans only `src/`, and the tests that read `docs/` run under `npm test` on a checkout, never in the image.
