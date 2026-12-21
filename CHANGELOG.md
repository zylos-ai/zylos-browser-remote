# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Support the sandbox Public Web route for browser extensions and a private
  Unix socket for local Agent commands.

### Changed
- Resolve component state through `ZYLOS_DIR` and keep task attachments in
  the component media directory so the host Agent can read them.
  `BROWSER_REMOTE_OBS_DIR` now changes only the observation log location.

## [0.14.1] - 2026-12-18

Upgrade together with zylos-browser-extension 0.20.4 for task file downloads up to
500 MiB. With an older extension, large downloads time out before reaching the new limit.

### Added
- Large task downloads (OPENM-1133): default upload limit 500 MiB
  (`BROWSER_REMOTE_MAX_UPLOAD_BYTES`), store 1 GiB, and a 900 s budget for
  `download-file` in the execution deadline. **Upgrade together with
  zylos-browser-extension's matching release**: an older extension times out on
  large files before reaching the new limit.
- Task download log `downloads.jsonl` (one line per file delivered to the Agent) and `name (n).ext`
  numbering for same-named files in one task (`originalName` keeps the label).
- `upload-abort` also deletes a completed upload that was not claimed (the extension will not deliver
  it), instead of keeping it for the 10-minute unclaimed TTL.
- When a task ends (`agent-turn-end`), the relay deletes that task's unclaimed uploads at once,
  finished or not.
- Document one-time task file downloads (any type; up to the advertised chunked-upload maximum, default
  500 MiB, with `upload-chunks-v1` extensions, otherwise 5,250,000 bytes) from supporting extensions and
  test private file delivery and cleanup through the existing attachment scope
  (OPENM-1133).

