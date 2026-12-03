import { NextResponse } from "next/server";
import { currentSnapshot } from "../../../../../lib/orchestrator";
import { codexGuardSnapshot } from "../../../../../lib/codexAccount";
import {
  startWorkflow,
  workflowGuardWindows,
  type WorkflowFolder,
} from "../../../../../lib/workflows";
import { jsonKind, optionalObjectField, optionalStringField } from "../../../../../lib/http";
import { instanceDTO } from "../../dto";
import { auditMutation } from "../../../../../lib/requestLog";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * Turn a saved graph into runs.
 *
 * This is the second route in the app that starts unattended agents from
 * something other than the run form — the chat's approval gate is the first —
 * and it is narrow in the same way: the graph decides *what work to do*, and
 * every guard comes from the template each block names or from
 * `settings.chatDefaultGuards`. Nothing on the wire here sets a budget or a
 * permission mode; the request body answers the two questions a saved workflow
 * may ask, described below, and nothing else in it is read.
 *
 * `startWorkflow` creates every run in one synchronous pass and rolls the whole
 * thing back if any of them cannot be created, so this answers either "all of
 * them started" or "none of them are running", never a count in between. The
 * refusal is a 400 with a sentence for the same reason every other refusal here
 * is: it names something the operator can act on.
 *
 * The snapshot is read here rather than in `startWorkflow`, which must stay
 * synchronous from its first `createRun` to its last for the folder claim to be
 * atomic. It is what the workflow-wide budget is checked against at the door: a
 * fraction guard with no ceiling behind it, or a window already past the guard,
 * is a 400 with a sentence instead of a graph that halts before its first block
 * does anything. The instance budget comes off the saved workflow and there is
 * no field here that could set one.
 *
 * The same door asks each block's own fraction guard — the one its template or
 * `chatDefaultGuards` hands its runs — against that block's provider's reading,
 * so the Codex account's is fetched here too, and only when some block that
 * runs on Codex carries one (`workflowGuardWindows`): a press with no fraction
 * guard in it pays for no Codex read.
 *
 * The body carries two things, each only for a workflow saved to ask for it.
 * `folder` is which of the workflow's saved folders this press works in. It
 * is a choice and never a path — `startWorkflow` asks `chooseFolder`, which
 * accepts exactly an entry a person saved and refuses anything else, so this
 * route widens no block's reach past what the editor saved.
 *
 * `values` is the text typed for the workflow's declared inputs, by name. It
 * is work text, the class of thing the run form's task is: `startWorkflow`
 * pastes it into the task and standing instructions of the blocks that name
 * it and nowhere else, and `chooseValues` refuses a name the workflow does
 * not declare. Every member has to be a string, asked here because this is
 * where JSON becomes text: a number or a list let through would be pasted
 * into a prompt as "1,2" or "[object Object]" with nothing said.
 *
 * An empty body is what every press before these fields sent, and still means
 * "no choice, no values".
 */
async function postHandler(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;

  const pressed = await pressOf(req);
  if (!pressed.ok) {
    return NextResponse.json({ error: pressed.error }, { status: 400 });
  }

  // Both readings before `startWorkflow`, which awaits nothing. The Codex one
  // is fetched only when a block needs it.
  const snapshot = await currentSnapshot();
  const codexSnapshot = workflowGuardWindows(id).includes("codex")
    ? await codexGuardSnapshot()
    : undefined;
  const outcome = startWorkflow(
    id,
    snapshot,
    { kind: "manual", folder: pressed.folder, values: pressed.values },
    codexSnapshot,
  );
  if (!outcome.ok) {
    return NextResponse.json({ error: outcome.reason }, { status: 400 });
  }
  return NextResponse.json({ instance: instanceDTO(outcome.instance) });
}

type PressRead =
  | { ok: true; folder: WorkflowFolder | null; values: Record<string, string> | null }
  | { ok: false; error: string };

type Refusal = { ok: false; error: string };

/**
 * What the body says about this press: the saved folder it names and the
 * values it carries, each or both absent. Not `readJsonObject`, which refuses
 * an empty body: the Run button sent none until these fields existed, and a
 * workflow that asks for neither still sends none.
 */
async function pressOf(req: Request): Promise<PressRead> {
  const text = await req.text();
  if (text.trim() === "") return { ok: true, folder: null, values: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "The body has to be a JSON object; this one did not parse as JSON." };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "The body has to be a JSON object." };
  }
  // Narrowed by the three tests above: a non-null, non-array object.
  const body = parsed as Record<string, unknown>;
  const folder = chosenFolderOf(body);
  if (!folder.ok) return folder;
  const values = valuesOf(body);
  if (!values.ok) return values;
  return { ok: true, folder: folder.folder, values: values.values };
}

/**
 * The text typed for each input, or none. A member that is not a string is
 * refused by its name, `null` included: `optionalStringField` reads null as
 * "not given", and here that would hand the input its saved default under a
 * press that sent something else.
 */
function valuesOf(
  body: Record<string, unknown>,
): { ok: true; values: Record<string, string> | null } | Refusal {
  const field = optionalObjectField(body, "values");
  if (!field.ok) return field;
  if (!field.value) return { ok: true, values: null };
  const sent: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(field.value)) {
    if (typeof value !== "string") {
      return {
        ok: false,
        error: `"values" holds the text typed for each input, so "${name}" has to be a string; got ${jsonKind(value)}.`,
      };
    }
    sent.push([name, value]);
  }
  // `Object.fromEntries` and not assignment onto `{}`: a body's `__proto__`
  // key is an own property once parsed, and assigning it hits the prototype
  // setter and drops it, so the press started without text it was sent. Kept,
  // `chooseValues` refuses it by name as an input the workflow does not declare.
  return { ok: true, values: Object.fromEntries(sent) };
}

function chosenFolderOf(
  body: Record<string, unknown>,
): { ok: true; folder: WorkflowFolder | null } | Refusal {
  const field = optionalObjectField(body, "folder");
  if (!field.ok) return field;
  if (!field.value) return { ok: true, folder: null };
  const mountId = optionalStringField(field.value, "mountId");
  if (!mountId.ok) return mountId;
  const folder = optionalStringField(field.value, "folder");
  if (!folder.ok) return folder;
  if (mountId.value === undefined || folder.value === undefined) {
    return {
      ok: false,
      error: '"folder" names a saved folder by its "mountId" and "folder"; one of the two is missing.',
    };
  }
  return { ok: true, folder: { mountId: mountId.value, folder: folder.value } };
}

/** Wrapped so the request that changed something is on the audit log. */
export const POST = auditMutation(postHandler);
