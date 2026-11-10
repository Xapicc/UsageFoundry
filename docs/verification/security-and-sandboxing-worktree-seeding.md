# Verification: Security and sandboxing, what seeding a fresh checkout writes through a symbolic link at the slot, inside the checkout, or at the repository root, and reads through one in the repository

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

- **A directory in the operator's repository swapped for a link during the
  seed was read through, at the copy and in the walk; with the change
  neither is, 2026-11-10.** Board task `6b552ca5`, branch off `bd021abd`,
  git 2.39.5. Driven through the real `createRun` and run loop on
  `slotLinkAfterCycle.test.ts`' harness, its describe block "a checkout's
  seed sources", with `fs.openSync` or `fs.readdirSync` wrapped to swap the
  directory for a link to one outside the mount as the call returns, armed
  only once the slot's `worktree unlock` exits: unarmed, the swap landed in
  `createRun`'s `fileCostNotice` walk, before the seed, whose walk then
  skipped the link by its type and proved nothing. At `bd021abd`: with
  `config` swapped as the seed opened `.env`'s source, the slot's
  `config/.env` read `SECRET=not the repository's`, the far directory's
  file; with `apps/web` swapped as the walk listed `apps`, the slot got the
  far directory's `apps/web/.env.far-only`. With the change both pass.
  Disabling only the walk's check, the second still copies nothing, the
  copy's check refusing it, but fails on its log line, which named
  `apps/web/.env.far-only`, a name read out of the far directory; disabling
  only the copy's check fails the first alone. Drive with `npx tsc -p
  tsconfig.test.json --outDir .test-build/<tag> && node --test
  --test-name-pattern="seed sources"
  .test-build/<tag>/lib/slotLinkAfterCycle.test.js`. Caveat: the tests run
  as one uid, and the swap is made from inside the server's own call rather
  than by a racing process, so this shows the checks catch a swap made
  before them and says nothing of one made between a check and its
  `readdir` or `open`.

- **A directory the seed made was never handed to the agent; with the
  change each is, through its descriptor, and one the checkout already had
  is not, 2026-11-10.** Board task `83a472c6`, branch at `8ce2f07c`, git
  2.39.5. Driven through the real `createRun` and run loop on
  `slotLinkAfterCycle.test.ts`' harness, its describe block "a checkout's
  seed directories": a seed list naming `secrets/dev/app.json` under a
  wholly ignored `secrets/` and `config/local.json` in a tracked `config/`,
  `privsep.childCredentials` answering the test process's own uid and gid,
  and `fs.fchownSync` wrapped to record the device and inode each call's
  descriptor names. At `8ce2f07c` the file was handed over and neither
  `secrets` nor `secrets/dev` was; with the change each is handed over
  once and `config` never. A second case has every directory's
  `fchownSync` throw `EPERM` and asserts `secrets` is not left in the slot
  while `config/local.json` is still copied; it fails at `8ce2f07c` and,
  with only the `rmdirSync` taken out of the change, alone. Drive with `npx
  tsc -p tsconfig.test.json --outDir .test-build/<tag> && node --test
  --test-name-pattern="seed directories"
  .test-build/<tag>/lib/slotLinkAfterCycle.test.js`. Caveat: no test runs
  as root, so every chown here gave a directory to the uid that already
  owned it; the ownership under compose is the open item below.

- **A seed file the seed left out was not named when its copy failed, and
  the checkout's own line said "nothing to seed", or that the globs matched
  none of it, above a line naming it; with the change each is named and the
  clause says "nothing seeded: N left out", 2026-11-10.** Board tasks
  `15e346f2` and `95400844`, `orchestrator.ts` as it stood on branch
  `uf/usagefoundry-721638d11c0b-2-333d5ddc` just before the change, git 2.39.5. Driven through the real `createRun` and run loop on
  `slotLinkAfterCycle.test.ts`' harness: the tracked-link case of "a
  checkout's seed files" and, in "a checkout's seed directories", a case
  with every `fchownSync` throwing `EPERM` and one with only a directory's
  throwing. Against the source before the change the tracked-link run's line
  was `Working in an isolated checkout on branch uf/seed-tracked-… (nothing
  to seed)` above the line naming `.env, config/.env`, and the all-failed
  run's was `(nothing seeded: 1 gitignored file here — config/local.json —
  matched none of secrets/dev/app.json, config/local.json)` with no line
  naming either file: 3 of the 6 cases in the two blocks failed, the other 3
  passed. With the change the failed files are named with their errno in one
  line ("Not seeded, because copying it failed: …"), and the checkout's line
  says `(nothing seeded: 2 left out, named below)` in both runs. Drive with
  `npx tsc -p tsconfig.test.json --outDir .test-build/<tag> && node --test
  --test-name-pattern="seed files|seed directories"
  .test-build/<tag>/lib/slotLinkAfterCycle.test.js`. Caveat: the failing
  chown is a wrapped `fchownSync`, not a root-squashed bind mount, so what a
  real chown failure under compose says is the code's `err.message` and not
  something seen; the link-refused file that `ls-files` lists as ignored,
  which would have read "matched none of", is covered by the pure
  `withoutLeftOut` cases and not driven.

- **A link planted at a reused slot as its `status --porcelain` exited
  had the reuse arm's `checkout -b` (a fresh run) or `checkout` (a
  continuing one) run in the link's target without the new asks, and no
  git through it with them, 2026-11-10.** Board task `c2217b5a`, git
  2.39.5, on `4a5e7fde`. Driven through the real `createRun` and run loop
  on `slotLinkBeforeSpawn.test.ts`' `watchGit` harness: a run completes in
  a slot and its stub agent's note is removed, so the next run on the
  repository is admitted to it (for the continuing case a fresh run goes
  through it first, so the slot is on another branch than the chain's),
  and the link, to a copy of the slot whose `.git` names the same
  registration, is planted as the reuse arm's `status --porcelain` in the
  slot exits. With both asks turned into `if (false)` in the compiled
  build, `git()`'s probe (`rev-parse`, `config`, `ls-files`) and then the
  `checkout` were spawned with the copy as cwd, the copy's HEAD went from
  the slot's previous branch to the run's, and the run was failed only
  afterwards, by the seed's own "Refusing to seed the checkout at …". Each
  ask removed alone fails exactly its own case; the source before the
  change was not run, the asks being all it adds besides the sentence.
  With the asks, no git child reached the link or the copy, the copy's
  HEAD and files were unchanged, a fresh run's branch was not made, no
  cycle was spawned, and the run failed "Refusing to reuse the checkout at
  <slot> for branch <branch>: the checkout at <slot> is no longer a
  directory in its checkout store …". Drive with `npx tsc -p
  tsconfig.test.json --outDir .test-build/<tag> && node --test
  --test-name-pattern="reused checkout"
  .test-build/<tag>/lib/slotLinkBeforeSpawn.test.js`. Caveat: planted from
  a wrapped `spawn`, so a plant in the synchronous lines between the ask
  and the checkout's spawn, `git()`'s own probe children among them, is
  the window every containment check here keeps; through a link to
  another repository's checkout, the checkout moving that checkout's HEAD
  and carrying its uncommitted changes onto the run's branch is inferred
  from the copy's case, not driven.

- **A directory of the repository the seed walk could not read was
  reported as "nothing to seed" before the change and is named with its
  errno after it, 2026-11-10.** Board task `c19b60b1`, git 2.39.5, run as
  uid 1000. Driven through the real `createRun` and run loop on
  `slotLinkAfterCycle.test.ts`' harness, describe "a checkout's seed
  walk": the repository's `config` is made mode 000 with `config/.env`
  the only seed glob. Against `e48d938c`'s source the checkout's line
  ended `(nothing to seed)` and no other line named the directory. With
  the change a line reads "Not seeded, because the directory could not be
  read: config/ (EACCES: permission denied, scandir '<repo>/config'). No
  seed file under it was looked for, and the run carries on without
  them." and the checkout's line ends `(nothing seeded: 1 left out, named
  below)`. Drive with `npx tsc -p tsconfig.test.json --outDir
  .test-build/<tag> && node --test --test-name-pattern="seed walk"
  .test-build/<tag>/lib/slotLinkAfterCycle.test.js`. Caveat: EACCES only;
  an EIO or ENOTDIR takes the same branch in code and was not produced,
  and an ENOENT staying quiet is read in code, not driven.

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

- **Whether a link swapped in at a directory of the repository between
  `isRepositoryDirectory`'s comparison and the copy's `open` is read
  through.** Board task `6b552ca5`. Inferred: yes, for `O_NOFOLLOW`'s
  reason on the checkout side, in a window of synchronous code. Settle with
  a stub that swaps `config` from inside a wrapped `fs.realpathSync` for
  `<repo>/config`, after it returns, then read the slot's `config/.env`.

- **That a directory the seed makes lands owned by the agent uid under
  compose, and that the agent can create a file beside the seed file in
  it.** Board task `83a472c6`. Inferred from the code and the entry above;
  not run, because the container the change was made in has no `docker`.
  Settle in the image with `docker compose up --build`, an isolated run on
  a repository whose seed glob names `secrets/dev.json` with `secrets/`
  ignored whole, then `stat -c '%u:%g %a' <slot>/secrets` against
  `UF_AGENT_UID`/`UF_AGENT_GID`, and `touch <slot>/secrets/x` as that uid.

- **Whether the server can fail to read a directory of the operator's
  repository under compose, where it runs as root.** Board task
  `c19b60b1`. Root reads a mode-000 directory, so the test's way of
  making the walk fail does not apply there; an I/O error, a root-squashed
  network mount or a FUSE mount that refuses root would. Settle with
  `docker compose up --build`, a repository on such a mount with a
  directory the seed glob names, and an isolated run, then read the run's
  log for the "could not be read" line.
