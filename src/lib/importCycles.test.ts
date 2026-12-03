import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";

/**
 * No module in `src/lib/` joins an import cycle unless it is on the allowlist
 * below, and the allowlist holds nothing that has left one.
 *
 * Not a pure function, and it earns its place on the grounds the rest of this
 * suite exists for: the failure is silent where it is introduced and expensive
 * where it lands. An import that closes a cycle typechecks, passes every test
 * here and serves in `next dev`. What it changes is which module's body runs
 * first, and a module that reads another's `const` while the graph is still
 * loading then sees it in its temporal dead zone. That is audit finding H3:
 * `taskRelease.ts` computes `MAX_RELEASE_REASON` from `taskComments.ts`'s
 * `MAX_TASK_COMMENT` as it loads, and `tasks.ts` importing `orchestrator.ts`
 * for two folder helpers put all three in the run loop's cycle, so a page-data
 * worker that entered it through `/api/tasks/[id]/comments` reached that line
 * before `taskComments.ts` had set the constant. `next build` died with
 * `ReferenceError: Cannot access 'i' before initialization` on 3 of 7 clean
 * builds in the audit, and on whichever build a worker happened to be handed
 * that route first, so a rerun passed and hid it. Compiled to CommonJS, as
 * this suite is, the same read is not an error at all: it is `undefined`, and
 * the constant is `NaN`, the failure a comment in `db.ts` records for
 * `serverLock.ts`'s constants.
 *
 * The graph is what the bundler keeps. Each file is put through
 * `transpileModule`, which drops an import used only as a type exactly as
 * `next build` does, and only static `import` and `export … from` count: a
 * dynamic `import()` or a `require` inside a function runs only when that
 * function is called, after the module bodies have loaded, so it closes no
 * cycle at load time.
 */

/**
 * The one strongly connected component left in `src/lib/` as of 2026-12-03,
 * pinned so that the check stops a new cycle without demanding the rest of the
 * run loop's decomposition first (audit M12). Never add a module to make this
 * pass: break the import instead, by moving what the importer needs into a
 * module that imports nothing back, as `workspaceFolder.ts` did for `tasks.ts`.
 * `tasks.ts`, `taskComments.ts` and `taskRelease.ts` are the three H3 took out
 * and must stay out.
 */
const CYCLE_ALLOWLIST: ReadonlySet<string> = new Set([
  "chat.ts",
  "chatProposals.ts",
  "codexStreamLine.ts",
  "diff.ts",
  "orchestrator.ts",
  "piStreamLine.ts",
  "review.ts",
  "streamLine.ts",
  "vaultPointer.ts",
]);

const LEFT_THE_CYCLE_FOR_H3 = ["tasks.ts", "taskComments.ts", "taskRelease.ts"];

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
const libDir = path.join(root, "src", "lib");

function libModules(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return libModules(full);
    if (!/\.tsx?$/.test(entry.name)) return [];
    if (/\.test\.tsx?$/.test(entry.name) || entry.name.endsWith(".d.ts")) return [];
    return [full];
  });
}

/** The specifiers a module still imports once its types are erased. */
function runtimeSpecifiers(file: string): string[] {
  const emitted = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    fileName: file,
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      isolatedModules: true,
      jsx: ts.JsxEmit.Preserve,
    },
  }).outputText;
  const source = ts.createSourceFile(file, emitted, ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS);
  const specifiers: string[] = [];
  for (const statement of source.statements) {
    const specifier =
      ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)
        ? statement.moduleSpecifier
        : undefined;
    if (specifier && ts.isStringLiteral(specifier)) specifiers.push(specifier.text);
  }
  return specifiers;
}

/**
 * The `src/lib/` file a specifier names, or null for anything outside it. A
 * relative or `@/` specifier that resolves to nothing is thrown rather than
 * dropped, because a dropped edge is a cycle this check cannot see.
 */
function resolveLibImport(from: string, specifier: string): string | null {
  let base: string;
  if (specifier.startsWith(".")) base = path.resolve(path.dirname(from), specifier);
  else if (specifier.startsWith("@/")) base = path.join(root, "src", specifier.slice(2));
  else return null;
  if (!base.startsWith(libDir + path.sep)) return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`${path.relative(root, from)} imports "${specifier}", which resolves to no file under src/lib`);
}

function importGraph(): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  for (const file of libModules(libDir)) {
    const targets = runtimeSpecifiers(file)
      .map((specifier) => resolveLibImport(file, specifier))
      .filter((target): target is string => target !== null);
    graph.set(path.relative(libDir, file), [...new Set(targets.map((target) => path.relative(libDir, target)))]);
  }
  return graph;
}

/** Tarjan's algorithm: every component of more than one module, or of one that imports itself. */
function cycles(graph: Map<string, string[]>): string[][] {
  let counter = 0;
  const index = new Map<string, number>();
  const lowLink = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const components: string[][] = [];
  const connect = (node: string) => {
    index.set(node, counter);
    lowLink.set(node, counter);
    counter += 1;
    stack.push(node);
    onStack.add(node);
    for (const next of graph.get(node) ?? []) {
      if (!index.has(next)) {
        connect(next);
        lowLink.set(node, Math.min(lowLink.get(node)!, lowLink.get(next)!));
      } else if (onStack.has(next)) {
        lowLink.set(node, Math.min(lowLink.get(node)!, index.get(next)!));
      }
    }
    if (lowLink.get(node) !== index.get(node)) return;
    const component: string[] = [];
    let member: string;
    do {
      member = stack.pop()!;
      onStack.delete(member);
      component.push(member);
    } while (member !== node);
    if (component.length > 1 || (graph.get(node) ?? []).includes(node)) components.push(component.sort());
  };
  for (const node of graph.keys()) if (!index.has(node)) connect(node);
  return components;
}

function describeComponent(component: string[], graph: Map<string, string[]>): string {
  const members = new Set(component);
  const edges = component.flatMap((from) =>
    (graph.get(from) ?? []).filter((to) => members.has(to)).map((to) => `    ${from} -> ${to}`),
  );
  return `  ${component.join(", ")}\n${edges.join("\n")}`;
}

describe("src/lib import cycles", () => {
  const graph = importGraph();
  const components = cycles(graph);
  const inCycles = new Set(components.flat());

  it("puts no module outside the allowlist in an import cycle", () => {
    const offending = components.filter((component) => component.some((name) => !CYCLE_ALLOWLIST.has(name)));
    assert.deepEqual(
      offending.flat().filter((name) => !CYCLE_ALLOWLIST.has(name)),
      [],
      "these modules are in an import cycle, each component listed with the imports inside it; " +
        "break the import that closes it rather than adding the module to CYCLE_ALLOWLIST:\n" +
        offending.map((component) => describeComponent(component, graph)).join("\n"),
    );
  });

  it("lists no module that has left every cycle", () => {
    assert.deepEqual(
      [...CYCLE_ALLOWLIST].filter((name) => !inCycles.has(name)),
      [],
      "these allowlisted modules are no longer in an import cycle; take them off CYCLE_ALLOWLIST so they cannot rejoin one",
    );
  });

  it("keeps the three task modules H3 took out of the run loop's cycle off the allowlist", () => {
    assert.deepEqual(LEFT_THE_CYCLE_FOR_H3.filter((name) => CYCLE_ALLOWLIST.has(name)), []);
  });
});
