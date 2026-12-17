import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { once } from "node:events";
import WebSocket from "ws";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "br-uploads-"));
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

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const files = () => fs.readdirSync(dir).filter((n) => n.startsWith("upload-"));
const meta = { ref: "r1", name: "big report.bin", mimeType: "application/octet-stream" };

function send(store, owner, bytes, size = bytes.length, chunk = 1024 * 1024) {
  const { uploadId } = store.start(owner, { ...meta, size });
  for (let seq = 0, at = 0; at < bytes.length; seq++, at += chunk)
    store.chunk(owner, { uploadId, seq, data: bytes.subarray(at, at + chunk).toString("base64") });
  return { uploadId, done: store.end(owner, { uploadId, bytes: bytes.length, sha256: sha(bytes) }) };
}

test("a verified upload is claimed into the task scope and cleaned with it", () => {
  const owner = {};
  const bytes = crypto.randomBytes(3 * 1024 * 1024 + 17);
  const { uploadId, done } = send(uploads, owner, bytes);
  assert.equal(done.bytes, bytes.length);
  const scope = new AttachmentScope();
  const ref = { type: "file", id: "f1", name: meta.name, mimeType: meta.mimeType, bytes: bytes.length, uploadId, sha256: sha(bytes) };
  const out = materializeAttachments({ results: [{ result: { downloaded: true, file: ref } }] }, scope);
  const file = out.results[0].result.file;
  assert.equal(file.fileReadRequired, true);
  assert.equal(file.uploadId, undefined);
  assert.equal(file.sha256, sha(bytes));
  assert.match(path.basename(file.path), /^attachment-.*\.bin$/);
  assert.deepEqual(fs.readFileSync(file.path), bytes);
  assert.deepEqual(files(), []);
  // A token is single use.
  assert.throws(() => materializeAttachments({ file: ref }, scope));
  scope.close();
  assert.equal(fs.existsSync(file.path), false);
});

test("claims require the declared metadata, a matching hash and a relay token", () => {
  const owner = {};
  const bytes = crypto.randomBytes(1000);
  const { uploadId } = send(uploads, owner, bytes);
  const ref = { type: "file", id: "f1", name: meta.name, mimeType: meta.mimeType, bytes: 1000, uploadId, sha256: sha(bytes) };
  for (const bad of [{ name: "other.bin" }, { bytes: 999 }, { sha256: "0".repeat(64) }, { uploadId: "../../etc/passwd" }, { path: "/tmp/x" }, { mimeType: "image/png" }])
    assert.throws(() => materializeAttachments({ file: { ...ref, ...bad } }));
  assert.equal(files().length, 1, "failed claims leave the upload claimable");
  materializeAttachments({ file: ref }, new AttachmentScope()).file;
  assert.deepEqual(files(), []);
});

test("size, hash, order, ownership and limit violations discard the temp file", () => {
  const store = new UploadStore();
  const owner = {};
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

test("disconnect drops unfinished uploads; abort is owner-scoped", () => {
  const store = new UploadStore();
  const a = {}, b = {};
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
  const a = {}, b = {};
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
  const { ws, ready, next } = await connect(t);
  assert.ok(ready.capabilities.includes(UPLOAD_CAPABILITY));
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
  const out = materializeAttachments({ type: "file", id: "x", name: meta.name, mimeType: meta.mimeType, bytes: bytes.length, uploadId: started.uploadId, sha256: sha(bytes) }, new AttachmentScope());
  assert.deepEqual(fs.readFileSync(out.path), bytes);
  fs.unlinkSync(out.path);
});

test("closing the socket mid-upload deletes the partial file", async (t) => {
  const { ext, ws, next } = await connect(t);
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
