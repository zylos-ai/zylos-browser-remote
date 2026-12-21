import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import WebSocket from "ws";
import http from "node:http";
import { start } from "../src/index.js";
import { replyCommands, parseReplyEndpoint } from "../scripts/reply-route.js";

import { fileURLToPath } from "node:url";
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const remote = path.resolve(__dirname, "..");
const coreSend =
  process.env.ZYLOS_C4_SEND ||
  path.resolve(remote, "../zylos-core/skills/comm-bridge/scripts/c4-send.js");
const pause = () => new Promise((resolve) => setTimeout(resolve, 10));
async function waitFor(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await pause();
  }
  throw new Error("Expected reply event did not arrive");
}
async function run(args, env, input = "") {
  const child = spawn(process.execPath, args, {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdin.end(input);
  const [code] = await once(child, "close");
  return { code, stdout, stderr };
}

test("C4 preserves a steering continuation when the client's final decision is superseded", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "br-steer-final-"));
  const endpoint = "aaaaaaaaaaaa";
  const next = {
    id: "r2",
    taskId: "task1",
    round: 2,
    updates: [
      {
        message: {
          id: "update1",
          role: "user",
          content: [{ type: "text", text: "Chinese videos only" }],
        },
        context: { pages: [] },
      },
    ],
    replyCommands: replyCommands(endpoint, "r2"),
  };
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true, accepted: true, next }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const skills = path.join(tmp, ".claude/skills");
  fs.mkdirSync(skills, { recursive: true });
  fs.symlinkSync(remote, path.join(skills, "browser-remote"), "dir");
  const result = await run(
    [coreSend, "browser-remote", `${endpoint}|req:r1|status:done`],
    {
      ZYLOS_DIR: tmp,
      BROWSER_REMOTE_AGENT_URL: `http://127.0.0.1:${server.address().port}`,
    },
    "Outdated answer",
  );
  assert.notEqual(result.code, 0);
  assert.match(result.stdout, /"id":"r2"/);
  assert.match(result.stdout, /Chinese videos only/);
  assert.match(result.stderr, /Continue with next.replyCommands/);
  assert.doesNotMatch(result.stdout, /Message sent via/);
});
test("final reply endpoints require an explicit request and terminal status", () => {
  const endpoint = "a".repeat(12);
  assert.deepEqual(parseReplyEndpoint(`${endpoint}|req:r-2|status:blocked`), {
    endpoint,
    id: "r-2",
    status: "blocked",
  });
  for (const value of [
    endpoint,
    `${endpoint}|req:r2`,
    `${endpoint}|req:r2|status:actions`,
    `${endpoint}|req:r2|status:done|req:r3`,
    `${endpoint}|req:$(touch x)|status:done`,
  ]) {
    assert.throws(() => parseReplyEndpoint(value));
  }
  assert.match(
    replyCommands(endpoint, "r2").done,
    /c4-send\.js browser-remote 'aaaaaaaaaaaa\|req:r2\|status:done'/,
  );
  for (const message of ["", " ", "x".repeat(8001)]) {
    const result = spawnSync(
      process.execPath,
      [
        path.join(remote, "scripts/send.js"),
        `${endpoint}|req:r2|status:done`,
        message,
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 2);
    assert.match(result.stderr, /1–8000/);
  }
});

test("actions and real C4 final replies carry owner input acknowledgements without changing decision content", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "br-input-reply-"));
  const endpoint = "aaaaaaaaaaaa.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const calls = [];
  const server = http.createServer((req, res) => {
    let input = "";
    req.on("data", (chunk) => {
      input += chunk;
    });
    req.on("end", () => {
      const call = JSON.parse(input);
      calls.push(call);
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          ok: true,
          finished: true,
          status: call.decision.kind,
        }),
      );
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const skills = path.join(tmp, ".claude/skills");
  fs.mkdirSync(skills, { recursive: true });
  fs.symlinkSync(remote, path.join(skills, "browser-remote"), "dir");
  const env = {
    ZYLOS_DIR: tmp,
    BROWSER_REMOTE_AGENT_URL: `http://127.0.0.1:${server.address().port}`,
  };
  const decision = { kind: "actions", actions: [{ method: "opaque-tool" }] };
  const action = await run(
    [
      path.join(remote, "scripts/decision.js"),
      endpoint,
      "r1",
      "--input-id",
      "u1",
    ],
    env,
    JSON.stringify(decision),
  );
  assert.equal(action.code, 0, action.stderr);
  assert.deepEqual(calls[0], { endpoint, id: "r1", inputId: "u1", decision });
  const commands = replyCommands(endpoint, "r2", "u2");
  assert.match(commands.actions, /--input-id u2$/);
  const target = commands.done.match(/'([^']+)'$/)[1];
  assert.deepEqual(parseReplyEndpoint(target), {
    endpoint,
    id: "r2",
    status: "done",
    inputId: "u2",
  });
  const final = await run(
    [coreSend, "browser-remote", target],
    env,
    "Updated final answer",
  );
  assert.equal(final.code, 0, final.stdout + final.stderr);
  assert.deepEqual(calls[1], {
    endpoint,
    id: "r2",
    inputId: "u2",
    decision: { kind: "done", text: "Updated final answer" },
  });
  for (const suffix of ["|input:", "|input:u2|input:u3", "|input:$(echo bad)"])
    assert.throws(() =>
      parseReplyEndpoint(`${endpoint}|req:r2|status:done${suffix}`),
    );
  const bad = await run(
    [
      path.join(remote, "scripts/decision.js"),
      endpoint,
      "r1",
      "--input-id",
      "u1",
      "extra",
    ],
    env,
  );
  assert.equal(bad.code, 2);
  assert.equal(calls.length, 2);
});

