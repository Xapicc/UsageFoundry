/**
 * The chat's proposals and questions: the rows, the pure plans, and the
 * decisions approving them makes.
 *
 * Split from `chat.ts` along the file's two jobs: that one is the *turn* —
 * the claim, the child, the settle — and this is the `chat_proposals` and
 * `chat_questions` tables read and written around it. `chat.ts` keeps
 * re-exporting everything here, so a route, a page or a test that imports
 * `./chat` for a proposal sees it unchanged, and `markProposal`'s one writer
 * per table holds with one home per table as before.
 *
 * The module edge runs one way at load: `chat.ts` imports
 * `settleOpenQuestions` from here, inside `sendChatMessage`'s no-`await`
 * window, and nothing here is read off `chat.ts` at module evaluation —
 * `answerChatQuestions` needs `sendChatMessage`, which stays there, and takes
 * it through a dynamic import for `finishTurn`'s reason with `workflows.ts`:
 * a static edge back would be a cycle the two modules load in whatever order.
 */

import { randomUUID } from "node:crypto";
import { db } from "./db";
import { chatGuards, narrowGuards, type RunGuards } from "./settings";
import { dataDirRefusal } from "./serverLock";
import { installBudgetRefusal, installWindowPolicy } from "./installBudget";
import { isJsonObject } from "./http";
import { checkLocalModelServed, getLocalSignIn } from "./localProvider";
import {
  getTemplate,
  normalizeTemplateInput,
  templateHoldingName,
  updateTemplate,
  type RunTemplate,
  type TemplateInput,
  type TemplateKnowledge,
} from "./templates";
import type { RunProviderDTO } from "./apiTypes";
import {
  agentDefinition,
  agentKnowledgeOf,
  agentRefusal,
  currentAgentKnowledge,
  getAgent,
  type RegistryAgent,
} from "./agents";
import {
  carriesFractionGuard,
  fractionGuardRefusal,
  guardWindowsOf,
  installWindowDoorRefusal,
  installWindowPolicyIsOff,
  providerTerminusRefusal,
  type GuardSnapshots,
  type GuardWindows,
} from "./budget";
import {
  createRun,
  DEPENDENCY_EDGES,
  dependencyCycle,
  topologicalOrder,
  type CreateRunInput,
  type DependencyEdge,
  type RunDependencyInput,
} from "./orchestrator";
import type { ChatOutcome } from "./chat";

/**
 * What became of a proposal.
 *
 * `superseded` is the orchestrator replacing a card it had already written, and
 * it is a fifth state rather than a deletion for `QuestionStatus`' reason one
 * table over: the thread has to read as what happened, and a card that vanished
 * reads as one nobody was ever shown. It is **decided** — not pending, so every
 * door that offers a proposal for decision refuses it — and it is not a failure:
 * nothing went wrong, the work was restated.
 *
 * It can only be reached from `pending`, by the conditional UPDATE in
 * `createProposalReplacing`. A proposal the operator has already approved,
 * rejected or failed out stays where it is, and the replacement is refused
 * rather than written beside a run nobody asked for twice.
 */
export type ProposalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "failed"
  | "superseded";

/**
 * What became of a question the chat put to the operator.
 *
 * `superseded` is the operator answering by saying something else, and it is a
 * third state rather than a deletion for `chat_proposals`' reason: the thread
 * has to read as what happened, and a question that vanished reads as one
 * nobody was ever asked.
 */
export type QuestionStatus = "pending" | "answered" | "superseded";

/**
 * What a proposal is a proposal *of*.
 *
 * `run` is the original and the default, for the reason `WorkflowNode.kind`
 * defaults to `run`: every row written before this existed says nothing there,
 * and the other reading would turn a queued run into a graph nobody wrote.
 *
 * `workflow` is the second, and what approving one does is deliberately weaker:
 * it **saves a workflow** and starts nothing. That is what keeps a graph a
 * person's rather than a model's — a saved workflow is form input exactly as a
 * template is, and the press of Run that turns it into agents is still the
 * operator's, on a page that draws the whole graph. The card in the chat is the
 * first of those two gates and it has to spell out what a canvas would show:
 * which guard set each block runs under, how many runs a deciding block may
 * start, and whether a merge block may pay to reconcile a conflict.
 *
 * `schedule` is the third, and it is the one kind whose approval **does** lead to
 * agents with nobody present — later, at every occurrence. That is why it can
 * only name a workflow a person already saved *with* a workflow-wide limit
 * (`scheduleRefusal`, asked at the tool call and again at the click), and why
 * the recurrence it carries is frozen on the row: the card spells the cadence
 * out, and a cadence on a card is a promise about when spending starts. The
 * workflow itself is read live, as a template is — it is a handle the operator
 * can open, and what a press of Run may do is decided there, not here.
 *
 * `workflow-run` is the fourth: approving one **presses Run** on a workflow a
 * person saved, with text the chat wrote for the inputs that workflow declares.
 * It is `run`'s division of labour one level up — the model writes work text
 * and picks among folders a person saved, and every guard, template, fan-out
 * cap and workflow-wide limit is the saved workflow's — and it can only name a
 * workflow that declares at least one input. That restriction is what keeps
 * the `workflow` kind's two decisions two: a graph the chat wrote can never
 * declare an input, so it cannot be saved by one card and started by another
 * with no person having opened it in the editor.
 *
 * `template-edit` is the fifth: approving one **rewrites a saved template's**
 * name, prompt and model. It is a card rather than the direct write it used to
 * be because a template is read live — every workflow block that names one,
 * scheduled ones included, starts its next run with whatever the row says — so
 * a rewrite written straight to the row reached unattended agents with nobody
 * having read it. The text before and after is frozen on the row, and approval
 * writes the frozen "after" only while the template still reads as the frozen
 * "before" (`planTemplateEditProposal`): the card is a diff, and a diff applied
 * to text the operator was not shown is a change nobody approved. Creating a
 * template is still a direct write, since nothing can name it until a person
 * or an approved card does.
 */
export type ProposalKind =
  | "run"
  | "workflow"
  | "schedule"
  | "workflow-run"
  | "template-edit";

/**
 * "Start this proposal's run after that one's."
 *
 * `specId` is the **chat's own label** rather than a proposal id, because the
 * model writes several proposals in one turn and has to be able to point one at
 * another before either has an id. It is resolved to a run id at approval —
 * against a sibling in the same batch, or against a proposal of this chat that
 * has already become a run — and a label that resolves to neither fails that
 * one proposal by name rather than starting it with no dependency at all, which
 * is a run told to wait that does not.
 */
export interface ProposalDependency {
  specId: string;
  edge: DependencyEdge;
  /** Carry on that run's branch rather than cutting a new one. */
  continueBranch: boolean;
}

export interface ChatQuestionRow {
  id: string;
  chat_id: string;
  created_at: number;
  question: string;
  /** JSON `string[]`, or `'[]'`. Read through `questionChoices`. */
  choices: string;
  /** SQLite has no boolean; 1 is "the operator may type instead of picking". */
  allow_text: number;
  status: QuestionStatus;
  /** The operator's words, verbatim. Null until answered, and on a superseded one. */
  answer: string | null;
  answered_at: number | null;
}

export interface ChatProposalRow {
  id: string;
  chat_id: string;
  created_at: number;
  kind: ProposalKind;
  /** Null when the proposal runs under `settings.chatDefaultGuards` instead. */
  template_id: string | null;
  /**
   * The saved agent this run is started as, by id, or null.
   *
   * An id rather than a copy — see the column note in `db.ts` — and on the
   * *work* side of the proposal beside the task and the folder, never on the
   * guard side: an agent holds no tool list and no permission mode, so naming
   * one decides who the run *is* and never what the run may do.
   */
  agent_id: string | null;
  /**
   * The model this run is started on, as the chat named it, or null for none.
   *
   * On the *work* side beside the agent and never on the guard side, and the
   * column note in `db.ts` is where the argument for that is: a model moves what
   * a run costs and never what it may do, so naming one widens nothing. Null
   * falls back to the template's model and then to `settings.defaultModel` —
   * one precedence, resolved in `planProposal`.
   *
   * Also written by the model decider where the chat named none, in which
   * case `model_note` says so.
   */
  model: string | null;
  /** The model decider's sentence about this proposal, or null where it was not asked. */
  model_note: string | null;
  /**
   * Which agent CLI the run is spawned as, or null for the ordinary Claude run.
   *
   * On the work side beside the model, and not a guard: it sets no budget, no
   * permission mode and no isolation choice. What it does change is which of
   * the Claude path's guarantees the run keeps, which is why the card states it
   * with the new-run form's warning rather than leaving it in a label — the
   * form's reason for keeping the choice with a person is that the person has
   * to be told the price, and the card is where this person is told it.
   */
  provider: RunProviderDTO | null;
  /**
   * JSON `string[]`: the tasks on the board this proposal is for, or null.
   * Read through `proposalTaskIds`.
   *
   * On the *work* side beside the agent and the task text — it records what
   * prompted the run — and it is neither a guard nor a trigger: it reaches no
   * budget, no permission mode and no isolation choice, and approving a proposal
   * that names tasks does not move them; the run claims them when it starts. See
   * the column note in `db.ts` and the frozen-versus-read paragraph in
   * docs/agent/chat.md.
   */
  task_ids: string | null;
  title: string;
  task: string;
  /** The prompt the task is appended to, when the chat wrote one for this run. */
  prompt_override: string | null;
  mount_id: string | null;
  folder: string | null;
  /** The chat's own label for this proposal, or null when it named none. */
  spec_id: string | null;
  /** JSON `ProposalDependency[]`, or null. Read through `proposalDeps`. */
  depends_on: string | null;
  /**
   * A workflow proposal's graph, as `normalizeWorkflowInput` left it. Null on a
   * run proposal — the two kinds carry different things and neither should be
   * read off the other's column.
   */
  graph: string | null;
  /**
   * A schedule proposal's workflow and recurrence, as JSON, or null. Read
   * through `proposedScheduleOf` in `schedules.ts`; null on every other kind,
   * for `graph`'s reason.
   */
  schedule: string | null;
  /**
   * A workflow-run proposal's workflow, input values and folder choice, as
   * JSON, or null. Read through `proposedWorkflowRunOf` in `workflowPlans.ts`;
   * null on every other kind, for `graph`'s reason.
   */
  workflow_run: string | null;
  /**
   * A template-edit proposal's template id and its name, prompt and model as
   * they read when the card was written and as the chat would have them, as
   * JSON, or null. Read through `proposedTemplateEditOf`; null on every other
   * kind, for `graph`'s reason.
   */
  template_edit: string | null;
  /**
   * The untemplated guard set frozen at proposal time, as JSON, or null.
   *
   * Null on a templated proposal, on a workflow one, and on every row written
   * before the column existed — read through `proposalGuards`, which falls back
   * to the live set rather than trusting any of those three to mean the same
   * thing as an empty guard set.
   */
  guards_json: string | null;
  status: ProposalStatus;
  run_id: string | null;
  /**
   * The workflow an approval settled onto: the one a workflow proposal saved,
   * a schedule proposal scheduled, or a workflow-run proposal started. Never a
   * run, and null until the approval — a card still waiting names its target
   * in its own blob, because `markProposal` rewrites this on every decision.
   */
  workflow_id: string | null;
  /** The press of Run a workflow-run proposal became. Null on every other row. */
  instance_id: string | null;
  decided_at: number | null;
  error: string | null;
  /**
   * The proposal that replaced this one, by id, and null on every other row.
   *
   * Written only by the UPDATE that moves this row to `superseded`, in the same
   * transaction as the replacement's INSERT, so a row carrying one always names
   * a proposal that exists — and a row that does not carry one was never
   * replaced, whatever else became of it.
   */
  superseded_by: string | null;
}

/**
 * The dependencies on a row, or none.
 *
 * Never throws: the column is written by this module and read back by it, but a
 * row hand-edited or written by an older build must not be able to make a chat
 * page 500. An unreadable list is no dependencies, which is the reading that
 * *fails safe* in only one direction — the proposal starts immediately instead
 * of waiting — so it is logged nowhere and shown everywhere: the card carries
 * what it is waiting for, so a list that silently emptied is visible before the
 * operator approves it rather than after.
 */
