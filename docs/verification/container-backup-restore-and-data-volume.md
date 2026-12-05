# Verification: Container and environment — backup, restore, snapshots and the data volume

[← Verification index](../verification.md)

Split off [container-and-environment-deployment.md](container-and-environment-deployment.md), which holds the image and its tooling, a LAN install, the Codex home's modes, the pins the image builds on and the updater. Every entry here is one of that file's, copied rather than amended.

## Verified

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

- **That the next boot after a failed restore comes up green on an empty path
  was not executed**; it follows from `db.ts`'s unconditional
  `new Database(DB_PATH)` and wants a container.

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
