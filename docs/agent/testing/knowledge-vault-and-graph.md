# The knowledge vault reader, vault skill and graph view

[← testing index](../testing.md)

Read before adding or editing tests of `knowledge.ts`, `vaultSkill.ts`, `vaultPointer.ts`, `knowledgeGraph.ts`, `forceLayout.ts` and `canvasView.ts`.

`knowledge.test.ts` is the vault reader, and it earns its place on the `parsePlanUsage` grounds one step further out: it parses a *format*, and the format belongs to another program that nothing here can ask.

A link form the scanner does not know about is not an error and never will be — it is a note that reads as having fewer connections than it has, on a page whose entire purpose is to show connections — so each of the six forms Obsidian writes is a case, as are the two things that must **not** become links, a fenced block and an inline span, which one vault of engineering notes turns into hundreds of false tags and phantom notes if the stripper is wrong.

The resolution order is the other half and the sharper one: basename, then path, then alias, with ties to the shortest path.

Put aliases first and giving one note an alias equal to another note's filename silently repoints every link written with that filename — an edge nobody wrote, drawn confidently, with nothing anywhere to report it — so that inversion is its own case against a hand-built two-note fixture.

The broken-link cases are there because the tempting implementation drops what it cannot resolve, which turns a vault's dangling links into a graph that reads as complete, and the complete-looking one is the reading an operator would act on. Measured read-only on 2026-09-27 at `17ae20f`, the operator's 1,711-note vault has one. The 212 this sentence quoted until then was counted by a resolver that took a dot in a note's name for an attachment extension, the defect that made 705 of the 706 it reported that day false; so the dotted-name case is the same bar from the other side, because a link reported broken that is not sends somebody to fix a note that exists.

The backlinks case pins that a note view's incoming edge names the note it was written in. Every other field on the edge that names a note names the open one, and a panel drawn from them read "Sources MOC" in each of the hundred rows it showed on that note's own page, 1,777 backlinks answering "which notes link here" with nothing.

And the cache cases pin the only claim that makes the walk affordable — an unchanged vault returns the *same object*, an edited note invalidates and the notes beside it do not — because a cache that misses an edit shows yesterday's graph indefinitely with a "last scan" beside it saying otherwise.

The evicted-note case is the cache's other half, and its failure is silent in the worst way there is: nothing throws, the server just stops answering. An iCloud placeholder stats as bytes with no blocks, and a `readFileSync` of one waits on its download — on 2026-10-25, 1,470 of the operator's 2,031 notes, which held the event loop and `/api/health` for over twenty minutes after a restart and read as the settings page crashing. A sparse file is the fixture because it stats the same way and nothing short of a file provider otherwise does. The case pins that a placeholder is indexed by its path, so a link to it is not broken; that while pending it is in neither the orphan nor the missing-frontmatter list, since neither has been read; that a pending note does not rebuild the index on every scan; that the background read reaches the next one; and that a note read once is not queued again for still having no blocks, which a file macOS evicts after it was read would otherwise be on every scan.

The fixture is a `Record<path, contents>` literal materialised into a `mkdtemp` directory: there is no fixture-directory convention in this repo, every other file that needs files builds them the same way, and cache invalidation is a claim about `mtimeMs` and `size` that nothing short of a real file can carry.

It writes its own timestamps forward explicitly rather than trusting the clock, since a rewrite inside one coarse mtime tick keeps the old stamp and the test would pass by measuring nothing.

The browse and health cases were added when the vault got a page, and they earn their place on a different failure from the parser's: every one of them is a *count an operator reads as a fact about their vault*, and each way of getting it wrong leaves a page that looks right.

Facets counted over the filtered set rather than the whole vault give a picker whose every option says the number you are already looking at, and whose other options quietly vanish as you narrow — so the ancestor counting is pinned against a synthetic vault where a folder's own notes and its children's differ.

A folder filter written as `startsWith` matches `Archive` against `Archived Projects`, which is a filter that silently includes what it excludes; `noteType` reading the `type/moc` *tag* rather than the `type:` property turns a tag convention into a phantom type column, and the fixture's own `INDEX.md` is exactly that case.

