# How this was produced, and what was actually verified

[← UI density audit index](../ui-density-audit.md)

Holds §0, which is how much to trust a claim in the rest. Read before relying on a claim here as a measurement rather than a source reading. The dated notes that override parts of the audit are in [updates-after-landing.md](updates-after-landing.md).

## 0. How this was produced, and what was actually verified

### 0.1 What I could see

**There is no browser in this container.** No Chromium, no Playwright, nothing
that renders a page. I did not look at pixels and nothing in this document is a
judgement about how something looks.

What I did do:

- Installed dev dependencies (`NODE_ENV=development npm ci --include=dev`) and
  booted `next dev`. The app compiles and serves: `/api/login` answers 200 and
  `/settings` and `/runs/new` return 200 with a session cookie.
- Fetched the server-rendered HTML of those pages. This is worth almost nothing
  as evidence and I am saying so rather than implying otherwise: every page in
  this app is a client component that fetches on mount, so the SSR pass of
  `/settings` contains exactly one heading (`<h1>Settings</h1>`) and none of its
  seven sections. `/runs/new` renders its four card titles and nothing under
  them.
- Read the source of every surface named below, in full, and counted.

So **every finding in this document is a source finding**: peers counted in a
section, controls counted in a card, each control followed to what it does. Any
claim that reads like a visual judgement ("this is cramped") is not here.

### 0.2 What grounds each decision

- `CLAUDE.md` and every file under `docs/agent/` that it gates.
- `git log --follow` per file, to attribute each part of a page to the feature
  it arrived with. That attribution is the evidence for the diagnosis: this app's
  pages are fuzzy because **fourteen months of features were each appended to
  whichever page was nearest**, and no commit has ever removed or regrouped one.
- The landed narrow-viewport work at `2c43b27` and the four runs behind it.
  **That work is not the problem and this document does not touch it.** See §5.9.

### 0.3 Reading order for a build run

1. §5, *What must not change*. Read it before you open a file.
2. §1 and §2, the vocabulary and the promotion rule. These are the whole of the
   design language you are allowed to use.
3. Your own subsection of §3, and only yours.
4. §4, your run's file ownership and acceptance criteria.
