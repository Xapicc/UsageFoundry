import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

/**
 * The completeness claims in `CLAUDE.md` and `docs/agent/`, held against the
 * code they are about — the sentences that say "there are 22 tables", "the list
 * is closed at ten", "all five", "which is the whole of that class" — and three
 * indexes outside them, `docs/verification.md`'s index of per-area files, held
 * against the directory it indexes, the testing index's "Also in" cells, held
 * against the topic files they cite, and the `docs/agent/<area>.md` indexes,
 * held against the leads of the topic files they list. And one definition: the
 * line `makeWindow` assigns `guardFraction` on, which the budgets and metering
 * documents quote and which is held against the code character for character.
 * And one property of every `file.ts:NNN` citation in those documents, in
 * `docs/verification/` and in the comments under `src/`: that the line it
 * names is inside the file it names. And one property of every relative link
 * in `CLAUDE.md`, `README.md` and `docs/`: that it resolves to a file. And one
 * size, which is the only number
 * here not read out of a document: that no file under `docs/agent/` or
 * `docs/verification/` grows past the cap `CLAUDE.md`'s `## Docs` section
 * sets, because eight did before anything measured them.
 *
 * Not pure functions, and they earn a place here on the grounds the rest of
 * this suite exists for: the failure is silent. A claim decays the moment
 * somebody adds the thing it did not count, and nothing throws, nothing fails
 * to typecheck and the sentence still reads as authoritative — which is worse
 * than no sentence, because an enumeration that says of itself that it is
 * complete is the shape that makes a reader stop looking. `CLAUDE.md` routes
 * every editor of `src/lib/` to one of these documents *before* they touch the
 * code, so the reader being misled is the next agent making a change.
 *
 * It has been paid by hand instead, one issue at a time: #123, #124, #133,
 * #136, #140, #150, #151, #153, #161, #162, #163, #166, #169, #174, #175 and
 * #176 are each one count, one enumeration or one name in a document corrected
 * by a person, and #144, #152 and #154 are indexes of sweeps for more of them.
 * Three were checked against the tree when this file was written and two had
 * drifted again — #161's table list, closed at "22 tables, migrate() creates
 * 24", stood at 34; #166's globalThis grep, closed at "it misses two live
 * keys", missed five. A sweep finds them once. This fails the suite the next
 * time.
 *
 * **Every number asserted here is read out of the document.** Nothing below
 * hard-codes 34, or ten, or five: each case lifts the claim from the prose with
 * a regex and compares it against a measurement of the tree, so the only way to
 * clear a failure is to correct the sentence a reader will act on. Editing the
 * assertion instead fixes nothing, and the messages say so. The one exception is
 * the size cap at the bottom, which that rule cannot reach: `CLAUDE.md` says
 * "about 20 KB" rather than a figure, so its number is a named constant with the
 * sentence quoted above it and the reason for the figure beside it.
 *
 * What is deliberately not pinned: claims about intent, claims about *kinds*
 * rather than counts, and readings that carry their own date.
 * `docs/agent/testing/test-harnesses.md`'s "as this is written, 2026-09-29" is
 * the second idiom this repository uses for the same problem, and it does not
 * decay because it never claimed to be current. Only a claim about a countable
 * thing in the tree, or a line quoted from it, can be pinned, and adding one
 * here is a decision about that claim rather than a pattern to apply to the
 * rest of the prose.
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

function read(rel: string): string {
  return fs.readFileSync(path.join(root, rel), "utf8");
}

/** Every TypeScript file under `src/`, which is what the claims below count. */
function sourceFiles(): { rel: string; text: string }[] {
  const found: { rel: string; text: string }[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry.name)) {
        found.push({ rel: path.relative(root, full), text: fs.readFileSync(full, "utf8") });
      }
    }
  };
  walk(path.join(root, "src"));
  return found.sort((a, b) => a.rel.localeCompare(b.rel));
}

const sources = sourceFiles();

/**
 * The failure message every case here produces. It names the document, quotes
 * the claim as the document makes it and states what the tree says instead,
 * because `expected 22 to equal 34` sends the next reader looking for a bug in
 * the code rather than a sentence to correct.
 */
function stale(doc: string, claim: string, tree: string): string {
  return [
    `${doc} carries a completeness claim the tree no longer supports.`,
    `  the document says: ${claim}`,
    `  the tree says:     ${tree}`,
    `  Correct the sentence in ${doc}. This assertion reads the claim out of`,
    "  the document, so changing the number here instead fixes nothing.",
  ].join("\n");
}

/**
 * A reworded claim must fail loudly rather than pass vacuously: a regex that
 * stops matching is the one way this whole file could go quiet while every
 * claim it names rots.
 */
function unpinned(where: string, pattern: RegExp): string {
  return (
    `The claim this case pins is no longer in ${where}:\n  ${pattern}\n` +
    "  If the sentence was reworded, update the pattern here so the claim stays\n" +
    "  pinned. If it was deleted, delete this case with it."
  );
}

function claimIn(doc: string, text: string, pattern: RegExp): RegExpExecArray {
  const match = pattern.exec(text);
  assert.ok(match, unpinned(doc, pattern));
  return match;
}

/** An index is a document with a directory of its own name beside it. */
function topicDirectory(rel: string): string {
  return rel.replace(/\.md$/, "");
}

function isDirectory(rel: string): boolean {
  return fs.statSync(path.join(root, rel), { throwIfNoEntry: false })?.isDirectory() ?? false;
}

type DocFile = { rel: string; text: string; isIndex: boolean };

/**
 * A document as `CLAUDE.md` routes a reader to it, which is no longer one file.
 * `CLAUDE.md`'s `## Docs` splits anything under `docs/agent/` past about 20 KB,
 * in the change that pushes it over, into a short index at the old path and
 * topic files under `docs/agent/<area>/`, moving the paragraphs verbatim. So a
 * case reads the path and every file beneath its directory rather than naming
 * today's topic files: pinning those would break at the next split exactly as a
 * single fixed path broke six of these cases at the last one.
 */
