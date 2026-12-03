# Verification: Container and environment — the image, network, volumes, backup and health

[← Verification index](../verification.md)

## Verified

- **Multiple workspaces:** slots list independently, a disabled one is skipped,
  a missing one reads unavailable rather than empty, and a folder maps back to
  its workspace through a symlinked mount.

- **Backup and restore against a live writer:** mid-transaction, `cp` got 25
  runs and `scripts/backup-db.mjs` the live 386, both passing
  `integrity_check`; restore never deletes, refuses under a live
  `server.lock`, and a copy killed part-way leaves the database in place.
  Seven tests in `backupRestore.test.ts`.

- **A restore's claim against a real `claimDataDir`, one pid namespace,
  2026-12-03.** While `restore-db.mjs` held the data directory, a second
  process running the compiled `serverLock.ts` got `claimDataDir()` false in
  7 ms, ownership `held`, holder the restore's pid, and
  `heldByAnotherProcess()` true; the restore then exited 0 and removed the lock.
  Caveat: both on this host, so the restore's pid was alive to the server; the
  documented cross-container run, where it is pid 1, was not measured.

- **A snapshot's mode, in an agent worktree, 2026-12-03.** Under umask 022,
  `VACUUM INTO` gave the file it created 0644. Into an empty file created 0600
  first, it wrote the database and kept 0600, and the `-journal` it left when a
  `ulimit -f` cut it short was 0600 as well. `backup-db.mjs` now creates its
  `.partial` that way, and `backupRestore.test.ts` saw only 0600 while it
  watched the `.partial` of an 18 MB snapshot (0644 against the old script).
  Caveat: SQLite 3.53.2 through better-sqlite3, on this host's filesystem, not in
  the container and not on the `/backups` bind mount.

- **`UF_BIND_ADDRESS=0.0.0.0` with a token, from the LAN address:** bound
  `0.0.0.0:3000`, `/api/usage` 401 bare and 200 with the bearer; with
  `UF_COOKIE_SECURE=0` the cookie had no `Secure`. A new binding needs a
  recreate; `docker compose restart` keeps the old one.

- **Go in the image, arm64 only:** the tarball passed `sha256sum --check`, the
  image reports `go1.26.6 linux/arm64` with both caches under `/home/node/go`,
  and a fresh cache volume was re-owned to `UF_AGENT_UID=1001` once.

- **`jq` 1.6 in the image, 2026-08-25:** runs as uid 1000 under
  `uf-seccomp.json`, unwrapped and inside both `bwrap` shapes, unconfigured.

- **Discord's 400, the in-container relay, and the URL it keeps,
  2026-08-24.** The generic body to a live Discord webhook got 400 (`"code":
  50006`), `{"content": …}` 204. `scripts/discord-relay.mjs` forwarded a
  signed body (204; unsigned 401). The server holds no `DISCORD_*`, and uid
  1000 was refused the root relay's environ.

- **Playwright renders a real page as uid 1000, 2026-08-24.** 1.62.1 on
  Debian 12 arm64 installed Chrome for Testing 151.0.7922.34 (`chromium-1234`,
  641 MB, plus a 340 MB headless shell) and screenshotted `/login` correctly
  at 1280×800. Chromium's own sandbox is unusable (`unshare` EPERM) and
  unneeded: `chromiumSandbox` defaults to false.

- **`playwright install` fails in the container two ways; rendering does
  not, 2026-08-25.** As uid 1000, `EACCES: permission denied, open
  '/opt/playwright/browsers/.links/4aea…'` (a root-owned link file); under
  `UF_SANDBOX=1`, `Read-only file system` (`srt` 0.0.71). Screenshots work
  both ways. A bare-`srt` ENOENT on `/tmp/claude` is an artifact; don't add it.

- **The host-side causes of an unreachable LAN install are ruled out.** From
  the container's own host, `lsof -nP -iTCP:3000 -sTCP:LISTEN` showed Docker on
  `*:3000` and the macOS application firewall was confirmed disabled.

