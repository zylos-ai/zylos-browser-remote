import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataDir } from "../src/lib/config.js";
import { once } from "node:events";
import { spawn } from "node:child_process";
import WebSocket from "ws";
import { fileURLToPath } from "node:url";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "br-loop-"));
process.env.ZYLOS_DIR = tmp;
process.env.BROWSER_REMOTE_OBS_DIR = path.join(tmp, "images");
process.env.BROWSER_REMOTE_KEY = "ef".repeat(32);
process.env.ZYLOS_C4_RECEIVE = path.join(tmp, "c4.js");
const output = path.join(tmp, "requests.jsonl");
const fileBytes = Buffer.from("Attachment content for the Agent");
const file = {
  type: "file",
  id: "file-1",
  name: "notes.txt",
  mimeType: "text/plain",
  bytes: fileBytes.length,
  data: fileBytes.toString("base64"),
};
fs.writeFileSync(
  process.env.ZYLOS_C4_RECEIVE,
  `const fs=require('fs');const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(output)},JSON.stringify(a)+'\\n');console.log(JSON.stringify({ok:true,action:'queued',id:1}));`,
);
import { start } from "../src/index.js";
const waitFor = async (predicate) => {
  for (let i = 0; i < 200; i++) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Expected transport event did not arrive");
};

