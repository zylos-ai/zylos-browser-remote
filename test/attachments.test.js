import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataDir } from "../src/lib/config.js";
import { mediaDir } from "../src/lib/media.js";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "br-attachments-"));
process.env.ZYLOS_DIR = dir;
process.env.BROWSER_REMOTE_OBS_DIR = dir;
import {
  materializeAttachments,
  materializeImages,
  AttachmentScope,
} from "../scripts/attachments.js";
import { inputDetails } from "../src/lib/monitor-input.js";
import { deliverRequestToC4, start } from "../src/index.js";
const file = {
  type: "file",
  id: "file-1",
  name: "说明.txt",
  mimeType: "text/plain",
  bytes: Buffer.byteLength("附件原文"),
  data: Buffer.from("附件原文").toString("base64"),
};
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);
const image = {
  type: "image",
  id: "image-1",
  name: "screenshot.png",
  mimeType: "image/png",
  bytes: png.length,
  data: png.toString("base64"),
};
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test("ordinary tool metadata with a file or image type remains opaque", () => {
  const payload = {
    observation: [
      { type: "file", name: "upload", disabled: false },
      { type: "image", name: "submit", src: "https://example.com/icon.png" },
    ],
  };
  assert.deepEqual(materializeAttachments(payload), payload);
});

test("an attachment failure is reported before invoking the Agent queue", async () => {
  assert.deepEqual(
    await deliverRequestToC4({
      endpointId: "aaaaaaaaaaaa",
      text: "Read",
      request: {
        version: 2,
        id: "r1",
        message: { id: "t1", role: "user", content: [{ ...file, bytes: 1 }] },
        context: { pages: [] },
        execution: {},
      },
    }),
    { ok: false, code: "ATTACHMENT_FAILED" },
  );
});

test("quote, file and nested image attachments retain identity without leaking binary data into Agent text", () => {
  const quote = {
    type: "quote",
    id: "q1",
    text: "Quoted passage",
    source: { contextId: "t1" },
  };
  const raw = {
    attachments: [quote, file],
    observation: { screenshot: image },
  };
  const output = materializeAttachments(raw);
  assert.deepEqual(output.attachments[0], quote);
  assert.equal(output.attachments[1].fileReadRequired, true);
  assert.equal(output.attachments[1].id, file.id);
  assert.equal(output.attachments[1].name, file.name);
  assert.equal(fs.readFileSync(path.join(dataDir(), output.attachments[1].path), "utf8"), "附件原文");
  assert.equal(output.observation.screenshot.imageReadRequired, true);
  assert.deepEqual(fs.readFileSync(path.join(dataDir(), output.observation.screenshot.path)), png);
  assert.ok(!JSON.stringify(output).includes(file.data));
  assert.ok(!JSON.stringify(output).includes(image.data));
  assert.equal(raw.attachments[1].data, file.data, "wire input is not mutated");
  assert.equal(fs.statSync(path.join(dataDir(), output.attachments[1].path)).mode & 0o777, 0o600);
  const before = fs.readdirSync(mediaDir());
  assert.deepEqual(
    materializeAttachments(output),
    output,
    "internal retries retain their resource paths",
  );
  assert.deepEqual(fs.readdirSync(mediaDir()), before);
  assert.throws(
    () => materializeAttachments(JSON.parse(JSON.stringify(output))),
    /metadata/,
    "a caller cannot submit a path to an arbitrary Agent-host file",
  );
  const legacy = materializeImages({
    mimeType: image.mimeType,
    data: image.data,
  });
  assert.deepEqual(fs.readFileSync(path.join(dataDir(), legacy.path)), png);
});

test("invalid attachments fail before creating partial files, including forged size, MIME and paths", () => {
  for (const invalid of [
    { ...file, bytes: 999 },
    { ...file, name: "../secret.txt" },
    { ...file, path: "/etc/passwd" },
    { ...file, data: "@@@@" },
    { ...file, data: "aA==\n", bytes: 1 },
    { ...file, data: "aB==", bytes: 1 }, // Noncanonical pad bits.
    { ...file, bytes: 5_250_001 },
    { ...image, mimeType: "image/jpeg" },
    { ...image, type: "file" },
  ]) {
    const before = fs.readdirSync(mediaDir());
    assert.throws(() =>
      materializeAttachments({ attachments: [file, invalid] }),
    );
    assert.deepEqual(fs.readdirSync(mediaDir()), before);
  }
  assert.throws(
    () => materializeAttachments(Array.from({ length: 13 }, () => image)),
    /Too many/,
  );
});

