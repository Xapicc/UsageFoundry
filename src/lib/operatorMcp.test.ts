import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { operatorCall, operatorCallPath, operatorToolList } from "./operatorMcp";

/**
 * Which REST handler each operator tool reaches, and with what.
 *
 * Every failure here is a 200: an argument lost between the tool and
 * `POST /api/runs` is a billed run admitted without the limit or the task link
 * it was asked for, and a task id landing in a body rather than the path is an
 * edit to nothing that the route answers as a missing row.
 */

function call(name: string, args: unknown) {
  const reading = operatorCall(name, args);
  assert.ok(reading.ok, reading.ok ? "" : reading.error);
  return reading.call;
}

describe("operatorCall", () => {
  it("hands start_run's arguments to POST /api/runs whole", () => {
    const args = {
      prompt: "Fix the flaky test",
      mountId: "main",
      folder: "RepoOne",
      budget: { maxIterations: 3, maxRunCostUSD: 2 },
      taskIds: ["0b6f3d5e-8c1a-4f7e-9a2b-1c3d4e5f6a7b"],
      dependsOn: [{ runId: "r1", edge: "on-success" }],
    };
    const result = call("start_run", args);
    assert.deepEqual(result, { route: "runs", method: "POST", body: args });
    assert.equal(operatorCallPath(result), "/api/runs");
  });

  it("hands watch_runs' run ids to POST /api/runs/watch", () => {
    const result = call("watch_runs", { runIds: ["r1", "r2"] });
    assert.deepEqual(result, { route: "runs.watch", method: "POST", body: { runIds: ["r1", "r2"] } });
    assert.equal(operatorCallPath(result), "/api/runs/watch");
  });

  it("refuses an argument the schema does not name rather than dropping it", () => {
    const reading = operatorCall("start_run", {
      prompt: "x",
      folder: "RepoOne",
      budget: { maxIterations: 1 },
      taskID: ["0b6f3d5e-8c1a-4f7e-9a2b-1c3d4e5f6a7b"],
    });
    assert.equal(reading.ok, false);
    assert.match(reading.ok ? "" : reading.error, /no argument "taskID"/);
    assert.match(reading.ok ? "" : reading.error, /taskIds/);
  });

  it("puts the task id in the path and the rest of update_task in the body", () => {
    const result = call("update_task", { taskId: "t-1", status: "done", claimRunId: null });
    assert.deepEqual(result, {
      route: "task",
      method: "PATCH",
      id: "t-1",
      body: { status: "done", claimRunId: null },
    });
    assert.equal(operatorCallPath(result), "/api/tasks/t-1");
  });

  it("encodes the id, so a model's text cannot name another route", () => {
    const result = call("comment_on_task", { taskId: "../../settings", body: "hi" });
    assert.equal(operatorCallPath(result), "/api/tasks/..%2F..%2Fsettings/comments");
  });

  it("refuses a missing or non-string id before any route is reached", () => {
    for (const taskId of [undefined, "", "  ", 42, ["t-1"]]) {
      const reading = operatorCall("get_task", { taskId });
      assert.equal(reading.ok, false, JSON.stringify(taskId));
    }
  });

  it("passes list filters as a query string and refuses an object filter", () => {
    const result = call("list_tasks", { status: "open", operatorOnly: false, limit: 20 });
    assert.equal(operatorCallPath(result), "/api/tasks?status=open&operatorOnly=false&limit=20");

    const depth = call("get_task_dependencies", { taskId: "t-1", depth: 2 });
    assert.equal(operatorCallPath(depth), "/api/tasks/t-1/deps?depth=2");

    const reading = operatorCall("list_tasks", { folder: { path: "RepoOne" } });
    assert.equal(reading.ok, false);
  });

  it("names the tools it has when asked for one it does not", () => {
    const reading = operatorCall("merge_everything", {});
    assert.equal(reading.ok, false);
    assert.match(reading.ok ? "" : reading.error, /Unknown tool: merge_everything.*start_run/);
  });

  it("fixes the land route's action per tool, so no argument can turn a land into a purge", () => {
    assert.deepEqual(call("land_run", { runId: "r-1", strategy: "squash" }), {
      route: "run.land",
      method: "POST",
      id: "r-1",
      body: { strategy: "squash", action: "land" },
    });
    const smuggled = operatorCall("land_run", { runId: "r-1", action: "purge" });
    assert.equal(smuggled.ok, false);
    assert.match(smuggled.ok ? "" : smuggled.error, /no argument "action"/);

    assert.deepEqual(call("purge_branch", { runId: "r-1", confirmBranch: "uf/x-1" }).body, {
      confirmBranch: "uf/x-1",
      action: "purge",
    });
    assert.equal(call("delete_branch", { runId: "r-1" }).body?.action, "delete");
    assert.equal(call("commit_pending", { runId: "r-1", message: "m" }).body?.action, "commit");
    assert.equal(call("resolve_conflicts", { runId: "r-1" }).body?.action, "resolve");
    assert.equal(operatorCallPath(call("land_run", { runId: "r-1" })), "/api/runs/r-1/land");
  });

  it("asks the merge queue for its history the way the route reads it", () => {
    assert.equal(operatorCallPath(call("get_merge_queue", { history: true })), "/api/branches/queue?history=1");
    assert.equal(operatorCallPath(call("get_merge_queue", {})), "/api/branches/queue");
    assert.equal(operatorCall("get_merge_queue", { history: "yes" }).ok, false);
  });

  it("lists only required arguments the schema also describes", () => {
    for (const tool of operatorToolList()) {
      const properties = Object.keys(tool.inputSchema.properties as object);
      for (const required of tool.inputSchema.required as string[]) {
        assert.ok(properties.includes(required), `${tool.name} requires undescribed ${required}`);
      }
    }
  });
});
