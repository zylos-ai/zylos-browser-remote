import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { AgentLane } from "../src/lib/agent-lane.js";
import { agentSocketPath } from "../src/lib/agent-socket.js";
import { createClient } from "../scripts/relay-client.js";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "br-socket-"));
  const previous = { ...process.env };
  process.env.ZYLOS_DIR = root;
  delete process.env.BROWSER_REMOTE_AGENT_URL;
  t.after(() => {
    for (const name of ["ZYLOS_DIR", "BROWSER_REMOTE_AGENT_URL", "BROWSER_REMOTE_AGENT_PORT"]) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  });
  const lanes = [];
  t.after(() => {
    for (const relay of lanes) relay.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { file: agentSocketPath(), lanes };
}

function lane(lanes, endpoint, socketPath) {
  const relay = new AgentLane({ extLane: { status: () => [endpoint] }, port: 0, socketPath });
  lanes.push(relay);
  return relay;
}

test("agent client chooses explicit URL, then the Unix socket, then loopback", { timeout: 5000 }, async (t) => {
  const { file, lanes } = fixture(t);
  const tcp = lane(lanes, "tcp");
  await tcp.listen();
  process.env.BROWSER_REMOTE_AGENT_PORT = String(tcp.server.address().port);
  const client = createClient();
  assert.deepEqual((await client.status()).body.extensions, ["tcp"]);

  const socket = lane(lanes, "socket", file);
  await socket.listen();
  assert.deepEqual((await client.status()).body.extensions, ["socket"]);

  process.env.BROWSER_REMOTE_AGENT_URL = `http://127.0.0.1:${tcp.server.address().port}`;
  assert.deepEqual((await client.status()).body.extensions, ["tcp"]);
  process.env.BROWSER_REMOTE_AGENT_URL = "http://192.0.2.1:3803";
  await assert.rejects(client.status(), /non-loopback/);
});

test("agent accepts stale socket recovery and rejects a live second listener", { timeout: 6000 }, async (t) => {
  const { file, lanes } = fixture(t);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
  const child = spawn(process.execPath, ["--input-type=module", "-e",
    'import net from "node:net"; net.createServer().listen(process.argv[1], () => console.log("ready"));',
    file], { stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  await Promise.race([
    once(child.stdout, "data"),
    exited.then(() => { throw new Error("stale socket fixture exited before listening"); }),
  ]);
  child.kill("SIGKILL");
  assert.deepEqual(await exited, [null, "SIGKILL"]);
  assert.equal(fs.lstatSync(file).isSocket(), true);

  const relay = lane(lanes, "active", file);
  await relay.listen();
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  const active = fs.lstatSync(file);
  assert.equal(active.mode & 0o777, 0o600);

  const duplicate = lane(lanes, "duplicate", file);
  await assert.rejects(duplicate.listen(), /already in use/);
  assert.equal(fs.lstatSync(file).ino, active.ino);
  assert.deepEqual((await createClient().status()).body.extensions, ["active"]);

  const closed = once(relay.socketServer, "close");
  relay.close();
  await closed;
  assert.equal(fs.existsSync(file), false);
});

test("an overlong agent socket path leaves the loopback listener available", async (t) => {
  const { lanes } = fixture(t);
  process.env.ZYLOS_DIR = path.join(process.env.ZYLOS_DIR, "多".repeat(40));
  const impossiblePath = agentSocketPath();
  const relay = lane(lanes, "tcp", impossiblePath);
  const logs = [];
  relay.log = (text) => logs.push(text);
  await relay.listen();
  process.env.BROWSER_REMOTE_AGENT_PORT = String(relay.server.address().port);
  assert.deepEqual((await createClient().status()).body.extensions, ["tcp"]);
  assert.ok(logs.some((line) => line.includes(impossiblePath)));
  assert.equal(fs.existsSync(path.dirname(impossiblePath)), false);
});
