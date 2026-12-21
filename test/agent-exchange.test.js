import { test, after } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataDir } from "../src/lib/config.js";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "br-exchange-attachments-"));
process.env.ZYLOS_DIR = dir;
process.env.BROWSER_REMOTE_OBS_DIR = dir;
after(() => fs.rmSync(dir, { recursive: true, force: true }));
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { AgentExchange } from "../src/lib/agent-exchange.js";
const file = {
  type: "file",
  id: "f1",
  name: "input.txt",
  mimeType: "text/plain",
  bytes: 2,
  data: "aGk=",
};
const message = (id, round = 1, taskId = "task") => ({
  endpointId: "aaaaaaaaaaaa",
  chatId: taskId,
  text: "owner request",
  request: {
    version: 2,
    id,
    taskId,
    round,
    message:
      round === 1
        ? {
            id: taskId,
            role: "user",
            content: [{ type: "text", text: "owner request" }],
          }
        : { id: taskId },
    context: { pages: [] },
    execution: { state: id },
  },
});
function setup(t) {
  const ext = new EventEmitter();
  const exchange = new AgentExchange(ext);
  t.after(() => exchange.close());
  exchange.ingest(message("r1"));
  return { ext, exchange };
}

test("one task carries three distinct recovery judgments separated by ordinary requests", async t => {
  const { ext, exchange } = setup(t);
  let current = "r1";
  let round = 1;
  const forwarded = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    const recovery = message(`recovery-${attempt}`, ++round);
    recovery.request.execution = { mode: "recovery", recovery: {
      recoveryId: `00000000-0000-4000-8000-${String(attempt).padStart(12, "0")}`,
      expiresAt: 123456 + attempt, reason: "target_closed", cause: "unknown",
    }, tools: [{ name: "recover-control" }] };
    ext.request = async (_endpoint, request) => {
      forwarded.push(request.params.id);
      exchange.ingest(recovery);
      return { accepted: true };
    };
    const pending = await exchange.respond("aaaaaaaaaaaa", current, { kind: "actions", actions: [] });
    assert.equal(pending.next.taskId, "task");
    assert.equal(pending.next.id, recovery.request.id);
    assert.deepEqual(pending.next.execution, recovery.request.execution);
    const normal = message(`after-${attempt}`, ++round);
    ext.request = async (_endpoint, request) => {
      forwarded.push(request.params.id);
      exchange.ingest(normal);
      return { accepted: true };
    };
    const resumed = await exchange.respond("aaaaaaaaaaaa", recovery.request.id, {
      kind: "actions", actions: [{ tool: "recover-control", args: { recoveryId: recovery.request.execution.recovery.recoveryId } }],
    });
    assert.equal(resumed.finished, undefined);
    assert.equal(resumed.next.id, normal.request.id);
    current = normal.request.id;
  }
  assert.deepEqual(forwarded, ["r1", "recovery-1", "after-1", "recovery-2", "after-2", "recovery-3"]);
  ext.request = async () => {
    ext.emit("agent-turn-end", { endpointId: "aaaaaaaaaaaa", taskId: "task", status: "completed" });
    return { accepted: true };
  };
  const terminal = await exchange.respond("aaaaaaaaaaaa", current, { kind: "done" });
  assert.equal(terminal.finished, true);
});