export function proposalDeps(
  row: Pick<ChatProposalRow, "depends_on">,
): ProposalDependency[] {
  if (!row.depends_on) return [];
  try {
    const parsed = JSON.parse(row.depends_on) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => {
      const e = (entry ?? {}) as Record<string, unknown>;
      const specId = String(e.specId ?? "");
      const edge = String(e.edge ?? "");
      if (!specId || !(DEPENDENCY_EDGES as readonly string[]).includes(edge)) return [];
      // Narrowed by the membership test above, which `includes` cannot express.
      return [{ specId, edge: edge as DependencyEdge, continueBranch: e.continueBranch === true }];
    });
  } catch {
    return [];
  }
}

/**
 * The tasks a proposal is for, in the order they were named, or none.
 *
 * Never throws, for `proposalDeps`' reason: a row an older build or a hand edit
 * left must not be able to 500 the chat page.
 */
export function proposalTaskIds(row: Pick<ChatProposalRow, "task_ids">): string[] {
  if (!row.task_ids) return [];
  try {
    const parsed = JSON.parse(row.task_ids) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === "string" && id !== "")
      : [];
  } catch {
    return [];
  }
}

/**
 * The choices a question offered, or none.
 *
 * Never throws, for `proposalDeps`' reason: the column is written by this module
 * and read back by it, but a row an older build or a hand edit left must not be
 * able to 500 the chat page. An unreadable list is *no* choices, which is the
 * reading that fails safe in only one direction — the question is still
 * answerable when `allow_text` is set, and unanswerable rather than silently
 * answerable with something nobody offered when it is not.
 */
export function questionChoices(
  row: Pick<ChatQuestionRow, "choices">,
): string[] {
  if (!row.choices) return [];
  try {
    const parsed = JSON.parse(row.choices) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((c) => (typeof c === "string" && c ? [c] : []));
  } catch {
    return [];
  }
}

/**
 * How many unanswered questions one chat may hold.
 *
 * `MAX_PENDING_PROPOSALS`' reasoning against a much smaller thing, which is why
 * the number is a fifth of it: a proposal is a card to scan and a question is a
 * decision to make, and past a handful of decisions the panel stops being a
 * question and becomes a form. A form gets skimmed, and a skimmed answer is
 * worse than no answer — the model proposes on it either way, and only one of
 * those two is something the operator will remember agreeing to.
 */
export const MAX_OPEN_QUESTIONS = 5;

/**
 * How many concrete answers one question may offer.
 *
 * The same argument one level down, and a larger number because picking from a
 * list is cheaper than answering one more question. Past this the choices are a
 * search rather than a decision, and what the operator wants then is to type.
 */
export const MAX_QUESTION_CHOICES = 8;

/**
 * How long one question may be, in UTF-16 code units (`String.length`).
 *
 * Not a style limit: `answerMessage` quotes every open question in full, and
 * `sendChatMessage` refuses that message past `MAX_CHAT_MESSAGE_BYTES` with a
 * sentence telling the operator to shorten it. One pasted log therefore made
 * Answer refuse on every question in the thread, the short ones included, over
 * text the operator never wrote — and the only way out was an ordinary message,
 * which supersedes them all unanswered. A code unit is at most three bytes, so
 * `MAX_OPEN_QUESTIONS` of these is under half the message limit and the rest is
 * left for the answers, the one part of it that refusal is right about.
 */
export const MAX_QUESTION_CHARS = 2_000;

/**
 * How long one choice may be, in UTF-16 code units (`String.length`).
 *
 * `MAX_QUESTION_CHARS`' reason one step on: a picked choice *is* the answer,
 * and `answerMessage` quotes it beside the question, so a pasted diff offered
 * as a choice got the operator refused for pressing the button it was drawn
 * on. Sized so that arithmetic still holds with one of these as every answer —
 * `MAX_OPEN_QUESTIONS` questions at their cap, each answered at this one, in
 * three-byte characters, is under half the message limit — which is why it is
 * 150 rather than a rounder 200, which crosses the half by about 300 bytes.
 * Comfortably more than anybody reads on a button either way.
 */
export const MAX_CHOICE_CHARS = 150;

/**
 * How long the text a proposal card shows as its task may be, in UTF-16 code
 * units (`String.length`): `propose_run`'s `task` and `propose_workflow`'s
 * `summary`.
 *
 * Not a style limit either. The card is the one place a person reads what an
 * agent will be told before agreeing to it, and that text is the part of a
 * proposal most likely to carry something the chat read in an issue, a pull
 * request or a file and passed on. Unbounded, a brief could be any length while
 * the card showed its first lines and "Approve N" took the rest on trust, so
 * the place an injected instruction would ride was exactly the place nobody
 * read. Eight thousand is a few minutes' reading and several times a long
 * brief; past it, the work is either several proposals or a brief pasting what
 * the run could read for itself, and the refusal says both.
 */
export const MAX_PROPOSAL_TASK_CHARS = 8_000;

/**
 * How many undecided proposals one chat may hold.
 *
 * The failure this bounds is specific and cheap to reach: "open a run for every
 * issue" against a repository with four hundred of them. Nothing downstream
 * would break — proposals are inert — but an approval list nobody can read is
 * an approval gate that gets clicked through, which is the same as not having
 * one. The tool refuses past this and says so, so the model asks for a filter
 * instead of silently proposing the first twenty-five.
 */
export const MAX_PENDING_PROPOSALS = 25;

export function listProposals(chatId: string): ChatProposalRow[] {
  return db()
    .prepare(
      // `rowid` rather than `id`, `listQuestions`' correction on the next table
      // over: `id` is a random UUID, so cards proposed inside one millisecond —
      // a model's parallel tool calls are handled back to back — would come back
      // in UUID order instead of the order the model proposed them in.
      "SELECT * FROM chat_proposals WHERE chat_id = ? ORDER BY created_at, rowid",
    )
    .all(chatId) as ChatProposalRow[];
}

export function getProposal(id: string): ChatProposalRow | null {
  return (
    (db().prepare("SELECT * FROM chat_proposals WHERE id = ?").get(id) as
      | ChatProposalRow
      | undefined) ?? null
  );
}

export function pendingProposals(chatId: string): ChatProposalRow[] {
  return listProposals(chatId).filter((p) => p.status === "pending");
}

/**
 * Proposals waiting for a decision in any conversation — the same `pending`
 * `pendingProposals` filters one thread by, counted across all of them. Rows
 * are not read: the dashboard polls this.
 */
export function countPendingProposals(): number {
  return (
    db()
      .prepare("SELECT COUNT(*) AS n FROM chat_proposals WHERE status = 'pending'")
      .get() as { n: number }
  ).n;
}

/** The widest page `findPastProposals` answers with, whatever it was asked for. */
export const PAST_PROPOSALS_MAX = 50;

/** The page it answers with when asked for none, beside the cap above. */
export const PAST_PROPOSALS_DEFAULT = 20;

/**
 * The fewest page it serves, beside the two above.
 *
 * Zero and negative are not pages: the clamp replaces them with the default,
 * so the floor is the smallest page the clamp would ever serve, and the
 * schema `route.ts` publishes is written off the one constant both read.
 */
export const PAST_PROPOSALS_MIN = 1;

export interface PastProposalRow extends ChatProposalRow {
  chat_title: string | null;
}

/**
 * Proposals made in *other* conversations, newest decision first.
 *
 * `list_proposals` answers "what did this thread propose", and every turn of a
 * new thread started with that answer empty — so the orchestrator re-proposed
 * work the operator had rejected last week, and could not see that a run it was
 * about to propose had already been approved elsewhere and failed. This is the
 * install-wide half.
 *
 * `superseded` rows are left out whatever is asked: each is the same work as the
 * card that replaced it, which is already in the list, and counting both reads
 * as a job proposed twice. A rejection carries no reason — `rejectProposal`
 * records none — and the caller must not present the absence as one.
 *
 * The text search is `findChats`' `LIKE` with its escape, for its reason: an
 * unescaped `%` matches everything, and a search that returns everything reads
 * exactly like one that found everything.
 */
export function findPastProposals(o: {
  excludeChatId: string;
  status?: ProposalStatus | null;
  mountId?: string | null;
  folder?: string | null;
  q?: string;
  limit?: number;
}): { proposals: PastProposalRow[]; total: number } {
  const escape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
  const where = ["p.chat_id <> ?", "p.status <> 'superseded'"];
  const args: unknown[] = [o.excludeChatId];

  if (o.status) {
    where.push("p.status = ?");
    args.push(o.status);
  }
  if (o.mountId) {
    where.push("p.mount_id = ?");
    args.push(o.mountId);
    const folder = (o.folder ?? "").replace(/^\/+|\/+$/g, "");
    // A folder matches itself and what is under it, because "work on acme/web"
    // proposed against `acme/web/api` is still work on that repository.
    if (folder) {
      // `substr`, not `LIKE`, which folds ASCII case: `Acme/Web`'s subtree
      // must not take in `acme/web/api`.
      where.push("(p.folder = ? OR substr(p.folder, 1, length(?)) = ?)");
      args.push(folder, `${folder}/`, `${folder}/`);
    }
  }
  const q = (o.q ?? "").trim();
  if (q) {
    where.push("(p.title LIKE ? ESCAPE '\\' OR p.task LIKE ? ESCAPE '\\')");
    const pattern = `%${escape(q)}%`;
    args.push(pattern, pattern);
  }

  const clause = ` WHERE ${where.join(" AND ")}`;
  const limit = Math.max(
    PAST_PROPOSALS_MIN,
    Math.min(PAST_PROPOSALS_MAX, Math.trunc(o.limit ?? PAST_PROPOSALS_DEFAULT) || PAST_PROPOSALS_DEFAULT),
  );

  const total = (
    db()
      .prepare(`SELECT COUNT(*) AS n FROM chat_proposals p${clause}`)
      .get(...args) as { n: number }
  ).n;
  // `rowid` rather than `id` breaks a tie on the decision instant: `id` is a
  // random UUID, and a plan approved in one click decides its proposals inside
  // one synchronous pass, so `LIMIT` would keep a random few of them as "the
  // newest". Creation order stands in for decision order within a tie: not the
  // order they were decided in, but the order they were proposed in, which a
  // UUID is neither.
  const proposals = db()
    .prepare(
      `SELECT p.*, s.title AS chat_title
         FROM chat_proposals p JOIN chat_sessions s ON s.id = p.chat_id${clause}
        ORDER BY COALESCE(p.decided_at, p.created_at) DESC, p.rowid DESC
        LIMIT ?`,
    )
    .all(...args, limit) as PastProposalRow[];

  return { proposals, total };
}

/* ------------------------------------------------------------------ */
/* Questions to the operator                                           */
/* ------------------------------------------------------------------ */

/**
 * **A pending question is derived from this table and is not a chat status.**
 *
 * The alternative was a fourth `chat_sessions.status`, and it was rejected for
 * three reasons that are each on their own sufficient. The row is settled by
 * `finishTurn` under `WHERE status='thinking'`, which is the settle-once latch
 * every stranded-turn path depends on — a status meaning "asked and waiting"
 * would have to be written by that same statement, so a cancelled or timed-out
 * turn that had already asked would settle as `failed` and lose the question, or
 * settle as `asking` and lose the failure. Second, `reconcileChatsOnBoot` fails
 * out `thinking` rows because the child is gone with the process; a question is
 * a row in a database and survives a restart intact, so a state that meant both
 * would have to be excluded there by hand — a silent way for a restart to eat
 * every open question. Third, `sendChatMessage` refuses to send into a
 * `thinking` chat, and an answer *is* a message: a status meaning "waiting for
 * the operator" would sit next to that guard and be one careless `<>` away from
 * refusing the very answer it exists to collect.
 *
 * What this costs is one query on the page's poll, which is the same query the
 * proposals already pay for. What it buys is that nothing about the turn
 * lifecycle changes at all: a turn that asks ends `idle` like any other, an
 * answer is an ordinary message, and a question outlives every way a turn can
 * die.
 */
export function listQuestions(chatId: string): ChatQuestionRow[] {
  return db()
    .prepare(
      // `rowid` rather than `id`, which is `listMessages`' correction one table
      // over and the same defect: every question of one call shares a
      // `created_at`, so the tiebreak decides the order — and `id` is a random
      // UUID, which shuffles a numbered list of questions the model wrote in a
      // deliberate order and shuffles the answer message quoting them back.
      // Not a `seq` column, because there is nothing here to backfill: unlike
      // `chat_messages` this table has never shipped, so insert order and
      // `rowid` order have never been able to disagree.
      "SELECT * FROM chat_questions WHERE chat_id = ? ORDER BY created_at, rowid",
    )
    .all(chatId) as ChatQuestionRow[];
}

