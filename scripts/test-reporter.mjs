/**
 * `npm test`'s reporter: Node's own default, plus the failures Node 22 counts nowhere.
 *
 * A suite that throws while its `describe` body is being built, before any `it`
 * is registered, is printed `not ok` and then left out of `# tests`, `# fail` and
 * the exit code. So a run with a failing suite in it prints `fail 0` and exits 0,
 * and the only trace is one `not ok` line among twenty thousand. A suite whose
 * `after` hook throws goes the same way. Node fixed it in 24.15.0
 * (nodejs/node#62282, which sets the exit code but still leaves `# fail` at 0);
 * this repository pins 22, which never got it. `sandboxMountPoints.test.ts`
 * used to read the installed CLI at exactly that point, and its tripwire fired
 * unseen behind a green run until somebody grepped for it; it reads it inside
 * its tests now, so that failure is counted, and this stays for the next suite.
 *
 * So this passes every event to the reporter Node would have chosen, then names
 * each suite that failed on its own account and exits 1. A suite failing because
 * a test in it failed is not named, because Node already counted that test.
 *
 * And it fails a run in which no test ran. A `--test-name-pattern` that matches
 * nothing in a file still reports that file as one passing test named after its
 * path, so a mistyped pattern printed `# pass` with the file count and exited 0
 * (measured 2026-12-09, Node 22.23.5). The whole suite never comes to this, so
 * it only ever speaks for a narrowed run (`scripts/run-tests.mjs`' header).
 */
import path from "node:path";
import { pipeline } from "node:stream";
import { spec, tap } from "node:test/reporters";

// Node 22's own choice, so a terminal and a pipe each get the output they had before.
function defaultReporter(events) {
  if (!process.stdout.isTTY) return tap(events);
  const formatter = new spec();
  // An error destroys `formatter` with it, and reading `formatter` rethrows it.
  pipeline(events, formatter, () => {});
  return formatter;
}

// A suite failure that is only its children's (`subtestsFailed`) or its parent's
// (`cancelledByParent`) is already counted, or already named through that parent.
function failedOnItsOwn(data) {
  if (data.todo || data.details?.type !== "suite") return false;
  const failureType = data.details.error?.failureType;
  return failureType !== "subtestsFailed" && failureType !== "cancelledByParent";
}

function describeSuiteFailure(data) {
  const where = data.file ? ` (${path.relative(process.cwd(), data.file)}:${data.line})` : "";
  const error = data.details.error;
  const firstLine = String(error?.cause ?? error).split("\n")[0];
  return `✖   ${data.name}${where}\n      ${firstLine}\n`;
}

// What Node reports for a file none of whose tests the name pattern selected.
function isFileStandIn(data) {
  return data.nesting === 0 && typeof data.file === "string" && path.resolve(data.name) === data.file;
}

function ranATest(data) {
  return data.details?.type === "test" && !data.skip && !data.todo && !isFileStandIn(data);
}

export default async function* reporter(source) {
  const suiteFailures = [];
  let testsRun = 0;
  let failures = 0;
  async function* watch() {
    for await (const event of source) {
      if (event.type === "test:fail") failures++;
      if ((event.type === "test:pass" || event.type === "test:fail") && ranATest(event.data)) testsRun++;
      if (event.type === "test:fail" && failedOnItsOwn(event.data)) suiteFailures.push(event.data);
      yield event;
    }
  }
  yield* defaultReporter(watch());
  if (testsRun === 0 && failures === 0) {
    process.exitCode = 1;
    yield "\n✖ no test ran: the paths or the name pattern selected none, and a run that checked nothing is not a pass\n";
  }
  if (suiteFailures.length === 0) return;
  process.exitCode = 1;
  const count = suiteFailures.length === 1 ? "1 suite" : `${suiteFailures.length} suites`;
  yield `\n✖ ${count} failed outside any test, which the fail count above does not include:\n`;
  for (const data of suiteFailures) yield describeSuiteFailure(data);
}