- **A running install's `/home/node/.codex` was the agents' 0755, 2026-10-17**,
  read from inside a work cycle's sandbox on this install's
  `usagefoundry_usagefoundry-codex` volume, on the image before board task
  `57d1c7d6`: `stat` gave `1000:1000 755` for the directory and an unmapped
  owner (65534 in the sandbox; the server writes it as root) for `rules/` and
  `AGENTS.md`. So `rules/` sat in a directory every cycle could rename it out
  of. Through the sandbox's user namespace, so only "not 1000" is known there.

- **Codex 0.153.4 leaves a 1770 home's mode alone, 2026-10-17**: against a
  scratch `CODEX_HOME` at 1770, `login --with-api-key`, `login status` and
  `exec` up to its first network call left it 1770 and made only entries of
  its own (`auth.json`, `sessions/`, `log/`, `.tmp/`, six SQLite files with
  `-wal`/`-shm`). Run as the directory's owner, not as a group member of a
  root-owned one, so an owner-only call other than `chmod` (whose effect
  would have shown) would have succeeded unseen.

- **A planted `allow` does not lift the denial, 2026-10-17**: `codex
  execpolicy check` (0.153.4) with this app's rules file and a
  `prefix_rule(pattern=["pkill"], decision="allow")` file answered
  `"decision":"forbidden"` in both orders. Adding a file that does not parse
  made the check fail with `failed to parse policy`; what a cycle's own rule
  discovery does with such a file is not measured.

- **A mount point cannot be renamed or removed from its own namespace,
  2026-10-17**: under `unshare -Urm`, `mv` and `rmdir` of a directory with a
  tmpfs mounted on it both failed `Device or resource busy`. That is what keeps
  a cycle from renaming `/home/node/.codex` out of the agent-owned `/home/node`;
  a namespace the volume is not mounted in was not tried.

