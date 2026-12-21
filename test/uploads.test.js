import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataDir } from "../src/lib/config.js";
import { mediaDir } from "../src/lib/media.js";
import crypto from "node:crypto";
import { once } from "node:events";
import WebSocket from "ws";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "br-uploads-"));
process.env.ZYLOS_DIR = dir;
process.env.BROWSER_REMOTE_OBS_DIR = dir;
process.env.BROWSER_REMOTE_MAX_UPLOAD_BYTES = String(12 * 1024 * 1024);
const { UploadStore, uploads, UPLOAD_CAPABILITY } = await import("../scripts/uploads.js");
const { materializeAttachments, AttachmentScope } = await import("../scripts/attachments.js");
const { ExtLane, SUBPROTOCOL, LEGACY_SUBPROTOCOL } = await import("../src/lib/ext-lane.js");
const { digest, keyIdOf } = await import("../src/lib/keys.js");
after(() => {
  uploads.clear();
  fs.rmSync(dir, { recursive: true, force: true });
});

const task = { endpointId: "e1", taskId: "t1" };
const owned = () => ({ endpointId: "e1", agentTurn: "t1" });
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const files = () => fs.readdirSync(mediaDir()).filter((n) => n.startsWith("upload-"));
const meta = { ref: "r1", name: "big report.bin", mimeType: "application/octet-stream" };

function send(store, owner, bytes, size = bytes.length, chunk = 1024 * 1024) {
  const { uploadId } = store.start(owner, { ...meta, size });
  for (let seq = 0, at = 0; at < bytes.length; seq++, at += chunk)
    store.chunk(owner, { uploadId, seq, data: bytes.subarray(at, at + chunk).toString("base64") });
  return { uploadId, done: store.end(owner, { uploadId, bytes: bytes.length, sha256: sha(bytes) }) };
}

test("a verified upload is claimed into the task scope and cleaned with it", () => {
  const owner = owned();
  const bytes = crypto.randomBytes(3 * 1024 * 1024 + 17);
  const { uploadId, done } = send(uploads, owner, bytes);
  assert.equal(done.bytes, bytes.length);
  const scope = new AttachmentScope(task);
  const ref = { type: "file", id: "f1", name: meta.name, mimeType: meta.mimeType, bytes: bytes.length, uploadId, sha256: sha(bytes) };
  const out = materializeAttachments({ results: [{ result: { downloaded: true, file: ref } }] }, scope);
  const file = out.results[0].result.file;
  assert.equal(file.fileReadRequired, true);
  assert.equal(file.uploadId, undefined);
  assert.equal(file.sha256, sha(bytes));
  assert.match(path.basename(file.path), /^download-.*\.bin$/);
  assert.deepEqual(fs.readFileSync(path.join(dataDir(), file.path)), bytes);
  assert.deepEqual(files(), []);
  // A token is single use.
  assert.throws(() => materializeAttachments({ file: ref }, scope));
  scope.close();
  assert.equal(fs.existsSync(path.join(dataDir(), file.path)), false);
});

test("claims require the declared metadata, a matching hash and a relay token", () => {
  const owner = owned();
  const bytes = crypto.randomBytes(1000);
  const { uploadId } = send(uploads, owner, bytes);
  const ref = { type: "file", id: "f1", name: meta.name, mimeType: meta.mimeType, bytes: 1000, uploadId, sha256: sha(bytes) };
  for (const bad of [{ name: "other.bin" }, { bytes: 999 }, { sha256: "0".repeat(64) }, { uploadId: "../../etc/passwd" }, { path: "/tmp/x" }, { mimeType: "image/png" }])
    assert.throws(() => materializeAttachments({ file: { ...ref, ...bad } }));
  assert.equal(files().length, 1, "failed claims leave the upload claimable");
  materializeAttachments({ file: ref }, new AttachmentScope(task)).file;
  assert.deepEqual(files(), []);
});

