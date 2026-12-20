# Design: Universal Cross-Harness MCP Server & Shared Local Feedback Broker (`answer-me-with-html`)

## 1. Intent and Why

Today on `mcp-app-reply`, `answer-me-with-html` ships an MCP server (`src/mcp.js`, bundled to `skills/answer-me-with-html/scripts/am-mcp.mjs`) built on `@modelcontextprotocol/sdk` and `@modelcontextprotocol/ext-apps` (SEP-1865). Direct **Send** and **Send all** work inside **Antigravity** because Antigravity implements both `ui://` iframe rendering (`io.modelcontextprotocol/ui`) and `ui/message` (`app.sendMessage()`).

Other agent harnesses either lack inline `ui://` rendering, lack `ui/message`, or gate MCP Apps behind incomplete/optional extensions:
- **DeepSeek Harness (`dsh`)**: Built-in `@deepseek-ai/dsh-mcp-client` is tool-only (`stdio` / `streamable-http`). Inline `ui://` rendering requires third-party plugins (`@sugarforever/dsh-mcp-apps` / `@openma/dsh-mcp-apps`) and is absent in CLI sessions.
- **Grok Build (`grok`)**: Supports `stdio` / `streamable-http` MCP (`~/.grok/config.toml`, `.mcp.json`, `.claude-plugin`), and falls back to plain text in terminal/TUI contexts where iframe rendering is unavailable.
- **OpenAI Codex (`codex`)**: Supports `stdio` / `streamable-http` MCP (`~/.codex/config.toml`, `.codex-plugin/plugin.json`), defaults `tool_timeout_sec` to 60s, and has tracked unresolved `${PLUGIN_ROOT}` expansion issues in plugin `.mcp.json` as well as incomplete GUI `enable_mcp_apps` rendering (`#21019`, `#28912`).
- **Claude Code (`claude`)**: Anthropic's coding CLI/IDE harness, which uses `.claude-plugin` + `.mcp.json` and exposes `AskUserQuestion` in pure CLI skill mode.

To avoid maintaining per-harness MCP servers while eliminating UI capability gaps:
1. **Keep one universal MCP server (`am-mcp`)** implementing standard MCP (`stdio`) + SEP-1865.
2. **Keep native `ui/message` only when the host supports it** (e.g. Antigravity); **every host without `ui/message` opens the rendered page in the user's browser** over a **single shared, high-performance local HTTP Broker** (`127.0.0.1`).
3. **Wait comfortably while the user reads the full page**: after opening the browser, the Agent calls `am_wait_reply` (long-timeout event-driven wait with `notifications/progress` heartbeats and an explicit in-page **Done / No comments** button for instant exit).
4. **Guarantee strict multi-harness routing**: when multiple harnesses run concurrently, the browser page defaults to the exact harness session that rendered it, displays a live **Send to** selector, and routes feedback **exclusively** over IPC to the user-selected harness session.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **One universal MCP binary (`am-mcp.mjs` / `am mcp`)** used across Antigravity, DeepSeek Harness, Grok Build, OpenAI Codex, and Claude Code with zero per-platform server forks.
- **Shared lightweight local Broker (`src/mcp-broker.js`)**:
  - One loopback `node:http` listener (`127.0.0.1:0`) shared across all active `am-mcp` processes.
  - Persistent local IPC (`\\.\pipe\...` on Windows, `<amHome>/broker.sock` on POSIX) between each `am-mcp` process and the Broker.
  - Zero polling on the hot path (event-driven `Promise` wakeup + OS socket close detection + lazy `fs.watch` only while SSE tabs are open).
  - Automatic idle shutdown once all harness sessions and open browser streams close (no zombie daemon).
- **Exclusive multi-harness message routing**:
  - Every `am-mcp` registers `{ sessionId, clientName, label, cwd, pid, pagesDir }` on MCP initialization.
  - Browser tabs default strictly to `originSessionId`, show an explicit **Send to** selector listing live sessions (`<harness> · <workspace>`), and refuse silent fallback to another harness if the selected session goes offline (`409 session_offline`).