- **A sandboxed work cycle sees `/home/node/.codex` as its own read-only
  mount and can create no namespace, 2026-10-25** (board task `7662bc8a`),
  read from a cycle under the CLI's sandbox on this install. Its
  `mountinfo` lists `.codex` as the `usagefoundry_usagefoundry-codex` btrfs
  volume, `ro`, over an `overlay` `/` mounted `ro`; `stat` gives `.codex`
  device 41 and `/home/node` 60 (btrfs answers a per-subvolume device, not
  `mountinfo`'s `0:38`), so `codexHomeNameUnsafeBecause` reads it as a mount
  point; `access(W_OK)` is false for both; `unshare -U`, `-m`, `-Urm` and
  `bwrap --unshare-user` all fail `EPERM` (`CapEff` 0, `NoNewPrivs` 1, three
  seccomp filters). No rename was tried, so which of `EROFS` and `EBUSY` a
  `mv` meets first is not measured; a cycle with `UF_SANDBOX` off was not read.

- **The image builds on the 2.1.319 pin with TokenEconomizer and without
  winnow, 2026-11-08.** `docker compose build` on OrbStack from the
  `remove-winnow-tokeneconomizer` working tree (uncommitted, over `af503878`):
  TokenEconomizer fetched at `cb42207`, the build-time hook import passed, and
  `npm install -g @anthropic-ai/claude-code@2.1.319` ran. Recreated with `up
  -d` with no run live, the container went healthy. It reports `claude
  --version` 2.1.319 and has no winnow process, no `/opt/winnow` and no
  `/var/lib/winnow`. `ANTHROPIC_BASE_URL` is unset, so the API is reached
  directly. The plugin's manifest and bootstrap are root-owned 0644. The new
  `usagefoundry-tokeneconomizer` volume came up `1000:1000` 0755, writable as
  uid 1000 (`UF_AGENT_UID`), and the hook module imports as that uid.
  `sandboxMountPoints.test.ts` passed 21 of 21 inside the container against
  its linux 2.1.319 binary. Caveat: no work cycle has run on this image.

- **Work cycles complete on the 2.1.319 pin, 2026-11-08.** Three FoundryCode
  runs, one cycle each, ended `done` with `spent_usd` of $2.81, $5.96 and
  $4.67 and no error event, so the `init` and `result` lines parsed and the
  spend reached the row. Caveat: one cycle per run, so no resume, and nothing
  below was read off them.

- **Settings › Updates against real Docker, 2026-12-01.** OrbStack 29.8.2, Compose
  5.5.0, Python 3.9.6, in a throwaway project built from the working tree, its
  remote a local repository. Update done in 55 s with a warm build cache, the hold
  lifted by the new process. With work in flight (one more in the count while a file
  existed, not a run): held, and waited until it was gone. Cancelled in that wait: the
  hold lifted, nothing changed. A version whose entrypoint exits: rolled back in 10 s,
  its image removed. An added `cap_add`: refused, then installed after `approve`. The updater killed while the
  app was starting: settled as done. `rollback`: healthy on the earlier image. As
  uid 1000, reading `status.json`, writing `request.json` and listing `/data` were
  each refused. The page at 1280 and 390 px: no console error, no sideways scroll.

- **The updater's check against this install, read-only, 2026-12-01.** Against the
  real container and `.env`, the saved settings matched; GitHub's `687940b6` was
  refused as a version without the updater.

## Not yet verified by hand

- **That a server started during a documented restore boots read-only.** The
  restore is pid 1 of its `docker compose run` container and the server is
  tini's child, so `lockVerdict` should answer `held`, not `claim`; reasoned from
  the Dockerfile, not run. With the app stopped, start the restore and, inside
  its seven-second claim, the app:
  ```bash
  docker compose run --rm --entrypoint node usagefoundry \
    scripts/restore-db.mjs /backups/<a snapshot>.db &
  sleep 3; docker compose up -d; sleep 10
  curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/api/health  # expect: 503
  docker compose restart usagefoundry   # then 200, on the restored database
  ```

- **A snapshot's owner and mode on `/backups` in a container, and what the
  agent uid can do with it.** Both writers run as root (`docker compose exec`
  takes compose's `user: "0:0"`; the updater runs `docker exec -u 0`), so a new
  snapshot should be `root:root` 0600 there and unreadable at `UF_AGENT_UID`,
  while that uid keeps whatever the host directory's owner gives it.
  ```bash
  docker compose exec usagefoundry node scripts/backup-db.mjs /backups
  docker compose exec usagefoundry ls -ln /backups   # expect: -rw------- 1 0 0 … on the newest
  docker compose exec usagefoundry ls -ldn /backups  # who may delete or plant files there
  uid=$(docker compose exec -T usagefoundry printenv UF_AGENT_UID)
  f=$(docker compose exec -T usagefoundry sh -c 'ls -t /backups/usagefoundry-*.db | head -1')
  docker compose exec -u "$uid" usagefoundry head -c 16 "$f"   # expect: Permission denied
  ```

- **The updater under launchd.** `install` was run with the launchd step bypassed.
  `python3 scripts/updater/uf_updater.py install`, then
  `launchctl print gui/$UID/com.usagefoundry.updater` and the page's *Running* row.

- **An update that waits for, or stops, a real run.** The wait was measured with a
  faked count. Start a run, press Update, and read that the run ends by itself and
  that the next one starts after the restart; then again with the switch on.

- **An update on a Linux host**, where bind mounts keep their owner.

- **That a rename from a namespace where the mount is absent goes through**
  (board task `7662bc8a`). Since Linux 3.18 `rename` is `EBUSY` only where
  the dentry is a mount point in the caller's own namespace, so the tmpfs
  should follow the directory to `codex-x` in the namespace that mounted it,
  leaving the planted plain directory at `codex`, which
  `codexHomeNameUnsafeBecause` refuses. Not run: `unshare` is `EPERM` in a
  sandboxed cycle. As a non-root uid with namespaces allowed, never against
  `/home/node`:
  ```bash
  P=$(mktemp -d)/p; mkdir -p "$P/codex"
  unshare -Urm sh -c 'mount -t tmpfs none "$1/codex"; touch "$1.ready"
    while [ ! -e "$1.go" ]; do sleep 0.1; done
    grep -F "$1" /proc/self/mountinfo | cut -d" " -f5; cat "$1/codex/m"' sh "$P" &
  while [ ! -e "$P.ready" ]; do sleep 0.1; done
  mv "$P/codex" "$P/codex-x"; mkdir "$P/codex"; echo planted > "$P/codex/m"
  touch "$P.go"; wait   # expect: mv succeeds; tmpfs listed at codex-x; "planted"
  ```
  Whether a cycle with `UF_SANDBOX` off can make a namespace at all is the
  other half: `docker compose exec -u "$uid:$gid" usagefoundry unshare -Urm true`.

- **That a container on this image leaves `/home/node/.codex` root's and
  sticky, and that an agent cannot rename `rules/` out of it** (board task
  `57d1c7d6`). `deployment.test.ts` runs the entrypoint block with `chown` and
  `chmod` stubbed and pins the Dockerfile's text; no container has booted it.
  ```bash
  docker compose up --build -d
  docker compose exec usagefoundry ls -ld /home/node/.codex /home/node/.codex/rules
  # expect: drwxrwx--T root <agent group> … /home/node/.codex
  #         drwxr-xr-x root root          … /home/node/.codex/rules
  uid=$(docker compose exec -T usagefoundry printenv UF_AGENT_UID)
  gid=$(docker compose exec -T usagefoundry printenv UF_AGENT_GID)
  docker compose exec -u "$uid:$gid" usagefoundry \
    mv /home/node/.codex/rules /home/node/.codex/rules.x   # expect: Operation not permitted
  docker compose exec -u "$uid:$gid" usagefoundry codex login status  # still signed in
  docker compose logs usagefoundry | grep -i codex    # no "cannot … .codex" line
  ```
  Then one Codex work cycle, which must start rather than be refused.

- **That the next boot after a failed restore comes up green on an empty path
  was not executed**; it follows from `db.ts`'s unconditional
  `new Database(DB_PATH)` and wants a container.

- **Go on amd64, and a real agent building Go, are unchecked:** the amd64
  branch and digest were never built; only a shell has built Go in the image.

- **`jq` has not run inside a CLI-wrapped `Bash` call**, only in `bwrap`
  command lines.

- **The image has not been built since `npm run build` gained its wrapper.**
  `scripts/redirect-dist-dir.mjs` was measured to do nothing on `overlayfs`,
  which `/app` is on, so the builder should reach `next build` as before; that
  is an argument, not a measurement (no docker client). Settle: `docker
  compose up --build`.

- **`RELAY_PORT` and `RELAY_BIND` have never reached a container.** They are
  in compose's `environment:`, statically reconciled by `deployment.test.ts`;
  unseen are compose substituting them, the relay inheriting them and delivery
  on a moved port. Settle with `RELAY_PORT=9000`: `printenv`, then a notifying
  run's message must arrive: the listening line looked healthy while none did.

- **No second machine has reached a LAN install, and no browser has signed in
  to one.** Client isolation is not ruled out, and `curl` cannot see the
  `Secure`-cookie failure. From another machine, run
  `curl -sf http://<host>:3000/api/health`, sign in and reload; a bounce to
  `/login` means `UF_COOKIE_SECURE` is not `0`.

- **`/api/status` has not been polled on an install with runs in flight.**
  `npm test` covers it on a six-row database; its cost at size is reasoned. No
  browser drew the restart banner, and no monitor has scraped a stdout JSON
  line or checked one for a prompt, path or token:
  `docker logs usagefoundry --since 1h | grep '^{' | jq -c .`

- **Docker has never run the container's `HEALTHCHECK`.** `/api/health` is
  tested both ways and `deployment.test.ts` pins the directive, but the image
  was never built. Settle with `docker inspect --format '{{json
  .State.Health}}' usagefoundry`; after `kill -STOP 1` it should read
  `unhealthy` within ~3 min. Docker reports that and restarts nothing.

- **No Docker has applied the container's log cap.** `json-file`, 20m × 5, is
  pinned by `deployment.test.ts`, but no line has been seen rotating; ~270 B a
  line and README's 25-run fleet rates are derived, not measured. A daemon
  `log-driver` in `/etc/docker/daemon.json` would silently override it.
  ```bash
  docker inspect -f '{{json .HostConfig.LogConfig}}' usagefoundry
  # expect {"Type":"json-file","Config":{"max-file":"5","max-size":"20m"}}
  ```

- **`gh` in the image on amd64.** The linux-arm64 image built on 2026-11-08
  (above) includes the `gh` layer, which ends in `gh --version`, so its
  download, checksum check and arm64 mapping passed there — inferred from the
  build passing, not read off it. The amd64 mapping has not been built. On an
  amd64 host:
  ```bash
  docker compose build
  docker compose run --rm --no-deps --entrypoint gh usagefoundry --version
  ```

- **That `/data` is root-owned 0700, on a fresh volume and on one an older
  image left `node:node` 0777.** The `Dockerfile` ships it `root:root` 0700 and
  `docker-entrypoint.sh` re-asserts that on every boot; the server runs as root
  and `UF_UID` reaches only the agents, as `UF_AGENT_UID`, so it no longer
  bears on `/data`. No `ls -ld /data` of either kind of volume is recorded.
  After `docker compose up --build -d`, and again on a volume an older image
  created:
  ```bash
  docker compose exec usagefoundry ls -ld /data                  # expect drwx------ root root
  docker compose logs usagefoundry | grep 'cannot reclaim /data'  # expect nothing
  ```

- **Backup and restore inside Docker.** Driven against real databases and the
  real scripts, never through the container; a restore after
  `docker compose down -v` is the case it exists for.
  ```bash
  docker compose up -d --build
  docker compose exec usagefoundry which sqlite3
  docker compose exec usagefoundry node scripts/backup-db.mjs /backups
  ls -la backups/
  # then, with the app stopped:
  docker compose down
  docker compose run --rm --entrypoint node usagefoundry \
    scripts/restore-db.mjs /backups/usagefoundry-<stamp>.db
  docker compose up -d
  ```

- **The `VACUUM` command in `README.md`**, never executed. Since 2026-12-03 it
  runs the image's own `sqlite3` through `docker compose run --rm --no-deps`
  rather than `apk add` in `alpine` over a grepped volume name; check it
  attaches this project's `usagefoundry-data` volume, needs no network, and
  leaves `/data/usagefoundry.db` `root:root` with the server healthy after
  `docker compose start` (`docker compose exec usagefoundry ls -l /data`).

- **That the image builds with Playwright 1.63.0 and a run finds its Chromium
  1243** (board task `87df4938`). Read out of `playwright-core@1.63.0` against
  1.62.1, not run: `.links`, the Debian 12 package lists and `install-deps` are
  unchanged, and on arm64 the build moved to Chrome for Testing
  (`chromium_headless_shell-1243/chrome-headless-shell-linux-arm64/`). The
  ~640 MB / ~340 MB / 1.9 GB figures above are 1.62.1's and are not re-measured.
  After the rebuild:
  ```bash
  docker compose up --build -d
  docker compose exec usagefoundry ls /opt/playwright/browsers   # chromium-1243, chromium_headless_shell-1243, ffmpeg-*, .links
  docker compose exec -u "$uid:$gid" usagefoundry playwright --version   # Version 1.63.0
  # in auto upload, inside a run:
  npx vitest run src/lib/browser src/lib/adapters/fansly.test.ts   # launches Chromium; was 50 failures
  ```

- **The entrypoint's `chown` of `usagefoundry-tokeneconomizer` has not run.**
  The volume a fresh install creates inherits `node` from the image (entry
  above), so the guard's branch for a volume owned by another uid has never
  been taken. Settle: `docker run --rm -v usagefoundry_usagefoundry-tokeneconomizer:/v
  alpine chown -R 0:0 /v`, restart, and read `stat -c %u:%g
  /home/node/.tokeneconomizer` in the container.

- **What a 2.1.319 cycle emits beyond `init` and `result` is read against a
  stub only (pin moved 2026-11-08 from 2.1.310).** Cycles complete on it
  (entry above). Read on 2026-11-08 from this container's linux-arm64 2.1.319
  against a stub API and replayed through the run loop:
  - OTLP and resumed cycles: [run-lifecycle-cli-output.md](run-lifecycle-cli-output.md);
  - compaction: [context-control-pruning.md](context-control-pruning.md);
  - a background task's start: [run-lifecycle-background-work.md](run-lifecycle-background-work.md);
  - endings: [run-lifecycle-hooks-and-endings.md](run-lifecycle-hooks-and-endings.md);
  - `credential_expires_at`: [security-and-sandboxing-sign-in-and-bearer.md](security-and-sandboxing-sign-in-and-bearer.md).

  Still open:
  - those shapes from the real API through a live run in the container;
  - a background task that runs or is stopped;
  - the full-disk exit on `stream-json`;
  - TokenEconomizer past the 2.1.300 to 2.1.310 its README tests.

  Settle the first with board task `d3c81e18` (operator-only): a multi-cycle
  run with live telemetry on, then its run page and its telemetry card.

- **That a docs-only commit no longer rebuilds the Next layer** (audit L64).
  `.dockerignore` lists `docs`, `proposals`, `scratch`, `bench` and
  `scripts/validator-spike` since 2026-12-03, and `deployment.test.ts` pins the
  list; no image was built against it, because the run that made the change
  had no Docker. Settle on a host:
  ```bash
  docker compose build --progress=plain >/dev/null       # warm the cache
  echo >> docs/README.md                                  # a docs-only change
  docker compose build --progress=plain 2>&1 | grep -E 'builder [0-9]/[0-9]\] (COPY \. \.|RUN npm run build)' -A1
  # expect CACHED beside both; then: git checkout docs/README.md
  ```

- **Whether a Linux `UF_UID` mismatch could be caught at boot** (audit L63).
  `configCheck.ts` tests only the server's own write to `DATA_DIR`, as root,
  so a `~/.claude` or workspace the agent uid cannot write is found by the
  first run's first write. The audit's fix, an entrypoint `setpriv … test -w`
  per bind mount, was not added: nothing inside a work cycle can boot the
  container it would run in. Settle first that the failure exists and is quiet
  today, on a Linux host whose `id -u` is not 1000 (the shell's value
  outranks `.env`'s, so nothing is edited):
  ```bash
  UF_UID=1000 UF_GID=1000 docker compose up --build -d
  uid=$(docker compose exec -T usagefoundry printenv UF_AGENT_UID)
  gid=$(docker compose exec -T usagefoundry printenv UF_AGENT_GID)
  docker compose exec -T usagefoundry setpriv --reuid="$uid" --regid="$gid" --clear-groups \
    sh -c 'for d in /home/node/.claude /workspace; do test -w "$d" && echo "$d writable" || echo "$d NOT writable"; done'
  docker compose logs usagefoundry | grep -iE 'writable|EACCES'   # expect nothing at boot
  docker compose up -d                                            # back to .env's UF_UID
  ```
  Both `NOT writable` and a silent log are the case a boot check would be
  for; the same `setpriv` line is what the entrypoint would run.
