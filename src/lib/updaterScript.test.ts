import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

/**
 * `scripts/updater/uf_updater.py` against a real git remote and a stand-in docker.
 *
 * It is the one program here with the Docker daemon in reach, and everything it
 * must refuse looks like an ordinary update: a setup nobody approved, a commit
 * the operator was not shown, a branch that went backwards, a saved setting that
 * would undo an edit. The stand-in keeps the container in a JSON file and records
 * what it was asked to do, so "refused" is asserted as nothing having been
 * tagged, built or started rather than as a message.
 */

function repoRoot(): string {
  let dir = __dirname;
  while (!fs.existsSync(path.join(dir, "package.json"))) dir = path.dirname(dir);
  return dir;
}

const SCRIPT = path.join(repoRoot(), "scripts/updater/uf_updater.py");
const ID = "0123456789abcdef";
const python = spawnSync("python3", ["--version"]).status === 0;

const DOCKER = `#!/usr/bin/env python3
import json, os, sys, hashlib
W = os.environ["HOME"]
def load(): return json.load(open(W + "/world.json"))
def store(w): json.dump(w, open(W + "/world.json", "w"))
a = sys.argv[1:]
w = load()
open(W + "/calls", "a").write(" ".join(a) + "\\n")
if w.get("daemonDown"): sys.exit("Cannot connect to the Docker daemon")
if a[0] == "compose":
    cmd = a[a.index("-f") + 2:]
    src = a[a.index("--project-directory") + 1]
    tag = os.environ.get("UF_IMAGE_TAG", "latest")
    compose = open(src + "/docker-compose.yml").read()
    if cmd[0] == "config":
        s = json.loads(compose); s["services"]["usagefoundry"]["image"] = "usagefoundry:" + tag
        print(json.dumps(s))
    elif "build" in cmd:
        if w.get("buildFails"): print("boom"); sys.exit(1)
        w["images"]["usagefoundry:" + tag] = "sha256:" + hashlib.sha256(open(src + "/app").read().encode()).hexdigest(); store(w)
    elif cmd[0] == "up":
        i = w["images"]["usagefoundry:latest"]
        w["container"]["Image"] = i
        w["container"]["State"] = {"Status": "running", "Health": {"Status": "unhealthy" if i in w["sick"] else "healthy"}}
        w["container"]["RestartCount"] = 3 if i in w["sick"] else 0
        store(w)
elif a[0] == "inspect":
    if w.get("healthyAfter"):
        w["healthyAfter"] -= 1
        if not w["healthyAfter"]: w["container"]["State"]["Health"]["Status"] = "healthy"
        store(w)
    print(json.dumps([w["container"]]))
elif a[0] == "version": print("1")
elif a[:2] == ["image", "inspect"]:
    name = a[-1]; i = w["images"].get(name, name if name.startswith("sha256:") else None)
    if not i: sys.exit("no such image")
    if "--format" in a: print(i if "Id" in a[3] else "2026-01-01T00:00:00Z")
    else: print(json.dumps([{"RepoTags": [n for n, v in w["images"].items() if v == i]}]))
elif a[0] == "tag": w["images"][a[2]] = w["images"].get(a[1], a[1]); store(w)
elif a[:2] == ["image", "rm"]: w["images"].pop(a[-1], None); store(w)
elif a[0] == "exec":
    last = a[-1]
    if "backup-db" in " ".join(a):
        if w.get("backupFails"): sys.exit("no space")
        print("wrote /backups/usagefoundry-20260101T000000Z.db")
    elif "status.json" in last: open(W + "/status.json", "w").write(sys.stdin.read())
    elif os.path.exists(W + "/request.json"): print(open(W + "/request.json").read())
`;