- **Full-reading-pace reply delivery (`am_wait_reply` + `am_get_feedback`)**:
  - `am_render` returns immediately (non-blocking) with the clickable `brokerUrl` so the user always sees the link even if auto-open is disabled.
  - Whenever `am_render` opens the browser (`open: true`), the Agent follows up with `am_wait_reply({ page_id })` (default `timeout_seconds = 600`s / 10 min, max `3600`s, `notifications/progress` every `15`s) so the user can read the entire HTML and send comments when ready.
  - An explicit **Done** button (`"完成阅读"` / `"Done"`) in the browser bar immediately wakes `am_wait_reply` (`status: 'done'`) when the user finishes reading without comments.
  - Any feedback sent when no `am_wait_reply` is active stays queued in the target `am-mcp` session and is immediately returned by `am_get_feedback` or the next `am_wait_reply`.
- **Clean fallback when `ui://` lacks `ui/message`** *(Author Call — see Section 6)*:
  - Hosts with `io.modelcontextprotocol/ui` + `hostCapabilities.message` (Antigravity) stay inside the native MCP App viewer (`app.sendMessage()`).
  - Hosts with `io.modelcontextprotocol/ui` whose `ui/initialize` reports no `message` capability automatically degrade the iframe to an **"Opened in browser"** launcher card and open `brokerUrl` in the browser once via `am_app_open_browser` (eliminating split-brain state between iframe and browser).
- **Declarative per-harness packaging & setup**:
  - Add `skills/.mcp.json` (Claude Code + Grok Build compatible).
  - Update `cordis.patch.yml` to default-mount both the skill (`@deepseek-ai/dsh-skill-filesystem`) and MCP client (`@deepseek-ai/dsh-mcp-client`) with `toolCallTimeoutMs: 1800000`.
  - Provide `am-mcp.mjs install <codex|grok|antigravity|claude|dsh|print>` (`src/harness-install.js`) writing resolved absolute paths and generous tool timeouts (`tool_timeout_sec = 1800` for Codex, `6000` for Grok) into `config.toml`.

### Non-Goals
- Remote / cross-machine HTTP MCP transport (`streamable-http` server mode) — all target harnesses support local `stdio`, which also gives clean per-session identity and lifecycle signals.
- Replacing `am serve` CLI behavior (`am serve` remains unchanged for manual `--lan` / `--tailscale` / `--public-url` sharing).
- Bundling `am video` playback inside the MCP App viewer.

### Anti-Goals
- Polling disk files in a timer loop to pass messages between browser, Broker, and `am-mcp`.
- Silently routing feedback to another running harness when the original harness disconnects.
- Weakening `src/csp.js` or `src/serve.js` opaque-origin `SANDBOX` and capability-token protections.
- Creating symlinks or `node_modules` inside `skills/` (must pass `test/install.test.js` and `scripts/smoke-install.mjs`).

---

## 3. Approaches Considered

### Approach A (Not Selected): Per-Session Ephemeral Loopback HTTP Server
Each `am-mcp` process starts its own `http.createServer()` on `127.0.0.1:0` upon its first `am_render`.
- **Pros:** No IPC or single-broker bootstrap; physical port isolation.
- **Why not selected:** Opening N concurrent harnesses starts N separate HTTP servers, and a browser tab cannot display or switch among multiple active harnesses from one unified selector.

### Approach B (Selected): Single Shared Local HTTP Broker + Persistent IPC Session Registry
A single lightweight detached Broker process (`am-mcp.mjs --broker`) listens on one loopback HTTP port (`127.0.0.1:0`) and one local IPC endpoint (`\\.\pipe\...` / `broker.sock`). Every `am-mcp` connects over a persistent duplex NDJSON socket, registers its harness identity, and receives feedback pushed exclusively to its `sessionId`.
- **Pros:** Single HTTP port and single live-reload watcher pool across the entire machine; survives closing one harness while others remain open; browser shows a unified live **Send to** selector across all active harnesses; zero polling.
- **Tradeoffs:** Requires atomic single-instance Broker bootstrap, cross-platform IPC (Windows Named Pipe vs POSIX Unix socket), and strict `pageToken` + `sessionId` validation.

---

## 4. Architecture and Detailed Specification

