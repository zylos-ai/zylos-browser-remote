# Start Browser Work From Another Chat Channel

Use this path for an authorized web task received outside the extension, such
as "search this site for me" or "fill this form using my logged-in browser".
Reuse an incoming extension decision's replyCommands instead when one exists.
Do not start another task to replace an active, stopped or uncertain task.

## Consider A Blocked Webpage Step

Use discovery when a webpage step in an existing task cannot be completed with
the current browser or tools, even when the user did not explicitly request the
extension. Typical triggers are unavailable browser automation, incompatible
page interaction, missing login or account role, or a proposed manual step.
Before recommending borrowed credentials, elevated roles, manual work or giving
up, check whether an authorized connected browser offers a workable path.

Examples:

- A test-environment template review needs an administrator session. Before
  proposing promotion of a test account or asking the administrator to click
  through it, discover connected browsers and check the existing trusted mapping
  and task scope. If the administrator has authorized that browser for this
  review, use its existing session through the workflow below. Do not infer the
  signed-in account or its role from a label or online status; verify only the
  relevant page state after authorization. A final approval still needs whatever
  confirmation the task's side effects require.
- A local browser cannot operate a page. Consider the connected browser as an
  alternative execution path before asking the user to perform the step. First
  reconcile any partial or uncertain effects in the original attempt; do not
  blindly replay a submit or launch a competing task. If the failure was a site denial,
  browser-owner Stop or revocation, do not change browser or tool to evade it.

Prefer the browser path when identity, task authority, compatibility and the
target are established. Reuse existing explicit authorization; ask only for
missing information or required consent. The browser owner must enable session
permission themselves. If no authorized connection is usable, explain that
specific limitation and offer other permitted options. Discovery is not a login,
account-role check or permission grant, and does not itself start browser work.

Distinguish the Zylos owner (who establishes trusted requester/endpoint mappings)
from the browser owner (the person controlling permission and Stop in that
browser). They can be the same person, but a requester or Zylos owner cannot
override a different browser owner's refusal.

## Discover And Select

Run from the installed browser-remote skill directory. Use the bundled client
so discovery respects BROWSER_REMOTE_AGENT_URL / BROWSER_REMOTE_AGENT_PORT and
the loopback-only agent-lane boundary:

```bash
node --input-type=module <<'EOF_STATUS'
import client from './scripts/relay-client.js';
const response = await client.status();
console.log(JSON.stringify(response.body, null, 2));
if (response.status !== 200 || response.body?.ok !== true) process.exitCode = 1;
EOF_STATUS
```

Read `extensions`, keyed by composite `endpointId` (`keyId.browserId`). Select a
connected endpoint mapped to the requester and authorized for this task. Accept
only an explicit owner confirmation of the exact endpoint/browser in a trusted
owner conversation, or an existing owner-confirmed mapping in memory that records
the requester, exact endpoint and allowed scope. A trusted owner can identify
their own browser or explicitly authorize a named requester to use it; being the
owner alone does not identify which of several endpoints is theirs. Honor later
revocations. Never persist connection-key plaintext in that mapping.
Keep a confirmed mapping in the host's private per-user memory/reference record,
including who confirmed it and the source conversation/message. A missing record
is not evidence of authorization. When asking the owner privately, send only the
requester's identity, the permission decision needed and minimal target context;
do not forward group history, private page contents or credentials.

Status has no owner or requester-mapping field. Labels, capability support and a
browser's session-permission switch do not establish identity or delegation. If
no trusted mapping exists, do not start: ask the owner privately to establish it.
For a non-owner's request, seek owner authorization rather than asking that person
to connect a browser or assuming the owner's connected browser is available.
If several authorized mapped browsers are possible, resolve the selection in a
private owner context. Do not expose endpoint IDs, labels or other users' browser
metadata in a group. Do not use a bare keyId or the first available connection.

Require `connected: true` and capability `agent-task-start-v1`. Starting on
the user's current tab also requires `agent-task-current-tab-v1`. A capability
means implementation support, not that the session permission is enabled;
`/status` does not report that permission. The extension checks it on start.
If `agentTurn` indicates an active exchange, preserve it and its evidence;
do not launch a competing task. An absent agentTurn does not guarantee idle:
the extension can still reject a start with TASK_START_CONFLICT.

If a trusted mapping exists but its browser is offline, ask its owner privately
to reconnect that Zylos Browser. If browsers are online but none is
authorized for this requester, report missing authorization and seek the owner
privately; do not suggest merely connecting another extension. If the capability
is missing, explain the compatibility requirement.
Do not alter services, keys or permissions as a workaround.

## Choose The Target And Start Once

`task-start.js` starts the task on one of three targets. Decide from the
conversation; the extension does not ask the browser user again. First decide
whether the request continues an earlier job of this conversation (see
"Continue The Same Job" below); a continuation never starts by URL just because
the user restated the site.

