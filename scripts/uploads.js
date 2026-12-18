// Chunked file uploads from the extension (capability "upload-chunks-v1").
//
// A large task download cannot ride inside one decision envelope: the
// extension WebSocket accepts at most 8 MiB per message. The extension instead
// streams the file before the envelope that references it:
//
//   ext -> relay  upload-start {ref, name, mimeType, size?}
//   relay -> ext  upload-ack   {ref, uploadId, state:"started", chunkBytes, window, maxBytes}
//   ext -> relay  upload-chunk {uploadId, seq, data}       (Base64, seq from 0)
//   relay -> ext  upload-ack   {uploadId, seq, state:"chunk"}
//   ext -> relay  upload-end   {uploadId, bytes, sha256}
//   relay -> ext  upload-ack   {uploadId, state:"complete", bytes, sha256}
//   ext -> relay  upload-abort {uploadId, reason}  (also drops a completed, unclaimed upload)
//   relay -> ext  upload-ack   {ref?, uploadId?, state:"failed", code}
//
// The extension keeps at most `window` unacknowledged chunks in flight, so
// neither side buffers the whole file. The relay writes each chunk to a temp
// file below the observation directory as it arrives and hashes it
// incrementally. The uploadId is a relay-generated random token, sent only to
// the uploading connection; the decision envelope later names it in a
// {type:"file", uploadId, sha256, ...} attachment and materializeAttachments()
// claims the verified file into the task's AttachmentScope. No path, URL or
// file name from the wire is ever used to locate a file.
//
// Cleanup: an in-progress upload is deleted on abort, failure, idle timeout or
// when its connection closes. Every upload of a task is deleted when that task
// ends. Otherwise a completed upload nobody claimed is deleted after COMPLETE_TTL_MS (it survives a transport resume in between, because a
// retained decision envelope may be replayed on the new connection).
import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";

const UPLOAD_CAPABILITY = "upload-chunks-v1";
const MIB = 1024 * 1024;
const CHUNK_BYTES = MIB; // Advertised; a chunk may be at most 2x this.
const WINDOW = 4;
const DEFAULT_MAX_BYTES = 500 * MIB;
// Two uploads may run at once per browser (MAX_ACTIVE_PER_OWNER).
const DEFAULT_STORE_BYTES = 1024 * MIB;
const IDLE_MS = 60_000;
const COMPLETE_TTL_MS = 10 * 60_000;
const MAX_ACTIVE_PER_OWNER = 2;
const NAME_RE = /^[^\\/\u0000-\u001f]{1,255}$/;
const MIME_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;
const REF_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const TOKEN_RE = /^[0-9a-f]{32}$/;
const SHA_RE = /^[0-9a-f]{64}$/;

function obsDir() {
  return path.resolve(
    process.env.BROWSER_REMOTE_OBS_DIR ||
      path.join(os.homedir(), "zylos", "components", "browser-remote", "observations"),
  );
}

function envBytes(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

function maxUploadBytes() {
  return envBytes("BROWSER_REMOTE_MAX_UPLOAD_BYTES", DEFAULT_MAX_BYTES);
}

function uploadStoreBytes() {
  return Math.max(envBytes("BROWSER_REMOTE_UPLOAD_STORE_BYTES", DEFAULT_STORE_BYTES), maxUploadBytes());
}

// Everything the relay keeps on disk below the observation directory.
function storedBytes(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if (error.code === "ENOENT") return 0;
    throw error;
  }
  let total = 0;
  for (const name of names) {
    if (!/^(?:shot|attachment|upload|download)-/.test(name)) continue;
    try {
      const stat = fs.lstatSync(path.join(dir, name));
      if (stat.isFile()) total += stat.size;
    } catch {
      /* raced with deletion */
    }
  }
  return total;
}

function failure(code) {
  return Object.assign(new Error(code), { code });
}

class UploadStore {
  constructor() {
    this.uploads = new Map(); // token -> upload
  }

  limits() {
    return { maxBytes: maxUploadBytes(), chunkBytes: CHUNK_BYTES, window: WINDOW };
  }