The page window is pinned in both directions — that page two is disjoint from page one, and that an offset past the end lands on the last page rather than on nothing — because an empty final page is indistinguishable from a filter that matched nothing, and the operator's next move differs.

The three sort orders each tie-break on path, since an unstable order reshuffles rows under a reader between two identical requests.

And the health lists are pinned as coming from one pass with the counts, because a list sliced to a cap beside a count derived separately is how a panel comes to say "19 orphans" above twenty rows.

`vaultSkill.test.ts` is the generated vault-lookup skill, and it earns its place because the failure is silent *twice over* — once in a program that is not this one, and once in a model.

A SKILL.md whose frontmatter does not parse is skipped by the CLI: the spawn succeeds, the argv is right, the run's log says nothing, and the debug output only ever names the plugin it did load. So the frontmatter's shape is a case rather than a comment, and the case is the one a later edit is likeliest to break — that every key is on one line, asserted against a vault label carrying a colon and an em dash, because reflowing the description to fit the margin is a natural edit that turns the file into something YAML rejects.

The rest is the contract with the *reader*: that the resolved absolute path is in the body verbatim, that the instruction to stop rather than answer from memory survives, that the sentence forbidding writes survives — the vault's working directory was measured to grant **write**, as `--add-dir` and as the `additionalDirectories` entry that replaced it, and on an install with no managed sandbox that sentence is still the whole of the protection against a reader's shell — that the search is run `-B`, so a reader the vault is read-only to does not try to write its bytecode there, and which of the two search branches was taken, since a vault with no ranked search that quietly greps is a run making a claim about relevance nothing measured.

`findSearchScript`'s three cases pin the order and the absence, the absence being the one that matters: a script named but not there opens every cycle with a command that fails.

`vaultWritableBy` decides which runs keep the vault's write grant, and both ways of getting it wrong are silent. If a reader keeps it, that is the poisoning risk `docs/agent/security/vault-write-boundary.md` exists for. If a vault run loses it, a night of Dreaming records nothing and reports a tool error nobody reads. Its cases cover the vault's own run in the folder and in a worktree under its store, and a vault below a mount root whose worktree is outside it but whose repository is the vault. On the other side are a name that only starts with the vault's (the case a prefix test gets wrong) and a run whose folder contains the vault. The argv each decision produces is asserted in `orchestrator.test.ts`'s `buildArgs` block. A reader gets the `Edit` deny last on the one `--disallowedTools`, and `denyWrite` beside its write set, on a resumed cycle too, since `--resume` restores neither. A reader with no write set keeps the `Edit` deny. A writable run's argv is byte-identical to the one from before the denies. A mutation removing either deny from the compiled module failed its case.

Deliberately not tested is `writeVaultSkill`, whose claims are about ownership and mode on an install this suite does not run on — `privsep.test.ts` is where that reasoning lives, and it is on `verification.md`'s not-yet-verified list rather than pretended at here.

