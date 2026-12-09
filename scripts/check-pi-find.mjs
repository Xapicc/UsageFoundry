// Runs Pi's own `find` tool the way a local work cycle does, and exits 1
// unless it returns paths.
//
//   node scripts/check-pi-find.mjs <pi-package-dir>
//
// The Dockerfile runs it once fd and Pi are both installed, and it can be run
// again in a live container (`docker compose exec`). It exists because a
// missing or wrong fd fails nowhere but inside a tool call: Pi's `find` asks
// `ensureTool("fd")`, which looks in Pi's bin directory — a fresh, empty agent
// directory per cycle here — then for `fd` or `fdfind` on PATH, and otherwise
// downloads one, which `--offline` forbids. Every call then returns
// "fd is not available and could not be downloaded" and the run carries on
// without being able to list a file. `fd --version` alone would not catch the
// second way it fails: Debian bookworm's `fd-find` 8.6.0 is on PATH and
// refuses the `--no-require-git` Pi passes outside a git repository.
//
// Both cases are searched, because Pi builds fd's argv differently for each.
// Node's standard library and the Pi package only: the image ships `scripts/`
// without `node_modules`.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const piPackage = process.argv[2];
if (!piPackage) {
  console.error("usage: node scripts/check-pi-find.mjs <pi-package-dir>");
  process.exit(2);
}

// What `piCycleEnv` sets, and an agent directory with no bin/ in it, so the fd
// found is the one a cycle would find on PATH rather than one Pi left behind.
process.env.PI_OFFLINE = "1";
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "check-pi-find-"));
process.env.PI_CODING_AGENT_DIR = path.join(scratch, "agent");

const { createFindToolDefinition } = await import(
  pathToFileURL(path.join(piPackage, "dist/core/tools/find.js")).href
);

function tree(root) {
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "kept.ts"), "");
  fs.writeFileSync(path.join(root, "ignored.ts"), "");
  fs.writeFileSync(path.join(root, ".gitignore"), "ignored.ts\n");
  return root;
}

const plain = tree(path.join(scratch, "plain"));
const repo = tree(path.join(scratch, "repo"));
execFileSync("git", ["init", "-q", repo]);

// Pi honours .gitignore in both cases (`--no-require-git` is what makes fd do
// so outside a repository), so the two expect the same single path.
const cases = [
  { name: "outside a git repository", dir: plain },
  { name: "inside a git repository", dir: repo },
];

let failed = false;
for (const { name, dir } of cases) {
  const tool = createFindToolDefinition(dir);
  let text;
  try {
    const result = await tool.execute("check", { pattern: "*.ts" }, undefined, undefined, { cwd: dir });
    text = result.content.map((part) => part.text).join("");
  } catch (error) {
    text = `error: ${error.message}`;
  }
  if (text === "src/kept.ts") {
    console.log(`pi find ${name}: ok`);
  } else {
    console.error(`pi find ${name}: expected "src/kept.ts", got ${JSON.stringify(text)}`);
    failed = true;
  }
}

fs.rmSync(scratch, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