function readDocument(rel: string): DocFile[] {
  const found = [rel];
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
  if (isDirectory(topicDirectory(rel))) walk(topicDirectory(rel));
  return found.map((file) => ({
    rel: file,
    text: read(file),
    isIndex: isDirectory(topicDirectory(file)),
  }));
}

/**
 * Where a claim is read from once its document may be split. An index line
 * repeats its paragraph's lead claim cut at about 200 characters, so a pattern
 * can match it as well as the sentence, and a lazy capture that runs past the
 * cut reads the next entry's words as the claim's. The full sentence is read
 * wherever one matches, and an index line only when nothing else does. Copies
 * that agree are all named, because each needs the same correction; copies that
 * disagree fail, because the document has stopped making one claim.
 */
function claimInDocument(
  files: DocFile[],
  pattern: RegExp,
): { doc: string; match: RegExpExecArray } {
  const hits = files.flatMap((file) => {
    const match = pattern.exec(file.text);
    return match ? [{ ...file, match }] : [];
  });
  const [index] = files;
  assert.ok(
    hits.length > 0,
    unpinned(
      index.isIndex ? `${index.rel} or any file under ${topicDirectory(index.rel)}/` : index.rel,
      pattern,
    ),
  );

  const sentences = hits.some((hit) => !hit.isIndex) ? hits.filter((hit) => !hit.isIndex) : hits;
  const readings = new Set(sentences.map((hit) => JSON.stringify(hit.match.slice(1))));
  assert.equal(
    readings.size,
    1,
    [
      "The claim this case pins is made in more than one place, and they disagree:",
      ...sentences.map((hit) => `  ${hit.rel}: ${hit.match[0].replace(/\s+/g, " ")}`),
      "  Correct whichever is stale, so the document makes one claim.",
    ].join("\n"),
  );
  return { doc: sentences.map((hit) => hit.rel).join(" and "), match: sentences[0].match };
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  "twenty-one": 21,
  "twenty-two": 22,
  "twenty-three": 23,
  "twenty-four": 24,
  "twenty-five": 25,
};

function spelledNumber(doc: string, word: string): number {
  const value = NUMBER_WORDS[word.toLowerCase()];
  assert.ok(
    value !== undefined,
    `${doc} spells a count as "${word}", which this test has no reading for. ` +
      "Add it to NUMBER_WORDS.",
  );
  return value;
}

describe("docs/agent/architecture's db.ts table list", () => {
  const architecture = readDocument("docs/agent/architecture.md");
  const dbSource = read("src/lib/db.ts");
  const created = [
    ...new Set(
      [...dbSource.matchAll(/CREATE TABLE IF NOT EXISTS ([a-z_]+)/g)].map((match) => match[1]),
    ),
  ].sort();

  // The entry says of itself that it is a completeness claim and hands the
  // reader a command to check it with, which is the strongest form of the
  // failure this file exists for: a list that invites trust and had grown
  // twelve short before anything re-measured it.
  it("names every table migrate() creates, and no table it does not", () => {
    const { doc, match: claim } = claimInDocument(
      architecture,
      /every table migrate\(\) creates, and there are (\d+) —([\s\S]*?)\. The list is a\s+completeness claim/,
    );
    const listed = claim[2].split(/[\s,]+/).filter(Boolean).sort();

    assert.equal(
      listed.length,
      Number(claim[1]),
      stale(
        doc,
        `"there are ${claim[1]}" tables`,
        `the entry's own list names ${listed.length} — the sentence and the list beneath it disagree`,
      ),
    );

    const missing = created.filter((table) => !listed.includes(table));
    const surplus = listed.filter((table) => !created.includes(table));
    assert.ok(
      missing.length === 0 && surplus.length === 0,
      stale(
        doc,
        `the db.ts entry lists ${listed.length} tables and calls the list a completeness claim`,
        `src/lib/db.ts creates ${created.length}` +
          (missing.length ? `; created but not listed: ${missing.join(", ")}` : "") +
          (surplus.length ? `; listed but not created: ${surplus.join(", ")}` : ""),
      ),
    );
  });

  // The clause beside the list, which is a claim about the *wrong* way to count
  // and has held through twelve schema changes while the number above it did
  // not. Two comment lines quote the statement; every other line creates a
  // table, so the gap between the two counts is the part that must stay two.
  it("states what a plain grep -c over db.ts answers, and why it differs", () => {
    const { doc, match: claim } = claimInDocument(
      architecture,
      /`grep -c` says (\d+) and counts two comments/,
    );
    const lines = dbSource
      .split("\n")
      .filter((line) => line.includes("CREATE TABLE IF NOT EXISTS")).length;

    assert.equal(
      lines,
      Number(claim[1]),
      stale(
        doc,
        `a plain \`grep -c\` over src/lib/db.ts "says ${claim[1]}"`,
        `${lines} lines carry the statement`,
      ),
    );
    assert.equal(
      lines - created.length,
      2,
      stale(
        doc,
        'the two counts differ because grep -c "counts two comments"',
        `${lines} lines carry the statement against ${created.length} tables, a difference of ${
          lines - created.length
        }`,
      ),
    );
  });
});

