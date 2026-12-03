/**
 * The one tool an orchestrator block gets that writes anything.
 *
 * Beside the route that serves it rather than in it: a route file may export
 * only its HTTP methods, `runtime` and `dynamic` — `next build`'s route type
 * check fails on any other export — and the list and the handler that serves it
 * must share one home both can import.
 */

/**
 * The one tool an orchestrator block gets that writes anything.
 *
 * A spec decides what the work is (task, files, done) and which of the runs the
 * person allowed it is, and never what a run may do or what the server executes.
 * There is no template id, no budget, no permission mode, no isolation choice
 * and no model on this schema, and their absence is the whole reason auto-start
 * is defensible: the block's guards were chosen by a person when the graph was
 * saved, and a field here that could name different ones would be a route to
 * `--permission-mode` reached by a model with nobody reading the result. The
 * description says so outright, because a model that believes it can set guards
 * writes a task explaining what guards it wants. `files` and `done` are text and
 * a record handed to the worker, never a guard; `setAside` and `workComplete`
 * are arguments of the call beside `runs`, not fields of a run, and write
 * nothing to the board.
 *
 * `agent` is a field of that kind, and it is on the other side of that line rather than an
 * exception to it: a saved agent is a description and a prompt, the registry
 * refuses a tool list at the door and has no column for a permission mode, so
 * naming one decides *who the run is* exactly as the task text beside it decides
 * what the work is. `planEmission` refuses a name this install does not have,
 * for the reason every other door refuses a deleted agent by name — and since
 * `--agent` takes a name, a misspelling let through here would be a run that
 * fails at the spawn rather than one that quietly starts as nobody.
 */
export const BLOCK_TOOLS = [
  {
    name: "emit_runs",
    description:
      "Start these runs. This is NOT a proposal: what you emit is created and " +
      "queued as soon as this turn ends, with no approval step. Guards — " +
      "budget, work-cycle limit, permission mode, isolation — come from the " +
      "block's own template and cannot be set here. Call it once, with the " +
      "whole list; an empty list is a valid answer meaning there is nothing " +
      "worth doing. A run is a slice: independently landable, touching the " +
      "files it names and no others. setAside records tasks you decline to " +
      "give to the local model; it starts nothing and writes nothing to the " +
      "board.",
    inputSchema: {
      type: "object",
      properties: {
        runs: {
          type: "array",
          description: "The runs to start, at most this block's fan-out limit.",
          items: {
            type: "object",
            properties: {
              id: {
                type: "string",
                description:
                  "Your own label for this run, unique in this list. dependsOn " +
                  "entries name it. Letters, digits, hyphens, underscores.",
              },
              title: {
                type: "string",
                description: "Short specific label, e.g. 'Fix flaky auth test'.",
              },
              task: {
                type: "string",
                description:
                  "The full brief for the agent: what to do, where, and what " +
                  "done looks like. It cannot ask you a follow-up question. " +
                  "Name a board task in it by its full 36-character id, never " +
                  "the first eight characters: the agent reading it cannot " +
                  "look up a shortened one. If it names a board task, tell the " +
                  "run to read it with get_my_task on that full id: a run has " +
                  "no get_task.",
              },
              taskIds: {
                type: "array",
                items: { type: "string" },
                description:
                  "Full 36-character ids from list_tasks: EVERY task on the " +
                  "board this run is to work. The run claims each when it " +
                  "starts and can close " +
                  "only these, so a task written into the brief but left out " +
                  "of this list stays open after the run has done it. A brief " +
                  "naming an open task (by id or title) that is in neither " +
                  "this list nor relatedTaskIds refuses the whole emission, as " +
                  "does an id not on the board or a task marked operatorOnly " +
                  "or claimedByOperator, which no run may claim — name that " +
                  "in relatedTaskIds. Sets " +
                  "no guard, picks no folder and does not change the brief.",
              },
              relatedTaskIds: {
                type: "array",
                items: { type: "string" },
                description:
                  "Full 36-character ids from list_tasks of tasks the brief " +
                  "names only as context — work this run must NOT do. Nothing is recorded " +
                  "for them; listing one says the mention is on purpose.",
              },
              folder: {
                type: "string",
                description:
                  "Path within this block's own workspace, exactly as " +
                  "list_folders gives it. A folder outside it is refused. " +
                  "\"\" is the workspace root.",
              },
              files: {
                type: "array",
                items: { type: "string" },
                description:
                  "The repository-relative files this run expects to touch. " +
                  "Required on a block whose runs go to the local model, " +
                  "where no two runs may share a file. A record handed to " +
                  "the worker, not a limit on what it may write.",
              },
              done: {
                type: "string",
                description:
                  "One observable condition that is true when this run is " +
                  "finished. Required on a block whose runs go to the local " +
                  "model.",
              },
              agent: {
                type: "string",
                description:
                  "Optional: the name of a saved agent to START THIS RUN AS, " +
                  "exactly as your instructions list it — the agent's prompt " +
                  "becomes that run's own. It changes who the run is and never " +
                  "what the run may do; the guards are still the block's. A " +
                  "name this install does not have is refused; omit it for the " +
                  "ordinary run.",
              },
              dependsOn: {
                type: "array",
                description:
                  "Runs in THIS list that must settle first. Use it when two " +
                  "of them would edit the same files.",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string", description: "An id from this list." },
                    edge: {
                      type: "string",
                      enum: ["on-success", "on-finish"],
                      description:
                        "on-success starts only if that run completed; " +
                        "on-finish starts once it is out of the way.",
                    },
                  },
                  required: ["id", "edge"],
                  additionalProperties: false,
                },
              },
            },
            required: ["id", "title", "task", "folder"],
            additionalProperties: false,
          },
        },
        setAside: {
          type: "array",
          description:
            "Tasks you decline to give to the local model, and why. A record " +
            "only: nothing is started and nothing on the board changes.",
          items: {
            type: "object",
            properties: {
              taskId: {
                type: "string",
                description: "The full 36-character id from list_tasks.",
              },
              decision: {
                type: "string",
                enum: ["needs-frontier", "needs-operator"],
                description:
                  "needs-frontier: judgement or design work the local model " +
                  "will not finish. needs-operator: it needs something the " +
                  "sandbox lacks or a decision only the operator can take.",
              },
              reason: { type: "string", description: "Why, in a sentence." },
            },
            required: ["taskId", "decision", "reason"],
            additionalProperties: false,
          },
        },
        workComplete: {
          type: "string",
          description:
            "With an empty runs list: what you checked that shows the " +
            "repository already satisfies the whole brief. Ends the loop this " +
            "block is in as finished. Not for blocked or unfit work: set " +
            "those tasks aside.",
        },
      },
      required: ["runs"],
      additionalProperties: false,
    },
  },
];