test("recovery terminal expiry releases the waiter and late or stale judgment never forwards", async t => {
  const { ext, exchange } = setup(t);
  const recovery = message("recovery", 2);
  recovery.request.execution = { mode: "recovery", recovery: {
    recoveryId: "11111111-1111-4111-8111-111111111111", expiresAt: 123456,
    reason: "target_closed", cause: "unknown" }, results: [{ outcome: "completed" }] };
  ext.request = async () => { exchange.ingest(recovery); return { accepted: true }; };
  const result = await exchange.respond("aaaaaaaaaaaa", "r1", { kind: "actions", actions: [] });
  assert.deepEqual(result.next.execution, recovery.request.execution);
  let sends = 0;
  ext.request = async () => {
    sends++;
    ext.emit("agent-turn-end", { endpointId: "aaaaaaaaaaaa", taskId: "task", status: "interrupted" });
    return { accepted: true };
  };
  const terminal = await exchange.respond("aaaaaaaaaaaa", "recovery", { kind: "actions", actions: [] });
  assert.equal(terminal.finished, true);
  assert.equal(terminal.status, "interrupted");
  const late = await exchange.respond("aaaaaaaaaaaa", "recovery", { kind: "actions", actions: [] });
  assert.equal(late.code, "RECOVERY_CLOSED");
  assert.equal((await exchange.respond("aaaaaaaaaaaa", "unrelated", { kind: "done" })).code, "STALE_DECISION");
  assert.equal(sends, 1);
});
test("a superseded final returns steering on the same task, materializes files and isolates endpoints", async (t) => {
  const { ext, exchange } = setup(t);
  const update = message("r2", 2);
  update.request.updates = [
    {
      message: {
        id: "update-1",
        role: "user",
        content: [{ type: "text", text: "Use these notes" }, file],
      },
      context: { pages: [{ tabId: 7 }] },
    },
  ];
  let forwarded = false;
  ext.request = async (endpoint) => {
    assert.equal(endpoint, "aaaaaaaaaaaa");
    if (!forwarded) {
      forwarded = true;
      exchange.ingest(update);
    }
    return { accepted: true };
  };
  const other = message("other-request");
  other.endpointId = "bbbbbbbbbbbb";
  exchange.ingest(other);
  const result = await exchange.respond("aaaaaaaaaaaa", "r1", {
    kind: "done",
    text: "Old answer",
  });
  assert.equal(result.finished, undefined);
  assert.equal(result.next.taskId, "task");
  assert.equal(result.next.updates[0].message.id, "update-1");
  const resource = result.next.updates[0].message.content[1];
  assert.equal(resource.data, undefined);
  assert.equal(fs.readFileSync(path.join(dataDir(), resource.path), "utf8"), "hi");
  assert.equal(exchange.states.get("bbbbbbbbbbbb").next.updates, undefined);
  const retry = await exchange.respond("aaaaaaaaaaaa", "r1", {
    kind: "done",
    text: "Old answer",
  });
  assert.equal(retry.replayed, true);
  ext.emit("agent-turn-end", {
    endpointId: "aaaaaaaaaaaa",
    taskId: "task",
    status: "done",
  });
  assert.equal(fs.existsSync(path.join(dataDir(), resource.path)), false);
});
test("exchange arms before acknowledgement, returns fresh state, and preserves a retry receipt", async (t) => {
  const { ext, exchange } = setup(t);
  let calls = 0;
  ext.request = async () => {
    if (++calls === 1) exchange.ingest(message("r2", 2));
    return { accepted: true };
  };
  const first = await exchange.respond("aaaaaaaaaaaa", "r1", {
    anything: true,
  });
  assert.equal(first.next.id, "r2");
  const retry = await exchange.respond("aaaaaaaaaaaa", "r1", {
    anything: true,
  });
  assert.equal(retry.replayed, true);
  assert.equal(retry.next.id, "r2");
  ext.request = async () => {
    throw Object.assign(new Error("changed decision"), {
      code: "DECISION_CONFLICT",
    });
  };
  assert.equal(
    (await exchange.respond("aaaaaaaaaaaa", "r1", { changed: true })).code,
    "DECISION_CONFLICT",
  );
});
test("invalid decisions leave the request available for correction; completion waits for client end", async (t) => {
  const { ext, exchange } = setup(t);
  ext.request = async () => {
    throw Object.assign(new Error("schema"), { code: "BAD_DECISION" });
  };
  assert.equal(
    (await exchange.respond("aaaaaaaaaaaa", "r1", {})).code,
    "BAD_DECISION",
  );
  ext.request = async () => {
    ext.emit("agent-turn-end", {
      endpointId: "aaaaaaaaaaaa",
      taskId: "task",
      status: "done",
    });
  };
  assert.deepEqual(
    await exchange.respond("aaaaaaaaaaaa", "r1", { final: true }),
    { ok: true, accepted: true, finished: true, status: "done" },
  );
});
test("disconnect releases a blocked decision and no old receipt survives the connection", async (t) => {
  const { ext, exchange } = setup(t);
  ext.request = async () => ({ accepted: true });
  const pending = exchange.respond("aaaaaaaaaaaa", "r1", {});
  assert.equal(
    (await exchange.respond("aaaaaaaaaaaa", "r1", {})).code,
    "DECISION_BUSY",
  );
  ext.emit("disconnected", "aaaaaaaaaaaa");
  assert.equal((await pending).code, "EXT_OFFLINE");
  assert.equal(
    (await exchange.respond("aaaaaaaaaaaa", "r1", {})).code,
    "STALE_DECISION",
  );
});
test("a stopped task returns its terminal status and cannot leak the next task state", async (t) => {
  const { ext, exchange } = setup(t);
  ext.request = async () => ({ accepted: true });
  const pending = exchange.respond("aaaaaaaaaaaa", "r1", {});
  ext.emit("agent-turn-end", {
    endpointId: "aaaaaaaaaaaa",
    taskId: "task",
    status: "stopped",
  });
  assert.equal((await pending).status, "stopped");
  assert.equal(exchange.ingest(message("new", 1, "new-task")), false);
});

