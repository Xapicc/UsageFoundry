import { notStringRefusal } from "../http";

/**
 * The shape of one /api/mcp tool definition, and the wordings every per-tool
 * implementation shares.
 *
 * Beside the route that serves them rather than in it: a route file may export
 * only its HTTP methods, `runtime` and `dynamic` — `next build`'s route type
 * check fails on any other export — and the definitions and the handlers this
 * module group moved out of `src/app/api/mcp/route.ts` all read the shape and
 * the two wordings, so the two must share one home both can import.
 */

/** The shape `withModelChoices` needs, which every tool on this surface satisfies. */
export type ToolSpec = {
  name: string;
  description: string;
  annotations?: { readOnlyHint?: boolean };
  inputSchema: {
    type: string;
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties: boolean;
  };
};

export function text(body: string, isError = false) {
  return { content: [{ type: "text", text: body }], isError };
}

/**
 * The first of `fields` that was sent and is not a string, refused by name — or
 * null when each is a string or absent.
 *
 * Asked before the `String(…)` that reads each one, which would otherwise turn
 * `["<id>"]` into the id inside it and `{…}` into the text "[object Object]":
 * a run acting on a task it named by mistake, or searching for words it never
 * sent, with nothing saying its argument was rewritten. `notStringRefusal` is
 * the one wording, shared with the board's own door for a title, a brief and a
 * note and with every request body's `optionalStringField`.
 */
export function nonStringArg(args: Record<string, unknown>, ...fields: string[]) {
  for (const field of fields) {
    const problem = notStringRefusal(field, args[field]);
    if (problem) return text(problem, true);
  }
  return null;
}

/**
 * `nonStringArg` for a field of an object inside an argument — a block, a
 * `dependsOn` entry — refused with `where` in front, so a model that sent
 * twelve blocks is told which one. `normalizeNode` opens its own refusals with
 * the same "Block N".
 */
export function nonStringEntry(where: string, entry: Record<string, unknown>, ...fields: string[]) {
  for (const field of fields) {
    const problem = notStringRefusal(field, entry[field]);
    if (problem) return text(`${where}: ${problem}`, true);
  }
  return null;
}