`vaultPointer.test.ts` is what stands between a model's answer and a run's prompt, and it earns its place because every way of getting that wrong puts a plausible line in front of an agent and reports nothing. `readJudgeVerdict`'s cases are the ones the judge was seen to produce: a path it invented (the backtest's 443bf8bc named a note that was never offered), the same note twice, a section that is not a heading of that note (and one that is, with its `#` marks dropped, as the judge always wrote them), and more picks than the schema allowed — each pinned as dropped rather than trusted, since a pick naming a note the agent cannot open is worse than no pick. `readSearchHits` throws rather than answering empty on output that is not the search's JSON, because "the vault had nothing" is the wrong line to log for a script that broke. `mergeCandidates` pins best rank across queries, the rule that put the backtest's one recovered miss (879ea8c5's proposal note, found by the gate's own query and by no task title) in front of the judge. `noteShape` is the containment rule at its one read of the vault, with a symlink out and a `../` path refused. It also has the freshness the notice shows: a frontmatter tag and an inline one, a date with a time on it, and a non-date or a near-miss tag left out. Those last two matter because both are frontmatter a run can write, and both land in another run's prompt. `vaultPointerNotice` is the treatment itself, so its cases pin the line a pick prints: status, date and `contradicted` where the note has them, nothing where it does not, no status outside the vault's three, and the sentence telling the run to trust what it observes. And the holdout case asserts the two experiments' arms actually differ over 400 ids: sharing a preimage would put the same runs in the same arm of both, which nothing later could separate. `vaultTopics` and `querySystem` are the vault describing itself to the query writer, and their cases are the ways that description goes quietly wrong: form tags (`type/`, `status/`) heading the list in a `topic/`-namespaced vault, a note counted twice because three of its tags share an area, a vault with no namespace losing its tags entirely, one area's subtopics crowding the others out, and an untagged vault being told about subjects it does not hold. Deliberately not tested is what `resolveVaultPointer` answers, which needs a real `claude` and vault; the backtest in `docs/verification/knowledge-and-plugins.md` is its measurement. What it spawns its two children with is tested, below. The project-note cases pin the one link between a run and its repository's note, the `repo:` field: matched on its last segment and case-insensitively, a near-miss name and a non-project or archived note refused, because a miss starts every run there without its note and a false match shows them another project's. The abstract and sections are bounded and the status kept to the vault's three, since all of it is run-written text in another run's prompt, and the read is contained as `noteShape`'s is. Breaking the archived check, the callout reader or the export's strip each failed a case. The fact cases pin `projectFacts`' split (a bullet with its indented lines, a paragraph outside one, ids per section), `readFactsVerdict`'s hold on the judge (an invented id, a repeat, the count and the character cap), and the block's grouping and fixed last line, because each wrong is a plausible line in a run's prompt.

`vaultPointerCredentialSpawn.test.ts` pins what `resolveVaultPointer` hands its two children, asked from the children's side, because getting it wrong is silent: the pointer answers `picked` either way, and a run that rewrote `_Meta/vault_search.py` has the operator's key printed back to it at the next run's start (board task `299474db`). It drives `resolveVaultPointer` with a stub `CLAUDE_BIN` and a stub search script, with fake values for the API key, the OAuth token, `ANTHROPIC_AUTH_TOKEN`, the three AWS keys, the Bedrock bearer and the Foundry key and `CLAUDE_CODE_USE_BEDROCK` in the server's environment. The search case asserts none of those names or values in the script's `/proc/self/environ`. The gate case asserts, for both calls, no API key, OAuth token, AWS key or Foundry key in the gate's environment, the two descriptors read to their values, and the AWS key endpoint answering the fake keys. Both failed against main. Mutated in the compiled build, dropping `writeCredentialPipes` from `runChild` failed both (the unwritten pipe held the gate to its deadline), and skipping `assistProviderCredentials` in `runGate` failed the gate case with `AWS_ACCESS_KEY_ID` in its environment.

`knowledgeGraph.test.ts` and `forceLayout.test.ts` are the graph view, and they earn their place on `knowledge.test.ts`'s grounds one layer up: every decision either file makes is invisible from the picture it produces, because a wrong graph is still a graph.

`parseGraphQuery`'s cases are one per way of misreading the box, and each one is a *quiet* misreading — a quoted phrase split into two AND terms narrows the result instead of failing, a `tag:` read as a bare term matches the word in a title, an `OR` dropped turns a union into an intersection, and a lone `-` left as a literal blanks the whole graph for as long as it takes to type the next character.

That last one was a real defect and the test was written failing.

`groupIndexFor`'s two are the whole of what the reorder buttons are for: first-match-wins is the rule the numbered rows in the panel *state*, so a scan that returned the last match instead would leave the operator moving rows and watching nothing change.

The filter cases split on where each predicate is evaluated rather than on what it does, since the order is the part that can be wrong while every individual answer is right: a kind toggle has to take the edges that reached it away too, or the graph keeps links to nodes that are gone; and **orphan is decided against what the other filters left**, not against the vault, so hiding tags turns tag-only notes into orphans and the orphan toggle then has to be able to hide them.

`localGraph`'s are the depth walk in both directions plus the neighbour-links pass, which is the one that adds edges the walk itself never traversed — omit it and the setting silently does nothing at depth 1, which is the depth it is most often looked at.

