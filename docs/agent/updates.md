# Updating from GitHub

**Read before editing `src/lib/updates.ts`, `/api/updates`, `src/app/settings/sections/UpdatesSection.tsx`, `updatesView.ts` or `scripts/updater/uf_updater.py`.** The operator's half is [`docs/updating.md`](../updating.md).

- **The app asks and never does.** Replacing the container takes the Docker daemon, and a process that reaches it is root on the host. The agents are in the container, so no socket is mounted into it, and the half that acts is a program on the host. `docs/security.md` gives the same rule for `docker.sock`.

- **The two meet in `/data/update` and nowhere else.** The app writes `request.json`, the updater writes `status.json`, both through root: the updater's way in is `docker exec -u 0` with absolute paths. `/data` is root's 0700, so an agent can read and forge neither, and there is no port, token or shared directory to protect. That rests on the agents being another uid, so both halves refuse where they are not.

- **The updater builds from its own clone, outside every mount.** The operator's checkout is normally inside `/workspace`, so an agent can write its compose file, its Dockerfile and its `.env`. The settings are copied at install for the same reason, and `install` refuses a home that overlaps a mount in either direction.

- **A press in the app is not consent to a change on the host.** `UF_AUTH_TOKEN` is in an `.env` the agents can usually read, and `UF_GITHUB_TOKEN` can often push, so an agent could push a commit and press Update. What stops that reaching the host is the fingerprint: all of what compose resolves, and the bytes of any seccomp profile, has to equal what somebody approved in a terminal. All of it rather than a list of dangerous keys, because `env_file` and `configs` read host files too. A code-only commit is not covered, and runs as root in the container.

- **The running commit is known only for an image the updater built.** It records image id and commit itself; a build by hand records none, and is never called up to date. Replacing one needs approval, because it may be ahead of GitHub (this install was, by 116 commits, when this was written).

- **The commit installed is the one the page showed.** The request names it, and both halves refuse any other. The running commit has to be its ancestor.

- **Saved settings that no longer match the running container block the update**, by name and never by value. Without that, an `.env` edited since the install would be undone in silence, including a mount returned to its old directory.

- **A version without `src/lib/updates.ts` is refused.** It would come up with new work still held and no page to update from.

- **Work is held at `ready`, not at the press**, because the build takes minutes and may fail. The hold and the count of work in flight are one synchronous pass, so nothing starts between them. The count is `workInFlight`, the three sets `shutdownRuns` waits on, because a review, a chat turn and a land are none of them a run.

- **An update lifts only the hold it set.** `heldByUpdate` is in the request file and survives the restart; the new process lifts it once the updater's history names the request. It does not lift it merely because the restart happened, since a rollback may follow.

- **The backup is after the go and before the restart, and an update without one is not applied.** A rollback puts the image back and leaves the database, because an older build opens a newer schema with a warning rather than refusing it (`schemaVerdict`), and restoring the backup would drop whatever was written since.

- **`recover` settles an update the updater died in.** It waits for a version that is still starting and for a Docker that is not up yet: judging either at once rolled back a good version or reported a broken one.

- **The updater is never replaced from its clone, and nothing in the clone is run on the host.** Both would make a push to the branch code on the host.