/** Not exported: everything outside this module reads a chat's questions as a
 *  set, because that is how they are asked and how they are settled. */
function getQuestion(id: string): ChatQuestionRow | null {
  return (
    (db().prepare("SELECT * FROM chat_questions WHERE id = ?").get(id) as
      | ChatQuestionRow
      | undefined) ?? null
  );
}

export function pendingQuestions(chatId: string): ChatQuestionRow[] {
  return listQuestions(chatId).filter((q) => q.status === "pending");
}

export interface QuestionInput {
  question: string;
  /** Concrete answers offered, already normalized. Empty for free text. */
  choices: readonly string[];
  /** May the operator type instead of picking? */
  allowText: boolean;
}

/**
 * Record what one turn asked, in the order it asked it.
 *
 * One row per question rather than one row holding a list, because an answer
 * has to attach to the sentence it answers — the operator may answer two of
 * three and leave the third, and what happens to the third is a fact about that
 * question rather than about the set. `created_at` is shared across the call so
 * the page can show them as the set they were asked as, and `listQuestions`
 * breaks that tie on `rowid` so they stay in the order the model wrote them.
 */
export function createQuestions(
  chatId: string,
  inputs: readonly QuestionInput[],
): ChatQuestionRow[] {
  const now = Date.now();
  const insert = db().prepare(
    `INSERT INTO chat_questions
       (id, chat_id, created_at, question, choices, allow_text, status)
     VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
  );
  return inputs.map((input) => {
    const id = randomUUID();
    insert.run(
      id,
      chatId,
      now,
      input.question,
      JSON.stringify([...input.choices]),
      input.allowText ? 1 : 0,
    );
    return getQuestion(id)!;
  });
}

/**
 * Close every question this message settles, and supersede whatever is left.
 *
 * Called from inside `sendChatMessage`'s no-`await` window, so a request that
 * lost the claim settles nothing. Both statements are bounded by
 * `status='pending'` and by the chat, which makes the pass idempotent and makes
 * an id that has stopped being open a no-op rather than a resurrection — the
 * refusal a person can act on is `settleQuestions`, decided before any of this
 * is paid for.
 *
 * The second statement is the whole supersede rule and it covers both doors:
 * an ordinary message settles nothing and supersedes everything, and an answer
 * to two of three questions supersedes the third. `answered_at` is deliberately
 * left null there — it is the instant an answer was given, and a superseded
 * question was never answered.
 *
 * Exported because its only caller, `sendChatMessage`, stays in `chat.ts` and
 * imports it rather than growing a second copy of the supersede rule.
 */
export function settleOpenQuestions(
  chatId: string,
  answers: readonly QuestionAnswer[],
): void {
  const now = Date.now();
  const answer = db().prepare(
    `UPDATE chat_questions SET status='answered', answer=?, answered_at=?
      WHERE id=? AND chat_id=? AND status='pending'`,
  );
  for (const a of answers) answer.run(a.answer, now, a.id, chatId);
  db()
    .prepare(
      "UPDATE chat_questions SET status='superseded' WHERE chat_id=? AND status='pending'",
    )
    .run(chatId);
}

/**
 * The choices a question may offer, from whatever the tool call carried.
 *
 * Pure and unit-tested, because every way of getting it wrong produces a
 * *question* rather than an error: a choices array that arrived as a string, or
 * held nulls, or repeated an option twice, renders as a card with no buttons or
 * with two identical ones, and the operator's answer then means something the
 * model did not offer. Anything not a string is dropped rather than stringified:
 * `String(null)` is the word "null", which is a choice nobody wrote and one an
 * operator could click.
 *
 * It deliberately does **not** cap the list, though `MAX_QUESTION_CHOICES`
 * exists: a caller that silently truncated would leave the model believing it
 * had offered choices the operator was never shown. The cap is `askOperator`'s
 * refusal, and it is applied to what this returns rather than to what arrived —
 * so "twenty choices" and "twenty copies of one choice" are told apart, and the
 * count in the refusal is the count that would have been rendered.
 */
export function normalizeChoices(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const choice = entry.trim();
    if (choice) seen.add(choice);
  }
  return [...seen];
}

/** One question and what the operator said to it, as the next turn reads it. */
export interface AnsweredQuestion {
  question: string;
  /** Null when the operator left this one alone. */
  answer: string | null;
}

/**
 * What the answering turn is actually sent.
 *
 * Pure and unit-tested, and the failure it exists against is the one the whole
 * mechanism turns on: the answer reaches a **fresh child**, resumed against the
 * session but with no memory of the tool call in its own process. A bare
 * "pnpm" is a message the model has to guess the referent of, and the guess is
 * silent — it proposes against whichever question it decided that answered.
 * Quoting the question back costs a few dozen tokens and removes the guess.
 *
 * An unanswered question is named too, rather than left out. Left out, it is
 * indistinguishable from a question that was never asked, and the model's next
 * move is to ask it again — which is a second turn, a second billed
 * window and a second card, for a question the operator has already declined
 * once.
 */
export function answerMessage(entries: readonly AnsweredQuestion[]): string {
  const lines = ["Answers to your questions:"];
  for (const entry of entries) {
    lines.push("", `Q: ${entry.question}`, `A: ${entry.answer ?? "(not answered)"}`);
  }
  return lines.join("\n");
}

export type QuestionSettlement =
  | {
      ok: true;
      /** Every open question, in the order it was asked, for `answerMessage`. */
      entries: AnsweredQuestion[];
      /** The ones with an answer against them, for the UPDATE that closes them. */
      answered: QuestionAnswer[];
    }
  | { ok: false; reason: string };

/**
 * The whole of what a set of answers decides, before anything is written.
 *
 * Pure and unit-tested, for `planApprovalBatch`'s reason: this is the step where
 * what a person clicked becomes what a model is told, and every way of getting
 * it wrong is silent. It answers all three questions the caller has — whether to
 * refuse, what the message says, and which rows close — and everything it
 * returns is used, so a wrong partition is a wrong message rather than a value
 * nobody reads.
 *
 * **An id that is not open fails the whole call** rather than being dropped,
 * which is where this diverges from the proposals route. There the ids are
 * independent and a stale one costs nothing; here they compose one message, so
 * a dropped id is the operator's typed answer silently absent from the text the
 * model reads — and the model then answers about the questions that did survive
 * as though those were all it asked.
 *
 * **The refusal may not tell the operator to reload.** The drafts are `useState`
 * local to the question card, so a reload is precisely what destroys the four
 * answers that were fine. It names what survives instead, which is true because
 * this decides before anything is written.
 *
 * **Every open question is in `entries`, answered or not.** A question left out
 * is indistinguishable from one that was never asked, and the model's next move
 * is to ask it again — a second turn and a second billed window for something
 * the operator has already declined once.
 *
 * **A question asked without `allow_text` takes one of its choices, exactly.**
 * The model asked a pick-one to bound the answer, and free text settled as its
 * answer is a reply it never offered, read as though it had. `questionChoices`
 * reads an unreadable list as none, so such a question is then unanswerable
 * here, which is the direction its comment says that reading fails safe in.
 *
 * What is deliberately *not* here is the supersede rule. Nothing an operator
 * sends leaves a question open, and that is enforced by a single
 * `WHERE status='pending'` UPDATE in `settleOpenQuestions` covering both doors —
 * an ordinary message never reaches this function at all. The rule is in the
 * query, so it is pinned against a database rather than here.
 */
export function settleQuestions(
  open: ReadonlyArray<Pick<ChatQuestionRow, "id" | "question" | "choices" | "allow_text">>,
  answering: ReadonlyArray<QuestionAnswer>,
): QuestionSettlement {
  const byId = new Map<string, string>();
  const position = new Map(open.map((q, index) => [q.id, index]));
  for (const { id, answer } of answering) {
    const at = position.get(id);
    if (at === undefined) {
      return {
        ok: false,
        reason:
          "One of these is no longer waiting for an answer — it was answered " +
          "or the conversation moved past it — so nothing was sent. Your " +
          "other answers are still here; press Answer again.",
      };
    }
    if (byId.has(id)) {
      return { ok: false, reason: "That question was answered twice in one request." };
    }
    const asked = open[at];
    if (!asked.allow_text && !questionChoices(asked).includes(answer)) {
      return {
        ok: false,
        reason:
          `Question ${at + 1} takes one of the choices it offered and no typed ` +
          "answer, and that answer is not one of them, so nothing was sent.",
      };
    }
    byId.set(id, answer);
  }
  return {
    ok: true,
    // In the order they were asked rather than the order they were answered, so
    // the message reads back as the list the model wrote.
    entries: open.map((q) => ({
      question: q.question,
      answer: byId.get(q.id) ?? null,
    })),
    answered: open.flatMap((q) =>
      byId.has(q.id) ? [{ id: q.id, answer: byId.get(q.id)! }] : [],
    ),
  };
}

/**
 * Did this conversation start that run?
 *
 * What `/api/mcp` scopes `get_run_diff` by. A capability token *is* the caller's
 * identity, so nothing here can tell a chat's own turn from a work-cycle agent
 * that read the token out of a sibling's config file — which means the only
 * thing that bounds a stolen one is what its subject may ask for. Patch text is
 * the expensive answer: a work cycle is confined to the folder it was started
 * in (only `runOrchestratorChild` passes `--add-dir` for every mount), so an
 * unscoped `get_run_diff` was the source of every repository this install has
 * run against, reachable from a run that could not otherwise read any of them.
 *
 * Scoped to the runs this thread proposed rather than to the runs it *knows
 * about*: `list_runs` and `get_run` stay install-wide on purpose, because
 * "what is already in flight" is the question the orchestrator exists to answer
 * and a file list is not a patch.
 *
 * A run is this thread's in two ways, because an approval settles in two: a
 * run card onto `run_id`, and a start of a saved workflow onto `instance_id`
 * and no run at all. The second is every run that instance holds — its blocks'
 * and the ones its orchestrator blocks emitted — which is `instanceOwnsRun`'s
 * scope for a block, reached through the card. Without it the chat was told
 * it had not started the work its own card started. Asked of
 * `workflow_instance_runs` directly: `workflows.ts` imports this module.
 */
export function chatOwnsRun(chatId: string, runId: string): boolean {
  return (
    db()
      .prepare(
        `SELECT 1 FROM chat_proposals p
          WHERE p.chat_id = ?
            AND (p.run_id = ?
                 OR EXISTS (SELECT 1 FROM workflow_instance_runs m
                             WHERE m.instance_id = p.instance_id AND m.run_id = ?))
          LIMIT 1`,
      )
      .get(chatId, runId, runId) !== undefined
  );
}

export interface ProposalInput {
  kind?: ProposalKind;
  /** Null runs it under the operator's untemplated guard set. */
  templateId: string | null;
  /** A saved agent the run is started as, by id. Null is the ordinary run. */
  agentId?: string | null;
  /**
   * The model the run is started on. Null takes the template's, then settings'.
   *
   * The one field on this object that is neither work nor a guard: it decides
   * what the run costs, which every cost guard already covers, and nothing
   * about what the run may do. See the column note in `db.ts`.
   */
  model?: string | null;
  /**
   * The model decider's sentence about this proposal, written by the server
   * and never off a tool argument. Null where the decider was not asked.
   */
  modelNote?: string | null;
  /** Which agent CLI the run is spawned as. Null is the ordinary Claude run. */
  provider?: RunProviderDTO | null;
  /**
   * The tasks on the board this run is for, by id. Empty is work nobody wrote
   * down first, which is the ordinary proposal.
   *
   * Neither work nor a guard: it is a *record* of what prompted the run.
   * Approving moves nothing on the board — the run claims these when it starts
   * and closes each with its own `complete_task` — and nothing on the run's
   * loop, guards or budget reads them.
   */
  taskIds?: readonly string[];
  title: string;
  task: string;
  /** Replaces the template's prompt for this run only. Null keeps it. */
  promptOverride: string | null;
  mountId: string | null;
  folder: string | null;
  /** The chat's own label for this proposal. Null when nothing names it. */
  specId?: string | null;
  dependsOn?: readonly ProposalDependency[];
  /** A workflow proposal's normalized graph, as JSON. Null on a run one. */
  graph?: string | null;
  /** A schedule proposal's workflow and recurrence, as JSON. Null otherwise. */
  schedule?: string | null;
  /**
   * A workflow-run proposal's workflow, input values and folder choice, as
   * `proposedWorkflowRunBlob` writes them. Null otherwise.
   */
  workflowRun?: string | null;
  /** A template-edit proposal's record, as `proposedTemplateEditBlob` writes it. Null otherwise. */
  templateEdit?: string | null;
}

export function createProposal(
  chatId: string,
  input: ProposalInput,
): ChatProposalRow {
  return insertProposal(randomUUID(), chatId, input);
}

/**
 * The INSERT, with the id decided by the caller.
 *
 * Split out for `createProposalReplacing` alone, which has to know the
 * replacement's id *before* it writes it — that id is what the row it replaces
 * records in `superseded_by`, and both statements are one transaction. One
 * writer either way: a second INSERT over these columns is a second place to
 * forget the guard freeze below, which is the one column on this table no model
 * may reach.
 */
function insertProposal(
  id: string,
  chatId: string,
  input: ProposalInput,
): ChatProposalRow {
  const deps = input.dependsOn ?? [];
  const kind = input.kind ?? "run";
  db()
    .prepare(
      `INSERT INTO chat_proposals
         (id, chat_id, created_at, kind, template_id, agent_id, model, model_note,
          provider, task_ids, title, task, prompt_override, mount_id, folder,
          spec_id, depends_on, graph, schedule, workflow_run, template_edit,
          guards_json, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
    )
    .run(
      id,
      chatId,
      Date.now(),
      kind,
      input.templateId,
      input.agentId ?? null,
      // Written from the argument, unlike `guards_json` below, and the two
      // sitting next to each other is the distinction worth keeping in view: a
      // model decides what this run costs and a guard set decides what it may
      // do, so only one of them is a thing a model may name.
      input.model ?? null,
      input.modelNote ?? null,
      input.provider ?? null,
      // The board rows this run came off, recorded here and read live at the
      // click. It is not a third thing beside the two above: a model and a guard
      // set decide what the run costs and what it may do, and this decides
      // neither — it says what prompted the work, and the board keeps deciding
      // its own status.
      input.taskIds?.length ? JSON.stringify(input.taskIds) : null,
      input.title,
      input.task,
      input.promptOverride,
      input.mountId,
      input.folder,
      input.specId ?? null,
      deps.length > 0 ? JSON.stringify(deps) : null,
      input.graph ?? null,
      input.schedule ?? null,
      input.workflowRun ?? null,
      input.templateEdit ?? null,
      // Read here rather than at the click, and read from *settings* rather
      // than from anything on `input`: the card an untemplated proposal draws
      // spells its guards out, so the values it shows and the values the run
      // starts under have to be one value taken once. `ProposalInput` has no
      // field that could carry them and must not grow one — a guard a model
      // could name is the one thing this whole path exists to make unreachable.
      //
      // Only a run proposal, and only an untemplated one. A template is a
      // handle the operator can go and read, so it is resolved live at the
      // click; and approving a *workflow* proposal saves a graph rather than
      // starting anything, so the guards that matter there are the ones its
      // blocks name when somebody later presses Run. A workflow-run proposal
      // presses Run on a graph a person saved, and its guards are that graph's
      // blocks' for the same reason.
      kind === "run" && input.templateId === null
        ? JSON.stringify(chatGuards())
        : null,
    );
  return getProposal(id)!;
}

/**
 * The proposal a `supersedes` argument names, or null for none.
 *
 * Pure and unit-tested, because both ways of getting it wrong are silent and
 * neither throws. Resolving to the *wrong* row replaces a card the operator was
 * still reading; resolving to none where one exists is a refusal for a label the
 * model can see in `list_proposals`, which it answers by proposing a second card
 * beside the first — the exact outcome the tool exists to remove.
 *
 * Two spellings, because the model holds two names for the same thing: the `id`
 * it gave the proposal itself, and the `proposalId` this app gave back. The
 * label is tried first — it is the one the model wrote and the one a sibling's
 * `dependsOn` resolves against — and the uuid only after, which is why a label
 * that happens to look like a uuid still means the label.
 *
 * **The undecided one wins.** A label may be reused once the proposal holding it
 * has been decided, so a chat can hold several rows spelling it, and only one of
 * them is a card the operator is still looking at. Newest last, because
 * `listProposals` is in creation order and the last undecided row spelling a
 * label is the one that holds it.
 */
export function proposalByReference<
  T extends Pick<ChatProposalRow, "id" | "spec_id" | "status">,
>(proposals: readonly T[], reference: string): T | null {
  const named = proposals.filter(
    (p) => p.spec_id === reference || p.id === reference,
  );
  if (named.length === 0) return null;
  const undecided = named.filter((p) => p.status === "pending");
  const spelled = undecided.length > 0 ? undecided : named;
  const byLabel = spelled.filter((p) => p.spec_id === reference);
  const chosen = byLabel.length > 0 ? byLabel : spelled;
  return chosen[chosen.length - 1];
}

/** Writing a proposal that replaces one, or writing neither. */
export type ProposalReplacement =
  | { ok: true; proposal: ChatProposalRow }
  | { ok: false; reason: string };

/**
 * Replace a proposal that is still waiting with a corrected one, or write
 * nothing at all.
 *
 * **The conditional UPDATE is the whole contract**, and it is `rejectProposal`'s
 * shape rather than a read-then-write for `rejectProposal`'s reason: the
 * operator is looking at this card in a browser that polls, and the instant
 * between reading its status and writing over it is exactly long enough for them
 * to press Approve. So `status='pending'` is in the WHERE clause, and a call
 * that matches no row is a call that changed nothing.
 *
 * When it matches nothing the replacement is **not written**. That is the one
 * decision in this function and it goes the way it does because the two failures
 * are not the same size: a refused tool call costs the orchestrator a sentence
 * and a second attempt, where a replacement quietly created beside an approved
 * run is a duplicate agent working the same folder that nobody asked for and
 * nobody was shown. The refusal names the id and what became of it, so the model
 * can say so rather than guess.
 *
 * One transaction, so the two statements cannot be seen apart: a reader that saw
 * the supersede without the replacement would see a chat that lost a card, and
 * one that saw the replacement without the supersede would see the duplicate the
 * paragraph above exists to prevent. The replacement's id is minted first
 * because the row it replaces records it.
 */
export function createProposalReplacing(
  chatId: string,
  input: ProposalInput,
  targetId: string,
): ProposalReplacement {
  return db().transaction((): ProposalReplacement => {
    const id = randomUUID();
    // Inside the transaction, so the row this reads is the row the UPDATE below
    // decides — the status it reports on a refusal is the one that refused it,
    // and the label it hands over belongs to the card actually replaced.
    const target = getProposal(targetId);
    const res = db()
      .prepare(
        "UPDATE chat_proposals SET status='superseded', decided_at=?," +
          " superseded_by=? WHERE id=? AND chat_id=? AND status='pending'",
      )
      .run(Date.now(), id, targetId, chatId);
    if (res.changes === 0) {
      return {
        ok: false,
        reason:
          target && target.chat_id === chatId
            ? `That proposal was ${target.status} while you were writing this ` +
              "one, so it cannot be replaced."
            : "That proposal is no longer in this conversation.",
      };
    }
    return {
      ok: true,
      proposal: insertProposal(id, chatId, {
        ...input,
        // The label survives the correction. Decided here rather than by the
        // caller, because it is what a sibling's `dependsOn` resolves against
        // and the replacement is the only row left that can answer to it: a
        // caller that forgot to carry it over would turn a correction into a
        // dependency that fails the sibling by name at the click, and nothing
        // between here and there would say so. A replacement that names a
        // label of its own keeps it — that is the model relabelling
        // deliberately, and the old one is decided either way.
        specId: input.specId ?? target!.spec_id,
      }),
    };
  })();
}

/* ------------------------------------------------------------------ */
/* The two pure decisions                                              */
/* ------------------------------------------------------------------ */

export type ProposalPlan =
  | { ok: true; input: Omit<CreateRunInput, "origin"> }
  | { ok: false; reason: string };

/**
 * The guard set an untemplated proposal froze when it was written, or null.
 *
 * Both readers of it — the card and the click — take it through here and fall
 * back to the live `chatGuards()` on null, which is what the two of them did
 * before any set was frozen. That fallback is the *only* thing null means, and
 * it means it for three kinds of row: a templated proposal, whose guards are a
 * handle read live on purpose; one that is not a run — a workflow or a schedule
 * card, which start nothing at the click, and a workflow-run card, which does
 * start agents but under the guards of the saved workflow's own blocks, so no
 * set of this row's is ever read; and every proposal already pending across the
 * upgrade that added the column, which must still approve rather than refuse.
 *
 * A blob that will not parse is null too, and that is not the same act as
 * accepting half of one. What comes back from `JSON.parse` is narrowed by
 * `narrowGuards` exactly as the settings blob is, so a snapshot missing fields
 * — an older build's shape, a hand-edited row — resolves to `plan`, a checkout
 * of its own and one work cycle. Every direction this can be wrong in is
 * therefore narrower than what was asked for, which is the one property that
 * matters: a guard set arriving from storage may never widen what a run may do.
 *
 * Pure, for `planProposal`'s reason and with its failure mode: what it decides
 * is what an agent is allowed to do to a directory, and a wrong answer here is
 * a run under rules nobody agreed to, which nothing throws over and no page
 * shows.
 */
export function proposalGuards(
  proposal: Pick<ChatProposalRow, "guards_json">,
): RunGuards | null {
  if (!proposal.guards_json) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(proposal.guards_json);
  } catch {
    return null;
  }
  // An array is as much "not a guard set" as a bare string is: it would narrow
  // to `plan`, isolated, one cycle — a perfectly safe set that nobody wrote —
  // where falling back gives the operator the set their Settings page shows.
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  return narrowGuards(raw as Partial<RunGuards>);
}