`coerceGraphSettings` is read straight out of `localStorage`, so its cases are the hostile ones: every slider clamped on the way *out* as well as in, a group colour that is not `#rrggbb` refused before it reaches a canvas fill that ignores it silently and keeps the last colour drawn, and `defaultGraphSettings()` handing back a fresh object rather than the shared `GRAPH_DEFAULTS` a reset would otherwise mutate for the rest of the session.

`capGraph` is the deliberate degradation, and what is pinned is which nodes survive — the hubs — and that the loss is *reported*, because a graph silently missing a third of the vault is the failure this exists to avoid.

`forceLayout.test.ts` is the arithmetic under it, and four of its cases are for faults that produce a picture rather than an error.

**Barnes-Hut is asserted against the exact all-pairs sum it stands in for**, which is the only way to say the approximation is the same force: the tree is the optimisation and `repulsionExact` is the definition, and a tree that quietly disagrees just lays the graph out differently and nobody can tell which one is right.

Two coincident nodes are the case that found two defects at once, both of which were in the source and neither of which threw — the second node was being dropped out of the quadtree entirely at the depth cap, so it exerted no repulsion on anything and sat inside its neighbour forever; and the fixed nudge that separates a zero distance pushed *both* of them the same way, which moves the pair and never separates it.

The sign now comes from the index order so the two disagree about which way apart is.

The cooling case is the frame budget on the page: `step` must return `false` once the alpha is under `ALPHA_MIN` and the component stops asking for frames on that answer, so a curve that never reaches it is a canvas repainting a settled layout for as long as the tab is open.

A pin is asserted to hold *exactly*, because the whole of "drag a node and it stays where you dropped it" is that the forces cannot move it, and a spring that nudges a pinned node a pixel a frame reads as drift nobody can attribute.

And every coordinate is asserted finite over a full settle, since one `NaN` anywhere in the integrator propagates through the next frame's centre of mass and empties the canvas with nothing logged.

`canvasView.test.ts` is the view above that layout, and it exists because the arithmetic became assertable: the transform, the hit test and the framing were private inside `KnowledgeGraphCanvas` until `canvasView.ts` was extracted, and a component's internals are not something this suite can reach.

Its grounds are `forceLayout.test.ts`'s exactly — a canvas has no layout engine underneath to disagree with it, so a wrong transform draws a graph that is merely somewhere else and is indistinguishable from a layout choice until someone tries to click on it.

**A zoom is asserted to leave the point under the cursor fixed**, which is the one invariant that separates a wheel that feels like moving a camera from one that feels like the page fighting back, and it is asserted again *at the clamp*, where the fault has a different shape: a factor the limit refuses must contribute nothing to the pan either, or the graph creeps sideways under a wheel that visibly is not zooming, which reads as a rendering fault rather than an arithmetic one.

The cull rectangle is checked against `screenToWorld` rather than against numbers, because it is a second copy of the transform written in different-looking arithmetic and the symptom of the two disagreeing is marks vanishing near an edge — on a graph, indistinguishable from there being no link there.

`fitView` is asserted over a bounding box with **no extent** — one node, or a row of them on an exact horizontal — since that divides by zero into an `Infinity` scale and a blank canvas with nothing in the console, and the `Math.max(1, …)` that prevents it looks like defensive noise until it is gone.

`nearestWithin` pins nearest-over-first in both list orders, which is what makes it a rule rather than an accident of ordering: overlap is routine at low zoom and "whichever the vault listed earlier" is not something an operator can see, predict or report precisely.

And the line-mode wheel case is the one that is invisible on the hardware it was written on: Firefox reports a notch as three lines where the others report a hundred pixels, so a delta taken literally is a factor of 1.005 — a zoom that reads as absent rather than broken, in the one engine nobody had open.

Deliberately not tested is everything in that module that only calls a browser API — `observeCanvasSize`, `observeTheme`, `probeTokens`, `sizeCanvasToHost`.

There is no DOM in this suite, what a test of them would assert is that `ResizeObserver` and `getComputedStyle` exist, and the claims that actually matter about them — that a probe re-resolves on a theme flip, that a backing store is sized at the right ratio — are a browser's answer and belong on `verification.md`'s by-hand list, where they now are.