```text
+-------------------+      stdio (MCP)      +--------------------+
| Harness A (Codex) | <-------------------> | am-mcp (Session A) | --+
+-------------------+                       +--------------------+   |
                                                                     | Persistent NDJSON IPC
+-------------------+      stdio (MCP)      +--------------------+   | (Named Pipe / Unix Socket)
| Harness B (DSH)   | <-------------------> | am-mcp (Session B) | --+--> +------------------------+
+-------------------+                       +--------------------+        | Shared Local Broker    |
                                                                          | (am-mcp.mjs --broker)  |
+-------------------+      stdio (MCP)      +--------------------+   |    | 127.0.0.1:<port>       |
| Harness C (Grok)  | <-------------------> | am-mcp (Session C) | --+    +------------------------+
+-------------------+                       +--------------------+                    ^
                                                                                      | Same-origin fetch / SSE
                                                                                      v (Origin: null, HMAC token)
                                                                          +------------------------+
                                                                          | Browser Tab            |
                                                                          | Target: [Codex · repo] |
                                                                          +------------------------+
```

### 4.1 Shared Local Broker (`src/mcp-broker.js`)

#### Identity, Paths, and Discovery
- All IPC and lock paths are derived from `resolve(amHome(env))` (hashed into `homeId = sha256(resolvedHome).slice(0, 16)`):
  - **Windows IPC path:** `\\\\.\\pipe\\am-mcp-broker-${homeId}`
  - **POSIX IPC path:** `join(runtimeDir, 'broker.sock')` (`0o600` inside `0o700` dir; falls back to `checkedTempHome({ create: true })` if `amHome` path exceeds 96 bytes for `sockaddr_un.sun_path`).
  - **Lock directory:** `join(runtimeDir, 'broker.lock')` (atomic `mkdirSync` lock with stale-lock recovery after `3000ms` if lock owner PID is dead).
  - **Discovery metadata:** `join(runtimeDir, 'broker.json')` written atomically (`0o600`), containing `{ pid, port, secret, ipcPath, startedAt }`.
- `runtimeDir` is `amHome` when writable, falling back to `checkedTempHome({ create: true })` on `EACCES`/`EPERM`.

#### Atomic Single-Instance Bootstrap & Lifecycle
1. `ensureBroker({ env, scriptPath })` attempts `connectIpc(ipcPath)` (`300ms` timeout) + `hello` handshake. If successful, returns `{ port, secret, ipcPath }`.
2. Otherwise acquires `broker.lock` (retrying briefly if held by a racing sibling; stale lock removed if owner PID is dead or >5s old).
3. Inside the lock: probes `connectIpc(ipcPath)` a second time (double-checked locking). On POSIX `ECONNREFUSED`, unlinks stale `broker.sock`.
4. Spawns `process.execPath` `[scriptPath, '--broker', '--home', resolvedHome]` with `detached: true`, `windowsHide: true`, `stdio: ['ignore', 'pipe', 'pipe']`, waits for the single JSON readiness line `{ port, secret, ipcPath }` (up to `3000ms`), destroys/unrefs child streams, and calls `child.unref()` so `am-mcp` never hangs on exit.
5. **Broker Shutdown (Zero Zombies):**
   - Tracks `sessions` (`Map<sessionId, SessionRecord>`) and `sseClients` (`Set<res>`).
   - Whenever `sessions.size === 0` and `sseClients.size === 0`, starts an idle shutdown timer (`DEFAULT_IDLE_MS = 10_000`, overrideable via `AM_BROKER_IDLE_MS` for tests).
   - Cancels timer on new session or HTTP activity; when timer fires with `sessions.size === 0`, closes HTTP server, IPC server, and removes `broker.json` and `broker.sock`.
   - Handles `SIGINT` / `SIGTERM` cleanly.

#### IPC Wire Protocol (NDJSON over Net Socket)
- **Session -> Broker:**
  - `{ type: 'register', sessionId, clientName, label, cwd, pid, pagesDir }` -> stores `SessionRecord` bound to this socket; broadcasts updated session list to `/te/` SSE clients.
  - `{ type: 'register_page', sessionId, pageId, filePath, pagesDir }` -> records `{ filePath, pagesDir, pageId, originSessionId: sessionId }` keyed by `pageToken` (pages stored in `tempHome` or custom `pagesDir` resolve reliably without disk scanning).
  - `{ type: 'ack', id, ok, status, error? }` -> acknowledges delivery of a `deliver` frame.