/**
 * Turn an approved proposal into the run it asks for, or say why not.
 *
 * Pure — it takes the proposal, the template and the untemplated guard set
 * rather than reading any of them — and unit-tested, for the reason `planItem`
 * and `landRefusal` are: it is the step where something a model wrote becomes a
 * process with write access to a directory, and every branch of it is a
 * decision an operator would want to have been made the same way twice.
 *
 * The division of labour it enforces is the whole design: **the proposal says
 * what work to do, and something a person wrote says what an agent may do**.
 * There are two of those now — a named template, or `settings.chatDefaultGuards`
 * when the proposal names none, which is what lets the chat be useful on an
 * install with no templates saved. What has not changed is the branch that is
 * *not* here: no value off a proposal sets a guard, a permission mode or an
 * isolation choice, because a proposal is text a model produced and
 * `--permission-mode` is not a thing a model should be able to reach for.
 *
 * The prompt is the exception, and it is an exception on purpose: prompt text
 * *is* the half of a run a model may write. A proposal can therefore replace
 * the template's prompt for one run, and the card says when it did.
 *
 * **The model is resolved here and is the third thing a proposal may write, and
 * it is not an exception to the paragraph above either.** A model moves cost
 * rather than capability — `agents.ts`'s own ground for `agents.model` — and
 * every cost guard already covers it, since the run's spend lands on its own
 * `result` event and in its telemetry whatever model produced it. So a model
 * the chat names changes what this run costs and nothing about what it may do:
 * the budget, the work-cycle limit, the permission mode and the isolation
 * choice below still come from the template or from settings, and there is
 * still no field anywhere that reaches one. A reader who finds `model` on
 * `ProposalInput` and no note like this one will read the rule as having
 * quietly lapsed; it has not.
 *
 * Precedence is stated once and applied once, right here: the proposal's model,
 * then the template's, then null — which `createRun` turns into
 * `settings.defaultModel`.
 *
 * **The agent is the second exception and is not one either.** A saved agent is
 * a description and a prompt: the registry refuses a tool list at the door and
 * has no column for a permission mode, so naming one is the same class of act as
 * writing the task text beside it — it decides *who the run is*, and every guard
 * below still comes from the template or from settings. It is resolved by the
 * caller for the reason the template is, so this function stays pure, and a
 * named agent that has gone is refused **by name** rather than falling back to
 * none: the operator approved the card that said "as the reviewer", and a run
 * that silently is not the reviewer is bit-for-bit a run that was never given
 * one.
 */