for (const outcome of ["next", "stopped", "disconnect", "replace", "shutdown"])
  test(`long-running decisions keep waiting (below the execution deadline) and release on ${outcome}`, async (t) => {
    const { ext, exchange } = setup(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let calls = 0;
    ext.request = async () => {
      calls++;
      return { accepted: true };
    };
    let settled = false;
    const pending = exchange
      .respond("aaaaaaaaaaaa", "r1", {})
      .then((result) => {
        settled = true;
        return result;
      });
    t.mock.timers.tick(179_000); // just under the default execution deadline
    await new Promise(setImmediate);
    assert.equal(settled, false);
    assert.equal(calls, 1);
    assert.equal(
      (await exchange.respond("aaaaaaaaaaaa", "r1", {})).code,
      "DECISION_BUSY",
    );
    if (outcome === "next") exchange.ingest(message("r2", 2));
    else if (outcome === "stopped")
      ext.emit("agent-turn-end", {
        endpointId: "aaaaaaaaaaaa",
        taskId: "task",
        status: "stopped",
      });
    else if (outcome === "disconnect") ext.emit("disconnected", "aaaaaaaaaaaa");
    else if (outcome === "replace")
      exchange.ingest(message("new", 1, "new-task"));
    else exchange.close();
    const result = await pending;
    if (outcome === "next") assert.equal(result.next.id, "r2");
    else if (outcome === "stopped") assert.equal(result.status, "stopped");
    else
      assert.equal(
        result.code,
        outcome === "replace" ? "STALE_DECISION" : "EXT_OFFLINE",
      );
    assert.equal(calls, 1);
  });

for (const status of ["done", "blocked", "stopped", "interrupted"])
  test(`${status} releases every round's files but preserves another browser's task`, async (t) => {
    const { ext, exchange } = setup(t);
    const initial = exchange.attachmentsFor(message("r1")).materialize(file);
    const otherMessage = { ...message("other"), endpointId: "bbbbbbbbbbbb" };
    exchange.ingest(otherMessage);
    const other = exchange.attachmentsFor(otherMessage).materialize(file);
    ext.request = async () => {
      const next = message("r2", 2);
      next.request.execution = { screenshot: file };
      exchange.ingest(next);
    };
    const response = await exchange.respond("aaaaaaaaaaaa", "r1", {});
    const second = response.next.execution.screenshot;
    assert.ok(fs.existsSync(path.join(dataDir(), initial.path)) && fs.existsSync(path.join(dataDir(), second.path)));
    // A stale end event must not delete another task's files.
    ext.emit("agent-turn-end", {
      endpointId: "aaaaaaaaaaaa",
      taskId: "old-task",
      status,
    });
    assert.equal(fs.existsSync(path.join(dataDir(), initial.path)), true);
    ext.emit("agent-turn-end", {
      endpointId: "aaaaaaaaaaaa",
      taskId: "task",
      status,
    });
    assert.equal(fs.existsSync(path.join(dataDir(), initial.path)), false);
    assert.equal(fs.existsSync(path.join(dataDir(), second.path)), false);
    assert.equal(fs.existsSync(path.join(dataDir(), other.path)), true);
    ext.request = async () => ({ accepted: true });
    const retry = await exchange.respond("aaaaaaaaaaaa", "r1", {});
    assert.equal(
      retry.finished,
      true,
      "terminal retries cannot return deleted image paths",
    );
    assert.equal(retry.next, undefined);
  });

for (const action of ["disconnect", "replace", "shutdown"])
  test(`${action} cleans up files and prevents a pending intake from recreating them`, (t) => {
    const { ext, exchange } = setup(t);
    const scope = exchange.attachmentsFor(message("r1"));
    const saved = scope.materialize(file);
    if (action === "disconnect") ext.emit("disconnected", "aaaaaaaaaaaa");
    else if (action === "replace")
      exchange.ingest(message("new", 1, "new-task"));
    else exchange.close();
    assert.equal(fs.existsSync(path.join(dataDir(), saved.path)), false);
    assert.throws(() => scope.materialize(file), /task has ended/);
  });

test("a caller that leaves releases the decision, cancels it, and a retry gets the late result", async (t) => {
  const { ext, exchange } = setup(t);
  const sent = [];
  ext.request = async (_endpoint, request) => { sent.push(request.method); return { accepted: true }; };
  const first = exchange.respond("aaaaaaaaaaaa", "r1", { kind: "actions" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(exchange.abandon("aaaaaaaaaaaa", "r1"));
  assert.deepEqual(sent, ["agent-decision", "agent-cancel"]);
  exchange.ingest(message("r2", 2)); // late result after the caller left
  const retry = await exchange.respond("aaaaaaaaaaaa", "r1", { kind: "actions" });
  assert.equal(retry.replayed, true);
  assert.equal(retry.next.id, "r2");
  void first;
});

test("done/blocked on a still-executing request is forwarded instead of DECISION_BUSY", async (t) => {
  const { ext, exchange } = setup(t);
  ext.request = async () => ({ accepted: true });
  const stuck = exchange.respond("aaaaaaaaaaaa", "r1", { kind: "actions" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await exchange.respond("aaaaaaaaaaaa", "r1", { kind: "actions" })).code, "DECISION_BUSY");
  const blocked = exchange.respond("aaaaaaaaaaaa", "r1", { kind: "blocked", text: "stuck" });
  await new Promise((resolve) => setImmediate(resolve));
  ext.emit("agent-turn-end", { endpointId: "aaaaaaaaaaaa", taskId: "task", status: "blocked" });
  assert.equal((await stuck).code, "DECISION_SUPERSEDED");
  assert.equal((await blocked).finished, true);
});

test("done/blocked sends no agent-cancel, so an extension that moves on after cancel still receives the final decision", async (t) => {
  const { ext, exchange } = setup(t);
  const sent = [];
  ext.request = async (_endpoint, request) => {
    sent.push(request.method);
    // Like extension #25: a cancel abandons the step and issues a new request.
    if (request.method === "agent-cancel") exchange.ingest(message("r2", 2));
    if (request.params.decision?.kind === "done") ext.emit("agent-turn-end", { endpointId: "aaaaaaaaaaaa", taskId: "task", status: "done" });
    return { accepted: true };
  };
  const stuck = exchange.respond("aaaaaaaaaaaa", "r1", { kind: "actions" });
  await new Promise((resolve) => setImmediate(resolve));
  const done = await exchange.respond("aaaaaaaaaaaa", "r1", { kind: "done", text: "ok" });
  assert.equal(done.finished, true);
  assert.equal((await stuck).code, "DECISION_SUPERSEDED");
  assert.deepEqual(sent, ["agent-decision", "agent-decision"]);
});

test("done/blocked for another request never supersedes the executing one", async (t) => {
  const { ext, exchange } = setup(t);
  let calls = 0;
  ext.request = async () => { if (++calls === 1) exchange.ingest(message("r2", 2)); return { accepted: true }; };
  assert.equal((await exchange.respond("aaaaaaaaaaaa", "r1", { kind: "actions" })).next.id, "r2");
  const executing = exchange.respond("aaaaaaaaaaaa", "r2", { kind: "actions" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await exchange.respond("aaaaaaaaaaaa", "r1", { kind: "done", text: "old" })).code, "DECISION_BUSY");
  exchange.ingest(message("r3", 3));
  assert.equal((await executing).next.id, "r3");
});

test("a late acknowledgement failure of an abandoned call never resolves a retry's waiter", { timeout: 5000 }, async (t) => {
  const { ext, exchange } = setup(t);
  let failFirst;
  let calls = 0;
  ext.request = (_endpoint, request) => {
    if (request.method === "agent-cancel") return Promise.resolve({});
    if (++calls === 1) return new Promise((_, reject) => { failFirst = reject; });
    return Promise.resolve({ accepted: true, replayed: true });
  };
  const first = exchange.respond("aaaaaaaaaaaa", "r1", { kind: "actions" });
  await new Promise((resolve) => setImmediate(resolve));
  exchange.abandon("aaaaaaaaaaaa", "r1");
  let retrySettled = false;
  const retry = exchange.respond("aaaaaaaaaaaa", "r1", { kind: "actions" }).then((value) => { retrySettled = true; return value; });
  await new Promise((resolve) => setImmediate(resolve));
  failFirst(Object.assign(new Error("ack lost"), { code: "EXT_TIMEOUT" }));
  void first; // its caller already left
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(retrySettled, false);
  exchange.ingest(message("r2", 2));
  assert.equal((await retry).next.id, "r2");
});

test("done for an ID whose caller was killed waits for the end instead of replaying the old receipt", { timeout: 5000 }, async (t) => {
  const { ext, exchange } = setup(t);
  ext.request = async (_endpoint, request) => {
    // Like extension #25: cancel issues a new request; a done for the
    // cancelled ID is accepted and the turn ends after the acknowledgement.
    if (request.method === "agent-cancel") exchange.ingest(message("r2", 2));
    if (request.params.decision?.kind === "done")
      setImmediate(() => ext.emit("agent-turn-end", { endpointId: "aaaaaaaaaaaa", taskId: "task", status: "done" }));
    return { accepted: true };
  };
  void exchange.respond("aaaaaaaaaaaa", "r1", { kind: "actions" });
  await new Promise((resolve) => setImmediate(resolve));
  exchange.abandon("aaaaaaaaaaaa", "r1"); // decision.js killed
  await new Promise((resolve) => setImmediate(resolve));
  const done = await exchange.respond("aaaaaaaaaaaa", "r1", { kind: "done", text: "final" });
  assert.equal(done.finished, true);
  assert.equal(done.replayed, undefined);
});

test("a retry the extension calls identical replays even when its key order differs", { timeout: 5000 }, async (t) => {
  const { ext, exchange } = setup(t);
  let calls = 0;
  ext.request = async () => {
    if (++calls === 1) { exchange.ingest(message("r2", 2)); return { accepted: true }; }
    return { accepted: true, replayed: true };
  };
  assert.equal((await exchange.respond("aaaaaaaaaaaa", "r1", { kind: "done", text: "x" })).next.id, "r2");
  const retry = await exchange.respond("aaaaaaaaaaaa", "r1", { text: "x", kind: "done" });
  assert.equal(retry.replayed, true);
  assert.equal(retry.next.id, "r2");
});