test("size, hash, order, ownership and limit violations discard the temp file", () => {
  const store = new UploadStore();
  const owner = owned();
  const b64 = Buffer.from("abc").toString("base64");
  let id = store.start(owner, meta).uploadId;
  assert.throws(() => store.chunk(owner, { uploadId: id, seq: 1, data: b64 }), { code: "UPLOAD_BAD_CHUNK" });
  assert.deepEqual(files(), []);
  id = store.start(owner, meta).uploadId;
  assert.throws(() => store.chunk({}, { uploadId: id, seq: 0, data: b64 }), { code: "UPLOAD_NOT_FOUND" });
  store.chunk(owner, { uploadId: id, seq: 0, data: b64 });
  assert.throws(() => store.end(owner, { uploadId: id, bytes: 3, sha256: sha(Buffer.from("abd")) }), { code: "UPLOAD_HASH_MISMATCH" });
  id = store.start(owner, { ...meta, size: 2 }).uploadId;
  assert.throws(() => store.chunk(owner, { uploadId: id, seq: 0, data: b64 }), { code: "UPLOAD_TOO_LARGE" });
  assert.throws(() => store.start(owner, { ...meta, size: 13 * 1024 * 1024 }), { code: "UPLOAD_TOO_LARGE" });
  assert.throws(() => store.start(owner, { ...meta, name: "../x" }), { code: "UPLOAD_BAD_REQUEST" });
  // Running total enforced without a declared size.
  id = store.start(owner, meta).uploadId;
  const mib = crypto.randomBytes(1024 * 1024).toString("base64");
  assert.throws(() => { for (let seq = 0; seq < 20; seq++) store.chunk(owner, { uploadId: id, seq, data: mib }); }, { code: "UPLOAD_TOO_LARGE" });
  assert.deepEqual(files(), []);
  assert.equal(store.size, 0);
});

test("only the uploading endpoint's own task can claim an upload; none outside a task", () => {
  const store = new UploadStore();
  assert.throws(() => store.start({ endpointId: "e1", agentTurn: null }, meta), { code: "UPLOAD_NO_TASK" });
  const bytes = crypto.randomBytes(512);
  const { uploadId } = send(store, owned(), bytes);
  const ref = { uploadId, name: meta.name, mimeType: meta.mimeType, bytes: bytes.length, sha256: sha(bytes) };
  for (const scope of [undefined, {}, { endpointId: "e2", taskId: "t1" }, { endpointId: "e1", taskId: "t2" }])
    assert.throws(() => store.claim(ref, scope), { code: "UPLOAD_NOT_FOUND" });
  assert.equal(store.claim(ref, task).token, uploadId);
  store.clear();
});

test("disconnect drops unfinished uploads; abort is owner-scoped", () => {
  const store = new UploadStore();
  const a = owned(), b = owned();
  const one = store.start(a, meta).uploadId;
  store.start(a, { ...meta, ref: "r2" });
  assert.throws(() => store.start(a, { ...meta, ref: "r3" }), { code: "UPLOAD_BUSY" });
  store.abort(b, { uploadId: one });
  assert.equal(store.size, 2);
  store.abort(a, { uploadId: one });
  assert.equal(store.size, 1);
  store.disconnected(a);
  assert.equal(store.size, 0);
  assert.deepEqual(files(), []);
});

test("abort discards a completed, unclaimed upload at once; only its owner can", () => {
  const store = new UploadStore();
  const a = owned(), b = owned();
  const bytes = crypto.randomBytes(2048);
  const { uploadId } = send(store, a, bytes);
  assert.equal(files().length, 1);
  store.abort(b, { uploadId });
  assert.equal(files().length, 1);
  store.abort(a, { uploadId });
  assert.equal(store.size, 0);
  assert.deepEqual(files(), []);
  assert.throws(() => store.claim({ uploadId, name: meta.name, mimeType: meta.mimeType, bytes: bytes.length, sha256: sha(bytes) }), { code: "UPLOAD_NOT_FOUND" });
});

test("declared sizes of in-progress uploads reserve store capacity; claimed downloads still count", () => {
  const store = new UploadStore();
  const mib = 1024 * 1024;
  process.env.BROWSER_REMOTE_UPLOAD_STORE_BYTES = String(20 * mib);
  try {
    // Two concurrent 12 MiB uploads would overrun a 20 MiB store: the second is refused up front.
    store.start(owned(), { ...meta, size: 12 * mib });
    assert.throws(() => store.start(owned(), { ...meta, ref: "r2", size: 12 * mib }), { code: "UPLOAD_STORAGE_FULL" });
    store.clear();
    // A claimed download leaves the upload store's budget only when its task deletes it.
    const bytes = crypto.randomBytes(9 * mib);
    const { uploadId } = send(uploads, owned(), bytes);
    const scope = new AttachmentScope(task);
    const out = materializeAttachments({ file: { type: "file", id: "f", name: meta.name, mimeType: meta.mimeType, bytes: bytes.length, uploadId, sha256: sha(bytes) } }, scope);
    assert.match(path.basename(out.file.path), /^download-/);
    assert.throws(() => store.start(owned(), { ...meta, size: 12 * mib }), { code: "UPLOAD_STORAGE_FULL" });
    scope.close();
    store.start(owned(), { ...meta, size: 12 * mib });
  } finally {
    delete process.env.BROWSER_REMOTE_UPLOAD_STORE_BYTES;
    store.clear();
  }
});