export function planProposal(
  proposal: Pick<
    ChatProposalRow,
    | "task"
    | "mount_id"
    | "folder"
    | "status"
    | "title"
    | "template_id"
    | "agent_id"
    | "model"
    | "provider"
    | "prompt_override"
  >,
  template: RunTemplate | null,
  defaults: RunGuards,
  // Required rather than defaulted: a caller that forgot it would take the
  // refusal below on every agent-bearing proposal, which is safe but is a
  // refusal for the wrong reason. `planNode` takes it the same way.
  agent: RegistryAgent | null,
): ProposalPlan {
  if (proposal.status !== "pending") {
    return {
      ok: false,
      reason: `This proposal was already ${proposal.status}.`,
    };
  }

  if (proposal.template_id !== null && !template) {
    // Reachable by ordinary use: the chat proposes against a template, the
    // operator tidies their templates, then approves. Failing by name is what
    // lets them re-propose rather than wonder which run did not start. Not
    // silently falling back to the untemplated guard set: the operator picked
    // that template, and a run starting under different rules than the card
    // said is the one outcome this gate exists to prevent.
    return {
      ok: false,
      reason:
        "The template this proposal was made against no longer exists, so " +
        "there are no guards to start it under. Ask the chat to propose it " +
        "again — against a template that does, or against no template, which " +
        "uses the guards in Settings.",
    };
  }

  // Read as truthy rather than against null, `planNode`'s rule one level over:
  // a proposal written before this column existed carries `undefined` here on
  // an install that has not restarted, and `undefined !== null` would refuse
  // every proposal already waiting for a decision.
  if (proposal.agent_id) {
    const refusal = agentRefusal(proposal.agent_id, agentKnowledgeOf(agent));
    if (refusal) return { ok: false, reason: refusal };
  }

  const task = proposal.task.trim();
  if (!task) {
    return { ok: false, reason: "This proposal has no task text." };
  }

  // Null on the proposal means "wherever the template says". The empty string
  // does not: on both a template and a proposal it is the mount root, the one
  // selection that blocks every other run in the tree, so collapsing the two
  // would silently promote "no folder named" into "the whole workspace".
  const mountId = proposal.mount_id ?? template?.mountId ?? null;
  const folder =
    proposal.mount_id !== null ? proposal.folder : (template?.folder ?? null);

  if (mountId === null) {
    return {
      ok: false,
      reason: template
        ? `Neither this proposal nor the “${template.name}” template names a ` +
          "folder to work in, so there is nothing to start it against."
        : "This proposal names no folder to work in, and it names no template " +
          "to take one from.",
    };
  }

  const guards: RunGuards = template
    ? {
        permissionMode: template.permissionMode,
        isolate: template.isolate,
        budget: template.budget,
      }
    : defaults;

  // Asked of the guards the run will actually start under, at the click as
  // well as at the tool, because a templated proposal's guards are read live:
  // a template whose work-cycle limit was cleared since would otherwise start a
  // Codex run that nothing ends. `POST /api/runs` asks the same function.
  // Truthy for `agent_id`'s reason: a row from before the column reads
  // `undefined` on an install that has not restarted.
  const provider = proposal.provider || null;
  const terminus = providerTerminusRefusal(provider, guards.budget);
  if (terminus) return { ok: false, reason: terminus };

  return {
    ok: true,
    input: {
      folder: folder ?? "",
      mountId,
      prompt: composeTask(basePrompt(proposal, template), task),
      // Every one of these comes from the template or from settings, and none
      // of them from the proposal. See the note above.
      permissionMode: guards.permissionMode,
      isolate: guards.isolate,
      budget: guards.budget,
      // And this one comes from the proposal and from nowhere else, because it
      // is work rather than permission. `createRun` freezes the definition onto
      // the row, so an agent deleted after the click cannot reach a later cycle
      // of the run this starts.
      agent: proposal.agent_id && agent ? agentDefinition(agent) : null,
      // The proposal's, then the template's, then null — the whole of the
      // precedence, applied in the one place, and the only fallback left below
      // it is `createRun`'s `?? settings.defaultModel`. Resolving it twice is
      // how two surfaces stop agreeing about what a run costs.
      //
      // Truthy rather than `?? `: a row written before the column existed reads
      // `undefined` on an install that has not restarted, and the empty string
      // is what a trimmed-to-nothing argument leaves — both mean "named none"
      // and neither may become `--model ""`, which is a spawn that fails.
      //
      // The proposal wins where the agent does not, and the asymmetry is what
      // the two fields are for. Naming an agent decides who the run *is*, which
      // the template also decided, so the proposal's answer is the later of two
      // answers to one question. A model is a price, and the chat is the
      // surface that knows what this particular job is worth paying for.
      //
      // A Codex run takes the proposal's own model and never the template's.
      // `propose_run` held the proposal's to `codexModelCatalogue`, so it is a
      // slug the Codex CLI listed; a template's model came from the Claude
      // catalogue, and `codex exec -m claude-…` is a spawn that fails. Null
      // falls to `settings.codexDefaultModel` and then Codex's own default,
      // `frozenRunModel`'s reading.
      //
      // Never for a local run: its server knows none of these ids.
      // `approveProposal` freezes the sign-in's model onto it, as the run
      // form's door does.
      model:
        provider === "local"
          ? null
          : provider === "codex"
            ? proposal.model?.trim() || null
            : proposal.model?.trim() || template?.model || null,
      // Null stays null — "not recorded", the ordinary Claude run — rather than
      // becoming `'claude'`, which would be this app answering for every chat
      // run a question the chat never asked.
      provider,
    },
  };
}

/**
 * The standing instructions the task is appended to, or null for none.
 *
 * An override written by the chat wins over the template's own prompt, which
 * reads backwards until you notice what a template is: a saved *form*, and the
 * prompt field is the one field on it a person expects to edit before pressing
 * start. The chat doing that for a run it is proposing is the same edit, and
 * the alternative — restating the standing instructions inside the task — puts
 * the same text in the run either way with nothing recording that it happened.
 */
function basePrompt(
  proposal: Pick<ChatProposalRow, "prompt_override">,
  template: RunTemplate | null,
): string | null {
  const override = proposal.prompt_override?.trim();
  if (override) return override;
  return template?.prompt ?? null;
}

/**
 * The prompt a proposed run is started with.
 *
 * The standing instructions lead, because that is the part written to hold for
 * every run; the chat's task follows as the specific instance. Kept in this
 * order and separated by a heading rather than interleaved, so an operator
 * reading the run afterwards can see which half came from a model. With no
 * template and no override there is nothing to lead with, and the task is the
 * whole prompt rather than a heading with nothing above it.
 */
export function composeTask(base: string | null, task: string): string {
  const lead = base?.trim();
  return lead
    ? `${lead}\n\n## This run specifically\n\n${task.trim()}`
    : task.trim();
}

/* ------------------------------------------------------------------ */
/* The batch — pure                                                    */
/* ------------------------------------------------------------------ */

/** One proposal as the batch planner reads it. */
export interface BatchProposal {
  id: string;
  /** The chat's own label, or null when nothing can point at this one. */
  specId: string | null;
  title: string;
  dependsOn: readonly ProposalDependency[];
}

/** What a proposal in this chat that is *not* in the batch already became. */
export interface SettledProposal {
  /**
   * What approving it does. A workflow, schedule or workflow-run card holds a
   * label only by inheriting it from a run card it replaced, and no decision
   * on it is a run anything could start after.
   */
  kind: ProposalKind;
  status: ProposalStatus;
  /** The run it became, or null — pending, rejected, or failed to start. */
  runId: string | null;
}

/**
 * One resolved edge: a run that exists, or one this same pass will create.
 *
 * A discriminated union rather than two nullable ids, because the caller has to
 * do something different with each — substitute a run id it has just minted, or
 * pass one straight through — and a shape where both can be absent is a shape
 * where it can forget to check which it has.
 */
export type BatchDependency = { edge: DependencyEdge; continueBranch: boolean } & (
  | { on: "run"; runId: string }
  | { on: "proposal"; proposalId: string }
);

export type BatchStep =
  | { ok: true; id: string; title: string; dependsOn: BatchDependency[] }
  | { ok: false; id: string; title: string; reason: string };

/**
 * The order one click on Approve creates its runs in, and what each waits for.
 *
 * Pure and unit-tested, for the reason `planProposal` and `releasableRuns` are,
 * and it inherits both of their failure modes at once. A batch created in the
 * wrong order is a proposal naming a run that does not exist yet — `createRun`
 * refuses it as a missing run rather than as the ordering mistake it is, which
 * puts an artefact of what the page happened to display in front of the
 * operator as a fact about their work. A dependency silently *dropped* is
 * worse and is the one this exists for: a run told to wait for another and
 * started with no dependency at all looks exactly like a run that was never
 * told, and the two agents then work in the same checkout in the order the
 * queue felt like.
 *
 * So an unresolvable label fails its proposal **by name**, and everything
 * behind it fails too — the cascade `releasableRuns` runs one level down, for
 * the same reason: every proposal in a chain gets its own sentence naming the
 * one in front of it rather than one shared verdict about a label at the head
 * it never heard of. The rest of the batch still starts; a chain that cannot be
 * wired is not a reason to refuse unrelated work in the same click.
 *
 * What it deliberately does **not** re-decide is anything `admitDependencies`
 * already decides — at most one branch handed over, both ends isolated, no
 * rival continuation, no loop against the *live* graph. Those need rows, they
 * are checked where the edge is actually created, and a second copy here would
 * be a second set of rules to keep in step.
 */
export function planApprovalBatch(
  batch: readonly BatchProposal[],
  outside: ReadonlyMap<string, SettledProposal>,
): BatchStep[] {
  const bySpec = new Map<string, BatchProposal>();
  const duplicated = new Set<string>();
  for (const p of batch) {
    if (!p.specId) continue;
    if (bySpec.has(p.specId)) duplicated.add(p.specId);
    else bySpec.set(p.specId, p);
  }

  const failed = new Map<string, string>();
  const resolved = new Map<string, BatchDependency[]>();

  for (const p of batch) {
    if (p.specId && duplicated.has(p.specId)) {
      failed.set(
        p.id,
        `Two proposals in this batch are labelled “${p.specId}”, so a ` +
          "dependency naming it names both.",
      );
      continue;
    }

    const links: BatchDependency[] = [];
    let refusal: string | null = null;

    for (const dep of p.dependsOn) {
      if (dep.specId === p.specId) {
        refusal = `“${p.title}” is set to start after itself.`;
        break;
      }
      const sibling = bySpec.get(dep.specId);
      if (sibling) {
        links.push({
          on: "proposal",
          proposalId: sibling.id,
          edge: dep.edge,
          continueBranch: dep.continueBranch,
        });
        continue;
      }
      const settled = outside.get(dep.specId);
      if (settled?.runId) {
        links.push({
          on: "run",
          runId: settled.runId,
          edge: dep.edge,
          continueBranch: dep.continueBranch,
        });
        continue;
      }
      refusal = unresolvedDependency(p.title, dep.specId, settled);
      break;
    }

    if (refusal) failed.set(p.id, refusal);
    else resolved.set(p.id, links);
  }

  // A loop among the batch's own edges. `admitDependencies` re-runs the same
  // check against the live graph at every insert, but it would meet this one as
  // "no such run to depend on" — the first member names a sibling that has not
  // been created, because in a loop there is no first member to create.
  const byId = new Map(batch.map((p) => [p.id, p]));
  const loop = dependencyCycle(
    [...resolved].flatMap(([id, links]) =>
      links
        .filter((l) => l.on === "proposal")
        .map((l) => ({
          runId: id,
          dependsOn: (l as { proposalId: string }).proposalId,
          edge: l.edge,
        })),
    ),
  );
  if (loop) {
    const named = loop.map((id) => `“${byId.get(id)?.title ?? id}”`).join(" → ");
    for (const id of loop) {
      resolved.delete(id);
      failed.set(
        id,
        `These proposals wait for each other in a loop, so none of them could ` +
          `ever start: ${named}.`,
      );
    }
  }

  // The cascade: a proposal that cannot start is a dependency that will never
  // exist, so everything behind it cannot start either. A fixed point rather
  // than one pass, because the run behind the run behind a failure is as stuck
  // as the first one and deserves to be told so by name.
  for (let changed = true; changed; ) {
    changed = false;
    for (const [id, links] of resolved) {
      const dead = links.find(
        (l) => l.on === "proposal" && failed.has(l.proposalId),
      );
      if (!dead) continue;
      const blocker = byId.get((dead as { proposalId: string }).proposalId);
      resolved.delete(id);
      failed.set(
        id,
        `“${byId.get(id)!.title}” is set to start after “${blocker?.title ?? "another proposal"}”, ` +
          "which is not being started.",
      );
      changed = true;
    }
  }

  // Every survivor after everything it waits for, so the run a dependency names
  // exists by the time the dependent is created.
  const survivors = batch.filter((p) => resolved.has(p.id));
  const { order } = topologicalOrder({
    nodes: survivors,
    edges: [...resolved].flatMap(([id, links]) =>
      links
        .filter((l) => l.on === "proposal")
        .map((l) => ({ from: (l as { proposalId: string }).proposalId, to: id })),
    ),
  });

  const steps: BatchStep[] = order.map((id) => ({
    ok: true as const,
    id,
    title: byId.get(id)!.title,
    dependsOn: resolved.get(id)!,
  }));
  // Failures last and in the order they were proposed: the caller only tallies
  // them, and a stable order is what keeps two identical clicks reporting the
  // same thing in the same sequence.
  for (const p of batch) {
    const reason = failed.get(p.id);
    if (reason) steps.push({ ok: false, id: p.id, title: p.title, reason });
  }
  return steps;
}

