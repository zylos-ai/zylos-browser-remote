/*
 * Extension lane -- :3802, the ONLY publicly reachable surface.
 *
 *   owner's Chrome --[MV3 ext]--> wss://<domain>/browser-remote/ext
 *                                   platform edge (TLS, Host -> localhost)
 *                                 caddy :3800 handle /browser-remote/* (strips prefix)
 *                                 THIS LANE  ws://127.0.0.1:3802/ext
 *
 * Caddy's strip_prefix forwards EVERY path on this port, so this lane exposes
 * exactly one: /ext, key-authed. Everything else is refused. Whoever learns the
 * public URL can, at most and only with a key, offer to BE a browser. Driving
 * one happens on the agent lane (:3803), which is private and never routed.
 *
 * This lane is a pipe. It does not know what a browser command is, what tabs
 * exist, or which methods are allowed -- all of that lives in the extension,
 * which treats this relay as untrusted and re-checks everything itself. What
 * the lane does own: browser endpoint -> connection mapping, request/response correlation,
 * heartbeat, and bounding the chat envelope.
 */

import { listen } from "./agent-socket.js";
import http from "http";
import { buildIdentity } from "./build-identity.js";
import { createHash } from "node:crypto";
import { EventEmitter } from "events";
import { controlLossReceipt } from "./control-loss.js";
import { WebSocketServer } from "ws";
import { verifyKey, loadKeys, touchKey, isExpired } from "./keys.js";
import { ATTACHMENT_CAPABILITY } from "../../scripts/attachments.js";
import { UPLOAD_CAPABILITY, uploads as defaultUploads } from "../../scripts/uploads.js";
import { INTERRUPT_CAPABILITY } from "./agent-interrupt.js";
import { TASK_APPEND_CAPABILITY } from "./task-append.js";
import {
  AGENT_MESSAGE_CAPABILITY,
  STEER_CAPABILITY,
  RECOVERY_CAPABILITY,
  RECOVERY_FRAME_CAPABILITY,
  RECOVERY_CLOSED_SHADOW_CAPABILITY,
  RECOVERY_CHILD_FRAMES_CAPABILITY,
  usesRecoveryFrameSelection,
  normalizeAgentRequest,
  normalizeAgentInput,
  messageText,
} from "./agent-message.js";

// `ws.close()` can throw when the socket is already torn down. Every call site
// below runs inside a `message`/`connection` handler, where a throw escapes into
// the ws emitter and takes the relay process with it -- including the supersede
// path, which closes a DIFFERENT (older, possibly half-dead) socket than the one
// being handled. Match the guarded style already used by `_beat()`/`close()`.
function safeClose(ws, code, reason) {
  try {
    ws.close(code, reason);
  } catch {
    /* noop */
  }
}

const SUBPROTOCOL = "zylos-browser-remote.v3";
const LEGACY_SUBPROTOCOL = "zylos-browser-remote.v2";
import {
  BROWSER_ID_RE,
  ENDPOINT_RE,
  INSTANCE_CAPABILITY,
} from "./endpoint.js";
const HANDSHAKE_MS = 10000;
const MAX_BROWSER_NAME = 100;
const MAX_PLATFORM_FIELD = 32;
const PLATFORM_FIELDS = ["os", "arch", "browser", "browserVersion"];
// Why the extension ended a task (agent-turn-end.reason). Unknown -> "other".
const END_REASONS = ["user_stop", "target_closed", "canceled_by_user", "recovery_expired",
  "recovery_failed", "foreign_frame", "tab_closed", "tab_moved", "transport_lost", "other"];

// Owner-chosen browser name (OpenMax Workspace connect/rename). Display only:
// it is an unverified claim of the extension and never identity or consent.
function browserName(value) {
  return displayText(value, MAX_BROWSER_NAME);
}

