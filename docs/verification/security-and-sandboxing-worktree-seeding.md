# Verification: Security and sandboxing, what seeding a fresh checkout writes through a symbolic link at the slot, inside the checkout, or at the repository root

[← Verification index](../verification.md)

The rules these entries back are in [docs/agent/security/worktree-seeding.md](../agent/security/worktree-seeding.md).

## Verified

- **The seed wrote the operator's ignored files through a link planted at
  the slot during `addWorktree`, through links the checked-out commit
  tracks, and from the repository a link at the root names; with the
  change it writes through none of them, 2026-11-09.** Board task
  `4a465eda`, branch off `d6bc737b`, git 2.39.5. Driven through the real
  `createRun` and run loop on `slotLinkAfterCycle.test.ts`' harness, its
  last describe block, with `spawn` wrapped to find the slot in the `worktree
  add` argv and plant as that checkout's `worktree unlock` exits. At
  `d6bc737b`: with the slot moved aside and a link left to an empty
  directory outside the mount, `.env` appeared in that directory; with the
  commit tracking `config` as a link and `.env` as a dangling one, the far
  directory received `.env` and `leaf.env`; with the repository root
  linked to a clone, the slot's `.env` was the clone's. With the change
  all three pass, the first two writing nothing there and the third
  copying nothing, and removing the slot proof, the root proof or
  `seedDirectory` each fails its own case alone; reading the leaf with
  `statSync` fails the second on its log line, the exclusive `open` still
  keeping the far directory empty. Drive with `npx tsc -p
  tsconfig.test.json --outDir .test-build/<tag> && node --test
  .test-build/<tag>/lib/slotLinkAfterCycle.test.js`. Caveat: the tests run
  as one uid, so nothing here was written as root or re-owned.

- **Why the test plants at `worktree unlock` and not at `worktree add`,
  2026-11-09.** Same task, plain git 2.39.5 in a scratch directory. After
  `worktree add --no-checkout --lock`, a slot moved aside with a link left
  to a directory holding no `.git` made `reset --hard` fail with "not a git
  repository", and `worktree remove --force --force <slot>` refuse with
  "validation failed … .git does not exist", the target's file untouched;
  so a link planted that early fails the setup on main before the seed
  runs. One planted before `worktree add` has git write the checkout
  through it, which the admission entries in
  [security-and-sandboxing-server-git-slots.md](security-and-sandboxing-server-git-slots.md)
  cover. Caveat: the probe was a shell session and is not committed.

## Not yet verified by hand

- **That a seed file lands owned by the agent uid, re-owned through its
  descriptor, under compose.** Board task `4a465eda`. Inferred from the
  code: `copySeedFile` calls `fchownSync` with `childCredentials`' uid and
  gid, as `chownForChild` did by path. No test runs as root, so the call
  with a uid to give has not run. Settle in the image with `docker compose
  up --build`, an isolated run on a repository holding an ignored `.env`,
  then `stat -c '%u:%g %a' <slot>/.env` against `UF_AGENT_UID`/`UF_AGENT_GID`
  and the source's mode.

- **Whether a link swapped in at a directory between `seedDirectory`'s
  realpath comparison and the copy's `open` is followed.** Board task
  `4a465eda`. Inferred: yes, since `O_NOFOLLOW` governs only the last
  component, in a window of synchronous code. Settle with a stub that
  replaces `config` with a link from inside a wrapped `fs.openSync` for the
  target, then read where the file went.
