import { db } from "./db";
import type { Settings } from "./settings";

/**
 * The local provider: a model behind an OpenAI-compatible API that the operator
 * runs themselves, signed into from Settings.
 *
 * **Every local work cycle is spawned in Pi**, inside a bubblewrap that confines
 * the whole process to the cycle's write set (`piCycle.ts`). This file is the
 * sign-in and what the run loop asks of it; the cycle itself — its config
 * directory, sandbox, environment and sessions — is `piCycle.ts`, and its argv
 * is `buildPiArgs`. It used to be Claude Code pointed elsewhere; the operator
 * moved local runs to Pi on 2026-11-28 after Pi finished the same benchmark
 * batch in 59% of the time on 58% of the tokens
 * (`docs/verification/other-providers-local-performance.md`).
 *
 * **Spend is unknown, not zero.** Nothing prices a local model, so
 * `providerReportsSpend` says so and the loop withholds the `+=` exactly as it
 * does for Codex.
 */

/** What the operator signed in with. The token never leaves the server. */
export interface LocalSignIn {
  /** Scheme, host, port and any path prefix; no trailing slash, no `/v1`. */
  baseUrl: string;
  /** The provider key in the cycle's `models.json`. Null when the server wants none. */
  token: string | null;
  /** Handed to `--model`, the one model a cycle's `models.json` declares. */
  model: string;
  /**
   * The model's context window, the `contextWindow` Pi compacts against. Null
   * leaves `PI_DEFAULT_CONTEXT_TOKENS`.
   */
  contextTokens: number | null;
  signedInAt: number;
}

/** What the form gives. */
export type LocalSignInForm = Omit<LocalSignIn, "signedInAt">;

/**
 * The smallest context window the sign-in takes.
 *
 * Pi compacts `reserveTokens` (16,384) short of the window and a cycle asks for
 * up to `PI_MAX_OUTPUT_TOKENS` (32,768) per reply, so a window much below this
 * leaves a work cycle a conversation of a few turns before every request is a
 * compaction. Kept at the floor the Claude harness was given, which a local
 * cycle's own first request (about 5,500 tokens under Pi, measured 2026-11-28)
 * clears comfortably.
 */
export const MIN_LOCAL_CONTEXT_TOKENS = 65_536;
/** The largest window the sign-in takes. */
export const MAX_LOCAL_CONTEXT_TOKENS = 1_000_000;

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** Read the sign-in form, refusing anything that would fail at the spawn instead. */
export function parseLocalSignIn(input: {
  baseUrl?: unknown;
  token?: unknown;
  model?: unknown;
  contextTokens?: unknown;
}): Parsed<LocalSignInForm> {
  const rawUrl = typeof input.baseUrl === "string" ? input.baseUrl.trim() : "";
  if (!rawUrl) return { ok: false, error: "A base URL is required." };
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, error: `Not a URL: ${rawUrl}` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: `The base URL must be http or https, not ${url.protocol}` };
  }
  // In the URL a credential would reach the child's environment as part of the
  // base URL, and the page reads the base URL back — so it would be on screen.
  if (url.username || url.password) {
    return { ok: false, error: "Put the credential in the token field, not in the URL." };
  }
  if (url.search || url.hash) {
    return { ok: false, error: "The base URL cannot carry a query string or a fragment." };
  }
  const baseUrl = url.toString().replace(/\/+$/, "");
  // Claude Code appends `/v1/messages` itself, so a pasted `…/v1` is a request
  // to `/v1/v1/messages` — a 404 at the first cycle that names nothing.
  if (/\/v1$/i.test(baseUrl)) {
    return {
      ok: false,
      error: "Leave /v1 off the base URL — Claude Code appends /v1/messages itself.",
    };
  }

  const model = typeof input.model === "string" ? input.model.trim() : "";
  if (!model) return { ok: false, error: "A model id is required." };
  // It reaches argv as the value of `--model`; one starting with a dash would
  // be read as a flag of its own.
  if (model.startsWith("-") || /[\s\u0000-\u001f]/.test(model) || model.length > 200) {
    return { ok: false, error: `Not a model id this can pass on a command line: ${model}` };
  }

  const rawToken = typeof input.token === "string" ? input.token.trim() : "";
  if (/[\r\n\u0000]/.test(rawToken) || rawToken.length > 4096) {
    return { ok: false, error: "The token cannot contain line breaks." };
  }

  const contextTokens = parseContextTokens(input.contextTokens);
  if (!contextTokens.ok) return contextTokens;

  return {
    ok: true,
    value: { baseUrl, token: rawToken || null, model, contextTokens: contextTokens.value },
  };
}

/** Blank is no window; anything else has to be a whole number the CLI can use. */
function parseContextTokens(raw: unknown): Parsed<number | null> {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
  if (text === "") return { ok: true, value: null };
  const n = Number(text);
  if (!Number.isInteger(n)) {
    return { ok: false, error: `The context window has to be a whole number of tokens, not ${text}.` };
  }
  if (n < MIN_LOCAL_CONTEXT_TOKENS || n > MAX_LOCAL_CONTEXT_TOKENS) {
    return {
      ok: false,
      error: `The context window has to be between ${MIN_LOCAL_CONTEXT_TOKENS} and ${MAX_LOCAL_CONTEXT_TOKENS} tokens, not ${n}.`,
    };
  }
  return { ok: true, value: n };
}