/**
 * Why a label resolved to no run, in the one sentence that is true of it.
 *
 * Four different facts, and the operator can act on a different thing in each:
 * approve the other one too, look at why it did not start, ask the chat what it
 * meant, or ask it for a run in place of a card that is not one.
 * Collapsing them into "unknown dependency" is the sentence that sends someone
 * to read the database.
 *
 * Kind is asked before status, because a workflow or schedule card's status
 * says nothing the operator can use: pending, it would earn "approve them
 * together", which sends them to the one click that cannot satisfy the edge.
 * A workflow-run card is refused beside them under words of its own: approving
 * it does start agents, so "saves rather than starts" would be false of it,
 * and what is true is that it starts a whole graph and never the one run an
 * edge can name.
 */
function unresolvedDependency(
  title: string,
  label: string,
  settled: SettledProposal | undefined,
): string {
  const lead = `“${title}” is set to start after “${label}”, which`;
  if (settled === undefined) {
    return `${lead} is not in this batch and is not a proposal in this chat.`;
  }
  if (settled.kind === "workflow-run") {
    return (
      `${lead} is a proposal to start a saved workflow: approving it presses ` +
      "Run on that workflow rather than starting one run, so nothing can " +
      "start after it."
    );
  }
  if (settled.kind !== "run") {
    const saves = settled.kind === "workflow" ? "a graph" : "a schedule";
    return (
      `${lead} is a ${settled.kind} proposal: approving it saves ${saves} ` +
      "rather than starting a run, so nothing can start after it."
    );
  }
  if (settled.status === "pending") {
    return `${lead} is still waiting for a decision. Approve them together.`;
  }
  return `${lead} was ${settled.status} and never became a run.`;
}

/* ------------------------------------------------------------------ */
/* Approval                                                            */
/* ------------------------------------------------------------------ */

export type ApprovalOutcome =
  | { ok: true; runId: string }
  | { ok: false; reason: string };

/**
 * The two things `createRun` refuses for that will not still be true tomorrow.
 *
 * Asked *before* the call rather than told apart inside the catch below, and
 * they are both already sentences from named functions so nothing here matches
 * on a string. `dataDirRefusal` is a fact about which process holds the lock
 * right now, and `installBudgetRefusal`'s window is rolling — it clears with no
 * operator action at all — so neither is a verdict on a proposal. Marking one
 * `failed` for either destroys it: that status is terminal, `planProposal`
 * refuses anything not `pending` and the route only ever offers what is
 * pending, so a proposal refused for a condition that has since passed can
 * never be approved again, and getting the work back means a billed turn.
 *
 * Everything else `createRun` refuses for is a property of the proposal — a
 * folder outside every mount, a folder that does not exist, a template or agent
 * that has been deleted, a rival already continuing the branch — and stays
 * terminal, which is what the catch below is for.
 */
function transientRefusal(): string | null {
  // `createRun`'s own order, so the sentence read here is the one the throw
  // would have carried.
  return dataDirRefusal() ?? installBudgetRefusal();
}

/**
 * What a run proposal would start under, as of this click.
 *
 * One function for `approveProposal` and for the questions asked about a click
 * before it, so the budget a refusal judges is the budget `createRun` is handed:
 * a second derivation is how the card, the check and the run come to disagree.
 */
function planFor(proposal: ChatProposalRow): ProposalPlan {
  return planProposal(
    proposal,
    proposal.template_id ? getTemplate(proposal.template_id) : null,
    // Read at the *proposal* rather than at the click, which is the one of the
    // three that goes the other way and is the whole of why: the card spells
    // these values out, so re-deriving them here starts the run under whatever
    // Settings says now and the card in front of the operator says something
    // else — silently, for at least one poll interval. The template above is
    // read live because a name is a handle they can go and read; a set of
    // values is a promise. Null is a row that froze none, and that falls back
    // to the live set exactly as this line used to.
    proposalGuards(proposal) ?? chatGuards(),
    // Read at the click rather than at the proposal, which is what an id on the
    // row buys: an agent the operator has since fixed is used as it stands now,
    // and one they have since deleted is refused by name a line above.
    proposal.agent_id ? getAgent(proposal.agent_id) : null,
  );
}

/**
 * The readings a click will be judged against, by provider.
 *
 * `approveProposal` awaits nothing, so the route fetches these first and hands
 * them in — `fleetGuardWindows`' job for the fleet pick-up. Only the windows a
 * pending run proposal in `ids` will actually need, so a click whose guards
 * carry no fraction, which is every one on a stock install, pays for no
 * transcript scan and no `await`.
 *
 * **Two questions, and the second is the install's rather than the proposal's.**
 * A fraction guard on the run is read against that run's provider's windows, so a
 * Codex proposal adds the Codex reading. The install's ceiling on Claude's
 * windows is measured against Claude's reading whatever this proposal's own
 * guards say, and a limit the operator has not set adds nothing — which is every
 * install but one that turned it on. A click holding only `local` proposals needs
 * neither, and that is the same exclusion the refusal itself holds.
 */
export function approvalGuardWindows(
  chatId: string,
  ids: readonly string[],
): GuardWindows[] {
  const wanted = new Set(ids);
  const needed = new Set<GuardWindows>();
  const windowLimitOn = !installWindowPolicyIsOff(installWindowPolicy());
  for (const proposal of listProposals(chatId)) {
    if (!wanted.has(proposal.id) || proposal.kind !== "run") continue;
    const plan = planFor(proposal);
    if (!plan.ok) continue;
    const provider = plan.input.provider ?? null;
    if (carriesFractionGuard(planBudget(plan.input))) {
      needed.add(guardWindowsOf({ provider }));
    }
    if (windowLimitOn && provider !== "local" && provider !== "codex") {
      needed.add("claude");
    }
  }
  return [...needed];
}

/**
 * Why a click that starts a local run is refused: the server no longer serves
 * the sign-in's model, or cannot be reached. A server that is up but slow to
 * list is not refused (`checkLocalModelServed`).
 *
 * Asked by the route ahead of `approveRunBatch`, for `approvalGuardWindows`'
 * reason — `approveProposal` awaits nothing. Refused whole and the proposals
 * left pending, as a signed-out click is, because restarting the server or
 * signing in again clears it. Signed out is not this function's to say.
 */
export async function localModelRefusal(
  chatId: string,
  ids: readonly string[],
): Promise<string | null> {
  const wanted = new Set(ids);
  // Pending only: a proposal already decided is answered by the route's own
  // "already decided" note, and asking the server about it would refuse a click
  // that does nothing, after up to the list's whole timeout.
  const wantsLocal = pendingProposals(chatId).some((proposal) => {
    if (!wanted.has(proposal.id) || proposal.kind !== "run") return false;
    const plan = planFor(proposal);
    return plan.ok && plan.input.provider === "local";
  });
  const signIn = wantsLocal ? getLocalSignIn() : null;
  return signIn ? checkLocalModelServed(signIn, signIn.model) : null;
}

/**
 * A fraction guard on the run a plan would start, with nothing to read.
 *
 * `createRun` does not ask whether a window can be read and the pre-cycle guard
 * only records that it could not (`RUN_ENFORCEABLE_CODES`), so without this the
 * approval starts a run whose guard is never evaluated and nothing says so. An
 * approval is a person with an error channel, which is where
 * `windowGuardRefusal` belongs, and refusing is a statement about the moment
 * rather than the proposal: the reading comes back, or the operator sets a
 * ceiling, and the same card is pressed again. That is why neither caller below
 * marks the proposal `failed`.
 */
function unreadableGuardRefusal(
  plan: ProposalPlan,
  snapshots: GuardSnapshots,
): string | null {
  if (!plan.ok) return null;
  return fractionGuardRefusal(
    { provider: plan.input.provider ?? null },
    planBudget(plan.input),
    snapshots,
  );
}

/**
 * The install's ceiling on Claude's windows, asked of the run a plan would start.
 *
 * Refused the click leaves the card `pending`, exactly as `unreadableGuardRefusal`
 * does, and for the reason `transientRefusal` gives: this is a fact about the
 * install at this moment and not a verdict on the proposal. The 5-hour window
 * clears on its own and even the weekly one only decays — under a limit either
 * way — while `failed` is terminal and getting the work back costs a billed turn.
 *
 * A `local` or a `codex` proposal is never judged by it: those spend no part of a
 * Claude subscription, which is the same line `installWindowVerdictForRun` holds
 * and the reason this asks it by the plan's provider rather than for the click.
 * A caller that fetched no Claude reading is refused rather than passed, the safe
 * way to be wrong, and `approvalGuardWindows` is what stops that happening on a
 * stock install.
 */
function installWindowLimitRefusal(
  plan: ProposalPlan,
  snapshots: GuardSnapshots,
): string | null {
  if (!plan.ok) return null;
  const provider = plan.input.provider ?? null;
  if (provider === "local" || provider === "codex") return null;
  const policy = installWindowPolicy();
  if (installWindowPolicyIsOff(policy)) return null;
  const reading = snapshots.claude;
  if (!reading) {
    return (
      "This install stops at a share of Claude's usage windows, but the reading " +
      "that limit is measured against was not taken for this click, so it could " +
      "not be checked. Try again."
    );
  }
  return installWindowDoorRefusal(provider, policy, {
    session: reading.session,
    weekly: reading.weekly,
  });
}

/**
 * The budget `createRun` is handed, as the record the guard helpers read.
 *
 * `CreateRunInput.budget` is `unknown` because the doors that build it from a
 * request body cannot say more; `planProposal` always puts a `BudgetPolicy`
 * there. A non-object is read as no fields set, which is `normalizePolicy`'s own
 * reading of it, so this never sees a guard `createRun` would not.
 */
function planBudget(input: { budget: unknown }): Record<string, unknown> {
  return isJsonObject(input.budget) ? input.budget : {};
}

/**
 * Start the run a proposal asks for.
 *
 * Synchronous from the plan to the INSERT, which is not an accident: it calls
 * `createRun`, whose folder claim is only atomic because one event-loop turn
 * covers deciding a folder is free and recording that it was taken. Approving a
 * batch is this function in a loop for the same reason — one `await` between
 * two approvals of the same folder would let both decide it was free.
 *
 * `snapshots` are the readings a fraction guard on the run is judged against,
 * fetched by the route for that reason. A caller that passes none gets every
 * fraction-guarded proposal refused, which is the safe way to be wrong.
 */