- **The user's current tab** (`"target":"current-tab"`): the task works on the
  tab the browser user is looking at when the start arrives (the active tab of
  the focused normal Chrome window), without opening, reloading or navigating
  it. Use it when the user refers to the page in front of them ("this page",
  "the form I'm on", "continue here"), is already on the page the task needs,
  or has state in that tab that a new tab would lose: a logged-in or
  multi-step session, a half-filled form, uploaded files, a selected filter.
- **The page an earlier task left** (`"target":"task-page"`, with
  `conversation` and optional `pageRef`): the extension re-acquires a tab that
  an earlier task of this conversation operated, by its recorded tab and
  document, whether or not it is in front. Use it to continue a job after the
  previous task ended. Requires `agent-task-page-v1`.
- **A new tab at a URL** (`"url":"https://..."`): the extension opens its own
  task tab. Use it for an independent new task or when the user asks for a new
  page, when the task does not depend on what they are looking at now, or when
  it should not disturb their current tab. Use a URL supplied by the user or already established in this
  task's authorized context. Do not invent a URL or assume that a new tab
  preserves an unsaved form or the state of an existing tab.

When the conversation is ambiguous, ask which page they mean rather than
guessing. `/status` is not a list of open pages, and current-tab cannot pick a
background tab or a tab by URL. Only pages this conversation's tasks operated
can be resumed in the background (task-page); any other page the user brings
to the front.

### Continue The Same Job

Treat an instruction as a continuation when the conversation shows it carries
on the same job ("continue", "fill in the remaining two", "back to the form
page"), even if it restates the site name, page name or URL. Example: the
previous task filled half of a form on A and ended; the user switched to B to
read something and now says "fill in the remaining two fields". Resume A with
`"target":"task-page"` (no `pageRef`: the most recently operated page). Do not
ask which page when the conversation already makes it clear, do not use B, and
do not open A's URL again.

To resume a page the user names among several the job touched (the task worked
on A, then C; "go back to the form page" means A), list them:

```bash
node scripts/task-pages.js '<endpointId>' '<conversation>'
```

The answer is `{ok:true,endpointId,pages:[{pageRef,title,url,operatedAt,state}]}`,
newest first, at most five. Title and URL are what the task saw then, not what a
changed tab shows now. Pass the single matching `available` page's `pageRef`.
If several pages match (same title), none does, or it is `closed`, `changed` or
`unavailable`, ask the user. TASK_PAGES_UNSUPPORTED means an older extension.

The extension verifies before acting that the page is still open, still the
same document (a reload, cross-document navigation or browser unload counts as
changed; hash or History changes do not) and still permitted by site rules and
session permission. A refusal opens nothing and does not fall back to another
page; tell the user and let them choose. With an older extension
(TASK_START_TASK_PAGE_UNSUPPORTED) ask the user to bring the page to the front
and use current-tab, or confirm that a new tab is acceptable.

`conversation` is a stable label for the originating conversation, the same for
every start and follow-up there, such as channel plus chat ID from the reply
route (`lark:oc_123`). Send it on every start so the pages are recorded. The
relay forwards only a one-way digest; with an extension lacking
`agent-task-page-v1` it is dropped and the start proceeds normally. If the browser lacks
`agent-task-current-tab-v1`, the relay refuses with
TASK_START_CURRENT_TAB_UNSUPPORTED; do not switch to a URL start unless a new
tab genuinely fits the request (it will not carry the existing page's state).

Every existing protection still applies to a current-tab start: the browser
owner's "Allow Agent to start tasks" setting, site access rules (denied and
sensitive sites), restricted pages (browser pages, the Chrome Web Store,
private/incognito windows), the browser user's Stop at any time, and the
session and consent rules below. The extension checks them on the tab itself
and refuses rather than opening a new tab instead.

The one allowed URL substitution is for slow pages: when the authorized URL is a heavy
page that may not load within the extension's start limit (about 10 seconds,
`TASK_START_PAGE_TIMEOUT`), start on a light page of the same origin, such as its
home page, and put the authorized URL in `prompt` for the task to open. The
origin must not change.

Generate one fresh lowercase UUID v4 (for example with
`node -e 'console.log(require("node:crypto").randomUUID())'`). Substitute that ID,
the selected exact endpoint, and the actual authorized URL and goal below:

```bash
node scripts/task-start.js '<endpointId>' '<requestId>' <<'EOF_TASK'
{"prompt":"Search this site and report the matching results","url":"https://example.com/"}
EOF_TASK
```

or, for the tab the user is on:

```bash
node scripts/task-start.js '<endpointId>' '<requestId>' <<'EOF_TASK'
{"prompt":"Finish the upload form I have open: add the title and submit it for review","target":"current-tab"}
EOF_TASK
```

Send only `prompt` (nonblank, at most 8000 characters), exactly one of `url`
(at most 4096 characters, without credentials or whitespace),
`"target":"current-tab"` or `"target":"task-page"`, plus `conversation` and,
for task-page only, `pageRef`, in stdin JSON. Preserve the exact request ID and
payload for any explicit retry; never retry automatically.

