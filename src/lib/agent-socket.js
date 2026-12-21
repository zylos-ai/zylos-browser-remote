import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { dataDir } from "./config.js";

export const MAX_SOCKET_PATH_BYTES = 107;

export function agentSocketPath() {
  return path.resolve(dataDir(), "run", "agent.sock");
}

export function isSocket(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false })?.isSocket() === true;
}

export function listen(server, ...address) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(...address);
  });
}

function probe(file) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(file);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", (error) => {
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT") resolve(false);
      else reject(error);
    });
    socket.setTimeout(1000, () => {
      socket.destroy();
      reject(new Error(`Timed out checking agent socket ${file}`));
    });
  });
}

export async function listenOnAgentSocket(server, file) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const existing = fs.lstatSync(file, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isSocket() || await probe(file)) {
      throw new Error(`Agent socket path already in use: ${file}`);
    }
    const current = fs.lstatSync(file, { throwIfNoEntry: false });
    if (current?.dev === existing.dev && current.ino === existing.ino) {
      try {
        fs.unlinkSync(file);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  }
  await listen(server, file);
  fs.chmodSync(file, 0o600);
}