describe("the globalThis key roster in CLAUDE.md and docs/agent/conventions", () => {
  // A key is *declared* where it is named as a member of the cast's object
  // type. Counting every mention instead counts the three retired names the
  // comments warn about reusing, which is how a hand count reaches 59 for a
  // roster of 56.
  const declaration = /(?<![A-Za-z0-9_])(__uf[A-Za-z0-9_]+)\s*\??\s*:/g;
  const sites = new Map<string, { rel: string; line: number; context: string }[]>();
  for (const { rel, text } of sources) {
    const lines = text.split("\n");
    lines.forEach((line, index) => {
      for (const match of line.matchAll(declaration)) {
        // The cast opening the type literal can sit up to three lines above the
        // member, so what the documented grep has to reach is the declaration's
        // neighbourhood rather than its own line.
        const context = lines.slice(Math.max(0, index - 3), index + 1).join("\n");
        sites.set(match[1], [...(sites.get(match[1]) ?? []), { rel, line: index + 1, context }]);
      }
    });
  }

  function keysMissedBy(pattern: string): string[] {
    return [...sites.entries()]
      .filter(([, where]) => !where.some((site) => site.context.includes(pattern)))
      .map(([key, where]) => `${key} (${where[0].rel}:${where[0].line})`)
      .sort();
  }

  const DECADE_WORDS: Record<string, number> = {
    twenty: 20,
    thirty: 30,
    forty: 40,
    fifty: 50,
    sixty: 60,
    seventy: 70,
    eighty: 80,
    ninety: 90,
  };

  /**
   * Both documents state the roster's size as a decade — "thirty-odd" — so what
   * a reader acts on is the tens digit, and that is what is asserted. The
   * looseness is the claim's own: it is wrong when the count leaves the decade
   * it names, and it had been wrong by a factor of two.
   */
  function assertDecade(doc: string, word: string): void {
    const decade = DECADE_WORDS[word.toLowerCase()];
    assert.ok(
      decade !== undefined,
      `${doc} spells the roster's size as "${word}-odd", which this test has no ` +
        "reading for. Add it to DECADE_WORDS.",
    );
    assert.ok(
      sites.size >= decade && sites.size < decade + 10,
      stale(
        doc,
        `there are "${word}-odd" globalThis keys`,
        `src/ declares ${sites.size}`,
      ),
    );
  }

  it("CLAUDE.md's grep finds every key, and names the right decade", () => {
    const { doc, match: claim } = claimInDocument(
      readDocument("CLAUDE.md"),
      /`grep -rn "([^"]+)" src\/` finds the ([a-z]+)-odd keys already there/,
    );
    const missed = keysMissedBy(claim[1]);
    assert.ok(
      missed.length === 0,
      stale(
        doc,
        `\`grep -rn "${claim[1]}" src/\` finds the keys already there`,
        `it reaches none of these ${missed.length}, which use another cast idiom:\n` +
          missed.map((key) => `                     ${key}`).join("\n"),
      ),
    );
    assertDecade(doc, claim[2]);
  });

  it("docs/agent/conventions' grep finds every one, and names the right decade", () => {
    const { doc, match: claim } = claimInDocument(
      readDocument("docs/agent/conventions.md"),
      /there are ([a-z]+)-odd such keys and `grep -rn "([^"]+)" src\/` finds every one/,
    );
    const missed = keysMissedBy(claim[2]);
    assert.ok(
      missed.length === 0,
      stale(
        doc,
        `\`grep -rn "${claim[2]}" src/\` "finds every one"`,
        `it reaches none of these ${missed.length}, which use another cast idiom:\n` +
          missed.map((key) => `                     ${key}`).join("\n"),
      ),
    );
    assertDecade(doc, claim[1]);
  });
});

describe("docs/agent/conventions' pane list", () => {
  const conventions = readDocument("docs/agent/conventions.md");

  // #163 was this list drifting once already, and it is the claim with the
  // hardest ceiling behind it: ⌘1…⌘9 is nine digits, so an eleventh row is two
  // panes with no shortcut and a vocabulary sentence that no longer describes
  // the file it points at.
  it("is closed at the number of rows panes.ts holds", () => {
    const { doc, match: claim } = claimInDocument(
      conventions,
      /the list is closed at ([a-z]+), because/,
    );
    const panes = read("src/components/shell/panes.ts");
    const literal = claimIn(
      "src/components/shell/panes.ts",
      panes,
      /export const PANES: readonly Pane\[\] = \[([\s\S]*?)\n\];/,
    );
    const rows = [...literal[1].matchAll(/\{\s*href:/g)].length;

    assert.equal(
      spelledNumber(doc, claim[1]),
      rows,
      stale(
        doc,
        `the pane list is "closed at ${claim[1]}"`,
        `src/components/shell/panes.ts holds ${rows} rows`,
      ),
    );
  });

  it("counts the modules that read panes.ts", () => {
    const { doc, match: claim } = claimInDocument(
      conventions,
      /and ([a-z]+) things read that file/,
    );
    const readers = sources
      .filter(({ rel }) => rel !== path.join("src", "components", "shell", "panes.ts"))
      .filter(({ text }) => /from "[^"]*\bpanes"/.test(text))
      .map(({ rel }) => rel);

    assert.equal(
      spelledNumber(doc, claim[1]),
      readers.length,
      stale(
        doc,
        `"${claim[1]} things read that file"`,
        `${readers.length} import it: ${readers.join(", ")}`,
      ),
    );
  });
});

describe("docs/agent/security's environment scrubs", () => {
  const security = readDocument("docs/agent/security.md");

  // docs/agent/security anticipates this count decaying and says what to do
  // when it does: the next spawn site adds another copy of the denylist, not a
  // shared module. This case is what tells anybody that one has arrived, in
  // either shape. A copy that strips all three variables moves the count the doc
  // spells out; one that strips the access token alone must be a copy the doc
  // names as deliberately different. The ordinal is paraphrased rather than
  // quoted because it moves with every new copy, and the one quoted here fell
  // two behind. Test files are excluded because the claim is about spawn sites,
  // and a test asserting on the name is not one.
  it("counts the copies that strip a second provider's credential", () => {
    const { doc, match: claim } = claimInDocument(
      security,
      /`OPENAI_API_KEY`, `CODEX_API_KEY` and `CODEX_ACCESS_TOKEN` are on all ([a-z]+) and reach none of them/,
    );
    const { doc: differingDoc, match: differing } = claimInDocument(
      security,
      /A [a-z]+, `\w+` \(`([\w.]+)`[^)]*\), is a copy of `\w+` that is deliberately \*not\* byte-identical/,
    );
    const scrubs = (variable: string) =>
      sources
        .filter(({ rel }) => !/\.test\.tsx?$/.test(rel))
        .filter(({ text }) => text.includes(`=== "${variable}"`))
        .map(({ rel }) => rel);
    const openai = scrubs("OPENAI_API_KEY");
    const codex = scrubs("CODEX_API_KEY");
    // Contained in rather than equal to: `codexAuthEnv` strips the access token
    // and keeps the two keys, and `codexAuth.ts` says why.
    const access = scrubs("CODEX_ACCESS_TOKEN");
    const accessMissing = openai.filter((rel) => !access.includes(rel));
    const accessOnly = access.filter((rel) => !openai.includes(rel));

    // A copy *of* that copy carries the same deliberate difference, and the
    // doc names each one as such — `codexAccountEnv`, behind the app-server
    // reads, is the first.
    const twins = security.flatMap((file) =>
      [
        ...file.text.matchAll(
          /An? [a-z]+, `\w+` \(`([\w.]+)`[^)]*\), is a byte-identical copy of `codexAuthEnv`/g,
        ),
      ].map((m) => m[1]),
    );

    // The count below cannot see these, since they keep the two keys the
    // count is taken over: `codexAuthEnv` arrived as a seventh copy and the doc
    // did not name it until somebody happened to read the paragraph.
    assert.deepEqual(
      accessOnly.map((rel) => path.basename(rel)).sort(),
      [differing[1], ...twins].sort(),
      stale(
        differingDoc,
        `the copies that differ are in \`${[differing[1], ...twins].join("`, `")}\``,
        `${accessOnly.length} strip \`CODEX_ACCESS_TOKEN\` but not the two keys: ${accessOnly.join(", ")}`,
      ),
    );

    assert.deepEqual(
      accessMissing,
      [],
      stale(
        doc,
        "`CODEX_ACCESS_TOKEN` is on every copy that strips the two keys",
        `it is missing from ${accessMissing.join(", ")}`,
      ),
    );

    assert.deepEqual(
      openai,
      codex,
      stale(
        doc,
        "`OPENAI_API_KEY` and `CODEX_API_KEY` are on the same copies",
        `OPENAI_API_KEY is in ${openai.join(", ")}; CODEX_API_KEY is in ${codex.join(", ")}`,
      ),
    );
    assert.equal(
      spelledNumber(doc, claim[1]),
      openai.length,
      stale(
        doc,
        `both are "on all ${claim[1]}" environment copies`,
        `${openai.length} strip them: ${openai.join(", ")}`,
      ),
    );
  });
});