export function approveProposal(
  id: string,
  dependsOn: readonly RunDependencyInput[] = [],
  snapshots: GuardSnapshots = {},
): ApprovalOutcome {
  const proposal = getProposal(id);
  if (!proposal) return { ok: false, reason: "No such proposal." };
  if (proposal.kind !== "run") {
    // Reachable only by calling this directly; the route partitions by kind.
    // Named rather than silently planned as a run, because a workflow proposal
    // has no task and would fail with "this proposal has no task text" — a
    // sentence about the wrong thing entirely.
    return {
      ok: false,
      reason: `This proposal is a ${proposal.kind}, not a run.`,
    };
  }

  const plan = planFor(proposal);
  if (!plan.ok) {
    markProposal(id, "failed", { error: plan.reason });
    return { ok: false, reason: plan.reason };
  }

  // Before `createRun` rather than in the catch, because the catch is terminal
  // and neither of these is about this proposal. `approveRunBatch` asks the
  // same question once for a whole click, so no batch ever arrives here with
  // one of them live; what this covers is the direct caller, which must not
  // burn a proposal on a condition nobody could have acted on either.
  const transient = transientRefusal();
  if (transient) return { ok: false, reason: transient };

  // The same kind of refusal, asked of the plan: a guard that cannot be read is
  // not a verdict on this proposal, so it stays pending for the next click.
  const unreadable = unreadableGuardRefusal(plan, snapshots);
  if (unreadable) return { ok: false, reason: unreadable };

  // And the install's own ceiling on Claude's windows, refused the same way and
  // for the same reason: the window is the install's, the proposal is fine, and a
  // card marked `failed` over either cannot be approved again.
  const overWindow = installWindowLimitRefusal(plan, snapshots);
  if (overWindow) return { ok: false, reason: overWindow };

  // Read at the click, and refused without burning the proposal, for
  // `transientRefusal`'s reason: a sign-out is something the operator can undo
  // and then press Approve again. Frozen onto the run here as the run form's
  // door freezes it, so a later sign-in naming another model does not move it.
  let localModel: string | null = null;
  if (plan.input.provider === "local") {
    const signIn = getLocalSignIn();
    if (!signIn) {
      return {
        ok: false,
        reason: "The local provider is signed out. Sign in under Settings and approve it again.",
      };
    }
    localModel = signIn.model;
  }

  try {
    const run = createRun({
      ...plan.input,
      ...(localModel ? { model: localModel } : {}),
      dependsOn: [...dependsOn],
      // The proposal rather than the chat: a thread holds many proposals and
      // only one of them authorised this run. A plain id, so it keeps reading
      // true after the chat — and with it, by cascade, the proposal row — has
      // been deleted.
      origin: "chat",
      originRef: proposal.id,
      // The links, carried from the proposal onto the run it became — through
      // the door rather than written after it, because `createRun` may start the
      // run before it returns and the run's own claim reads them. Written
      // whatever became of the rows: the operator may delete a task, and a run
      // that names one that has gone is not a run that named none.
      //
      // It is deliberately **not** a claim. `open → claimed` is a move on the
      // board with its own rule about who may make it, and approving a proposal
      // is not a run deciding to work the task — it is a person agreeing to
      // start one. The board stays the operator's to move, and the claim is the
      // run's own, made when it starts.
      taskIds: proposalTaskIds(proposal),
    });
    markProposal(id, "approved", { runId: run.id });
    return { ok: true, runId: run.id };
  } catch (err) {
    // Everything left is a property of the proposal rather than of the moment
    // it was clicked in — the two that clear on their own were asked above.
    // `createRun` refuses a folder outside every mount and a folder that does
    // not exist; a folder merely *busy* queues instead, which is why this is a
    // failure rather than a retry.
    const reason = err instanceof Error ? err.message : String(err);
    markProposal(id, "failed", { error: reason });
    return { ok: false, reason };
  }
}

/** What approving a batch of run proposals came to. */
export interface BatchOutcome {
  started: string[];
  failed: Array<{ title: string; reason: string }>;
  /**
   * Set when the whole click was refused before anything was decided, and the
   * sentence saying why. Deliberately not a `failed` entry per proposal: those
   * are verdicts, recorded on the row and terminal, and this is the absence of
   * one — every proposal is still pending and the caller answers 400, which is
   * what the route already does with a batch holding nothing to act on.
   */
  refused?: string;
}

/**
 * Approve several run proposals at once, wiring whatever depends on what.
 *
 * Synchronous end to end and with no `await` anywhere in it, for the reason the
 * route already documents: `createRun`'s folder claim is only atomic inside one
 * event-loop turn, so two proposals for the same folder must not both get to
 * decide it is free. That property is now load-bearing twice over — a
 * dependency also has to name a run that exists, and every one it can name is
 * created in this same pass.
 *
 * A proposal whose own `createRun` throws leaves its dependents naming nothing,
 * so they are failed here by name rather than left to `createRun` to refuse as
 * a missing run. That is the same cascade `planApprovalBatch` runs for a label
 * that never resolved, arriving from the other direction: there it is a
 * dependency that was never going to exist, here it is one that was going to
 * and did not.
 *
 * The two refusals that clear on their own refuse the **click** instead, once
 * and before any of it — `refused` rather than a `failed` per member. That is
 * not a fourth validation pass over what a proposal may be: it is the one
 * question on this path whose answer is about the moment rather than the work,
 * and `admitDependencies` is left the sole owner of everything else.
 *
 * A fraction guard with nothing to read is the third of them, and the one that
 * needs the caller's help: reading a window is async and this function is not,
 * so the route fetches `approvalGuardWindows`' readings first and passes them in
 * as `snapshots`. So is the fourth, the install's ceiling on Claude's windows,
 * asked of each proposal's own provider and refusing the click the same way.
 */
export function approveRunBatch(
  chatId: string,
  ids: readonly string[],
  snapshots: GuardSnapshots = {},
): BatchOutcome {
  const wanted = new Set(ids);
  const proposals = listProposals(chatId).filter(
    (p) => wanted.has(p.id) && p.kind === "run",
  );

  // One question for the whole click, before anything is decided, because a
  // condition that will have cleared by the time the operator looks again is
  // not a verdict on any of these proposals. Asked here rather than per member
  // for the reason the loop below has no early exit: one tripped ceiling used
  // to fail every proposal in the batch in turn, each one terminally, so a
  // single click destroyed twenty. Only when there is a run to start — a click
  // of workflow proposals alone claims no folder and spends nothing, and
  // neither condition bears on saving a graph.
  if (proposals.length > 0) {
    const transient = transientRefusal();
    if (transient) {
      return {
        started: [],
        failed: [],
        refused:
          `${transient} Nothing was decided — every proposal in this click ` +
          "is still waiting.",
      };
    }
  }

  // The fraction guards, asked of the click for `transientRefusal`'s reason and
  // one more: refusing a single member inside the loop below would fail
  // whatever depends on it terminally while it stayed pending itself. Named by
  // title, because the sentence alone does not say which card to deselect.
  for (const proposal of proposals) {
    const plan = planFor(proposal);
    const unreadable = unreadableGuardRefusal(plan, snapshots);
    if (unreadable) {
      return {
        started: [],
        failed: [],
        refused:
          `“${proposal.title}”: ${unreadable} Nothing was decided — every ` +
          "proposal in this click is still waiting.",
      };
    }
    const overWindow = installWindowLimitRefusal(plan, snapshots);
    if (overWindow) {
      return {
        started: [],
        failed: [],
        refused:
          `“${proposal.title}”: ${overWindow} Nothing was decided — every ` +
          "proposal in this click is still waiting.",
      };
    }
  }

  // Every labelled proposal of this chat that is *not* in the batch, so a
  // dependency on one approved in an earlier click resolves to its run. The
  // batch is the run cards, not the click: a workflow, schedule or workflow-run
  // card ticked beside them is planned by nobody here, and skipping it as well left a
  // label it holds in neither map — a card on the operator's screen, reported
  // as not in this click and not in this chat.
  const batched = new Set(proposals.map((p) => p.id));
  const outside = new Map<string, SettledProposal>();
  for (const p of listProposals(chatId)) {
    if (batched.has(p.id) || !p.spec_id) continue;
    // A replaced card does not hold its label: the replacement inherits it, and
    // a dependent naming it means the one that is still waiting. Ordering alone
    // would nearly always do this — the replacement is newer — but "nearly" was
    // a coin toss on the `id` tiebreak `listProposals` used to carry, when a
    // supersede lands in the same millisecond as the card it replaces, and
    // losing it turns a live dependency into "superseded and never became a run".
    // `rowid` settles that order now; the check stays so this loop does not rest on it.
    if (p.status === "superseded" && outside.has(p.spec_id)) continue;
    outside.set(p.spec_id, { kind: p.kind, status: p.status, runId: p.run_id });
  }

  const steps = planApprovalBatch(
    proposals.map((p) => ({
      id: p.id,
      specId: p.spec_id,
      title: p.title,
      dependsOn: proposalDeps(p),
    })),
    outside,
  );

  const started: string[] = [];
  const failed: Array<{ title: string; reason: string }> = [];
  /** What each proposal in this pass became, for the ones behind it. */
  const minted = new Map<string, string>();
  const stillborn = new Map<string, string>();

  for (const step of steps) {
    if (!step.ok) {
      markProposal(step.id, "failed", { error: step.reason });
      failed.push({ title: step.title, reason: step.reason });
      continue;
    }

    const dead = step.dependsOn.find(
      (d) => d.on === "proposal" && !minted.has(d.proposalId),
    );
    if (dead) {
      const reason =
        `“${step.title}” is set to start after “${stillborn.get((dead as { proposalId: string }).proposalId) ?? "another proposal"}”, ` +
        "which could not be started.";
      markProposal(step.id, "failed", { error: reason });
      stillborn.set(step.id, step.title);
      failed.push({ title: step.title, reason });
      continue;
    }

    const res = approveProposal(
      step.id,
      step.dependsOn.map((d) => ({
        runId: d.on === "run" ? d.runId : minted.get(d.proposalId)!,
        edge: d.edge,
        continueBranch: d.continueBranch,
      })),
      snapshots,
    );
    if (res.ok) {
      minted.set(step.id, res.runId);
      started.push(res.runId);
    } else {
      stillborn.set(step.id, step.title);
      failed.push({ title: step.title, reason: res.reason });
    }
  }

  return { started, failed };
}

export function rejectProposal(id: string): boolean {
  const res = db()
    .prepare(
      "UPDATE chat_proposals SET status='rejected', decided_at=? WHERE id=? AND status='pending'",
    )
    .run(Date.now(), id);
  return res.changes > 0;
}

/* ------------------------------------------------------------------ */
/* Template rewrites                                                   */
/* ------------------------------------------------------------------ */

/** The three fields of a template the chat may write, and no fourth. */
export interface TemplateText {
  name: string;
  prompt: string;
  model: string | null;
}

/** What a template-edit card froze: which template, as it read, and as it would read. */
export interface ProposedTemplateEdit {
  templateId: string;
  before: TemplateText;
  after: TemplateText;
}

export function proposedTemplateEditBlob(edit: ProposedTemplateEdit): string {
  return JSON.stringify(edit);
}

/** The three fields as a template holds them now. */
export function templateTextOf(
  template: Pick<RunTemplate, "name" | "prompt" | "model">,
): TemplateText {
  return { name: template.name, prompt: template.prompt, model: template.model };
}

function readTemplateText(raw: unknown): TemplateText | null {
  if (!isJsonObject(raw)) return null;
  const { name, prompt, model } = raw;
  if (typeof name !== "string" || typeof prompt !== "string") return null;
  if (model !== null && typeof model !== "string") return null;
  return { name, prompt, model };
}

/**
 * The column read back, or null.
 *
 * Never throws, for `proposalDeps`' reason: a row an older build or a hand
 * edit left must not be able to 500 the chat page. Null is refused by name at
 * the click, which is the direction that writes nothing.
 */
export function proposedTemplateEditOf(row: {
  template_edit: string | null;
}): ProposedTemplateEdit | null {
  if (!row.template_edit) return null;
  try {
    const raw = JSON.parse(row.template_edit) as unknown;
    if (!isJsonObject(raw) || typeof raw.templateId !== "string") return null;
    const before = readTemplateText(raw.before);
    const after = readTemplateText(raw.after);
    return before && after ? { templateId: raw.templateId, before, after } : null;
  } catch {
    return null;
  }
}

export type TemplateEditPlan =
  | { ok: true; templateId: string; name: string; input: TemplateInput }
  | { ok: false; reason: string };

/**
 * Whether a template-edit card may be approved now, and the row it writes.
 *
 * Pure, and the card's refusal and the click's are both this function, so the
 * card cannot promise an approval the click then refuses.
 *
 * **The "before" is a gate, not a label.** The card shows a template's text
 * as it read when the chat wrote the card beside the text the chat wants, and
 * a person approves that difference. A template edited in between — by the
 * operator on the run form, or by another chat's approved card — makes the
 * left-hand side false, and writing the right-hand side anyway would replace
 * text nobody on this card was shown. So it is refused by name rather than
 * merged or written over: nothing here can know which of the two edits the
 * operator meant to keep, and a fresh card against the template as it is now
 * costs one turn.
 *
 * Every field the card does not show comes off the row as it stands at the
 * click, because the card says the guards, the folder and the agent are left
 * alone and they are the operator's: one they changed while the card waited
 * is theirs to keep. The result goes through the template door's own
 * `normalizeTemplateInput`, so what is written is a row the form could save.
 * The model is not checked against the catalogue here, for `planProposal`'s
 * reason: it moves cost, the tool checked it when the card was written, and
 * the workflow door refuses one switched off since in front of the press.
 */
