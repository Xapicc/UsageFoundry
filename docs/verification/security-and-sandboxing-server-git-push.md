# Verification: Security and sandboxing, what this app's own git runs from a repository a work cycle wrote — the push doors, Deliver and Projects

[← Verification index](../verification.md)

## Verified

- **A push to a local-path remote runs that repository's receive hooks,
  whatever this app's git is told, 2026-11-06.** Apple git 2.54.0, a bare
  repository with a `hooks/pre-receive` and a configured `pre-receive` hook,
  pushed to by path from `git -c core.hooksPath=/dev/null -c
  hook.r.enabled=false push`: both hooks ran. The receiving side is a second
  git that reads its own repository's configuration, and neither pair reached
  it. Not measured on 2.39.5, and not through `git()`.

- **Deliver's push sent an annotated tag under `push.followTags`, and
  `--recurse-submodules=check` would refuse a branch it has always sent,
  2026-11-08.** Board task `2b0d973f`, branch at `60db46c4`, git 2.39.5.
  `deliverRun.test.ts`' harness with `push.followTags=true` in the repository
  and an annotated tag on the run's tip: the bare remote held
  `refs/tags/internal-release-candidate` beside the branch, and with
  `--no-follow-tags` it held the two branches only. Through the compiled
  `git()`, `push <sha>:refs/heads/x` with and without `--no-follow-tags
  --recurse-submodules=check`: no submodule, and a submodule commit on its
  remote, pushed either way; a submodule commit on no remote pushed without
  the flag and was refused with exit 128 (`not be found on any remote`) with
  it, from a sha source and from a branch name. With
  `push.recurseSubmodules=on-demand` set, a sha source pushed the parent and no
  submodule commit, through `git()` and through plain git. Caveat: local bare
  remotes only, parent and submodule both.

- **Neither push door spawns a push to a local path, so no receiving hook
  runs, on git 2.39.5, 2026-11-08.** Board task `474d09dd`, branch at
  `d8e52114`, `git --version` 2.39.5 (the image's). `deliverRun.test.ts` and
  `projectPush.test.ts`, each with a bare repository holding an executable
  `hooks/pre-receive` that writes a marker: a plain `git push` to it wrote the
  marker (the control). With `origin` a path, a `file://` URL, a `pushurl` to a
  path, a `pushInsteadOf` to it and an `insteadOf` to it, Deliver's card and
  press and Projects' button and press each refused (`is not a GitHub remote`,
  `not-github`) with no marker and nothing reaching the path. With the
  `https://` test in `planDelivery` and in `githubDestination` replaced by a
  constant in the compiled modules, all ten cases failed on the marker, so
  through this app's `git()` on 2.39.5 a push to a path did run the receiving
  repository's `pre-receive`. The harnesses never push to a path: their
  remotes are `https://github.com/acme/<name>.git`, carried to bare
  repositories by a stand-in `git-remote-https` on `GIT_EXEC_PATH`, which is
  how `originPushUrls` accepts them. Also, `remote.origin.mirror=true` with
  Deliver's explicit refspec failed closed (`--mirror can't be combined with
  refspecs`). Caveat: a configured hook on the receiving side (git 2.54 and
  later) was not driven; the image has no such git, and the refusal comes
  before the spawn whatever the version.

- **A repository's own proxy keys reached a credentialed `ls-remote`, and
  `git()` now refuses one under them, 2026-12-03, git 2.39.5.** Audit M14.
  In a scratch repository whose `origin` is `https://github.com/o/r.git`, with
  `GIT_CONFIG_GLOBAL=/dev/null`: a local `remote.origin.proxy` and a local
  `http.https://github.com.proxy` each sent `CONNECT github.com:443` to a
  loopback listener, and so did a global `http.proxy` with neither. `git
  config -z --show-scope --includes --get-regexp` reported a key from a file a
  local `include.path` names as scope `local`. Through `git()` with a token
  in its environment, `git.test.ts`' six plants (those two proxies,
  `http.proxy`, `http.sslVerify=false`, an included `http.sslCAInfo`,
  `http.proxy` in `config.worktree`) and a planted `push` and `fetch` were
  refused with no connection, and failed with the check removed from the
  build. The global proxy still carried an unplanted call. Caveat: as uid
  1000 in an agent worktree, against a listener and not GitHub, and no press
  of Deliver or Push was made in a booted image.

## Not yet verified by hand

- **The refusal on a press in a booted image.** Unmeasured: Deliver and
  Projects' Push and Fetch, as root with the uid split on, against a
  repository a run wrote `http.proxy` into. To settle it, in a scratch
  repository with a GitHub https `origin`, run `git config http.proxy
  http://127.0.0.1:9` and press Push on `/projects`: the refusal should name
  `http.proxy`, and `git config --global http.proxy http://127.0.0.1:9` with
  the local key removed should fail on the proxy instead.