### Removed
- The pre-upgrade copy of `keys.json`. Browser Remote continues to use the
  existing pairing file in the component data directory (#49).

### Changed
- The SKILL.md `description` now carries only its triggers and scope; the
  details it alone held moved into the SKILL.md body.

## [0.14.0] - 2026-12-01

Upgrade together with zylos-browser-extension 0.20.0 for task-page resume
(`agent-task-page-v1`). URL and current-tab starts keep working with older
extensions; task-page starts and listing are refused with
`TASK_START_TASK_PAGE_UNSUPPORTED` / `TASK_PAGES_UNSUPPORTED`.

### Added
- Resume the page an earlier task of the same conversation left open
  (zylos-browser-extension #55): `scripts/task-start.js` / `POST /task/start`
  accept `"target":"task-page"` with a `conversation` label and an optional
  `pageRef`, and the new `scripts/task-pages.js` / `POST /task/pages` lists that
  conversation's recent task pages (title, URL, state). The relay forwards only
  a one-way digest of the label. Requires an extension advertising
  `agent-task-page-v1`; otherwise task-page starts are refused with
  `TASK_START_TASK_PAGE_UNSUPPORTED`, listing with `TASK_PAGES_UNSUPPORTED`, and
  `conversation` is dropped from URL/current-tab starts so they work as before.
  New refusal `TASK_START_NO_TASK_PAGE`; closed/changed/restricted pages reuse
  the current-tab codes with wording for the previous page.

### Changed
- Agent guidance (#45): a follow-up in the same job continues on the page that
  job already has open, even if the user restates the site name or URL. Resume
  it with `task-page` (or current-tab when the user is evidently on it), ask
  when the page or intent is unclear, never take over an unrelated current tab
  and never silently reopen the same URL. A new URL tab is for independent
  tasks or an explicit request.

### Fixed
- Pass through the extension's `TASK_START_CONTROL_LOST` (zylos-browser-extension
  #53) with a "Task did not start" reason instead of the generic
  `TASK_START_ERROR`: Chrome ended control of the new URL start tab and the
  extension could not reattach. Before, the extension reported this case as
  `TASK_START_REVOKED`, which told the Agent the browser user had refused.

## [0.13.0] - 2026-11-27

Upgrade together with zylos-browser-extension 0.19.0 (current-tab task start and
follow-up replies need both sides). URL starts keep working with any extension;
with an older extension the relay refuses current-tab starts with
`TASK_START_CURRENT_TAB_UNSUPPORTED` and follow-ups with `TASK_APPEND_UNSUPPORTED`.

### Added
- Connection status shows the extension's optional platform hint (`hello.platform`: OS, CPU architecture, browser major version) as `platform` and `platformLabel`, e.g. `macOS · arm64 · Chrome 142`, so several browsers are easier to tell apart. It is cleaned display text only. Without the field (older extensions) both are `null`, and `displayName` is unchanged.
- Agent task start can target the browser user's current tab (extension issue
  #43): `scripts/task-start.js` and `POST /task/start` accept
  `"target":"current-tab"` instead of `url`. The relay forwards it only when the
  extension advertises `agent-task-current-tab-v1` and otherwise refuses with
  `TASK_START_CURRENT_TAB_UNSUPPORTED`. New extension refusals
  (`TASK_START_NO_TAB`, `TASK_START_PAGE_RESTRICTED`, `TASK_START_SITE_DENIED`,
  `TASK_START_PAGE_NOT_READY`, `TASK_START_TAB_CLOSED`,
  `TASK_START_PAGE_CHANGED`) are passed through with a "Task did not start"
  reason. The skill and proactive-start guide explain when to use the current
  tab versus a new URL tab. URL starts are unchanged.
- Follow-up replies to an ended task (#7): the Agent can add results to the
  same task conversation after the request ended, through the C4 endpoint
  `<keyId>.<browserId>|task:<taskId>|append` (`scripts/send.js` → agent lane
  `POST /task/append` → `task.append` to that browser). Requires
  `agent-task-append-v1` on both sides (`TASK_APPEND_UNSUPPORTED` otherwise) and
  a Zylos Browser release that supports it. Delivered only when the browser
  acknowledges; offline is `EXT_OFFLINE`, an unconfirmed outcome is
  `TASK_APPEND_UNCONFIRMED` (same-text retry is safe). The browser allows it only
  for tasks answered with done/blocked, within 24 hours, at most 20 per task.
  `handoff-final.js` accepts the same route (with follow-up wording), and
  `scripts/session-group.js` maps it to the connection's session group so
  multi-session Core can send it. Resending the same text on the same task
  returns `status:"existing"`: already saved and shown earlier, not shown again.
  Final reply and decision behaviour is unchanged.

### Changed
- Refer to the connected extension as Zylos Browser in the skill, docs, and package description.

## [0.12.0] - 2026-11-24

Upgrade together with zylos-browser-extension 0.18.1 (end reasons, browser name and the execution deadline need both sides).

### Upgrade notes
- Installs already running a multi-session Core move from the shared
  `browser-remote` group to one group per browser connection
  (`browser-<keyId>.<browserId>`). Tasks in flight during the upgrade belong to
  the old group: Core rejects their final replies as cross-session, so finish or
  stop running browser tasks before upgrading (or let the owner restart them).
- Known limits, tracked as follow-ups: a session hosted by another group does not
  get Stop or progress-panel output (the extension still stops the task); the
  task-to-session map keeps 256 tasks in memory and is lost on relay restart, so an
  evicted or pre-restart agent-started task falls back to the browser's own group;
  a first request arriving before the task-start response could reach the
  browser's own group (unconfirmed, depends on extension ordering).

### Added
- `agent-turn-end.reason` from the extension (`user_stop`, `target_closed`,
  `canceled_by_user`, `recovery_expired`, `recovery_failed`, `foreign_frame`,
  `tab_closed`, `tab_moved`, `transport_lost`, `other`; anything else becomes `other`) is passed
  through to the turn-end event and stated in plain words as a `cause:` line
  in the #33 task-end notice.
- Browser names in connection status (extension issue #34): `/status` entries
  gain `browserName`, `connectionId` and `displayName` (`<name> · <first 8 of
  connection ID>`, falling back to the key label). The extension may send an
  optional `browserName` in `hello` and a `{type:"browser-name",browserName}`
  frame after a rename; older relays ignore both, and older extensions keep the
  previous label-only status. Names are stripped of control, bidi and zero-width
  characters and truncated by code point.
- Execution deadline fallback (OPENM-1425): each executing decision now has a
  wall-clock deadline 60s above the extension's round watchdog (120s + per
  action max(`timeoutMs` ?? 60s, `params.timeoutMs`) + 15s), uncapped so it
  always stays above the watchdog; recover-control / inspect-recovery-frames /
  use-current-tab rounds (no extension watchdog) get a fixed 15min. On expiry the relay frees the waiter, sends
  `agent-cancel` with reason `execution-timeout`, logs it and returns
  `EXECUTION_TIMEOUT` to the caller, so a silent extension can no longer make
  every later decision `DECISION_BUSY`.
- Multi-session Core support: each browser connection gets its own session group
  `browser-<keyId>.<browserId>` (`src/lib/session-group.js`,
  `scripts/session-group.js`, SKILL.md "Session Groups"). `--session-group` is
  passed only when the installed c4-receive declares it in
  `c4-receive-options.json` (read on every call); Core rejections are classified by
  `error.persisted` and never resent to the overall group.
- Tasks started with `scripts/task-start.js` record the starting session
  (`ZYLOS_SESSION_GROUP`). On a multi-session Core their requests reach that
  session as targeted controls. Their final replies use `scripts/handoff-final.js`,
  which sends Core's internal message asking the owning browser thread to run the
  exact `c4-send` (Core refuses `c4-send` from a thread that does not own the address).

### Fixed
- Stop reaches the session that owns the task on a Core with `session_mode` (#32):
  `c4-control enqueue` gets `--group` (and `--target-run` in multi mode) only when
  config has `session_mode` and c4-control accepts `--group`; installs without
  `session_mode` send exactly the previous arguments. A session that is not
  running gets nothing; logs now distinguish not running, Core rejection, missing
  receipt, enqueue failure and delivery timeout.
- With no reply call open, recovery requests are delivered immediately through C4
  (with reply commands and the 120 s deadline), and tasks ended by Stop or loss of
  control produce one notice with status and reason (#33). A later reply call is
  pointed at the delivered request instead of receiving it twice. A recovery push
  that C4 does not confirm is no longer recorded as delivered, so no reply call is
  pointed at a message that never arrived. This does not yet recover the request:
  the agent's next call answers the previous request and gets `STALE_DECISION`
  (as before), so a failed push still loses the recovery request (follow-up).
- A browser thread that starts a task on its own browser keeps the ordinary
  routing; `handoff-final.js` also sends directly when the caller owns the
  address, instead of a handoff Core rejects as `SELF_TARGET`.
- On a multi-session Core the progress panel only shows output from the runtime
  session of the group that owns the task (#14).

## [0.11.2] - 2026-11-19

Requires zylos-browser-extension 0.17.7 or later for a complete fix of #29 (upgrade both together).

### Fixed
- A decision no longer stays busy forever when its caller gives up (#29): when the
  `/decision` HTTP client exits, the relay releases the waiter, sends
  `agent-cancel` to the extension, and keeps the request answerable so a retry
  of the same ID gets a late result.
- `done`/`blocked` for a request that is still executing are forwarded instead
  of returning `DECISION_BUSY`, so the agent can always close the task; the
  replaced waiter returns `DECISION_SUPERSEDED`.

## [0.11.1] - 2026-11-19

### Fixed
- `task.start` waits 20 seconds for the extension instead of 5, so a page that
  loads in 5–10 seconds no longer returns a false `EXT_TIMEOUT`; the
  `/task/start` client waits 30 seconds.
- `TASK_START_PAGE_TIMEOUT` and `PAGE_UNAVAILABLE` from the extension are passed
  through instead of the generic `TASK_START_ERROR`; both mean the task did not
  start.

### Docs
- SKILL and proactive-start: for slow pages, start on a light page of the same
  origin and name the authorized target URL in the prompt.

## [0.11.0] - 2026-11-18

### Added
- Connection keys for Workspace-managed browser access: `key.js new` accepts
  `--connection <id>`, `--ttl-days <n>` and `--single-browser`, and every
  `key.js` command accepts `--json` for a single machine-readable line.
- Sliding expiry: a key with a TTL stops verifying at `expiresAt`; each
  successful handshake renews it (written at most once per hour). The
  heartbeat closes connections whose key expired (close code 4004).
- Single-browser keys: the first browser instance to complete hello is
  recorded as `boundBrowserId`; other instances are refused with close code
  4003. The bound instance can still reconnect. Keys without these fields
  behave as before (up to 32 instances).

### Changed
- `keys.json` is written atomically (temp file + rename), since handshakes
  can now update it.

## [0.10.6] - 2026-11-11

### Changed

- Add blocked-webpage discovery triggers and examples to the skill and proactive
  workflow, including unavailable local tools, incompatible interaction and
  missing login or account role. Preserve browser identity, task authorization,
  session permission and denial/Stop/revocation boundaries.
- Correct deployment guidance for Core-managed PM2 registration, use the
  environment-aware client for status checks, and align key-revocation and
  temporary transport suspension/attachment retention guidance with the existing
  implementation. Documentation only; no runtime or protocol changes.

## [0.10.5] - 2026-11-04

### Changed

- Document browser discovery and proactive task starts from other chat channels,
  including requester-to-browser selection, session permission, URL/current-tab
  boundaries, failure handling and continuation to verified completion. Clarify
  that advertised task-start support is not a permission grant. Distinguish same-ID
  retries from explicitly authorized new starts after a resolved refusal; browser
  Stop/revocation requires the browser owner's renewed consent. No runtime,
  protocol or configuration change.

## [0.10.4] - 2026-10-31

### Changed

- Make proactive browser assistance discoverable in the skill description and
  add concrete usage scenarios. Document the existing permission-gated task-start
  entry point and file-download/encrypted-video limits (#19). Documentation only;
  no runtime, protocol, configuration or browser-permission changes.

## [0.10.3] - 2026-10-24

Deploy Remote 0.10.3 before extension 0.17.2 for the paired functionality.
Older extension clients remain supported; new capabilities are negotiated and
missing build metadata appears as null.

### Added

- Accept strictly bounded optional extension build identity in hello and expose
  it through ordinary status; older or malformed claims appear as null.
- Record heartbeat scheduling delay and inbound/outbound age, recovery retention
  expiry, and bounded resume rejection categories. Preserve extension lifecycle
  timing metadata in diagnostic exports without recording page or input content.
- Negotiate closed-shadow and child-document recovery inspection coverage with
  capable extensions while retaining existing coverage for older peers.
- Add an exact-browser, capability-gated agent task start route and CLI. Validate
  explicit HTTP(S) URLs, request IDs, prompt bounds and response correlation.
  Permission and request deduplication remain extension-owned; timeouts never retry.

## [0.10.2] - 2026-10-21

### Added

- Negotiate optional recovery frame inspection and explicit candidate selection;
  validate bounded opaque candidate IDs and extension origins without receiving
  frame contents or interpreting removal decisions in Remote.
  Preserve uncertain removal receipts on failed recovery and explicit Stop.

- Negotiate bounded Agent control-recovery judgments, validate recovery request
  metadata, and reject late terminal recovery decisions without forwarding.

- Preserve scoped evidence across verified task resumes; retain valid shared
  preview bytes when optional companion metadata fails validation. Report
  bounded task-scoped rejection counts, clock gaps and merged trigger timing.

- Validate version 2 incident bundles without changing their preview bytes or
  hash. Attach bounded, sanitized Remote receipt evidence by exact endpoint and
  task/action IDs, and provide `incident-report.js` with explicit evidence gaps.

- Separate one-time detailed diagnostic snapshot retrieval through the loopback
  agent lane and `detail-diagnostics.js`. Requires extension UI consent for an
  immutable preview, validates schema and SHA-256, rejects extra parameters,
  suppresses raw errors, and never retries or persists the returned snapshot.

- Negotiate bounded same-runtime task recovery across transport disconnects and
  socket replacement. Retain exchanges, attachments and waiters; acknowledge and
  deduplicate client delivery frames; replay pending decisions only through the
  extension's existing signature validation. Runtime changes, revocation and
  recovery expiry terminate retained state. Close the previous live socket on
  resume identity mismatch and route late Stop completion to the recovered
  connection.

- Restore extension-owned terminal retry validation, reject inconsistent
  diagnostic pagination, and preserve partial-capture metadata. Relay validation
  uses bounded structure rather than duplicated browser tool/error inventories.

- Preserve bounded control-loss action receipts on interrupted browser turns.
  Terminal decision responses retain completed/uncertain outcomes without
  returning another decision request or replaying actions on a terminal retry.

- Versioned execution-chain diagnostic events and filtered JSON/NDJSON snapshot
  export. `--all` fixes an epoch and high-water cursor and reports retention,
  restart, storage, reset and export-limit gaps without claiming completeness.

- Read-only extension diagnostics retrieval through the loopback agent lane and
  `scripts/diagnostics.js`, scoped to an explicit browser endpoint. Requests use
  the existing authenticated WebSocket with a five-second deadline. Unsupported,
  disabled, offline, and timeout states remain distinct; diagnostics are not
  persisted by the relay and require no browser control grant.

## [0.10.1] - 2026-09-30

Module-system change only. No runtime, protocol or configuration change:
the HTTP/WebSocket routes, the CLI entry points, the environment variables
and `config.json` behave exactly as they did in 0.10.0, and the extension
compatibility matrix is unchanged.

### Changed

- **The whole repository is now ESM** (`"type": "module"`); `src/`,
  `scripts/`, `tools/`, `hooks/` and `test/` use `import`/`export`
  throughout. This clears the Zylos registry `CONTRIBUTING.md` prerequisite
  that previously blocked registration. Runtime behaviour is unchanged and
  no public interface moved: the HTTP/WebSocket routes, the CLI entry
  points, the environment variables and `config.json` all behave exactly as
  they did in 0.9.0. `ecosystem.config.cjs` deliberately stays CommonJS —
  PM2 reads it as a plain config file — and is imported as a default import
  where tests assert on it.
- `src/index.js` no longer decides "am I the entry point?" from
  `process.argv[1]` alone. PM2 picks ESM-vs-CommonJS from package.json
  `"type"` and loads an ESM entry through a dynamic `import()` inside its
  own wrapper, which makes `argv[1]` name the wrapper rather than this file;
  the usual check would have been permanently false under PM2 and the
  service would have started, reported healthy and never listened. The entry
  check now prefers `process.env.pm_exec_path` and compares `realpath` on
  both sides, since a symlink in the deployed path defeats a string compare.
  Verified by running the entry directly, under PM2, and as a test import.
- `src/lib/config.js` and `scripts/attachments.js` resolve their data
  directories on every call instead of at module load, and `config.js` gains
  `resetConfigCache()`. ESM evaluates every `import` before any statement in
  the importing module, so a load-time constant could no longer be
  redirected by a test setting `HOME` or `BROWSER_REMOTE_OBS_DIR` above its
  imports — the suite would have read, written and pruned the live
  `~/zylos/components/browser-remote` store instead of its temp directory.
  `config.js` exports are correspondingly `dataDir()`/`configPath()` rather
  than the former `DATA_DIR`/`CONFIG_PATH` constants.
- `scripts/relay-client.js` is now a `createClient({http, base, setTimeout,
  clearTimeout})` factory with an unchanged default singleton export. Its
  test previously re-evaluated the file's source text in a `vm` sandbox,
  which cannot execute ESM; injecting the seams as arguments tests the
  module that actually ships rather than a copy of its text.

### Upgrade notes

A normal component upgrade; no owner action is required. Node >= 20.0.0 is
unchanged. `ecosystem.config.cjs` deliberately stays CommonJS, so existing
pm2 deployments keep working — but the entry-point check in `src/index.js`
had to change for pm2 to start an ESM entry at all, so restart the component
through pm2 after upgrading rather than reloading it in place.

## [0.10.0] - 2026-09-30

Ships alongside Zylos Browser Extension 0.16.0.

### Added

- `agent-input-v1` sends additional owner messages directly to C4 during an
  active task, without a Remote-side message queue. Inputs are correlated by
  browser endpoint, task and sequence; decisions acknowledge the latest input.
- `agent-history-v1` relays public Agent commentary and limited tool activity
  from attributed Codex or Claude Code root sessions. Hidden reasoning and raw
  tool arguments or outputs are excluded. The extension can retain this public
  history locally.

- `src/lib/config.js`: optional `config.json` support for the one
  per-deployment runtime option, `activityEnabled`. Resolution order is
  explicit argument → environment variable → `config.json` → built-in
  default, so **a deployment with no `config.json` behaves exactly as
  before**. Malformed files, wrongly typed values and unknown keys warn and
  are skipped instead of failing startup. Two families stay environment-only
  on purpose: the **ports**, which are baked into `SKILL.md` `http_routes`
  and the `scripts/` CLI clients (a port moved in `config.json` would leave
  both pointing at the old one), and the **monitor trace**
  (`BROWSER_REMOTE_MONITOR`, `_MONITOR_FILE`, `_MONITOR_AGENT_DIR`), which
  `ecosystem.config.cjs` pins to `0` on every deployment — with the
  environment outranking the file, a `config.json` asking for the trace could
  never take effect under pm2. Both exclusions carry negative controls in
  `test/config.test.js`. See README "组件配置 `config.json`" and
  `docs/DESIGN.md` §3.1.
- `http_routes` declaration in `SKILL.md`: the public extension-lane route
  (`/browser-remote/*` → `127.0.0.1:3802`, prefix stripped) is now applied by
  zylos-core on install and upgrade instead of being hand-added to the
  Caddyfile. Existing deployments carry an equivalent hand-written block
  outside the managed markers and should remove it after upgrading — see
  README, "配置公网入口".
- `SKILL.md`: `config.optional` now declares the single optional setting
  (`activityEnabled`) as COMPONENT-SPEC §4 requires, and `lifecycle.preserve`
  carries `config.json` so an owner-edited file survives upgrades. The file is
  still never created empty on install.
- `AGENTS.md` / `CLAUDE.md`: engineering conventions and the release process
  as a hard gate, per the Zylos component template.
- `docs/DESIGN.md`: architecture, the two-lane exposure model, what
  `config.json` may and may not carry (§3.1, including why the ports and the
  monitor trace are environment-only), and why COMPONENT-SPEC §4.4 does not
  apply to a WebSocket-only public route.
- `test/release-consistency.test.js`: machine gate keeping the four release
  version faces (package.json, package-lock.json, SKILL.md frontmatter,
  CHANGELOG.md) in agreement, with the template's negative controls intact.
  Ported from the template's ESM original to CommonJS to match this
  repository.
- `package.json` metadata required by the component template: `homepage`,
  `bugs`, `repository`, `keywords`, `author`, `license`, `engines`.

### Changed

- Browser tasks no longer expire because of a total-duration or decision-round
  limit. Delivery and connection timeouts remain separate from task duration.
- Codex activity discovery recognizes both CLI and editor root sessions for
  the configured Agent directory, while keeping conservative task attribution.
- Decision and final-answer commands carry the latest owner input identifier
  so stale replies cannot finish a task or replay superseded actions.

### Upgrade notes

Update Remote before loading Extension 0.16.0. Existing keys and port settings
are retained. Older clients and their negotiated capabilities remain supported.
No zylos-core change is required for these features; C4 and the selected Agent
runtime still determine when a delivered follow-up is processed.

## [0.9.0] - 2026-09-28

Ships alongside Zylos Browser Extension 0.15.5 with arbitrary file uploads and
attachments that live only for the current browser task.

### Added

- Non-previewable images such as SVG and HEIC can travel as file attachments.
  Documents, spreadsheets, archives and source files preserve safe filename
  suffixes for Agent readers; original bytes remain unchanged.

### Changed

- Files belong to one browser endpoint and task across all decision rounds.
  Completion, stop, interruption, disconnect and orderly shutdown remove that
  task's temporary files without affecting other browsers.
- Confirmed intake failures also release attachments. Uncertain delivery keeps
  them until the task ends; closed tasks cannot create late files.
- Removed age-based cleanup. There is no startup sweep or periodic cleanup;
  the existing 128 MiB capacity limit still rejects new writes when full.
- Retrying a finished decision returns its terminal result instead of stale
  paths to files that have already been deleted.

### Upgrade notes

Update Remote before reloading Extension 0.15.5. Existing keys, ports and message
frames stay compatible. A later task that needs an original attachment must
upload it again. File transport does not guarantee an Agent reader for every
format.

## [0.8.0] - 2026-09-23

Adds live Agent activity to the browser panel. While a task is running the
extension can now show what the Agent is actually doing — running a command,
reading a file, searching — on the same line that previously only said the
request was queued. Purely additive: no protocol frame was removed or renamed,
and a client that does not advertise the new capability sees the 0.7.x
behaviour unchanged.

### Added

- `agent-activity-v1` capability. Clients that negotiate it receive
  `agent-activity` frames on the existing extension WebSocket, scoped to the
  task they belong to (`endpointId` + `taskId` + a monotonic `sequence`).
  Local browser actions still take precedence in the panel, and these events
  never append to chat history.
- Activity is derived from the Agent's own root session log — the Codex CLI
  rollout (located through `CODEX_HOME`, default `~/.codex`, needs `sqlite3`)
  or the Claude Code root transcript under `~/.claude/projects`. No change to
  zylos-core is required and the Monitor is not involved.
- `BROWSER_REMOTE_AGENT_DIR` selects the Agent working directory to read
  (must contain `.zylos/config.json`; defaults to `ZYLOS_DIR` or `~/zylos`,
  and follows `BROWSER_REMOTE_MONITOR_AGENT_DIR` when that is set).
- `BROWSER_REMOTE_ACTIVITY=0` turns the collector off entirely. Chat and
  browser control are unaffected by the switch.
- Requests delivered to C4 now carry an `[Browser] [Activity <id>]` marker as
  their first line, so a turn can be attributed to its browser even from a
  short preview.

### Security

- Only fixed categories and an allowlist of executable names cross the wire.
  Command arguments, file names and paths, tool output, and model reasoning
  are never sent. Side agents and thinking blocks are ignored by design.
- Attribution is deliberately conservative: an unknown marker, another
  channel, a turn that mixed channels, or a stale binding all resolve to
  `idle` rather than a guess, and a closed connection is unbound immediately.

### Performance

- Log reads only happen while a task is subscribed: new lines every 750 ms,
  session discovery refreshed every 5 s, at most 4 sessions tracked, and at
  most 1 MiB read per session per pass. An idle relay reads nothing.
- If the log is unavailable, attribution is uncertain, or the state goes
  stale, the panel falls back to the previous progress hints — the task is
  never blocked. A runtime log-format change may require updating the adapter.

## [0.7.2] - 2026-09-23

### Fixed

- `SKILL.md` still declared `version: 0.7.0` after the 0.7.1 bump. That field
  is what the component registry stamps on install, so a 0.7.1 deployment
  reported itself as 0.7.0 and `zylos upgrade --check` offered an upgrade that
  was already applied — the same package-metadata drift 0.7.1 set out to end,
  reintroduced one file over. All four version declarations (`SKILL.md`,
  `package.json`, `package-lock.json`, this file) now move together.

No runtime code changed between 0.7.1 and 0.7.2.

## [0.7.1] - 2026-09-23

Ships the agent-message, attachment-transport and browser-stop work that landed
after 0.6.1, plus the fixes from an independent read-only audit of that code.
No protocol frame was removed or renamed; clients on 0.6.x keep working.

The version number skips 0.7.0: a `v0.7.0` release was published against the
pre-audit tree, where the package still declared `0.6.1`. Reusing the number
would have left two different trees answering to it — the exact confusion the
lockfile fix below exists to prevent. 0.7.1 is the first release that carries
this code.

### Security

- Revoking a key now terminates the connections already authenticated with it.
  The key was previously checked only during the WebSocket upgrade, so a
  revoked credential kept full access for as long as its socket stayed open —
  the one lever available after a key leak did not actually stop the session.
  The heartbeat re-reads the registry and closes affected sockets with code
  `4004`. An unreadable registry disconnects nobody, so a transient read error
  cannot take working browsers offline.
- Monitor traces no longer record credentials whose field names are punctuated.
  Redaction matched exact spellings only, so `access_token`, `api_key` and
  `headers["X-API-Key"]` were written to the history file in the clear while
  `authorization` was masked. Field names are now normalized before matching,
  reusing the strategy already used for captured input. A bare `key` stays
  visible on purpose: browser keyboard actions carry `{key:"Enter"}`.

### Fixed

- An `agent-request` id reused by a later task is no longer dropped. Dedup was
  keyed on the id alone and never released when a task ended, so a client whose
  counter restarted could have a legitimate request silently discarded. Dedup is
  now scoped to `taskId` + `id`, and a duplicate always answers
  `agent-status` / `DUPLICATE_REQUEST` instead of returning nothing — the
  extension no longer waits forever on a request that was never enqueued.
- `package-lock.json` declared version `0.3.0` while the package was `0.6.1`,
  which misled SBOM and release tooling. Both now track the real version.

### Known / accepted

- An owner Stop still interrupts the runtime's current foreground turn and is
  not task-scoped across channels, as `docs/PROTOCOL.md` describes. This is a
  product decision, deliberately left unchanged in this release.

## [0.6.1] - 2026-09-20

Fixes a crash path found while reviewing 0.6.0: an exception thrown by
`ws.close()` could take the whole relay process down, dropping every connected
browser rather than the one socket involved.

29 tests, 28 pass / 1 skip.

### Fixed

- `ws.close()` is now called through a guarded `safeClose()` helper everywhere
  in `src/lib/ext-lane.js`, matching the style `_beat()` and `close()` already
  used. `close()` throws on a socket that is already torn down, and every one
  of these call sites runs inside a `message` handler or a timer callback —
  so the error escaped into the `ws` emitter as an uncaught exception and
  killed the process.
- The worst of them was the supersede path: it closes a **different** socket
  (the older, possibly half-dead instance) than the one whose message is being
  handled, so a stale peer could kill the relay for everyone by reconnecting.
  Regression test added — it reproduces as an `uncaughtException` without
  the fix.

## [0.6.0] - 2026-09-20

Several browser instances can now share one Key. Until this release `keyId`
was both the credential and the route, so a second browser connecting with the
same Key evicted the first. The route is now `endpointId = keyId.browserId`,
where `browserId` is a UUID v4 the plugin generates once per installation and
persists in `chrome.storage.local`. Instances coexist; only a reconnect of the
_same_ instance replaces its own socket.

This isolates **browser routing only**. The Agent's conversation context and
memory stay shared across every instance under the Key — two different people
sharing one Key still share a context, and should be issued two Keys instead.

28 tests, 27 pass / 1 skip.

### Added

- `src/lib/endpoint.js` — the `browserId` / `endpointId` grammar, shared by the
  WebSocket lane, the HTTP lane, the CLIs, C4 reply routes and trace parsing.
- `browser-instance-v1` capability and WebSocket subprotocol
  `zylos-browser-remote.v3`. `hello` carries `browserId`; `ready` returns the
  authenticated `endpointId`, which the plugin verifies before enabling chat.
- Per-Key connection limit of 32 instances, close code `4003` when exceeded,
  and a 10-second handshake deadline.
- `test/browser-instances.test.js` — registry isolation, replacement semantics,
  limits and handshake validation.

### Changed

- Identity is fixed by the authenticated socket at handshake and is immutable
  for that socket's lifetime; routing metadata sent in later frames is ignored.
- Close code `4001` now means "this same instance was replaced", not "another
  connection took this Key".
- `scripts/decision.js`, `scripts/reply-route.js` and the generated
  `replyCommands` take `<endpointId>` where they previously took `<keyId>`.
  `agent-trace` and the monitor report per instance.

### Upgrade Notes

**Upgrade Remote before the plugin.** New plugins offer only v3, and an old
Remote rejects them outright — there is no downgrade path. During rollout this
Remote still accepts v2 plugins on the separate bare-`keyId` route, so an
existing 1.3.0 plugin keeps working unchanged; a v2 connection cannot replace
a v3 instance.

Ports (3802 / 3803), data directory layout and `keys.json` are unchanged; no
re-pairing. Hand-installed deployments upgrading from 0.3.x must also repoint
`~/zylos/pm2/ecosystem.config.cjs` `script` from `relay/server.js` to
`src/index.js` — see the 0.5.0 notes.

## [0.5.0] - 2026-09-20

Closes the last open item from the component-spec pass (issue #1, item 6):
the implementation modules now live under `src/`, so the declared entry point
and the tree below it are both spec-shaped. 0.4.0 shipped `src/index.js` as a
shim over `relay/server.js`; that indirection is gone.

No relay, extension-protocol, or CLI behavior changes. Same 24 tests, same
23 pass / 1 skip, before and after.

### Changed

- `relay/server.js` → `src/index.js`; the other seven modules
  (`agent-exchange`, `agent-lane`, `agent-trace`, `ext-lane`, `keys`,
  `monitor-input`, `monitor`) → `src/lib/`. The 0.4.0 shim is deleted — after
  the move there is only one file, so the indirection has nothing to bridge.
  `main()` stays exported and the `require.main === module` self-start is
  unchanged.
- `ecosystem.config.cjs` `script` → `src/index.js`, matching `package.json`
  `main`/`start` and `SKILL.md` `entry` (which already pointed there in
  0.4.0). All four declarations now agree.
- Requires updated across `test/`, `tools/`, `scripts/`. Two paths needed a
  depth change rather than a rename, because the modules moved one level
  deeper: `agent-exchange.js`'s `../scripts/*` requires, and the
  `__dirname`-relative lookup of the `monitor/` UI assets in `monitor.js`.
  The latter is not a `require` and so resolves only at request time — it was
  caught by the monitor test, not by module loading.

### Upgrade Notes

Ports (3802 extension lane / 3803 agent lane), data directory layout, wire
protocol and `keys.json` are unchanged; no re-pairing.

Hand-installed deployments that are launched by a machine-local
`~/zylos/pm2/ecosystem.config.cjs` need that file's `script` path — and the
`fs.existsSync` guard above it, if present — repointed at `src/index.js` in
the same batch as the file sync, then verified with a real restart. A stale
guard path silently de-registers the service at the next container restart
rather than failing visibly. See "部署路径注意事项" in the README.

## [0.4.0] - 2026-09-20

First released version. Everything before this was developed in place on
`main` and installed by hand, never tagged — so `zylos add zylos-ai/zylos-browser-remote`
could not resolve a release to install. This release exists to make the
component installable and to close the gaps against
[`COMPONENT-SPEC.md`](https://github.com/zylos-ai/zylos-component-template)
tracked in issue #1.

No relay, extension-protocol, or CLI behavior changes. The only edit to a
runtime file wraps `relay/server.js`'s existing startup block in a `main()`
function so a second entry point can reach it; the block's contents and its
`require.main === module` trigger are unchanged.

### Added

- `hooks/post-install.js` — creates the data directory, `logs/` (which
  `ecosystem.config.cjs` already pointed `error_file`/`out_file` into) and
  `observations/`, all 0700. Does not mint a connection key; keys are issued
  on request via `scripts/key.js`.
- `hooks/pre-upgrade.js` — backs up `keys.json` before an upgrade. Keys are
  stored as sha256 digests, so a lost `keys.json` cannot be reconstructed and
  every paired extension would have to be re-paired by hand.
- `hooks/post-upgrade.js` — creates `logs/` on installs that predate it, and
  tightens any data directory or `keys.json` left at permissive modes by an
  older version.
- `hooks/configure.js` — spec §5.2 conformance. The component declares no
  `config.required` items, so zylos collects nothing and this hook is a no-op
  in practice; it is the landing spot if a setting is ever added.
- `CHANGELOG.md`, `LICENSE` (MIT) — required by spec §2.1.
- `src/index.js` — the entry point the spec asks for (issue #1, item 6).
  It is a shim: it re-exports `relay/server.js` and, when run as the process
  main, calls the `main()` it now exports. See "Why the implementation is not
  in `src/index.js`" in the README for why the implementation stays put —
  short version: `~/zylos/pm2/ecosystem.config.cjs` uses the existence of
  `relay/server.js` as its registration switch, and losing that file
  de-registers the service silently at the next container restart.

### Changed

- Unit tests moved from `tools/*.test.js` to `test/*.test.js` to match the
  spec layout and the `zylos-lark` reference component; `npm test` updated to
  match. `tools/smoke.js` and `tools/test-cli.js` stay in `tools/` — they are
  end-to-end harnesses, not unit tests, and are still run by `npm test`.
  Same 24 tests pass before and after the move.
- `SKILL.md` declares `lifecycle.hooks`, and its `version` (stale at 0.3.0)
  now matches this release.

### Changed (continued)

- `package.json` `main`/`start` and `SKILL.md` `entry` now point at
  `src/index.js`. `ecosystem.config.cjs` intentionally still launches
  `relay/server.js` directly — that is the path that has been running in
  production, and the shim adds nothing to it.

### Known gaps

- The implementation modules live in `relay/` rather than the spec's
  `src/lib/`. The declared entry point is now spec-shaped, but the tree
  below it is not. Moving those files is safe in principle — nothing outside
  the repository references them — but it is a wide rename with no user-
  visible benefit, so it is left for a later release.

### Upgrade Notes

Existing hand-installed deployments need no action. The service entry, ports
(3802 extension lane / 3803 agent lane), data directory layout and wire
protocol are unchanged, and `keys.json` is preserved across upgrades — no
re-pairing of connected extensions is required.