test("Monitor removes small file and image payloads as well as large Base64 strings", () => {
  for (const item of [file, image, { ...file, data: "aGk=", bytes: 2 }]) {
    const details = inputDetails({ attachments: [item] });
    assert.ok(!details.json.includes(item.data));
    assert.equal(details.redacted, true);
    assert.equal(JSON.parse(details.json).attachments[0].name, item.name);
  }
});

test("new observations preserve existing files regardless of age and respect a bounded store", () => {
  const first = materializeAttachments(file).path;
  for (let i = 0; i < 13; i++) materializeAttachments(image);
  assert.equal(
    fs.readFileSync(path.join(dataDir(), first), "utf8"),
    "附件原文",
    "another browser must not evict a live task's file",
  );
  const old = path.join(mediaDir(), "attachment-old.txt");
  fs.writeFileSync(old, "old");
  const past = new Date(Date.now() - 25 * 60 * 60_000);
  fs.utimesSync(old, past, past);
  materializeAttachments(file);
  assert.equal(fs.existsSync(old), true);
  const full = path.join(mediaDir(), "attachment-capacity.bin");
  fs.writeFileSync(full, "");
  fs.truncateSync(full, 128 * 1024 * 1024);
  assert.throws(() => materializeAttachments(file), /storage is full/);
  assert.equal(fs.existsSync(path.join(dataDir(), first)), true);
  fs.unlinkSync(full);
});

test("task cleanup removes only owned files and blocks late writes", () => {
  const first = new AttachmentScope();
  const other = new AttachmentScope();
  const one = first.materialize(image);
  const two = first.materialize(file);
  const unrelated = other.materialize(image);
  assert.ok([one, two, unrelated].every((item) => fs.existsSync(path.join(dataDir(), item.path))));
  first.close();
  first.close();
  assert.equal(fs.existsSync(path.join(dataDir(), one.path)), false);
  assert.equal(fs.existsSync(path.join(dataDir(), two.path)), false);
  assert.equal(fs.existsSync(path.join(dataDir(), unrelated.path)), true);
  assert.throws(() => first.materialize(image), /task has ended/);
  other.close();
  assert.equal(fs.existsSync(path.join(dataDir(), unrelated.path)), false);
});

test("service startup leaves preexisting files untouched", async (t) => {
  const old = path.join(mediaDir(), "attachment-before-restart.png");
  fs.writeFileSync(old, "old");
  const past = new Date(Date.now() - 25 * 60 * 60_000);
  fs.utimesSync(old, past, past);
  const before = fs.readdirSync(mediaDir());
  const relay = await start({
    extPort: 0,
    agentPort: 0, agentSocket: null,
    activityEnabled: false,
  });
  t.after(() => relay.close());
  assert.deepEqual(fs.readdirSync(mediaDir()), before);
  assert.equal(fs.readFileSync(old, "utf8"), "old");
});

for (const code of [
  "C4_DELIVERY_FAILED",
  "C4_DELIVERY_TIMEOUT",
  "C4_DELIVERY_UNCONFIRMED",
])
  test(`${code} retains files only while delivery might still be active`, async (t) => {
    let saved;
    const relay = await start({
      extPort: 0,
      agentPort: 0, agentSocket: null,
      activityEnabled: false,
      onRequest: async ({ request, attachmentScope }) => {
        saved = attachmentScope.materialize(request).image.path;
        return { ok: false, code };
      },
    });
    t.after(() => relay.close());
    await new Promise((resolve) =>
      relay.ext.emit(
        "agent-request",
        {
          endpointId: "aaaaaaaaaaaa",
          chatId: "task",
          request: { id: "r1", round: 1, image },
        },
        resolve,
      ),
    );
    assert.equal(fs.existsSync(path.join(dataDir(), saved)), code !== "C4_DELIVERY_FAILED");
    relay.ext.emit("agent-turn-end", {
      endpointId: "aaaaaaaaaaaa",
      taskId: "task",
      status: "interrupted",
    });
    assert.equal(fs.existsSync(path.join(dataDir(), saved)), false);
  });

