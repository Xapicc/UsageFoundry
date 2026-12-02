#!/usr/bin/env python3
"""UsageFoundry's updater: pulls a new version from GitHub and restarts into it.

Runs on the host, never in the container, because replacing the container takes
the Docker daemon and a process that can reach that daemon is root on the host.
The agents run in the container, so nothing in it may hold that.

Four rules follow, and each is why something below does more than it seems to
need:

 1. It builds from a clone of its own, outside every directory the container
    mounts. The operator's checkout is usually *inside* a mount, so an agent can
    write its compose file, its Dockerfile and its .env.
 2. It speaks to the app only through "docker exec" as root on /data/update,
    which is root's 0700 in the container. No port, no token and no shared
    directory an agent could write a request into.
 3. It never runs a program from the clone on the host, and it never replaces
    itself from the clone. A new version of this file is installed by a person.
 4. A change to what the container may reach on this host (mounts, ports,
    capabilities, the seccomp profile, anything compose resolves) is applied only
    after somebody approved it in a terminal here. A press in the app is not
    enough: the app's sign-in token can sit in a file the agents can read.

Standard library only and Python 3.9, which is what macOS ships.
"""

from __future__ import annotations

import argparse
import contextlib
import fcntl
import hashlib
import json
import os
import plistlib
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from collections.abc import Iterator
from pathlib import Path
from typing import Any

# JSON from docker, compose and the app: its shape is theirs, not this file's.
Json = dict[str, Any]

SERVICE = "usagefoundry"
LABEL = "com.usagefoundry.updater"
DATA = "/data/update"
POLL_SECONDS = 5
FETCH_SECONDS = 30 * 60
HEARTBEAT_SECONDS = 30
# The image's own start period is ten minutes, for a boot that installs a
# language toolchain, so a deadline under that would roll back a slow boot.
HEALTH_SECONDS = 15 * 60
BUILD_SECONDS = 60 * 60
MAX_COMMITS = 40
MAX_HISTORY = 10
COMMIT = re.compile(r"[0-9a-f]{40}")
REQUEST_ID = re.compile(r"[0-9a-f]{16}")
GITHUB = re.compile(r"https://github\.com/([\w.-]+/[\w.-]+?)(?:\.git)?/?")


class UpdaterError(Exception):
    """Base of everything this script raises on purpose."""


class Refused(UpdaterError):
    """Why something was not done, in words for the person who asked."""


class Busy(UpdaterError):
    """Another updater process holds the lock."""


class Cancelled(UpdaterError):
    """The operator cancelled the update in the app."""


# What a step that talks to git, docker or a file may end in. Every one leaves
# the app as it was, so each becomes a sentence rather than a dead updater.
FAILURES = (Refused, subprocess.TimeoutExpired, ValueError, KeyError, OSError)


def default_home() -> Path:
    return Path(os.environ.get("UF_UPDATER_HOME") or Path.home() / ".usagefoundry-updater")


def write_private(path: Path, text: str) -> None:
    """Whole or not at all, and the operator's alone: the .env copy holds every secret."""
    temporary = path.with_name(f"{path.name}.tmp")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "w") as out:
        out.write(text)
    temporary.replace(path)


def read_json(path: Path) -> Json:
    """An absent file is an empty one; a broken one is an error, never a default."""
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return {}


def tail(text: str, lines: int = 6, chars: int = 700) -> str:
    return "\n".join(text.strip().splitlines()[-lines:])[-chars:]


