// Agent-host HTTP entry: decisions and read-only diagnostics.
import http from "http";
import { sessionGroupFromEndpoint } from "./session-group.js";
import { C4_CHANNEL } from "./c4.js";
import {
  taskStartParams, taskStartResult, TASK_START_CAPABILITY, TASK_START_CURRENT_TAB_CAPABILITY,
  TASK_START_NOT_STARTED, TASK_START_TIMEOUT_MS, TASK_START_TASK_PAGE_CAPABILITY, TASK_PAGE_TARGET,
  TASK_PAGE_NOT_STARTED, taskPagesParams, taskPagesResult,
} from "./task-start.js";
import {
  taskAppendParams, taskAppendResult, appendIdFor, TASK_APPEND_CAPABILITY, TASK_APPEND_TIMEOUT_MS, TASK_APPEND_ERRORS,
} from "./task-append.js";
import { detailParams, detailResult, DETAIL_CAPABILITY } from "./detail-diagnostics.js";
import { diagnosticParams, diagnosticResult, DIAGNOSTICS_CAPABILITY, DIAGNOSTICS_TIMEOUT_MS } from "./diagnostics.js";

import { listen, listenOnAgentSocket, MAX_SOCKET_PATH_BYTES } from "./agent-socket.js";

const BIND = "127.0.0.1";
const BODY_LIMIT_BYTES = 256 * 1024; // params can carry a selector list, not a screenshot
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

const RELAY_ERROR_STATUS = {
  EXT_OFFLINE: 503,
  EXT_TIMEOUT: 504,
  AMBIGUOUS_ENDPOINT: 400,
  BAD_ENDPOINT: 400,
  UNKNOWN_ENDPOINT: 404,
};

class AgentLane {
  constructor({
    extLane,
    port,
    socketPath,
    log = () => {},
    monitor = null,
    exchange = null,
    incidentEvidence = null,
    taskStartTimeoutMs = TASK_START_TIMEOUT_MS,
    taskAppendTimeoutMs = TASK_APPEND_TIMEOUT_MS,
    taskSessions = null,
  }) {
    this.ext = extLane;
    this.port = port;
    this.socketPath = socketPath;
    this.log = log;
    this.monitor = monitor;
    this.exchange = exchange;
    this.incidentEvidence = incidentEvidence;
    this.taskStartTimeoutMs = taskStartTimeoutMs;
    this.taskAppendTimeoutMs = taskAppendTimeoutMs;
    this.taskSessions = taskSessions;
    this.server = http.createServer((req, res) => this._onHttp(req, res));
  }

  async listen() {
    if (this.socketPath && Buffer.byteLength(this.socketPath) > MAX_SOCKET_PATH_BYTES) {
      this.log(`Agent socket path exceeds ${MAX_SOCKET_PATH_BYTES} bytes: ${this.socketPath}. Using loopback only.`);
    } else if (this.socketPath) {
      this.socketServer = http.createServer((req, res) => this._onHttp(req, res));
      await listenOnAgentSocket(this.socketServer, this.socketPath);
    }
    await listen(this.server, this.port, BIND);
  }

