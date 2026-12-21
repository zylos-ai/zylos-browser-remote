// Private Agent-host HTTP client for decisions and status.
//
// Built as a factory so the timeout behaviour can be tested deterministically.
// Under CommonJS the test read this file's source text and ran it through
// `vm.runInNewContext` with a fake `require`/`module`/`setTimeout` injected;
// ESM source cannot be executed that way. Injecting the same seams as plain
// arguments is both simpler and stronger -- the test now exercises the module
// that actually ships rather than a re-evaluated copy of its text.
import http from "http";
import { agentSocketPath, isSocket, MAX_SOCKET_PATH_BYTES } from "../src/lib/agent-socket.js";
import { attachmentPath } from "../src/lib/media.js";

function defaultBase() {
  return `http://127.0.0.1:${process.env.BROWSER_REMOTE_AGENT_PORT || 3803}`;
}

/**
 * @param {Object} [deps] test seams; every one defaults to the real thing
 * @param {Object} [deps.http] node:http, or a stub exposing `request`
 * @param {string} [deps.base] agent lane origin
 * @param {Function} [deps.setTimeout]
 * @param {Function} [deps.clearTimeout]
 * @returns {{BASE: string, status: Function, decision: Function}}
 */
function createClient(deps = {}) {
  const {
    http: httpImpl = http,
    base: explicitBase,
    setTimeout: setTimer = setTimeout,
    clearTimeout: clearTimer = clearTimeout,
  } = deps;

  function call(method, pathname, body) {
    const override = explicitBase ?? process.env.BROWSER_REMOTE_AGENT_URL;
    const base = override || defaultBase();
    const file = agentSocketPath();
    const useSocket = !override && Buffer.byteLength(file) <= MAX_SOCKET_PATH_BYTES && isSocket(file);
    return new Promise((resolve, reject) => {
      const url = new URL(pathname, base);
      if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
        reject(new Error(`refusing non-loopback agent lane ${url.host}`));
        return;
      }
      const data = body === undefined ? null : JSON.stringify(body);
      const waitingForExecution = pathname === "/decision";
      const detailed = pathname === "/diagnostics/detail";
      // /task/start waits on the relay's own 20s task-start timeout, so it must
      // not give up first.
      // /task/append waits on the relay's 10s extension acknowledgement.
      const timeoutMs = pathname === "/task/start" ? 30000 : pathname === "/task/append" ? 20000 : 10000;
      let timer;
      const req = httpImpl.request(
        {
          ...(useSocket ? { socketPath: file } : { host: url.hostname, port: url.port }),
          path: url.pathname,
          method,
          timeout: 0,
          headers: data
            ? {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(data),
              }
            : {},
        },
        (res) => {
          let b = "", bytes = 0;
          if (detailed) res.setEncoding?.("utf8");
          res.on("data", (c) => {
            bytes += Buffer.byteLength(c);
            if (detailed && bytes > 16 * 1024 * 1024) {
              b = "";
              clearTimer(timer);
              res.destroy();
              reject(new Error("Detailed diagnostic response exceeds limit"));
              return;
            }
            b += c;
          });
          res.on("end", () => {
            clearTimer(timer);
            let parsed;
            try {
              parsed = JSON.parse(b, (_, value) => {
                const file = attachmentPath(value);
                if (file) value.path = file;
                return value;
              });
            } catch {
              parsed = {
                ok: false,
                code: "BAD_RESPONSE",
                message: detailed ? "Invalid detailed diagnostics response" : b.slice(0, 200),
              };
            }
            resolve({ status: res.statusCode, body: parsed });
          });
          res.on("error", (err) => {
            clearTimer(timer);
            reject(err);
          });
        },
      );
      // Bound connecting/sending, but let an accepted command wait for browser
      // execution or task completion for as long as it needs. Keep the same request.
      if (waitingForExecution) req.once("finish", () => clearTimer(timer));
      req.on("error", (err) => {
        clearTimer(timer);
        if (err.code === "ECONNREFUSED" || (useSocket && err.code === "ENOENT")) {
          resolve({
            status: 0,
            body: {
              ok: false,
              code: "RELAY_DOWN",
              message: `relay not listening at ${useSocket ? file : base} (pm2 status zylos-browser-remote)`,
            },
          });
        } else {
          reject(err);
        }
      });
      timer = setTimer(() => {
        req.destroy(
          Object.assign(
            new Error(
              `Relay HTTP ${waitingForExecution ? "request delivery" : "response"} timed out after ${timeoutMs}ms; delivery is unknown, do not automatically resend`,
            ),
            {
              code: waitingForExecution
                ? "RELAY_REQUEST_TIMEOUT"
                : "RELAY_RESPONSE_TIMEOUT",
            },
          ),
        );
      }, timeoutMs);
      if (data) req.write(data);
      req.end();
    });
  }

  return {
    get BASE() { return explicitBase ?? (process.env.BROWSER_REMOTE_AGENT_URL || defaultBase()); },
    status: () => call("GET", "/status"),
    taskStart: (body) => call("POST", "/task/start", body),
    taskAppend: (body) => call("POST", "/task/append", body),
    taskPages: (body) => call("POST", "/task/pages", body),
    diagnostics: (body) => call("POST", "/diagnostics", body),
    detailDiagnostics: (body) => call("POST", "/diagnostics/detail", body),
    decision: (body) => call("POST", "/decision", body),
  };
}

// The singleton the CLI clients in scripts/ import; unchanged in behaviour.
const client = createClient();

export { createClient };
export default client;
