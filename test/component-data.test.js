import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { materializeAttachments } from "../scripts/attachments.js";
import { keysFile, loadKeys, saveKeys } from "../src/lib/keys.js";
import { loadConfig } from "../src/lib/config.js";

test("component state and lifecycle hooks resolve ZYLOS_DIR at use time", (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "br-data-"));
  const previous = process.env.ZYLOS_DIR;
  const previousKeys = process.env.BROWSER_REMOTE_KEYS_FILE;
  const previousKey = process.env.BROWSER_REMOTE_KEY;
  const previousObs = process.env.BROWSER_REMOTE_OBS_DIR;
  t.after(() => {
    for (const [key, value] of Object.entries({
      ZYLOS_DIR: previous, BROWSER_REMOTE_KEYS_FILE: previousKeys,
      BROWSER_REMOTE_KEY: previousKey, BROWSER_REMOTE_OBS_DIR: previousObs,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  process.env.ZYLOS_DIR = path.join(scratch, "root");
  process.env.BROWSER_REMOTE_OBS_DIR = path.join(scratch, "download-logs");
  delete process.env.BROWSER_REMOTE_KEYS_FILE;
  delete process.env.BROWSER_REMOTE_KEY;
  const env = { ...process.env, HOME: path.join(scratch, "different-home") };
  const data = path.join(process.env.ZYLOS_DIR, "components/browser-remote");
  const hook = (name, input) => execFileSync(process.execPath, [`hooks/${name}.js`],
    { env, input, timeout: 3000 });

  hook("post-install");
  assert.equal(fs.statSync(path.join(data, "logs")).isDirectory(), true);
  hook("configure", JSON.stringify({ activityEnabled: false, enabled: true }));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, "config.json"), "utf8")),
    { activityenabled: false, enabled: true });
  fs.writeFileSync(path.join(data, "config.json"), '{"activityEnabled":false}');
  assert.equal(loadConfig().activityEnabled, false);

  const keys = { fixture: { label: "preserved" } };
  saveKeys(keys);
  assert.equal(keysFile(), path.join(data, "keys.json"));
  fs.chmodSync(keysFile(), 0o644);
  hook("post-upgrade");
  assert.equal(fs.statSync(keysFile()).mode & 0o777, 0o600);
  assert.deepEqual(loadKeys(), keys);

  const file = materializeAttachments({
    type: "file", id: "fixture", name: "example.txt",
    mimeType: "text/plain", bytes: 2, data: "aGk=",
  });
  assert.match(file.path, /^media\/attachment-/);
  assert.equal(fs.readFileSync(path.join(data, file.path), "utf8"), "hi");
  const line = fs.readFileSync(path.join(process.env.BROWSER_REMOTE_OBS_DIR, "downloads.jsonl"), "utf8");
  assert.equal(JSON.parse(line).path, file.path);
  assert.equal(fs.existsSync(path.join(env.HOME, "zylos")), false);
});
