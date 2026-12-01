#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import client from "./relay-client.js";
import { taskPagesParams } from "../src/lib/task-start.js";

// Lists the pages earlier agent-started tasks of one conversation operated in
// that browser, most recently operated first, so the Agent can resume the
// right one with task-start.js `"target":"task-page"` (and its `pageRef`).
// Read-only: it opens, focuses and controls nothing.
export function parseTaskPages(args) {
  if (args.length !== 2) throw new Error("Usage: task-pages.js <endpoint> <conversation>");
  const body = { endpoint: args[0], conversation: args[1] };
  taskPagesParams(body);
  return body;
}

export async function listTaskPages(body, transport = client) {
  taskPagesParams(body);
  const response = await transport.taskPages(body);
  if (!response.body.ok) return response.body;
  if (response.body.endpointId !== body.endpoint) throw new Error("Task pages endpoint mismatch");
  // The relay already validated and bounded the browser's answer.
  if (!Array.isArray(response.body.pages)) throw new Error("Invalid task pages response");
  return { ok: true, endpointId: response.body.endpointId, pages: response.body.pages };
}

async function main() {
  try {
    const result = await listTaskPages(parseTaskPages(process.argv.slice(2)));
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
  } catch (err) {
    console.error(JSON.stringify({ ok: false, code: "TASK_PAGES_ERROR", message: err.message }));
    process.exitCode = 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