describe("docs/agent/testing's rendering tests", () => {
  // "which is the whole of that class" is the completeness claim, and the file
  // ships the command that measures it. A rendering test added without a line
  // here is one whose grounds nobody wrote down, which is the thing this
  // document exists to refuse.
  it("counts every *.test.tsx in the tree", () => {
    const { doc, match: claim } = claimInDocument(
      readDocument("docs/agent/testing.md"),
      /^([A-Z][a-z]+(?:-[a-z]+)?) are renderings rather than functions/m,
    );
    const renderings = sources.filter(({ rel }) => rel.endsWith(".test.tsx")).map(({ rel }) => rel);

    assert.equal(
      spelledNumber(doc, claim[1]),
      renderings.length,
      stale(
        doc,
        `"${claim[1]} are renderings rather than functions … the whole of that class"`,
        `find src -name '*.test.tsx' answers ${renderings.length}: ${renderings.join(", ")}`,
      ),
    );
  });
});

/**
 * Whether `text` names the test file `name`, which is the whole of what the
 * completeness check in `docs/agent/testing.md` looks for. A plain substring
 * answers yes for `agents.test.ts` in a paragraph that names only
 * `liveSubagents.test.ts`, and for `foo.test.ts` in one that names
 * `foo.test.tsx`, so the name must start where a file name starts and end
 * where one ends. A `/` may stand before a basename because a paragraph may
 * spell `src/lib/x.test.ts` for the row `x.test.ts`.
 */
function namesTestFile(text: string, name: string): boolean {
  const before = name.includes("/") ? "(?<![\\w./-])" : "(?<![\\w.-])";
  return new RegExp(before + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?!\\w)").test(text);
}

describe("docs/agent/testing's \"Also in\" cells", () => {
  // Read off the directory rather than listed, because the fourth page went
  // unchecked for as long as this was a list nobody remembered to extend.
  const pages = fs
    .readdirSync(path.join(root, "docs", "agent"))
    .filter((name) => /^testing(?:-.+)?\.md$/.test(name))
    .sort()
    .map((name) => `docs/agent/${name}`);
  const rowPattern = /^\| `([^`]+)` \| ([^|]*) \|$/;
  const labelPattern = /^\[([^\]]+)\]: (testing\/\S+\.md)$/;

  it("matches a test file's name at both ends and nowhere inside another name", () => {
    assert.equal(namesTestFile("`liveSubagents.test.ts` pins", "agents.test.ts"), false);
    assert.equal(namesTestFile("`agents.test.ts` pins", "agents.test.ts"), true);
    assert.equal(namesTestFile("`foo.test.tsx` pins", "foo.test.ts"), false);
    assert.equal(namesTestFile("pinned in foo.test.ts.", "foo.test.ts"), true);
    assert.equal(namesTestFile("`src/lib/foo.test.ts`", "foo.test.ts"), true);
    assert.equal(
      namesTestFile("`src/app/api/workflows/route.test.ts`", "src/app/api/mcp/route.test.ts"),
      false,
    );
  });

  // The rule is written in testing-edges-and-pages.md's intro: a cell names the
  // topic files that hold grounds for the test, and a file that only lists it or
  // names the harness it is driven on does not count. "Holds grounds" is a
  // reading and cannot be checked; "names the test at all" can, and a cell that
  // fails it points a reader at a file with nothing about the test they are
  // editing. Omissions are not checked: a file that names a test in passing and
  // one that holds its grounds are the same string to this case.
  it("names only topic files that name the test", () => {
    const wrong: string[] = [];
    let rows = 0;
    for (const page of pages) {
      const lines = read(page).split("\n");
      const labels = new Map<string, string>();
      for (const line of lines) {
        const label = labelPattern.exec(line);
        if (label) labels.set(label[1], path.join("docs", "agent", label[2]));
      }
      assert.ok(labels.size > 0, unpinned(page, labelPattern));
      for (const line of lines) {
        const row = rowPattern.exec(line);
        if (!row) continue;
        rows += 1;
        // A cell cites a label the page defines, or links the file inline.
        for (const [, label, link] of row[2].matchAll(/\[([^\]]+)\](?:\(([^)]+)\))?/g)) {
          const file = link ? path.join("docs", "agent", link) : labels.get(label);
          if (!file) wrong.push(`${page}: \`${row[1]}\` cites [${label}], which the page does not define`);
          else if (!namesTestFile(read(file), row[1])) {
            wrong.push(`${page}: \`${row[1]}\` cites [${label}] (${file}), which does not name it`);
          }
        }
      }
    }
    assert.ok(rows > 0, unpinned(pages.join(" and "), rowPattern));
    assert.deepEqual(
      wrong,
      [],
      `an "Also in" cell names the other topic files that hold grounds for the test (see the intro of docs/agent/testing-edges-and-pages.md):\n  ${wrong.join("\n  ")}\n  Correct the cell, or write the test's grounds in the file it names.`,
    );
  });
});

