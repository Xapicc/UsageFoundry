#!/usr/bin/env python3
"""Benchmark UsageFoundry's local-model runs end to end, and read what Splash did.

Measures a suite of graded tasks as real local runs through a running
UsageFoundry container, so a change to either side (this app's cycle setup, or
the local server) is measured the way an operator meets it: wall clock for the
batch, each run's time, whether its branch passes hidden checks, and from the
local server's log how much of the prompt was prefilled rather than read from
cache.

  bench.py seed mini DIR                 # the eight small tasks, as a git repo
  bench.py seed winnow SRC DIR           # four bugs in a one-commit winnow snapshot
  bench.py run SUITE FOLDER OUT.json [--splash-log LOG] [--provider claude] [--model ID]
  bench.py tokens RESULT.json              # output tokens and model requests per run, from its transcripts
  bench.py grade SUITE REPO RESULT.json  # hidden checks per branch
  bench.py splash LOG [--since BYTES]    # TTFT, prefill and tool-list changes

`run` needs UF_AUTH_TOKEN and reads run rows through `docker exec usagefoundry
sqlite3`; FOLDER is the repository as the container sees it
(/workspace/<name>). Put proxy.py between the container and the server to
record request bodies, and replay.py to time one recorded tool search at a long
context. The hidden checks stay out of the seeded repository, so a run cannot
read the answers.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

import tasks

UF_URL = os.environ.get("UF_URL", "http://localhost:3000")
CONTAINER = os.environ.get("UF_CONTAINER", "usagefoundry")
DB = "/data/usagefoundry.db"

CHECK_RUNNER = """
import json, sys
sys.path[:0] = [sys.argv[1], sys.argv[1] + "/src"]
results = {"pass": 0, "fail": []}
def CHECK(ok, label):
    if ok:
        results["pass"] += 1
    else:
        results["fail"].append(repr(label)[:160])
try:
    exec(open(sys.argv[2]).read(), {"CHECK": CHECK})
except Exception as error:
    results["fail"].append("crash: " + repr(error)[:200])
