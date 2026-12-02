# Updating from GitHub

[← Documentation index](README.md)

Settings › Updates installs new commits from GitHub's `main`. A small program on
the machine running Docker does the work, because replacing a container takes the
Docker daemon and nothing in the container may hold that.

## Set it up once

On the machine that runs Docker, with UsageFoundry running, in the repository:

```bash
python3 scripts/updater/uf_updater.py install
```

It reads the running container, copies your `.env` and
`docker-compose.override.yml`, clones the repository into
`~/.usagefoundry-updater` and, on macOS, starts itself at login. On Linux it
prints the command for your service manager to keep running. It needs Python 3.9,
git and Docker Compose.

Then approve the first update, which shows what the container would be given:

```bash
python3 ~/.usagefoundry-updater/uf_updater.py approve
```

The running build was made by hand, so the updater cannot tell which commit it
is. **Push your own commits first**: what is not on GitHub is not in the update.

## What an update does

1. Builds the new version beside the running one, which takes minutes and stops
   nothing.
2. Holds new work and waits for running work to end, or stops it if you said so.
   Queued runs are closed by the restart; pick them up again from the runs page.
3. Backs up the database to your backup directory.
4. Restarts. If the new version is not healthy within 15 minutes or keeps
   exiting, the earlier one is put back. The database is **not** put back: the
   backup is named beside the update, and [Backup and restore](backup-and-restore.md)
   says how to use it.

GitHub's checks on the commit are shown and never required.

## When it says no

| It says | Do |
|---|---|
| needs your approval on this machine | Run the `approve` command it shows. It prints the change to mounts, ports and privileges |
| differs from the settings saved | You edited `.env` since the install. Run `install` again |
| does not contain the running commit | The branch was rewritten. Build by hand |
| does not have the updater yet | GitHub is older than what you run. Push |
| not answering | Look in `~/.usagefoundry-updater/updater.log` |

`rollback` in place of `approve` goes back to the version before the last update.
`uninstall` stops the program. The updater does not update itself: after a change
to it, run `install` again.

## Who decides what runs

Whoever can push to that branch. A GitHub token given to runs
(`UF_GITHUB_TOKEN`) that can push to this repository's `main` is one of them, so
protect the branch. A commit that changes only code installs with a press in the
app and runs as root **inside** the container; one that changes what the container
reaches on your machine needs you in a terminal.