async function finalReplyScenario(t, useC4) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "br-final-"));
  const oldKey = process.env.BROWSER_REMOTE_KEY;
  process.env.BROWSER_REMOTE_KEY = "cd".repeat(32);
  const relay = await start({
    extPort: 0,
    agentPort: 0, agentSocket: null,
    onRequest: async () => ({ ok: true }),
  });
  const ws = new WebSocket(
    `ws://127.0.0.1:${relay.ext.server.address().port}/ext`,
    ["zylos-browser-remote.v3", `key.${process.env.BROWSER_REMOTE_KEY}`],
  );
  const frames = [],
    saved = [],
    receipts = new Map();
  let pending = "r1",
    task = "task1";
  ws.on("message", (raw) => {
    const frame = JSON.parse(raw);
    frames.push(frame);
    if (frame.type !== "req") return;
    const { id, decision } = frame.params;
    const signature = JSON.stringify(decision);
    const previous = receipts.get(id);
    const code =
      previous && previous !== signature
        ? "DECISION_CONFLICT"
        : !previous && id !== pending
          ? "STALE_DECISION"
          : null;
    if (code) {
      ws.send(
        JSON.stringify({ type: "error", id: frame.id, code, message: code }),
      );
      return;
    }
    ws.send(
      JSON.stringify({
        type: "resp",
        id: frame.id,
        result: { accepted: true, replayed: !!previous },
      }),
    );
    if (!previous) {
      receipts.set(id, signature);
      pending = null;
      saved.push(decision);
      ws.send(
        JSON.stringify({
          type: "agent-turn-end",
          taskId: task,
          status: decision.kind,
          text: decision.text,
        }),
      );
    }
  });
  t.after(() => {
    ws.terminate();
    relay.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    if (oldKey === undefined) delete process.env.BROWSER_REMOTE_KEY;
    else process.env.BROWSER_REMOTE_KEY = oldKey;
  });
  await once(ws, "open");
  ws.send(
    JSON.stringify({
      type: "hello",
      version: "fixture",
      capabilities: ["agent-loop-v1", "browser-instance-v1"],
      browserId: "12345678-1234-4567-89ab-123456789abc",
    }),
  );
  await waitFor(() => frames.some((f) => f.type === "ready"));
  const endpoint = relay.ext.connectedIds()[0];
  const env = {
    BROWSER_REMOTE_AGENT_URL: `http://127.0.0.1:${relay.agent.server.address().port}`,
    ZYLOS_DIR: tmp,
  };
  if (useC4) {
    const skills = path.join(tmp, ".claude/skills");
    fs.mkdirSync(skills, { recursive: true });
    fs.symlinkSync(remote, path.join(skills, "browser-remote"), "dir");
  }
  const send = (id, status, text) => {
    const target = `${endpoint}|req:${id}|status:${status}`;
    return useC4
      ? run([coreSend, "browser-remote", target], env, text)
      : run([path.join(remote, "scripts/send.js"), target, text], env);
  };
  const request = async () => {
    ws.send(
      JSON.stringify({
        type: "agent-request",
        id: pending,
        taskId: task,
        round: 1,
        text: "hello",
        context: "{}",
        payload: {},
      }),
    );
    await waitFor(() =>
      frames.some((f) => f.type === "agent-status" && f.requestId === pending),
    );
  };
  await request();
  const answer = "## 已完成\n\n你好！保留 $(literal)、`code` 和 \\n。";
  const result = await send("r1", "done", answer);
  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /"finished":true/);
  assert.deepEqual(saved, [{ kind: "done", text: answer }]);
  assert.equal((await send("r1", "done", answer)).code, 0);
  assert.equal(saved.length, 1, "retry must not display twice");
  const conflict = await send("r1", "done", "different");
  assert.notEqual(conflict.code, 0);
  assert.match(conflict.stdout, /DECISION_CONFLICT/);
  pending = "r2";
  task = "task2";
  await request();
  const stale = await send("r1", "done", answer);
  assert.notEqual(stale.code, 0);
  assert.match(stale.stdout, /STALE_DECISION/);
  assert.equal(saved.length, 1, "stale reply must not close the current task");
  const blocked = await send("r2", "blocked", "需要你登录");
  assert.equal(blocked.code, 0, blocked.stdout + blocked.stderr);
  assert.equal(saved[1].kind, "blocked");
  if (useC4) {
    // Read with Core's own database dependency, in a temporary ZYLOS_DIR only.
    const query = `import {getDb,close} from ${JSON.stringify(new URL("file://" + path.join(path.dirname(coreSend), "c4-db.js")).href)}; const rows=getDb().prepare("SELECT channel,endpoint_id,content FROM conversations WHERE direction='out' ORDER BY id").all(); console.log(JSON.stringify(rows)); close();`;
    const audit = await run(["--input-type=module", "-e", query], env);
    assert.equal(audit.code, 0, audit.stderr);
    const rows = JSON.parse(audit.stdout.trim());
    assert.equal(rows[0].channel, "browser-remote");
    assert.equal(rows[0].endpoint_id, `${endpoint}|req:r1|status:done`);
    assert.equal(rows[0].content, answer);
    assert.equal(
      rows.length,
      5,
      "C4 audits each send attempt, including failed/duplicate attempts",
    );
  }
}