describe("docs/verification.md's index", () => {
  const doc = "docs/verification.md";
  // The table is on two pages, as docs/agent/testing's is on three, because one
  // page outgrew the 20 KB every doc keeps to: the security and sandboxing
  // files, which split most often and so add the most rows, are on the second.
  const pages = [doc, "docs/verification-security-and-sandboxing.md"];
  const index = pages.map(read).join("\n");
  const SECTIONS = ["Verified", "Not yet verified by hand"] as const;

  // The table names a file per area and carries no counts, on purpose: every
  // entry filed used to edit its row's two numbers and the Total, so any two
  // runs that each recorded a measurement conflicted on that line (45 of 76
  // conflicted landings, 2026-09-08 to 2026-10-08). Do not put a number back —
  // by hand or generated, it is a cell every entry edits. What the index still
  // promises is that no file under docs/verification/ is unreachable from it,
  // and `CLAUDE.md` requires each file's "Not yet verified by hand" list to
  // stay honest, which is only worth anything if somebody is pointed at it.
  const rowPattern = /^\| [^|]+ \| \[[^\]]+\]\((verification\/[^)]+\.md)\)[^|]* \|$/gm;
  const rows = [...index.matchAll(rowPattern)].map((row) => path.join("docs", row[1]));

  it("has exactly one row for every file under docs/verification/", () => {
    assert.ok(rows.length > 0, unpinned(pages.join(" and "), rowPattern));
    const filed = fs
      .readdirSync(path.join(root, "docs", "verification"))
      .filter((name) => name.endsWith(".md"))
      .map((name) => path.join("docs", "verification", name))
      .sort();
    const listed = [...rows].sort();

    assert.deepEqual(
      listed,
      filed,
      stale(pages.join(" and "), `the table names ${listed.length} files`, `docs/verification/ holds ${filed.length}: ${filed.join(", ")}`),
    );
  });

  it("links every row to a file that exists", () => {
    const missing = rows.filter((rel) => !fs.existsSync(path.join(root, rel)));

    assert.deepEqual(missing, [], stale(pages.join(" and "), `rows link to ${missing.join(", ")}`, "none of those files exists"));
  });

  it("gives each file the two sections its entries are filed under", () => {
    const missing = rows.flatMap((rel) => {
      const headings = new Set(
        read(rel)
          .split("\n")
          .filter((line) => line.startsWith("## "))
          .map((line) => line.slice(3).trim()),
      );
      return SECTIONS.filter((heading) => !headings.has(heading)).map((heading) => `${rel} has no "## ${heading}" section`);
    });

    assert.deepEqual(
      missing,
      [],
      `${doc} says each entry is filed under "Verified" or "Not yet verified by hand" in its area's file:\n  ${missing.join("\n  ")}`,
    );
  });
});

