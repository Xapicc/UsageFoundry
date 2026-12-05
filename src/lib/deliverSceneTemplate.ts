import fs from "node:fs";
import path from "node:path";

type Git = (cwd: string, ...args: string[]) => string;

/**
 * What a scene starts from: a repository on `main` with one base commit, and an
 * empty bare repository to push it to. The Deliver test files take both, and the
 * other callers — `landResolverRechecksHarness.ts`, which pushes the base, and
 * `runTrailers.test.ts`, `slotLinkBeforeSpawn.test.ts` and `gitDirRead.test.ts`,
 * which pass `null` for the remote — take only the base, or the base and the
 * remote; their doors read the index differently, so the re-read below is theirs
 * to think about.
 * Both are built once per distinct set of base files and copied after that,
 * because the init, add, commit and rev-parse a scene used to run were most of
 * its git processes, and the suite's cost is those processes under load.
 * Nothing in a copy names the scene: `origin` is added afterwards, so each
 * still starts from a repository of its own. A copy differs from a repository
 * built in place in one way: its index holds the template's stat data, so git
 * re-reads the tracked files once before it calls the tree clean. The Deliver
 * files' doors ask `status --porcelain`, which does that re-read.
 */
const templates = new Map<string, { repo: string; bare: string; base: string }>();

export function seedScene(
  root: string,
  git: Git,
  repo: string,
  remote: string | null,
  baseFiles: Record<string, string> = {},
): string {
  const key = `${root}\0${JSON.stringify(baseFiles)}`;
  let template = templates.get(key);
  if (!template) {
    const dir = path.join(root, `scene-template-${templates.size}`);
    // Whatever an earlier build that threw left here: the template is only
    // recorded once it is whole, and a retry must not meet half of one.
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const templateRepo = path.join(dir, "repo");
    const templateBare = path.join(dir, "bare.git");
    fs.mkdirSync(templateRepo);
    git(templateRepo, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(templateRepo, "shared.txt"), "base\n");
    for (const [file, content] of Object.entries(baseFiles)) {
      fs.writeFileSync(path.join(templateRepo, file), content);
    }
    git(templateRepo, "add", "-A");
    git(templateRepo, "commit", "-q", "-m", "base");
    git(root, "init", "-q", "--bare", templateBare);
    template = { repo: templateRepo, bare: templateBare, base: git(templateRepo, "rev-parse", "main").trim() };
    templates.set(key, template);
  }
  fs.cpSync(template.repo, repo, { recursive: true });
  if (remote !== null) fs.cpSync(template.bare, remote, { recursive: true });
  return template.base;
}