print(json.dumps(results))
"""

DONE = re.compile(
    r"^(\S+) Done · request (\d+) · input ([\d,]+) · cached ([\d,]+).*?output ([\d,]+)"
    r"(?: · tools (\d+)·(\w+))? · TTFT ([\d.]+)s · ([\d.]+) tok/s"
)


def git(repo: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(repo), *args], check=True, capture_output=True, text=True
    ).stdout


def commit_all(repo: Path, message: str) -> None:
    git(repo, "add", "-A")
    git(repo, "-c", "user.name=bench", "-c", "user.email=bench@localhost", "commit", "-q", "-m", message)


def seed_mini(target: Path) -> None:
    for name, text in tasks.MINI_FILES.items():
        path = target / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
    git(target, "init", "-q", "-b", "main")
    commit_all(target, "Seed the local-model benchmark library")


def seed_winnow(source: Path, target: Path) -> None:
    git(Path.cwd(), "clone", "-q", str(source), str(target))
    for name, (relative, original, seeded) in tasks.WINNOW_MUTATIONS.items():
        path = target / relative
        text = path.read_text()
        if text.count(original) != 1:
            raise SystemExit(f"winnow task {name}: {relative} no longer holds its seed point once")
        path.write_text(text.replace(original, seeded))
    # One orphan commit, so no run can read the seeding out of the history.
    git(target, "checkout", "-q", "--orphan", "snapshot")
    commit_all(target, "winnow snapshot")
    for branch in git(target, "for-each-ref", "--format=%(refname:short)", "refs/heads").split():
        if branch != "snapshot":
            git(target, "branch", "-D", "-q", branch)
    git(target, "branch", "-m", "snapshot", "main")
    git(target, "remote", "remove", "origin")
    git(target, "reflog", "expire", "--expire=now", "--all")
    git(target, "gc", "-q", "--prune=now")


def suite(name: str) -> tuple[dict, dict]:
    if name == "mini":
        return tasks.MINI_TASKS, tasks.MINI_HIDDEN
    if name == "winnow":
        return tasks.WINNOW_TASKS, tasks.WINNOW_HIDDEN
    raise SystemExit(f"unknown suite {name!r}: mini or winnow")


def api(method: str, path: str, body: dict | None = None) -> dict:
    token = os.environ.get("UF_AUTH_TOKEN")
    if not token:
        raise SystemExit("UF_AUTH_TOKEN is not set")
    request = urllib.request.Request(
        UF_URL + path,
        data=None if body is None else json.dumps(body).encode(),
        method=method,
        headers={"Authorization": f"Bearer {token}", "content-type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=60) as response:
        return json.load(response)


def run_rows(ids: list[str]) -> list[dict]:
    quoted = ",".join(f"'{run_id}'" for run_id in ids if re.fullmatch(r"[0-9a-f-]{36}", run_id))
    query = (
        "select id, status, iterations, started_at, finished_at, worktree_branch, spent_tokens "
        f"from runs where id in ({quoted});"
    )
    out = subprocess.run(
        ["docker", "exec", CONTAINER, "sqlite3", "-json", DB, query],
        check=True, capture_output=True, text=True,
    ).stdout
    return json.loads(out or "[]")


def run_suite(
    name: str, folder: str, out: Path, splash_log: Path | None, minutes: int, provider: str, model: str | None
) -> None:
    prompts, _ = suite(name)
    start_bytes = splash_log.stat().st_size if splash_log else None
    ids = {}
    for task, prompt in prompts.items():
        created = api("POST", "/api/runs", {
            "folder": folder, "prompt": prompt, "provider": provider, "isolate": True,
            **({"model": model} if model else {}),
            "budget": {"maxIterations": 2, "maxDurationMinutes": minutes,
                       "enforcement": "between-cycles", "continueAfterDone": False},
        })
        ids[task] = created["run"]["id"]
    while True:
        rows = run_rows(list(ids.values()))
        if rows and all(row["finished_at"] for row in rows):
            break
        time.sleep(15)
    by_id = {row["id"]: row for row in rows}
    runs = {task: by_id[run_id] for task, run_id in ids.items()}
    started = min(row["started_at"] for row in rows)
    finished = max(row["finished_at"] for row in rows)
    result = {
        "suite": name, "folder": folder, "provider": provider, "model": model,
        "makespan_s": (finished - started) / 1000,
        "run_seconds": sum((r["finished_at"] - r["started_at"]) / 1000 for r in rows),
        "runs": runs, "splash_log": str(splash_log) if splash_log else None,
        "splash_since": start_bytes,
    }
    if splash_log:
        result["splash"] = splash_summary(splash_log, start_bytes or 0)
    out.write_text(json.dumps(result, indent=1))
    print(json.dumps({k: v for k, v in result.items() if k != "runs"}, indent=1))


WINNOW_SUITE = (
    "uv run --frozen pytest -q -rf -p no:warnings "
    # Flaky on this machine at any commit: a pid-file race under load.
    "--deselect tests/test_guard_hardening.py::TestG4_PidfileWriteIsAtomic"
)


def failing_tests(checkout: Path) -> set[str]:
    """The tests winnow's own suite fails in `checkout`, run in the container
    that has its toolchain (the checkout must sit under its /workspace mount)."""
    command = f"cd /workspace/{checkout.name} && timeout 900 {WINNOW_SUITE} 2>&1"
    out = subprocess.run(["docker", "exec", "-u", "node", CONTAINER, "sh", "-c", command],
                         capture_output=True, text=True).stdout
    if not re.search(r"\d+ passed", out):
        raise RuntimeError(f"winnow's suite did not run in {checkout}: {out[-500:]}")
    return set(re.findall(r"^FAILED (\S+)", out, re.MULTILINE))


def grade(name: str, repo: Path, result_path: Path, python: str) -> None:
    _, hidden = suite(name)
    result = json.loads(result_path.read_text())
    grades = {}
    # Every branch holds every task's seeded bug and fixes its own, so the
    # others' tests still fail on it: a branch is held to failing nothing the
    # seed does not.
    seed_failures = failing_tests(repo) if name == "winnow" else set()
    scratch = Path(tempfile.mkdtemp(prefix="local-bench-"))
    runner = scratch / "runner.py"
    runner.write_text(CHECK_RUNNER)
    for task, row in result["runs"].items():
        checkout = repo.parent / f"{repo.name}-grade-{task}"
        subprocess.run(["rm", "-rf", str(checkout)], check=True)
        git(repo, "worktree", "add", "-q", "--detach", str(checkout), row["worktree_branch"])
        try:
            check = scratch / f"{task}.py"
            check.write_text(hidden[task])
            out = subprocess.run([python, str(runner), str(checkout), str(check)],
                                 capture_output=True, text=True, cwd=checkout).stdout
            graded = json.loads(out)
            entry = {"hidden_ok": not graded["fail"], "fails": graded["fail"][:3]}
            if name == "winnow":
                new_failures = failing_tests(checkout) - seed_failures
                entry["new_failures"] = sorted(new_failures)[:5]
                entry["suite_ok"] = not new_failures
            grades[task] = entry
        finally:
            git(repo, "worktree", "remove", "--force", str(checkout))
    result["grades"] = grades
    result_path.write_text(json.dumps(result, indent=1))
    print(json.dumps(grades, indent=1))


# Where the container keeps each kind of cycle's transcripts: a local cycle's are kept out of the meters'.
TRANSCRIPT_ROOTS = ("/home/node/.claude/projects", "/home/node/.claude-local/projects")


def transcript_usage(session_id: str) -> dict:
    """Output tokens and model requests of one session, its sub-agents' included, read from the transcripts
    the CLI wrote: each assistant message once, by its id, since the CLI writes one line per content block."""
    if not re.fullmatch(r"[0-9a-f-]{36}", session_id):
        raise ValueError(f"not a session id: {session_id!r}")
    listing = subprocess.run(
        ["docker", "exec", CONTAINER, "find", *TRANSCRIPT_ROOTS, "-path", f"*{session_id}*", "-name", "*.jsonl"],
        capture_output=True, text=True,
    ).stdout.split()
    messages: dict[str, int] = {}
    for path in listing:
        text = subprocess.run(["docker", "exec", CONTAINER, "cat", path], capture_output=True, text=True).stdout
        for line in text.splitlines():
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                continue
            message = entry.get("message") if entry.get("type") == "assistant" else None
            if not isinstance(message, dict) or not message.get("id"):
                continue
            tokens = (message.get("usage") or {}).get("output_tokens") or 0
            messages[message["id"]] = max(messages.get(message["id"], 0), tokens)
    return {"files": len(listing), "requests": len(messages), "output_tokens": sum(messages.values())}


def tokens(result_path: Path) -> None:
    result = json.loads(result_path.read_text())
    ids = [row["id"] for row in result["runs"].values()]
    query = f"select id, session_id from runs where id in ({','.join(repr(i) for i in ids)});"
    out = subprocess.run(["docker", "exec", CONTAINER, "sqlite3", "-json", DB, query],
                         check=True, capture_output=True, text=True).stdout
    sessions = {row["id"]: row["session_id"] for row in json.loads(out or "[]")}
    usage = {}
    for task, row in result["runs"].items():
        seconds = (row["finished_at"] - row["started_at"]) / 1000
        session = sessions.get(row["id"])
        counted = transcript_usage(session) if session else {"requests": 0, "output_tokens": 0}
        usage[task] = {"seconds": seconds, **counted}
    result["usage"] = usage
    result_path.write_text(json.dumps(result, indent=1))
    print(json.dumps(usage, indent=1))


def splash_summary(log: Path, since: int = 0) -> dict:
    with log.open("rb") as handle:
        handle.seek(since)
        text = handle.read().decode("utf-8", "replace")
    rows = []
    for line in text.splitlines():
        match = DONE.match(line)
        if match:
            rows.append({
                "input": int(match[3].replace(",", "")), "cached": int(match[4].replace(",", "")),
                "output": int(match[5].replace(",", "")), "tools": f"{match[6]}·{match[7]}",
                "ttft": float(match[8]), "tok_s": float(match[9]),
            })
    return {
        "requests": len(rows),
        "ttft_s": round(sum(r["ttft"] for r in rows), 1),
        "decode_s": round(sum(r["output"] / r["tok_s"] for r in rows if r["tok_s"]), 1),
        "output_tokens": sum(r["output"] for r in rows),
        "prefilled_tokens": sum(r["input"] - r["cached"] for r in rows),
        # Distinct tool lists at the prompt's head: one per agent setup when
        # nothing joins it mid-conversation. Concurrent runs interleave in the
        # log, so changes between consecutive lines would count each switch.
        "tool_lists": sorted({r["tools"] for r in rows}),
        "worst_ttft": sorted((r["ttft"], r["input"], r["cached"]) for r in rows)[-5:],
    }


def main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    seed = sub.add_parser("seed")
    seed.add_argument("suite", choices=["mini", "winnow"])
    seed.add_argument("paths", nargs="+", type=Path)
    run = sub.add_parser("run")
    run.add_argument("suite")
    run.add_argument("folder")
    run.add_argument("out", type=Path)
    run.add_argument("--splash-log", type=Path)
    run.add_argument("--minutes", type=int, default=45)
    run.add_argument("--provider", choices=["local", "claude"], default="local")
    run.add_argument("--model")
    usage = sub.add_parser("tokens")
    usage.add_argument("result", type=Path)
    graded = sub.add_parser("grade")
    graded.add_argument("suite")
    graded.add_argument("repo", type=Path)
    graded.add_argument("result", type=Path)
    graded.add_argument("--python", default=sys.executable)
    splash = sub.add_parser("splash")
    splash.add_argument("log", type=Path)
    splash.add_argument("--since", type=int, default=0)
    args = parser.parse_args(argv)
    if args.command == "seed":
        if args.suite == "mini":
            seed_mini(*args.paths)
        else:
            seed_winnow(*args.paths)
    elif args.command == "run":
        run_suite(args.suite, args.folder, args.out, args.splash_log, args.minutes, args.provider, args.model)
    elif args.command == "tokens":
        tokens(args.result)
    elif args.command == "grade":
        grade(args.suite, args.repo, args.result, args.python)
    else:
        print(json.dumps(splash_summary(args.log, args.since), indent=1))


if __name__ == "__main__":
    main(sys.argv[1:])
