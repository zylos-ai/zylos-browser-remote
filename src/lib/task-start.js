import { createHash } from "node:crypto";
import { ENDPOINT_RE, BROWSER_ID_RE } from "./endpoint.js";
import { validFullGroup } from "./task-sessions.js";

export const TASK_START_CAPABILITY = "agent-task-start-v1";
// Advertised by extensions that can start a task on the browser user's current
// tab (`target: "current-tab"`) instead of opening a new tab at `url`.
export const TASK_START_CURRENT_TAB_CAPABILITY = "agent-task-current-tab-v1";
export const CURRENT_TAB_TARGET = "current-tab";
// Advertised by extensions that remember, per Agent conversation, the pages
// earlier agent-started tasks operated (extension issue #55): starts may carry
// `conversation`, `target: "task-page"` resumes one of those pages and
// `task.pages` lists them.
export const TASK_START_TASK_PAGE_CAPABILITY = "agent-task-page-v1";
export const TASK_PAGE_TARGET = "task-page";
const PAGE_REF_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// The extension opens the task tab and waits up to 10s for the page before it
// answers, so the default leaves room for a slow page on top of that.
export const TASK_START_TIMEOUT_MS = 20000;

// Definite outcomes where no task started. Each says why, so the Agent can tell
// the user without guessing. Except TASK_START_CONTROL_LOST (the URL start tab is
// left open), the extension took no page control and opened nothing that remains.
export const TASK_START_NOT_STARTED = {
  TASK_START_PAGE_TIMEOUT: "the start page did not load and its tab was closed",
  PAGE_UNAVAILABLE: "the start page did not load and its tab was closed",
  TASK_START_NO_TAB: "the browser has no focused normal window with an active tab",
  TASK_START_PAGE_RESTRICTED: "the current tab is a browser, private or protected page that the extension cannot operate",
  TASK_START_SITE_DENIED: "the browser owner's site access rules deny the current tab's site",
  TASK_START_PAGE_NOT_READY: "the current tab is still loading or could not be read yet",
  TASK_START_TAB_CLOSED: "the current tab was closed before the task started",
  TASK_START_PAGE_CHANGED: "the current tab navigated, reloaded or moved before the task started",
  TASK_START_NO_TASK_PAGE: "this conversation has no recorded task page in that browser (or not the named one)",
  // Extension issue #53: Chrome detached the debugger (target_closed), typically
  // because another extension embedded its frame; this is not a user refusal.
  TASK_START_CONTROL_LOST: "Chrome ended browser control of the new task tab (debugger detached, not a refusal by the browser user) and the extension could not reattach; the tab was left open",
};
// The same refusals for `target: "task-page"`, worded for the recorded page.
export const TASK_PAGE_NOT_STARTED = {
  ...TASK_START_NOT_STARTED,
  TASK_START_PAGE_RESTRICTED: "the previous task page is now a browser, private or protected page that the extension cannot operate",
  TASK_START_SITE_DENIED: "the browser owner's site access rules now deny the previous task page's site",
  TASK_START_PAGE_NOT_READY: "the previous task page could not be read yet",
  TASK_START_TAB_CLOSED: "the previous task page was closed",
  TASK_START_PAGE_CHANGED: "the previous task page was reloaded, navigated to another document or unloaded by the browser, so its unsaved state is gone",
};

/**
 * The opaque key the extension files a conversation's task pages under. The
 * Agent passes a stable label for its chat (for example the channel and chat ID
 * of its reply route); only this one-way digest leaves the relay.
 */
export function conversationKey(label) {
  if (typeof label !== "string" || !label.trim() || label.length > 512 || /[\u0000-\u001f\u007f]/.test(label)) {
    throw new Error("Invalid conversation");
  }
  return createHash("sha256").update(`zylos-browser-remote/conversation\0${label}`).digest("hex").slice(0, 32);
}

