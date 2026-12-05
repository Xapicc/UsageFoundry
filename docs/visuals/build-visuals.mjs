#!/usr/bin/env node
// Bundles the process-map markdown files into one self-contained HTML page.
// Markdown rendering (marked) and diagram rendering (mermaid) load from CDN;
// with no network the page falls back to linking the .md files, which GitHub
// renders natively. Run: node docs/visuals/build-visuals.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const files = [
  ["README.md", "The whole foundry in one picture"],
  ["01-how-a-run-starts.md", "A run starts"],
  ["02-orchestrator-chat.md", "The orchestrator chat: before it proposes"],
  ["03-one-work-cycle.md", "One work cycle, top to bottom"],
  ["04-how-a-task-gets-closed.md", "How a task gets closed"],
  ["05-where-a-run-ends.md", "Where a run ends"],
  ["06-local-provider.md", "The local provider"],
];

const docs = files.map(([file, title]) => ({
  file,
  title,
  md: readFileSync(join(here, file), "utf8"),
}));

const data = JSON.stringify(docs).replace(/</g, "\\u003c");

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>UsageFoundry — process maps</title>
<script src="https://cdn.jsdelivr.net/npm/marked@12/marked.min.js"></script>
<script type="module">
import mermaid from "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs";
window.__mermaid = mermaid;
mermaid.initialize({ startOnLoad: false, theme: "neutral", securityLevel: "loose" });
document.dispatchEvent(new Event("libs-ready"));
</script>
<style>
  :root { --fg:#1a1a1a; --muted:#666; --line:#e2e2e2; --bg:#fff; --card:#fafafa; --accent:#7a4f01; }
  @media (prefers-color-scheme: dark) {
    :root { --fg:#e8e8e8; --muted:#999; --line:#333; --bg:#141414; --card:#1d1d1d; --accent:#e8b34b; }
  }
  * { box-sizing: border-box; }
  body { margin:0; font:16px/1.6 -apple-system, "Segoe UI", Roboto, sans-serif; color:var(--fg); background:var(--bg); }
  .wrap { display:flex; max-width:1200px; margin:0 auto; }
  nav { width:240px; flex:none; padding:24px 16px; position:sticky; top:0; height:100vh; overflow:auto; border-right:1px solid var(--line); }
  nav h1 { font-size:15px; margin:0 0 12px; }
  nav a { display:block; padding:6px 8px; border-radius:6px; color:var(--fg); text-decoration:none; font-size:14px; }
  nav a:hover { background:var(--card); }
  main { flex:1; min-width:0; padding:24px 32px 96px; }
  article { border-bottom:1px solid var(--line); padding:32px 0; }
  article h1 { font-size:26px; margin-top:0; }
  article h2 { font-size:20px; margin-top:36px; border-top:1px solid var(--line); padding-top:18px; }
  code { background:var(--card); padding:1px 5px; border-radius:4px; font-size:0.9em; }
  pre code { display:block; padding:12px; overflow:auto; }
  table { border-collapse:collapse; width:100%; font-size:14px; }
  th, td { border:1px solid var(--line); padding:6px 10px; text-align:left; }
  th { background:var(--card); }
  blockquote { border-left:3px solid var(--accent); margin:16px 0; padding:4px 16px; color:var(--muted); }
  .diagram { background:var(--card); border:1px solid var(--line); border-radius:8px; padding:16px; margin:16px 0; overflow-x:auto; text-align:center; }
  .diagram svg { max-width:100%; height:auto; }
  .offline { color:var(--muted); }
  @media (max-width: 800px) { nav { display:none; } main { padding:16px; } }
</style>
</head>
<body>
<div class="wrap">
<nav>
  <h1>UsageFoundry<br>process maps</h1>
  ${docs.map((d) => `<a href="#${d.file}">${d.title}</a>`).join("\n  ")}
</nav>
<main id="content">
  <p class="offline">Rendering needs network access for two CDN scripts. Without it, read the
  markdown sources — they are under <code>docs/visuals/</code> and GitHub renders their diagrams natively.</p>
</main>
</div>

<script id="doc-data" type="application/json">${data}</script>
<script>
(function () {
  var docs = JSON.parse(document.getElementById("doc-data").textContent);
  var content = document.getElementById("content");
  content.innerHTML = docs
    .map(function (d) {
      return '<article id="' + d.file + '">' + d.md + "</article>";
    })
    .join("");

  function render() {
    var mermaid = window.__mermaid;
    if (!mermaid || !window.marked) return setTimeout(render, 100);

    // Split each article's markdown, render prose with marked, hand mermaid
    // fences to mermaid verbatim.
    document.querySelectorAll("article").forEach(function (el) {
      var md = el.textContent;
      el.innerHTML = "";
      var re = /^\`\`\`mermaid\\s*$([\\s\\S]*?)^\`\`\`\\s*$/gm;
      var out = [];
      var last = 0, m;
      while ((m = re.exec(md)) !== null) {
        if (m.index > last) out.push({ kind: "md", text: md.slice(last, m.index) });
        out.push({ kind: "mermaid", text: m[1] });
        last = m.index + m[0].length;
      }
      if (last < md.length) out.push({ kind: "md", text: md.slice(last) });
      out.forEach(function (part) {
        var holder = document.createElement("div");
        if (part.kind === "md") {
          holder.innerHTML = window.marked.parse(part.text);
        } else {
          holder.className = "diagram";
          var pre = document.createElement("pre");
          pre.className = "mermaid";
          pre.textContent = part.text;
          holder.appendChild(pre);
        }
        while (holder.firstChild) el.appendChild(holder.firstChild);
      });
    });
    mermaid.run({ querySelector: "pre.mermaid" }).catch(function (e) { console.error(e); });
    document.querySelector(".offline") && (document.querySelector(".offline").style.display = "none");
  }
  render();
})();
</script>
</body>
</html>
`;

writeFileSync(join(here, "how-the-foundry-works.html"), html);
console.log("wrote", join(here, "how-the-foundry-works.html"));