  async _onHttp(req, res) {
    const url = new URL(req.url, "http://localhost");
    const reply = (status, obj) => {
      res.writeHead(status, {
        "content-type": "application/json; charset=UTF-8",
      });
      res.end(JSON.stringify(obj));
    };
    const fail = (status, code, message, extra) =>
      reply(status, { ok: false, code, message, ...extra });

    try {
      if (this.monitor?.handle(req, res, url, this.ext.status())) return;
      if (req.method === "GET" && url.pathname === "/status") {
        return reply(200, { ok: true, extensions: this.ext.status() });
      }

      if (req.method === "POST" && url.pathname === "/task/start") {
        res.setHeader("cache-control", "no-store");
        let body, params;
        try { body = await readJson(req, 128 * 1024); params = taskStartParams(body); }
        catch { return fail(400, "BAD_REQUEST", "Invalid task start request"); }
        const target = this.ext.resolve(body.endpoint);
        if (target.error) return fail(RELAY_ERROR_STATUS[target.error] || 503, target.error, "Browser unavailable");
        const capabilities = this.ext.status()[target.endpointId]?.capabilities || [];
        if (!capabilities.includes(TASK_START_CAPABILITY)) {
          return fail(409, "TASK_START_UNSUPPORTED", "This browser does not support agent task start");
        }
        // An older extension would reject the unknown field anyway; refuse here
        // so the Agent learns why and never falls back to opening a new tab.
        if (params.target === TASK_PAGE_TARGET && !capabilities.includes(TASK_START_TASK_PAGE_CAPABILITY)) {
          return fail(409, "TASK_START_TASK_PAGE_UNSUPPORTED",
            "This browser cannot resume a previous task page; update the extension. Do not open the same URL again instead: ask the user to bring that page to the front for a current-tab start, or whether a new tab is acceptable");
        }
        if (params.target === "current-tab" && !capabilities.includes(TASK_START_CURRENT_TAB_CAPABILITY)) {
          return fail(409, "TASK_START_CURRENT_TAB_UNSUPPORTED",
            "This browser cannot start a task on its current tab; update the extension or start with a URL only if a new tab fits the request");
        }
        // Recording pages per conversation is optional: an older extension
        // (whose strict schema would reject the field) simply starts without it.
        if (params.conversation && params.target !== TASK_PAGE_TARGET &&
            !capabilities.includes(TASK_START_TASK_PAGE_CAPABILITY)) delete params.conversation;
        let raw;
        try {
          raw = await this.ext.request(target.endpointId, { method: "task.start", params, timeoutMs: this.taskStartTimeoutMs });
        } catch (err) {
          const reasons = params.target === TASK_PAGE_TARGET ? TASK_PAGE_NOT_STARTED : TASK_START_NOT_STARTED;
          const notStarted = Object.hasOwn(reasons, err.code);
          const code = notStarted || ["EXT_OFFLINE", "EXT_TIMEOUT", "TASK_START_DISABLED", "TASK_START_CONFLICT", "TASK_START_REVOKED", "TASK_START_UNSUPPORTED", "BAD_PARAMS"].includes(err.code) ? err.code : "TASK_START_ERROR";
          return fail(RELAY_ERROR_STATUS[code] || (code === "BAD_PARAMS" ? 400 : code === "TASK_START_ERROR" ? 502 : 409), code,
            notStarted
              ? `Task did not start: ${reasons[code]}; do not retry automatically`
              : "Task start failed or outcome is unknown; do not retry automatically");
        }
        let started;
        try { started = taskStartResult(raw, params.requestId); }
        catch { return fail(502, "BAD_TASK_START_RESPONSE", "Invalid task start response; outcome is unknown"); }
        // The starting Core session owns this task's Stop and C4 notices.
        // An `existing` task keeps whichever owner it already has.
        // A browser thread starting a task on its own browser already owns the
        // address: record nothing, so requests and final replies take the
        // ordinary path (a handoff to itself is rejected by Core as SELF_TARGET).
        if (body.sessionGroup && this.taskSessions && !ownGroup(target.endpointId, body.sessionGroup) &&
            !(started.status === "existing" && this.taskSessions.get(target.endpointId, started.taskId)?.group)) {
          const entry = this.taskSessions.record(target.endpointId, started.taskId, { origin: "agent", group: body.sessionGroup });
          if (entry) this.log(`task-start[${target.endpointId}]: task ${started.taskId} belongs to session ${entry.group}`);
        }
        return reply(200, { ok: true, endpointId: target.endpointId, ...started });
      }

      if (req.method === "POST" && url.pathname === "/task/pages") {
        res.setHeader("cache-control", "no-store");
        let body, params;
        try { body = await readJson(req, 4096); params = taskPagesParams(body); }
        catch { return fail(400, "BAD_REQUEST", "An exact endpoint and a conversation label are required"); }
        const target = this.ext.resolve(body.endpoint);
        if (target.error) return fail(RELAY_ERROR_STATUS[target.error] || 503, target.error, "Browser unavailable");
        if (!this.ext.status()[target.endpointId]?.capabilities.includes(TASK_START_TASK_PAGE_CAPABILITY)) {
          return fail(409, "TASK_PAGES_UNSUPPORTED", "This browser does not record previous task pages; update the extension");
        }
        let raw;
        try {
          raw = await this.ext.request(target.endpointId, { method: "task.pages", params, timeoutMs: 8000 });
        } catch (err) {
          const code = ["EXT_OFFLINE", "EXT_TIMEOUT", "TASK_START_DISABLED", "TASK_START_REVOKED", "TASK_START_UNSUPPORTED"].includes(err.code)
            ? err.code : "TASK_PAGES_FAILED";
          return fail(RELAY_ERROR_STATUS[code] || 409, code, "Previous task pages are unavailable");
        }
        let listed;
        try { listed = taskPagesResult(raw); }
        catch { return fail(502, "BAD_TASK_PAGES_RESPONSE", "Invalid task pages response"); }
        return reply(200, { ok: true, endpointId: target.endpointId, ...listed });
      }

      if (req.method === "POST" && url.pathname === "/task/append") {
        res.setHeader("cache-control", "no-store");
        let params;
        try { params = taskAppendParams(await readJson(req, 64 * 1024)); }
        catch (err) {
          return fail(/too large/.test(err.message) ? 413 : 400, "BAD_REQUEST",
            /characters/.test(err.message) ? err.message : "Invalid task append request");
        }
        const target = this.ext.resolve(params.endpoint);
        if (target.error) {
          return fail(RELAY_ERROR_STATUS[target.error] || 503, target.error,
            target.error === "EXT_OFFLINE"
              ? "The browser is offline; the follow-up was NOT delivered. Tell the owner through another channel or retry later"
              : "Browser unavailable; the follow-up was NOT delivered");
        }
        if (!this.ext.status()[target.endpointId]?.capabilities.includes(TASK_APPEND_CAPABILITY)) {
          return fail(409, "TASK_APPEND_UNSUPPORTED", TASK_APPEND_ERRORS.TASK_APPEND_UNSUPPORTED[1]);
        }
        const appendId = appendIdFor(target.endpointId, params.taskId, params.text);
        let raw;
        try {
          raw = await this.ext.request(target.endpointId, {
            method: "task.append",
            params: { taskId: params.taskId, appendId, text: params.text },
            timeoutMs: this.taskAppendTimeoutMs,
          });
        } catch (err) {
          if (err.code === "EXT_OFFLINE" && err.unsent)
            return fail(503, "EXT_OFFLINE", "The browser is offline; the follow-up was NOT delivered");
          if (err.code === "EXT_OFFLINE" || err.code === "EXT_TIMEOUT") {
            this.log(`task-append[${target.endpointId}]: task ${params.taskId} outcome unknown (${err.code})`);
            return fail(504, "TASK_APPEND_UNCONFIRMED",
              "The browser did not confirm the follow-up. Re-running the same command with the same text is safe: the browser shows it at most once");
          }
          const code = Object.hasOwn(TASK_APPEND_ERRORS, err.code) ? err.code : "TASK_APPEND_FAILED";
          this.log(`task-append[${target.endpointId}]: task ${params.taskId} refused (${code})`);
          return fail(TASK_APPEND_ERRORS[code][0], code, TASK_APPEND_ERRORS[code][1]);
        }
        let appended;
        try { appended = taskAppendResult(raw, { taskId: params.taskId, appendId }); }
        catch { return fail(502, "BAD_TASK_APPEND_RESPONSE", "Invalid browser response; the follow-up outcome is unknown"); }
        this.log(`task-append[${target.endpointId}]: task ${params.taskId} ${appended.status} (${appended.count}/${appended.limit})`);
        return reply(200, { ok: true, endpointId: target.endpointId, delivered: true, ...appended });
      }

      if (req.method === "POST" && url.pathname === "/diagnostics/detail") {
        let body;
        try { body = await readJson(req, 4096); detailParams(body); }
        catch { return fail(400, "BAD_REQUEST", "An exact endpoint and no other fields are required"); }
        // This path never enters task recovery, tracing, or the generic metadata export.
        try {
          const target = this.ext.resolve(body.endpoint);
          if (target.error) return fail(RELAY_ERROR_STATUS[target.error] || 503, target.error, "Browser unavailable");
          if (!this.ext.status()[target.endpointId]?.capabilities.includes(DETAIL_CAPABILITY)) {
            return fail(409, "DETAIL_SHARE_UNSUPPORTED", "This browser does not support detailed diagnostic sharing");
          }
          const raw = await this.ext.request(target.endpointId, {
            method: "diagnostics.detail.fetch", params: {}, timeoutMs: 5000,
          });
          let result;
          try { result = detailResult(raw); }
          catch { return fail(502, "BAD_DETAIL_RESPONSE", "Invalid detailed diagnostics response"); }
          res.setHeader("cache-control", "no-store");
          const bundle = JSON.parse(result.text);
          let remoteEvidence;
          // Companion collection must not discard the already consumed, valid grant.
          try {
            remoteEvidence = bundle.schemaVersion === 2 && this.incidentEvidence
              ? this.incidentEvidence.snapshot(target.endpointId, bundle) : undefined;
          } catch { /* An absent companion is an explicit gap in the incident report. */ }
          return reply(200, { ok: true, endpointId: target.endpointId, ...result, ...(remoteEvidence ? { remoteEvidence } : {}) });
        } catch (err) {
          const code = ["EXT_OFFLINE", "EXT_TIMEOUT", "DETAIL_SHARE_UNAVAILABLE"].includes(err.code) ? err.code : "DETAIL_SHARE_ERROR";
          return fail(RELAY_ERROR_STATUS[code] || (code === "DETAIL_SHARE_UNAVAILABLE" ? 409 : 502), code, "Detailed diagnostic retrieval failed; do not retry automatically");
        }
      }

      if (req.method === "POST" && url.pathname === "/diagnostics") {
        let body, params;
        try {
          body = await readJson(req, 4096);
          params = diagnosticParams(body);
        } catch (err) {
          return fail(/too large/.test(err.message) ? 413 : 400, "BAD_REQUEST", err.message);
        }
        const target = this.ext.resolve(body.endpoint);
        if (target.error) return fail(RELAY_ERROR_STATUS[target.error] || 500, target.error, target.message);
        if (!this.ext.status()[target.endpointId]?.capabilities.includes(DIAGNOSTICS_CAPABILITY)) {
          return fail(409, "DIAGNOSTICS_UNSUPPORTED", "This browser does not support diagnostics retrieval");
        }
        let result;
        try {
          result = await this.ext.request(target.endpointId, {
            method: "diagnostics.get", params, timeoutMs: DIAGNOSTICS_TIMEOUT_MS,
          });
        } catch (err) {
          const code = ["EXT_OFFLINE", "EXT_TIMEOUT", "DIAGNOSTICS_RESET", "BAD_PARAMS"].includes(err.code) ? err.code : "DIAGNOSTICS_ERROR";
          return fail(RELAY_ERROR_STATUS[code] || (code === "DIAGNOSTICS_RESET" ? 409 : code === "BAD_PARAMS" ? 400 : 502), code, "Diagnostics retrieval failed");
        }
        try {
          const page = diagnosticResult(result, params.limit);
          if ((params.epoch !== undefined && page.epoch !== params.epoch) ||
              (params.through !== undefined && page.highWater !== params.through) ||
              page.nextCursor < params.after ||
              page.events.some(event => event.seq <= params.after ||
                ["level", "source", "task"].some(name => params[name] !== undefined && event[name] !== params[name]))) {
            return fail(502, "BAD_DIAGNOSTICS_RESPONSE", "Diagnostics response does not match the query");
          }
          return reply(200, { ok: true, endpointId: target.endpointId, ...page });
        } catch {
          return fail(502, "BAD_DIAGNOSTICS_RESPONSE", "Invalid diagnostics response");
        }
      }

      if (req.method === "POST" && url.pathname === "/decision") {
        let body;
        try {
          body = await readJson(req, BODY_LIMIT_BYTES);
        } catch (err) {
          return fail(
            /too large/.test(err.message) ? 413 : 400,
            "BAD_REQUEST",
            err.message,
          );
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return fail(400, "BAD_REQUEST", "body must be a JSON object");
        }
        const target = this.ext.resolve(body.endpoint, { allowRecovery: true });
        if (target.error)
          return fail(
            RELAY_ERROR_STATUS[target.error] || 500,
            target.error,
            target.message,
          );
        if (
          !this.exchange ||
          typeof body.id !== "string" ||
          !REQUEST_ID_RE.test(body.id) ||
          !body.decision ||
          typeof body.decision !== "object" ||
          Array.isArray(body.decision) ||
          (body.inputId !== undefined &&
            (typeof body.inputId !== "string" ||
              !REQUEST_ID_RE.test(body.inputId)))
        )
          return fail(
            400,
            "BAD_REQUEST",
            "id and a structured decision are required",
          );
        // A client that exits (timeout, kill) must not leave the decision busy.
        let answered = false;
        res.on("close", () => {
          if (!answered) this.exchange.abandon(target.endpointId, body.id);
        });
        const result = await this.exchange.respond(
          target.endpointId,
          body.id,
          body.decision,
          body.inputId,
        );
        answered = true;
        return reply(200, result);
      }

      return fail(404, "NOT_FOUND", "not found");
    } catch (err) {
      return fail(500, "INTERNAL", err.message);
    }
  }

  close() {
    this.socketServer?.close();
    this.server.close();
  }
}

function ownGroup(endpointId, group) {
  try { return group === `${C4_CHANNEL}:${sessionGroupFromEndpoint(endpointId)}`; }
  catch { return false; }
}

function readJson(req, limitBytes) {
  // Past the cap the body is DRAINED, not collected, and the socket is left
  // alive so the refusal can actually be written back -- destroying the request
  // mid-upload resets the connection and the caller sees a socket error instead
  // of the 413 that explains itself. A genuine flood still gets cut off.
  const hardKillBytes = limitBytes * 8;
  return new Promise((resolve, reject) => {
    let size = 0;
    let over = false;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limitBytes) {
        if (!over) {
          over = true;
          chunks.length = 0;
          reject(new Error("body too large"));
        }
        if (size > hardKillBytes) req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString()));
      } catch {
        reject(new Error("invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

export { AgentLane, BIND, BODY_LIMIT_BYTES, RELAY_ERROR_STATUS };