test("uploads without a declared size cannot overrun the store", () => {
  const store = new UploadStore();
  const mib = 1024 * 1024;
  const chunkMiB = crypto.randomBytes(mib).toString("base64");
  const fill = (owner, id, n) => { for (let seq = 0; seq < n; seq++) store.chunk(owner, { uploadId: id, seq, data: chunkMiB }); };
  process.env.BROWSER_REMOTE_UPLOAD_STORE_BYTES = String(20 * mib);
  try {
    // One reserves 12 MiB; an undeclared one may then write only up to the remaining ~8 MiB.
    store.start(owned(), { ...meta, size: 12 * mib });
    let a = owned(), id = store.start(a, { ...meta, ref: "r2" }).uploadId;
    fill(a, id, 7);
    assert.throws(() => { for (let seq = 7; seq < 12; seq++) store.chunk(a, { uploadId: id, seq, data: chunkMiB }); }, { code: "UPLOAD_STORAGE_FULL" });
    store.clear();
    assert.deepEqual(files(), []);
    // Two undeclared uploads of 11 MiB each: the second is refused before 20 MiB is exceeded.
    const b = owned(), c = owned();
    const one = store.start(b, meta).uploadId, two = store.start(c, { ...meta, ref: "r3" }).uploadId;
    fill(b, one, 11);
    assert.throws(() => fill(c, two, 11), { code: "UPLOAD_STORAGE_FULL" });
    assert.equal(files().length, 1, "the refused upload's temp file is deleted");
    const used = files().reduce((n, f) => n + fs.statSync(path.join(mediaDir(), f)).size, 0);
    assert.ok(used <= 20 * mib);
  } finally {
    delete process.env.BROWSER_REMOTE_UPLOAD_STORE_BYTES;
    store.clear();
  }
});

test("ending a task deletes its unclaimed uploads at once, and only its own", () => {
  const store = new UploadStore();
  const bytes = crypto.randomBytes(256);
  const mine = send(store, owned(), bytes).uploadId;
  const other = send(store, { endpointId: "e1", agentTurn: "t2" }, bytes).uploadId;
  store.start(owned(), { ...meta, ref: "r9" }); // still receiving
  assert.equal(files().length, 3);
  store.taskEnded("e1", "t1");
  assert.equal(files().length, 1);
  assert.equal(store.size, 1);
  const ref = { name: meta.name, mimeType: meta.mimeType, bytes: bytes.length, sha256: sha(bytes) };
  assert.throws(() => store.claim({ ...ref, uploadId: mine }, task), { code: "UPLOAD_NOT_FOUND" });
  assert.equal(store.claim({ ...ref, uploadId: other }, { endpointId: "e1", taskId: "t2" }).token, other);
  store.clear();
});

test("agent-turn-end on the lane deletes the task's completed, unclaimed upload", async (t) => {
  const { ext, ws, next } = await connect(t);
  const conn = [...ext.conns.values()][0];
  conn.agentTurn = "t1";
  ws.send(JSON.stringify({ type: "upload-start", ...meta }));
  const { uploadId } = await next((f) => f.type === "upload-ack");
  const bytes = Buffer.from("hello");
  ws.send(JSON.stringify({ type: "upload-chunk", uploadId, seq: 0, data: bytes.toString("base64") }));
  await next((f) => f.type === "upload-ack");
  ws.send(JSON.stringify({ type: "upload-end", uploadId, bytes: bytes.length, sha256: sha(bytes) }));
  assert.equal((await next((f) => f.type === "upload-ack")).state, "complete");
  assert.equal(files().length, 1);
  const ended = once(ext, "agent-turn-end");
  ws.send(JSON.stringify({ type: "agent-turn-end", taskId: "t1", status: "done" }));
  await ended;
  assert.deepEqual(files(), []);
  ext.close();
});