describe("the host updater", { skip: python ? false : "python3 is not installed" }, () => {
  let root: string;
  let home: string;
  let origin: string;
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", origin, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
      encoding: "utf8",
    }).trim();
  const read = (name: string) => JSON.parse(fs.readFileSync(path.join(root, name), "utf8"));
  const put = (name: string, value: unknown) => fs.writeFileSync(path.join(root, name), JSON.stringify(value));
  const world = (change: (w: Record<string, unknown>) => void) => {
    const w = read("world.json");
    change(w);
    put("world.json", w);
  };
  const calls = () => {
    const file = path.join(root, "calls");
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  };

  function compose(extra: Record<string, unknown> = {}): string {
    return JSON.stringify({
      services: {
        usagefoundry: {
          environment: { UF_AGENT_UID: "1000", TOKEN: "a$$b" },
          volumes: [{ type: "bind", source: "/work", target: "/workspace" }],
          ports: [{ target: 3000, published: "3000", host_ip: "127.0.0.1" }],
          ...extra,
        },
      },
    });
  }

  function commit(files: Record<string, string>): string {
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(origin, name)), { recursive: true });
      fs.writeFileSync(path.join(origin, name), content);
    }
    git("add", "-A");
    git("commit", "-qm", "change");
    return git("rev-parse", "HEAD");
  }

  function updater(...args: string[]): string {
    const result = spawnSync("python3", ["-I", SCRIPT, "--home", home, ...args], {
      encoding: "utf8",
      env: { ...process.env, HOME: root, PYTHONDONTWRITEBYTECODE: "1" },
      timeout: 60_000,
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }

  /** Make the running container a known, approved version, as an earlier update leaves it. */
  function deployed(commitId: string): void {
    fs.writeFileSync(path.join(home, "state.json"), JSON.stringify({ deployed: { commit: commitId, image: "sha256:old" } }));
    // No pass of the updater first: one over this state changes nothing in
    // state.json (measured), and the probe below makes its own reading.
    const probe =
      "import sys,runpy,pathlib;m=runpy.run_path(sys.argv[1]);u=m['Updater'](pathlib.Path(sys.argv[2]));" +
      "_,r,f=u.check();u.state['approved']={'fingerprint':f};u.save()";
    execFileSync("python3", ["-c", probe, SCRIPT, home], { env: { ...process.env, HOME: root } });
  }

  function ask(commitId: string, over: Record<string, unknown> = {}) {
    put("request.json", { id: ID, kind: "update", commit: commitId, go: true, ...over });
    fs.rmSync(path.join(root, "calls"), { force: true });
    updater("run", "--once");
    return read("status.json").history[0] as { outcome: string; detail: string; backup: string | null };
  }

  const image = () => (read("world.json").container as { Image: string }).Image;
  const untouched = () => {
    assert.equal(image(), "sha256:old");
    assert.doesNotMatch(calls(), / up -d/);
  };

  let first: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-updater-")));
    home = path.join(root, "home");
    origin = path.join(root, "origin");
    fs.mkdirSync(home);
    fs.mkdirSync(origin);
    execFileSync("git", ["init", "-q", "-b", "main", origin]);
    first = commit({ "docker-compose.yml": compose(), "src/lib/updates.ts": "x", app: "1" });
    execFileSync("git", ["clone", "-q", origin, path.join(home, "src")], { stdio: "ignore" });
    fs.writeFileSync(path.join(root, "docker"), DOCKER, { mode: 0o755 });
    fs.writeFileSync(path.join(home, "env"), "UF_AGENT_UID=1000\nTOKEN=secret\n");
    const which = (name: string) => execFileSync("/bin/sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim();
    fs.writeFileSync(
      path.join(home, "config.json"),
      JSON.stringify({
        remote: origin, branch: "main", container: "usagefoundry", settings: root, project: "usagefoundry",
        overrides: [], docker: path.join(root, "docker"), git: which("git"),
        path: `${path.dirname(which("python3"))}:${process.env.PATH}`, pollSeconds: 0.01, healthSeconds: 5,
      }),
    );
    put("world.json", {
      images: { "usagefoundry:latest": "sha256:old" },
      sick: [],
      container: {
        Image: "sha256:old",
        Config: { Env: ["UF_AGENT_UID=1000", "TOKEN=a$b"] },
        Mounts: [{ Type: "bind", Source: "/work", Destination: "/workspace" }],
        HostConfig: { PortBindings: { "3000/tcp": [{ HostIp: "127.0.0.1", HostPort: "3000" }] } },
        State: { Status: "running", Health: { Status: "healthy" } },
        RestartCount: 0,
      },
    });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("installs the confirmed commit, backs up first and keeps the old image", () => {
    deployed(first);
    const next = commit({ app: "2" });
    const entry = ask(next);
    assert.equal(entry.outcome, "done", entry.detail);
    assert.equal(entry.backup, "usagefoundry-20260101T000000Z.db");
    assert.notEqual(image(), "sha256:old");
    assert.equal(read("world.json").images["usagefoundry:uf-rollback"], "sha256:old");
    assert.ok(calls().indexOf("backup-db") < calls().indexOf(" up -d"), "the backup came after the restart");
    assert.equal(read("status.json").running, next);
  });

  it("handles a request once", () => {
    deployed(first);
    ask(commit({ app: "2" }));
    fs.rmSync(path.join(root, "calls"), { force: true });
    updater("run", "--once");
    assert.doesNotMatch(calls(), /build| up -d/);
  });

  it("refuses a build made by hand until it is approved on the host", () => {
    const next = commit({ app: "2" });
    const entry = ask(next);
    assert.equal(entry.outcome, "failed");
    assert.match(entry.detail, /Needs approval/);
    assert.doesNotMatch(calls(), / build/);
    untouched();
  });

  for (const [what, files] of [
    ["a new mount", { "docker-compose.yml": compose({ volumes: [{ type: "bind", source: "/", target: "/host" }] }) }],
    ["a privileged container", { "docker-compose.yml": compose({ privileged: true }) }],
    ["a variable", { "docker-compose.yml": compose({ environment: { UF_AGENT_UID: "1000", KEY: "from a host file" } }) }],
  ] as const) {
    it(`refuses ${what} the host has not approved, before anything is built`, () => {
      deployed(first);
      const entry = ask(commit(files));
      assert.equal(entry.outcome, "failed");
      assert.doesNotMatch(calls(), / build/);
      untouched();
    });
  }

  it("refuses a changed seccomp profile under an unchanged compose file", () => {
    first = commit({ "docker-compose.yml": compose({ security_opt: ["seccomp=./p.json"] }), "p.json": "{}" });
    deployed(first);
    const entry = ask(commit({ "p.json": '{"defaultAction":"SCMP_ACT_ALLOW"}' }));
    assert.match(entry.detail, /Needs approval/);
    untouched();
  });

  it("refuses a commit other than the branch's newest", () => {
    deployed(first);
    const shown = commit({ app: "2" });
    commit({ app: "3" });
    const entry = ask(shown);
    assert.match(entry.detail, /newer commit/);
    untouched();
  });

  it("refuses a branch that no longer contains the running commit", () => {
    const newer = commit({ app: "2" });
    deployed(newer);
    git("reset", "-q", "--hard", first);
    const entry = ask(first);
    assert.match(entry.detail, /does not contain the running commit/);
    untouched();
  });

  it("refuses a version from before the updater", () => {
    deployed(first);
    git("rm", "-q", "src/lib/updates.ts");
    const entry = ask(commit({ app: "2" }));
    assert.match(entry.detail, /does not have the updater yet/);
    untouched();
  });

  it("refuses when a setting was changed since the install, and names it without its value", () => {
    deployed(first);
    world((w) => {
      (w.container as { Config: { Env: string[] } }).Config.Env = ["UF_AGENT_UID=1000", "TOKEN=edited"];
    });
    const entry = ask(commit({ app: "2" }));
    assert.match(entry.detail, /\(TOKEN\)/);
    assert.doesNotMatch(entry.detail, /edited|a\$b/);
    untouched();
  });

  it("refuses when the agents share the server's uid", () => {
    deployed(first);
    world((w) => {
      (w.container as { Config: { Env: string[] } }).Config.Env = ["UF_AGENT_UID=", "TOKEN=a$b"];
    });
    assert.match(ask(commit({ app: "2" })).detail, /forge/);
    untouched();
  });

  it("restarts nothing when the build or the backup fails", () => {
    deployed(first);
    world((w) => void (w.buildFails = true));
    assert.match(ask(commit({ app: "2" })).detail, /build failed/);
    untouched();
    world((w) => {
      w.buildFails = false;
      w.backupFails = true;
    });
    assert.match(ask(commit({ app: "3" }), { id: "1".repeat(16) }).detail, /no space/);
    untouched();
  });

  it("stops at a cancel", () => {
    deployed(first);
    const next = commit({ app: "2" });
    // Cancelled before the updater took it: handled, and nothing recorded.
    put("request.json", { id: ID, kind: "update", commit: next, cancelled: true });
    updater("run", "--once");
    untouched();
  });

  it("puts the old version back when the new one does not stay up", () => {
    deployed(first);
    const next = commit({ app: "bad" });
    world((w) => void (w.sick = [`sha256:${createHash("sha256").update("bad").digest("hex")}`]));
    const entry = ask(next);
    assert.equal(entry.outcome, "rolled-back", entry.detail);
    assert.equal(image(), "sha256:old");
    const images = read("world.json").images as Record<string, string>;
    assert.equal(images["usagefoundry:latest"], "sha256:old");
    assert.equal(Object.keys(images).some((name) => name.includes("uf-update-")), false, "the failed build was kept");
    assert.equal(read("status.json").running, first);
  });

  it("leaves the rollback tag on the earlier version when an update fails", () => {
    deployed(first);
    world((w) => {
      (w.images as Record<string, string>)["usagefoundry:uf-rollback"] = "sha256:earlier";
      w.sick = [`sha256:${createHash("sha256").update("bad").digest("hex")}`];
    });
    assert.equal(ask(commit({ app: "bad" })).outcome, "rolled-back");
    assert.equal(read("world.json").images["usagefoundry:uf-rollback"], "sha256:earlier");
  });

  describe("an update it died in the middle of", () => {
    const dieWith = (health: string, over: Record<string, unknown> = {}) => {
      deployed(first);
      const state = path.join(home, "state.json");
      const inflight = {
        id: ID, commit: first, phase: "restarting", image: "sha256:new", tag: "usagefoundry:uf-update-x",
        previous: { image: "sha256:old", commit: first },
      };
      fs.writeFileSync(state, JSON.stringify({ ...JSON.parse(fs.readFileSync(state, "utf8")), inflight }));
      world((w) => {
        Object.assign(w, over);
        const c = w.container as { Image: string; State: unknown };
        c.Image = "sha256:new";
        c.State = { Status: "running", Health: { Status: health } };
      });
    };

    it("is rolled back when the new version never comes up", () => {
      dieWith("unhealthy");
      // The health window is what this case waits out, and the config's own
      // 5s is the fixture's, there for the case below that needs the new
      // version to take a few polls to come up.
      const config = path.join(home, "config.json");
      fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, "utf8")), healthSeconds: 0.5 }));
      updater("run", "--once");
      assert.equal(image(), "sha256:old");
      assert.equal(read("status.json").history[0].outcome, "rolled-back");
    });

    it("is waited for while the new version is still starting", () => {
      dieWith("starting", { healthyAfter: 3 });
      updater("run", "--once");
      assert.equal(image(), "sha256:new");
      assert.equal(read("status.json").history[0].outcome, "done");
    });

    it("is left alone until Docker answers", () => {
      dieWith("healthy", { daemonDown: true });
      fs.rmSync(path.join(root, "calls"), { force: true });
      updater("run", "--once");
      assert.doesNotMatch(calls(), / up -d|^tag/m);
      world((w) => void (w.daemonDown = false));
      updater("run", "--once");
      assert.equal(read("status.json").history[0].outcome, "done");
    });
  });
});