- **Broker -> Session:**
  - `{ type: 'registered', sessionId, port, baseUrl }`
  - `{ type: 'deliver', id, pageId, fileName, messageId, kind, panelId, markdown, fromOrigin }` -> Broker awaits `{ type: 'ack', id, ... }` (`2000ms` timeout) before replying `200` to the browser HTTP `POST`. (`kind` is `'panel' | 'batch' | 'done'`).
- **Disconnect handling:** When the IPC socket emits `close` or `error`, Broker immediately removes that `sessionId` from `sessions`, fails any in-flight `deliver` acks for that session, broadcasts updated session list to `/te/` SSE clients, and evaluates the idle shutdown timer.

#### HTTP Surface & Security Model (Reusing `src/serve.js` Primitives)
The Broker runs `node:http` bound strictly to `127.0.0.1:0` with `src/serve.js` security headers (`HEADERS`, `SANDBOX`, `hostAllowed` restricted to `LOOPBACK_HOST`, `validFileName`, `pageToken`, `timingSafeEqual`):

| Route | Method | Auth / Origin Check | Behavior |
|---|---|---|---|
| `/p/<token>/<file>` | `GET` / `HEAD` | Loopback `Host`, `Sec-Fetch-Dest: document` (if sent), valid `pageToken` | Resolves `file` via registered `pageRecord` / `pagesDir`, reads `mcp-state/<pageId>.json`, injects `withLiveReload` + `data-am-save` + `data-am-broker` + `data-am-state`, serves HTML. |
| `/e/<token>/<file>` | `GET` | `Origin: null` (if sent), `Sec-Fetch-Dest: empty` (if sent), valid `pageToken` | Live reload SSE stream watching `pagesDir` only while open (`liveStreams`). |
| `/r/<token>/<file>` | `PUT` / `OPTIONS` | `Origin: null`, `Sec-Fetch-Dest: empty`, `application/json`, `<= 64 KiB`, valid `pageToken` | Persists `reply`, `remark`, `sent` atomically into `<amHome>/mcp-state/<pageId>.json` (matching page version). |
| `/t/<token>/<file>` | `GET` | `Origin: null`, `Sec-Fetch-Dest: empty`, valid `pageToken` | Returns `{ originSessionId, sessions: [...] }` for the target dropdown. |
| `/te/<token>/<file>` | `GET` | `Origin: null`, `Sec-Fetch-Dest: empty`, valid `pageToken` | Lightweight SSE stream emitting `event: targets` whenever active sessions change (zero polling from browser). |
| `/m/<token>/<file>` | `POST` / `OPTIONS` | `Origin: null`, `Sec-Fetch-Dest: empty`, `application/json`, `<= 128 KiB`, valid `pageToken` | Validates `targetSessionId` is online in `sessions`; sends `deliver` over that single session's IPC socket; returns `200 { ok: true, sessionId, label, status }` or `409 { ok: false, error: 'session_offline', sessions }`. |

**Why explicit Done button instead of `pagehide` beacon:** `pagehide` fires on `F5` / manual browser refresh as well as live-reload; firing `'done'` on `pagehide` would falsely abort `am_wait_reply` whenever a reader refreshes the page. An explicit **Done** button in `.am-reply-bar` avoids false cancellations.

**Helper Sharing:** Extract shared security/SSE helpers (`HEADERS`, `SANDBOX`, `LOOPBACK_HOST`, `pageToken`, `validFileName`, `tokenMatches`, `withLiveReload`, `liveStreams`, `resolvePage`) into `src/serve-core.js` (re-exported by `src/serve.js`) so `src/serve.js` and `src/mcp-broker.js` share one audited implementation.

---

### 4.2 MCP Server & Session Logic (`src/mcp.js` + `src/mcp-broker-client.js`)

#### Session Identity & Labeling
On `server.server.oninitialized`:
- Reads `clientInfo = server.server.getClientVersion()` (`{ name, version }`) and `clientCaps = server.server.getClientCapabilities()`.
- Normalizes `harnessName` (`antigravity`, `codex`, `deepseek`/`dsh`, `grok`, `claude`, else `clientInfo?.name || 'mcp-client'`).
- Computes `label`: `${displayHarness} · ${basename(cwd) || 'workspace'}` (disambiguating duplicate labels by PID suffix).
- Connects to the Broker asynchronously (retried lazily on `am_render` if startup had not completed).