for (const [name, mimeType, suffix] of [
  [
    "report.docx",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".docx",
  ],
  [
    "budget.xlsx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".xlsx",
  ],
  ["archive.zip", "application/zip", ".zip"],
  ["script.py", "text/plain", ".py"],
  ["graphic.svg", "image/svg+xml", ".svg"],
  ["photo.heic", "image/heic", ".heic"],
  ["unknown.custom", "application/octet-stream", ".custom"],
  ["no-extension", "application/octet-stream", ".bin"],
])
  test(`${name} travels as a file with its original bytes and a usable suffix`, () => {
    const scope = new AttachmentScope();
    const output = scope.materialize({ ...file, name, mimeType });
    assert.equal(output.type, "file");
    assert.equal(output.mimeType, mimeType);
    assert.equal(output.fileReadRequired, true);
    assert.equal(output.imageReadRequired, undefined);
    assert.equal(path.extname(output.path), suffix);
    assert.equal(fs.readFileSync(path.join(dataDir(), output.path)).toString("base64"), file.data);
    scope.close();
    assert.equal(fs.existsSync(path.join(dataDir(), output.path)), false);
  });

test("task downloads reach the Agent once and expire with the task", () => {
  const scope = new AttachmentScope();
  const content = Buffer.from("product,units\n蓝,42\n");
  const download = {
    ...file,
    name: "sales.csv",
    mimeType: "text/csv",
    data: content.toString("base64"),
    bytes: content.length,
  };
  const request = {
    execution: {
      results: [
        {
          method: "download-file",
          status: "success",
          result: { downloaded: true, file: download },
        },
      ],
    },
  };
  const output = scope.materialize(request);
  const saved = output.execution.results[0].result.file;
  assert.equal(saved.fileReadRequired, true);
  assert.deepEqual(fs.readFileSync(path.join(dataDir(), saved.path)), content);
  assert.equal(path.dirname(saved.path), "media");
  assert.equal(path.extname(saved.path), ".csv");
  assert.notEqual(path.basename(saved.path), download.name);
  assert.equal(fs.statSync(path.join(dataDir(), saved.path)).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(output).includes(download.data));
  assert.equal(scope.materialize(output).execution.results[0].result.file.path, saved.path);
  scope.close();
  assert.equal(fs.existsSync(path.join(dataDir(), saved.path)), false);
  assert.throws(() => scope.materialize(request), /task has ended/);
});

test("same-named downloads in one task are numbered and every delivery is logged", () => {
  const log = path.join(dir, "downloads.jsonl");
  fs.rmSync(log, { force: true });
  const scope = new AttachmentScope();
  const make = (id, name) => ({ ...file, id, name, mimeType: "text/csv" });
  const first = scope.materialize({ file: make("a", "q4.csv") }).file;
  const second = scope.materialize({ a: make("b", "q4.csv"), b: make("c", "q4.csv"), c: image });
  assert.equal(first.name, "q4.csv");
  assert.equal(first.originalName, undefined);
  assert.equal(second.a.name, "q4 (1).csv");
  assert.equal(second.a.originalName, "q4.csv");
  assert.equal(second.b.name, "q4 (2).csv");
  const other = new AttachmentScope();
  assert.equal(other.materialize({ file: make("d", "q4.csv") }).file.name, "q4.csv");
  const lines = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  // Screenshots and images are not downloads.
  assert.deepEqual(lines.map((l) => l.name), ["q4.csv", "q4 (1).csv", "q4 (2).csv", "q4.csv"]);
  assert.equal(lines[1].path, second.a.path);
  assert.equal(lines[1].bytes, file.bytes);
  assert.ok(!JSON.stringify(lines).includes(file.data));
  assert.equal(fs.statSync(log).mode & 0o777, 0o600);
  scope.close();
  other.close();
});