export function planTemplateEditProposal(
  proposal: { template_edit: string | null },
  template: RunTemplate | null,
  knowledge: TemplateKnowledge,
  nameHolder: Pick<RunTemplate, "id"> | null,
): TemplateEditPlan {
  const edit = proposedTemplateEditOf(proposal);
  if (!edit) {
    return { ok: false, reason: "This proposal's template change could not be read." };
  }
  if (!template || template.id !== edit.templateId) {
    return {
      ok: false,
      reason:
        `The “${edit.before.name}” template has been deleted since this was ` +
        "proposed, so there is nothing to rewrite.",
    };
  }
  const now = templateTextOf(template);
  if (
    now.name !== edit.before.name ||
    now.prompt !== edit.before.prompt ||
    now.model !== edit.before.model
  ) {
    return {
      ok: false,
      reason:
        `The “${template.name}” template has been edited since this card was ` +
        "written, so the text the card shows as the template's own is no " +
        "longer what it says. Nothing was changed; ask the chat to propose " +
        "the change again against the template as it is now.",
    };
  }
  if (nameHolder) {
    return {
      ok: false,
      reason:
        `Another template is now called “${edit.after.name}”, so this one ` +
        "cannot be renamed to it. Nothing was changed.",
    };
  }
  const normalized = normalizeTemplateInput(
    {
      name: edit.after.name,
      prompt: edit.after.prompt,
      model: edit.after.model,
      mountId: template.mountId,
      folder: template.folder,
      isolate: template.isolate,
      permissionMode: template.permissionMode,
      agentId: template.agentId,
      budget: template.budget,
    },
    knowledge,
  );
  if (!normalized.ok) return { ok: false, reason: normalized.error };
  return {
    ok: true,
    templateId: template.id,
    name: normalized.value.name,
    input: normalized.value,
  };
}

export type TemplateEditApproval =
  | { ok: true; templateId: string; name: string }
  | { ok: false; reason: string };

/**
 * Write the text a template-edit card froze onto its template, and record
 * that it did.
 *
 * Synchronous from the read to the write, so nothing can edit the template
 * between `planTemplateEditProposal` comparing it to the card and
 * `updateTemplate` replacing it — the comparison is only a gate if no turn of
 * the event loop separates the two.
 */
export function approveTemplateEditProposal(id: string): TemplateEditApproval {
  const proposal = getProposal(id);
  if (!proposal) return { ok: false, reason: "No such proposal." };
  if (proposal.kind !== "template-edit") {
    return { ok: false, reason: `This proposal is a ${proposal.kind}, not a template rewrite.` };
  }

  const edit = proposedTemplateEditOf(proposal);
  const plan = planTemplateEditProposal(
    proposal,
    edit ? getTemplate(edit.templateId) : null,
    { agents: currentAgentKnowledge() },
    edit ? templateHoldingName(edit.after.name, edit.templateId) : null,
  );
  if (!plan.ok) {
    markProposal(id, "failed", { error: plan.reason });
    return plan;
  }

  const saved = updateTemplate(plan.templateId, plan.input);
  if (!saved) {
    const reason = "The template was deleted while this was being approved.";
    markProposal(id, "failed", { error: reason });
    return { ok: false, reason };
  }
  markProposal(id, "approved", {});
  return { ok: true, templateId: saved.id, name: saved.name };
}

/** What one click on Approve or Reject did, in the terms the thread records it. */
export interface DecisionTally {
  action: "approve" | "reject";
  started: number;
  rejected: number;
  /**
   * `kind` is what the sentence's verb comes from: a run proposal could not be
   * *started* and a workflow proposal could not be *saved*, and telling an
   * operator a workflow "could not be started" describes an attempt this app
   * never makes.
   */
  failed: Array<{ title: string; reason: string; kind?: ProposalKind }>;
  /**
   * Workflow proposals approved, which **saved** a workflow and started
   * nothing. Counted apart from `started` rather than added to it: a sentence
   * that says "approved and queued 3 runs" about two runs and a saved graph is
   * a claim that agents are working, which is the one thing this note exists to
   * report honestly.
   */
  saved: number;
  /**
   * Schedule proposals approved, each of which put a saved workflow on a
   * recurrence. Counted apart from both of the above for `saved`'s reason
   * turned around: nothing is running *yet*, but agents will start later with
   * nobody present, and a sentence folding that into "saved" would hide the one
   * approval in the panel that spends money unattended.
   */
  scheduled: number;
  /**
   * Workflow-run proposals approved, each of which pressed Run on a saved
   * workflow. Counted apart from `started`, which counts runs: one of these is
   * a whole graph, whose blocks start and decide over hours, and "queued 1
   * run(s)" would understate what the click set going. Apart from `saved` and
   * `scheduled` for the opposite reason — those two start nothing now.
   */
  startedWorkflows: number;
  /**
   * The names of the templates template-edit proposals rewrote. Names rather
   * than a count, unlike its neighbours: a run, a workflow and a schedule each
   * leave a page behind saying what was approved, and a template's prompt
   * changing leaves nothing but the template — so the thread is where the
   * operator later finds which of their templates a chat rewrote, and when.
   */
  rewritten: string[];
  /**
   * Workflow-run proposals `startWorkflow` refused, which are **still
   * pending**. Not in `failed`, whose every member is a card decided for good:
   * nothing was created, and each reason `startWorkflow` gives is one the
   * operator can clear — another press still working in that folder, a window
   * past the workflow's limit, a deleted template, the install limit — so the
   * sentence has to say the card is still there to be approved again.
   */
  waiting: Array<{ title: string; reason: string }>;
  /** Proposals of this chat that are no longer pending. */
  decided: number;
  /** Ids naming no proposal of this chat — another thread's, or gone. */
  foreign: number;
}

/** What a failed approval of each kind was an attempt to do. */
const FAILED_VERB: Record<ProposalKind, string> = {
  run: "start",
  workflow: "save",
  schedule: "schedule",
  "workflow-run": "start",
  "template-edit": "rewrite",
};

/**
 * The sentence a decision is recorded by — a note in the thread when something
 * happened, and the refusal when nothing did.
 *
 * Pure and unit-tested because it is the *only* account the operator gets of a
 * click that acted on nothing. The route's scoping to `pendingProposals(id)`
 * already stops a stale id being approved, so what is left to get wrong is a
 * true 200 carrying a false explanation: `decided` and `foreign` are two
 * different facts, and reporting the second as the first tells one thread that
 * proposals still waiting in another were "already decided". Nothing throws on
 * that and nothing typechecks it away — it is a permanent, wrong line in a
 * conversation the operator later reads back as a record of what they did.
 */
export function decisionNote(t: DecisionTally): string {
  const parts = [
    t.started > 0 ? `Approved and queued ${t.started} run(s).` : "",
    t.saved > 0
      ? `Saved ${t.saved} workflow(s). Nothing is running — open one and press ` +
        "Run when you want it to."
      : "",
    t.scheduled > 0
      ? `Put ${t.scheduled} workflow(s) on a schedule. Each now starts itself at ` +
        "every occurrence, with nobody present, under its own workflow-wide limits."
      : "",
    t.startedWorkflows > 0
      ? `Started ${t.startedWorkflows} workflow(s) with the inputs proposed. Each ` +
        "is a press of Run on the workflow as saved, under its own blocks and limits."
      : "",
    t.rewritten.length > 0
      ? `Rewrote ${t.rewritten.map((name) => `“${name}”`).join(", ")} as ` +
        `${t.rewritten.length === 1 ? "its card" : "their cards"} showed. Runs ` +
        `started from ${t.rewritten.length === 1 ? "it" : "them"} from now on — ` +
        "workflow blocks and schedules included — begin with the new text."
      : "",
    t.rejected > 0 ? `Rejected ${t.rejected} proposal(s).` : "",
    ...t.waiting.map(
      (w) =>
        `Could not start “${w.title}” yet: ${w.reason} It is still waiting — ` +
        "approve it again once that has cleared.",
    ),
    ...t.failed.map(
      (f) =>
        `Could not ${FAILED_VERB[f.kind ?? "run"]} “${f.title}”: ${f.reason}`,
    ),
    t.decided > 0
      ? `${t.decided} proposal(s) had already been decided and were left alone.`
      : "",
    t.foreign > 0
      ? `${t.foreign} selected proposal(s) are not in this chat and were left alone.`
      : "",
  ].filter(Boolean);

  // Nothing moved, so the first thing said has to be that nothing moved. Left
  // to the clauses above, a batch that did nothing reads as a report of two
  // proposals it declined to touch, which is what "the button appears to have
  // done nothing" looks like from the thread. A card left `waiting` is not
  // something that moved: it is as pending as it was, so a click that did only
  // that still opens with "Nothing was approved."
  const acted =
    t.started > 0 ||
    t.saved > 0 ||
    t.scheduled > 0 ||
    t.startedWorkflows > 0 ||
    t.rewritten.length > 0 ||
    t.rejected > 0 ||
    t.failed.length > 0;
  if (!acted && parts.length > 0) {
    parts.unshift(
      t.action === "approve" ? "Nothing was approved." : "Nothing was rejected.",
    );
  }

  return parts.join(" ");
}

/**
 * Record what became of a proposal.
 *
 * Exported because a workflow proposal settles onto `workflow_id` — and a
 * workflow-run one onto `instance_id` beside it — and the functions that know
 * how to build and start a workflow live in `workflows.ts`, which imports this
 * module. One writer either way — a second UPDATE over these
 * columns is a second place to forget `decided_at`, which is what stops a
 * decided proposal being offered for decision again.
 */
export function markProposal(
  id: string,
  status: ProposalStatus,
  o: { runId?: string; workflowId?: string; instanceId?: string; error?: string },
): void {
  db()
    .prepare(
      "UPDATE chat_proposals SET status=?, decided_at=?, run_id=?," +
        " workflow_id=?, instance_id=?, error=? WHERE id=?",
    )
    .run(
      status,
      Date.now(),
      o.runId ?? null,
      o.workflowId ?? null,
      o.instanceId ?? null,
      o.error ?? null,
      id,
    );
}

/** One open question and what the operator typed or picked for it. */
export interface QuestionAnswer {
  id: string;
  answer: string;
}

/**
 * Answer what the chat asked, and start the turn that reads the answers.
 *
 * The counterpart to the composer, and the reason it is a second entry point
 * rather than a second implementation: everything that bounds a turn —
 * `dataDirRefusal`, `assistRefusal`, the install limit, the claim, the
 * sweeper — is in `sendChatMessage`, and an answer that reached the CLI around
 * any of them would be a route to spend nobody gated. All this adds is the two
 * things only this door knows: which rows are being settled, and what the
 * message the model reads has to say.
 *
 * **It refuses the whole call when any id is not open**, which is
 * `settleQuestions`' rule and not the proposals route's. There the ids are
 * independent, so a stale one is dropped and reported; here they compose one
 * message, and dropping one means the operator's typed answer is silently
 * absent from the text the model reads — which is worse than the refusal,
 * because the model then proposes on a question it thinks nobody answered.
 *
 * An empty list is refused for the reason an empty approval batch is: a 200
 * that started a billed turn saying nothing was answered is indistinguishable
 * from one that worked, and a caller that clears its state on `res.ok` has no
 * way to tell them apart.
 */
export async function answerChatQuestions(
  chatId: string,
  answers: readonly QuestionAnswer[],
): Promise<ChatOutcome> {
  // The one back-edge, dynamic rather than static, for the reason in the header.
  const { getChat, sendChatMessage } = await import("./chat");
  const chat = getChat(chatId);
  if (!chat) return { ok: false, reason: "No such chat." };

  const given = answers.flatMap((a) => {
    const answer = a.answer.trim();
    return answer ? [{ id: a.id, answer }] : [];
  });
  if (given.length === 0) {
    return { ok: false, reason: "Nothing to answer." };
  }

  const settlement = settleQuestions(pendingQuestions(chatId), given);
  if (!settlement.ok) return { ok: false, reason: settlement.reason };

  return sendChatMessage(
    chatId,
    answerMessage(settlement.entries),
    settlement.answered,
  );
}