#### Hybrid `ui://` vs Browser Delivery Logic
Let `uiCap = getUiCapability(server.server.getClientCapabilities())` and `uiSupported = Boolean(uiCap?.mimeTypes?.includes(RESOURCE_MIME_TYPE))`:

1. **`uiSupported === false`** (Codex CLI, Grok TUI, plain `@deepseek-ai/dsh-mcp-client`, Claude Code, or Codex GUI without `enable_mcp_apps`):
   - `am_render` registers the page with the Broker and obtains `brokerUrl`.
   - **Auto-open policy** *(Author Call)*: Opens `brokerUrl` via cross-platform `openUrl(url)` (`open` / `cmd /c start ""` / `xdg-open`, mockable in tests) when:
     - `args.open === true`, OR
     - `args.open !== false` AND `config.values.open !== false` AND `!activeEnv.CI` AND `activeEnv.AM_NO_OPEN !== '1'` AND `activeEnv.AM_NO_OPEN !== 'true'` AND `!hasRetryWarnings(result)` (same safety rule as `shouldOpen` in `src/cli.js`).
   - Returns `content` with `✓ <filePath>`, `link: <brokerUrl>`, `target: <label>`, warnings, and explicit instructions:
     - Output a brief summary and the clickable `brokerUrl`.
     - Whenever `opened === true` (or when `args.open !== false` and awaiting feedback), call `am_wait_reply({ page_id })` so the user can read the entire HTML and reply seamlessly.
     - Note: in `SKILL.md` always-on mode, pass `open: false` so background summaries do not pop browser tabs or stall turns.
2. **`uiSupported === true`** (Antigravity, `dsh-mcp-apps`, Grok Web/Desktop, Codex GUI with `enable_mcp_apps`):
   - `am_render` still registers the page with the Broker (`brokerUrl` included in `structuredContent`), and does **not** auto-open the browser unless `args.open === true`.
   - To handle the `ui://` protocol gap (`McpUiClientCapabilities` only advertises `mimeTypes`, not `hostCapabilities.message`):
     - Known native `ui/message` hosts (e.g., `clientInfo.name` matching `antigravity` or `claude`) receive instructions tailored to inline interactive panes (no `am_wait_reply` prompt).
     - Other `ui://` hosts receive neutral instructions: use inline controls if Send buttons appear, otherwise switch to the opened browser tab and call `am_wait_reply({ page_id })`.
   - Inside `src/mcp-viewer/viewer.js` after `app.connect()`:
     - **If `hostCaps?.message` is truthy:** keep native `app.sendMessage()` unchanged, plus optional `"Open in Browser"` link (`app.openLink({ url: brokerUrl })`).
     - **If `hostCaps?.message` is falsy:** degrade the iframe cleanly to an **"Opened in browser"** status card with a clickable **"Open in Browser"** button and call `am_app_open_browser({ pageId, renderId })` once per render *(Author Call — avoids unsynced dual UIs)*.

#### Tool Surface (`src/mcp.js`)
1. **`am_render`** (existing params + `open: z.boolean().optional()`):
   - Render, patch, open, or `{}` entrypoint modes work identically, plus registering each page with the Broker and returning `{ pageId, title, fileName, filePath, state, brokerUrl, sessionId, opened, ... }`.
   - In `patch` mode, overwriting the HTML file triggers Broker `liveStreams` SSE `changed`, reloading open browser tabs in place while preserving scroll position and `mcp-state`.