/* ------------------------------------------------------------------ */
/* Storage                                                             */
/* ------------------------------------------------------------------ */

interface LocalProviderRow {
  base_url: string;
  token: string | null;
  model: string;
  context_tokens: number | null;
  tool_references: number | null;
  signed_in_at: number;
}

/**
 * The sign-in, or null when signed out.
 *
 * In the database rather than a file in the agents' home, which is the opposite
 * of Codex's choice and for the opposite reason: Codex's CLI reads its own
 * credential file, so the agent uid has to be able to open it. This one is read
 * by the server and handed to one child at a time through its environment, so
 * it can stay under `/data`, which no agent can traverse.
 */
export function getLocalSignIn(): LocalSignIn | null {
  const row = db()
    .prepare(
      "SELECT base_url, token, model, context_tokens, signed_in_at FROM local_provider WHERE id = 1",
    )
    .get() as LocalProviderRow | undefined;
  if (!row) return null;
  return {
    baseUrl: row.base_url,
    token: row.token,
    model: row.model,
    contextTokens: row.context_tokens,
    signedInAt: row.signed_in_at,
  };
}

export function saveLocalSignIn(value: Omit<LocalSignIn, "signedInAt">): LocalSignIn {
  const signedInAt = Date.now();
  db()
    .prepare(
      `INSERT INTO local_provider (id, base_url, token, model, context_tokens, signed_in_at)
       VALUES (1, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET base_url = excluded.base_url,
         token = excluded.token, model = excluded.model,
         context_tokens = excluded.context_tokens,
         signed_in_at = excluded.signed_in_at`,
    )
    .run(value.baseUrl, value.token, value.model, value.contextTokens, signedInAt);
  return { ...value, signedInAt };
}

export function clearLocalSignIn(): void {
  db().prepare("DELETE FROM local_provider WHERE id = 1").run();
}

/**
 * Every local-provider run that has worked on this branch, oldest first.
 *
 * By the ref rather than by walking `continues_run`, because the question is
 * whether a local model ever committed here, and a chain is one way of sharing
 * a ref rather than the only one. Branch names carry a random suffix, so two
 * unrelated runs do not meet on one.
 */
export function localRunsOnBranch(repoRoot: string, branch: string): string[] {
  const rows = db()
    .prepare(
      `SELECT id FROM runs
        WHERE repo_root = ? AND worktree_branch = ? AND provider = 'local'
        ORDER BY created_at`,
    )
    .all(repoRoot, branch) as { id: string }[];
  return rows.map((r) => r.id);
}

/* ------------------------------------------------------------------ */
/* Signing in                                                          */
/* ------------------------------------------------------------------ */

/**
 * How long the probe waits. A local server commonly loads the model on its
 * first request, and a large one takes most of a minute off a cold disk.
 */
const PROBE_TIMEOUT_MS = 120_000;

/**
 * Ask the endpoint for one token, the way a work cycle will ask it.
 *
 * `POST /v1/chat/completions` rather than a model list, because that is the one
 * route a cycle's Pi calls (`piModelsJson`'s `openai-completions`), and a server
 * can answer a model list perfectly well and then fail every cycle. The answer
 * has to be a chat completion — a `choices` array — not merely a 200. Null when
 * it is; otherwise one sentence saying what came back.
 */