Handle outcomes without guessing whether work ran:

- TASK_START_DISABLED: ask the browser owner to enable "Allow Agent to start tasks this
  session" in the extension if they want this workflow. Do not enable it yourself.
- TASK_START_UNSUPPORTED or UNKNOWN_ENDPOINT: explain the specific
  missing connection/capability; do not silently choose another endpoint.
- EXT_OFFLINE: the browser is unavailable, possibly after the request was sent.
  Unless delivery is positively known not to have occurred, treat the outcome
  as unknown and do not resend or start another task.
- TASK_START_CONFLICT: the browser cannot accept this start. Causes include an
  active task, an incognito/missing active tab, a changed payload under the same
  request ID or a full start-record cache. Do not assume only an active task.
- TASK_START_REVOKED: treat this as a refusal from the browser side. Causes include
  the browser owner pressing Stop, disabling permission, changing connection
  settings, or the startup task tab being closed, moved or lost. Do not infer an
  accidental context change.
  Check known outcomes and partial effects. A new start requires that browser
  owner's renewed explicit request or consent; the original requester's request
  alone is insufficient, even when an earlier mapping remains recorded.
- TASK_START_CONTROL_LOST: the task did not start because Chrome ended browser
  control of the new task tab (the debugger detached, often because another
  extension embedded its frame) and the extension could not reattach. This is
  not a refusal by the browser user; the tab was left open. Do not retry
  automatically. Tell the user what happened; with their go-ahead a new start
  may be tried, or they can disable the interfering extension on that site.
- TASK_START_PAGE_TIMEOUT or PAGE_UNAVAILABLE: the task did not start; the start
  page did not load in time (or could not open) and its tab was closed. Do not
  retry automatically. With the user's go-ahead, a new start may use a light page
  of the same origin as `url` and name the authorized target in `prompt`.
- Current-tab refusals: the task did not start, no page control was taken and
  no tab was opened. Tell the user the specific reason; do not retry
  automatically and do not fall back to a URL start on your own.
  - TASK_START_NO_TAB: no focused normal Chrome window with an active tab.
  - TASK_START_PAGE_RESTRICTED: the tab is a browser, Chrome Web Store,
    private/incognito or other page the extension cannot operate.
  - TASK_START_SITE_DENIED: the browser owner's site access rules deny that
    site. Only the owner can change the rule in the extension; never reopen the
    page elsewhere to get around it.
  - TASK_START_PAGE_NOT_READY: the tab was still loading or could not be read
    yet; the user can ask again once it has loaded.
  - TASK_START_TAB_CLOSED / TASK_START_PAGE_CHANGED: the tab was closed, or it
    navigated, reloaded or moved to another window while the start was checked.
    For a task-page start: the previous page was closed, or reloaded, navigated
    to another document or unloaded, so its unsaved state is gone.
  - TASK_START_NO_TASK_PAGE: this conversation has no recorded page in that
    browser (none operated, a browser restart, permission turned off, or an
    unknown `pageRef`).
- RELAY_DOWN (connection refused): the start was not delivered to the relay;
  report service unavailability, not an unknown browser execution result.
- A timeout, transport error or invalid response can have an unknown outcome.
  Report uncertainty; do not resend as if the first request never happened.

Do not automatically retry any refusal. Failed starts can be cached by request ID,
so the same ID can return its previous refusal after the cause is resolved. Once
the refusal and any partial effects are understood, the cause has been resolved,
no conflicting task remains, and the user explicitly requests a new start, use a
fresh request ID for that new logical start. Recheck the same owner mapping and
permission requirements. After REVOKED or browser Stop, also obtain the browser
owner's renewed explicit consent; resolving a technical cause or getting another
request from the requester does not replace it. Never use a new ID to evade a
refusal, revocation, completed/stopped task, or unknown outcome. For an explicit retry of the same
logical start (especially an uncertain one), retain the identical ID and payload.

## Continue To Verified Completion

`started` or `existing` acknowledges acceptance, not task completion. The
extension creates the task page (or pins the user's current tab) and sends its
first decision request through C4. For a current-tab start, that request
carries the tab's page context; take control with `use-current-tab` and its
`contextId`, as for a request sent from the extension panel. The extension
re-checks the tab, window, URL and document before acting; if the user closed
or navigated the tab in the meantime, that tool call fails and the page is not
reopened. Continue that SAME task using the delivered endpoint, current request ID,
replyInputId when supplied, tool schemas and replyCommands. The start request ID
is not a substitute for the subsequent decision request ID. Do not create a
second loop or poll the browser to obtain observations.

Read returned evidence and verify the requested result before claiming success.
Send the terminal reply through the supplied correlated C4 reply command. When
also reporting back to the originating chat, report confirmed outcomes only and
respect that channel's audience; do not copy private browser contents into a
group merely because the request started there.