describe("docs/agent's indexes", () => {
  // CLAUDE.md says of every `docs/agent/<area>.md` that has a directory beside
  // it that it "lists every rule in the area by its lead claim". A topic file
  // gains a rule in whichever run needed it, and nothing makes that run add the
  // line to the index. Swept by hand on 2026-11-13, 21 sections in 12 of the 13
  // indexes not yet checked had lost a line, kept one the file no longer holds
  // or listed two rules in the order the file had since swapped, and this case
  // alone fails 27 leads in 14 of them against the indexes as they stood. A rule
  // with no line is found only by an agent that already knew to open its file.
  //
  // What is pinned is the half that is mechanical: every top-level paragraph or
  // list item of a topic file that opens with a bolded sentence opens a bullet
  // of that file's section, in the file's order, and no two of them open the
  // same bullet. That last half is there because install-window-limit.md held
  // one paragraph twice, reworded, from 000c3eda to a3c86518: both copies cut
  // to the same lead, both matched the index's one bullet, and the duplicate
  // went unnoticed until it pushed the file past the size cap. A rule that only
  // shares its first words with another passes, as long as each has a bullet.
  // Bullets are allowed to be longer than the lead, and a nested bolded step is
  // allowed to have no line.
  // What is not pinned: a bullet whose rule the file no longer holds, and the
  // plain paragraphs that open with no bold, which `docs/agent/<area>.md`'s
  // preamble says are listed only where they state a rule of their own.
  const agentDir = path.join(root, "docs", "agent");
  const PREFIX = 30;
  const MIN_LEAD = 20;
  // The one index built as a table of test files rather than a list of rules.
  const TABLE_INDEXES = new Set(["testing"]);

  const normalise = (text: string): string =>
    text
      .replace(/\(was lines? [^)]*\)/g, "")
      .replace(/[*`…]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();

  function leadsOf(topicFile: string): string[] {
    const text = fs.readFileSync(topicFile, "utf8").replace(/```[\s\S]*?```/g, "");
    const leads: string[] = [];
    for (const block of text.split(/\n\s*\n/)) {
      for (const item of block.trim().split(/\n(?=- )/)) {
        const bold = /^(?:- )?\*\*([\s\S]+?)\*\*/.exec(item);
        const lead = bold ? normalise(bold[1]) : "";
        if (lead.length >= MIN_LEAD) leads.push(lead.slice(0, PREFIX));
      }
    }
    return leads;
  }

  const areas = fs
    .readdirSync(agentDir)
    .filter((name) => name.endsWith(".md"))
    .map((name) => name.slice(0, -".md".length))
    .filter((area) => !TABLE_INDEXES.has(area) && fs.existsSync(path.join(agentDir, area)));

  it("opens a bullet for every bold lead of the topic file under it, in the file's order", () => {
    const sectionPattern = /^## \[[^\]]*\]\(([^)]+)\)[^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/gm;
    let checked = 0;
    const problems: string[] = [];

    for (const area of areas) {
      const index = fs.readFileSync(path.join(agentDir, `${area}.md`), "utf8");
      for (const section of index.matchAll(sectionPattern)) {
        const link = section[1];
        // A section that points into another area's file is a cross-reference,
        // and that area's own index is the one that lists the file's rules.
        if (!link.startsWith(`${area}/`)) continue;
        const bullets = section[2]
          .split("\n")
          .filter((line) => /^\s*- /.test(line))
          .map((line) => normalise(line.trim().slice(2)));

        let last = -1;
        for (const lead of leadsOf(path.join(agentDir, link))) {
          checked += 1;
          // Two different rules may share a prefix, and then each has a bullet:
          // the later one is looked for below the bullet the earlier one took.
          const below = bullets.findIndex((bullet, i) => i > last && bullet.startsWith(lead));
          const at = below !== -1 ? below : bullets.findIndex((bullet) => bullet.startsWith(lead));
          if (at === -1) problems.push(`${area}.md has no bullet for ${link}'s "${lead}…"`);
          else if (at === last) problems.push(`${link} opens two rules with "${lead}…", and ${area}.md has one bullet for both`);
          else if (at < last) problems.push(`${area}.md lists ${link}'s "${lead}…" before a rule the file puts above it`);
          else last = at;
        }
      }
    }

    assert.ok(areas.length > 0 && checked > 0, unpinned("docs/agent/", sectionPattern));
    assert.deepEqual(
      problems,
      [],
      `docs/agent/<area>.md is an index that lists every rule in the area by its lead claim (CLAUDE.md):\n  ${problems.join("\n  ")}\n  Add the line to the section, opening it with the lead as the topic file words it, in the file's order.\n  This case reads the leads out of the topic files, so editing the assertion instead fixes nothing.`,
    );
  });
});

describe("the guard's one-line definition in docs/agent/budgets-and-guards and metering", () => {
  // Both documents quote the line rather than paraphrase it because the
  // paraphrase is what drifted: from c54825f2 (2026-08-15) the doc an editor of
  // `budget.ts` is routed to went on saying `guardFraction` took the worse of
  // the provider's percentage and the derived reading, after that form had been
  // removed for reading 2.4x to 24x high, and nothing failed. A quoted line can
  // be held against the code; a paraphrase cannot.
  const pattern = /`guardFraction = ([^`]+)`/;

  /** Whitespace and trailing commas are formatting, not a change of meaning. */
  function compact(expression: string): string {
    return expression.replace(/\s+/g, "").replace(/,\)/g, ")");
  }

  /** From `from` to the comma or closing bracket that ends a property's value. */
  function valueAt(text: string, from: number): string {
    let depth = 0;
    for (let i = from; i < text.length; i++) {
      const c = text[i];
      if ("([{".includes(c)) depth += 1;
      else if (")]}".includes(c)) {
        if (depth === 0) return text.slice(from, i);
        depth -= 1;
      } else if (c === "," && depth === 0) return text.slice(from, i);
    }
    return text.slice(from);
  }

  /**
   * What `makeWindow` assigns to `guardFraction` in its last return — the
   * branch for a window the provider answered for. Comments are dropped first
   * because the one above the property names `derived.guardFraction` in prose.
   */
  function providerBranchGuard(): string {
    const source = read("src/lib/windows.ts");
    const start = source.indexOf("\nfunction makeWindow(");
    assert.ok(start !== -1, "src/lib/windows.ts no longer defines makeWindow; repoint this case.");
    const end = source.indexOf("\n}\n", start);
    const body = source.slice(start, end).replace(/\/\/.*$/gm, "");
    const properties = [...body.matchAll(/\bguardFraction:\s*/g)];
    assert.ok(properties.length > 0, "makeWindow no longer assigns guardFraction; repoint this case.");
    const last = properties[properties.length - 1];
    return valueAt(body, last.index + last[0].length).trim();
  }

  for (const area of ["docs/agent/budgets-and-guards.md", "docs/agent/metering.md"]) {
    it(`${area} quotes the line makeWindow guards a provider reading on`, () => {
      const { doc, match: claim } = claimInDocument(readDocument(area), pattern);
      const code = providerBranchGuard();
      assert.equal(
        compact(claim[1]),
        compact(code),
        [
          `${doc} states the guard's definition, and makeWindow no longer assigns it.`,
          `  the document says: guardFraction = ${claim[1]}`,
          `  the code says:     guardFraction: ${code.replace(/\s+/g, " ")}`,
          "  Correct what the paragraph around it says the guard reads and why, then",
          "  the quoted line. This case reads both out of the files, so changing it",
          "  instead fixes nothing.",
        ].join("\n"),
      );
    });
  }
});