2. **`am_wait_reply`** (model-visible):
   - `inputSchema`: `{ page_id: z.string().optional(), timeout_seconds: z.number().int().min(1).max(3600).optional() }` (default `600` seconds = 10 min).
   - Behavior:
     - Checks this session's in-memory `feedbackQueue` first (filtering by `page_id` if provided). If matching item(s) exist, drains and returns them immediately.
     - Otherwise awaits an event-driven waiter on this session's `EventEmitter`.
     - If `extra._meta?.progressToken` is present, sends `notifications/progress` every `15s` (`progress`, `total: timeout_seconds`, `message: 'Waiting for browser feedback…'`) to prevent idle timeouts on clients honoring `resetTimeoutOnProgress`.
     - On IPC `deliver`:
       - If `kind === 'done'`: returns non-error `{ content: [{ type: 'text', text: 'Reader finished reviewing without comments.' }], structuredContent: { status: 'done', pageId } }`.
       - Otherwise (`'panel'` / `'batch'`): drains matching item(s) and returns their `# Re: ...` Markdown in `content[0].text` + `{ status: 'received', items }`.
     - On `timeout_seconds` expiry: returns non-error `{ content: [{ type: 'text', text: 'No reply received within 600s. The page remains open in the browser; call am_wait_reply to continue waiting or am_get_feedback later.' }], structuredContent: { status: 'timeout', pageId: page_id ?? null, brokerUrl } }`.
3. **`am_get_feedback`** (model-visible):
   - `inputSchema`: `{ page_id: z.string().optional(), peek: z.boolean().optional() }`.
   - Non-blocking read/drain of `feedbackQueue` for **this session only**.
4. **`am_list_pages`**: unchanged.
5. **App-only tools (`visibility: ['app']`)**:
   - Existing: `am_app_list_pages`, `am_app_get_page`, `am_app_save_state`.
   - New: `am_app_open_browser({ pageId, renderId? })` (deduplicated per `renderId` so reopening history cards does not re-pop tabs; opens `brokerUrl` via `openUrl`).

---

### 4.3 Browser Runtime & Target Harness Selector (`src/runtime/state-sync.js`, `src/runtime/reply.js`, `src/themes/base.css`, `src/languages/*.js`)

1. **`createStateSync` (`src/runtime/state-sync.js`)**:
   - Parses `document.body.dataset.amBroker` (`{ submit, targets, targetEvents, originSessionId, originLabel, pageId }`) alongside `window.__amMcp`, `data-am-save`, and `localStorage`.
2. **Target Selector & Send Channel (`src/runtime/reply.js`)**:
   - `canSend = Boolean(mcp?.canSend || broker?.submit)`.
   - `deliverReply(payload)`:
     - If `mcp?.canSend`: calls `mcp.sendMessage(payload.markdown)`.
     - Else if `broker?.submit`: sends `fetch(broker.submit, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ targetSessionId: selectedTargetId, messageId: payload.messageId, markdown: payload.markdown, pageId: broker.pageId, kind: payload.kind, panelId: payload.panelId }) })`.
     - On `409` (`session_offline`): updates live sessions list, marks target offline, throws error so button shows `ui.targetOffline` and **does not** mark items sent.
   - **Target Selector & Done Button (when `broker` is active)**:
     - `.am-reply-bar` (and `.am-reply` dialog) displays `<label>` + `<select class="am-target-select">` (`aria-label={ui.sendTo}`), defaulted strictly to `broker.originSessionId`, updated live via `EventSource(broker.targetEvents)` (fallback `fetch(broker.targets)`).
     - Note: `.am-reply-bar` stays visible whenever `broker` is active (even before user types anything, showing the compact target selector + **Done / 完成阅读** button so the reader can exit `am_wait_reply` immediately in one click; once user adds input, pending counts and **Send all** appear next to it!).
     - Changing `<select>` updates `selectedTargetId` across bar, dialog, and per-panel Send buttons.
     - Clicking **Done** sends `{ kind: 'done', targetSessionId: selectedTargetId, messageId }` to `broker.submit` and disables **Done** with `"Done ✓"` status.
3. **Localization (`src/languages/*.js`)**:
   - Add `sendTo`, `targetOffline`, `noTargets`, `doneReading`, `doneSent` keys under `ui.reply` in all 6 language files (`en.js`, `zh.js`, `zh-Hant.js`, `ja.js`, `he.js`, `tr.js`) so `test/languages-registry.test.js` passes.

---

### 4.4 Cross-Harness Packaging, Skill Rules & Installers

One universal server (`skills/answer-me-with-html/scripts/am-mcp.mjs`, also runnable via `am mcp`), paired with thin declarative manifests:

| Harness | Config / Plugin Format | How `am-mcp.mjs` Is Registered | Timeout Setting |
|---|---|---|---|
| **Antigravity** | `plugins/antigravity/{plugin.json, mcp_config.json, rules/AGENTS.md}` | `npm run install:antigravity` -> `${PLUGIN_ROOT}/skills/answer-me-with-html/scripts/am-mcp.mjs` | Native `ui/message` (non-blocking) |
| **Claude Code** | `.claude-plugin/marketplace.json` + `skills/.claude-plugin/plugin.json` + **`skills/.mcp.json` (new)** | `${CLAUDE_PLUGIN_ROOT}/answer-me-with-html/scripts/am-mcp.mjs` | `MCP_TOOL_TIMEOUT` defaults ~28h (30m idle) |
| **Grok Build** | Reads `.claude-plugin` + `skills/.mcp.json` natively; also `~/.grok/config.toml` | Via `.mcp.json` or `am-mcp.mjs install grok` -> `~/.grok/config.toml` | `tool_timeout_sec = 6000` (default) |
| **DeepSeek Harness (`dsh`)** | `package.json` `dsh.bundle.patch` -> **`cordis.patch.yml` (updated)** | Default-mounts `answer-me-with-html-skill` (`@deepseek-ai/dsh-skill-filesystem`) AND `answer-me-with-html-mcp` (`@deepseek-ai/dsh-mcp-client`) using array-level `args: !!js [...]` | `toolCallTimeoutMs: 1800000` (note: remove/disable `dsh-mcp-client` entry if switching to `@sugarforever/dsh-mcp-apps`) |
| **OpenAI Codex (`codex`)** | `~/.codex/config.toml` (`[mcp_servers.answer-me-with-html]`) | `am-mcp.mjs install codex` writes **resolved absolute path** to `am-mcp.mjs` directly into `config.toml` (avoiding Codex's unexpanded `${PLUGIN_ROOT}` `.mcp.json` bug) | `tool_timeout_sec = 1800` |

#### `cordis.patch.yml` Exact Format *(Author Call)*
Uses array-level `!!js` matching `bundledSkillDir` in `cordis.patch.yml` so `yaml` parses cleanly and `test/install.test.js` can evaluate it directly:
```yaml
- insert:
    - id: answer-me-with-html-skill
      name: '@deepseek-ai/dsh-skill-filesystem'
      config:
        providerName: answer-me-with-html
        includeDefaultRoots: false
        bundledSkillDir: !!js process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:path').dirname(process.getBuiltinModule('node:module').createRequire(baseUrl).resolve('answer-me-with-html/package.json')), 'skills')
    - id: answer-me-with-html-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: answer-me-with-html
        transport: stdio
        command: node
        toolCallTimeoutMs: 1800000
        args: !!js [process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:path').dirname(process.getBuiltinModule('node:module').createRequire(baseUrl).resolve('answer-me-with-html/package.json')), 'skills', 'answer-me-with-html', 'scripts', 'am-mcp.mjs')]
```

#### Harness Installer (`src/harness-install.js` + `am-mcp.mjs install <target>`) *(Author Call)*
- **`codex` / `grok`:** Upserts `[mcp_servers.answer-me-with-html]` in `~/.codex/config.toml` (`tool_timeout_sec = 1800`) or `~/.grok/config.toml` (`tool_timeout_sec = 6000`) with resolved `process.execPath` + `am-mcp.mjs` path, preserving all other TOML tables/comments.
- **`claude`:** Checks whether the Claude plugin cache/settings already has `answer-me-with-html` enabled (`skills/.mcp.json` active). If active, avoids duplicating the server in `~/.claude.json` and prints confirmation; for standalone skill installs, prints/runs `claude mcp add` or updates `~/.claude.json`.
- **`antigravity`:** Runs `installAntigravity()` when executed inside a repository checkout; when executed from a standalone skill copy without `plugins/antigravity/`, prints/updates standalone `~/.gemini/antigravity/mcp_config.json` instructions cleanly.
- **`dsh` / `print`:** Prints `dsh plugin --profile <profile> add ...`, conflict guidance for `@sugarforever/dsh-mcp-apps` / `@openma/dsh-mcp-apps`, and copy-pasteable TOML/JSON snippets.

#### `SKILL.md` & `test/skill-ask.test.js` Updates *(Author Call)*
- `skills/answer-me-with-html/SKILL.md`:
  - Documents browser-mode `am_render` -> reply with link -> `am_wait_reply` workflow (and `open: false` in always-on mode).
  - Scopes `AskUserQuestion` fallback strictly to non-MCP CLI mode (`am render` when `am_render` MCP tool is unavailable); in MCP mode, browser + `am_wait_reply` (or Antigravity `ui/message`) handles all `ask` decisions and panel comments without duplicate terminal popups.
  - Updates `test/skill-ask.test.js` to assert this explicit MCP-vs-CLI scoping while preserving all existing CLI ordering guarantees.

---

## 5. Testing & Verification Strategy

1. **Broker & IPC Unit/Integration Tests (`test/broker.test.js`):**
   - Concurrent `ensureBroker` calls from 3 racing clients spawn exactly 1 Broker.
   - Multi-harness exclusivity: Client A (`codex`) and Client B (`dsh`) connect to the same Broker; page rendered by A defaults to A; `POST /m/...` targeting A wakes only A's `am_wait_reply` while B's `am_get_feedback` returns 0 items; switching target to B delivers only to B.
   - Done & offline rejection: `kind: 'done'` resolves `am_wait_reply` immediately (`status: 'done'`); closing A removes A from `/t/...`, emits `/te/...` SSE update, and returns `409 session_offline` on `POST /m/...` targeting A without routing to B.
   - Idle shutdown: after closing B and browser streams, Broker exits within `idleMs` and cleans up `broker.json` / `broker.sock`.
   - Security checks: rejects non-`null` `Origin`, wrong `Host`, bad `pageToken`, oversized payload (`413`), and duplicate `messageId`.
2. **MCP Server Tests (`test/mcp.test.js`):**
   - `uiSupported === false` triggers `openUrl` (honoring `config.open`, `CI`, `AM_NO_OPEN`, `hasRetryWarnings`, `args.open`), returns `brokerUrl`, `am_wait_reply` wakes in `<50ms`, emits `notifications/progress`, returns non-error `{ status: 'timeout' }` on expiry, and `am_get_feedback` drains queued feedback.
   - `uiSupported === true` keeps native MCP App response without auto-opening browser.
3. **Browser E2E Tests (`test/reply-browser.test.js`, `AM_E2E=1`):**
   - Serve rendered HTML through the real Broker HTTP server into headless Chrome; verify `.am-target-select` defaults to `originSessionId`, live-updates via SSE when a second session joins/leaves, switches target, sends per-panel / batch / **Done** directly to the selected MCP session's `am_wait_reply`, and surfaces `409` offline state properly.
4. **Install & Regression Suite (`npm test`, `npm run build`):**
   - `test/install.test.js`: validates `skills/.mcp.json`, `cordis.patch.yml` (both skill + MCP `!!js` expressions), `install` TOML generation into temp `HOME`, and symlink-free plugin rules.
   - Full `npm test` (`page-format.test.js`, `languages-registry.test.js`, `csp.test.js`, `serve.test.js`, `skill-*.test.js`, `bundle.test.js`).

---

## 6. Author Calls Summary (For User Verification)

1. **`ui://` hosts without `ui/message`:** Degrade the iframe to an `"Opened in browser"` launcher card and auto-open once via `am_app_open_browser`, rather than running two unsynced interactive UIs.
2. **Browser auto-open rules (`am_render`):** Honor `config.values.open !== false`, `!CI`, `!AM_NO_OPEN`, and `!hasRetryWarnings` (matching `am render` CLI), while allowing explicit `args.open` overrides and setting `open: false` in always-on mode.
3. **`am_wait_reply` default & Done exit:** Wait up to `600s` (with `15s` progress heartbeats and `1800s`/`6000s` harness config timeouts) on browser-opened pages, paired with an explicit **Done** button (instead of `pagehide`, which would misfire on browser refresh).
4. **Claude Code MCP mode:** Replace `AskUserQuestion` with `am_render` + `am_wait_reply` when MCP is active, keeping `AskUserQuestion` only for CLI `am render` installs.
5. **`cordis.patch.yml` & `install` edge cases:** Use array-level `args: !!js [...]` in `cordis.patch.yml` with `serverName: answer-me-with-html`; prevent `install claude` from duplicating `~/.claude.json` when the Claude plugin is already installed.
