import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  BLANK_MEANINGFUL_ENV_VARS,
  MOUNTED_WORKSPACE_SLOTS,
  TRANSCRIPT_CACHE_MAX_ENTRIES,
  unmountedWorkspaceRefusal,
} from "./config";
import { CHILD_OOM_SCORE_ADJ } from "./privsep";

/**
 * Covers the agreement between `Dockerfile` and `docker-compose.yml` about who
 * may write the data directory, and who may not — the first of the deployment
 * agreements pinned here, and the only one this comment is about. The backup
 * path, the healthcheck, the mounted workspace slots and the container's memory
 * ceiling against the server's own stated heap each carry their reasoning below.
 *
 * It is not a pure function, and it earns its place on the same grounds the
 * rest of this suite does — a failure that is silent, expensive, and invisible
 * to every other check here. `/data` is a *named volume*, so Docker copies the
 * ownership and mode of the image's directory onto the volume root when it
 * first creates it, and nothing afterwards revisits that decision.
 *
 * **This file used to assert the opposite of what it asserts now, and the
 * inversion is deliberate.** The old rule was that `/data` must be
 * world-writable, because compose ran the *whole* container — server and
 * agents alike — as `${UF_UID:-1000}`, and a fresh volume left at `chown
 * node:node` plus the default 0755 belonged to uid 1000 alone: the app could
 * not create its SQLite file under any other uid, and every data route failed
 * for an operator who had just followed the instruction meant to prevent
 * permission problems. That reasoning was sound and its conclusion is now
 * wrong, because the premise moved. The server runs as root and drops its
 * children to `UF_AGENT_UID`, so it needs no grant to create the database —
 * while a world-writable `/data` hands twenty-five unattended agents the
 * settings every guard reads, the budget and status on every run, and the lock
 * `serverLock.ts` uses to decide whether a second writer exists. An agent that
 * can write that file sets `chatDefaultGuards.permissionMode` to
 * `bypassPermissions` with no HTTP request and no token.
 *
 * Nothing else notices either way: it typechecks, it builds, and both
 * arrangements start a container. Docker is not available in the environment
 * this repo's tests run in, so this pins the two halves against each other
 * rather than the behaviour; `docs/verification.md`'s "Not yet verified by
 * hand" carries the commands that check the behaviour itself.
 */

function repoRoot(): string {
  let dir = __dirname;
  while (!fs.existsSync(path.join(dir, "package.json"))) {
    const parent = path.dirname(dir);
    assert.notEqual(parent, dir, `no package.json above ${__dirname}`);
    dir = parent;
  }
  return dir;
}

const root = repoRoot();
const dockerfile = fs.readFileSync(path.join(root, "Dockerfile"), "utf8");
const compose = fs.readFileSync(path.join(root, "docker-compose.yml"), "utf8");

/** The container path compose pins `DATA_DIR` to — where the database lands. */
function composeDataDir(): string {
  const match = /^\s*DATA_DIR:\s*"?([^"\s#]+)"?\s*$/m.exec(compose);
  assert.ok(match, "docker-compose.yml no longer sets DATA_DIR");
  return match[1];
}

/**
 * Every `chmod <mode> <paths…>` in the Dockerfile, as (mode, path) pairs. Modes
 * are read as octal so the "other" bits can be tested rather than matched as a
 * string — 0777, 1777 and 0707 all satisfy this invariant.
 */
function chmodGrants(): { mode: number; target: string }[] {
  const grants: { mode: number; target: string }[] = [];
  for (const match of dockerfile.matchAll(/\bchmod\s+(\d{3,4})\s+([^\n&|;]+)/g)) {
    const mode = Number.parseInt(match[1], 8);
    for (const target of match[2].trim().split(/\s+/)) {
      if (target.startsWith("-")) continue;
      grants.push({ mode, target });
    }
  }
  return grants;
}

/** The runner stage alone — the two earlier stages never reach the image. */
function runnerStage(): string {
  const start = dockerfile.indexOf("AS runner");
  assert.notEqual(start, -1, "the Dockerfile no longer has a stage named `runner`");
  return dockerfile.slice(start);
}

/** The runner stage's `WORKDIR` — where `COPY --from=builder` puts the server. */
function appRoot(): string {
  const match = /^WORKDIR\s+(\S+)\s*$/m.exec(runnerStage());
  assert.ok(match, "the runner stage no longer sets a WORKDIR");
  return match[1];
}

/**
 * The directories the image puts ahead of its own on the agents' `PATH`, in
 * order — `UF_AGENT_PATH` up to the `${PATH}` it extends, which is root's.
 */
function agentPathPrefix(): string[] {
  const match = /^ENV UF_AGENT_PATH="([^"]+)"$/m.exec(dockerfile);
  assert.ok(match, "the Dockerfile no longer sets UF_AGENT_PATH, so no agent gets a stack's tools");
  const entries = match[1].split(":");
  assert.equal(entries.at(-1), "${PATH}", "UF_AGENT_PATH no longer extends the image's own PATH");
  return entries.slice(0, -1);
}

/**
 * Every `chown [-R] <owner> <paths…>` in the runner stage, as (owner, path)
 * pairs, with the comments dropped first — this file's own reasoning says the
 * word "chown" repeatedly, and a sentence about one is not one.
 *
 * The owner is kept whole and its uid half read by the caller, because the uid
 * is what decides who may write: `root:node` is still root's.
 */
function chownGrants(): { owner: string; target: string }[] {
  const instructions = runnerStage()
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");

  const grants: { owner: string; target: string }[] = [];
  for (const match of instructions.matchAll(
    /\bchown\s+((?:-\S+\s+)*)(\S+)\s+([^\n&|;]+)/g,
  )) {
    for (const target of match[3].trim().split(/\s+/)) {
      if (target.startsWith("-") || target === "\\") continue;
      grants.push({ owner: match[2], target });
    }
  }
  return grants;
}

/**
 * The packages the runner stage's `apt-get install` names, as whole tokens.
 * Tokenised rather than matched as a substring, because `better-sqlite3` — the
 * npm package, named in the comments there — contains `sqlite3` behind a word
 * boundary and would satisfy any looser test.
 */
function runtimePackages(): string[] {
  const stage = runnerStage();
  const start = stage.indexOf("apt-get install");
  assert.notEqual(start, -1, "the runner stage no longer installs anything");
  const end = stage.indexOf("rm -rf /var/lib/apt/lists", start);
  assert.notEqual(end, -1, "the runner stage's apt-get install has no recognisable end");
  return stage
    .slice(start + "apt-get install".length, end)
    .split(/[\s\\&]+/)
    .filter((token) => token && !token.startsWith("-"));
}

/** The container path a compose volume line binds something to. */
function mountTarget(pattern: RegExp): string | null {
  const match = pattern.exec(compose);
  return match ? match[1] : null;
}

/** The service's `environment:` block, key by key. */
function environmentKeys(): Map<string, string> {
  const start = /^ {4}environment:$/m.exec(compose);
  assert.ok(start, "docker-compose.yml no longer has an environment: block");
  const rest = compose.slice(start.index + start[0].length);
  const end = /^ {4}\S/m.exec(rest);
  const block = end ? rest.slice(0, end.index) : rest;

  const entries = new Map<string, string>();
  for (const [, key, value] of block.matchAll(/^ {6}([A-Z][A-Z0-9_]*):\s*(.*)$/gm)) {
    entries.set(key, value.trim().replace(/^"(.*)"$/, "$1"));
  }
  assert.ok(entries.size > 0, "no environment keys were found to check");
  return entries;
}

/**
 * What an operator who sets nothing in `.env` actually gets, which is the only
 * install this file can reason about — and the one every deployment starts as.
 *
 * `${X:-default}` yields its default, `${X:+word}` yields nothing (that form
 * exists precisely to say "only when X is set"), a bare `${X}` yields nothing,
 * and `${X:?message}` aborts `docker compose up` rather than substituting, so
 * it can never reach the app blank.
 */
function resolvedWithEmptyEnv(value: string): string {
  return value
    .replace(/\$\{[A-Za-z_][A-Za-z0-9_]*:\?[^}]*\}/g, "<aborts>")
    .replace(/\$\{[A-Za-z_][A-Za-z0-9_]*:-([^}]*)\}/g, "$1")
    .replace(/\$\{[A-Za-z_][A-Za-z0-9_]*:\+[^}]*\}/g, "")
    .replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, "");
}