describe("the size of the files under docs/agent/ and docs/verification/", () => {
  // `CLAUDE.md`'s `## Docs` section says: "No file under `docs/agent/` or
  // `docs/verification/` should grow past about 20 KB, because an agent sent to
  // one reads all of it, and the change that pushes one over splits it the same
  // way." Nothing held it, and the change that splits one over is a change
  // somebody has to remember to make: the run that split the eight files past it
  // on 2026-12-03 measured the cap at 20,480 bytes, 20 KiB, the figure the audit
  // counted, and that is the number this holds — "about 20 KB" read as 20 KiB
  // rather than 20,000, which is what leaves the four files measured between the
  // two on 2026-12-03 alone rather than split. Three more were past it by
  // 2026-12-05, which is the case's whole argument: the cap is a sentence until a
  // case holds it, and the next paragraph in any topic file tips one over without
  // throwing, failing to typecheck, or reading wrong to anyone.
  const MAX_DOC_BYTES = 20 * 1024;

  // The index files are inside the walk rather than beside it, for the same
  // reason the cap covers the topic files: `docs/agent/security.md` and
  // `docs/verification.md` are read in full by an editor of what they index, so a
  // paragraph added to one costs that reader the same amount. The second page of
  // the verification index is in it for the reason it exists.
  const CAPPED_DIRS = ["docs/agent", "docs/verification"];
  const INDEX_PAGE = /^verification(?:-.+)?\.md$/;
  const SHAPES = [
    /^docs\/agent\/[^/]+\.md$/,
    /^docs\/agent\/[^/]+\/[^/]+\.md$/,
    /^docs\/verification\/[^/]+\.md$/,
    /^docs\/verification(?:-.+)?\.md$/,
  ];

  it("holds every one of them to the cap, so the next paragraph cannot tip one over", () => {
    const walked: string[] = [];
    const walk = (rel: string) => {
      for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
        const child = path.posix.join(rel, entry.name);
        if (entry.isDirectory()) walk(child);
        else if (entry.name.endsWith(".md")) walked.push(child);
      }
    };
    for (const dir of CAPPED_DIRS) walk(dir);
    for (const name of fs.readdirSync(path.join(root, "docs"))) {
      if (INDEX_PAGE.test(name)) walked.push(path.posix.join("docs", name));
    }

    // A walk that finds nothing passes, so each of the four shapes the cap covers
    // has to hold something.
    for (const shape of SHAPES) {
      assert.ok(
        walked.some((rel) => shape.test(rel)),
        `${shape} matches no file under the repository, so this walk is not reading what \`CLAUDE.md\`'s \`## Docs\` section caps. If a directory moved or an index was renamed, point this case at the new path.`,
      );
    }

    const over = walked
      .map((rel) => ({ rel, size: fs.statSync(path.join(root, rel)).size }))
      .filter(({ size }) => size > MAX_DOC_BYTES)
      .sort((left, right) => right.size - left.size);

    assert.deepEqual(
      over.map(({ rel }) => rel),
      [],
      [
        "These files are past the cap `CLAUDE.md`'s `## Docs` section sets:",
        ...over.map(({ rel, size }) => `  ${rel} — ${size} bytes, ${size - MAX_DOC_BYTES} over`),
        "  Split each along a real seam into a new topic file beside it, and add the",
        "  new file's line to the index that holds its parent's. `CLAUDE.md`'s `## Docs`",
        "  section describes that change, and it is how the eight files past the cap",
        "  before this case were split. Do not raise the cap: an agent sent to one of",
        "  these files reads all of it, which is the reason the cap exists.",
      ].join("\n"),
    );
  });
});