  // owner: an opaque object identifying the uploading connection.
  start(owner, { ref, name, mimeType, size } = {}) {
    if (typeof ref !== "string" || !REF_RE.test(ref)) throw failure("UPLOAD_BAD_REQUEST");
    // Task downloads only: an upload outside a task could never be claimed.
    if (!owner?.endpointId || !owner.agentTurn) throw failure("UPLOAD_NO_TASK");
    if (typeof name !== "string" || !NAME_RE.test(name) ||
        typeof mimeType !== "string" || mimeType.length > 128 || !MIME_RE.test(mimeType) ||
        (size !== undefined && (!Number.isSafeInteger(size) || size < 1)))
      throw failure("UPLOAD_BAD_REQUEST");
    const max = maxUploadBytes();
    if (size !== undefined && size > max) throw failure("UPLOAD_TOO_LARGE");
    let active = 0;
    for (const upload of this.uploads.values())
      if (upload.owner === owner && upload.state === "receiving") active++;
    if (active >= MAX_ACTIVE_PER_OWNER) throw failure("UPLOAD_BUSY");
    const dir = obsDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Other uploads that declared a size reserve what they have yet to write,
    // so concurrent known-size uploads cannot jointly overrun the store.
    if (storedBytes(dir) + this._reserved() + (size || 0) > uploadStoreBytes()) throw failure("UPLOAD_STORAGE_FULL");
    const token = crypto.randomBytes(16).toString("hex");
    const file = path.join(dir, `upload-${Date.now()}-${token}.part`);
    const fd = fs.openSync(file, "wx", 0o600);
    // Bound to the uploading browser endpoint and its current task: only that
    // task's decision envelope can claim the file (see claim()).
    const upload = {
      token, ref, owner, name, mimeType, size, file, fd,
      endpointId: owner.endpointId, taskId: owner.agentTurn,
      state: "receiving", bytes: 0, seq: 0, hash: crypto.createHash("sha256"),
    };
    this.uploads.set(token, upload);
    this._idle(upload);
    return { uploadId: token, ...this.limits() };
  }

  chunk(owner, { uploadId, seq, data } = {}) {
    const upload = this._own(owner, uploadId);
    try {
      if (seq !== upload.seq || typeof data !== "string" || !data.length ||
          data.length > Math.ceil((2 * CHUNK_BYTES) / 3) * 4 || data.length % 4 ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(data))
        throw failure("UPLOAD_BAD_CHUNK");
      const bytes = Buffer.from(data, "base64");
      if (!bytes.length || bytes.toString("base64") !== data) throw failure("UPLOAD_BAD_CHUNK");
      const total = upload.bytes + bytes.length;
      if (total > maxUploadBytes() || (upload.size !== undefined && total > upload.size))
        throw failure("UPLOAD_TOO_LARGE");
      // Without a declared size nothing was reserved: check every chunk
      // against what is stored, what other uploads reserved, and this chunk.
      if (upload.size === undefined &&
          storedBytes(path.dirname(upload.file)) + this._reserved() + bytes.length > uploadStoreBytes())
        throw failure("UPLOAD_STORAGE_FULL");
      let offset = 0;
      while (offset < bytes.length) offset += fs.writeSync(upload.fd, bytes, offset);
      upload.hash.update(bytes);
      upload.bytes = total;
      upload.seq++;
      this._idle(upload);
      return { uploadId, seq };
    } catch (error) {
      this._discard(upload);
      throw error.code ? error : failure("UPLOAD_IO_ERROR");
    }
  }

  end(owner, { uploadId, bytes, sha256 } = {}) {
    const upload = this._own(owner, uploadId);
    try {
      fs.closeSync(upload.fd);
      upload.fd = undefined;
      const digest = upload.hash.digest("hex");
      if (!Number.isSafeInteger(bytes) || bytes !== upload.bytes || bytes < 1 ||
          (upload.size !== undefined && bytes !== upload.size))
        throw failure("UPLOAD_SIZE_MISMATCH");
      if (typeof sha256 !== "string" || !SHA_RE.test(sha256) || sha256 !== digest)
        throw failure("UPLOAD_HASH_MISMATCH");
      upload.state = "complete";
      upload.sha256 = digest;
      clearTimeout(upload.timer);
      upload.timer = setTimeout(() => this._discard(upload), COMPLETE_TTL_MS);
      upload.timer.unref?.();
      return { uploadId, bytes, sha256: digest };
    } catch (error) {
      this._discard(upload);
      throw error.code ? error : failure("UPLOAD_IO_ERROR");
    }
  }

