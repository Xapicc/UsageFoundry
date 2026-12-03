import { strict as assert } from "node:assert";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { FirstRun } from "./FirstRun";

/**
 * The card a dashboard with no billable turn shows instead of its meters.
 *
 * Its second item is the only guidance on the page for the install whose
 * `~/.claude` is the wrong one, and it used to name `CLAUDE_HOME`, which
 * compose pins: a container operator following it edited nothing that
 * mattered, and the card looks the same whether its advice works or not.
 */

function text(fileCount: number): string {
  return renderToStaticMarkup(
    <FirstRun transcriptDir="~/.claude/projects" fileCount={fileCount} />,
  ).replace(/<[^>]+>/g, "");
}

test("names the knobs compose actually reads for the mounted ~/.claude", () => {
  const card = text(0);
  assert.match(card, /UF_CLAUDE_DIR/);
  assert.match(card, /docker compose up -d/);
  // Still named, for the install that is not a container.
  assert.match(card, /Outside Docker, set CLAUDE_HOME/);
  assert.doesNotMatch(card, /CLAUDE_HOME points somewhere else/);
});