describe("file:line citations in CLAUDE.md, docs/agent, docs/verification and src/ comments", () => {
  // A line number is the one part of a citation that moves while nobody touches
  // the sentence holding it. Six comments went on sending readers to
  // `orchestrator.ts:373` for the note on reusing a `globalThis` key after that
  // note had moved some four hundred lines down (audit L67), and each still read
  // as exact. A citation that lands inside its file cannot be told from a right
  // one without reading the line, so what is pinned is the half that is
  // mechanical: a line past the end of the file it names, which is wrong
  // whatever the file now says.
  //
  // Read: `CLAUDE.md`, everything under `docs/agent/`, `docs/verification.md`
  // with its other pages and the files under `docs/verification/`, and the
  // comment lines of everything under `src/` — the documents `CLAUDE.md` tells
  // an editor to trust. Not read: `proposals/` and the dated records at the
  // repository root, which are history and say so. Not held against the tree:
  // a reading pinned to a commit — the citation followed by `at` and the commit,
  // as the UI density audit's are — because it names a line at that commit; and
  // a name no file in the repository answers to, such as the CLI's own bundle,
  // because there is nothing here to measure it against. A bare name that
  // several files share is held against the longest of them.
  const SKIP = new Set(["node_modules", ".git", ".next", ".test-build", ".data", ".claude"]);
  const CITATION = /((?:[\w.@[\]-]+\/)*[\w.@[\]-]*\.[A-Za-z]\w*|Dockerfile):(\d+)(?:[-–](\d+))?/g;
  const PINNED = /^`? at `[0-9a-f]{7,40}`/;
  const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*)/;

  function filesUnder(dir: string, keep: (name: string) => boolean): string[] {
    const found: string[] = [];
    const walk = (rel: string) => {
      for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
        if (SKIP.has(entry.name)) continue;
        const child = rel ? path.posix.join(rel, entry.name) : entry.name;
        if (entry.isDirectory()) walk(child);
        else if (entry.isFile() && keep(entry.name)) found.push(child);
      }
    };
    walk(dir);
    return found.sort();
  }

  const byName = new Map<string, string[]>();
  for (const rel of filesUnder("", () => true)) {
    const name = path.posix.basename(rel);
    byName.set(name, [...(byName.get(name) ?? []), rel]);
  }
  const lengths = new Map<string, number>();
  function lengthOf(rel: string): number {
    let length = lengths.get(rel);
    if (length === undefined) {
      const text = read(rel);
      length = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
      lengths.set(rel, length);
    }
    return length;
  }

  /** Every file a cited name could mean, a path matched from its last segment up. */
  function filesNamed(cited: string): string[] {
    const name = cited.replace(/^(?:\.\.?\/)+/, "");
    const sharing = byName.get(path.posix.basename(name)) ?? [];
    return name.includes("/") ? sharing.filter((rel) => rel === name || rel.endsWith(`/${name}`)) : sharing;
  }

  const isMarkdown = (name: string) => name.endsWith(".md");
  const documents = [
    "CLAUDE.md",
    ...filesUnder("docs/agent", isMarkdown),
    ...fs
      .readdirSync(path.join(root, "docs"))
      .filter((name) => /^verification(?:-.+)?\.md$/.test(name))
      .map((name) => `docs/${name}`),
    ...filesUnder("docs/verification", isMarkdown),
  ];
  const sourceComments = filesUnder("src", () => true);

  it("points every one inside the file it names", () => {
    let checked = 0;
    const problems: string[] = [];
    const scan = (rel: string, onlyComments: boolean) => {
      read(rel)
        .split("\n")
        .forEach((line, at) => {
          if (onlyComments && !COMMENT_LINE.test(line)) return;
          for (const citation of line.matchAll(CITATION)) {
            if (PINNED.test(line.slice(citation.index + citation[0].length))) continue;
            const files = filesNamed(citation[1]);
            if (files.length === 0) continue;
            checked += 1;
            const cited = Number(citation[3] ?? citation[2]);
            const longest = Math.max(...files.map(lengthOf));
            if (cited > longest) {
              const named = files.length === 1 ? `${files[0]} has ${longest} lines` : `the longest of ${files.join(", ")} has ${longest}`;
              problems.push(`${rel}:${at + 1} cites ${citation[0]}, and ${named}`);
            }
          }
        });
    };
    for (const rel of documents) scan(rel, false);
    for (const rel of sourceComments) scan(rel, true);

    assert.ok(checked > 0, unpinned("CLAUDE.md, docs/agent/, docs/verification/ or src/", CITATION));
    assert.deepEqual(
      problems,
      [],
      [
        "A file:line citation points past the end of the file it names:",
        ...problems.map((problem) => `  ${problem}`),
        "  Where the sentence states a rule, name the symbol rather than the line, which",
        "  survives the edits that move it. Where it is a dated reading, follow the",
        "  citation with `at` and the commit it was read at, so `git show` reproduces",
        "  it. This case reads the citations out of the files, so editing it instead",
        "  fixes nothing.",
      ].join("\n"),
    );
  });
});

describe("relative links in CLAUDE.md, README.md and docs/", () => {
  // A link is the other half of a citation, and it breaks the same silent way:
  // `budgets-and-guards/enforcement-modes.md` sent readers to
  // `budgets-and-guards/budgets-and-guards/install-window-limit.md` from
  // e8ec6522 on, because the target was written relative to the index rather
  // than to the topic file holding it, and every split that moves a paragraph
  // into a directory makes that mistake available again. A sweep on 2026-12-05
  // found it alone among some 1,500 links. Read: every link target and link
  // definition outside code, resolved against its own file's directory, or the
  // repository root for one that opens with `/`. Not read: a URL, a bare
  // `#anchor`, and whether an anchor names a heading, which no reader follows
  // by path.
  const SKIP = new Set(["node_modules", ".git", ".next", ".test-build", ".data", ".claude"]);
  const INLINE = /\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  const DEFINITION = /^\[[^\]]+\]:\s+(\S+)/gm;

  function markdownUnder(rel: string): string[] {
    const found: string[] = [];
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      if (SKIP.has(entry.name)) continue;
      const child = path.posix.join(rel, entry.name);
      if (entry.isDirectory()) found.push(...markdownUnder(child));
      else if (entry.name.endsWith(".md")) found.push(child);
    }
    return found;
  }

  /** A target this case resolves, or null for one it does not read. */
  function localPath(target: string): string | null {
    if (/^[a-z][\w+.-]*:/i.test(target) || target.startsWith("#")) return null;
    const file = decodeURI(target.split("#")[0]);
    return file === "" ? null : file;
  }

  it("matches the targets it should and skips the ones it should not", () => {
    assert.equal(localPath("https://example.com/a.md"), null);
    assert.equal(localPath("mailto:someone@example.com"), null);
    assert.equal(localPath("#a-heading"), null);
    assert.equal(localPath("../testing.md#a-heading"), "../testing.md");
    assert.equal(localPath("install%20window.md"), "install window.md");
  });

  it("resolves every one to a file that exists", () => {
    const documents = ["CLAUDE.md", "README.md", ...markdownUnder("docs")];
    let checked = 0;
    const broken: string[] = [];
    for (const rel of documents) {
      const text = read(rel)
        .replace(/```[\s\S]*?```/g, "")
        .replace(/`[^`\n]*`/g, "");
      for (const pattern of [INLINE, DEFINITION]) {
        for (const match of text.matchAll(pattern)) {
          const file = localPath(match[1]);
          if (file === null) continue;
          checked += 1;
          const resolved = file.startsWith("/")
            ? path.posix.normalize(file.slice(1))
            : path.posix.join(path.posix.dirname(rel), file);
          if (!fs.existsSync(path.join(root, resolved))) {
            broken.push(`${rel} links ${match[1]}, which resolves to ${resolved}`);
          }
        }
      }
    }

    assert.ok(checked > 0, unpinned("CLAUDE.md, README.md or docs/", INLINE));
    assert.deepEqual(
      broken,
      [],
      [
        "A relative link resolves to no file:",
        ...broken.map((problem) => `  ${problem}`),
        "  A link resolves against the directory of the file holding it, so a target",
        "  written from an index's point of view breaks once its paragraph moves into",
        "  the topic directory. Correct the target in the document.",
      ].join("\n"),
    );
  });
});
