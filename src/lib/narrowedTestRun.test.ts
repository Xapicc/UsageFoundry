import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

/**
 * `npm test -- <path>` and `node scripts/run-tests.mjs <path>` are how a run
 * shows one test failing under a mutation, and every way of getting the
 * selection wrong is silent in the same direction: the run passes. The suite's
 * glob used to swallow every argument, so a check of one file ran all 6,527
 * tests and reported the suite's green; `node --test` reads a path as a glob,
 * so a route's `[id]` matched nothing and the run passed with zero tests; and a
 * name pattern that matches nothing reports each file as one passing test.
 * Why each is decided the way it is: `docs/agent/testing/narrowed-runs.md`.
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
const launcher = require(path.join(root, "scripts/run-tests.mjs")) as {
  testArguments(
    args: string[],
    root: string,
    kindOf: (target: string) => "file" | "directory" | null,
  ): { argv: string[] } | { refusal: string };
};
const reporter = path.join(root, "scripts/test-reporter.mjs");
const SUITE = ".test-build/**/*.test.js";

/** What stands where, as `kindOf` reports it: paths relative to the checkout. */
const tree =
  (kinds: Record<string, "file" | "directory">) =>
  (target: string): "file" | "directory" | null =>
    kinds[target] ?? null;

function argvFor(args: string[], kinds: Record<string, "file" | "directory"> = {}): string[] {
  const selection = launcher.testArguments(args, root, tree(kinds));
  assert.ok("argv" in selection, `refused ${JSON.stringify(args)}: ${"refusal" in selection ? selection.refusal : ""}`);
  return selection.argv;
}

function refusalFor(args: string[], kinds: Record<string, "file" | "directory"> = {}): string {
  const selection = launcher.testArguments(args, root, tree(kinds));
  assert.ok("refusal" in selection, `ran ${JSON.stringify(args)} as ${"argv" in selection ? selection.argv.join(" ") : ""}`);
  return selection.refusal;
}

/** What follows `--test` and the reporter: the options, then the paths. */
const selected = (argv: string[]) => argv.slice(2);

describe("what a narrowed test run selects", () => {
  it("runs the whole suite when nothing is passed, and a name pattern alone over the whole suite", () => {
    assert.deepEqual(selected(argvFor([])), [SUITE]);
    assert.deepEqual(selected(argvFor(["--test-name-pattern=merge worker"])), ["--test-name-pattern=merge worker", SUITE]);
  });

  it("runs only the paths passed, from src/ or the build, with every option ahead of them", () => {
    const argv = argvFor(
      [
        ".test-build/lib/a.test.js",
        "--test-name-pattern=merge worker",
        "src/lib/b.test.ts",
        path.join(root, "src/components/c.test.tsx"),
        "src/app/api/login",
      ],
      {
        ".test-build/lib/a.test.js": "file",
        ".test-build/lib/b.test.js": "file",
        ".test-build/components/c.test.js": "file",
        ".test-build/app/api/login": "directory",
      },
    );
    // `node --test` ignores an option that comes after a path.
    assert.deepEqual(selected(argv), [
      "--test-name-pattern=merge worker",
      ".test-build/lib/a.test.js",
      ".test-build/lib/b.test.js",
      ".test-build/components/c.test.js",
      ".test-build/app/api/login/**/*.test.js",
    ]);
    assert.ok(!argv.includes(SUITE), "the suite's glob is still passed beside a selection, so the selection is the whole suite");
  });

  it("hands over a route's brackets so the path matches itself and nothing else", () => {
    const literal = ".test-build/app/api/runs/[id]/reopen/route.test.js";
    const [pattern] = selected(argvFor(["src/app/api/runs/[id]/reopen/route.test.ts"], { [literal]: "file" }));
    // The trap itself: as a glob, the literal path does not match its own file.
    assert.equal(path.matchesGlob(literal, literal), false);
    assert.equal(path.matchesGlob(literal, pattern), true, `${pattern} does not match ${literal}`);
    assert.equal(path.matchesGlob(".test-build/app/api/runs/i/reopen/route.test.js", pattern), false);

    const [directory] = selected(argvFor(["src/app/api/runs/[id]"], { ".test-build/app/api/runs/[id]": "directory" }));
    assert.equal(path.matchesGlob(literal, directory), true, `${directory} does not match ${literal}`);
  });

  it("refuses a selection it would otherwise run as nothing, and says what to run instead", () => {
    assert.match(refusalFor(["src/lib/nope.test.ts"]), /\.test-build\/lib\/nope\.test\.js does not exist.*`npm test -- src\/lib\/nope\.test\.ts`/);
    // The value of an option passed as its own word is not a path.
    assert.match(refusalFor(["--test-name-pattern", "merge worker"]), /merge worker is not under src\/ or \.test-build\/.*after "="/);
    assert.match(refusalFor(["src/lib/budget.ts"], { ".test-build/lib/budget.js": "file" }), /not a test file/);
    assert.match(refusalFor(["scripts"]), /not under src\/ or \.test-build\//);
  });
});

describe("a run in which no test ran", () => {
  // The reporter's verdict is an exit code set in the `node --test` process,
  // so it is read off a real one: one file, two cases, a process each.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-narrowed-run-"));
  const file = path.join(dir, "one.test.js");
  fs.writeFileSync(file, 'const { it } = require("node:test");\nit("counts", () => {});\n');
  // Without this the child takes itself for one file of the suite running it.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = (pattern: string) =>
    spawnSync(process.execPath, ["--test", `--test-reporter=${reporter}`, `--test-name-pattern=${pattern}`, file], {
      cwd: dir,
      env,
      encoding: "utf8",
    });

  it("fails when the name pattern selected none, which Node reports as a pass", () => {
    try {
      const none = run("matches nothing at all");
      assert.equal(none.status, 1, `exited ${none.status}:\n${none.stdout}${none.stderr}`);
      assert.match(none.stdout, /no test ran/);
      const one = run("counts");
      assert.equal(one.status, 0, `exited ${one.status}:\n${one.stdout}${one.stderr}`);
      assert.doesNotMatch(one.stdout, /no test ran/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