  // Also discards a completed upload its sender will not deliver, instead of
  // keeping it until COMPLETE_TTL_MS. A claimed upload is no longer in the map.
  abort(owner, { uploadId } = {}) {
    const upload = this.uploads.get(uploadId);
    if (upload && upload.owner === owner && ["receiving", "complete"].includes(upload.state))
      this._discard(upload);
  }

  // The connection is gone: unfinished uploads can never complete.
  disconnected(owner) {
    for (const upload of [...this.uploads.values()])
      if (upload.owner === owner && upload.state === "receiving") this._discard(upload);
  }

  // The task ended: nothing can claim its uploads any more. Delete them now
  // (in progress or complete) instead of after IDLE_MS / COMPLETE_TTL_MS.
  taskEnded(endpointId, taskId) {
    for (const upload of [...this.uploads.values()])
      if (upload.endpointId === endpointId && upload.taskId === taskId &&
          ["receiving", "complete"].includes(upload.state))
        this._discard(upload);
  }

  // Hand a verified upload to the caller, which takes ownership of the file.
  // Metadata must match what was declared at upload-start, and the claiming
  // task scope must be the endpoint and task that uploaded it.
  claim({ uploadId, name, mimeType, bytes, sha256 }, scope) {
    const upload = typeof uploadId === "string" && TOKEN_RE.test(uploadId) ? this.uploads.get(uploadId) : undefined;
    if (!upload || upload.state !== "complete" ||
        !scope?.endpointId || !scope.taskId ||
        upload.endpointId !== scope.endpointId || upload.taskId !== scope.taskId ||
        upload.name !== name ||
        upload.mimeType !== mimeType || upload.bytes !== bytes || upload.sha256 !== sha256)
      throw failure("UPLOAD_NOT_FOUND");
    return upload;
  }

  // After the caller moved the file away.
  release(upload) {
    clearTimeout(upload.timer);
    if (this.uploads.get(upload.token) === upload) this.uploads.delete(upload.token);
  }

  get size() {
    return this.uploads.size;
  }

  clear() {
    for (const upload of [...this.uploads.values()]) this._discard(upload);
  }

  // Bytes still to come for in-progress uploads with a declared size.
  _reserved() {
    let total = 0;
    for (const upload of this.uploads.values())
      if (upload.state === "receiving" && upload.size !== undefined) total += upload.size - upload.bytes;
    return total;
  }

  _own(owner, uploadId) {
    const upload = typeof uploadId === "string" ? this.uploads.get(uploadId) : undefined;
    if (!upload || upload.owner !== owner || upload.state !== "receiving") throw failure("UPLOAD_NOT_FOUND");
    return upload;
  }

  _idle(upload) {
    clearTimeout(upload.timer);
    upload.timer = setTimeout(() => this._discard(upload), IDLE_MS);
    upload.timer.unref?.();
  }

  _discard(upload) {
    clearTimeout(upload.timer);
    upload.state = "discarded";
    if (upload.fd !== undefined) {
      try { fs.closeSync(upload.fd); } catch { /* already closed */ }
      upload.fd = undefined;
    }
    try {
      fs.unlinkSync(upload.file);
    } catch (error) {
      if (error.code !== "ENOENT") console.warn(`Upload cleanup failed (${error.code || "IO_ERROR"})`);
    }
    if (this.uploads.get(upload.token) === upload) this.uploads.delete(upload.token);
  }
}

const uploads = new UploadStore();

export { UPLOAD_CAPABILITY, UploadStore, uploads, CHUNK_BYTES, WINDOW, IDLE_MS, COMPLETE_TTL_MS, maxUploadBytes };