async function connect(t, protocol = SUBPROTOCOL) {
  const key = "ef".repeat(32);
  const browser = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const ext = new ExtLane({ loadKeys: () => ({ [keyIdOf(key)]: { sha256: digest(key) } }) });
  await ext.listen(0, "127.0.0.1");
  const ws = new WebSocket(`ws://127.0.0.1:${ext.server.address().port}/ext`, [protocol, `key.${key}`]);
  t.after(() => { ws.close(); ext.close(); });
  await once(ws, "open");
  const frames = [];
  const waiters = [];
  ws.on("message", (raw) => {
    frames.push(JSON.parse(raw));
    for (const w of waiters.splice(0)) w();
  });
  const next = async (pred) => {
    for (;;) {
      const i = frames.findIndex(pred);
      if (i >= 0) return frames.splice(i, 1)[0];
      await new Promise((r) => waiters.push(r));
    }
  };
  ws.send(JSON.stringify({ type: "hello", browserId: browser, capabilities: ["agent-loop-v1", "browser-instance-v1"] }));
  const ready = await next((f) => f.type === "ready");
  return { ext, ws, ready, next };
}

test("the lane advertises the capability and streams a file with windowed acks", async (t) => {
  const { ext, ws, ready, next } = await connect(t);
  assert.ok(ready.capabilities.includes(UPLOAD_CAPABILITY));
  const conn = [...ext.conns.values()][0];
  conn.agentTurn = "t1"; // uploads belong to the endpoint's current task
  assert.equal(ready.upload.maxBytes, 12 * 1024 * 1024);
  assert.equal(ready.upload.window, 4);
  const bytes = crypto.randomBytes(5 * 1024 * 1024 + 3);
  ws.send(JSON.stringify({ type: "upload-start", ...meta }));
  const started = await next((f) => f.type === "upload-ack");
  assert.equal(started.state, "started");
  assert.equal(started.ref, "r1");
  const chunks = Math.ceil(bytes.length / started.chunkBytes);
  for (let seq = 0; seq < chunks; seq++) {
    if (seq >= started.window) assert.equal((await next((f) => f.type === "upload-ack")).seq, seq - started.window);
    ws.send(JSON.stringify({ type: "upload-chunk", uploadId: started.uploadId, seq,
      data: bytes.subarray(seq * started.chunkBytes, (seq + 1) * started.chunkBytes).toString("base64") }));
  }
  for (let seq = Math.max(0, chunks - started.window); seq < chunks; seq++)
    assert.equal((await next((f) => f.type === "upload-ack")).seq, seq);
  ws.send(JSON.stringify({ type: "upload-end", uploadId: started.uploadId, bytes: bytes.length, sha256: sha(bytes) }));
  const done = await next((f) => f.type === "upload-ack");
  assert.deepEqual(done, { type: "upload-ack", state: "complete", uploadId: started.uploadId, bytes: bytes.length, sha256: sha(bytes) });
  const out = materializeAttachments({ type: "file", id: "x", name: meta.name, mimeType: meta.mimeType, bytes: bytes.length, uploadId: started.uploadId, sha256: sha(bytes) }, new AttachmentScope({ endpointId: conn.endpointId, taskId: "t1" }));
  assert.deepEqual(fs.readFileSync(path.join(dataDir(), out.path)), bytes);
  fs.unlinkSync(path.join(dataDir(), out.path));
});

test("closing the socket mid-upload deletes the partial file", async (t) => {
  const { ext, ws, next } = await connect(t);
  [...ext.conns.values()][0].agentTurn = "t1";
  ws.send(JSON.stringify({ type: "upload-start", ...meta }));
  const { uploadId } = await next((f) => f.type === "upload-ack");
  ws.send(JSON.stringify({ type: "upload-chunk", uploadId, seq: 0, data: "AAAA" }));
  await next((f) => f.type === "upload-ack");
  assert.equal(files().length, 1);
  ws.close();
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(files(), []);
  ext.close();
});

test("legacy-protocol peers are not offered chunked uploads", async (t) => {
  const { ws, ready, next } = await connect(t, LEGACY_SUBPROTOCOL);
  assert.equal(ready.capabilities.includes(UPLOAD_CAPABILITY), false);
  assert.equal(ready.upload, undefined);
  ws.send(JSON.stringify({ type: "upload-start", ...meta }));
  ws.send(JSON.stringify({ type: "pong" }));
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(files(), []);
  void next;
});