describe("the image and compose agree on the data volume", () => {
  it("keeps DATA_DIR away from every uid but the server's", () => {
    const dataDir = composeDataDir();
    const grant = chmodGrants().find((g) => g.target === dataDir);

    assert.ok(
      grant,
      `Dockerfile never chmods ${dataDir}. A fresh named volume takes that ` +
        `directory's mode, and the image's default 0755 leaves it readable by ` +
        `every agent this app spawns.`,
    );
    // Group as well as other. The children are dropped to UF_AGENT_GID, which
    // an operator may well set to a group the server is also in, so a 0770 here
    // would read as tightened and grant exactly what it was tightened against.
    assert.equal(
      grant.mode & 0o077,
      0,
      `${dataDir} is chmod ${grant.mode.toString(8)} in the image. The database, ` +
        `the settings every guard reads and the server lock are in it, and an ` +
        `agent that can write them bypasses every approval gate in this app.`,
    );
  });

  it("reclaims a volume created before that mode existed", () => {
    // Only a *fresh* volume takes the image's mode, so the assertion above
    // covers new installs and nothing else: an existing `usagefoundry-data` is
    // `node:node 0777` from the old arrangement and no image pull changes it.
    // Without the entrypoint every deployment that already has data would
    // upgrade into the same open directory, under a Dockerfile stating
    // otherwise — which is worse than the original defect, because it now reads
    // as fixed.
    const dataDir = composeDataDir();
    const entrypoint = fs.readFileSync(
      path.join(root, "docker-entrypoint.sh"),
      "utf8",
    );
    assert.match(entrypoint, new RegExp(`chown\\s+0:0\\s+${dataDir}\\b`));
    assert.match(entrypoint, new RegExp(`chmod\\s+0700\\s+${dataDir}\\b`));
    assert.match(
      dockerfile,
      /^ENTRYPOINT .*uf-entrypoint/m,
      "the image no longer runs the entrypoint that reclaims the volume.",
    );
  });

  it("mounts DATA_DIR as a named volume, which is what makes the mode matter", () => {
    const dataDir = composeDataDir();
    assert.match(
      compose,
      new RegExp(`^\\s*-\\s*[A-Za-z0-9][\\w.-]*:${dataDir}\\s*$`, "m"),
      `${dataDir} is no longer a named volume in docker-compose.yml`,
    );
  });

  it("still hands the operator's uid to whatever writes their files", () => {
    // The other half of the pair, and it moved: `user:` used to carry
    // `${UF_UID}` for the whole container, and now carries root for the server
    // while `UF_AGENT_UID`/`UF_AGENT_GID` carry the operator's uid to every
    // child. Both halves are asserted because dropping either one is silent in
    // its own direction — no root, and the server cannot switch uids at all
    // (`privsep.ts` throws, which is the loud case); no agent uid, and every
    // child runs as root, which is worse than the shared arrangement this
    // replaced. Parameterised, because an unparameterised agent uid
    // reintroduces the bind-mount ownership failure the README describes.
    assert.match(compose, /^\s*user:\s*"0:0"\s*$/m);
    assert.match(compose, /^\s*UF_AGENT_UID:\s*"\$\{UF_UID:-1000\}"\s*$/m);
    assert.match(compose, /^\s*UF_AGENT_GID:\s*"\$\{UF_GID:-1000\}"\s*$/m);
  });

  it("creates the group the chat runs in, at the gid compose defaults to", () => {
    // Two halves that are only a boundary together, and both fail silently on
    // their own. A compose default naming a gid the image never creates still
    // works — the kernel checks numbers, not /etc/group — so the drift is
    // invisible until someone reads `ls -l` inside the container and sees a
    // number where a group belongs. The reverse, an image group nothing selects,
    // is a boundary that simply does not exist while the boot log reports the
    // uid split as on.
    const created = /groupadd\s+-g\s+(\d+)\s+(\S+)/.exec(dockerfile);
    assert.ok(created, "the image no longer creates a group for the chat child");
    const declared = /^\s*UF_CHAT_GID:\s*"\$\{UF_CHAT_GID:-(\d+)\}"\s*$/m.exec(
      compose,
    );
    assert.ok(declared, "docker-compose.yml no longer names UF_CHAT_GID");
    assert.equal(
      declared[1],
      created[1],
      `compose defaults UF_CHAT_GID to ${declared[1]} and the image creates ` +
        `${created[2]} as ${created[1]}.`,
    );

    // And it must not be the group the agents run in, which is the one value
    // that turns the whole arrangement into a no-op: the capability file would
    // be handed to the group it is kept from. `privsep.ts` refuses that pair at
    // boot; this refuses shipping it as the default, which is the case no
    // operator would ever see a refusal for.
    const agentGid = /^\s*UF_AGENT_GID:\s*"\$\{UF_GID:-(\d+)\}"\s*$/m.exec(compose);
    assert.ok(agentGid, "docker-compose.yml no longer names UF_AGENT_GID");
    assert.notEqual(declared[1], agentGid[1]);
  });

  it("does not drop the server's own uid in the image", () => {
    // A `USER` line in the runner stage would take the privilege the server
    // needs to drop its children, and compose's `user:` would not put it back.
    // The failure is `privsep.ts` throwing at boot — loud, but a build-time
    // assertion is cheaper than finding out from a container that will not
    // start.
    const runner = dockerfile.slice(dockerfile.lastIndexOf("FROM "));
    assert.doesNotMatch(
      runner,
      /^\s*USER\s+(?!root\b|0\b)/m,
      "the runner stage drops to a non-root USER, so the server cannot spawn " +
        "children as another uid.",
    );
  });

  it("leaves the server's own bundle owned by root, not by the agents", () => {
    // The other direction of the same split, and the one that cancels it. The
    // recursive chown above used to end `… /home/node /app`, which handed the
    // unprivileged half ownership of the code the privileged half executes:
    // `server.js`, `.next/`, the standalone `node_modules/` and `scripts/`. Root
    // re-runs two of those on a timer nobody has to trigger — the entrypoint
    // restarts `scripts/discord-relay.mjs` every five seconds wherever
    // DISCORD_WEBHOOK_URL is set, and `restart: unless-stopped` re-runs
    // `server.js` after every mem_limit OOM kill — so one write from an agent is
    // root inside the container within seconds. Nothing about that is visible:
    // the image builds, the server boots, every page works, and the only
    // evidence is one word on a line whose other six entries are correct.
    //
    // Asserted as an absence rather than as the shape of the line, because the
    // line is not the invariant: any chown, in the image or in the entrypoint,
    // that names the bundle for a uid other than root is the same defect.
    const app = appRoot();
    const inBundle = (target: string): boolean => {
      const cleaned = target.replace(/^["']+|["']+$/g, "");
      // `.` and `./…` are the WORKDIR, which is the bundle under another name.
      if (cleaned === "." || cleaned.startsWith("./")) return true;
      return cleaned === app || cleaned.startsWith(`${app}/`);
    };

    for (const { owner, target } of chownGrants()) {
      if (!inBundle(target)) continue;
      const uid = owner.split(":")[0];
      assert.ok(
        uid === "root" || uid === "0",
        `Dockerfile chowns ${target} to ${owner}, so ${app} belongs to a uid ` +
          `that is not the server's. The agents are dropped to UF_AGENT_UID — ` +
          `${app}/scripts/discord-relay.mjs and ${app}/server.js are run as ` +
          `root — and an agent that can write either has root in this container.`,
      );
    }

    const entrypoint = fs
      .readFileSync(path.join(root, "docker-entrypoint.sh"), "utf8")
      .split("\n")
      .filter((line) => !/^\s*#/.test(line))
      .join("\n");
    assert.doesNotMatch(
      entrypoint,
      new RegExp(`\\bchown\\b[^\\n]*\\s${app}(/|\\s|$)`, "m"),
      `docker-entrypoint.sh chowns ${app} at boot, which reopens at runtime ` +
        `exactly what the image no longer grants — and reaches every existing ` +
        `install rather than only fresh ones.`,
    );
  });
});

/**
 * The second agreement, and the one whose failure is unrecoverable rather than
 * merely loud: the database can be copied out of a live container, and the copy
 * lands somewhere `docker compose down -v` does not reach.
 *
 * Every part of it is a file this repository ships and nothing else checks. The
 * scripts are useless if the image does not carry them — `docker compose exec
 * usagefoundry node scripts/backup-db.mjs` is `Cannot find module`, discovered
 * by an operator who believes they have had nightly backups for a month. A
 * backup written into the data volume is destroyed by the one command it exists
 * to survive. And `sqlite3` is what the manual procedures in the docs are
 * written in; without it in the image, `docker exec … sqlite3` is `command not
 * found` and the only documented way out of a wedged row fails at the first
 * word. Docker is not available where these tests run, so this pins the files
 * against each other; docs/verification.md carries the commands that check the
 * behaviour itself.
 */
describe("the image can back its own database up", () => {
  it("carries the backup and restore scripts", () => {
    const stage = runnerStage();
    for (const script of ["backup-db.mjs", "restore-db.mjs"]) {
      assert.ok(
        fs.existsSync(path.join(root, "scripts", script)),
        `scripts/${script} is gone, and the image and the docs both name it`,
      );
      assert.ok(
        stage.includes(`scripts/${script}`),
        `the runner stage no longer copies scripts/${script} into the image`,
      );
    }
  });

  it("carries sqlite3, which the documented manual procedures need", () => {
    assert.ok(
      runtimePackages().includes("sqlite3"),
      "the runtime image no longer installs sqlite3, so every `docker exec … " +
        "sqlite3 …` in the docs is `command not found`",
    );
  });

  it("writes backups outside the volume that `down -v` destroys", () => {
    const target = mountTarget(/^\s*-\s*\$\{UF_BACKUP_DIR:-[^}]+\}:(\S+)\s*$/m);
    assert.ok(target, "docker-compose.yml no longer bind-mounts a backup directory");
    assert.notEqual(
      target,
      composeDataDir(),
      "backups are being written into the data volume, which is the thing they " +
        "exist to survive",
    );
    assert.ok(
      !target.startsWith(`${composeDataDir()}/`),
      `${target} is inside ${composeDataDir()}, so a backup dies with the volume`,
    );
    assert.ok(
      fs.readFileSync(path.join(root, "scripts", "backup-db.mjs"), "utf8").includes(target),
      `the backup script does not know about ${target}, so its default lands ` +
        "somewhere compose does not mount",
    );
  });
});

/**
 * What the builder stage's `COPY . .` is handed.
 *
 * That layer is the one `npm run build` sits on, so anything in the context
 * that changes rebuilds the Next bundle, and the commits that change only
 * `docs/` or `proposals/` are most of them. Nothing fails when an entry goes
 * missing: the image comes out the same, minutes later. The second half is the
 * mirror-image mistake, an entry wide enough to take a file the runner stage
 * copies by name.
 */
describe("the build context leaves out what the image never reads", () => {
  const ignored = fs
    .readFileSync(path.join(root, ".dockerignore"), "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));

  it("ignores prose, measurements and experiments, and nothing the image copies", () => {
    for (const entry of ["docs", "proposals", "scratch", "bench", "scripts/validator-spike"]) {
      assert.ok(
        ignored.includes(entry),
        `.dockerignore no longer lists ${entry}, so a commit touching only it rebuilds the Next layer`,
      );
    }
    const copied = dockerfile
      .split("\n")
      .filter((line) => /^COPY\s/.test(line) && !line.includes("--from="))
      .flatMap((line) => line.trim().split(/\s+/).slice(1, -1));
    assert.ok(copied.includes("docker-entrypoint.sh"), "no COPY from the build context was found");
    for (const source of copied) {
      const hit = ignored.find((entry) => source === entry || source.startsWith(`${entry}/`));
      assert.equal(hit, undefined, `the Dockerfile copies ${source}, which .dockerignore entry ${hit} removes`);
    }
  });
});

/**
 * The healthcheck and the route it probes, pinned against each other.
 *
 * Same grounds as the volume pair above: Docker is not available here, so what
 * can be checked is that the two halves still name one another. Both ways of
 * breaking this are silent — a `HEALTHCHECK` pointed at a path that no longer
 * exists reports every container unhealthy for ever, and one pointed at `/`
 * reports a server that cannot open its database as healthy, because with
 * `UF_AUTH_TOKEN` set that path is a 307 to /login and `curl -f` accepts a
 * redirect.
 */
describe("the image declares a healthcheck against a route that exists", () => {
  const directive = /^HEALTHCHECK\s+([\s\S]*?)$/m.exec(dockerfile);

  it("declares one at all", () => {
    assert.ok(
      directive,
      "Dockerfile has no HEALTHCHECK. `restart: unless-stopped` sees process " +
        "exits only, so without this a wedged server runs indefinitely.",
    );
  });

  it("probes the health route rather than a page", () => {
    const block = dockerfile.slice(dockerfile.indexOf("HEALTHCHECK"));
    assert.match(
      block,
      /\/api\/health/,
      "the healthcheck must probe /api/health — any page path answers 307 to " +
        "/login under UF_AUTH_TOKEN, which `curl -f` treats as success",
    );
    assert.ok(
      fs.existsSync(path.join(root, "src/app/api/health/route.ts")),
      "the route the HEALTHCHECK probes does not exist",
    );
  });

  it("sets all four timings, and stays tolerant of a slow answer", () => {
    const line = dockerfile.slice(dockerfile.indexOf("HEALTHCHECK"));
    for (const flag of ["--interval=", "--timeout=", "--retries=", "--start-period="]) {
      assert.ok(line.includes(flag), `HEALTHCHECK is missing ${flag}`);
    }
    // A restart marks every in-flight run failed and leaves its current cycle's
    // spend unreconciled, so a single slow probe must never be enough.
    const retries = /--retries=(\d+)/.exec(line);
    assert.ok(retries && Number(retries[1]) >= 3, "retries must stay conservative");
  });
});

/**
 * The second agreement between the two files, and it points the other way: the
 * *code* carries a number that only `docker-compose.yml` can make true.
 *
 * `MOUNTED_WORKSPACE_SLOTS` is what `unmountedWorkspaceRefusal` refuses past, so
 * a fifth volume line added without bumping it would refuse a slot the
 * deployment really does mount — the same silence inverted, and louder. Both
 * halves are one edit away from each other and neither typechecks against the
 * other, which is what this is for.
 */
describe("the mounted workspace slots the code assumes", () => {
  /** Slot numbers compose bind-mounts: `/workspace` is 1, `/workspace2` is 2. */
  function mountedSlots(): number[] {
    const slots: number[] = [];
    for (const match of compose.matchAll(/^\s*-\s+\S.*:\/workspace(\d*)\s*$/gm)) {
      slots.push(match[1] ? Number(match[1]) : 1);
    }
    return slots.sort((a, b) => a - b);
  }

  it("matches the number of volume lines in compose", () => {
    assert.deepEqual(
      mountedSlots(),
      Array.from({ length: MOUNTED_WORKSPACE_SLOTS }, (_, i) => i + 1),
      `docker-compose.yml mounts a different set of workspace slots than ` +
        `MOUNTED_WORKSPACE_SLOTS (${MOUNTED_WORKSPACE_SLOTS}) claims. A slot that is ` +
        `mounted and refused, or configured and never mounted, is the failure ` +
        `unmountedWorkspaceRefusal exists to end.`,
    );
  });

  it("forwards the slots beyond it so a boot can refuse them", () => {
    const line = /^\s*UF_UNMOUNTED_WORKSPACES:\s*"(.*)"\s*$/m.exec(compose);
    assert.ok(line, "docker-compose.yml no longer forwards UF_UNMOUNTED_WORKSPACES");

    const forwarded = [...line[1].matchAll(/UF_WORKSPACE_(\d+)_NAME:\+/g)].map((m) =>
      Number(m[1]),
    );
    assert.ok(forwarded.length > 0, "no slot is detected, so a fifth is silent again");
    assert.equal(
      Math.min(...forwarded),
      MOUNTED_WORKSPACE_SLOTS + 1,
      "detection has to start at the first slot compose does not mount",
    );
    // Contiguous, so there is no gap an operator can fall into between the
    // highest mounted slot and the highest detected one.
    assert.deepEqual(
      [...forwarded].sort((a, b) => a - b),
      Array.from({ length: forwarded.length }, (_, i) => MOUNTED_WORKSPACE_SLOTS + 1 + i),
    );
  });

  /**
   * Every `see <file>, "<heading>"` in a string, resolved against the tree.
   *
   * A reference is checked by opening the file and finding the heading, not by
   * matching the filename, so a section that moves or is renamed fails here too
   * — which is the only difference between this and the state it replaces.
   */
  function assertReferencesResolve(source: string, what: string): void {
    const references = [...source.matchAll(/see ([\w./-]+), "([^"]+)"/g)];
    assert.ok(references.length > 0, `${what} no longer points anywhere`);
    for (const [, file, heading] of references) {
      const page = path.join(root, file);
      assert.ok(fs.existsSync(page), `${what} names ${file}, which is not a file in this repo`);
      assert.match(
        fs.readFileSync(page, "utf8"),
        new RegExp(`^#{1,6} ${heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "m"),
        `${what} sends the operator to ${file}, "${heading}", and that file has ` +
          `no section by that name`,
      );
    }
  }

  it("sends the refusal to a page that has the section it names", () => {
    // That sentence is the whole of what the operator gets: the refusal throws
    // at module scope, so the container exits before there is a dashboard, an
    // API or a log line to read instead. It named README, which has no
    // workspace section at all — so a boot that will not start pointed at a
    // place that does not exist, which is the failure the refusal was written
    // to end wearing a different hat (#126).
    const refusal = unmountedWorkspaceRefusal("UF_WORKSPACE_5_NAME");
    assert.ok(refusal, "a configured fifth slot must still refuse the boot");
    assertReferencesResolve(refusal, "unmountedWorkspaceRefusal's message");
  });

  it("keeps compose's own pointer on that same page", () => {
    // The comment above UF_UNMOUNTED_WORKSPACES answers the same question for
    // whoever is already reading the file they have to edit, and it drifted in
    // step with the refusal — one edit away, and neither typechecks.
    assertReferencesResolve(compose, "docker-compose.yml");
  });
});

/**
 * A compose value with its `${VAR:-default}` interpolations resolved to the
 * default — i.e. what an operator who sets nothing in `.env` actually gets,
 * which is the only figure this file can reason about.
 */
function shippedDefault(key: string): string {
  const match = new RegExp(`^\\s*${key}:\\s*"?([^"#\\n]+?)"?\\s*$`, "m").exec(compose);
  assert.ok(match, `docker-compose.yml no longer sets ${key}`);
  return match[1].replace(/\$\{[A-Za-z_][A-Za-z0-9_]*:-([^}]*)\}/g, "$1");
}

/** Docker's own byte-size spelling: a number and an optional binary suffix. */
function bytes(spec: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*([kmgt])?b?$/i.exec(spec.trim());
  assert.ok(match, `cannot read "${spec}" as a byte size`);
  const scale: Record<string, number> = { k: 2 ** 10, m: 2 ** 20, g: 2 ** 30, t: 2 ** 40 };
  return Number(match[1]) * (match[2] ? scale[match[2].toLowerCase()] : 1);
}

/** MiB from compose's `NODE_OPTIONS`, which is where the server's heap is set. */
function heapCeilingBytes(): number {
  const options = shippedDefault("NODE_OPTIONS");
  const match = /--max-old-space-size=(\d+)/.exec(options);
  assert.ok(
    match,
    `NODE_OPTIONS is "${options}" and no longer states a heap ceiling. Left to ` +
      `V8, the server's ceiling is derived from the *host's* RAM, so the ` +
      `memory limit below stops being sized against anything.`,
  );
  return Number(match[1]) * 2 ** 20;
}

describe("the container's memory ceiling and the server's heap agree", () => {
  it("leaves the container room for the children it exists to supervise", () => {
    const limit = bytes(shippedDefault("mem_limit"));
    const heap = heapCeilingBytes();

    // Half is not a tuning choice, it is the weakest form of the actual
    // requirement: this container exists to carry a fleet of `claude` children
    // and their builds, and a server permitted to claim most of the cgroup on
    // its own has no room for them. Past that point V8 never throws its own
    // heap error — the cgroup kills the container first, `restart:
    // unless-stopped` brings it back, and `reconcileOnBoot` fails every run in
    // flight, so a slow leak becomes a restart loop that re-bills each fleet's
    // first cycle. Nothing else here notices: it typechecks, it builds, and it
    // is one `.env` figure away either way.
    assert.ok(
      heap * 2 <= limit,
      `the server may claim ${(heap / 2 ** 30).toFixed(1)} GiB of a ` +
        `${(limit / 2 ** 30).toFixed(1)} GiB container. Raise mem_limit or ` +
        `lower --max-old-space-size; README's "Sizing the container" has the ` +
        `arithmetic both numbers came from.`,
    );
  });

  it("states the cache's share of the heap as the share it actually is", () => {
    // The transcript cache is the largest thing this process retains on
    // purpose, and three files state its size *as a fraction of the heap*:
    // compose beside the setting, .env.example beside the variable, and
    // config.ts's docblock. That fraction is derived from two numbers that live
    // somewhere else — the entry bound here and the ceiling in NODE_OPTIONS —
    // so moving either leaves three sentences quietly describing the old one.
    // It has already happened once: all three still said the bound was ~8% of
    // "V8's ~2 GB default" after the ceiling became an explicitly shipped
    // 1,024 MiB, which is the same bound at twice the share.
    const source = (...parts: string[]) =>
      fs.readFileSync(path.join(root, ...parts), "utf8");
    // Matched against the docblock with its comment leaders flattened away, and
    // with the emphasis on *record* optional: the sentence wraps wherever the
    // line happens to run out, so a regex spelling one wrapping point is a test
    // that fails on a one-word edit rather than on the drift it is here for.
    const perRecordBytes = Number(
      /Roughly (\d+) bytes are retained per \*?record\*?/.exec(
        source("src", "lib", "config.ts").replace(/\n\s*\*\s?/g, " "),
      )?.[1],
    );
    assert.ok(
      Number.isFinite(perRecordBytes),
      "config.ts no longer states the per-record retention its own default is " +
        "derived from, so nothing below can be checked against it.",
    );

    const share = (TRANSCRIPT_CACHE_MAX_ENTRIES * perRecordBytes) / heapCeilingBytes();
    const stated = Math.round(share * 100);

    for (const file of [["docker-compose.yml"], [".env.example"], ["src", "lib", "config.ts"]]) {
      const claim = /~(\d+)% of/.exec(source(...file));
      assert.ok(
        claim,
        `${file.join("/")} no longer states the transcript cache's share of ` +
          `the heap. ` +
          `It is ${stated}% at the shipped figures, and the three files that ` +
          `carry that sentence are how an operator raising one of the two ` +
          `numbers learns it has to raise the other.`,
      );
      assert.equal(
        Number(claim[1]),
        stated,
        `${file.join("/")} says the transcript cache is ~${claim[1]}% of the ` +
          `server's ` +
          `heap. At the shipped ${TRANSCRIPT_CACHE_MAX_ENTRIES} entries × ` +
          `${perRecordBytes} B against ${heapCeilingBytes() / 2 ** 20} MiB it is ` +
          `${stated}%.`,
      );
    }
  });

  it("leaves the server outranked by the children that carry an OOM offset", () => {
    // The arithmetic behind `CHILD_OOM_SCORE_ADJ`, and it is arithmetic over
    // *these* two numbers rather than a figure somebody liked. Under a cgroup
    // OOM the kernel scores a process at its share of the limit in thousandths
    // and adds `oom_score_adj`, so the server's own score is bounded by the
    // heap ceiling it is given: raise the ceiling far enough, or lower the
    // limit far enough, and next-server becomes the preferred victim again with
    // every child still carrying its offset. Nothing anywhere reports that —
    // the container simply starts dying at the wrong end on the one night it
    // is over its limit, and `reconcileOnBoot` files the runs as interrupted.
    const limit = bytes(shippedDefault("mem_limit"));
    const heap = heapCeilingBytes();
    const serverScore = Math.round((heap / limit) * 1000);

    assert.ok(
      serverScore < CHILD_OOM_SCORE_ADJ,
      `the server's heap alone scores ${serverScore}/1000 of the container ` +
        `against an offset of ${CHILD_OOM_SCORE_ADJ} on every long-lived ` +
        `child, so a cgroup OOM can pick the server over a work cycle. Lower ` +
        `--max-old-space-size, raise mem_limit, or raise CHILD_OOM_SCORE_ADJ ` +
        `in privsep.ts, which states which of the three it is derived from.`,
    );
  });

  it("states a ceiling that swap cannot quietly double", () => {
    // Docker defaults the swap limit to twice `mem_limit` when it is not set,
    // so an unset `memswap_limit` means the number above is a RAM ceiling with
    // an equal amount of swap behind it. Equal to `mem_limit` is how Docker
    // spells "no swap", and it is what makes the sizing arithmetic describe the
    // container rather than half of it.
    assert.equal(
      shippedDefault("memswap_limit"),
      shippedDefault("mem_limit"),
      "memswap_limit must equal mem_limit, or the container can swap as much " +
        "again as the memory limit it was given.",
    );
  });
});

/**
 * Docker's duration spelling as milliseconds — one or more `{value}{unit}`
 * pairs, largest unit first. Anything else fails here rather than being guessed
 * at: compose refuses a duration it cannot read, so a value this cannot parse is
 * a value the deployment does not have.
 */
function durationMs(spec: string): number {
  const scale: Record<string, number> = {
    us: 1 / 1000,
    ms: 1,
    s: 1_000,
    m: 60_000,
    h: 3_600_000,
  };
  const parts = [...spec.trim().matchAll(/(\d+(?:\.\d+)?)(us|ms|s|m|h)/g)];
  assert.ok(
    parts.length > 0 && parts.map((part) => part[0]).join("") === spec.trim(),
    `cannot read "${spec}" as a Docker duration`,
  );
  return parts.reduce((total, part) => total + Number(part[1]) * scale[part[2]], 0);
}

const orchestratorSource = fs.readFileSync(
  path.join(root, "src", "lib", "orchestrator.ts"),
  "utf8",
);

/**
 * A millisecond literal read out of `orchestrator.ts`'s source, `_` separators
 * and all. Read as text rather than imported because importing that module
 * opens the database and installs the fleet's long-lived state on `globalThis`,
 * which is a great deal to do for two numbers.
 */
function orchestratorMs(what: string, pattern: RegExp): number {
  const match = pattern.exec(orchestratorSource);
  assert.ok(match, `orchestrator.ts no longer states ${what} where this can read it.`);
  return Number(match[1].replace(/_/g, ""));
}

/**
 * How long Docker gives the shutdown, against how long the shutdown takes.
 *
 * On `SIGTERM` the server does not exit. `shutdownRuns` interrupts every live
 * run through the same ladder an operator's Stop uses — `SIGINT` at once,
 * `SIGTERM` at 3s, `SIGKILL` at 8s — waits up to `SHUTDOWN_GRACE_MS` for the
 * children to go *and* for the loops behind them to write what the cycle cost,
 * and only then reconciles whatever they did not finish out of the transcripts.
 * Docker sends that `SIGTERM` and `SIGKILL`s the container `stop_grace_period`
 * later, whatever the process is in the middle of.
 *
 * So the two are a pair, in two files, neither of which typechecks against the
 * other, and the edit that breaks them is an ordinary one: `SHUTDOWN_GRACE_MS`
 * is exactly the number somebody raises when a slow agent is not dying cleanly.
 * Past `stop_grace_period` the process is killed mid-reconciliation, which is
 * the failure `shutdownRuns` was written to end — every in-flight cycle's spend
 * lost, and `active_started_at` left set on cycles whose agents are gone, which
 * `installBudget` and a workflow instance's budget both bound
 * `telemetrySpendSince` below by. That half fails *open*: it widens two limits
 * at once, silently, in the direction a guard may never move by accident, and
 * the only symptom is spend that does not add up.
 *
 * Nothing else can notice. Both values are correct as literals, both files
 * parse, the container starts, and `docker compose stop` returns 0 either way —
 * Docker says nothing when a grace period runs out.
 */
describe("the container's stop grace and the server's shutdown grace agree", () => {
  const stopGraceMs = () => durationMs(shippedDefault("stop_grace_period"));
  const shutdownGraceMs = () =>
    orchestratorMs("SHUTDOWN_GRACE_MS", /^export const SHUTDOWN_GRACE_MS = ([\d_]+);$/m);

  it("kills the container later than the server stops waiting", () => {
    // The headroom is what `reconcileInterruptedCycles` runs in. That happens
    // *after* the wait and nothing bounds it: one `scanUsage` per in-flight
    // cycle, awaited one at a time. Ten seconds is a floor rather than a
    // measurement — Docker is not available where these tests run, so no real
    // shutdown was timed — and it is chosen to fail on the edit rather than to
    // model the work. It leaves the shipped pair ten seconds of slack and
    // refuses both halves of the plausible drift: `stop_grace_period` dropped
    // back to Docker's own 10s default, and `SHUTDOWN_GRACE_MS` raised until it
    // fills the grace it was given.
    const headroom = 10_000;
    const stop = stopGraceMs();
    const wait = shutdownGraceMs();
    assert.ok(
      stop >= wait + headroom,
      `stop_grace_period is ${stop}ms and the server waits ${wait}ms before it ` +
        "even starts reconciling. Raise stop_grace_period in docker-compose.yml " +
        "or lower SHUTDOWN_GRACE_MS, or Docker SIGKILLs the process part-way " +
        "through the accounting that path exists to recover.",
    );
  });

  it("waits past the last moment a child could still be coming back", () => {
    // `SHUTDOWN_GRACE_MS`'s own docblock is this assertion in prose: ten seconds
    // is "the first moment after that last step at which a child can be said not
    // to be coming back". Raise the ladder past it and the wait ends while the
    // SIGKILL meant to end it is still pending, so the loops the grace exists to
    // give a chance have not had one — the same lost accounting as above,
    // reached from the other side and without touching either grace.
    const ladderEnd = orchestratorMs(
      "the kill ladder's SIGKILL step",
      /signalTree\(child, "SIGKILL"\);\s*\n\s*\}, ([\d_]+)\)/,
    );
    const wait = shutdownGraceMs();
    assert.ok(
      ladderEnd < wait,
      `the kill ladder reaches SIGKILL at ${ladderEnd}ms and the shutdown stops ` +
        `waiting at ${wait}ms. The grace has to outlast the ladder, or it ends ` +
        "before the children it is waiting for are dead.",
    );
  });
});

/**
 * Whether the shutdown above runs at all.
 *
 * Next installs a `SIGINT`/`SIGTERM` handler of its own in `start-server.js`,
 * which both the standalone `server.js` and `next start` go through. It closes
 * the HTTP server and calls `process.exit(0)` about a tenth of a second after
 * the signal unless `NEXT_MANUAL_SIG_HANDLE` is set, so `shutdownRuns` never
 * gets past its first `await` and both graces pinned above are moot. Measured
 * against the standalone bundle with a work cycle in flight: without the
 * variable the server exited 0.02s after `SIGTERM` with the cycle's spend
 * unrecovered and its `active_started_at` still set, which is the failure
 * that fails open. Nothing notices: the process exits 0 either way.
 *
 * A blank value is the same as none, since Next asks `!process.env…`, and that
 * is why compose may not name it: it renders an optional variable as
 * `${VAR:-}`, which is blank, and the container's environment wins over the
 * image's `ENV`.
 */
describe("Next leaves the shutdown signals to the server", () => {
  const withoutComments = (text: string) =>
    text
      .split("\n")
      .filter((line) => !/^\s*#/.test(line))
      .join("\n");

  it("is set in the image's runtime stage", () => {
    assert.match(
      withoutComments(runnerStage()),
      /\bNEXT_MANUAL_SIG_HANDLE=[^\s\\]/,
      "the runner stage no longer sets NEXT_MANUAL_SIG_HANDLE, so Next's own " +
        "signal handler exits the container a tenth of a second into " +
        "`docker stop` and every work cycle in flight goes unreconciled.",
    );
  });

  it("is not blanked by compose", () => {
    assert.doesNotMatch(
      withoutComments(compose),
      /NEXT_MANUAL_SIG_HANDLE/,
      "docker-compose.yml names NEXT_MANUAL_SIG_HANDLE. The image already sets " +
        "it, and a `${VAR:-}` rendering there would blank it and bring Next's " +
        "own signal handler back.",
    );
  });

  const manifest = fs.readFileSync(path.join(root, "package.json"), "utf8");

  it("is set by `npm start`", () => {
    assert.match(
      manifest,
      /"start":\s*"NEXT_MANUAL_SIG_HANDLE=\S+\s+next start\b/,
      "`npm start` goes through the same start-server.js as the image and " +
        "needs the same variable.",
    );
  });

  it("is set by `npm run dev`, whose parent then waits out the shutdown", () => {
    // `next dev` is two processes. The parent forwards the signal to the server
    // it forked and SIGKILLs it `NEXT_EXIT_TIMEOUT_MS` later, 100ms unless told
    // otherwise, so the variable alone bought nothing there: measured, the
    // server was killed 0.13s after Ctrl-C with the cycle unreconciled. The
    // headroom is the stop grace test's, for the same reconciliation.
    const dev = /"dev":\s*"([^"]*)"/.exec(manifest)?.[1] ?? "";
    assert.match(
      dev,
      /\bNEXT_MANUAL_SIG_HANDLE=\S+\s/,
      "`npm run dev` no longer sets NEXT_MANUAL_SIG_HANDLE.",
    );
    const exitTimeout = /\bNEXT_EXIT_TIMEOUT_MS=(\d+)\s/.exec(dev);
    assert.ok(exitTimeout, "`npm run dev` no longer sets NEXT_EXIT_TIMEOUT_MS.");
    const wait = orchestratorMs(
      "SHUTDOWN_GRACE_MS",
      /^export const SHUTDOWN_GRACE_MS = ([\d_]+);$/m,
    );
    assert.ok(
      Number(exitTimeout[1]) >= wait + 10_000,
      `next dev SIGKILLs its server ${exitTimeout[1]}ms after the signal, and ` +
        `the server waits ${wait}ms before it even starts reconciling.`,
    );
  });
});

/**
 * The agreement that decides whether a *correct* install accuses itself.
 *
 * Compose cannot omit an environment key conditionally, so every optional
 * variable is rendered `${VAR:-}` and is explicitly blank on a deployment where
 * the operator set nothing. `config.ts` decides what that blank means, one
 * variable at a time: `env()` records the name in `STRICT_ENV_VARS`, and
 * `checkConfig` then warns that it "is a value nobody chose" — on the dashboard,
 * above the meters, on every boot. So each blank-by-default key in that block is
 * one edit away from being a permanent warning on every stock deployment,
 * naming a variable the operator never wrote.
 *
 * Which is exactly what happened, three times, and it is the reason this is
 * pinned rather than described: the block grew — `UF_GITHUB_TOKENS`,
 * `UF_TRANSCRIPT_CACHE_MAX_ENTRIES`, `UF_UNMOUNTED_WORKSPACES` — and
 * `BLANK_MEANINGFUL_ENV_VARS` did not, so three warnings stood on every compose
 * install at once. Nothing noticed, and nothing could: it typechecks, it boots,
 * every page works, and the only symptom is a banner that is *always* on, which
 * is how a banner stops being read at all. `UF_UNMOUNTED_WORKSPACES` is the one
 * that shows the cost has no floor — it is computed by compose from the slots it
 * could not mount, blank is its success case, and any non-blank value refuses
 * the boot, so there was no `.env` edit that could clear the warning it raised.
 *
 * The two halves are one line away from each other in different files and
 * neither typechecks against the other.
 */
describe("compose's blank-by-default variables and config.ts's own env split", () => {
  const configSource = fs.readFileSync(path.join(root, "src", "lib", "config.ts"), "utf8");

  /**
   * The names read through each door, off the source rather than off
   * `STRICT_ENV_VARS`.
   *
   * That constant is collected as the module runs, so it holds only what *this*
   * process reached — `WORKSPACE_ROOT` is read solely when no mount is
   * configured — and a variable read on a branch the tests do not take would
   * pass this silently, which is the failure mode being pinned. `\benv\(` cannot
   * match `optionalEnv(` (the capital E is not `env`, and `l` leaves no word
   * boundary), and neither matches the declarations, whose first argument is not
   * a quoted literal.
   */
  function namesRead(door: "env" | "optionalEnv"): Set<string> {
    const pattern = new RegExp(`\\b${door}\\(\\s*"([A-Z0-9_]+)"`, "g");
    return new Set([...configSource.matchAll(pattern)].map((m) => m[1]));
  }

  it("reads every one of them through the door that treats blank as an answer", () => {
    const strict = namesRead("env");
    const blank = [...environmentKeys()]
      .filter(([, value]) => resolvedWithEmptyEnv(value) === "")
      .map(([key]) => key);

    assert.ok(blank.length > 0, "no blank-by-default keys were found to check");

    const misread = blank.filter((key) => strict.has(key));
    assert.deepEqual(
      misread,
      [],
      `docker-compose.yml sets ${misread.join(", ")} to the empty string on an ` +
        `install that configures nothing, and config.ts reads ${
          misread.length === 1 ? "it" : "them"
        } through env(), which reports blank as a value nobody chose. Every ` +
        `correct deployment would carry that warning on its dashboard for ever. ` +
        `Read ${misread.length === 1 ? "it" : "them"} through optionalEnv() and ` +
        `add ${misread.length === 1 ? "it" : "them"} to ` +
        `BLANK_MEANINGFUL_ENV_VARS — or, if blank really is a mistake there, ` +
        `give the compose entry a non-blank default.`,
    );
  });

  it("keeps the exported list identical to what optionalEnv actually reads", () => {
    // The list is what `checkConfig`'s sentence enumerates, so a name that is
    // read through `optionalEnv` and missing from it makes that sentence claim
    // blank is a mistake for a variable this app deliberately treats as set —
    // and one in the list that nothing reads that way is a name the warning
    // excuses and `env()` still reports. Neither typechecks.
    assert.deepEqual(
      [...namesRead("optionalEnv")].sort(),
      [...BLANK_MEANINGFUL_ENV_VARS].sort(),
    );
  });

  it("names every one of them in README, with the right count", () => {
    // A third half of the same drift: README's "blank *is* an answer"
    // paragraph names the list for a human rather than a machine, and it is
    // no more typechecked against BLANK_MEANINGFUL_ENV_VARS than the other
    // two are against each other. It already drifted once — the paragraph
    // said "Eight" and named eight while the list had grown to thirteen.
    const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
    const start = readme.indexOf("variables are where blank *is* an answer");
    assert.notEqual(
      start,
      -1,
      'README no longer has the "variables are where blank *is* an answer" sentence.',
    );
    const end = readme.indexOf("is the list.", start);
    assert.notEqual(
      end,
      -1,
      'README\'s "blank *is* an answer" paragraph no longer ends at "is the list."',
    );
    const sentenceStart = readme.lastIndexOf(".", start) + 1;
    const paragraph = readme.slice(sentenceStart, end + "is the list.".length);

    const NUMBER_WORDS = [
      "zero", "one", "two", "three", "four", "five", "six", "seven", "eight",
      "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen",
      "sixteen", "seventeen", "eighteen", "nineteen", "twenty",
    ];
    const countWord = /(\w+) variables are where blank/.exec(paragraph)?.[1]?.toLowerCase();
    assert.equal(
      NUMBER_WORDS.indexOf(countWord ?? ""),
      BLANK_MEANINGFUL_ENV_VARS.length,
      `README says "${countWord}" variables but BLANK_MEANINGFUL_ENV_VARS has ` +
        `${BLANK_MEANINGFUL_ENV_VARS.length} entries — the count drifts the moment ` +
        "the list grows and nothing else pins it.",
    );

    const missing = BLANK_MEANINGFUL_ENV_VARS.filter((name) => !paragraph.includes(`\`${name}\``));
    assert.deepEqual(
      missing,
      [],
      `README's paragraph does not name ${missing.join(", ")}, though ` +
        `BLANK_MEANINGFUL_ENV_VARS carries ${missing.length === 1 ? "it" : "them"}.`,
    );
  });

  it("forwards every variable of its own that config.ts reads", () => {
    // There is no `env_file:` in docker-compose.yml, so the `environment:` block
    // is the whole of what reaches the container: a name added to `config.ts`
    // and not to that block is read as unset on every compose install, for ever,
    // no matter what the operator put in `.env`. It typechecks, it boots, and
    // the feature behind it is simply off — which for a notifier is silence, the
    // same thing a healthy fleet looks like.
    //
    // Scoped to this app's own prefix on purpose. `CLAUDE_BIN`, `GIT_BIN` and
    // `ANTHROPIC_API_BASE` are escape hatches with code defaults that compose
    // deliberately does not expose, and `PORT` is set in the image.
    const forwarded = new Set(environmentKeys().keys());
    const missing = [...namesRead("env"), ...namesRead("optionalEnv")]
      .filter((name) => name.startsWith("UF_") && !forwarded.has(name))
      .sort();

    assert.deepEqual(
      missing,
      [],
      `config.ts reads ${missing.join(", ")}, and docker-compose.yml's ` +
        `environment: block does not name ${
          missing.length === 1 ? "it" : "them"
        }. There is no env_file, so nothing an operator writes in .env can ` +
        `reach the container.`,
    );
  });
});

/**
 * Where `gh` extensions land, pinned across the three files that have to name
 * one directory for the mechanism to mean anything.
 *
 * `UF_GH_EXTENSIONS` exists because installing an extension in a shell survives
 * `docker restart` and is discarded by `docker compose up --build`, so the tool
 * an operator installed is simply absent after the next upgrade — and what an
 * agent meets is `unknown command` inside a tool call, which the run loop reads
 * as the agent deciding not to use it. The volume is the whole of the fix, and
 * it is worth exactly as much as the agreement between the path the entrypoint
 * installs into, the path compose mounts and the path the image creates. Any
 * one of the three moving leaves a container that boots, installs the
 * extensions, reports them installed, and loses them on the rebuild — the
 * original defect, now wearing a configuration variable that says it is fixed.
 */
describe("gh extensions survive the rebuild that installs them by hand does not", () => {
  const entrypoint = fs.readFileSync(path.join(root, "docker-entrypoint.sh"), "utf8");

  /** The directory the entrypoint treats as gh's, off the entrypoint itself. */
  function ghDataVolume(): string {
    const match = /^GH_DATA_VOLUME=(\S+)$/m.exec(entrypoint);
    assert.ok(match, "docker-entrypoint.sh no longer names a gh data directory");
    return match[1];
  }

  it("mounts a named volume over the directory the entrypoint installs into", () => {
    const target = ghDataVolume();
    assert.match(
      compose,
      new RegExp(`^\\s*-\\s*[A-Za-z0-9][\\w.-]*:${target}\\s*$`, "m"),
      `${target} is not a named volume in docker-compose.yml. Without one it ` +
        `is the image's writable layer, which \`docker compose up --build\` ` +
        `discards along with every extension UF_GH_EXTENSIONS installed.`,
    );
  });

  it("ships that directory in the image, so a fresh volume is root's and not the agents'", () => {
    // A named volume takes its root's ownership from the directory at the mount
    // point when Docker first creates it. Absent from the image, that root is
    // root-owned 0755 and the children — which are the only thing that runs an
    // extension, and the only thing that installs one — cannot write it.
    const target = ghDataVolume();
    assert.match(
      dockerfile,
      new RegExp(`mkdir -p[^\\n]*(\\\\\\s*\\n[^\\n]*)*${target}`),
      `the image never creates ${target}, so the volume created over it ` +
        `belongs to root and every install fails on a directory it cannot write`,
    );
  });

  it("installs as the uid that will run them, never as root", () => {
    // Root-owned executables in a volume the agents are meant to own leave them
    // unable to upgrade or remove what they run, and the privilege split this
    // image is built around says the children are not root.
    // Anchored on the helper, the way the Python tools' assertion below is.
    // Unanchored it asked only whether the *file* contains a `setpriv`, which
    // three separate launches now do — so it would have gone on passing with
    // this one's dropped.
    assert.match(
      entrypoint,
      /gh_as_agent\(\)[\s\S]*?setpriv --reuid="\$UF_AGENT_UID"/,
      "docker-entrypoint.sh installs gh extensions without dropping to " +
        "UF_AGENT_UID, so the executables an agent runs belong to root",
    );
  });
});

/**
 * Where the tools `UF_PY_TOOLS` names land, pinned across the same three files
 * for the same reason — and one the gh block does not carry, because the two
 * mechanisms fail differently.
 *
 * A `gh` extension that went missing on the rebuild is at least an `unknown
 * command`. These are invoked by a *plugin's hooks*, and a hook body ends in
 * `|| true`: a command that is not there makes the hook exit 0 having done
 * nothing, so a plugin announcing itself on session start keeps announcing
 * itself against a tool that was discarded. That is what was measured on this
 * install before any of this existed — 213 sessions told a plugin was active
 * with the command absent — and it is what a path moving in one of these three
 * files would restore, wearing a configuration variable that says it is fixed.
 *
 * The image's `PATH` is the fourth thing that has to agree, and it is not
 * optional in the way it is for gh: `gh` resolves its own extensions, while
 * `uv` only writes launchers into a directory, and a hook finds them by `PATH`
 * or not at all. `childEnv` copies the server's environment and strips only
 * `UF_*`, `OTEL_*` and four named keys, so a `PATH` set in the image is the one
 * the CLI and its hooks run with.
 */
describe("Python tools survive the rebuild that installs them by hand does not", () => {
  const entrypoint = fs.readFileSync(path.join(root, "docker-entrypoint.sh"), "utf8");

  /** The directory the entrypoint treats as uv's, off the entrypoint itself. */
  function pyToolsVolume(): string {
    const match = /^PY_TOOLS_VOLUME=(\S+)$/m.exec(entrypoint);
    assert.ok(match, "docker-entrypoint.sh no longer names a Python tools directory");
    return match[1];
  }

  it("mounts a named volume over the directory the entrypoint installs into", () => {
    const target = pyToolsVolume();
    assert.match(
      compose,
      new RegExp(`^\\s*-\\s*[A-Za-z0-9][\\w.-]*:${target}\\s*$`, "m"),
      `${target} is not a named volume in docker-compose.yml. Without one it ` +
        `is the image's writable layer, which \`docker compose up --build\` ` +
        `discards along with every tool UF_PY_TOOLS installed.`,
    );
  });

  it("ships that directory in the image, so a fresh volume is not root's", () => {
    // Same mechanics as the gh volume: Docker copies the mount point's
    // ownership onto a fresh volume's root and never revisits it. Absent from
    // the image that root is root-owned, and every install fails on a directory
    // it cannot write.
    const target = pyToolsVolume();
    assert.match(
      dockerfile,
      new RegExp(`mkdir -p[^\\n]*(\\\\\\s*\\n[^\\n]*)*${target}`),
      `the image never creates ${target}, so the volume created over it ` +
        `belongs to root and every install fails on a directory it cannot write`,
    );
  });

  it("points uv at that directory rather than at its own defaults", () => {
    // uv's defaults are under $XDG_DATA_HOME — the writable layer, which the
    // rebuild discards. The volume is worth nothing unless uv is told to use
    // it, and being told is three variables rather than one: the tools, the
    // launchers, and any interpreter uv had to fetch.
    const target = pyToolsVolume();
    for (const key of ["UV_TOOL_DIR", "UV_TOOL_BIN_DIR", "UV_PYTHON_INSTALL_DIR"]) {
      assert.match(
        dockerfile,
        new RegExp(`${key}=${target}/`),
        `${key} does not point inside ${target}, so what it names is the ` +
          `image's writable layer and the next \`up --build\` discards it`,
      );
    }
  });

  it("puts uv's launcher directory on the PATH a hook resolves through", () => {
    // The one requirement gh does not have. `uv tool install` writes launchers
    // into UV_TOOL_BIN_DIR and stops there; nothing resolves them for a hook.
    // Off PATH, every tool this variable installs is present, correct, owned by
    // the right uid, and never found. The agents' PATH and not the image's:
    // the directory is agent-owned, and root's PATH must not search it.
    const binDir = /UV_TOOL_BIN_DIR=(\S+)/.exec(dockerfile);
    assert.ok(binDir, "the image no longer names a UV_TOOL_BIN_DIR");
    assert.ok(
      agentPathPrefix().includes(binDir[1]),
      `${binDir[1]} is not on UF_AGENT_PATH in the Dockerfile, so a plugin ` +
        `hook running the command it installed gets "not found" — and, ending ` +
        `in \`|| true\`, reports nothing at all`,
    );
  });

  it("installs as the uid that will run them, never as root", () => {
    // A tool here is an executable a hook invokes. Root-owned files in a volume
    // the agents own leave them unable to upgrade or remove what they run.
    assert.match(
      entrypoint,
      /uv_as_agent\(\)[\s\S]*?setpriv --reuid="\$UF_AGENT_UID"/,
      "docker-entrypoint.sh installs Python tools without dropping to " +
        "UF_AGENT_UID, so the executables a hook runs belong to root",
    );
  });

  it("does not split entries on commas, which belong to version specifiers", () => {
    // The one place this parts company with UF_GH_EXTENSIONS, and it is silent:
    // `cozempic>=1.8,<2` split on commas is two entries, neither installable,
    // both reported as a failed tool rather than as a mis-parsed line.
    const loop = /UF_PY_TOOLS:-[^\n]*\n(?:.*?\n)*?\s*for entry in \$\(echo "\$UF_PY_TOOLS"[^)]*\)/s.exec(
      entrypoint,
    );
    assert.ok(loop, "docker-entrypoint.sh no longer loops over UF_PY_TOOLS");
    assert.doesNotMatch(
      loop[0],
      /tr '[^']*,/,
      "the UF_PY_TOOLS loop treats a comma as a separator, which splits a " +
        "single pinned requirement into two unpinnable ones",
    );
  });
});

/**
 * The stacks carrier, pinned across the three files that have to agree — and
 * one assertion that is not about agreement at all.
 *
 * The first two are the gh and Python blocks above, one mechanism over: a
 * declarations directory the operator writes on the host, a named volume the
 * applier writes inside the container, and a `PATH` that makes the second
 * reachable. Any one of the three moving leaves a container that boots,
 * installs the stacks, reports them installed, and hands an agent `command not
 * found`.
 *
 * **The third is different and is the reason this block exists.** `C1`: the
 * image ships nothing under `/var/lib/uf-stacks`, ever. A named volume takes
 * its contents from the image exactly once, at creation, so a file the image
 * puts at that mount point is visible on a reviewer's **fresh** install and
 * masked on every install that already exists. Somebody adding a `mkdir -p` or
 * a `COPY` there would see it work, and so would every reviewer who tested it
 * the same way; the installs where it silently does nothing are everybody
 * else's. Nothing but this assertion catches that, which is why it is written
 * as "no path under it at all" rather than as a list of the ways to break it.
 */
describe("stacks reach an agent, and the image ships none of them", () => {
  const entrypoint = fs.readFileSync(path.join(root, "docker-entrypoint.sh"), "utf8");

  /** The two paths, off the entrypoint, which is what actually uses them. */
  function stacksPath(variable: string): string {
    const match = new RegExp(`^${variable}=(\\S+)$`, "m").exec(entrypoint);
    assert.ok(match, `docker-entrypoint.sh no longer names ${variable}`);
    return match[1];
  }

  it("binds the declarations read-only from the host, and never from a mount an agent writes", () => {
    // Read-only because the container has no business editing a declaration,
    // and off the host rather than out of /workspace because agents write
    // there — a declaration an agent can edit is a way for one run to install
    // software into every later run, and no sentence fixes that.
    const target = stacksPath("STACKS_DECLARATIONS_DIR");
    assert.match(
      compose,
      new RegExp(`^\\s*-\\s*\\$\\{UF_STACKS_DIR:-[^}]+\\}:${target}:ro\\s*$`, "m"),
      `${target} is not a read-only bind of a host directory in ` +
        `docker-compose.yml, so the stacks an operator declared either never ` +
        `reach the container or are writable from inside it`,
    );
  });

  it("holds the app's copy of the declarations path to the entrypoint's own", () => {
    // `src/lib/stacks.ts` carries the path so the detail page can say where a
    // stack was read from; it cannot import the applier, which is where the
    // path is actually used, because the runtime image ships `scripts/` without
    // `src/`. So it is a copy, and a copy drifts silently in both directions —
    // `backupRestore.test.ts`'s grounds for `STALE_MS`, one pair of files over.
    // What it costs here is a page telling an operator to go and edit a
    // directory that does not exist, which is the one instruction on that page.
    const source = fs.readFileSync(path.join(root, "src", "lib", "stacks.ts"), "utf8");
    const declared = /^export const STACKS_DECLARATIONS_DIR = "([^"]+)";$/m.exec(source);
    assert.ok(declared, "stacks.ts no longer declares STACKS_DECLARATIONS_DIR where this test can read it");
    assert.equal(
      declared[1],
      stacksPath("STACKS_DECLARATIONS_DIR"),
      "stacks.ts and docker-entrypoint.sh disagree about where declarations are read from",
    );
  });

  it("mounts a named volume over the directory the applier installs into", () => {
    const target = stacksPath("STACKS_VOLUME");
    assert.match(
      compose,
      new RegExp(`^\\s*-\\s*[A-Za-z0-9][\\w.-]*:${target}\\s*$`, "m"),
      `${target} is not a named volume in docker-compose.yml. Without one it ` +
        `is the image's writable layer, which \`docker compose up --build\` ` +
        `discards along with every binary a stack installed`,
    );
  });

  it("puts the toolbox first on the agents' PATH", () => {
    // First rather than last, so a stack wins over a copy in /usr/local/bin and
    // an operator who declared a version gets the version they declared. In the
    // image rather than the entrypoint because it has to be final before the
    // server starts, which builds every agent child's PATH from it; and on the
    // agents' PATH alone, because root's must not search a directory whose
    // contents a stack's author chose.
    const target = stacksPath("STACKS_VOLUME");
    assert.equal(
      agentPathPrefix()[0],
      `${target}/bin`,
      `${target}/bin is not first on UF_AGENT_PATH in the Dockerfile, so every ` +
        `binary a stack links is present, correct, and never found`,
    );
  });

  it("ships the applier in the image, since nothing mounts this repository there", () => {
    assert.match(
      dockerfile,
      /COPY scripts\/apply-stacks\.mjs/,
      "the image does not carry scripts/apply-stacks.mjs, so the entrypoint's " +
        "applier block runs a file that is not there and every stack is silently absent",
    );
  });

  it("ships nothing under the volume — the one breach that is invisible to whoever makes it", () => {
    const target = stacksPath("STACKS_VOLUME");
    const offending = dockerfile
      .split("\n")
      .map((line, index) => ({ line, number: index + 1 }))
      .filter(({ line }) => !line.trimStart().startsWith("#"))
      .filter(({ line }) => line.includes(target))
      // The one legitimate mention: the agents' PATH names the directory and
      // creates nothing. Everything else — a mkdir, a COPY, a RUN, a WORKDIR, a
      // VOLUME — puts something at a mount point a volume will copy exactly once.
      .filter(({ line }) => !new RegExp(`^ENV UF_AGENT_PATH="${target}/bin:[^"]*\\$\\{PATH\\}"$`).test(line.trim()));
    assert.deepEqual(
      offending.map(({ number, line }) => `${number}: ${line.trim()}`),
      [],
      `the Dockerfile names a path under ${target} outside its ENV UF_AGENT_PATH line. A ` +
        `named volume takes its contents from the image exactly once, at ` +
        `creation, so whatever this puts there is visible on a fresh install ` +
        `and masked on every install that already exists — which means it works ` +
        `for whoever tested it and silently does nothing for everybody else`,
    );
  });

  it("runs the applier before the server, not after it", () => {
    // The only window in the container's life with no agent process alive, and
    // the reason PATH can be a constant. After `exec "$@"` there is no
    // entrypoint left to run anything.
    const applier = entrypoint.indexOf("apply-stacks.mjs");
    const handoff = entrypoint.lastIndexOf('exec "$@"');
    assert.notEqual(applier, -1, "docker-entrypoint.sh no longer runs the stack applier");
    assert.ok(
      applier < handoff,
      "the stack applier runs after the server is exec'd, which is to say never",
    );
  });
});