export async function probeLocalEndpoint(
  value: LocalSignInForm,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  let res: Response;
  try {
    res = await fetchImpl(`${value.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${value.token ?? LOCAL_TOKEN_PLACEHOLDER}`,
      },
      body: JSON.stringify({
        model: value.model,
        max_tokens: 1,
        messages: [{ role: "user", content: "ping" }],
      }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
  } catch (err) {
    const cause = (err as { cause?: { code?: string } }).cause?.code;
    const reason = cause ?? (err as Error).message;
    return `Could not reach ${value.baseUrl}: ${reason}.`;
  }
  const body = await res.text().catch(() => "");
  if (!res.ok) {
    return `${value.baseUrl} answered ${res.status}: ${body.slice(0, 300) || res.statusText}`;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return `${value.baseUrl} answered 200 with something that is not JSON, so it is not an OpenAI-compatible API.`;
  }
  if (!Array.isArray((parsed as { choices?: unknown } | null)?.choices)) {
    return `${value.baseUrl} answered 200 but not with a chat completion, so a local cycle could not read it.`;
  }
  return null;
}

/**
 * How long the door waits for the model list. Short, because a person is at the
 * door; a server that cannot list in this time is treated as unreachable.
 */
const MODEL_LIST_TIMEOUT_MS = 3_000;

/**
 * Ask the endpoint which models it serves, so a run is not admitted for an id
 * the server has stopped answering to (a weights swap renames it, and every
 * cycle then ends on a 404). Null when the model is listed, or when the server
 * does not answer the list in the OpenAI shape — it is then not possible to
 * tell, and refusing would block servers that never implemented it. A list that
 * does not arrive in `MODEL_LIST_TIMEOUT_MS` is the same case: a server busy
 * generating answers slowly, and a short wait says nothing about whether it
 * serves the model. Matched on id only, and never rewritten: the id on
 * `runs.model` is what names the weights a review compares.
 *
 * `namedBy` picks the advice: the sign-in's own model is fixed under Settings,
 * while one typed on a form is picked again there.
 */
export async function checkLocalModelServed(
  signIn: { baseUrl: string; token: string | null },
  model: string,
  fetchImpl: typeof fetch = fetch,
  namedBy: "sign-in" | "form" = "sign-in",
): Promise<string | null> {
  let res: Response;
  try {
    res = await fetchImpl(`${signIn.baseUrl}/v1/models`, {
      headers: { authorization: `Bearer ${signIn.token ?? LOCAL_TOKEN_PLACEHOLDER}` },
      signal: AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS),
    });
  } catch (err) {
    if ((err as Error).name === "TimeoutError") {
      console.error(`${signIn.baseUrl}/v1/models did not answer in ${MODEL_LIST_TIMEOUT_MS} ms; not checking that it serves ${model}`);
      return null;
    }
    const cause = (err as { cause?: { code?: string } }).cause?.code;
    const reason = cause ?? (err as Error).message;
    return `Could not reach ${signIn.baseUrl}: ${reason}. Start llcal and Splash, or fix the sign-in.`;
  }
  const body = await res.text().catch(() => "");
  if (res.status === 502) {
    return `${signIn.baseUrl} answered 502: ${body.slice(0, 300) || res.statusText}`;
  }
  if (res.status !== 200) {
    console.error(`${signIn.baseUrl}/v1/models answered ${res.status}; not checking that it serves ${model}`);
    return null;
  }
  let data: unknown;
  try {
    data = (JSON.parse(body) as { data?: unknown } | null)?.data;
  } catch {
    data = undefined;
  }
  if (!Array.isArray(data)) {
    console.error(`${signIn.baseUrl}/v1/models answered 200 without a data array; not checking that it serves ${model}`);
    return null;
  }
  const ids = data
    .map((entry) => (entry as { id?: unknown } | null)?.id)
    .filter((id): id is string => typeof id === "string");
  if (ids.includes(model)) return null;
  const serves = ids.length > 0 ? `it serves: ${ids.join(", ")}` : "it serves no models";
  const advice =
    namedBy === "form"
      ? "Pick one of the models it serves, once it serves one."
      : "Sign in again under Settings with one of the models it serves.";
  return `${signIn.baseUrl} does not serve ${model}; ${serves}. ${advice}`;
}

/* ------------------------------------------------------------------ */
/* The child                                                           */
/* ------------------------------------------------------------------ */

/**
 * The key a cycle's `models.json` carries when the local server wants none.
 *
 * Never left out: Pi refuses a request to a provider with no key ("No API key
 * for provider"), and a server that ignores the header is not harmed by one.
 */
export const LOCAL_TOKEN_PLACEHOLDER = "local-provider";

/**
 * Local runs alive inside a window or stopped in it, in tokens, by model: the
 * usage page's only reading of a local model, because a Pi session is in none of
 * the transcripts the meters scan. Whole runs, on `installCodexTokens`' rule —
 * a row carries one total rather than one per cycle, so a run that began before
 * the window counts in full. Display only; no guard reads it.
 */
export function localTokensByModel(
  since: number,
): Array<{ model: string; runs: number; tokens: number }> {
  return db()
    .prepare(
      `SELECT model, COUNT(*) AS runs, SUM(tokens) AS tokens
         FROM (SELECT COALESCE(model, '(unknown)') AS model,
                      spent_tokens AS tokens,
                      COALESCE(finished_at,
                               CASE WHEN status IN ('paused', 'waiting-for-stack')
                                    THEN paused_at END)
                        AS stoppedAt
                 FROM runs
                WHERE provider = 'local' AND started_at IS NOT NULL)
        WHERE stoppedAt IS NULL OR stoppedAt >= ?
        GROUP BY model
        ORDER BY tokens DESC`,
    )
    .all(since) as Array<{ model: string; runs: number; tokens: number }>;
}

/**
 * The effort a work cycle of a run on `provider` gets: `--effort` for Claude,
 * `--thinking` for a local cycle's Pi.
 *
 * A local cycle takes `localRunEffort` and never `runEffort`: that one is
 * chosen for the frontier model, and a local run inheriting it spent every
 * cycle at whatever an operator picked for Claude (`xhigh` on this install,
 * 2026-11-27). Codex has its own field on its own scale, read by
 * `buildCodexArgs` rather than here.
 */
export function cycleEffort(
  provider: string | null,
  settings: Pick<Settings, "runEffort" | "localRunEffort">,
): Settings["runEffort"] {
  return provider === "local" ? settings.localRunEffort : settings.runEffort;
}