test("send.js correlates final replies, duplicates, conflicts, stale requests and blocked status", (t) =>
  finalReplyScenario(t, false));
test(
  "real Core c4-send records final text and dispatches through the channel adapter",
  {
    skip:
      !fs.existsSync(coreSend) &&
      "Core checkout unavailable; set ZYLOS_C4_SEND",
  },
  (t) => finalReplyScenario(t, true),
);

// Core (multi-session releases) asks the component's scripts/session-group.js
// which thread owns the exact outbound address before every send, including the
// follow-up address `<keyId>.<browserId>|task:<taskId>|append`. Run with
// ZYLOS_C4_SEND pointing at such a Core to cover that query end to end.
test(
  "real Core c4-send delivers a follow-up (append) reply through the channel adapter",
  {
    skip:
      !fs.existsSync(coreSend) &&
      "Core checkout unavailable; set ZYLOS_C4_SEND",
  },
  async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "br-append-"));
    const oldKey = process.env.BROWSER_REMOTE_KEY;
    process.env.BROWSER_REMOTE_KEY = "ef".repeat(32);
    const relay = await start({
      extPort: 0,
      agentPort: 0, agentSocket: null,
      onRequest: async () => ({ ok: true }),
    });
    const ws = new WebSocket(
      `ws://127.0.0.1:${relay.ext.server.address().port}/ext`,
      ["zylos-browser-remote.v3", `key.${process.env.BROWSER_REMOTE_KEY}`],
    );
    const frames = [],
      shown = new Map();
    ws.on("message", (raw) => {
      const frame = JSON.parse(raw);
      frames.push(frame);
      if (frame.type !== "req" || frame.method !== "task.append") return;
      const { taskId, appendId, text } = frame.params;
      const existing = shown.has(appendId);
      if (!existing) shown.set(appendId, text);
      ws.send(
        JSON.stringify({
          type: "resp",
          id: frame.id,
          result: {
            taskId,
            appendId,
            status: existing ? "existing" : "appended",
            count: shown.size,
            limit: 20,
          },
        }),
      );
    });
    t.after(() => {
      ws.terminate();
      relay.close();
      fs.rmSync(tmp, { recursive: true, force: true });
      if (oldKey === undefined) delete process.env.BROWSER_REMOTE_KEY;
      else process.env.BROWSER_REMOTE_KEY = oldKey;
    });
    await once(ws, "open");
    ws.send(
      JSON.stringify({
        type: "hello",
        version: "fixture",
        capabilities: [
          "agent-loop-v1",
          "browser-instance-v1",
          "agent-task-append-v1",
        ],
        browserId: "12345678-1234-4567-89ab-123456789abc",
      }),
    );
    await waitFor(() => frames.some((f) => f.type === "ready"));
    const endpoint = relay.ext.connectedIds()[0];
    assert.match(endpoint, /\./);
    const skills = path.join(tmp, ".claude/skills");
    fs.mkdirSync(skills, { recursive: true });
    fs.symlinkSync(remote, path.join(skills, "browser-remote"), "dir");
    const env = {
      BROWSER_REMOTE_AGENT_URL: `http://127.0.0.1:${relay.agent.server.address().port}`,
      ZYLOS_DIR: tmp,
    };
    const target = `${endpoint}|task:task-1|append`;
    const text = "Follow-up: the export finished.";
    // Core's session-group query, also checked directly for Cores that predate it.
    const owner = spawnSync(
      process.execPath,
      [path.join(remote, "scripts/session-group.js"), target],
      { encoding: "utf8" },
    );
    assert.equal(owner.status, 0, owner.stderr);
    assert.equal(owner.stdout, `browser-${endpoint}\n`);
    const first = await run([coreSend, "browser-remote", target], env, text);
    assert.equal(first.code, 0, first.stdout + first.stderr);
    assert.match(first.stdout, /"status":"appended"/);
    assert.deepEqual([...shown.values()], [text]);
    const again = await run([coreSend, "browser-remote", target], env, text);
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.match(again.stdout, /"status":"existing"/);
    assert.match(again.stderr, /already saved and shown .* not shown again/);
    assert.equal(shown.size, 1, "same text is shown once");
  },
);
