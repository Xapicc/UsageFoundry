import { NextResponse } from "next/server";
// Relative rather than aliased, `/api/plugins`' reason: `node --test` runs the
// compiled output, and nothing resolves `@/` there.
import type { PiExtensionsReportDTO } from "../../../lib/apiTypes";
import { readJsonObject } from "../../../lib/http";
import { piExtensionsReport, setPiExtensionEnabled } from "../../../lib/piExtensions";
import { auditMutation } from "../../../lib/requestLog";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The Pi extensions the installed stacks record, and which are switched on.
 *
 * There is no install here, and that is the design rather than a gap:
 * `piExtensions.ts` says why an extension comes from a stack the operator wrote
 * and never from anything this app fetches. What this route toggles is a list
 * this app owns, which becomes `-e` on every local work cycle's argv.
 */
export async function GET() {
  return NextResponse.json(piExtensionsReport() satisfies PiExtensionsReportDTO);
}

async function postHandler(req: Request) {
  const read = await readJsonObject(req);
  if (!read.ok) return read.response;
  const body = read.body;

  const extensionPath = typeof body.path === "string" ? body.path.trim() : "";
  if (!extensionPath) {
    return NextResponse.json({ error: "An extension path is required." }, { status: 400 });
  }
  // Narrowed rather than coerced, `/api/plugins`' reason: a missing field read
  // as false would switch an extension off on a malformed request.
  if (typeof body.enabled !== "boolean") {
    return NextResponse.json({ error: "`enabled` must be true or false." }, { status: 400 });
  }

  try {
    setPiExtensionEnabled(extensionPath, body.enabled);
  } catch (err) {
    // Only switching on throws, and each refusal names the extension and why.
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 400 });
  }
  return NextResponse.json(piExtensionsReport() satisfies PiExtensionsReportDTO);
}

/** Audited: the request changes what code every local work cycle loads. */
export const POST = auditMutation(postHandler);
