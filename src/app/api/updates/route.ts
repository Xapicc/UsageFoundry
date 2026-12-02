import { NextResponse } from "next/server";
// Relative, not "@/…" — see the note in the login route.
import { readJsonObject } from "../../../lib/http";
import { auditMutation, recordDurableMutation } from "../../../lib/requestLog";
import { cancelUpdate, requestUpdate, requestUpdateCheck, updatesReport, type UpdateAnswer } from "../../../lib/updates";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * What the host's updater last read, and the three things the page may ask of it.
 *
 * Nothing here updates anything: each press writes a request the updater on the
 * host decides about for itself. `/api/operator/mcp` and the chat's tools carry
 * no route to it, so a model cannot ask for one.
 */
export async function GET() {
  return NextResponse.json(updatesReport());
}

async function postHandler(req: Request) {
  const read = await readJsonObject(req);
  if (!read.ok) return read.response;
  const { action, commit, interrupt } = read.body;
  if (action === "check") return respond(requestUpdateCheck());
  if (action === "cancel") {
    const answer = cancelUpdate();
    if (answer.ok) recordDurableMutation(req, "warn", "update.cancelled", { id: answer.id });
    return respond(answer);
  }
  if (action !== "update") {
    return NextResponse.json({ error: `Unknown action: ${JSON.stringify(action)}` }, { status: 400 });
  }
  if (typeof commit !== "string" || typeof interrupt !== "boolean") {
    return NextResponse.json(
      { error: "An update names the commit to install and whether to interrupt work in flight." },
      { status: 400 },
    );
  }
  const answer = requestUpdate(commit, interrupt);
  if (answer.ok) recordDurableMutation(req, "warn", "update.requested", { id: answer.id, commit, interrupt });
  return respond(answer);
}

function respond(answer: UpdateAnswer): Response {
  return answer.ok
    ? NextResponse.json(updatesReport())
    : NextResponse.json({ error: answer.error }, { status: 400 });
}

export const POST = auditMutation(postHandler);