/**
 * Root's `PATH`, which is not the agents'.
 *
 * Everything that runs as root here looks its tools up by name: the entrypoint
 * (`chown` and `stat` first, then `node` for the applier, the relay and
 * `exec "$@"`, which is the server), and the
 * `docker compose exec usagefoundry node scripts/backup-db.mjs` the backup guide
 * puts in cron. The image used to put the stacks' `bin/` and the agent-owned
 * `/home/node/pytools/bin` first on the one `PATH` all of them shared, so a
 * `node` an agent wrote there ran as root on the next boot (board task
 * `aff25da4`). Those two now live on `UF_AGENT_PATH`, which the server hands
 * only to the children it drops to the agent uid, and these pin the other half:
 * the `PATH` root inherits names no directory anything but root can write.
 * Nothing else would notice — a planted `node` that forwards to the real one
 * boots, serves, and passes every other test here.
 */
describe("root's PATH names no directory an agent or a stack can write", () => {
  const entrypoint = fs.readFileSync(path.join(root, "docker-entrypoint.sh"), "utf8");

  /**
   * Written by something other than root: the agents' home and its volumes,
   * the stacks' toolbox, the workspace mounts and scratch — and an empty or
   * relative entry, which is whatever directory root happens to be in.
   */
  function writableByOthers(entry: string): boolean {
    if (!entry.startsWith("/")) return true;
    return ["/home", "/var/lib/uf-stacks", "/workspace", "/tmp"].some(
      (dir) => entry === dir || entry.startsWith(`${dir}/`),
    );
  }

  it("calls the agents' own directories what they are, so the checks below measure something", () => {
    for (const dir of agentPathPrefix()) {
      assert.ok(
        writableByOthers(dir),
        `UF_AGENT_PATH puts ${dir} ahead of root's PATH and this test does not count it as ` +
          `writable by others — either it is root's and has no reason to be agents-only, or ` +
          `the predicate above is missing a directory`,
      );
    }
  });

  it("states root's PATH before the entrypoint runs its first command", () => {
    const commands = entrypoint
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"));
    const assignment = /^PATH=(\S+)$/.exec(commands[0]);
    assert.ok(
      assignment,
      `docker-entrypoint.sh starts with \`${commands[0]}\` rather than setting PATH, so ` +
        `everything it runs as root resolves through whatever PATH it inherited`,
    );
    assert.equal(commands[1], "export PATH", "the entrypoint sets PATH without exporting it, so `exec \"$@\"` hands the server the inherited one");
    const unsafe = assignment[1].split(":").filter(writableByOthers);
    assert.deepEqual(unsafe, [], `root's PATH in docker-entrypoint.sh searches ${unsafe.join(", ")}`);
  });

  it("never gives root another PATH further down", () => {
    const reassigned = entrypoint
      .split("\n")
      .map((line, index) => ({ line, number: index + 1 }))
      .filter(({ line }) => /^\s*(?:export\s+)?PATH=/.test(line))
      .slice(1);
    assert.deepEqual(
      reassigned.map(({ number, line }) => `${number}: ${line.trim()}`),
      [],
      "docker-entrypoint.sh reassigns PATH after stating root's, so what it runs as root from there on " +
        "resolves through a PATH this test has not read",
    );
  });

  it("keeps both off the image's own PATH, which every `docker compose exec` inherits as root", () => {
    const values = [...dockerfile.replace(/\\\n/g, " ").matchAll(/^\s*ENV\s+(.*)$/gm)].flatMap((m) =>
      [...m[1].matchAll(/(?:^|\s)PATH=(?:"([^"]*)"|(\S+))/g)].map((e) => e[1] ?? e[2]),
    );
    const unsafe = values
      .flatMap((value) => value.split(":"))
      .filter((entry) => entry !== "${PATH}")
      .filter(writableByOthers);
    assert.deepEqual(
      unsafe,
      [],
      `the Dockerfile puts ${unsafe.join(", ")} on the image's PATH. Root inherits that ` +
        `in every \`docker compose exec\` and every HEALTHCHECK; the agents' directories belong on UF_AGENT_PATH`,
    );
  });
});

/**
 * What the boot runs at the agent uid, and what it hands that process (board
 * task `7e2073d5`).
 *
 * `gh_as_agent` and `uv_as_agent` drop to UF_AGENT_UID to install what
 * UF_GH_EXTENSIONS and UF_PY_TOOLS name, and the word after `setpriv` decides
 * whether the drop takes anything away. `env` without `-i` handed the dropped
 * process the entrypoint's whole environment — UF_AUTH_TOKEN,
 * ANTHROPIC_ADMIN_KEY, the GitHub tokens — which a process at the agents' own
 * uid publishes in /proc/<pid>/environ, and which every build backend an sdist
 * names then ran holding. And `env PATH=… uv` looked `uv` up on the PATH it had
 * just been given, the agents', whose second entry is the pytools volume any
 * work cycle writes: a `uv` left there ran at every later boot with all of it.
 *
 * Against 50d60d8 the first two cases fail on the dropped branches of those two
 * helpers, `docker-entrypoint.sh:179` and `:255`. The branches beside them
 * (`:181`, `:257`) run without `setpriv` because UF_AGENT_UID is unset, which
 * is the arrangement where every agent child is root as well, and this reads
 * none of them.
 *
 * Over text, because there is no Docker here. Comment lines are dropped and
 * continuation lines joined, so what is read is the command the shell runs.
 */
describe("what the boot runs at the agent uid holds no credential and is not looked up on the agents' PATH", () => {
  const entrypoint = fs.readFileSync(path.join(root, "docker-entrypoint.sh"), "utf8");

  /** Every `setpriv … env …`, as the words after `env` and the line `env` is on. */
  function droppedEnvCommands(): { line: number; words: string[] }[] {
    const found: { line: number; words: string[] }[] = [];
    let words: { word: string; line: number }[] = [];
    entrypoint.split("\n").forEach((text, index) => {
      if (/^\s*#/.test(text)) return;
      const continued = /\\\s*$/.test(text);
      for (const match of text.replace(/\\\s*$/, "").matchAll(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)) {
        words.push({ word: match[0], line: index + 1 });
      }
      if (continued) return;
      const setpriv = words.findIndex(({ word }) => word === "setpriv");
      let next = setpriv + 1;
      while (setpriv !== -1 && words[next]?.word.startsWith("--")) next++;
      if (setpriv !== -1 && words[next]?.word === "env") {
        found.push({ line: words[next].line, words: words.slice(next + 1).map(({ word }) => word) });
      }
      words = [];
    });
    return found;
  }

  /** The program `env` runs: the first word that is neither `-i` nor an assignment. */
  function programOf(words: string[]): string {
    return words.find((word) => word !== "-i" && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) ?? "";
  }

  const show = ({ line, words }: { line: number; words: string[] }) => `${line}: env ${words.join(" ")}`;

  it("finds the helpers it is about, so the checks below measure something", () => {
    const programs = droppedEnvCommands().map(({ words }) => path.basename(programOf(words)));
    for (const tool of ["gh", "uv"]) {
      assert.ok(
        programs.includes(tool),
        `no \`setpriv … env … ${tool}\` was found in docker-entrypoint.sh (found: ${programs.join(", ")}), ` +
          `so the cases below no longer read the helper that installs with it`,
      );
    }
  });

  it("hands the dropped process an allowlist rather than the entrypoint's environment", () => {
    const inherited = droppedEnvCommands().filter(({ words }) => words[0] !== "-i");
    assert.deepEqual(
      inherited.map(show),
      [],
      "docker-entrypoint.sh drops to UF_AGENT_UID with `env` rather than `env -i`, so the process " +
        "holds UF_AUTH_TOKEN, ANTHROPIC_ADMIN_KEY and the GitHub tokens in an environ the agents' " +
        "uid can read, and runs whatever an install executes with them",
    );
    const credentials = droppedEnvCommands().filter(({ words }) =>
      words.some((word) => /^(?:UF_\w+|ANTHROPIC_ADMIN_KEY)=/.test(word)),
    );
    assert.deepEqual(credentials.map(show), [], "a dropped helper's allowlist names this app's own credential");
  });

  it("names what it runs by absolute path rather than on the PATH it hands over", () => {
    const looked = droppedEnvCommands().filter(({ words }) => {
      return !programOf(words).startsWith("/");
    });
    assert.deepEqual(
      looked.map(show),
      [],
      "docker-entrypoint.sh has `env` look a dropped helper's program up by name, on the PATH " +
        "it was just given — for uv that was the agents', where a file any work cycle left in " +
        "/home/node/pytools/bin comes first and outlives the restart",
    );
  });

  it("names a path the image installs, rather than one nothing puts there", () => {
    const programs = droppedEnvCommands()
      .map(({ words }) => programOf(words))
      .filter((program) => program.startsWith("/"));
    for (const program of programs) {
      const escaped = program.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      assert.match(
        dockerfile,
        new RegExp(String.raw`^\s*install\b[^\n]*\s${escaped}(?=[;\s]|$)`, "m"),
        `docker-entrypoint.sh runs ${program} at the agent uid and the Dockerfile installs ` +
          `nothing there, so every boot reports the install failed and installs nothing`,
      );
    }
  });
});

describe("TokenEconomizer is in the image, because the run loop passes its plugin directory every cycle", () => {
  /**
   * The three-file agreement behind the bundled plugin. Its absence is silent:
   * a `--plugin-dir` naming a directory the image never built is not an error
   * the run loop reads, it is a cycle that runs without the hooks and a bill
   * that says nothing. So the path `tokenEconomizer.ts` hands the CLI, the path
   * the Dockerfile fetches into and the volume that holds its state have to be
   * the same paths, and a rename in one file alone produces exactly that.
   */
  const module = fs.readFileSync(path.join(root, "src/lib/tokenEconomizer.ts"), "utf8");

  function constantOf(name: string): string {
    const match = new RegExp(`^export const ${name} = "([^"]+)";$`, "m").exec(module);
    assert.ok(match, `tokenEconomizer.ts no longer names ${name}`);
    return match[1];
  }

  const mounts = () =>
    [...compose.matchAll(/^\s*-\s*[A-Za-z0-9][\w.-]*:(\/\S+?)(?::\w+)?\s*$/gm)].map((m) => m[1]);

  it("fetches TokenEconomizer into the directory the run loop loads it from", () => {
    const target = constantOf("TOKENECONOMIZER_ROOT");
    assert.ok(
      dockerfile.includes(`git init -q ${target}`),
      `The Dockerfile does not fetch into ${target}, which is where ` +
        `tokenEconomizer.ts points \`--plugin-dir\`. Every cycle would load a ` +
        `plugin directory that does not exist and run without the hooks.`,
    );
  });

  it("keeps that directory off every named volume", () => {
    // A volume takes its contents from the image exactly once, at creation, so
    // code placed underneath a mount point is masked by whatever an existing
    // volume holds: it would build, pass every other test here, and be absent at
    // runtime on any machine that had already created the volume. The state
    // directory is the part that belongs on a volume; the code is not.
    const target = constantOf("TOKENECONOMIZER_ROOT");
    for (const mount of mounts()) {
      assert.ok(
        target !== mount && !target.startsWith(`${mount}/`),
        `${target} is under the named volume mounted at ${mount}. A volume ` +
          `takes the image's contents only when it is first created, so on any ` +
          `machine whose volume already exists the build would be masked and ` +
          `TokenEconomizer would silently not be there.`,
      );
    }
  });

  it("pins the checkout to a commit, not a branch", () => {
    // Its hooks run inside every cycle, so an unpinned rebuild would change what
    // they do to every run's context with nothing announcing it.
    const match = /^ARG TOKENECONOMIZER_REF=(\S*)$/m.exec(dockerfile);
    assert.ok(match, "the Dockerfile no longer takes a TOKENECONOMIZER_REF");
    assert.match(
      match[1],
      /^[0-9a-f]{40}$/,
      `TOKENECONOMIZER_REF defaults to "${match[1]}", which is not a full commit sha.`,
    );
  });

  it("lets an operator build without it, rather than only by editing the image", () => {
    // The escape hatch for a build host that cannot reach GitHub. `${VAR-default}`
    // and deliberately not `${VAR:-default}`: an explicitly empty
    // TOKENECONOMIZER_REF has to stay empty, and the colon form would
    // substitute the default right back over it.
    assert.match(
      compose,
      /TOKENECONOMIZER_REF:\s*"\$\{TOKENECONOMIZER_REF-[^}]*\}"/,
      "docker-compose.yml must pass TOKENECONOMIZER_REF through with ${VAR-default}, " +
        "or `TOKENECONOMIZER_REF=` in .env cannot switch the bundling off.",
    );
  });

  it("puts its state directory on a named volume, owned by the agents' uid in the image", () => {
    // The hooks run as the agent uid and write what they learn here. In the
    // writable layer that is discarded by every `docker compose up --build`; and
    // a directory the image does not create would be root's on a fresh volume,
    // which the hooks then cannot write — silently, since a hook failing to
    // persist state does not fail the cycle.
    const home = constantOf("TOKENECONOMIZER_HOME");
    assert.ok(
      mounts().includes(home),
      `${home} is not a named volume in docker-compose.yml, so the hooks' state ` +
        `is the image's writable layer and a rebuild discards it.`,
    );
    const made = dockerfile
      .replace(/\\\n/g, " ")
      .split("\n")
      .find((line) => /^RUN mkdir -p\b/.test(line));
    assert.ok(made, "the Dockerfile no longer has a `RUN mkdir -p` for the agents' directories");
    assert.ok(
      made.split(/\s+/).includes(home),
      `the Dockerfile's mkdir list does not create ${home}, so a fresh volume ` +
        `mounted there takes root's ownership instead of node's.`,
    );
  });
});

/**
 * The sandbox switch, pinned across the four files that have to agree for it to
 * mean anything — and, first, for it to stay *off*.
 *
 * Same grounds as the gh block above, one boundary over and with more at stake
 * in both directions. `UF_SANDBOX` is read by `docker-entrypoint.sh` and by
 * nothing in the app, so a variable an operator sets in `.env` reaches the
 * container only if compose forwards it: dropped, it is a security control
 * switched on in a file, never written, and never applied — the
 * `UF_WORKSPACE_5_NAME` silence wearing a policy. The path is the same shape of
 * agreement pointing the other way: `src/lib/sandbox.ts` reports what confines
 * this install by *reading that file*, so a path that moves in one of the two
 * makes an install with a live policy report that it has none, which is the one
 * thing that row exists to prevent.
 *
 * And the direction this run had to get right at all: the switch ships off, and
 * `security_opt` ships commented. An uncommented seccomp line would make every
 * stock `docker compose up` depend on a profile file the daemon may reject, for
 * a sandbox nobody asked for. That reading is now measured rather than argued:
 * with the profile applied `bwrap` starts and without it the same command fails
 * at both uids, so the line decides something on every install that has one.
 * An operator who wants it puts it in a `docker-compose.override.yml`, which is
 * why this assertion did not have to move to enable a sandbox here. Docker is
 * not available where these tests run, so this pins the files against each
 * other; `docs/verification.md` carries the commands that check the behaviour,
 * and two of them now have answers.
 *
 * The forwarding assertion below is no longer about `UF_SANDBOX` alone. It
 * covers every `UF_` name the entrypoint reads, because the one that went
 * missing was the one no prefix had been written for.
 */
describe("the sandbox ships off, and its switch reaches the container", () => {
  const entrypoint = fs.readFileSync(path.join(root, "docker-entrypoint.sh"), "utf8");

  it("forwards every variable the entrypoint reads and nothing else supplies", () => {
    // Derived from the three files rather than listed here, and twice widened.
    // It matched the `UF_SANDBOX` prefix until `UF_LOCK_CLAUDE_HOME` — the
    // other half of that same sandbox — shipped unforwarded past it (#125); it
    // matched `UF_` until `RELAY_PORT`, read by the entrypoint at the line that
    // tells an operator which URL to point `UF_WEBHOOK_URL` at, did the same
    // (#186). A prefix only ever covers the variables somebody already thought
    // of, so there is none left: every name the script reads must come from
    // somewhere, and the two somewheres that are not compose are the script's
    // own assignments and the image's `ENV`. Both are derived too, so a new
    // local or a new `ENV` needs no edit here — only a new *operator* variable
    // does, which is the one case this exists to catch.
    const source = entrypoint.replace(/^\s*#.*$/gm, "");
    const read = new Set(
      [...source.matchAll(/\$\{?([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]),
    );
    assert.ok(read.size > 0, "docker-entrypoint.sh no longer reads any variable");

    // A `NAME=value \` line is one of a command's environment prefixes — the
    // uv helper's launch is written that way — not a variable this script gave
    // itself, so a trailing continuation disqualifies the match.
    const assigned = new Set(
      [...source.matchAll(/^[ \t]*(?:export[ \t]+)?([A-Z][A-Z0-9_]*)=(.*)$/gm)]
        .filter((m) => !m[2].endsWith("\\"))
        .map((m) => m[1]),
    );
    // `\<newline>` continuations first, or only the first name of a multi-line
    // `ENV` is seen and `DATA_DIR` reads as an operator variable nobody forwards.
    const imageEnv = new Set(
      [...dockerfile.replace(/\\\n/g, " ").matchAll(/^\s*ENV\s+(.*)$/gm)].flatMap((m) =>
        [...m[1].matchAll(/([A-Z][A-Z0-9_]*)=/g)].map((e) => e[1]),
      ),
    );
    assert.ok(imageEnv.has("DATA_DIR"), "the Dockerfile's ENV block no longer parses");

    const forwarded = new Set(environmentKeys().keys());
    const dropped = [...read].filter(
      (name) => !assigned.has(name) && !imageEnv.has(name) && !forwarded.has(name),
    );
    assert.deepEqual(
      dropped,
      [],
      `docker-compose.yml does not forward ${dropped.join(", ")}, so setting ` +
        `${dropped.length === 1 ? "it" : "them"} in .env changes nothing at all — ` +
        `an operator would be reading a variable they set against a fleet that ` +
        `never saw it.`,
    );
  });

  it("forwards every variable the Discord relay reads", () => {
    // The relay is a second process with its own configuration, started by the
    // entrypoint with no environment of its own (`docker-entrypoint.sh`, the
    // DISCORD_WEBHOOK_URL block), so it inherits exactly this `environment:`
    // block and nothing else. The assertion above cannot see `RELAY_BIND` at
    // all — the entrypoint never reads it — and that is the half of #186 that
    // stayed unforwarded longest.
    const relay = fs.readFileSync(path.join(root, "scripts", "discord-relay.mjs"), "utf8");
    const read = new Set(
      [...relay.matchAll(/\b(?:required|optional)Env\("([A-Z][A-Z0-9_]*)"/g)].map((m) => m[1]),
    );
    assert.ok(read.size > 0, "scripts/discord-relay.mjs no longer reads its environment");

    const forwarded = new Set(environmentKeys().keys());
    const dropped = [...read].filter((name) => !forwarded.has(name));
    assert.deepEqual(
      dropped,
      [],
      `scripts/discord-relay.mjs reads ${dropped.join(", ")} and ` +
        `docker-compose.yml forwards ${dropped.length === 1 ? "it" : "them"} ` +
        `nowhere. The relay then binds its default while UF_WEBHOOK_URL names ` +
        `what the operator set — a listener that logs a healthy start and ` +
        `receives nothing, which is what a quiet fleet also looks like.`,
    );
  });

  it("leaves all of them blank, so a stock install writes no policy", () => {
    for (const [key, value] of [...environmentKeys()].filter(([k]) =>
      k.startsWith("UF_SANDBOX"),
    )) {
      assert.equal(
        resolvedWithEmptyEnv(value),
        "",
        `docker-compose.yml gives ${key} the default "${value}". The sandbox is ` +
          `an opt-in whose failure mode is a fleet that cannot run a command, and ` +
          `nothing in the image may turn it on.`,
      );
    }
  });

  it("writes the policy where the app looks for it", () => {
    const sandboxSource = fs.readFileSync(path.join(root, "src", "lib", "sandbox.ts"), "utf8");
    const read = /MANAGED_SETTINGS_PATH\s*=\s*"([^"]+)"/.exec(sandboxSource);
    assert.ok(read, "src/lib/sandbox.ts no longer names a managed settings path");

    const written = /^MANAGED_SETTINGS_FILE="([^"]+)"$/m.exec(entrypoint);
    assert.ok(written, "docker-entrypoint.sh no longer names a managed settings file");
    assert.equal(
      written[1].replace("$MANAGED_SETTINGS_DIR", dirName(entrypoint)),
      read[1],
      "the entrypoint writes the sandbox policy somewhere src/lib/sandbox.ts does " +
        "not read, so an install with a live policy reports that it has none",
    );
  });

  /** The directory `MANAGED_SETTINGS_DIR` is set to, for the path above. */
  function dirName(source: string): string {
    const match = /^MANAGED_SETTINGS_DIR=(\S+)$/m.exec(source);
    assert.ok(match, "docker-entrypoint.sh no longer names a managed settings directory");
    return match[1];
  }

  it("carries the two dependencies a missing one of which is an error", () => {
    // The CLI's own dependency check reports a missing `bwrap` or `socat` as an
    // error rather than a warning, so an install that switched the sandbox on
    // without them meets that failure inside a tool call — which is the shape
    // of failure this image carries a compiler and `gh` to avoid.
    const packages = runtimePackages();
    for (const name of ["bubblewrap", "socat"]) {
      assert.ok(
        packages.includes(name),
        `the runtime image no longer installs ${name}, so UF_SANDBOX=1 produces a ` +
          `fleet whose every command fails on a missing sandbox dependency`,
      );
    }
    // The third is an npm global and is pinned for the reason the CLI is: this
    // adds the sandbox settings schema to what that pin protects.
    assert.match(
      runnerStage(),
      /@anthropic-ai\/sandbox-runtime@\$\{SANDBOX_RUNTIME_VERSION\}/,
      "the seccomp applier is no longer installed at a pinned version, and its " +
        "absence downgrades the network boundary on a warning",
    );
  });

  it("ships the seccomp line commented, next to a profile that exists", () => {
    assert.doesNotMatch(
      compose,
      /^\s*security_opt:/m,
      "docker-compose.yml applies a seccomp profile by default. A stock install " +
        "must not depend on a profile file the operator has not chosen to supply.",
    );
    const line = /^\s*#\s*-\s*seccomp=(\S+)\s*$/m.exec(compose);
    assert.ok(line, "docker-compose.yml no longer carries the commented seccomp line");
    assert.ok(
      fs.existsSync(path.join(root, line[1])),
      `the commented security_opt line names ${line[1]}, which this repository ` +
        `does not ship — an operator who uncomments it gets a container that ` +
        `will not start`,
    );
  });
});

/**
 * The managed policy, *run* rather than read, in both of the shapes it ships in.
 *
 * Inside a run's Bash sandbox `socket(AF_UNIX, …)` fails with EPERM before any
 * path is involved, so a Go test that listens on a Unix socket dies on
 * `listen unix …: socket: operation not permitted` — 110 results across ten
 * days, mostly one repository's. The decision to allow it is one key,
 * `sandbox.network.allowAllUnixSockets`, and the shape that makes it easy to
 * lose is the one that has no `allowedDomains`: the `network` object used to
 * exist only when a domain was named, so a key added to that object alone
 * silently reached the fleets that name domains and not the ones that do not.
 * Nothing else notices — the policy parses either way and the boot line reports
 * a sandbox that is on.
 *
 * The block is executed with `chown` and `chmod` recorded away, against a
 * scratch directory standing in for `/etc/claude-code`, and what it wrote is
 * parsed with `JSON.parse` — a policy the CLI cannot parse has its whole
 * sandbox block ignored, which takes `failIfUnavailable` with it. Whether the
 * CLI then lifts the seccomp filter is what `docs/verification/` leaves to a
 * running container.
 */
describe("the managed sandbox policy allows Unix sockets in both of its shapes", () => {
  const entrypoint = fs.readFileSync(path.join(root, "docker-entrypoint.sh"), "utf8");

  /** The `MANAGED_SETTINGS_DIR` assignment through the `fi` closing the sandbox `if`. */
  function policyBlock(): string {
    const start = entrypoint.search(/^MANAGED_SETTINGS_DIR=/m);
    assert.notEqual(start, -1, "docker-entrypoint.sh no longer names a managed settings directory");
    const end = entrypoint.slice(start).search(/^fi$/m);
    assert.notEqual(end, -1, "the sandbox policy block has no closing `fi` at column 0");
    return entrypoint.slice(start, start + end + "fi".length);
  }

  /** The keys these cases read; the policy carries more. */
  interface WrittenPolicy {
    sandbox: {
      enabled?: boolean;
      allowUnsandboxedCommands?: boolean;
      enableWeakerNestedSandbox?: boolean;
      network?: Record<string, unknown>;
      filesystem?: { denyRead?: unknown };
    };
  }

  /** One boot of that block, and the parsed policy it left behind. */
  function writtenPolicy(allowedDomains: string | undefined): WrittenPolicy {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-managed-policy-"));
    const block = policyBlock().replace(
      /^MANAGED_SETTINGS_DIR=\S+$/m,
      `MANAGED_SETTINGS_DIR='${dir}'`,
    );
    const stubs = ["chown() { :; }", "chmod() { :; }"].join("\n");
    const env: NodeJS.ProcessEnv = { ...process.env, UF_SANDBOX: "1" };
    delete env.UF_SANDBOX_ALLOWED_DOMAINS;
    if (allowedDomains !== undefined) env.UF_SANDBOX_ALLOWED_DOMAINS = allowedDomains;
    const result = spawnSync("sh", ["-c", `${stubs}\n${block}`], { encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    const file = path.join(dir, "managed-settings.json");
    assert.ok(fs.existsSync(file), `the block wrote no policy at ${file}: ${result.stderr}`);
    // JSON.parse throwing is the assertion that the file parses; the cast only
    // names the keys read below.
    return JSON.parse(fs.readFileSync(file, "utf8")) as WrittenPolicy;
  }

  it("carries the key beside a named allowlist, and keeps the list pinned to this file", () => {
    const { sandbox } = writtenPolicy("api.anthropic.com|github.com");
    assert.deepEqual(sandbox.network, {
      allowedDomains: ["api.anthropic.com", "github.com"],
      allowManagedDomainsOnly: true,
      allowAllUnixSockets: true,
    });
  });

  it("carries the key with no allowlist, and still names no domain", () => {
    // `allowedDomains` absent is "egress left alone"; an empty array would be
    // a fleet that cannot reach the API it bills against. Adding the key must
    // not turn the first into the second.
    const { sandbox } = writtenPolicy(undefined);
    assert.deepEqual(sandbox.network, { allowAllUnixSockets: true });
  });

  it("leaves the rest of the policy as it was in both shapes", () => {
    for (const domains of [undefined, "api.anthropic.com"]) {
      const { sandbox } = writtenPolicy(domains);
      assert.equal(sandbox.enabled, true);
      assert.equal(sandbox.allowUnsandboxedCommands, false);
      assert.equal(sandbox.enableWeakerNestedSandbox, true);
      assert.ok(Array.isArray(sandbox.filesystem?.denyRead), "the read deny is gone");
    }
  });
});

/**
 * `UF_LOCK_CLAUDE_HOME`'s two file-mode invariants, both of which fail silently.
 *
 * The lock gives `$CLAUDE_HOME_DIR` to root so a run cannot rewrite the
 * `settings.json` it reads its sandbox policy, hooks, permission rules and
 * environment out of between cycles. But a directory root owns 0750 is one
 * CLI 2.1.280 cannot keep a login alive in: an OAuth refresh first takes
 * `<dir>/.oauth_refresh.lock` and every credential write does `mkdir
 * <dir>/.storage-write.lock`, both beside `.credentials.json`, and both fail
 * with EACCES in a directory the agents only read (measured 2026-09-27,
 * docs/verification.md). The refresh token is then never spent, so once the
 * stored access token expires the install stops authenticating, with no line
 * anywhere saying why.
 *
 * The fix is the mode: `1770`, not `0750`. Group-writable so the agents can
 * create those two lock files and rename over their own `.credentials.json`,
 * and **sticky** so the kernel still refuses them an unlink or a rename over
 * root-owned `settings.json` — the file the lock exists to protect stays out of
 * reach even though the directory around it is now writable. Drop the group-write
 * bit and the login dies; drop the sticky bit and a run can delete `settings.json`
 * and write its own; add an "other" bit and it reaches every uid on the host.
 * None of the three is visible in a build, a boot or a page.
 *
 * The second invariant is the consequence of the first. A group-writable
 * directory is one a run can create new entries in, so a `settings.json` that
 * does not exist is one a run can create and own — the lock would be closing a
 * file that is not there. The entrypoint therefore creates it, root-owned, when
 * it is missing, which the 0750 layout never had to.
 */
describe("UF_LOCK_CLAUDE_HOME lets a login renew while settings.json stays root's", () => {
  const entrypoint = fs
    .readFileSync(path.join(root, "docker-entrypoint.sh"), "utf8")
    .replace(/^\s*#.*$/gm, "");

  /** Every `chmod <octal> "$CLAUDE_HOME_DIR"` in the script, as parsed modes. */
  function homeDirModes(): number[] {
    return [...entrypoint.matchAll(/\bchmod\s+(\d{3,4})\s+"\$CLAUDE_HOME_DIR"/g)].map(
      (m) => parseInt(m[1], 8),
    );
  }

  it("locks the directory group-writable and sticky, so a refresh works and settings.json does not", () => {
    const modes = homeDirModes();
    assert.ok(
      modes.length > 0,
      "docker-entrypoint.sh no longer chmods $CLAUDE_HOME_DIR, so nothing here " +
        "can speak for the mode the lock applies",
    );
    // The lock's own mode is the one carrying the sticky bit; the other chmod of
    // this directory is the off-switch's 0700 hand-back, which must not.
    const locked = modes.find((mode) => (mode & 0o1000) !== 0);
    assert.ok(
      locked !== undefined,
      `docker-entrypoint.sh chmods $CLAUDE_HOME_DIR to ${modes
        .map((m) => m.toString(8))
        .join(", ")} and none sets the sticky bit. Without it a run can unlink ` +
        `root-owned settings.json from the now group-writable directory and write ` +
        `its own, which is the whole boundary the lock exists to hold.`,
    );
    assert.equal(
      locked & 0o020,
      0o020,
      `the lock chmods $CLAUDE_HOME_DIR to ${locked.toString(8)}, which is not ` +
        `group-writable. CLI 2.1.280 cannot take .oauth_refresh.lock or ` +
        `.storage-write.lock in a directory the agents only read, so the login ` +
        `silently stops renewing once the access token expires.`,
    );
    assert.equal(
      locked & 0o070,
      0o070,
      `the lock chmods $CLAUDE_HOME_DIR to ${locked.toString(8)}, so the agents' ` +
        `group cannot read, write and enter it — projects/ (every usage figure) ` +
        `is reached through this directory.`,
    );
    assert.equal(
      locked & 0o007,
      0,
      `the lock chmods $CLAUDE_HOME_DIR to ${locked.toString(8)}, which grants ` +
        `"other" access. On the operator's host this is their own ~/.claude, and ` +
        `it was 0700 before the lock ran.`,
    );
  });

  it("creates settings.json root-owned when it is missing, so a run cannot plant its own", () => {
    // The 0750 layout could leave a missing settings.json alone: the agents
    // could not create one in a directory they only read. A group-writable
    // directory removes that, so the file has to be brought into existence and
    // taken by root, or the lock closes a policy source that is not there.
    assert.match(
      entrypoint,
      />\s*"\$claude_home_settings"/,
      "docker-entrypoint.sh no longer creates $claude_home_settings when it is " +
        "absent. With the directory group-writable, a run can then create " +
        "~/.claude/settings.json itself, own it, and put a sandbox policy or a " +
        "hook in it that every later session reads.",
    );
    assert.match(
      entrypoint,
      /chown\s+"\$claude_home_root"\s+"\$claude_home_settings"/,
      "docker-entrypoint.sh no longer gives $claude_home_settings to root, so the " +
        "file it locks stays owned by the uid every agent runs as.",
    );
  });
});

/**
 * The Discord relay's three files agreeing, and the third assertion is the one
 * that matters.
 *
 * `notify.ts` sends one generic signed body and will not learn a vendor's shape,
 * so reaching Discord needs a process in between; that process now lives in this
 * image and is started by the entrypoint, because the arrangement it replaces —
 * an operator running it beside the container — failed twice in a row by simply
 * not being running, which is silent at the sending end and at the receiving
 * one. What is pinned here is the agreement between the path the Dockerfile
 * copies to, the path the entrypoint runs, and the condition that starts it.
 *
 * **The unset is the reason this block is a test rather than a comment.**
 * `orchestrator.ts` builds every agent's environment as `{ ...process.env }`, so
 * a variable the server process still holds is one every unattended agent can
 * read, and `DISCORD_WEBHOOK_URL` posts to a channel on possession alone. The
 * entrypoint therefore hands it to the relay and removes it before `exec`. A
 * later edit that reorders those two lines, or that drops the `unset` while
 * keeping everything working, is invisible in every other way: the channel still
 * receives its notifications, and the credential is merely also readable by
 * twenty-five unattended models.
 */
describe("the Discord relay ships, starts, and does not leak its credential", () => {
  const entrypoint = fs.readFileSync(path.join(root, "docker-entrypoint.sh"), "utf8");
  const RELAY_PATH = "/app/scripts/discord-relay.mjs";

  it("copies the relay into the image the entrypoint runs it from", () => {
    assert.match(
      dockerfile,
      /^COPY .*scripts\/discord-relay\.mjs .*\.\/scripts\/$/m,
      `the image no longer ships scripts/discord-relay.mjs, so the entrypoint ` +
        `starts a relay that is not there and every notification is lost with ` +
        `"fetch failed" — the app records the attempt and nothing else says why`,
    );
    assert.ok(
      fs.existsSync(path.join(root, "scripts/discord-relay.mjs")),
      "Dockerfile copies scripts/discord-relay.mjs, which this repository does not ship",
    );
  });

  it("starts it only when DISCORD_WEBHOOK_URL names a channel", () => {
    assert.match(
      entrypoint,
      /if \[ -n "\$\{DISCORD_WEBHOOK_URL:-\}" \]; then/,
      "docker-entrypoint.sh no longer gates the relay on DISCORD_WEBHOOK_URL, " +
        "so a stock install starts a process that can only fail",
    );
    assert.ok(
      entrypoint.includes(`node ${RELAY_PATH}`),
      `docker-entrypoint.sh no longer runs ${RELAY_PATH}, the path the ` +
        `Dockerfile copies the relay to`,
    );
  });

  it("removes the credential from the environment before exec'ing the server", () => {
    const unset = entrypoint.indexOf("unset DISCORD_WEBHOOK_URL");
    assert.notEqual(
      unset,
      -1,
      "docker-entrypoint.sh no longer unsets DISCORD_WEBHOOK_URL. " +
        "orchestrator.ts spawns agents with { ...process.env }, so the server " +
        "holding it hands a channel-posting credential to every unattended agent.",
    );
    const started = entrypoint.indexOf(`node ${RELAY_PATH}`);
    assert.ok(
      started !== -1 && started < unset,
      "docker-entrypoint.sh unsets DISCORD_WEBHOOK_URL before starting the " +
        "relay, which leaves the relay with nothing to forward to",
    );
    assert.ok(
      unset < entrypoint.lastIndexOf('exec "$@"'),
      "docker-entrypoint.sh unsets DISCORD_WEBHOOK_URL after exec'ing the " +
        "server, which never runs — the variable reaches every agent",
    );
  });

  it("forwards both Discord variables from compose, or .env cannot reach them", () => {
    // There is no env_file: a key an operator writes in .env reaches this
    // container only when a line here interpolates it. The same omission that
    // configCheck.test.ts pins for every variable config.ts reads, for the two
    // it does not.
    for (const name of ["DISCORD_WEBHOOK_URL", "DISCORD_MENTION_USER_ID"]) {
      assert.match(
        compose,
        new RegExp(`^\\s*${name}: "\\$\\{${name}:-\\}"\\s*$`, "m"),
        `docker-compose.yml does not forward ${name}, so setting it in .env ` +
          `does nothing at all and the boot log says the relay is off`,
      );
    }
  });
});

/**
 * The ceiling on the container's own log, and the operator-facing page that
 * states it — the one store this app grows and does not own.
 *
 * `run_events`, the checkouts and the transcripts each have a retention
 * horizon, a figure on `/api/status` and a suggested alert. Container stdout
 * has none of the three, and it is written by this app on purpose: ten
 * structured event kinds beside the `[usagefoundry]` prose. Docker's
 * `json-file` driver keeps every line for ever unless compose says otherwise,
 * so the absence of a `logging:` block is a store with no bound at all — on the
 * same disk as the three that are bounded, and the one that will still be
 * growing after they have stopped.
 *
 * Nothing else can notice it. The compose file parses, the container starts,
 * every page works, and the evidence arrives months later as a full disk on a
 * host whose Docker directory nobody was watching. That is the same shape as
 * the `memswap_limit` and `stop_grace_period` pairs above: a value that is
 * correct in every observable way and wrong only in what it permits.
 *
 * The floor is the *bad* case rather than the ordinary one, because that is
 * what sized the number. `run.sandbox_refusal` is on stdout precisely so a
 * policy refusing every tool call is visible without opening twenty-five run
 * pages, and a cap that such a storm empties inside a shift hides the thing it
 * was widened for. So the window has to outlast one unattended night.
 */
describe("the container's log has a ceiling, and README states it", () => {
  /** Docker's `json-file` options, as an install that sets nothing gets them. */
  function logOption(name: "max-size" | "max-file"): string {
    assert.match(
      compose,
      /^\s*driver:\s*json-file\s*$/m,
      "docker-compose.yml no longer pins the json-file driver. `max-size` and " +
        "`max-file` belong to that driver alone: named without it they are " +
        "handed to whatever the daemon defaults to, and a journald or fluentd " +
        "default refuses them and the container will not start.",
    );
    return shippedDefault(name);
  }

  it("caps the stream at all, which is the whole of the defect", () => {
    const size = bytes(logOption("max-size"));
    const files = Number(logOption("max-file"));
    assert.ok(files >= 1, `max-file is "${files}", which is not a file count`);
    assert.ok(size > 0, "max-size is zero, which Docker reads as no limit");
  });

  it("keeps a refusal storm readable for longer than one unattended night", () => {
    // Both terms are this repository's own numbers. README's "Disk and
    // retention" measures ~11,000 tool events an hour at 25 concurrent runs; a
    // sandbox policy refusing all of them puts one `run.sandbox_refusal` on
    // stdout per refusal. 300 bytes is a deliberately round figure *below* the
    // 327 that shape actually encodes to inside json-file's
    // {"log":…,"stream":…,"time":…} envelope, so this is a floor rather than a
    // model — it fails on the edit that halves the cap, not on a plausible one.
    const TOOL_EVENTS_PER_HOUR = 11_000;
    const BYTES_PER_REFUSAL_LINE = 300;
    const stormBytesPerDay = TOOL_EVENTS_PER_HOUR * 24 * BYTES_PER_REFUSAL_LINE;

    const ceiling = bytes(logOption("max-size")) * Number(logOption("max-file"));
    assert.ok(
      ceiling >= stormBytesPerDay,
      `max-size x max-file is ${(ceiling / 2 ** 20).toFixed(0)} MiB, and a ` +
        `sandbox refusing every tool call at the shipped fleet writes ` +
        `${(stormBytesPerDay / 2 ** 20).toFixed(0)} MiB a day. The window has ` +
        `to outlast a night, or the storm evicts its own beginning before ` +
        `anybody reads it — which is the failure putting that line on stdout ` +
        `exists to prevent.`,
    );
  });

  it("states the same ceiling on the page an operator reads", () => {
    // The other half, and it drifts in silence: an operator who is told 100 MiB
    // and has 20 provisions, alerts and reasons about a window that is not
    // there. README's "Logs" is where the trade — a cap discards the *oldest*
    // lines, which are the ones wanted after a bad ending at 03:00 — is
    // written down, and a figure it no longer matches makes that paragraph
    // describe a different install.
    const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
    const mib = bytes(logOption("max-size")) / 2 ** 20;
    const stated = `${mib} MiB across ${Number(logOption("max-file"))} files`;
    assert.ok(
      readme.includes(stated),
      `README does not say "${stated}", which is what docker-compose.yml now ` +
        `configures. The section is "Logs"; the numbers there are what an ` +
        `operator sizes a shipper and a disk against.`,
    );
    assert.match(
      readme,
      /oldest lines/,
      "README no longer says what the cap costs. A capped log throws away the " +
        "beginning, and an operator who does not know that reads a truncated " +
        "history as a complete one.",
    );
  });
});

/**
 * Every environment-sourced credential's rotation cost is written down, and the
 * list cannot grow again without saying so.
 *
 * Nothing here asserts a behaviour, because there is no behaviour to assert:
 * `process.env` is fixed for the life of this process, so every value below
 * needs a container restart to change and none of them can be tested by
 * changing one. What can go wrong is the *record*, and it already has — the
 * notification channel arrived as five more variables read exactly the way the
 * credentials are, and the only place that fact lived was a survey somebody
 * happened to re-derive. A restart is what ends every run in flight, so an
 * operator deciding whether a leak is worth that needs the list to be complete;
 * one short by five is the same as no list.
 *
 * Held against the source rather than a second hand-written list, `namesRead`'s
 * reason one block up: a credential added to `config.ts` or to the edge gate is
 * how the next omission arrives, not an edit to the doc.
 */
describe("the rotation cost of every environment-sourced value is recorded", () => {
  const ANCHOR = "Rotating any of these is a container restart";
  const INDEX = "docs/agent/environment.md";
  const TOPICS = INDEX.replace(/\.md$/, "");

  const isDirectory = (rel: string) =>
    fs.statSync(path.join(root, rel), { throwIfNoEntry: false })?.isDirectory() ?? false;

  /**
   * The document as `CLAUDE.md` routes a reader to it, which is no longer one
   * file: past about 20 KB it is split into an index at the old path and topic
   * files under a directory of the same name. Every file beneath that directory
   * is read rather than today's topic file by name, because naming it would
   * break at the next split exactly as the single path broke at the last one —
   * the same reading `readDocument` in `docClaims.test.ts` gives.
   */
  const documentFiles = (() => {
    const found = [INDEX];
    const walk = (dir: string) => {
      const entries = fs
        .readdirSync(path.join(root, dir), { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const child = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(child);
        else if (entry.name.endsWith(".md")) found.push(child);
      }
    };
    if (isDirectory(TOPICS)) walk(TOPICS);
    return found.map((rel) => ({
      rel,
      text: fs.readFileSync(path.join(root, rel), "utf8"),
      isIndex: isDirectory(rel.replace(/\.md$/, "")),
    }));
  })();

  /**
   * Each copy of the one bullet, up to the next top-level one. An index line
   * repeats the bullet's lead claim — the anchor included — cut at about 200
   * characters and before any of the names, so a topic file's copy is read
   * wherever there is one and the index's only when nothing else carries it.
   */
  const bullets = (() => {
    const copies = documentFiles.flatMap(({ rel, text, isIndex }) => {
      const start = text.indexOf(ANCHOR);
      if (start === -1) return [];
      const rest = text.slice(start);
      const end = rest.indexOf("\n- ");
      return [{ rel, isIndex, section: end === -1 ? rest : rest.slice(0, end) }];
    });
    return copies.some((copy) => !copy.isIndex) ? copies.filter((copy) => !copy.isIndex) : copies;
  })();

  /** Empty when the bullet is gone, which the first case reports. */
  const section = bullets[0]?.section ?? "";
  const doc =
    bullets.length > 0
      ? bullets.map((bullet) => bullet.rel).join(" and ")
      : `${INDEX} or any file under ${TOPICS}/`;

  it("carries the bullet the other cases read", () => {
    assert.notEqual(
      section,
      "",
      `Neither ${INDEX} nor any file under ${TOPICS}/ carries the rotation ` +
        `bullet (anchored on "${ANCHOR}"). It is the only written statement of ` +
        `what rotating a leaked credential costs on this install; do not remove ` +
        `it without putting the enumeration somewhere a reader is routed to.`,
    );
    // The cases below read the first copy only, so a second that says
    // something else would go unchecked; docClaims fails the same way.
    const readings = new Set(bullets.map((bullet) => bullet.section.replace(/\s+/g, " ").trim()));
    assert.equal(
      readings.size,
      1,
      [
        "The rotation bullet is in more than one place, and the copies differ:",
        ...bullets.map((bullet) => `  ${bullet.rel}`),
        "  Correct whichever is stale, so the document makes one list.",
      ].join("\n"),
    );
  });

  it("names every variable config.ts reads through optionalEnv", () => {
    const configSource = fs.readFileSync(path.join(root, "src", "lib", "config.ts"), "utf8");
    const names = [
      ...configSource.matchAll(/optionalEnv\(\s*"([A-Z0-9_]+)"/g),
    ].map((m) => m[1]);
    assert.ok(names.length > 0, "no optionalEnv reads found in config.ts");

    for (const name of new Set(names)) {
      assert.ok(
        section.includes(name),
        `${name} is read through optionalEnv in config.ts and the rotation ` +
          `bullet in ${doc} does not name it. Say which of ` +
          `the three groups it is in — issued here (only a restart revokes it), ` +
          `issued elsewhere (revoke at the issuer, the restart only re-arms ` +
          `this install), or not a credential at all.`,
      );
    }
  });

  it("names every UF_ variable the edge gate reads", () => {
    const middlewareSource = fs.readFileSync(path.join(root, "src", "middleware.ts"), "utf8");
    const names = [...middlewareSource.matchAll(/process\.env\.(UF_[A-Z0-9_]+)/g)].map(
      (m) => m[1],
    );
    assert.ok(names.length > 0, "no process.env reads found in src/middleware.ts");

    for (const name of new Set(names)) {
      assert.ok(
        section.includes(name),
        `${name} is compared in the edge gate and the rotation bullet in ` +
          `${doc} does not name it. This is the group that ` +
          `matters most: the edge runtime has no node:fs and must not import ` +
          `lib/config, so a credential checked there cannot be given a source ` +
          `that changes while the process runs.`,
      );
    }
  });

  /**
   * The three this app never reads and still hands out, listed rather than
   * derived because what puts them in the list is an *absence*, and a test that
   * greps for a missing line asserts nothing: `ANTHROPIC_API_KEY` is stripped by
   * `gitEnv` alone, and `OPENAI_API_KEY` and `CODEX_API_KEY`, which all six
   * strip-list copies drop, are kept by `codexAuthEnv` (`codexAuth.ts`, the
   * Codex sign-in child), whose docblock says why. `CODEX_ACCESS_TOKEN` is not
   * here because every child, that one included, strips it. They are the easiest
   * ones to forget for the same reason.
   */
  it("names the credentials this app forwards but never reads itself", () => {
    for (const name of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY"]) {
      assert.ok(
        section.includes(name),
        `${name} reaches a child from this process's own environment and the ` +
          `rotation bullet in ${doc} does not name it. It ` +
          `rotates on the same restart as everything this app does read.`,
      );
    }
  });

  /**
   * `DISCORD_WEBHOOK_URL` is the one the server is deliberately kept from, so
   * "config.ts does not read it" is the *expected* state rather than evidence
   * it is out of scope — it is still an operator credential this deployment
   * carries, and it still needs a restart. Pinned off the entrypoint, which is
   * the file that does read it.
   */
  it("names the credential only the entrypoint holds", () => {
    const entrypoint = fs.readFileSync(path.join(root, "docker-entrypoint.sh"), "utf8");
    assert.ok(
      entrypoint.includes("DISCORD_WEBHOOK_URL"),
      "docker-entrypoint.sh no longer reads DISCORD_WEBHOOK_URL",
    );
    assert.ok(
      section.includes("DISCORD_WEBHOOK_URL"),
      "docker-entrypoint.sh launches the Discord relay with DISCORD_WEBHOOK_URL " +
        `and the rotation bullet in ${doc} does not name it.`,
    );
  });
});

/**
 * Where a local-model run's sessions live, pinned across the four places that
 * have to agree for a picked-up local run to find the session it resumes.
 *
 * `config.ts` derives the directory from `CLAUDE_CONFIG_DIR`, compose mounts a
 * volume over it, the image creates it and the entrypoint re-owns it. While it
 * was the writable layer, an `up --build` left every local run's session gone
 * and picking one up failed within a second on "No conversation found with
 * session ID". Any one of the four moving puts it back there, with nothing
 * failing until the next rebuild.
 */
describe("a local-model run's session survives the rebuild", () => {
  const entrypoint = fs.readFileSync(path.join(root, "docker-entrypoint.sh"), "utf8");

  /** The directory the entrypoint treats as the local config home. */
  function piLocalVolume(): string {
    const match = /^PI_LOCAL_VOLUME=(\S+)$/m.exec(entrypoint);
    assert.ok(match, "docker-entrypoint.sh no longer names the local Pi home");
    return match[1];
  }

  it("is the directory config.ts derives from the container's CLAUDE_CONFIG_DIR", () => {
    const configDir = /^\s*CLAUDE_CONFIG_DIR:\s*(\S+)\s*$/m.exec(compose)?.[1];
    assert.ok(configDir, "docker-compose.yml no longer sets CLAUDE_CONFIG_DIR");
    assert.equal(
      piLocalVolume(),
      path.posix.join(path.posix.dirname(configDir), ".pi-local"),
      "PI_HOME is the sibling .pi-local of CLAUDE_CONFIG_DIR, and the volume is not mounted there",
    );
  });

  it("mounts a named volume over that directory", () => {
    const target = piLocalVolume();
    assert.match(
      compose,
      new RegExp(`^\\s*-\\s*[A-Za-z0-9][\\w.-]*:${target}\\s*$`, "m"),
      `${target} is not a named volume in docker-compose.yml. Without one it ` +
        `is the image's writable layer, which \`docker compose up --build\` ` +
        `discards along with every local run's session.`,
    );
  });

  it("ships that directory in the image, so a fresh volume is not root's", () => {
    const target = piLocalVolume();
    assert.match(
      dockerfile,
      new RegExp(`mkdir -p[^\\n]*(\\\\\\s*\\n[^\\n]*)*${target}`),
      `the image never creates ${target}, so a fresh volume over it takes whatever ` +
        `owner the first write gives it`,
    );
    assert.match(
      dockerfile,
      new RegExp(`chown root:root ${target}`),
      `the image ships ${target} as the agents', who could then plant files in ` +
        `the parent of every local cycle's config directory`,
    );
  });
});

/**
 * Where the Codex sign-in lives, pinned across the places that have to agree for
 * it to survive `docker compose up --build`.
 *
 * `config.ts` defaults `CODEX_HOME` to `$HOME/.codex`, compose mounts a volume
 * there, the image creates it and the entrypoint keeps it writable by the
 * agents' group.
 * While it was the writable layer every rebuild signed the install out of Codex
 * and took every thread a Codex run resumes with it, with nothing failing until
 * the next Codex cycle reported "Not logged in".
 */
describe("the Codex sign-in survives the rebuild", () => {
  const entrypoint = fs.readFileSync(path.join(root, "docker-entrypoint.sh"), "utf8");

  /** The directory the entrypoint treats as Codex's home. */
  function codexHomeVolume(): string {
    const match = /^CODEX_HOME_VOLUME=(\S+)$/m.exec(entrypoint);
    assert.ok(match, "docker-entrypoint.sh no longer names the Codex home");
    return match[1];
  }

  it("is the default config.ts derives under the image's HOME", () => {
    const home = /^\s*HOME=(\S+?)\s*\\?$/m.exec(dockerfile)?.[1];
    assert.ok(home, "the Dockerfile no longer sets HOME");
    assert.equal(codexHomeVolume(), path.posix.join(home, ".codex"));
    assert.doesNotMatch(
      compose,
      /^\s*CODEX_HOME:/m,
      "docker-compose.yml sets CODEX_HOME, so the volume is no longer where Codex looks",
    );
  });

  it("mounts a named volume over that directory", () => {
    const target = codexHomeVolume();
    assert.match(
      compose,
      new RegExp(`^\\s*-\\s*[A-Za-z0-9][\\w.-]*:${target}\\s*$`, "m"),
      `${target} is not a named volume in docker-compose.yml, so a Codex sign-in ` +
        `is in the writable layer and \`docker compose up --build\` discards it.`,
    );
  });

  it("ships that directory in the image, so a fresh volume is one the agents can write", () => {
    const target = codexHomeVolume();
    assert.match(
      dockerfile,
      new RegExp(`mkdir -p[^\\n]*(\\\\\\s*\\n[^\\n]*)*${target.replace(/\./g, "\\.")}`),
      `the image never creates ${target}, so the volume created over it is root's ` +
        `0755 and the agent uid cannot sign in to it`,
    );
  });

});

/**
 * `CODEX_HOME` is root's and sticky, so no work cycle can take `rules/` away
 * from the server — board task `57d1c7d6`, and a privilege-separation pin.
 *
 * `rules/` holds the `pkill`/`killall` denial `codexRules.ts` writes as root,
 * and root owning `rules/` was all that protected it. That kept nothing:
 * renaming a directory is a write to the directory holding it, the image made
 * `/home/node/.codex` the agents' at 0755, and the entrypoint's hand-back ran
 * only when the volume root's owner changed, which on a stock install it never
 * does. So any work cycle could move `rules/` aside and leave a file or a
 * dangling link there, which made `prepareCodexRules` refuse every later Codex
 * cycle across restarts, or a link into its own tree, which put the denial
 * where it can edit it. Nothing fails or warns on the open shape, and Docker is
 * not here, so the image half is pinned over text.
 *
 * The entrypoint half is *run*, with `chown` and `chmod` recorded rather than
 * performed: the defect was a condition on when the block acts, which no match
 * over its text can express, and the suite is not root. What is recorded is
 * which owners and modes the boot asks for; whether the kernel grants them is
 * what `docs/verification/` leaves to a running container.
 */
describe("a work cycle cannot take the Codex denial's directory away from root", () => {
  const entrypoint = fs.readFileSync(path.join(root, "docker-entrypoint.sh"), "utf8");
  const codexHome = /^CODEX_HOME_VOLUME=(\S+)$/m.exec(entrypoint)?.[1];
  const uid = process.getuid!();
  const gid = process.getgid!();

  /** The entrypoint's `CODEX_HOME` block, from its assignment to the `fi` closing it. */
  function codexHomeBlock(): string {
    const start = entrypoint.search(/^CODEX_HOME_VOLUME=/m);
    assert.notEqual(start, -1, "docker-entrypoint.sh no longer names the Codex home");
    const end = entrypoint.slice(start).search(/^fi$/m);
    assert.notEqual(end, -1, "the Codex home block has no closing `fi` at column 0");
    return entrypoint.slice(start, start + end + "fi".length);
  }

  /**
   * One boot of that block against `home`, as the stock install: the volume
   * and everything in it already belong to `UF_AGENT_UID`, which is the state
   * the old gate read as "nothing to do".
   */
  function boot(home: string, extraStubs: string[] = []): string[] {
    return bootWithOutput(home, extraStubs).calls;
  }

  /**
   * `boot`, also returning what the block printed, with `env` over the stock
   * install's. `setpriv` is recorded and then runs the rest of its argv, since
   * the suite is not root, and the `codex` it finds is `fakeCodex`, so whether the boot
   * asks Codex and what it does with the answer is what is pinned here; what
   * the real CLI answers is `docs/verification/`'s. The boot finds `codex` on
   * root's `PATH`, so the fake goes first on it.
   */
  function bootWithOutput(
    home: string,
    extraStubs: string[] = [],
    env: Record<string, string> = {},
  ): { calls: string[]; stderr: string } {
    const calls = path.join(path.dirname(home), "calls.log");
    fs.rmSync(calls, { force: true });
    const block = codexHomeBlock().replace(
      /^CODEX_HOME_VOLUME=\S+$/m,
      `CODEX_HOME_VOLUME='${home}'`,
    );
    const stubs = [
      'chown() { printf "chown %s\\n" "$*" >> "$UF_TEST_CALLS"; }',
      'chmod() { printf "chmod %s\\n" "$*" >> "$UF_TEST_CALLS"; }',
      'setpriv() { printf "setpriv %s\\n" "$*" >> "$UF_TEST_CALLS"; ' +
        'while [ "${1#--}" != "$1" ]; do shift; done; "$@"; }',
      ...extraStubs,
    ].join("\n");
    const result = spawnSync("sh", ["-c", `${stubs}\n${block}`], {
      encoding: "utf8",
      env: {
        ...process.env,
        UF_AGENT_UID: String(uid),
        UF_AGENT_GID: String(gid),
        UF_TEST_CALLS: calls,
        PATH: `${path.dirname(fakeCodex(home))}:${process.env.PATH}`,
        ...env,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    return {
      calls: fs.existsSync(calls)
        ? fs.readFileSync(calls, "utf8").split("\n").filter(Boolean)
        : [],
      stderr: result.stderr,
    };
  }

  /**
   * A `codex` that answers `login status` as 0.153.4 did over the shapes the
   * boot has to tell apart, and logs its argv and environment beside the home,
   * since the boot hands it nothing else to write to. `[[[` gets the line the
   * real CLI printed over it; `managed` a load error that names another file;
   * `crash` no answer at all.
   */
  function fakeCodex(home: string): string {
    const bin = path.join(path.dirname(home), "bin", "codex");
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    const log = path.join(path.dirname(home), "codex.log");
    fs.writeFileSync(
      bin,
      [
        "#!/bin/sh",
        `{ printf 'argv %s\\n' "$*"; env | sed 's/^/env /'; } >> '${log}'`,
        'config="$CODEX_HOME/config.toml"',
        'case "$(head -c 16 "$config" 2>/dev/null)" in',
        '  "[[["*) echo "Error loading configuration: $config:1:3: unquoted keys cannot be empty, expected letters, numbers, \\`-\\`, \\`_\\`"; exit 1 ;;',
        '  managed*) echo "Error loading configuration: /etc/codex/managed_config.toml:1:1: invalid type"; exit 1 ;;',
        "  crash*) exit 3 ;;",
        "esac",
        "echo 'Not logged in'",
        "exit 1",
        "",
      ].join("\n"),
    );
    fs.chmodSync(bin, 0o755);
    return bin;
  }

  /** What `fakeCodex` was run with, one line per argv and variable, or null if it never ran. */
  function codexLog(home: string): string[] | null {
    const log = path.join(path.dirname(home), "codex.log");
    return fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : null;
  }

  /** A volume as the agents leave it: a sign-in, a thread, and whatever `extra` adds. */
  function scratchHome(extra?: (home: string) => void): string {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-codex-home-")));
    const home = path.join(base, ".codex");
    fs.mkdirSync(path.join(home, "sessions", "2026"), { recursive: true });
    fs.writeFileSync(path.join(home, "auth.json"), "{}");
    extra?.(home);
    return home;
  }

  /**
   * Where the boot put `name`, or null: inside a directory of its own the boot
   * made in the Codex home, which only root can enter, never at a name beside
   * it. Board task `d7c19b38`: a name beside it is one a cycle can predict from
   * the clock and plant something at first.
   */
  function movedAside(home: string, name: string): string | null {
    for (const entry of fs.readdirSync(home)) {
      if (!entry.startsWith(".moved-aside.")) continue;
      const dir = path.join(home, entry);
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      assert.equal(stat.mode & 0o777, 0o700, `${dir} is ${(stat.mode & 0o777).toString(8)}, so the agents can reach what it holds`);
      if (fs.readdirSync(dir).includes(name)) return path.join(dir, name);
    }
    return null;
  }

  /**
   * Something a cycle planted at every name the boot used to move to: the
   * epoch-stamped one, for each second `date` is stubbed to, as `kind`.
   */
  function plantAtClockNames(home: string, name: string, kind: "link" | "directory", elsewhere: string): void {
    const planted = path.join(home, `${name}.moved-aside.1234567890`);
    if (kind === "link") {
      fs.symlinkSync(elsewhere, planted);
    } else {
      fs.mkdirSync(planted);
      fs.writeFileSync(path.join(planted, "keep"), "");
    }
  }

  it("ships the Codex home root's and sticky, so a fresh volume starts that way", () => {
    assert.ok(codexHome, "docker-entrypoint.sh no longer names the Codex home");
    const reaching = chownGrants().filter(
      (g) => g.target === codexHome || codexHome.startsWith(`${g.target}/`),
    );
    const last = reaching.at(-1);
    assert.ok(last, `nothing in the runner stage chowns ${codexHome}`);
    assert.equal(
      last.target,
      codexHome,
      `the last chown to reach ${codexHome} is \`${last.owner}\` over ${last.target}, ` +
        `so a fresh volume is the agents' and a work cycle can rename rules/`,
    );
    assert.match(last.owner, /^(root|0)(:|$)/, `${codexHome} ships owned by ${last.owner}`);

    const mode = chmodGrants().filter((g) => g.target === codexHome).at(-1)?.mode;
    assert.ok(mode !== undefined, `the image never sets ${codexHome}'s mode`);
    assert.equal(mode & 0o1000, 0o1000, `${codexHome} ships ${mode.toString(8)}, not sticky`);
    assert.equal(mode & 0o002, 0, `${codexHome} ships world-writable`);
  });

  it("locks the Codex home on a boot where no owner changed", () => {
    const home = scratchHome();
    const calls = boot(home);
    for (const wanted of [
      `chown 0:${gid} ${home}`,
      `chmod 1770 ${home}`,
      `chown -R 0:0 ${home}/rules`,
      `chmod -R go-w ${home}/rules`,
    ]) {
      assert.equal(calls.includes(wanted), true, `the boot never ran \`${wanted}\`: ${JSON.stringify(calls)}`);
    }
    // A fresh volume from this image has no rules/, and a name nobody holds is
    // one the agents' group bit lets a cycle take first.
    assert.equal(fs.lstatSync(path.join(home, "rules")).isDirectory(), true);
    // And the agents' own entries are one stat each: `sessions/` grows with
    // every Codex run, and re-owning it on every boot would sit in front of
    // the healthcheck.
    assert.deepEqual(
      calls.filter((c) => c.startsWith(`chown -R ${uid}:`)),
      [],
      "re-owned entries that were already the agents'",
    );
  });

  it("puts a directory back wherever a work cycle left something else at rules/", () => {
    const leftovers: [string, (home: string) => void][] = [
      ["a link to a directory the agent owns", (home) => {
        fs.mkdirSync(path.join(home, "mine"));
        fs.symlinkSync(path.join(home, "mine"), path.join(home, "rules"));
      }],
      ["a dangling link", (home) => fs.symlinkSync("/no/such/directory", path.join(home, "rules"))],
      ["a regular file", (home) => fs.writeFileSync(path.join(home, "rules"), "x")],
    ];
    for (const [what, plant] of leftovers) {
      const home = scratchHome(plant);
      const calls = boot(home);
      const rules = fs.lstatSync(path.join(home, "rules"));
      assert.equal(rules.isDirectory() && !rules.isSymbolicLink(), true, `rules/ is still ${what}`);
      assert.notEqual(
        movedAside(home, "rules"),
        null,
        `${what} was deleted rather than moved aside where the operator can see it`,
      );
      assert.deepEqual(
        calls.filter((c) => c.includes(`${home}/mine`)),
        [],
        `the boot changed the owner or mode of what ${what} named`,
      );
    }
  });

  it("moves a leftover aside within the Codex home, never into a directory a link names", () => {
    // A name a work cycle can predict is one it can plant a link to any
    // directory at first. A plain `mv` would then have root put the cycle's own
    // file into that directory — `/etc/profile.d` as easily as anywhere — which
    // is a privilege escalation rather than a tidy-up.
    const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-codex-elsewhere-")));
    const home = scratchHome((home) => {
      fs.writeFileSync(path.join(home, "rules"), "planted");
      plantAtClockNames(home, "rules", "link", elsewhere);
    });
    boot(home, ["date() { echo 1234567890; }"]);
    assert.deepEqual(fs.readdirSync(elsewhere), [], "root moved the planted file through the link");
    assert.equal(fs.lstatSync(path.join(home, "rules")).isDirectory(), true);
  });

  it("moves a leftover at rules aside whatever a cycle planted at the names the clock predicts", () => {
    // Board task `d7c19b38`. A directory at `rules.moved-aside.<epoch>` made
    // `mv -T` of a file at `rules` fail with EISDIR, and the `mkdir` after it
    // then failed on the file, so a cycle that planted a day of seconds kept
    // every Codex cycle refused across every restart in that day.
    const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-codex-elsewhere-")));
    const home = scratchHome((home) => {
      fs.writeFileSync(path.join(home, "rules"), "planted");
      plantAtClockNames(home, "rules", "directory", elsewhere);
    });
    boot(home, ["date() { echo 1234567890; }"]);
    const rules = fs.lstatSync(path.join(home, "rules"));
    assert.equal(rules.isDirectory() && !rules.isSymbolicLink(), true, "rules/ is still the planted file");
    const aside = movedAside(home, "rules");
    assert.notEqual(aside, null, "the planted file was not moved aside");
    assert.equal(fs.readFileSync(aside!, "utf8"), "planted");
  });

  /**
   * Board task `1eff0ac8`. `config.toml` is the agents' own file, so a cycle
   * can leave anything at the name, and every Codex sign-in child fails over a
   * non-file there (measured on 0.153.4). Nothing repairs it at run time
   * without racing a running cycle, so this boot is the only thing that clears
   * it; without it a restart, which the panel tells the operator to do, would
   * change nothing. (Work cycles stopped using this file with board task
   * `27f99097`.)
   */
  it("moves aside whatever a work cycle left at config.toml that is not a file, and leaves a file alone", () => {
    const target = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-codex-config-"))), "mine.toml");
    fs.writeFileSync(target, "x = 1\n");
    const leftovers: [string, (home: string) => void][] = [
      ["a directory", (home) => fs.mkdirSync(path.join(home, "config.toml"))],
      ["a link to a file", (home) => fs.symlinkSync(target, path.join(home, "config.toml"))],
      ["a dangling link", (home) => fs.symlinkSync("/no/such/file", path.join(home, "config.toml"))],
      ["a FIFO", (home) => spawnSync("mkfifo", [path.join(home, "config.toml")])],
    ];
    for (const [what, plant] of leftovers) {
      const home = scratchHome(plant);
      boot(home);
      // `readdir`, not `existsSync`, which reads a dangling link as absent.
      assert.equal(fs.readdirSync(home).includes("config.toml"), false, `config.toml is still ${what}`);
      assert.notEqual(
        movedAside(home, "config.toml"),
        null,
        `${what} was deleted rather than moved aside where the operator can see it`,
      );
    }
    assert.equal(fs.readFileSync(target, "utf8"), "x = 1\n", "the boot changed what a link named");

    const home = scratchHome((home) => fs.writeFileSync(path.join(home, "config.toml"), "y = 2\n"));
    boot(home);
    assert.equal(fs.readFileSync(path.join(home, "config.toml"), "utf8"), "y = 2\n");
    assert.deepEqual(fs.readdirSync(home).filter((name) => name.includes("moved-aside")), []);
  });

  /**
   * Board task `e7b6d31e`. A regular `config.toml` whose owner read bit is
   * off fails every Codex sign-in child (0000 and 0200, measured on 0.153.4),
   * as one the agents do not own may, and a cycle can `chmod 000` its own. The
   * boot used to leave every regular file, so one cycle could break the
   * Settings panel until somebody renamed the file by hand. Root's file is the
   * operator's, since only root can make one, and stays, unread by Codex.
   */
  it("moves aside a regular config.toml the agents cannot own or read, and leaves root's", () => {
    const unusable: [string, number, Record<string, string>][] = [
      ["mode 0000", 0o000, {}],
      ["mode 0200", 0o200, {}],
      ["another uid's", 0o600, { UF_AGENT_UID: String(uid + 1) }],
    ];
    for (const [what, mode, env] of unusable) {
      const home = scratchHome((home) => {
        fs.writeFileSync(path.join(home, "config.toml"), "y = 2\n");
        fs.chmodSync(path.join(home, "config.toml"), mode);
      });
      const { stderr } = bootWithOutput(home, [], env);
      assert.equal(fs.readdirSync(home).includes("config.toml"), false, `a config.toml that is ${what} is still there`);
      const aside = movedAside(home, "config.toml");
      assert.notEqual(aside, null, `a config.toml that is ${what} was deleted rather than moved aside`);
      assert.equal((fs.lstatSync(aside!).mode & 0o777).toString(8), mode.toString(8), "the boot changed what it moved");
      assert.match(stderr, /which Codex's sign-in children fail on; moved it to/);
    }

    const readable = scratchHome((home) => {
      fs.writeFileSync(path.join(home, "config.toml"), "y = 2\n");
      fs.chmodSync(path.join(home, "config.toml"), 0o400);
    });
    bootWithOutput(readable);
    assert.equal(fs.readFileSync(path.join(readable, "config.toml"), "utf8"), "y = 2\n", "moved a file its owner can read");

    // `stat` reports root as the owner of `config.toml` and of nothing else,
    // since the suite cannot make a root-owned file. Unreadable and unparseable
    // both, so neither check has an excuse to touch it.
    const rootStat =
      'stat() { case "$*" in *"/config.toml") command stat "$@" | sed "s/^[0-9]*/0/" ;; ' +
      '*) command stat "$@" ;; esac; }';
    const roots = scratchHome((home) => {
      fs.writeFileSync(path.join(home, "config.toml"), "[[[");
      fs.chmodSync(path.join(home, "config.toml"), 0o200);
    });
    bootWithOutput(roots, [rootStat]);
    assert.equal(fs.readdirSync(roots).includes("config.toml"), true, "moved root's config.toml aside");
    assert.equal(codexLog(roots), null, "asked Codex about root's config.toml");
  });

  /**
   * Board task `e7b6d31e`, the parse half. `[[[`, a byte that is not UTF-8
   * and `model = 5` each make `login status` print `Error loading
   * configuration` naming the file, and every sign-in child fails the same
   * way, so the boot asks the panel's child the panel's way and moves the file
   * aside on that line. A line naming another file is not this file's fault,
   * and a child that could not answer is not a verdict.
   */
  it("moves aside a config.toml Codex cannot load, asking as the agents with none of the boot's environment", () => {
    const home = scratchHome((home) => fs.writeFileSync(path.join(home, "config.toml"), "[[["));
    const { calls, stderr } = bootWithOutput(home, [], { UF_AUTH_TOKEN: "uf-test-secret" });
    assert.equal(fs.readdirSync(home).includes("config.toml"), false, "an unloadable config.toml is still there");
    const aside = movedAside(home, "config.toml");
    assert.notEqual(aside, null, "an unloadable config.toml was deleted rather than moved aside");
    assert.equal(fs.readFileSync(aside!, "utf8"), "[[[");
    assert.match(stderr, /Codex said: Error loading configuration: .*config\.toml:1:3: unquoted keys/);

    // As the agents, after the home is theirs to traverse, with the panel's pins.
    const asked = calls.findIndex((c) => c.startsWith("setpriv "));
    assert.notEqual(asked, -1, `never dropped to the agents to ask Codex: ${JSON.stringify(calls)}`);
    assert.match(calls[asked], new RegExp(`^setpriv --reuid=${uid} --regid=${gid} --clear-groups env -i `));
    assert.ok(asked > calls.indexOf(`chmod 1770 ${home}`), "asked Codex before the home was locked");
    const log = codexLog(home)!;
    assert.ok(
      log.includes(`argv -c cli_auth_credentials_store="file" -c forced_chatgpt_workspace_id=[] login status`),
      JSON.stringify(log),
    );
    assert.ok(log.includes(`env CODEX_HOME=${home}`), JSON.stringify(log));
    assert.deepEqual(log.filter((l) => /^env UF_/.test(l)), [], "Codex was handed the boot's UF_ variables");

    for (const [what, contents, warned] of [
      ["a load error that names another file", "managed\n", null],
      ["a child that gave no answer", "crash\n", /could not ask .* whether it can load/],
      ["a file Codex loads", "y = 2\n", null],
    ] as const) {
      const home = scratchHome((home) => fs.writeFileSync(path.join(home, "config.toml"), contents));
      const { stderr } = bootWithOutput(home);
      assert.equal(fs.readFileSync(path.join(home, "config.toml"), "utf8"), contents, `moved ${what} aside`);
      if (warned) assert.match(stderr, warned);
      else assert.equal(stderr, "", `said something over ${what}`);
    }
  });

  /**
   * Board task `27f99097`. Every Codex work cycle's own home is made under
   * `.uf-cycle-homes`, which must be root's and unlistable, and the agents'
   * group bit lets a cycle put something at the name before the server does;
   * the server then refuses every Codex cycle. Root's own directory holds the
   * anchors resumes resolve threads through, so it stays whole.
   */
  it("makes .uf-cycle-homes root's and unlistable, moving aside what a cycle put there first", () => {
    for (const [what, plant] of [
      ["a directory of the agents'", (home: string) => {
        fs.mkdirSync(path.join(home, ".uf-cycle-homes"));
        fs.writeFileSync(path.join(home, ".uf-cycle-homes", "planted"), "");
      }],
      ["a link", (home: string) => fs.symlinkSync(os.tmpdir(), path.join(home, ".uf-cycle-homes"))],
      ["a file", (home: string) => fs.writeFileSync(path.join(home, ".uf-cycle-homes"), "")],
    ] as const) {
      const home = scratchHome(plant);
      const calls = boot(home);
      const homes = path.join(home, ".uf-cycle-homes");
      const stat = fs.lstatSync(homes);
      assert.equal(stat.isDirectory() && !stat.isSymbolicLink(), true, `.uf-cycle-homes is still ${what}`);
      assert.deepEqual(fs.readdirSync(homes), [], `${what} is still in use`);
      assert.notEqual(movedAside(home, ".uf-cycle-homes"), null, `${what} was deleted rather than moved aside`);
      for (const wanted of [`chown 0:0 ${homes}`, `chmod 0711 ${homes}`]) {
        assert.equal(calls.includes(wanted), true, `the boot never ran \`${wanted}\`: ${JSON.stringify(calls)}`);
      }
    }

    // Root's own, by a `stat` stub, since the suite cannot make one.
    const rootStat =
      'stat() { case "$*" in *"/.uf-cycle-homes") command stat "$@" | sed "s/^[0-9]*/0/" ;; ' +
      '*) command stat "$@" ;; esac; }';
    const home = scratchHome((home) => {
      fs.mkdirSync(path.join(home, ".uf-cycle-homes", "0123abcd"), { recursive: true });
    });
    bootWithOutput(home, [rootStat]);
    assert.deepEqual(fs.readdirSync(path.join(home, ".uf-cycle-homes")), ["0123abcd"], "root's anchors were not kept");
    assert.equal(movedAside(home, ".uf-cycle-homes"), null);

    // A home a restart cut its cycle off in is still 1770 and full of the
    // cycle's files; it is stripped to its anchor. A finished anchor is left.
    const crashed = scratchHome((home) => {
      const live = path.join(home, ".uf-cycle-homes", "live");
      const anchor = path.join(home, ".uf-cycle-homes", "anchor");
      for (const dir of [live, anchor]) {
        fs.mkdirSync(dir, { recursive: true });
        fs.symlinkSync(path.join(home, "sessions"), path.join(dir, "sessions"));
      }
      fs.symlinkSync(path.join(home, "auth.json"), path.join(live, "auth.json"));
      fs.writeFileSync(path.join(live, "config.toml"), "");
      fs.mkdirSync(path.join(live, ".tmp", "arg0"), { recursive: true });
      fs.chmodSync(live, 0o1770);
      fs.chmodSync(anchor, 0o755);
    });
    const calls = boot(crashed, [rootStat]);
    const live = path.join(crashed, ".uf-cycle-homes", "live");
    assert.deepEqual(fs.readdirSync(live), ["sessions"], "the cut-off cycle's home was not stripped to its anchor");
    assert.equal(calls.includes(`chmod 0755 ${live}`), true, JSON.stringify(calls));
    assert.equal(fs.readlinkSync(path.join(live, "sessions")), path.join(crashed, "sessions"));
    assert.equal(fs.existsSync(path.join(crashed, "auth.json")), true, "the strip went through a link");
    assert.equal(calls.includes(`chmod 0755 ${path.join(crashed, ".uf-cycle-homes", "anchor")}`), false, "touched a finished anchor");
  });

  it("moves a config.toml leftover aside whatever a cycle planted at the names the clock predicts", () => {
    // Board task `d7c19b38`. With a link or a directory at
    // `config.toml.moved-aside.<epoch>`, `mv -T` of a directory failed, so the
    // boot left it, warned, and every Codex cycle stayed refused; a cycle that
    // planted a day of seconds held that across every restart in the day. And
    // nothing may ever go through the link into the directory it names.
    for (const kind of ["link", "directory"] as const) {
      const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-codex-elsewhere-")));
      const home = scratchHome((home) => {
        fs.mkdirSync(path.join(home, "config.toml"));
        fs.writeFileSync(path.join(home, "config.toml", "planted"), "");
        plantAtClockNames(home, "config.toml", kind, elsewhere);
      });
      boot(home, ["date() { echo 1234567890; }"]);
      assert.deepEqual(fs.readdirSync(elsewhere), [], `root moved the planted directory through the ${kind}`);
      assert.equal(fs.readdirSync(home).includes("config.toml"), false, `config.toml is still a directory behind a planted ${kind}`);
      const aside = movedAside(home, "config.toml");
      assert.notEqual(aside, null, `the directory behind a planted ${kind} was not moved aside`);
      assert.deepEqual(fs.readdirSync(aside!), ["planted"]);
    }
  });
});

/**
 * `npm test` keeps its temp files in memory where the container offers it,
 * and the two halves of that are in files nothing else reads together:
 * `docker-compose.yml` mounts a tmpfs and `scripts/run-tests.mjs` looks for
 * one. Measured 2026-12-04, it is 11 s against 19 s for the suite.
 *
 * Every way of breaking it is silent in one of two directions. Rename the path
 * on either side, or mount it outside what a cycle's sandbox binds writable,
 * and the suite runs on the disk again with every test passing, which reads as
 * nothing having happened. Drop `exec`, which is not Docker's default for a
 * tmpfs, and the launcher's own check is all that keeps hundreds of cases from
 * failing on a stub they cannot spawn — so that check is held here too, with
 * the one about which mount is in force: inside bubblewrap the path is listed
 * twice, read-only from the root's bind and then writable from `/tmp`'s.
 *
 * And the launcher's three decisions are held as the functions they are. Lose
 * `TMPDIR` from the environment it builds and the suite is on the disk again;
 * admit a run the mount has no room for and every suite in it fails on
 * `ENOSPC` (measured: three runs into 394 MB); stop removing what killed runs
 * left and the mount fills with memory nobody is using. What the launcher does
 * around them — the run's own directory removed at its end — needs the mount
 * and is in `docs/verification/build-and-release.md`.
 */
describe("the test suite's temp directory in memory", () => {
  const launcher = require(path.join(root, "scripts/run-tests.mjs")) as {
    FAST_TEMP_ROOT: string;
    RUN_RESERVE_BYTES: number;
    STALE_RUN_MS: number;
    fastTempMount(mountinfo: string, root: string): null | { usable: true } | { usable: false; reason: string };
    hasRoom(freeBytes: number, runs: number): boolean;
    testEnvironment(env: Record<string, string>, dir: string | null): Record<string, string>;
    removeStaleRuns(root: string, now: number): void;
  };

  /** Compose's `tmpfs:` entries, as the path and its mount options. */
  function tmpfsMounts(): { target: string; options: string[] }[] {
    const block = /^ {4}tmpfs:\n((?: {6}- \S+\n)+)/m.exec(compose);
    assert.ok(block, "docker-compose.yml no longer has a tmpfs: list on the service");
    return block[1]
      .trim()
      .split("\n")
      .map((line) => {
        const [target, options = ""] = line.trim().replace(/^- /, "").split(":");
        return { target, options: options.split(",") };
      });
  }

  /** One `/proc/self/mountinfo` line for a mount at `target`. */
  const mounted = (target: string, options: string, type = "tmpfs") =>
    `951 950 0:185 / ${target} ${options} - ${type} ${type} rw,size=1048576k`;

  it("mounts the directory the launcher looks for", () => {
    assert.deepEqual(
      tmpfsMounts().map((mount) => mount.target),
      [launcher.FAST_TEMP_ROOT],
      "docker-compose.yml's tmpfs and scripts/run-tests.mjs's FAST_TEMP_ROOT name different " +
        "directories, so the suite's temp files are on the disk again and nothing says so",
    );
  });

  it("mounts it where a work cycle's sandbox writes, executable, with room for the shipped fleet", () => {
    const [mount] = tmpfsMounts();
    // `writeSet` in sandboxOverlay.ts names `os.tmpdir()`, and a bind carries
    // the mounts below it: anywhere else the cycle sees the tmpfs read-only.
    assert.equal(path.dirname(mount.target), "/tmp", `${mount.target} is not directly under /tmp`);
    assert.ok(mount.options.includes("exec"), "the tmpfs is not mounted exec, and Docker's default is noexec");
    const size = /^size=(\d+)g$/.exec(mount.options.find((option) => option.startsWith("size=")) ?? "");
    assert.ok(size, `the tmpfs has no size in whole gibibytes: ${mount.options.join(",")}`);
    // `maxConcurrentRuns` ships as 4, and each cycle may be in the suite at once.
    assert.ok(
      launcher.hasRoom(Number(size[1]) * 2 ** 30, 4),
      "the tmpfs has no room for four runs at the launcher's reserve, so part of the shipped fleet always tests on the disk",
    );
  });

  it("is what npm test ends in", () => {
    const scripts = (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { scripts: Record<string, string> })
      .scripts;
    assert.match(scripts.test, /&& node scripts\/run-tests\.mjs$/, `npm test no longer runs the launcher: ${scripts.test}`);
  });

  it("uses a writable, executable tmpfs and says nothing where none is mounted", () => {
    const at = launcher.FAST_TEMP_ROOT;
    const elsewhere = [mounted("/tmp", "rw,relatime", "overlay"), mounted(`${at}-other`, "rw"), mounted(`${at}/below`, "rw")];
    assert.equal(launcher.fastTempMount(elsewhere.join("\n"), at), null);
    assert.deepEqual(launcher.fastTempMount([...elsewhere, mounted(at, "rw,nosuid,nodev,relatime")].join("\n"), at), {
      usable: true,
    });
  });

  it("refuses one it could not run the suite on, with the reason", () => {
    const at = launcher.FAST_TEMP_ROOT;
    const refusal = (line: string) => {
      const mount = launcher.fastTempMount(line, at);
      assert.ok(mount !== null && !mount.usable, `${line} was taken`);
      return mount.reason;
    };
    assert.match(refusal(mounted(at, "rw,nosuid,nodev,noexec,relatime")), /noexec/);
    assert.match(refusal(mounted(at, "ro,nosuid,nodev,relatime")), /read-only/);
    assert.match(refusal(mounted(at, "rw,relatime", "overlay")), /overlay, not a tmpfs/);
  });

  it("points the tests at the run's directory over an inherited TMPDIR, and leaves the rest alone", () => {
    const inherited = { PATH: "/usr/bin", TMPDIR: "/tmp/claude-1000" };
    assert.deepEqual(launcher.testEnvironment(inherited, `${launcher.FAST_TEMP_ROOT}/r-abc`), {
      PATH: "/usr/bin",
      TMPDIR: `${launcher.FAST_TEMP_ROOT}/r-abc`,
    });
    assert.equal(launcher.testEnvironment(inherited, null), inherited);
  });

  it("admits a run only while every run in the mount has its reserve", () => {
    const reserve = launcher.RUN_RESERVE_BYTES;
    assert.equal(launcher.hasRoom(reserve, 1), true);
    assert.equal(launcher.hasRoom(reserve - 1, 1), false);
    // Three starting together into room for one and a half: none is admitted,
    // where a check of the free space alone admitted all three.
    assert.equal(launcher.hasRoom(reserve + reserve / 2, 3), false);
    assert.equal(launcher.hasRoom(3 * reserve, 3), true);
  });

  it("removes a run directory gone unstamped past the limit, and nothing else", () => {
    const mount = fs.mkdtempSync(path.join(os.tmpdir(), "uf-fast-temp-"));
    try {
      const now = Date.now();
      const aged = (name: string, ageMs: number) => {
        fs.mkdirSync(path.join(mount, name));
        fs.writeFileSync(path.join(mount, name, "left"), "x");
        const at = new Date(now - ageMs);
        fs.utimesSync(path.join(mount, name), at, at);
      };
      aged("r-killed", launcher.STALE_RUN_MS + 1_000);
      aged("r-live", launcher.STALE_RUN_MS - 60_000);
      aged("not-a-run", launcher.STALE_RUN_MS + 1_000);
      // A link under a run's name is removed as a link: what it names is not a run's to lose.
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), "uf-fast-temp-outside-"));
      fs.writeFileSync(path.join(outside, "kept"), "x");
      fs.symlinkSync(outside, path.join(mount, "r-link"));
      fs.lutimesSync(path.join(mount, "r-link"), new Date(now - 2 * launcher.STALE_RUN_MS), new Date(now - 2 * launcher.STALE_RUN_MS));
      try {
        launcher.removeStaleRuns(mount, now);
        assert.deepEqual(fs.readdirSync(mount).sort(), ["not-a-run", "r-live"]);
        assert.deepEqual(fs.readdirSync(outside), ["kept"]);
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(mount, { recursive: true, force: true });
    }
  });

  it("reads the last mount at the path, which is the one in force", () => {
    const at = launcher.FAST_TEMP_ROOT;
    const readOnly = mounted(at, "ro,nosuid,nodev,relatime");
    const writable = mounted(at, "rw,nosuid,nodev,relatime");
    assert.deepEqual(launcher.fastTempMount(`${readOnly}\n${writable}\n`, at), { usable: true });
    assert.equal(launcher.fastTempMount(`${writable}\n${readOnly}\n`, at)?.usable, false);
  });
});