export function taskStartParams(body) {
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some(key => !["endpoint", "requestId", "prompt", "url", "target", "conversation", "pageRef", "sessionGroup"].includes(key)) ||
      (body.sessionGroup !== undefined && !validFullGroup(body.sessionGroup)) ||
      typeof body.endpoint !== "string" || !ENDPOINT_RE.test(body.endpoint) || !body.endpoint.includes(".") ||
      typeof body.requestId !== "string" || !BROWSER_ID_RE.test(body.requestId) ||
      typeof body.prompt !== "string" || !body.prompt.trim() || body.prompt.length > 8000 ||
      // Exactly one target: a URL for a new task tab, or the user's current tab.
      (body.url === undefined) === (body.target === undefined)) throw new Error("Invalid task start request");
  // sessionGroup is relay-local routing (the starting Core session); it is
  // never forwarded to the extension. The conversation label is forwarded only
  // as its digest.
  const conversation = body.conversation === undefined ? {} : { conversation: conversationKey(body.conversation) };
  if (body.pageRef !== undefined && (body.target !== TASK_PAGE_TARGET ||
      typeof body.pageRef !== "string" || !PAGE_REF_RE.test(body.pageRef))) throw new Error("Invalid task page reference");
  if (body.target === TASK_PAGE_TARGET) {
    // Resuming is always scoped to one conversation's pages.
    if (!conversation.conversation) throw new Error("A task-page start needs the conversation");
    return { requestId: body.requestId, prompt: body.prompt, target: TASK_PAGE_TARGET, ...conversation,
      ...(body.pageRef === undefined ? {} : { pageRef: body.pageRef.toLowerCase() }) };
  }
  if (body.target !== undefined) {
    if (body.target !== CURRENT_TAB_TARGET) throw new Error("Invalid task start target");
    return { requestId: body.requestId, prompt: body.prompt, target: CURRENT_TAB_TARGET, ...conversation };
  }
  if (typeof body.url !== "string" || body.url.length > 4096 || !/^https?:\/\//.test(body.url) ||
      /[\u0000-\u0020\u007f]/.test(body.url)) throw new Error("Invalid task start request");
  let url;
  try { url = new URL(body.url); } catch { throw new Error("Invalid task start URL"); }
  if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password) {
    throw new Error("Invalid task start URL");
  }
  return { requestId: body.requestId, prompt: body.prompt, url: body.url, ...conversation };
}

export function taskPagesParams(body) {
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some(key => !["endpoint", "conversation"].includes(key)) ||
      typeof body.endpoint !== "string" || !ENDPOINT_RE.test(body.endpoint) || !body.endpoint.includes(".")) {
    throw new Error("Invalid task pages request");
  }
  return { conversation: conversationKey(body.conversation) };
}

const PAGE_STATES = ["available", "closed", "changed", "unavailable"];
// Bounded, display-only data from the browser: what the earlier task saw.
export function taskPagesResult(result) {
  if (!result || typeof result !== "object" || Array.isArray(result) || Object.keys(result).join() !== "pages" ||
      !Array.isArray(result.pages) || result.pages.length > 5) throw new Error("Invalid task pages response");
  return {
    pages: result.pages.map(page => {
      if (!page || typeof page !== "object" || Array.isArray(page) ||
          Object.keys(page).some(key => !["pageRef", "url", "title", "operatedAt", "state"].includes(key)) ||
          typeof page.pageRef !== "string" || !PAGE_REF_RE.test(page.pageRef) ||
          typeof page.url !== "string" || page.url.length > 4000 ||
          typeof page.title !== "string" || page.title.length > 300 ||
          !Number.isSafeInteger(page.operatedAt) || page.operatedAt < 0 ||
          !PAGE_STATES.includes(page.state)) throw new Error("Invalid task pages response");
      return {
        pageRef: page.pageRef, title: page.title, url: page.url,
        operatedAt: new Date(page.operatedAt).toISOString(), state: page.state,
      };
    }),
  };
}

export function taskStartResult(result, requestId) {
  if (!result || typeof result !== "object" || Array.isArray(result) ||
      Object.keys(result).some(key => !["requestId", "taskId", "status"].includes(key)) ||
      result.requestId !== requestId || typeof result.taskId !== "string" || !BROWSER_ID_RE.test(result.taskId) ||
      !["started", "existing"].includes(result.status)) throw new Error("Invalid task start response");
  return { requestId: result.requestId, taskId: result.taskId, status: result.status };
}
