# Testing: updating from GitHub

[← testing index](../testing-edges-and-pages.md)

Read before adding or editing tests of `updates.ts`, `updatesView.ts` or `uf_updater.py`.

`updaterScript.test.ts` drives `scripts/updater/uf_updater.py` against a real git remote and a stand-in `docker` that keeps the container in a JSON file and records every call. It is the one program here with the Docker daemon in reach, and everything it must refuse looks like an ordinary update: an unapproved mount, privilege, variable or seccomp profile, a commit the operator was not shown, a branch that went backwards, a version without the updater, an edited setting, a shared uid. "Refused" is asserted as nothing built, tagged or started. The other half is what a failure leaves behind: the old version running after a failed build, backup or boot, the rollback tag where it was, no build image kept, and an update the updater died in settled both ways. It is skipped where there is no `python3`, which the image and CI have.

`updates.test.ts` pins `decideUpdateTick`, where a wrong go cuts work off and a hold nobody lifts is a fleet that never starts again; `parseStatus`, where an unknown figure read as zero says nothing failed; and `updateRefusal`. `src/app/settings/_components/updatesView.test.ts` pins that "Up to date" is said only for two known and equal commits. What none of them covers, a real Docker, is in `docs/verification/container-and-environment-deployment.md`.