function displayText(value, max) {
  if (typeof value !== "string") return null;
  // C0/C1 controls, format chars (bidi overrides, zero-width), line/paragraph
  // separators; truncate by code point so no surrogate half remains.
  const text = Array.from(value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ").replace(/\s+/g, " ").trim())
    .slice(0, max).join("").trim();
  return text || null;
}

// Coarse OS / CPU arch / browser major version hint from the extension
// (hello.platform), e.g. macOS · arm64 · Chrome 142. Display only, like the
// browser name: an unverified claim, never identity or consent.
function platformHint(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const hint = {};
  for (const field of PLATFORM_FIELDS) {
    const text = displayText(value[field], MAX_PLATFORM_FIELD);
    if (text) hint[field] = text;
  }
  return Object.keys(hint).length ? hint : null;
}

function platformLabel(hint) {
  if (!hint) return null;
  const browser = hint.browser ? [hint.browser, hint.browserVersion].filter(Boolean).join(" ") : null;
  return [hint.os, hint.arch, browser].filter(Boolean).join(" \u00b7 ") || null;
}

function displayName(c) {
  const id = String(c.connectionId || c.browserId || c.keyId || "").slice(0, 8);
  return c.browserName ? `${c.browserName} \u00b7 ${id}` : c.label || id;
}
const MAX_CONNECTIONS_PER_KEY = 32;
const KEY_PROTO_PREFIX = "key.";
const EXT_PATH = "/ext";
const HEARTBEAT_MS = 17_000; // app-level: a proxy may swallow raw ping frames
const COMMAND_TIMEOUT_MS = 30_000;
const MAX_COMMAND_TIMEOUT_MS = 120_000;

// Side-panel chat. The owner's message is opaque data: never parsed, matched or
// rewritten here -- it only has to be bounded, so a runaway panel cannot push an
// unbounded argv at c4-receive. Over the cap the frame is REFUSED and said so,
// never silently shortened: half an instruction is worse than no instruction.
const MAX_CHAT_TEXT = 8000;
// Sent by the extension in `error` frames when it did not supply a code itself.
const DEFAULT_ERROR_CODE = "EXT_ERROR";
const RESUME_CAPABILITY = "task-resume-v1";
const RECOVERY_MS = 120000;

/**
 * Emits:
 *   'connected'    (endpointId, {keyId, browserId, label, version, capabilities})
 *   'disconnected' (endpointId, code)
 *   'agent-request' ({endpointId, keyId, browserId, label, text, request})
 */
class ExtLane extends EventEmitter {
  constructor({ log = () => {}, loadKeys: loader = loadKeys, touchKey: toucher = touchKey, recoveryMs = RECOVERY_MS, uploads = defaultUploads } = {}) {
    super();
    this.uploads = uploads;
    this.log = log;
    this.loadKeys = loader;
    this.touchKey = toucher;
    this.recoveryMs = Math.min(RECOVERY_MS, Math.max(1, recoveryMs));
    this.conns = new Map(); // endpointId -> registered Conn

    this.server = http.createServer((req, res) => {
      // Plain HTTP here is a misrouted probe (or someone poking the public URL).
      res.writeHead(426, { "content-type": "text/plain" });
      res.end("upgrade required\n");
    });
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: 8 * 1024 * 1024,
      handleProtocols: (offered) =>
        offered.has(SUBPROTOCOL)
          ? SUBPROTOCOL
          : offered.has(LEGACY_SUBPROTOCOL)
            ? LEGACY_SUBPROTOCOL
            : false,
    });
    this.server.on("upgrade", (req, socket, head) =>
      this._onUpgrade(req, socket, head),
    );

    this.nextHeartbeatAt = Date.now() + HEARTBEAT_MS;
    this.heartbeat = setInterval(() => this._beat(), HEARTBEAT_MS);
    if (this.heartbeat.unref) this.heartbeat.unref();
  }

  listen(port, bind) {
    return listen(this.server, port, bind);
  }

  // ------------------------------------------------------------ lookups

  connectedIds() {
    return [...this.conns.keys()].filter((endpointId) =>
      this.isConnected(endpointId),
    );
  }

  isConnected(endpointId) {
    const c = this.conns.get(endpointId);
    return Boolean(c?.ready) && c.ws.readyState === c.ws.OPEN;
  }

  // Decisions must name their original endpoint. Never guess another browser,
  // even if only one happens to remain connected.
  resolve(endpoint, { allowRecovery = false } = {}) {
    if (typeof endpoint !== "string" || !ENDPOINT_RE.test(endpoint)) {
      return {
        error: "BAD_ENDPOINT",
        message: "An explicit browser endpoint is required",
      };
    }
    if (this.isConnected(endpoint)) return { endpointId: endpoint };
    if (allowRecovery && this.conns.get(endpoint)?.recoveryTimer)
      return { endpointId: endpoint };
    let known = false;
    try {
      known = Boolean(this.loadKeys()[endpoint.split(".")[0]]);
    } catch {
      /* unknown */
    }
    return known
      ? {
          error: "EXT_OFFLINE",
          message: `browser ${endpoint} is not connected`,
        }
      : { error: "UNKNOWN_ENDPOINT", message: "Unknown browser endpoint" };
  }

  status() {
    const extensions = {};
    for (const [endpointId, c] of this.conns) {
      extensions[endpointId] = {
        endpointId,
        keyId: c.keyId,
        browserId: c.browserId,
        connected: this.isConnected(endpointId),
        recovery: c.recoveryTimer ? { state: "reconnecting", expiresAt: c.recoveryExpiresAt } : null,
        label: c.label,
        browserName: c.browserName || null,
        displayName: displayName(c),
        platform: c.platform || null,
        platformLabel: platformLabel(c.platform),
        connectionId: c.connectionId || null,
        since: c.since,
        version: c.version || null,
        build: c.build || null,
        capabilities: c.capabilities || [],
        lastSeenMsAgo: Date.now() - c.lastSeen,
        pending: c.pending.size,
        agentTurn: c.agentTurn || null,
      };
    }
    return extensions;
  }

  // ------------------------------------------------------------ upgrade/auth

  _onUpgrade(req, socket, head) {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname !== EXT_PATH) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    // Auth rides in Sec-WebSocket-Protocol: an MV3 service worker cannot set
    // custom headers on a WebSocket, and a subprotocol -- unlike ?key= -- is
    // not written to every proxy access log along the path.
    const offered = String(req.headers["sec-websocket-protocol"] || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const keyProto = offered.find((p) => p.startsWith(KEY_PROTO_PREFIX));
    const presented = keyProto ? keyProto.slice(KEY_PROTO_PREFIX.length) : null;

    let identity = null;
    if (
      (offered.includes(SUBPROTOCOL) || offered.includes(LEGACY_SUBPROTOCOL)) &&
      presented
    ) {
      try {
        identity = verifyKey(presented, this.loadKeys());
      } catch (err) {
        this.log(`ext: keys unreadable: ${err.message}`);
      }
    }
    if (!identity) {
      this.log(
        `ext: upgrade REJECTED (key ${presented ? "present/bad" : "absent"})`,
      );
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    // ws echoes back only the first offered protocol we accept, never the key one.
    this.wss.handleUpgrade(req, socket, head, (ws) =>
      this._onConnected(ws, req, identity),
    );
  }

  _onConnected(ws, req, { keyId, label, singleBrowser = false, connectionId = null }) {
    // Register only after a valid hello. A bad or incomplete handshake must
    // never evict a working instance using the same credential.
    const conn = {
      keyId,
      label,
      connectionId,
      singleBrowser,
      ws,
      endpointId: null,
      browserId: null,
      since: new Date().toISOString(),
      remote: req.socket.remoteAddress,
      alive: true,
      lastSeen: Date.now(),
      version: null,
      capabilities: [],
      nextId: 1,
      pending: new Map(),
      superseded: false,
    };
    conn.handshakeTimer = setTimeout(
      () => safeClose(ws, 4002, "hello required"),
      HANDSHAKE_MS,
    );
    conn.handshakeTimer.unref?.();
    ws.on("message", (raw) => this._onMessage(conn, raw));
    ws.on("close", (code) => {
      clearTimeout(conn.handshakeTimer);
      this.uploads.disconnected(conn);
      if (this.conns.get(conn.endpointId) === conn) {
        if (!this._suspend(conn, code)) this._terminate(conn, code);
      }
      this.log(`ext[${conn.endpointId || keyId}]: closed (${code})`);
    });
    ws.on("error", (err) =>
      this.log(`ext[${conn.endpointId || keyId}]: socket error`, err.message),
    );
  }

  _hello(conn, msg) {
    if (conn.ready) {
      safeClose(conn.ws, 4002, "identity already established");
      return;
    }
    const instanceProtocol = conn.ws.protocol === SUBPROTOCOL;
    const caps = Array.isArray(msg.capabilities)
      ? msg.capabilities.filter((c) => typeof c === "string").slice(0, 32)
      : [];
    if (caps.includes(RESUME_CAPABILITY) &&
        (!instanceProtocol || typeof msg.runtimeEpoch !== "string" ||
         !/^[a-zA-Z0-9_-]{16,128}$/.test(msg.runtimeEpoch))) {
      safeClose(conn.ws, 4002, "invalid runtime epoch");
      return;
    }
    if (
      !caps.includes("agent-loop-v1") ||
      (instanceProtocol &&
        (!caps.includes(INSTANCE_CAPABILITY) ||
          typeof msg.browserId !== "string" ||
          !BROWSER_ID_RE.test(msg.browserId)))
    ) {
      safeClose(
        conn.ws,
        4002,
        "browser identity and required capabilities missing",
      );
      return;
    }
    conn.browserId = instanceProtocol ? msg.browserId : null;
    const endpointId = conn.browserId
      ? `${conn.keyId}.${conn.browserId}`
      : conn.keyId;
    const prev = this.conns.get(endpointId);
    const resumable = caps.includes(RESUME_CAPABILITY);
    const newTask = Boolean(prev && msg.resume && !prev.agentTurn &&
      !prev.seenTasks?.has(msg.resume.taskId) && msg.resume.phase === "waiting" && msg.resume.round === 1);
    const requestMatches = msg.resume && (newTask || msg.resume.phase === "terminal" ||
      (typeof msg.resume.requestId === "string" &&
       (msg.resume.requestId === prev?.currentRequestId && msg.resume.round === prev.agentRound ||
        msg.resume.phase === "waiting" && msg.resume.round === (prev?.agentRound || 0) + 1)));
    const resumed = Boolean(prev && resumable && prev.runtimeEpoch === msg.runtimeEpoch &&
      prev.capabilities.includes(RESUME_CAPABILITY) && msg.resume &&
      (newTask || !(prev.agentTurn || prev.lastTaskId) || (prev.agentTurn || prev.lastTaskId) === msg.resume.taskId) &&
      typeof msg.resume.taskId === "string" && msg.resume.taskId.length > 0 && msg.resume.taskId.length <= 160 &&
      ["waiting", "executing", "terminal"].includes(msg.resume.phase) &&
      requestMatches &&
      (!prev.recoveryExpiresAt || prev.recoveryExpiresAt > Date.now()));
    if (msg.resume && !resumed) {
      const category = !prev ? "state_missing" :
        !resumable || !prev.capabilities.includes(RESUME_CAPABILITY) ? "capability_missing" :
        prev.runtimeEpoch !== msg.runtimeEpoch ? "runtime_changed" :
        typeof msg.resume.taskId !== "string" || !msg.resume.taskId.length || msg.resume.taskId.length > 160 ||
          !["waiting", "executing", "terminal"].includes(msg.resume.phase) ? "invalid_resume" :
        !newTask && (prev.agentTurn || prev.lastTaskId) && (prev.agentTurn || prev.lastTaskId) !== msg.resume.taskId ? "task_mismatch" :
        prev.recoveryExpiresAt && prev.recoveryExpiresAt <= Date.now() ? "state_expired" : "request_mismatch";
      this.log(`ext[${endpointId}]: resume rejected category=${category}`);
      if (prev) {
        this._terminate(prev, 4005, "resume identity mismatch");
        safeClose(prev.ws, 4005, "resume identity mismatch");
      }
      this._send(conn, { type: "ready", endpointId, capabilities: [RESUME_CAPABILITY],
        runtimeEpoch: msg.runtimeEpoch, resume: { status: "rejected", reason: "RESUME_STATE_MISMATCH", category } });
      safeClose(conn.ws, 4005, "resume rejected");
      return;
    }
    // A single-browser key is bound to the first instance that completes hello;
    // binding and sliding-expiry renewal are persisted by touchKey, which reads
    // the registry fresh so two racing instances cannot both win.
    if (conn.singleBrowser && !conn.browserId) {
      safeClose(conn.ws, 4003, "key requires a browser instance id");
      return;
    }
    let touched = { ok: true };
    try {
      touched = this.touchKey(conn.keyId, conn.browserId);
    } catch (err) {
      // Same rule as the heartbeat: an unreadable registry must not lock out a
      // key that verified a moment ago -- unless the key is single-browser,
      // where admitting an unchecked instance would defeat the binding.
      this.log(`ext[${endpointId}]: key registry update failed: ${err.message}`);
      if (conn.singleBrowser) touched = { ok: false, reason: "unavailable" };
    }
    if (!touched.ok) {
      this.log(`ext[${endpointId}]: refused, key ${touched.reason}`);
      if (touched.reason === "bound") safeClose(conn.ws, 4003, "key is bound to another browser");
      else if (touched.reason === "unavailable") safeClose(conn.ws, 1013, "key registry unavailable");
      else safeClose(conn.ws, 4004, touched.reason === "expired" ? "key expired" : "key revoked");
      return;
    }
    if (
      !prev &&
      [...this.conns.values()].filter((c) => c.keyId === conn.keyId).length >=
        MAX_CONNECTIONS_PER_KEY
    ) {
      safeClose(conn.ws, 4003, "too many browser instances");
      return;
    }
    if (prev) {
      prev.superseded = true;
      this.log(
        `ext[${endpointId}]: superseding previous connection of this instance`,
      );
      if (resumed) {
        clearTimeout(prev.recoveryTimer);
        for (const [id, pending] of prev.pending) {
          if (pending.method === "agent-decision") continue;
          clearTimeout(pending.timer);
          prev.pending.delete(id);
          pending.reject(Object.assign(new Error("connection replaced"), { code: "EXT_OFFLINE" }));
        }
        for (const name of ["agentTurn", "lastTaskId", "agentRound", "currentRequestId", "agentRequests", "ownerText",
          "inputSequence", "agentStopping", "deliveries", "seenTasks", "pending", "nextId"])
          conn[name] = prev[name];
        for (const pending of conn.pending.values()) clearTimeout(pending.timer);
      } else this._terminate(prev, 4001, "browser instance replaced");
      safeClose(prev.ws, 4001, "superseded by same browser instance");
    }
    clearTimeout(conn.handshakeTimer);
    conn.endpointId = endpointId;
    conn.version =
      typeof msg.version === "string" ? msg.version.slice(0, 80) : null;
    conn.build = buildIdentity(msg.build);
    conn.capabilities = caps;
    conn.browserName = browserName(msg.browserName);
    conn.platform = platformHint(msg.platform);
    conn.runtimeEpoch = resumable ? msg.runtimeEpoch : null;
    conn.deliveries ||= new Map();
    conn.ready = true;
    this.conns.set(endpointId, conn);
    this.log(
      `ext[${endpointId}]: connected (${displayName(conn)})`,
    );
    this.emit("connected", endpointId, {
      endpointId: conn.endpointId,
      keyId: conn.keyId,
      browserId: conn.browserId,
      label: conn.label,
      version: conn.version,
      capabilities: caps,
      // Computed from the authenticated previous connection, never a hello claim.
      evidenceResumeTaskId: resumed && !newTask ? msg.resume.taskId : null,
    });
    this._send(conn, {
      type: "ready",
      endpointId,
      ...(resumable ? { runtimeEpoch: conn.runtimeEpoch, recoveryWindowMs: this.recoveryMs,
        resume: { status: resumed ? "resumed" : "fresh" } } : {}),
      ...(instanceProtocol ? { upload: this.uploads.limits() } : {}),
      capabilities: instanceProtocol
        ? [
            "agent-loop-v1",
            "agent-task-start-v1",
            // Echoed only to an extension that can show follow-up replies.
            ...(caps.includes(TASK_APPEND_CAPABILITY) ? [TASK_APPEND_CAPABILITY] : []),
            INSTANCE_CAPABILITY,
            RESUME_CAPABILITY,
            RECOVERY_CAPABILITY,
            RECOVERY_FRAME_CAPABILITY,
            ...(caps.includes(RECOVERY_CLOSED_SHADOW_CAPABILITY) ? [RECOVERY_CLOSED_SHADOW_CAPABILITY] : []),
            ...(caps.includes(RECOVERY_CHILD_FRAMES_CAPABILITY) ? [RECOVERY_CHILD_FRAMES_CAPABILITY] : []),
            ATTACHMENT_CAPABILITY,
            UPLOAD_CAPABILITY,
            AGENT_MESSAGE_CAPABILITY,
            INTERRUPT_CAPABILITY,
            STEER_CAPABILITY,
            "agent-steer-v1", // Older clients still send updates in decision requests.
          ]
        : [
            "agent-loop-v1",
            ...(caps.includes(RECOVERY_CLOSED_SHADOW_CAPABILITY) ? [RECOVERY_CLOSED_SHADOW_CAPABILITY] : []),
            ...(caps.includes(RECOVERY_CHILD_FRAMES_CAPABILITY) ? [RECOVERY_CHILD_FRAMES_CAPABILITY] : []),
            ATTACHMENT_CAPABILITY,
            AGENT_MESSAGE_CAPABILITY,
            STEER_CAPABILITY,
            "agent-steer-v1",
          ],
    });
    if (resumed) {
      for (const [id, pending] of conn.pending) this._sendPending(conn, id, pending);
      this.emit("resumed", endpointId);
    }
  }

  _suspend(conn, code) {
    if (this.closing || conn.terminalTransport || [4002, 4004, 4005].includes(code) ||
        !conn.capabilities.includes(RESUME_CAPABILITY)) return false;
    if (conn.recoveryTimer) return true;
    conn.recoveryExpiresAt = Date.now() + this.recoveryMs;
    this.log(`ext[${conn.endpointId}]: recovery suspended expiresAt=${conn.recoveryExpiresAt} windowMs=${this.recoveryMs}`);
    for (const [id, pending] of conn.pending) {
      clearTimeout(pending.timer);
      if (pending.method !== "agent-decision") {
        conn.pending.delete(id);
        pending.reject(Object.assign(new Error("extension disconnected"), { code: "EXT_OFFLINE" }));
      }
    }
    conn.recoveryTimer = setTimeout(() => {
      if (this.conns.get(conn.endpointId) === conn) {
        this.log(`ext[${conn.endpointId}]: recovery expired scheduledAt=${conn.recoveryExpiresAt} firedAt=${Date.now()} delayMs=${Math.max(0, Date.now() - conn.recoveryExpiresAt)}`);
        this._terminate(conn, 4005, "recovery window expired");
      }
    }, this.recoveryMs);
    conn.recoveryTimer.unref?.();
    this.emit("suspended", conn.endpointId, { expiresAt: conn.recoveryExpiresAt });
    return true;
  }

  _terminate(conn, code, reason = "extension disconnected") {
    conn.terminalTransport = true;
    clearTimeout(conn.recoveryTimer);
    conn.recoveryTimer = null;
    if (this.conns.get(conn.endpointId) === conn) this.conns.delete(conn.endpointId);
    this._failAllPending(conn, reason);
    this.emit("disconnected", conn.endpointId, code);
  }

  _delivery(conn, msg) {
    if (!conn.capabilities?.includes(RESUME_CAPABILITY)) return true;
    if (msg.runtimeEpoch !== conn.runtimeEpoch || typeof msg.deliveryId !== "string" ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(msg.deliveryId)) return false;
    const signature = createHash("sha256").update(JSON.stringify(msg)).digest("hex");
    const previous = conn.deliveries.get(msg.deliveryId);
    if (previous) {
      if (previous.signature !== signature) {
        this._terminate(conn, 4005, "delivery identity collision");
        safeClose(conn.ws, 4005, "delivery identity collision");
        return false;
      }
      if (previous.acked) this._ackDelivery(conn, msg);
      return false;
    }
    for (const [id, entry] of conn.deliveries) {
      if (conn.deliveries.size < 256) break;
      if (entry.acked) conn.deliveries.delete(id);
    }
    if (conn.deliveries.size >= 256) {
      this._terminate(conn, 4005, "recovery delivery buffer full");
      safeClose(conn.ws, 4005, "recovery delivery buffer full");
      return false;
    }
    conn.deliveries.set(msg.deliveryId, { acked: false, signature });
    return true;
  }

  _ackDelivery(conn, msg, statusFrame) {
    if (!msg.deliveryId) return;
    const receipt = conn.deliveries.get(msg.deliveryId);
    if (receipt) {
      receipt.acked = true;
      if (statusFrame) receipt.statusFrame = statusFrame;
    }
    const current = this.conns.get(conn.endpointId);
    if (current?.runtimeEpoch === conn.runtimeEpoch) {
      if (receipt?.statusFrame && (!current.agentTurn || current.agentTurn === msg.taskId))
        this._send(current, receipt.statusFrame);
      this._send(current, { type: "task-ack", deliveryId: msg.deliveryId, runtimeEpoch: conn.runtimeEpoch });
    }
  }

  // ------------------------------------------------------------ frames

  _onMessage(conn, raw) {
    if (
      conn.ws.readyState !== conn.ws.OPEN ||
      conn.superseded ||
      (conn.endpointId && this.conns.get(conn.endpointId) !== conn)
    )
      return;
    conn.lastSeen = Date.now();
    conn.alive = true;
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      this.log(`ext[${conn.endpointId}]: dropped unparseable frame`);
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (!conn.ready && msg.type !== "hello") {
      safeClose(conn.ws, 4002, "hello required before messages");
      return;
    }

    switch (msg.type) {
      case "pong":
        return;
      case "hello":
        return this._hello(conn, msg);
      case "browser-name": {
        // Rename in Workspace while connected. Unacknowledged, idempotent.
        const name = browserName(msg.browserName);
        if (name === conn.browserName) return;
        conn.browserName = name;
        this.log(`ext[${conn.endpointId}]: browser name now ${displayName(conn)}`);
        return;
      }
      case "agent-request":
        if (!this._delivery(conn, msg)) return;
        return this._onAgentRequest(conn, msg);
      case "agent-input":
        if (!this._delivery(conn, msg)) return;
        return this._onAgentInput(conn, msg);
      case "agent-turn-end": {
        if (!this._delivery(conn, msg)) return;
        if (!conn.agentTurn || msg.taskId !== conn.agentTurn) {
          this._ackDelivery(conn, msg);
          return;
        }
        conn.lastTaskId = conn.agentTurn;
        conn.agentTurn = null;
        this.uploads.taskEnded(conn.endpointId, msg.taskId);
        // Release this task's dedup entries so the bounded set cannot evict a
        // live task's IDs just because an old finished task is still holding
        // slots.
        if (conn.agentRequests)
          for (const entry of conn.agentRequests)
            if (entry.startsWith(`${msg.taskId} `))
              conn.agentRequests.delete(entry);
        const interrupt = msg.status === "stopped" && msg.interrupt === true;
        conn.agentStopping = interrupt;
        const interruption = (msg.status === "interrupted" ||
          (msg.status === "stopped" && msg.interruption?.recoveryRemoval !== undefined)) &&
          (msg.interruption?.recoveryRemoval === undefined || conn.capabilities.includes(RECOVERY_FRAME_CAPABILITY))
          ? controlLossReceipt(msg.interruption) : undefined;
        let reported = false;
        this.emit(
          "agent-turn-end",
          {
            endpointId: conn.endpointId,
            keyId: conn.keyId,
            browserId: conn.browserId,
            taskId: msg.taskId,
            interrupt,
            ...(interruption ? { interruption } : {}),
            ...(msg.reason !== undefined
              ? { reason: END_REASONS.includes(msg.reason) ? msg.reason : "other" } : {}),
            status: ["done", "blocked", "interrupted", "stopped"].includes(
              msg.status,
            )
              ? msg.status
              : "interrupted",
            text:
              typeof msg.text === "string"
                ? msg.text.slice(0, MAX_CHAT_TEXT)
                : "",
          },
          (result) => {
            if (reported) return;
            reported = true;
            conn.agentStopping = false;
            const current = this.conns.get(conn.endpointId);
            if (!current || (current !== conn &&
                (!conn.runtimeEpoch || current.runtimeEpoch !== conn.runtimeEpoch || current.lastTaskId !== msg.taskId))) return;
            current.agentStopping = false;
            this._send(current, {
              type: "agent-stop-result",
              taskId: msg.taskId,
              ...result,
            });
          },
        );
        for (const [id, pending] of conn.pending) {
          if (pending.method !== "agent-decision") continue;
          clearTimeout(pending.timer);
          conn.pending.delete(id);
          pending.reject(Object.assign(new Error("browser task ended"), { code: "TURN_TERMINATED" }));
        }
        this._ackDelivery(conn, msg);
        return;
      }
      case "upload-start":
      case "upload-chunk":
      case "upload-end":
      case "upload-abort":
        return this._onUpload(conn, msg);
      case "agent-event":
        if (
          msg.taskId !== conn.agentTurn ||
          typeof msg.id !== "string" ||
          msg.id.length > 160 ||
          typeof msg.method !== "string" ||
          msg.method.length > 128 ||
          !["start", "end"].includes(msg.phase) ||
          Buffer.byteLength(JSON.stringify(msg)) > 32000
        ) {
          // Fixed categories only; rejected payloads and claimed task IDs stay private.
          const reason = msg.taskId !== conn.agentTurn ? "task-mismatch" :
            Buffer.byteLength(JSON.stringify(msg)) > 32000 ? "oversized" : "malformed";
          this.emit("agent-event-rejected", { endpointId: conn.endpointId, taskId: conn.agentTurn, reason });
          return;
        }
        this.emit("agent-event", {
          ...msg,
          endpointId: conn.endpointId,
          keyId: conn.keyId,
          browserId: conn.browserId,
        });
        return;
      case "resp":
      case "error":
        break;
      default:
        this.log(`ext[${conn.endpointId}]: ignored frame type=${msg.type}`);
        return;
    }

    const p = conn.pending.get(msg.id);
    if (!p) return; // late or duplicate; the timer already fired
    clearTimeout(p.timer);
    conn.pending.delete(msg.id);
    if (msg.type === "error") {
      const err = new Error(
        typeof msg.message === "string"
          ? msg.message
          : typeof msg.error === "string"
            ? msg.error
            : "extension error",
      );
      err.code =
        typeof msg.code === "string" && msg.code
          ? msg.code
          : DEFAULT_ERROR_CODE;
      err.details = msg.details;
      p.reject(err);
    } else {
      p.resolve(msg.result);
    }
  }

  // Chunked file transfer (scripts/uploads.js). Each frame is answered on the
  // same socket; the sender's ack window is the backpressure.
  _onUpload(conn, msg) {
    if (!conn.browserId) return; // Instance protocol only, as advertised.
    const ref = typeof msg.ref === "string" ? msg.ref.slice(0, 128) : undefined;
    const uploadId = typeof msg.uploadId === "string" ? msg.uploadId.slice(0, 64) : undefined;
    try {
      if (msg.type === "upload-start") {
        const started = this.uploads.start(conn, msg);
        this._send(conn, { type: "upload-ack", ref, state: "started", ...started });
      } else if (msg.type === "upload-chunk") {
        const { seq } = this.uploads.chunk(conn, msg);
        this._send(conn, { type: "upload-ack", uploadId, seq, state: "chunk" });
      } else if (msg.type === "upload-end") {
        const done = this.uploads.end(conn, msg);
        this._send(conn, { type: "upload-ack", state: "complete", ...done });
      } else {
        this.uploads.abort(conn, msg);
      }
    } catch (error) {
      const code = typeof error.code === "string" && error.code.startsWith("UPLOAD_") ? error.code : "UPLOAD_FAILED";
      if (code === "UPLOAD_IO_ERROR" || code === "UPLOAD_FAILED") this.log(`ext[${conn.endpointId}]: upload failed: ${error.message}`);
      this._send(conn, { type: "upload-ack", ...(ref ? { ref } : {}), ...(uploadId ? { uploadId } : {}), state: "failed", code });
    }
  }

  _onAgentRequest(conn, msg) {
    const reportStatus = (status) => {
      const frame = { type: "agent-status", requestId: msg.id, ...status };
      if (msg.deliveryId) return this._ackDelivery(conn, msg, frame);
      const current = this.conns.get(conn.endpointId);
      if (current === conn || (current?.runtimeEpoch && current.runtimeEpoch === conn.runtimeEpoch))
        this._send(current, {
          type: "agent-status",
          requestId: msg.id,
          ...status,
        });
    };
    if (conn.agentStopping)
      return reportStatus({ state: "failed", code: "AGENT_STOPPING" });
    let request;
    try {
      if (!conn.ready) throw new Error("Not ready");
      request = normalizeAgentRequest(msg);
      if (request.execution.mode === "recovery" &&
          (!conn.capabilities.includes(RECOVERY_CAPABILITY) ||
           !conn.capabilities.includes(RESUME_CAPABILITY) || !conn.browserId))
        throw new Error("Recovery capability was not negotiated");
      if (usesRecoveryFrameSelection(request.execution) && !conn.capabilities.includes(RECOVERY_FRAME_CAPABILITY))
        throw new Error("Recovery frame selection capability was not negotiated");
    } catch {
      return reportStatus({ state: "failed", code: "BAD_AGENT_REQUEST" });
    }
    if ((conn.agentTurn && conn.agentTurn !== msg.taskId) ||
        (!conn.agentTurn && conn.seenTasks?.has(msg.taskId)))
      return reportStatus({ state: "failed", code: "TURN_BUSY" });
    // Scope dedup to the task: the protocol only promises IDs correlate within
    // a task, so a client that restarts its counter must not have a legitimate
    // request silently swallowed by a previous task's ID. A duplicate is still
    // never enqueued twice, but it now always gets a status frame back —
    // returning silently left the extension waiting forever.
    conn.agentRequests ||= new Set();
    const dedupKey = `${msg.taskId}\u0000${msg.id}`;
    if (conn.agentRequests.has(dedupKey))
      return reportStatus({ state: "failed", code: "DUPLICATE_REQUEST" });
    if (
      request.round !==
      (conn.agentTurn === request.taskId ? conn.agentRound + 1 : 1)
    )
      return reportStatus({ state: "failed", code: "BAD_AGENT_REQUEST" });
    conn.seenTasks ||= new Set();
    if (!conn.seenTasks.has(msg.taskId) && conn.seenTasks.size >= 1024) {
      reportStatus({ state: "failed", code: "TASK_HISTORY_FULL" });
      this._terminate(conn, 4005, "task history full");
      safeClose(conn.ws, 4005, "task history full");
      return;
    }
    conn.seenTasks.add(msg.taskId);
    conn.agentRequests.add(dedupKey);
    while (conn.agentRequests.size > 100)
      conn.agentRequests.delete(conn.agentRequests.values().next().value);
    conn.agentTurn = msg.taskId;
    conn.agentRound = request.round;
    conn.currentRequestId = request.id;
    if (request.round === 1) {
      conn.ownerText = messageText(request.message);
      conn.inputSequence = 0;
    }
    this.emit(
      "agent-request",
      {
        endpointId: conn.endpointId,
        keyId: conn.keyId,
        browserId: conn.browserId,
        label: conn.label,
        text: conn.ownerText,
        chatId: msg.taskId,
        request,
      },
      reportStatus,
    );
  }

  _onAgentInput(conn, msg) {
    const reportStatus = (status) => {
      const frame = { type: "agent-input-status", taskId: msg.taskId, inputId: msg.id, ...status };
      if (msg.deliveryId) return this._ackDelivery(conn, msg, frame);
      const current = this.conns.get(conn.endpointId);
      if (current === conn || (current?.runtimeEpoch && current.runtimeEpoch === conn.runtimeEpoch))
        this._send(current, {
          type: "agent-input-status",
          taskId: msg.taskId,
          inputId: msg.id,
          ...status,
        });
    };
    if (conn.agentStopping)
      return reportStatus({ state: "failed", code: "AGENT_STOPPING" });
    let request;
    try {
      request = normalizeAgentInput(msg);
    } catch {
      return reportStatus({ state: "failed", code: "BAD_AGENT_INPUT" });
    }
    if (
      !conn.capabilities.includes(STEER_CAPABILITY) ||
      conn.agentTurn !== request.taskId
    )
      return reportStatus({ state: "failed", code: "STALE_INPUT" });
    // WS frames are ordered. This counter rejects duplicates even in very long
    // tasks, without retaining a queue of message bodies or an unbounded ID set.
    if (request.sequence !== conn.inputSequence + 1)
      return reportStatus({ state: "failed", code: "BAD_INPUT_SEQUENCE" });
    conn.inputSequence = request.sequence;
    this.emit(
      "agent-input",
      {
        kind: "input",
        endpointId: conn.endpointId,
        keyId: conn.keyId,
        browserId: conn.browserId,
        label: conn.label,
        text: messageText(request.message),
        chatId: request.taskId,
        request,
      },
      reportStatus,
    );
  }

  /** Correlated transport for a client decision; browser actions remain opaque. */
  request(endpointId, { method, params, requestId, timeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      const conn = this.conns.get(endpointId);
      if (!conn?.ready || (conn.ws.readyState !== conn.ws.OPEN &&
          !(conn.recoveryTimer && method === "agent-decision"))) {
        const err = new Error("extension not connected");
        err.code = "EXT_OFFLINE";
        err.unsent = true; // never reached the extension
        reject(err);
        return;
      }
      const ms = clampTimeout(timeoutMs);
      const id = conn.nextId++;
      const frame = {
        id,
        type: "req",
        method,
        params: params || {},
        deadline: Date.now() + ms,
      };
      if (requestId) frame.requestId = requestId;
      const pending = { method, ms, frame, resolve, reject };
      conn.pending.set(id, pending);
      if (!conn.recoveryTimer) this._sendPending(conn, id, pending);
    });
  }

  _sendPending(conn, id, pending) {
    pending.frame.deadline = Date.now() + pending.ms;
    pending.timer = setTimeout(() => {
      conn.pending.delete(id);
      pending.reject(Object.assign(new Error(`timeout waiting for ${pending.method}`), { code: "EXT_TIMEOUT" }));
    }, pending.ms);
    if (!this._send(conn, pending.frame)) {
      if (pending.method === "agent-decision" && this._suspend(conn, 1006)) return;
      clearTimeout(pending.timer);
      conn.pending.delete(id);
      pending.reject(Object.assign(new Error("send failed"), { code: "EXT_OFFLINE", unsent: true }));
    }
  }

  _send(conn, frame) {
    if (conn.ws.readyState !== conn.ws.OPEN) return false;
    try {
      conn.ws.send(JSON.stringify(frame));
      conn.lastSent = Date.now();
      return true;
    } catch {
      return false;
    }
  }

  _failAllPending(conn, reason) {
    for (const [id, p] of conn.pending) {
      clearTimeout(p.timer);
      conn.pending.delete(id);
      const err = new Error(reason);
      err.code = "EXT_OFFLINE";
      p.reject(err);
    }
  }

  // Doubles as the MV3 keepalive: Chrome 116+ resets the service-worker idle
  // timer on WebSocket activity, so this traffic is what keeps the extension
  // from being torn down at ~30s.
  _beat() {
    const firedAt = Date.now();
    const scheduledAt = this.nextHeartbeatAt;
    const delayMs = Math.max(0, firedAt - scheduledAt);
    this.nextHeartbeatAt = firedAt + HEARTBEAT_MS;
    // The key is only verified at upgrade, so without this a revoked credential
    // would keep working for as long as the socket stays open. Re-read once per
    // beat and drop connections whose keyId is gone. If the registry is
    // unreadable we keep everyone connected: a transient read error must not
    // disconnect working browsers.
    let known = null;
    try {
      known = this.loadKeys();
    } catch (err) {
      this.log(`ext: keys unreadable during beat: ${err.message}`);
    }
    for (const conn of this.conns.values()) {
      if (known && (!known[conn.keyId] || isExpired(known[conn.keyId]))) {
        const why = known[conn.keyId] ? "key expired" : "key revoked";
        this.log(`ext[${conn.endpointId || conn.keyId}]: ${why}, closing`);
        this._terminate(conn, 4004, why);
        safeClose(conn.ws, 4004, why);
        continue;
      }
      if (conn.ws.readyState !== conn.ws.OPEN) continue;
      if (!conn.alive) {
        this.log(`ext[${conn.endpointId}]: heartbeat missed, terminating scheduledAt=${scheduledAt} firedAt=${firedAt} delayMs=${delayMs} inboundAgeMs=${Math.max(0, firedAt - conn.lastSeen)} outboundAgeMs=${conn.lastSent === undefined ? "unknown" : Math.max(0, firedAt - conn.lastSent)}`);
        try {
          conn.ws.terminate();
        } catch {
          /* noop */
        }
        continue;
      }
      conn.alive = false;
      if (delayMs >= 1000)
        this.log(`ext[${conn.endpointId}]: heartbeat delayed scheduledAt=${scheduledAt} firedAt=${firedAt} delayMs=${delayMs} inboundAgeMs=${Math.max(0, firedAt - conn.lastSeen)}`);
      this._send(conn, { type: "ping", ts: Date.now() });
    }
  }

  close() {
    this.closing = true;
    clearInterval(this.heartbeat);
    for (const conn of this.conns.values()) {
      this._terminate(conn, 1001, "relay shutting down");
      safeClose(conn.ws, 1001, "relay shutting down");
    }
    for (const ws of this.wss.clients) ws.terminate();
    this.server.close();
  }
}

function clampTimeout(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return COMMAND_TIMEOUT_MS;
  return Math.min(Math.max(Math.floor(n), 1000), MAX_COMMAND_TIMEOUT_MS);
}

export { END_REASONS,
  ExtLane,
  SUBPROTOCOL,
  LEGACY_SUBPROTOCOL,
  KEY_PROTO_PREFIX,
  EXT_PATH,
  HEARTBEAT_MS,
  COMMAND_TIMEOUT_MS,
  MAX_COMMAND_TIMEOUT_MS,
  MAX_CHAT_TEXT,
  DEFAULT_ERROR_CODE,
};