def env_keys(text: str) -> list[str]:
    """The names an env file sets. No value is ever printed, so none is read here."""
    return re.findall(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=", text, re.MULTILINE)


def overlaps(one: Path, other: Path) -> bool:
    one, other = one.resolve(), other.resolve()
    return one == other or one in other.parents or other in one.parents


def millis() -> int:
    return int(time.time() * 1000)


def mount_sources(container: Json) -> dict[str, str]:
    return {
        mount["Destination"]: mount["Name"] if mount["Type"] == "volume" else mount["Source"]
        for mount in container["Mounts"]
    }


class Updater:
    def __init__(self, home: Path) -> None:
        self.home = home
        self.config = read_json(home / "config.json")
        if not self.config:
            raise Refused(f"The updater is not installed in {home}.")
        self.state = read_json(home / "state.json")
        self.src = home / "src"
        self.env_file = home / "env"
        self.reading: Json = {}
        self.current: Json | None = None
        self.last_write = 0.0
        self.poll = self.config.get("pollSeconds", POLL_SECONDS)

    def save(self) -> None:
        write_private(self.home / "state.json", json.dumps(self.state, indent=1))

    def log(self, message: str) -> None:
        print(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {message}", flush=True)

    @contextlib.contextmanager
    def lock(self, name: str) -> Iterator[None]:
        with (self.home / name).open("w") as handle:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as error:
                raise Busy(f"Another updater process is at work in {self.home}.") from error
            yield

    # -- children ---------------------------------------------------------

    def environment(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        """Only what docker and git need. Compose prefers the environment over the
        saved env file, so a variable left in a shell would change the deployment."""
        return {
            "HOME": str(Path.home()),
            "PATH": self.config["path"],
            "LANG": "en_US.UTF-8",
            "GIT_TERMINAL_PROMPT": "0",
            # A compose file may "include" another by URL. It is read before
            # anybody has approved it, so it may not fetch.
            "COMPOSE_EXPERIMENTAL_GIT_REMOTE": "false",
            "COMPOSE_EXPERIMENTAL_OCI_REMOTE": "false",
            **(extra or {}),
        }

    def run(
        self,
        argv: list[str],
        stdin: str | None = None,
        timeout: float = 120,
        extra: dict[str, str] | None = None,
        cwd: Path | None = None,
    ) -> str:
        result = subprocess.run(
            argv,
            input=stdin,
            capture_output=True,
            text=True,
            timeout=timeout,
            env=self.environment(extra),
            cwd=cwd or self.home,
        )
        if result.returncode != 0:
            name = " ".join([Path(argv[0]).name, *argv[1:2]])
            raise Refused(f"{name} failed: {tail(result.stderr or result.stdout)}")
        return result.stdout

    def docker(self, *args: str, stdin: str | None = None, timeout: float = 120) -> str:
        return self.run([self.config["docker"], *args], stdin=stdin, timeout=timeout)

    def git_argv(self, *args: str) -> list[str]:
        # No hook and no fsmonitor: the clone is ours, and this keeps it so.
        pins = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"]
        return [self.config["git"], "-C", str(self.src), *pins, *args]

    def git(self, *args: str, timeout: float = 120) -> str:
        return self.run(self.git_argv(*args), timeout=timeout).strip()

    def compose_argv(self, *args: str) -> list[str]:
        files = [self.src / "docker-compose.yml", *(self.home / name for name in self.config["overrides"])]
        return [
            self.config["docker"], "compose",
            "-p", self.config["project"],
            "--project-directory", str(self.src),
            "--env-file", str(self.env_file),
            *(part for file in files for part in ("-f", str(file))),
            *args,
        ]  # fmt: skip

    def resolved(self, tag: str | None = None) -> Json:
        extra = {"UF_IMAGE_TAG": tag} if tag else None
        return json.loads(self.run(self.compose_argv("config", "--format", "json"), extra=extra, cwd=self.src))

    # -- the running container --------------------------------------------

    def container(self) -> Json:
        return json.loads(self.docker("inspect", self.config["container"]))[0]

    def image_id(self, name: str) -> str:
        return self.docker("image", "inspect", "--format", "{{.Id}}", name).strip()

    def read_request(self) -> Json | None:
        script = f"[ ! -f {DATA}/request.json ] || /bin/cat {DATA}/request.json"
        try:
            raw = self.docker("exec", "-u", "0", self.config["container"], "/bin/sh", "-c", script, timeout=20)
            request = json.loads(raw) if raw.strip() else None
        except (Refused, ValueError, subprocess.TimeoutExpired):
            # Down, restarting or mid-write. The next pass asks again.
            return None
        if not isinstance(request, dict) or not REQUEST_ID.fullmatch(str(request.get("id"))):
            return None
        return request

    def write_status(self, force: bool = True) -> None:
        if not force and time.time() - self.last_write < HEARTBEAT_SECONDS:
            return
        status = {
            **self.reading,
            "v": 1,
            "at": millis(),
            "current": self.current,
            "history": self.state.get("history", []),
            "handled": self.state.get("handled", [])[-1:],
        }
        script = (
            f"umask 077; /bin/mkdir -p {DATA} && /bin/cat > {DATA}/status.tmp "
            f"&& /bin/mv {DATA}/status.tmp {DATA}/status.json"
        )
        try:
            self.docker(
                "exec", "-i", "-u", "0", self.config["container"], "/bin/sh", "-c", script,
                stdin=json.dumps(status), timeout=20,
            )  # fmt: skip
            self.last_write = time.time()
        except (Refused, subprocess.TimeoutExpired):
            # The container is restarting. The next write carries everything.
            return

    def phase(self, name: str, detail: str = "") -> None:
        self.current = {**(self.current or {}), "phase": name, "detail": detail}
        self.state["inflight"] = self.current
        self.save()
        self.log(f"{self.current['id']}: {name} {detail}")
        self.write_status()

    # -- what GitHub has ---------------------------------------------------

    def checkout(self, commit: str) -> None:
        self.git("checkout", "--force", "--detach", commit)
        self.git("clean", "-ffdx")

    def is_ancestor(self, older: str, newer: str) -> bool:
        argv = self.git_argv("merge-base", "--is-ancestor", older, newer)
        return subprocess.run(argv, env=self.environment(), capture_output=True, timeout=60).returncode == 0

    def deployed_commit(self, image: str) -> str | None:
        """The commit the running image was built from, and only when this updater
        built it: a build made by hand records no commit."""
        deployed = self.state.get("deployed") or {}
        return deployed.get("commit") if deployed.get("image") == image else None

    def fingerprint(self, resolved: Json) -> str:
        """What the container is allowed on this host. All of the resolved file rather
        than the keys known to matter, because a key nobody listed is the one that
        would pass. The seccomp profile is read too: compose prints only its path."""
        digest = hashlib.sha256(json.dumps(resolved, sort_keys=True).encode())
        for service in resolved["services"].values():
            for option in service.get("security_opt") or []:
                name, _, value = option.partition("=")
                if name == "seccomp" and value not in ("unconfined", "builtin"):
                    digest.update((self.src / value).read_bytes())
        return digest.hexdigest()

    def drift(self, resolved: Json, container: Json) -> list[str]:
        """What an update would change back. The settings are copied at install, so an
        .env edited since would be undone, and a mount returned to its old directory."""
        service = resolved["services"][SERVICE]
        found = set()
        running = dict(entry.split("=", 1) for entry in container["Config"]["Env"] if "=" in entry)
        for key in env_keys(self.env_file.read_text()):
            wanted = (service.get("environment") or {}).get(key)
            # Compose prints a literal dollar as two, so its output can be read back.
            if wanted is not None and key in running and running[key] != wanted.replace("$$", "$"):
                found.add(key)
        mounts = mount_sources(container)
        for volume in service.get("volumes") or []:
            source = volume.get("source")
            if volume["type"] == "volume":
                source = resolved.get("volumes", {}).get(source, {}).get("name", source)
            if mounts.get(volume["target"], source) != source:
                found.add(f"the mount at {volume['target']}")
        bound = container["HostConfig"].get("PortBindings") or {}
        for port in service.get("ports") or []:
            now = bound.get(f"{port['target']}/{port.get('protocol', 'tcp')}")
            wanted_port = (str(port.get("published", "")), port.get("host_ip") or "0.0.0.0")
            if now and (now[0]["HostPort"], now[0]["HostIp"] or "0.0.0.0") != wanted_port:
                found.add("the published port")
        return sorted(found)

    def checks(self, commit: str) -> Json | None:
        """What GitHub's checks said about the commit. Shown, never a gate. None is
        "could not be read", which is not the same as passing."""
        match = GITHUB.fullmatch(self.config["remote"])
        if not match:
            return None
        request = urllib.request.Request(
            f"https://api.github.com/repos/{match.group(1)}/commits/{commit}/check-runs?per_page=100",
            headers={"Accept": "application/vnd.github+json", "User-Agent": "uf-updater"},
        )
        try:
            with urllib.request.urlopen(request, timeout=15) as response:
                runs = json.load(response)["check_runs"]
        except (urllib.error.URLError, OSError, ValueError, KeyError) as error:
            self.log(f"checks could not be read: {error}")
            return None
        bad = {"failure", "timed_out", "cancelled", "action_required"}
        return {
            "total": len(runs),
            "failed": [run["name"] for run in runs if run["conclusion"] in bad][:8],
            "pending": sum(run["status"] != "completed" for run in runs),
        }

    def commits(self, revisions: str) -> list[Json]:
        names = ("commit", "author", "date", "subject")
        shown = self.git("log", "--format=%H%x1f%an%x1f%cI%x1f%s", "-n", str(MAX_COMMITS), revisions, "--")
        return [dict(zip(names, line.split("\x1f"))) for line in shown.splitlines() if line]

    def blocked(self, running: str | None, target: str, resolved: Json, container: Json) -> str | None:
        """Why no approval could make this update right."""
        if not any(re.match(r"UF_AGENT_UID=.", entry) for entry in container["Config"]["Env"]):
            return (
                "The agents run as the server's own user, so an agent could forge an update request. "
                "Set UF_UID in .env and recreate the container."
            )
        if running and not self.is_ancestor(running, target):
            return f"GitHub's {self.config['branch']} does not contain the running commit {running[:12]}."
        # A version without this feature would come up with new work still held and
        # no page to update from, so it is one this updater cannot bring back.
        if not (self.src / "src/lib/updates.ts").exists():
            return f"GitHub's {self.config['branch']} does not have the updater yet, so it is older. Push first."
        changed = self.drift(resolved, container)
        if changed:
            return (
                "The running container differs from the settings saved when the updater was installed "
                f"({', '.join(changed)}). Run the updater's install again."
            )
        return None

    def approvals(self, running: str | None, image: str, fingerprint: str) -> list[str]:
        """What somebody has to say yes to on this host before the app may apply it."""
        approved = self.state.get("approved") or {}
        needed = []
        if approved.get("fingerprint") != fingerprint:
            needed.append(
                "it changes how the container is set up on this host"
                if running
                else "this container setup has not been approved on this host"
            )
        if not running and approved.get("image") != image:
            needed.append("the running build was made on this machine, so it may hold work GitHub does not have")
        return needed

    def check(self) -> tuple[Json, Json, str]:
        """Read GitHub and the container, and say whether an update can be applied.

        Answers the container, the resolved compose file and its fingerprint, and
        leaves the clone on the target."""
        branch = self.config["branch"]
        self.git(
            "fetch", "--prune", "--no-tags", "origin",
            f"+refs/heads/{branch}:refs/remotes/origin/{branch}", timeout=600,
        )  # fmt: skip
        target = self.git("rev-parse", f"refs/remotes/origin/{branch}")
        container = self.container()
        image = container["Image"]
        running = self.deployed_commit(image)
        self.checkout(target)
        resolved = self.resolved()
        fingerprint = self.fingerprint(resolved)
        blocked = self.blocked(running, target, resolved, container)
        known = running if running and self.is_ancestor(running, target) else None
        last = self.reading.get("checks")
        settled = last and last["pending"] == 0 and self.reading.get("target") == target
        self.reading = {
            "remote": self.config["remote"],
            "branch": branch,
            "checkedAt": millis(),
            "checkError": None,
            "running": running,
            "runningBuiltAt": self.docker("image", "inspect", "--format", "{{.Created}}", image).strip(),
            "target": target,
            "behind": int(self.git("rev-list", "--count", f"{known}..{target}")) if known else None,
            "commits": self.commits(f"{known}..{target}" if known else target),
            "checks": last if settled else self.checks(target),
            "blocked": blocked,
            "approvals": self.approvals(running, image, fingerprint),
            "approveCommand": f"python3 {self.home / 'uf_updater.py'} approve",
        }
        return container, resolved, fingerprint

    def try_check(self) -> None:
        try:
            self.check()
        except FAILURES as error:
            self.log(f"check failed: {error}")
            self.reading = {**self.reading, "checkError": str(error)[:600], "checkedAt": millis()}

    # -- applying -----------------------------------------------------------

    def finish(self, outcome: str, detail: str = "") -> None:
        current = self.current or {}
        entry = {
            "id": current["id"],
            "commit": current["commit"],
            "outcome": outcome,
            "detail": detail[:700],
            "backup": current.get("backup"),
            "at": millis(),
        }
        self.log(f"{entry['id']}: {outcome} {detail}")
        self.state["history"] = [entry, *self.state.get("history", [])][:MAX_HISTORY]
        self.state.pop("inflight", None)
        self.current = None
        self.save()
        if outcome in ("failed", "cancelled", "rolled-back"):
            self.clear_up(current)

    def clear_up(self, ended: Json) -> None:
        """Leave no trace of a version that was not kept: its image is gigabytes, and
        the rollback tag has to be back on the version "rollback" would return to."""
        try:
            if ended.get("older"):
                self.docker("tag", ended["older"], ended["rollbackTag"])
            if ended.get("tag"):
                self.docker("image", "rm", ended["tag"])
        except FAILURES as error:
            self.log(f"clearing up: {error}")

    def answer(self) -> Json:
        """The app's latest word on the update in hand; a press of Cancel ends it here."""
        request = self.read_request() or {}
        if not self.current or request.get("id") != self.current["id"]:
            return {}
        if request.get("cancelled"):
            raise Cancelled
        return request

    def build(self, commit: str) -> tuple[str, str]:
        """Built under a tag of its own, so that the deployed tag moves only at the
        restart and a "compose up" run meanwhile starts what is already running."""
        tag = f"uf-update-{commit[:12]}"
        log = self.home / "build.log"
        deadline = time.time() + BUILD_SECONDS
        with log.open("w") as out:
            process = subprocess.Popen(
                self.compose_argv("--progress", "plain", "build", SERVICE),
                env=self.environment({"UF_IMAGE_TAG": tag}),
                cwd=self.src,
                stdout=out,
                stderr=subprocess.STDOUT,
            )
            try:
                while process.poll() is None:
                    self.answer()
                    if time.time() > deadline:
                        raise Refused("The build took longer than an hour and was stopped.")
                    self.write_status(force=False)
                    time.sleep(self.poll)
            finally:
                if process.poll() is None:
                    process.terminate()
                    process.wait(timeout=60)
        if process.returncode != 0:
            raise Refused(f"The build failed: {tail(log.read_text(errors='replace'))}")
        name = self.resolved(tag)["services"][SERVICE]["image"]
        self.current = {**(self.current or {}), "tag": name}
        return name, self.image_id(name)

    def start(self, name: str, image: str, resolved: Json) -> None:
        """Make the image the deployed one, recreate the container, wait for health."""
        self.docker("tag", name, resolved["services"][SERVICE]["image"])
        self.run(self.compose_argv("up", "-d", "--no-build", "--no-deps", SERVICE), cwd=self.src, timeout=300)
        self.wait_until_healthy(image)

    def wait_until_healthy(self, image: str) -> None:
        deadline = time.time() + self.config.get("healthSeconds", HEALTH_SECONDS)
        while time.time() < deadline:
            time.sleep(self.poll)
            container = self.container()
            # A container compose saw no reason to recreate is healthy and old.
            if container["Image"] != image:
                raise Refused("Docker kept the earlier container instead of starting this version.")
            state = container["State"]
            if state.get("Health", {}).get("Status") == "healthy":
                return
            if container["RestartCount"] >= 3 or state["Status"] in ("exited", "dead"):
                raise Refused(f"The app did not stay up: {self.app_log()}")
            self.write_status(force=False)
        raise Refused(f"The app was not healthy in time: {self.app_log()}")

    def app_log(self) -> str:
        argv = [self.config["docker"], "logs", "--tail", "8", self.config["container"]]
        result = subprocess.run(
            argv, timeout=30, env=self.environment(), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True
        )
        return tail(result.stdout) or "its log is empty."

    def wait_for_go(self) -> None:
        while not self.answer().get("go"):
            self.write_status(force=False)
            time.sleep(self.poll)

    def backup(self) -> str:
        out = self.docker(
            "exec", "-u", "0", "-w", "/app", self.config["container"],
            "/usr/local/bin/node", "/app/scripts/backup-db.mjs", "/backups", timeout=900,
        )  # fmt: skip
        found = re.search(r"usagefoundry-\d{8}T\d{6}Z\.db", out)
        if not found:
            raise Refused("The backup did not say which file it wrote, so nothing was restarted.")
        return found.group(0)

    def prepare(self, commit: str) -> Json:
        """Everything up to the restart. Any failure here leaves the app untouched."""
        container, resolved, fingerprint = self.check()
        if not COMMIT.fullmatch(commit) or commit != self.reading["target"]:
            raise Refused("GitHub has a newer commit than the one you confirmed. Look at it and press Update again.")
        if self.reading["blocked"]:
            raise Refused(self.reading["blocked"])
        if self.reading["approvals"]:
            raise Refused(f"Needs approval on the host: {'; '.join(self.reading['approvals'])}.")
        if self.reading["running"] == commit:
            raise Refused("This version is already running.")
        self.phase("building")
        name, image = self.build(commit)
        self.phase("ready")
        self.wait_for_go()
        if self.container()["Image"] != container["Image"]:
            raise Refused("The container was rebuilt while this update waited, so it was left alone.")
        self.phase("backing-up")
        # After the go, so that it holds everything the last work cycle wrote.
        self.current = {**(self.current or {}), "backup": self.backup()}
        return {
            "name": name,
            "image": image,
            "resolved": resolved,
            "fingerprint": fingerprint,
            "previous": {"image": container["Image"], "commit": self.reading["running"]},
        }

    def update(self, request: Json) -> None:
        commit = str(request.get("commit"))
        self.current = {"id": request["id"], "commit": commit, "startedAt": millis()}
        self.phase("checking")
        try:
            plan = self.prepare(commit)
            self.keep_rollback(plan)
        except Cancelled:
            self.finish("cancelled")
            return
        except FAILURES as error:
            self.finish("failed", str(error))
            return
        self.current = {**self.current, "image": plan["image"], "previous": plan["previous"]}
        self.phase("restarting")
        try:
            self.start(plan["name"], plan["image"], plan["resolved"])
        except FAILURES as error:
            self.back_out(str(error), plan["previous"])
            return
        self.state["approved"] = {"fingerprint": plan["fingerprint"]}
        self.installed()
        self.try_check()

    def installed(self, detail: str = "") -> None:
        ended = self.current or {}
        self.state["deployed"] = {"commit": ended["commit"], "image": ended["image"]}
        self.state["previous"] = ended["previous"]
        self.finish("done", detail)
        # The build tag only: the image under it is the deployed one by now.
        self.untag(ended["tag"])
        older = ended.get("older")
        if older and older not in (ended["image"], ended["previous"]["image"]):
            self.drop_untagged(older)

    def keep_rollback(self, plan: Json) -> None:
        """Tag the running image so that no prune takes it, and record what had the tag."""
        repository = plan["resolved"]["services"][SERVICE]["image"].rpartition(":")[0]
        name = f"{repository}:uf-rollback"
        try:
            older = self.image_id(name)
        except Refused:
            older = None
        self.current = {**(self.current or {}), "older": older, "rollbackTag": name}
        self.docker("tag", plan["previous"]["image"], name)

    def untag(self, name: str) -> None:
        try:
            self.docker("image", "rm", "--no-prune", name)
        except Refused as error:
            self.log(str(error))

    def drop_untagged(self, image: str) -> None:
        """Only an image nobody has named: "image rm" by id takes a lone tag with it."""
        try:
            if json.loads(self.docker("image", "inspect", image))[0].get("RepoTags"):
                return
            self.docker("image", "rm", image)
        except Refused as error:
            self.log(str(error))

    def back_out(self, why: str, previous: Json) -> None:
        self.phase("rolling-back", why[:300])
        try:
            self.go_back_to(previous)
        except FAILURES as error:
            self.finish("broken", f"{why} Going back failed too: {error}")
            return
        self.finish("rolled-back", why)

    def go_back_to(self, previous: Json) -> None:
        # A build made by hand has no commit to take a compose file from, so it
        # comes back under the one in the clone, which was approved for this host.
        if previous["commit"]:
            self.checkout(previous["commit"])
        self.start(previous["image"], previous["image"], self.resolved())

    def recover(self) -> bool:
        """Settle an update this process was in the middle of when it died.

        False is "not yet": after a host restart this runs before Docker does, and a
        daemon that is not there says nothing about the container."""
        inflight = self.state.get("inflight")
        if not inflight:
            return True
        try:
            self.docker("version", "--format", "{{.Server.Version}}", timeout=20)
        except (Refused, subprocess.TimeoutExpired):
            return False
        self.current = inflight
        previous = inflight.get("previous")
        try:
            running = self.container()["Image"]
        except Refused:
            # Removed and not yet created again, which is where a restart was cut off.
            running = None
        if not previous or running == previous["image"]:
            self.finish("failed", "The updater stopped during this update. The app was not changed.")
            return True
        why = "The updater stopped while restarting the app."
        if running == inflight["image"]:
            try:
                self.wait_until_healthy(running)
                self.installed("The updater was restarted while this version came up.")
                return True
            except FAILURES as error:
                why = str(error)
        self.back_out(why, previous)
        return True

    def roll_back(self) -> None:
        previous = self.state["previous"]
        self.go_back_to(previous)
        self.state["deployed"] = previous if previous["commit"] else None
        self.state["previous"] = None
        # The setup may have gone back with the code, so the approval does not hold.
        self.state["approved"] = {}
        self.save()

    def step(self) -> None:
        """One pass: take a new request if there is one, otherwise keep the reading fresh.

        All of it under the lock "approve" holds, taken before a request counts as
        handled: the clone and state.json are shared, and a request taken first and
        refused the lock would be one the operator pressed and nothing answered."""
        request = self.read_request()
        try:
            with self.lock("deploy.lock"):
                self.state = read_json(self.home / "state.json")
                if self.recover():
                    self.take(request)
        except Busy:
            self.write_status(force=False)

    def take(self, request: Json | None) -> None:
        checked = self.reading.get("checkedAt", 0)
        if request and request["id"] not in self.state.get("handled", []):
            self.state["handled"] = [*self.state.get("handled", []), request["id"]][-20:]
            self.save()
            if request.get("kind") == "update" and not request.get("cancelled"):
                self.update(request)
            else:
                self.try_check()
            self.write_status()
        elif millis() - checked > FETCH_SECONDS * 1000 or self.state.get("recheck", 0) > checked:
            self.try_check()
            self.write_status()
        else:
            self.write_status(force=False)


# -- commands ---------------------------------------------------------------


def command_run(args: argparse.Namespace) -> None:
    updater = Updater(args.home)
    with updater.lock("run.lock"):
        while True:
            try:
                updater.step()
            except Exception as error:
                if args.once:
                    raise
                # A loop that ends here is an app that can no longer be updated
                # and says only that the updater is gone, so it is logged and kept.
                updater.log(f"step failed: {error!r}")
            if args.once:
                return
            time.sleep(updater.poll)


def confirm(question: str) -> bool:
    if not sys.stdin.isatty():
        raise Refused("This asks a question, so it needs a terminal.")
    return input(f"{question} [y/N] ").strip().lower() in ("y", "yes")


def describe(updater: Updater, resolved: Json) -> Iterator[str]:
    """What an approval is for, as lines."""
    reading = updater.reading
    head = reading["commits"][0] if reading["commits"] else {"date": "", "subject": ""}
    yield f"On GitHub: {reading['target'][:12]}  {head['date']}  {head['subject']}"
    if reading["running"]:
        files = ("docker-compose.yml", "uf-seccomp.json")
        span = (reading["running"], reading["target"])
        yield f"Running:   {reading['running'][:12]}\n"
        yield updater.git("diff", "--no-ext-diff", "--no-textconv", *span, "--", *files) or "(no diff in those files)"
    else:
        yield f"Running:   a build made on this machine on {reading['runningBuiltAt']}."
        yield f"\nThe updater cannot tell which commit that is. Whatever is not on GitHub's {reading['branch']}"
        yield "is NOT in the update. Compare the two dates, and push first if the running build is ahead."
        yield f"The whole setup: {updater.src / 'docker-compose.yml'}"
    service = resolved["services"][SERVICE]
    yield "\nThe container would get:"
    for volume in service.get("volumes") or []:
        mode = " (read-only)" if volume.get("read_only") else ""
        yield f"  mount  {volume.get('source')} -> {volume['target']}{mode}"
    for port in service.get("ports") or []:
        yield f"  port   {port.get('host_ip', '0.0.0.0')}:{port.get('published')} -> {port['target']}"
    for key in ("privileged", "cap_add", "security_opt", "devices", "network_mode", "pid", "ipc"):
        if service.get(key):
            yield f"  {key}  {service[key]}"
    for reason in reading["approvals"]:
        yield f"\nNeeds approval because {reason}."


def command_approve(args: argparse.Namespace) -> None:
    updater = Updater(args.home)
    with updater.lock("deploy.lock"):
        container, resolved, fingerprint = updater.check()
        if updater.reading["blocked"]:
            raise Refused(updater.reading["blocked"])
        if not updater.reading["approvals"]:
            print(f"Nothing needs approving. {updater.reading['target'][:12]} can be installed from the app.")
            return
        print("\n".join(describe(updater, resolved)))
        if not confirm("\nAllow the app to install this?"):
            print("Not approved.")
            return
        updater.state["approved"] = {"fingerprint": fingerprint, "image": container["Image"]}
        updater.state["recheck"] = millis() + 1
        updater.save()
        print("Approved. Press Update in the app.")


def command_rollback(args: argparse.Namespace) -> None:
    updater = Updater(args.home)
    with updater.lock("deploy.lock"):
        if not updater.state.get("previous"):
            raise Refused("There is no earlier version to go back to.")
        warning = "Runs in progress are stopped, and the database stays as it is now."
        if confirm(f"Restart into the version before the last update? {warning}"):
            updater.roll_back()
            print("Rolled back.")


def command_status(args: argparse.Namespace) -> None:
    updater = Updater(args.home)
    with updater.lock("deploy.lock"):
        updater.try_check()
    print(json.dumps({**updater.reading, "history": updater.state.get("history", [])}, indent=1))


def find(name: str) -> str:
    path = shutil.which(name)
    if not path:
        raise Refused(f"{name} is not on this shell's PATH.")
    return path


def settings_folder(args: argparse.Namespace, container: Json) -> Path:
    """Where the operator keeps .env. After an update the container's own compose
    files are the updater's, so a second install reads where the first one did."""
    folder = Path(container["Config"]["Labels"]["com.docker.compose.project.working_dir"])
    if overlaps(folder, args.home):
        folder = read_json(args.home / "config.json").get("settings")
    if args.settings or folder:
        return Path(args.settings or folder)
    raise Refused("Name the folder holding your .env with --settings.")


def saved_env(folder: Path, container: Json) -> str:
    env = (folder / ".env").read_text()
    mounts = mount_sources(container)
    # These two default to directories beside the compose file, and the clone is
    # not the directory the running container took them from.
    for key, target in (("UF_BACKUP_DIR", "/backups"), ("UF_STACKS_DIR", "/etc/uf-stacks")):
        if target in mounts and not re.search(rf"^\s*{key}=.+", env, re.MULTILINE):
            env += f"\n{key}='{mounts[target]}'\n"
    return env


def start_at_login(script: Path, home: Path) -> None:
    agent = Path.home() / "Library/LaunchAgents" / f"{LABEL}.plist"
    agent.parent.mkdir(parents=True, exist_ok=True)
    log = str(home / "updater.log")
    with agent.open("wb") as out:
        plistlib.dump(
            {
                "Label": LABEL,
                "RunAtLoad": True,
                "KeepAlive": True,
                "ThrottleInterval": 30,
                # -I: nothing in the folder or the environment may replace a module.
                "ProgramArguments": ["/usr/bin/python3", "-I", str(script), "--home", str(home), "run"],
                "StandardOutPath": log,
                "StandardErrorPath": log,
            },
            out,
        )
    domain = f"gui/{os.getuid()}"
    subprocess.run(["/bin/launchctl", "bootout", f"{domain}/{LABEL}"], stderr=subprocess.DEVNULL)
    # bootout answers before the job has gone, and bootstrap refuses one still there.
    time.sleep(2)
    subprocess.run(["/bin/launchctl", "bootstrap", domain, str(agent)], check=True)


def command_install(args: argparse.Namespace) -> None:
    docker, git = find("docker"), find("git")
    inspected = subprocess.run([docker, "inspect", args.container], check=True, capture_output=True, text=True)
    container = json.loads(inspected.stdout)[0]
    labels = container["Config"]["Labels"]
    for mount in container["Mounts"]:
        if mount["Type"] == "bind" and overlaps(args.home, Path(mount["Source"])):
            raise Refused(f"{args.home} overlaps {mount['Source']}, which the container mounts: an agent could edit it.")
    folder = settings_folder(args, container)
    remote = args.remote or subprocess.run(
        [git, "-C", str(folder), "remote", "get-url", "origin"], check=True, capture_output=True, text=True
    ).stdout.strip()
    if not GITHUB.fullmatch(remote):
        raise Refused(f"{remote} is not an https://github.com/ address.")
    # Only the file compose merges by itself. One passed with -f by hand is not
    # in the folder's own answer, so it is named rather than guessed at.
    overrides = [file for file in [folder / "docker-compose.override.yml"] if file.exists()]
    used = labels["com.docker.compose.project.config_files"].split(",")[1:]
    others = [file for file in used if Path(file) not in overrides and not overlaps(Path(file), args.home)]
    if others:
        raise Refused(f"The container also uses {', '.join(others)}, which the updater does not carry over.")
    print(f"Updates come from: {remote}, branch {args.branch}")
    print(f"Settings come from: {folder}")
    print(f"Installed in:       {args.home}")
    print("Whoever can push to that branch decides what the app runs.")
    if not confirm("Install the updater?"):
        return
    args.home.mkdir(mode=0o700, exist_ok=True)
    args.home.chmod(0o700)
    write_private(args.home / "env", saved_env(folder, container))
    for file in overrides:
        write_private(args.home / file.name, file.read_text())
    folders = [str(Path(docker).parent), str(Path(git).parent)]
    config = {
        "remote": remote,
        "branch": args.branch,
        "container": args.container,
        "settings": str(folder),
        "project": labels["com.docker.compose.project"],
        "overrides": [file.name for file in overrides],
        "docker": docker,
        "git": git,
        "path": ":".join(dict.fromkeys([*folders, "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"])),
    }
    write_private(args.home / "config.json", json.dumps(config, indent=1))
    script = args.home / "uf_updater.py"
    if Path(__file__).resolve() != script.resolve():
        write_private(script, Path(__file__).read_text())
    src = args.home / "src"
    if src.is_dir():
        subprocess.run([git, "-C", str(src), "remote", "set-url", "origin", remote], check=True)
    else:
        subprocess.run([git, "clone", "--no-tags", "--branch", args.branch, remote, str(src)], check=True)
    if sys.platform == "darwin":
        start_at_login(script, args.home)
        print("Installed and running. Open Settings > Updates in the app.")
    else:
        command = f"/usr/bin/python3 -I {script} --home {args.home} run"
        print(f"Installed. Have your service manager keep this running as you:\n  {command}")
    print(f"The first update needs approving here:\n  python3 {script} approve")


def command_uninstall(args: argparse.Namespace) -> None:
    if sys.platform == "darwin":
        subprocess.run(["/bin/launchctl", "bootout", f"gui/{os.getuid()}/{LABEL}"], stderr=subprocess.DEVNULL)
        (Path.home() / "Library/LaunchAgents" / f"{LABEL}.plist").unlink(missing_ok=True)
    print(f"Stopped. {args.home} still holds the saved settings and the clone; delete it when you no longer want them.")


def main() -> None:
    parser = argparse.ArgumentParser(description="Update UsageFoundry from GitHub.")
    parser.add_argument("--home", type=Path, default=default_home())
    commands = parser.add_subparsers(dest="command", required=True)
    install = commands.add_parser("install", help="set the updater up from the running container")
    install.add_argument("--container", default="usagefoundry")
    install.add_argument("--branch", default="main")
    install.add_argument("--remote", help="the https://github.com/ address; the checkout's origin by default")
    install.add_argument("--settings", help="the folder holding your .env")
    install.set_defaults(call=command_install)
    run = commands.add_parser("run", help="watch for updates (what launchd runs)")
    run.add_argument("--once", action="store_true")
    run.set_defaults(call=command_run)
    for name, call, text in (
        ("approve", command_approve, "allow the waiting update on this host"),
        ("rollback", command_rollback, "go back to the version before the last update"),
        ("status", command_status, "read GitHub and the container and print both"),
        ("uninstall", command_uninstall, "stop the updater"),
    ):
        commands.add_parser(name, help=text).set_defaults(call=call)
    args = parser.parse_args()
    args.home = args.home.expanduser().absolute()
    try:
        args.call(args)
    except UpdaterError as error:
        sys.exit(f"uf-updater: {error}")


if __name__ == "__main__":
    main()