test("opaque decision contract travels through C4, attachments stay on Agent host, and responses use a correlated CLI", async (t) => {
  const relay = await start({ extPort: 0, agentPort: 0, agentSocket: null, monitor: true });
  const ws = new WebSocket(
    `ws://127.0.0.1:${relay.ext.server.address().port}/ext`,
    ["zylos-browser-remote.v3", `key.${process.env.BROWSER_REMOTE_KEY}`],
  );
  const frames = [],
    calls = [];
  ws.on("message", (raw) => {
    const frame = JSON.parse(raw);
    frames.push(frame);
    if (frame.type === "req") {
      calls.push(frame);
      ws.send(
        JSON.stringify({
          type: "resp",
          id: frame.id,
          result: { accepted: true },
        }),
      );
      ws.send(
        JSON.stringify({
          type: "agent-request",
          version: 2,
          id: "request-2",
          taskId: "turn-1",
          round: 2,
          message: { id: "turn-1" },
          context: { pages: [] },
          execution: {
            state: "actual next observation",
            observation: { file },
          },
        }),
      );
    }
  });
  t.after(() => {
    ws.terminate();
    relay.close();
    fs.rmSync(tmp, { recursive: true, force: true });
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
  assert.ok(
    (
      await waitFor(() => frames.find((frame) => frame.type === "ready"))
    ).capabilities.includes("agent-loop-v1"),
  );
  const image = Buffer.from("89504e470d0a1a0a" + "00".repeat(64), "hex");
  const request = {
    type: "agent-request",
    version: 2,
    id: "request-1",
    taskId: "turn-1",
    round: 1,
    message: {
      id: "turn-1",
      role: "user",
      content: [
        { type: "text", text: "Read my page $(literal)" },
        file,
        {
          type: "quote",
          id: "quote-1",
          text: "Selected passage",
          source: { contextId: "turn-1" },
        },
      ],
    },
    context: {
      pages: [
        { type: "current-page", status: "excerpt", text: "PAGE_BODY_ONCE" },
      ],
    },
    execution: {
      instructions: "Fixture contract only",
      unknownFutureTool: {
        nested: { mimeType: "image/png", data: image.toString("base64") },
      },
    },
  };
  ws.send(JSON.stringify(request));
  assert.equal(
    (
      await waitFor(() =>
        frames.find((frame) => frame.requestId === request.id),
      )
    ).state,
    "queued",
  );
  const args = JSON.parse(fs.readFileSync(output, "utf8").trim());
  const content = args[args.indexOf("--content") + 1];
  assert.ok(
    content.startsWith(
      `<current-message>\n[Browser] [Extension decision request ${relay.ext.connectedIds()[0]}/request-1`,
    ),
  );
  assert.ok(content.includes("scripts/decision.js"));
  assert.ok(content.includes("c4-send.js browser-remote"));
  assert.ok(content.includes("|req:request-1|status:done"));
  assert.ok(
    args.includes("--no-reply"),
    "C4 must not append a reply route tied to the first round instead of the current request",
  );
  assert.ok(content.includes("$(literal)"));
  assert.ok(!content.includes(image.toString("base64")));
  assert.ok(!content.includes(file.data));
  const envelope = JSON.parse(content.split("Extension request:\n")[1].split("\n")[0]);
  assert.equal(envelope.version, 2);
  assert.equal(envelope.payload, undefined);
  assert.equal(envelope.text, undefined);
  assert.equal(content.split("PAGE_BODY_ONCE").length, 2);
  assert.equal(content.split("Read my page $(literal)").length, 2);
  const attachment = envelope.execution.unknownFutureTool.nested;
  const suffix = content.slice(content.lastIndexOf("</current-message>") + "</current-message>".length);
  const markers = suffix.split(/((?:^|\s)---- (?:file|image):[ \t]+)/);
  assert.equal(markers.length, 5);
  assert.match(markers[1], /---- file:/);
  assert.equal(markers[2].trimEnd(), path.join(dataDir(), envelope.message.content[1].path));
  assert.match(markers[3], /---- image:/);
  assert.equal(markers[4].trimEnd(), path.join(dataDir(), attachment.path));
  assert.deepEqual(
    fs.readFileSync(path.join(dataDir(), envelope.message.content[1].path)),
    fileBytes,
  );
  assert.equal(envelope.message.content[1].fileReadRequired, true);
  assert.equal(envelope.message.content[2].text, "Selected passage");
  assert.equal(attachment.imageReadRequired, true);
  assert.equal(attachment.data, undefined);
  assert.deepEqual(fs.readFileSync(path.join(dataDir(), attachment.path)), image);
  assert.equal(
    path.dirname(attachment.path),
    "media",
  );
  ws.send(JSON.stringify(request));
  const endpoint = relay.ext.connectedIds()[0];
  const base = `http://127.0.0.1:${relay.agent.server.address().port}`;
  const oldReply = await fetch(base + "/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ endpoint, text: "old route" }),
  });
  assert.equal(oldReply.status, 404);
  const decision = {
    kind: "a-future-extension-format",
    payload: { anything: [1, 2] },
  };
  const child = spawn(
    process.execPath,
    [path.resolve(__dirname, "../scripts/decision.js"), endpoint, request.id],
    {
      env: { ...process.env, BROWSER_REMOTE_AGENT_URL: base },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let stdout = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stdin.end(JSON.stringify(decision));
  const [code] = await once(child, "close");
  assert.equal(code, 0, stdout);
  assert.equal(JSON.parse(stdout).accepted, true);
  assert.equal(JSON.parse(stdout).next.id, "request-2");
  assert.ok(!stdout.includes(file.data));
  assert.deepEqual(
    fs.readFileSync(JSON.parse(stdout).next.execution.observation.file.path),
    fileBytes,
  );
  assert.ok(
    JSON.parse(stdout).next.replyCommands.done.includes(
      "|req:request-2|status:done",
    ),
  );
  assert.ok(
    JSON.parse(stdout).next.replyCommands.blocked.includes(
      "|req:request-2|status:blocked",
    ),
  );
  assert.equal(
    JSON.parse(stdout).next.execution.state,
    "actual next observation",
  );
  assert.equal(calls[0].method, "agent-decision");
  assert.deepEqual(calls[0].params, { id: request.id, decision });
  assert.equal(
    fs.readFileSync(output, "utf8").trim().split("\n").length,
    1,
    "duplicate request must not enqueue again",
  );
  ws.send(
    JSON.stringify({
      type: "agent-turn-end",
      taskId: "turn-1",
      status: "done",
      text: "Saved final reply",
    }),
  );
  await waitFor(() => relay.monitor.runs[0].status === "delivered");
  for (const file of [
    path.join(dataDir(), envelope.message.content[1].path),
    path.join(dataDir(), attachment.path),
    JSON.parse(stdout).next.execution.observation.file.path,
  ])
    assert.equal(
      fs.existsSync(file),
      false,
      "completed task releases all attachment files",
    );
  assert.equal(
    relay.monitor.runs[0].steps.filter((step) => step.kind === "command")
      .length,
    0,
  );
});
