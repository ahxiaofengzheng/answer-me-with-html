# Universal Cross-Harness MCP & Shared Local Feedback Broker Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enable one universal MCP server (`am-mcp.mjs`) to support Antigravity, DeepSeek Harness (`dsh`), Grok Build (`grok`), OpenAI Codex (`codex`), and Claude Code via a shared local HTTP/IPC Broker with exclusive multi-harness feedback routing and browser fallback for hosts without `ui/message`.

**Architecture:** Extract shared HTTP security/SSE primitives (`src/serve-core.js`) and MCP state storage (`src/mcp-state.js`), build a detached auto-exiting local Broker (`src/mcp-broker.js`) + persistent NDJSON IPC session client (`src/mcp-broker-client.js`), integrate `am_wait_reply` / `am_get_feedback` / browser fallback into `src/mcp.js` and `src/mcp-viewer/viewer.js`, add browser target-selector + Done controls in `src/runtime/reply.js`, and ship cross-harness manifests/installers (`skills/.mcp.json`, `cordis.patch.yml`, `src/harness-install.js`).

**Tech Stack:** Node.js >=20 ESM (`node:http`, `node:net`, `node:crypto`, `node:child_process`, `node:test`), `@modelcontextprotocol/sdk`, `@modelcontextprotocol/ext-apps`, `zod`, `esbuild`.

**Spec:** [2026-12-20-universal-mcp-broker-design.md](file:///d:/wz/answer-me-with-html/docs/superpowers/specs/2026-12-20-universal-mcp-broker-design.md)

## Global Constraints

- One universal MCP binary `skills/answer-me-with-html/scripts/am-mcp.mjs` (`bin/am-mcp.js` / `am mcp`); zero per-harness server forks.
- Keep opaque-origin `SANDBOX`, `frame-ancestors 'none'`, `Origin: null` / `Sec-Fetch-Dest: empty` checks, `timingSafeEqual` capability tokens, and `src/csp.js` untouched.
- Only `src/page.js` may parse `<html ...>` / `#am-source` with regex; server HTML escaping goes strictly through `esc()` in `src/svg/text.js` (`test/page-format.test.js`).
- All 6 language files (`en`, `zh`, `zh-Hant`, `ja`, `he`, `tr`) must keep identical `ui` key schemas (`test/languages-registry.test.js`).
- Zero symlinks or `node_modules` inside `skills/` or plugin directories (`test/install.test.js`, `scripts/smoke-install.mjs`).
- `am_wait_reply` defaults to `600s` (with `15s` `notifications/progress` heartbeats); `am_render` honors `config.values.open`, `CI`, `AM_NO_OPEN`, and `hasRetryWarnings`.

## Review Focus

- Concurrent `ensureBroker()` cold-start race across 3 simultaneous `am-mcp` processes must spawn only 1 Broker (pinned in Task 3, `test/broker.test.js`).
- Stale `broker.sock` / `broker.lock` left behind after `SIGKILL` must recover automatically on next `ensureBroker()` (pinned in Task 3, `test/broker.test.js`).
- Target session disconnecting while browser tab stays open must return HTTP `409 session_offline`, refuse fallback delivery to another online session, mark the selector offline, and keep unsent text intact (pinned in Task 3 & Task 5, `test/broker.test.js` + `test/reply-browser.test.js`).
- Browser `F5` refresh / live-reload must never emit `'done'` or cancel `am_wait_reply`; only explicit **Done** button triggers `'done'` (pinned in Task 3 & Task 5, `test/broker.test.js` + `test/reply-browser.test.js`).
- TOML config upserts for `codex` / `grok` must escape Windows paths properly, preserve unrelated tables/comments across repeated runs, and `install claude` must skip `~/.claude.json` when the Claude plugin is active (pinned in Task 6, `test/install.test.js`).

---

### Task 1: Extract Shared HTTP Serve Primitives (`src/serve-core.js`) & MCP State (`src/mcp-state.js`)

**Files:**
- Create: `src/serve-core.js`
- Create: `src/mcp-state.js`
- Modify: `src/serve.js:1-615`
- Modify: `src/mcp.js:1-200`
- Test: `test/serve.test.js`, `test/mcp.test.js`, `test/page-format.test.js`

**Interfaces:**
- Produces in `src/serve-core.js`:
  - Constants: `HOST`, `SANDBOX`, `HEADERS`, `LOOPBACK_HOST`, `MAX_STATE_BYTES`, `STATE_KEYS`
  - Functions: `pageToken(secret, dir, file)`, `pageLink(info, dir, file)`, `eventLink(info, file)`, `validFileName(name)`, `tokenMatches(secret, dir, file, token)`, `hostAllowed(host, additional)`, `reply(req, res, status, type, body)`, `notFound(req, res)`, `readJsonBody(req, res, maxBytes)`, `resolvePage(home, dir, file, pages)`, `pageVersion(home, file, pages)`, `withLiveReload(html, eventPath, serve, broker)`, `liveStreams(home, pages)`
- Produces in `src/mcp-state.js`:
  - Constants: `MAX_STATE_BYTES`
  - Functions: `normalizePageId(raw)`, `pageIdFromFile(file)`, `managedPageFolders(env, config)`, `findPageById(rawId, env, config)`, `resolveExplicitPage({ page, page_id }, env, config, cwd)`, `readMcpState(pageId, env)`, `writeMcpState(pageId, nextState, env)`, `mergeState(prev, patch)`, `hasPendingFeedback(state)`, `listManagedPages(env, config, limit)`

- [ ] **Step 1: Write failing unit tests for `withLiveReload(..., broker)` attribute injection and `src/mcp-state.js` exports**

Add tests in `test/serve.test.js` verifying `withLiveReload('<html><body>Hi</body></html>', '/e/tok/a.html', undefined, { submit: '/m/tok/a.html', originSessionId: 's1' })` embeds `data-am-broker="..."` properly escaped via `esc()`, and in `test/mcp.test.js` importing `readMcpState`, `writeMcpState`, `mergeState`, `hasPendingFeedback` from `../src/mcp-state.js`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/serve.test.js test/mcp.test.js`
Expected: FAIL (`ERR_MODULE_NOT_FOUND` for `src/mcp-state.js` and missing `data-am-broker` handling).

- [ ] **Step 3: Create `src/serve-core.js` and `src/mcp-state.js`, and re-wire `src/serve.js` + `src/mcp.js`**

Move the pure HTTP security helpers, `withLiveReload` (adding optional 4th arg `broker` serialized via `esc(JSON.stringify(broker))` into `data-am-broker`), `readJsonBody` (with `415`/`413`/`400` checks), and `liveStreams` from `src/serve.js` into `src/serve-core.js`, re-exporting public symbols from `src/serve.js` so existing imports remain unbroken. Extract the disk state helpers from `src/mcp.js` into `src/mcp-state.js` and import them back in `src/mcp.js`. Note `pageVersionForFile(filePath)` in `src/serve-core.js` so the Broker can compute `${mtimeMs}:${size}:${ino}` for any registered `filePath`.

- [ ] **Step 4: Run tests to verify no regressions**

Run: `node --test test/serve.test.js test/mcp.test.js test/page-format.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/serve-core.js src/mcp-state.js src/serve.js src/mcp.js test/serve.test.js test/mcp.test.js
git commit -m "refactor(mcp): extract shared serve-core HTTP helpers and mcp-state store"
```

---

### Task 2: Implement Shared Local Broker (`src/mcp-broker.js`)

**Files:**
- Create: `src/mcp-broker.js`
- Test: `test/broker.test.js`

**Interfaces:**
- Consumes: `src/serve-core.js`, `src/mcp-state.js`, `src/config.js` (`amHome`, `pagesDir`), `src/home.js` (`ensureHome`, `checkedTempHome`), `src/page.js` (`readPage`), `src/sys.js` (`isDenied`)
- Produces in `src/mcp-broker.js`:
  - `brokerPaths(home, env)` -> `{ runtimeDir, ipcPath, lockDir, infoFile }` (Windows `\\.\pipe\am-mcp-broker-${homeId}`, POSIX `broker.sock` with >96-byte `sun_path` temp fallback)
  - `startBroker({ home, env, idleMs = 10000 })` -> `Promise<{ port, secret, ipcPath, close }>`
  - `runBrokerCli(argv, { env })` -> runs headless broker, prints single JSON readiness line `{ port, secret, ipcPath }\n` to stdout, shuts down on idle or `SIGINT`/`SIGTERM`
  - `ensureBroker({ home, env, scriptPath })` -> `Promise<{ port, secret, ipcPath }>` (atomic `broker.lock` + `connect` probe + detached spawn with `windowsHide: true` and pipe readiness)

- [ ] **Step 1: Write failing tests in `test/broker.test.js` for HTTP routes, multi-session exclusivity, offline `409`, and idle auto-shutdown**

Cover:
1. Starting `startBroker({ home, env, idleMs: 200 })`, connecting two raw NDJSON IPC sockets (`codex`, `dsh`), registering pages, fetching `GET /p/<tok>/<file>` (asserting `SANDBOX` CSP headers and `data-am-broker`), fetching `GET /t/<tok>/<file>` (both sessions listed).
2. `POST /m/<tok>/<file>` with `{ targetSessionId: 'codex-id', messageId: 'm1', kind: 'panel', panelId: 'A', markdown: 'hi' }` sends `deliver` ONLY to `codex-id` socket (assert `dsh` receives 0 frames) and returns `200`.
3. Disconnecting `codex-id` socket broadcasts `targets` update on `/te/<tok>/<file>` SSE, and `POST /m/<tok>/<file>` targeting `codex-id` returns `409` `{ ok: false, error: 'session_offline' }` without delivering to `dsh`.
4. Rejects bad `Origin` (`https://evil.test`), wrong `Host`, invalid `pageToken` (`404`), and `>128 KiB` body (`413`).
5. `PUT /r/<tok>/<file>` persists state to `mcp-state/<pageId>.json` and restores it on subsequent `GET /p/<tok>/<file>`.
6. Closing the last IPC session and SSE connection shuts down the Broker within `idleMs` and cleans `broker.json` / `broker.sock`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/broker.test.js`
Expected: FAIL (`Cannot find module '../src/mcp-broker.js'`).

- [ ] **Step 3: Implement `src/mcp-broker.js`**

Implement `brokerPaths`, `startBroker`, `ensureBroker`, and `runBrokerCli`. Key details:
- Keep in-memory `sessions` (`Map<sessionId, { socket, info, sseNotice }>`) and `pages` (`Map<token, { pageId, fileName, filePath, pagesDir, originSessionId }>`).
- Reuse `liveStreams` lazily per `pagesDir` (or default `pagesDir`) when `/e/` SSE clients are open.
- Reject any `POST /m/` without matching `Origin: null` / `Sec-Fetch-Dest: empty` (when headers present) or valid `pageToken`, and never auto-fallback when `targetSessionId` is absent from `sessions`.
- Support `hello` IPC frame (`{ type: 'hello' }` -> `{ type: 'hello_ok', port, secret, ipcPath }`) for fast liveness probing.

- [ ] **Step 4: Run `test/broker.test.js` to verify it passes**

Run: `node --test test/broker.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/mcp-broker.js test/broker.test.js
git commit -m "feat(mcp): implement shared local HTTP and IPC feedback broker"
```

---

### Task 3: Implement Persistent IPC Session Client (`src/mcp-broker-client.js`) & Bootstrap Concurrency Tests

**Files:**
- Create: `src/mcp-broker-client.js`
- Modify: `bin/am-mcp.js:1-16`
- Modify: `test/broker.test.js`

**Interfaces:**
- Consumes: `src/mcp-broker.js` (`ensureBroker`, `brokerPaths`), `src/serve-core.js` (`pageLink`)
- Produces in `src/mcp-broker-client.js`:
  - `normalizeHarnessInfo(clientInfo, cwd)` -> `{ clientName, harness, label }`
  - `createBrokerClient({ home, env, cwd, scriptPath, clientInfo, pagesDir })`:
    - `connect()` -> `Promise<{ sessionId, port, secret, baseUrl }>`
    - `registerPage({ pageId, filePath, pagesDir })` -> `Promise<{ url, token, sessionId, label }>`
    - `waitForReply({ pageId, timeoutMs, signal, onHeartbeat })` -> `Promise<{ status: 'received'|'done'|'timeout', items }>`
    - `drainFeedback({ pageId, peek })` -> `Array<FeedbackItem>`
    - `close()` -> `Promise<void>`

- [ ] **Step 1: Write failing tests in `test/broker.test.js` for `createBrokerClient`, race-free `ensureBroker`, stale recovery, and `messageId` deduplication**

Cover:
1. 3 concurrent `ensureBroker` calls against a fresh `AM_HOME` (using `bin/am-mcp.js`) spawn strictly 1 Broker PID (`broker.json.pid` identical) and connect cleanly.
2. Stale `broker.lock` (dead PID) + stale `broker.sock` recovery on `ensureBroker`.
3. Two `createBrokerClient` instances (`codex` and `deepseek-harness`): `clientA.registerPage` -> HTTP `POST /m/` targeting `clientA.sessionId` wakes `clientA.waitForReply` in `<100ms` while `clientB.drainFeedback()` stays empty; sending duplicate `messageId` twice delivers only once; `kind: 'done'` resolves `waitForReply` with `{ status: 'done' }`; `waitForReply` returns `{ status: 'timeout' }` on expiry while later `POST` queues for `drainFeedback()`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/broker.test.js`
Expected: FAIL (`Cannot find module '../src/mcp-broker-client.js'`).

- [ ] **Step 3: Wire `bin/am-mcp.js` (`--broker`) and implement `src/mcp-broker-client.js`**

Update `bin/am-mcp.js` to dispatch `--broker` to `runBrokerCli(process.argv.slice(2))` cleanly. Implement `src/mcp-broker-client.js` with persistent NDJSON socket handling, bounded `seenMessageIds` (`Set` capped at 500), event-driven `waiters` Set, and `close()` cleanup. Keep `connect()` idempotent and safe when retried lazily.

- [ ] **Step 4: Run `test/broker.test.js` to verify all concurrency, isolation, and recovery tests pass**

Run: `node --test test/broker.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add bin/am-mcp.js src/mcp-broker-client.js test/broker.test.js
git commit -m "feat(mcp): add persistent IPC broker client and atomic broker bootstrap"
```

---

### Task 4: Wire Broker, `am_wait_reply`, `am_get_feedback`, and Hybrid `ui://` Fallback into `src/mcp.js` & `src/mcp-viewer/viewer.js`

**Files:**
- Modify: `src/mcp.js:201-600`
- Modify: `src/mcp-viewer/viewer.js:102-151`
- Test: `test/mcp.test.js`, `test/mcp-viewer.test.js`

**Interfaces:**
- Consumes: `src/mcp-broker-client.js`, `src/cli.js` (`shouldOpen` or shared helper), `src/page-io.js` (`hasRetryWarnings`)
- Produces in `src/mcp.js`:
  - `createMcpServer({ home, env, cwd, version, scriptPath, openUrl })`
  - Model-visible tools: `am_render` (+ optional `open: boolean`), `am_wait_reply({ page_id?, timeout_seconds? })`, `am_get_feedback({ page_id?, peek? })`, `am_list_pages({ limit? })`
  - App-only tool: `am_app_open_browser({ pageId, renderId? })`

- [ ] **Step 1: Write failing tests in `test/mcp.test.js` and `test/mcp-viewer.test.js`**

Cover:
1. `uiSupported === false`: `am_render` calls injected `openUrl(brokerUrl)` (honoring `config.values.open`, `CI`, `AM_NO_OPEN`, `hasRetryWarnings`, and explicit `args.open`), returns `brokerUrl` + `sessionId` in `structuredContent` and `link: <brokerUrl>` in text.
2. `am_wait_reply`: wakes immediately when `POST /m/` delivers feedback, emits `notifications/progress` heartbeats on longer waits when `progressToken` is set, returns non-error `{ status: 'done' }` on `'done'`, and returns non-error `{ status: 'timeout' }` on expiry.
3. `am_get_feedback`: pops queued feedback (`peek: true` leaves intact), isolated per session.
4. `uiSupported === true`: does NOT auto-open browser in `am_render`; `am_app_open_browser` opens `brokerUrl` at most once per `renderId`.
5. `test/mcp-viewer.test.js`: when `app.getHostCapabilities()` omits `message`, `viewer.js` renders the `"Opened in browser"` card and calls `am_app_open_browser` once (while preserving full interactive view when `hostCapabilities.message` is present).

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/mcp.test.js test/mcp-viewer.test.js`
Expected: FAIL (`am_wait_reply` / `am_get_feedback` / `brokerUrl` not implemented).

- [ ] **Step 3: Implement Broker integration in `src/mcp.js` and `!hostCaps?.message` fallback in `src/mcp-viewer/viewer.js`**

- Pass `openUrl` seam in `createMcpServer` (defaulting to cross-platform `open` / `cmd /c start ""` / `xdg-open` detached spawn).
- Re-use `hasRetryWarnings` from `src/page-io.js` and `shouldOpen` from `src/cli.js` (or extract `shouldOpen` if needed without circular bundle bloat — importing `shouldOpen` is lightweight or moving the 6-line function to `src/page-io.js` avoids pulling `src/cli.js` into `am-mcp.mjs`! **Important:** move `shouldOpen` to `src/page-io.js` and re-export from `src/cli.js` so `am-mcp.mjs` never bundles `src/cli.js` / video / themes CLI code!).
- On `server.server.oninitialized`, initialize `brokerClient`; register rendered/opened/patched pages lazily before returning `buildPageToolResult`.
- In `am_wait_reply`, default `timeout_seconds` to `600`, send `notifications/progress` via `extra.sendNotification` every `15_000ms` when `extra._meta?.progressToken !== undefined`.
- Clean up `brokerClient.close()` on `server.server.onclose`.
- In `src/mcp-viewer/viewer.js`, check `hostCaps?.message`: if absent, render a clean localized/plain `"Opened in browser to review and send"` panel with a button calling `am_app_open_browser` and trigger one initial `am_app_open_browser({ pageId, renderId })`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/mcp.test.js test/mcp-viewer.test.js test/cli.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/page-io.js src/cli.js src/mcp.js src/mcp-viewer/viewer.js test/mcp.test.js test/mcp-viewer.test.js
git commit -m "feat(mcp): integrate shared broker, am_wait_reply, and hybrid viewer fallback"
```

---

### Task 5: Browser Target Selector, Done Button, and 6-Language UI Labels

**Files:**
- Modify: `src/runtime/state-sync.js:1-81`
- Modify: `src/runtime/reply.js:1-569`
- Modify: `src/themes/base.css:200-260`
- Modify: `src/languages/en.js`, `src/languages/zh.js`, `src/languages/zh-Hant.js`, `src/languages/ja.js`, `src/languages/he.js`, `src/languages/tr.js`
- Test: `test/languages-registry.test.js`, `test/reply.test.js`, `test/reply-browser.test.js`, `test/csp-browser.test.js`

**Interfaces:**
- Consumes: `data-am-broker` attribute JSON (`{ submit, targets, targetEvents, originSessionId, originLabel, pageId }`)
- Produces: `.am-target-select` + `.am-btn--done` inside `.am-reply-bar` and `.am-reply` dialog, `deliverReply` supporting `mcp.sendMessage` and `fetch(broker.submit)`, and `ui.reply.{sendTo, targetOffline, noTargets, doneReading, doneSent, hintBroker}` in all 6 languages.

- [ ] **Step 1: Write failing unit, language-registry, and Chrome E2E tests**

- Update `test/languages-registry.test.js` (already asserts schema parity across all 6 languages once `en.js` adds the new keys!).
- Add unit tests in `test/reply.test.js` for Broker target resolution / offline error state formatting if factored into a pure helper (`src/runtime/reply-targets.js` or inline).
- Add E2E tests in `test/reply-browser.test.js` (`AM_E2E=1`) serving a rendered page from a real `startBroker` instance with two connected sessions (`codex`, `dsh`):
  - Verify `.am-reply-bar` is visible immediately with `.am-target-select` defaulting to `codex` and **Done** button enabled.
  - Verify per-panel **Send** and batch **Send all** deliver to `codex` ONLY (never `dsh`).
  - Switch `.am-target-select` to `dsh`, send a second comment, verify ONLY `dsh` receives it.
  - Disconnect `dsh`, verify SSE `/te/` marks `dsh` offline and sending shows `targetOffline` while preserving textarea text and NOT marking `sent`.
  - Reload (`page.reload()` / `F5`), verify `am_wait_reply` is NOT cancelled (`done` not triggered), while saved input & `sent` restore cleanly; click **Done**, verify `am_wait_reply` resolves with `status: 'done'`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/languages-registry.test.js test/reply.test.js` (and `AM_E2E=1 node --test test/reply-browser.test.js` if Chrome is available)
Expected: FAIL

- [ ] **Step 3: Update `state-sync.js`, `reply.js`, `base.css`, and all 6 language files**

- Parse `dataset.amBroker` in `src/runtime/state-sync.js` and return `broker` on `createStateSync`.
- Add `sendTo`, `targetOffline`, `noTargets`, `doneReading`, `doneSent`, `hintBroker` to `src/languages/{en,zh,zh-Hant,ja,he,tr}.js`.
- In `src/runtime/reply.js`:
  - `canSend = Boolean(mcp?.canSend || broker?.submit)`.
  - Build `.am-target-wrap` (`<label>` + `<select class="am-target-select">`) synced between `.am-reply-bar` and `.am-reply` dialog, plus `.am-btn--done` button in `.am-reply-bar` when `broker` is present.
  - Subscribe to `EventSource(broker.targetEvents)` (`event: targets`), falling back to `fetch(broker.targets)` if needed; preserve user's selected `targetSessionId` when online and clearly mark `(offline)` if it disconnects without silently switching to another harness.
  - Generate unique `messageId` (`crypto.randomUUID?.() ?? ...`) per send attempt so retries deduplicate cleanly.
- Style `.am-target-wrap`, `.am-target-select`, `.am-btn--done`, and offline notice cleanly in `src/themes/base.css` (and hide in `@media print`).

- [ ] **Step 4: Run tests to verify all pass**

Run: `node --test test/languages-registry.test.js test/reply.test.js test/csp.test.js`
If Chrome present: `AM_E2E=1 node --test test/reply-browser.test.js test/csp-browser.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/runtime/state-sync.js src/runtime/reply.js src/themes/base.css src/languages/*.js test/reply.test.js test/reply-browser.test.js
git commit -m "feat(reply): add browser target harness selector, Done button, and broker delivery"
```

---

### Task 6: Cross-Harness Manifests, Installer (`src/harness-install.js`), Bundle Rebuild, and Skill Docs

**Files:**
- Create: `skills/.mcp.json`
- Create: `src/harness-install.js`
- Create: `scripts/install-harness.mjs`
- Modify: `cordis.patch.yml`
- Modify: `bin/am-mcp.js`
- Modify: `package.json`
- Modify: `skills/answer-me-with-html/SKILL.md`
- Modify: `plugins/antigravity/rules/AGENTS.md`
- Modify: `INSTALL.md`
- Modify: `test/install.test.js`
- Modify: `test/skill-ask.test.js`

**Interfaces:**
- Produces in `src/harness-install.js`:
  - `upsertTomlMcpServer(tomlText, serverName, entry)` -> `string` (preserves unrelated tables/comments, escapes TOML string values including Windows `\` paths, replaces existing `[mcp_servers.<serverName>]` cleanly)
  - `installHarness(target, { home, env, rootDir, scriptPath, dryRun })` -> `{ target, path?, action, message }` supporting `codex`, `grok`, `claude`, `antigravity`, `dsh`, `print`
- Consumes: `scripts/install-antigravity.mjs` (when inside repo checkout)

- [ ] **Step 1: Write failing tests in `test/install.test.js` and `test/skill-ask.test.js`**

Cover in `test/install.test.js`:
1. `skills/.mcp.json` exists, has `mcpServers['answer-me-with-html']`, uses `command: "node"`, and references `${CLAUDE_PLUGIN_ROOT}/answer-me-with-html/scripts/am-mcp.mjs` (no `..` traversal, target file exists).
2. `cordis.patch.yml` declares both `answer-me-with-html-skill` (`bundledSkillDir`) and `answer-me-with-html-mcp` (`@deepseek-ai/dsh-mcp-client`, `serverName: answer-me-with-html`, `toolCallTimeoutMs: 1800000`, `args: !!js [...]` resolving to `skills/answer-me-with-html/scripts/am-mcp.mjs`).
3. `installHarness('codex', ...)` writes `~/.codex/config.toml` idempotently (preserving existing TOML tables & comments, setting `tool_timeout_sec = 1800`, proper Windows path escaping); `installHarness('grok', ...)` writes `~/.grok/config.toml` (`tool_timeout_sec = 6000`).
4. `installHarness('claude', ...)` detects when Claude plugin cache/enabled state already includes `answer-me-with-html` and does NOT duplicate into `~/.claude.json`; writes `~/.claude.json` only when standalone skill mode is used.
5. `am-mcp.mjs install codex` works cleanly from a copied standalone `skills/answer-me-with-html/` directory with zero `node_modules`.
6. Update `test/skill-ask.test.js` so `SKILL.md` keeps exact CLI `AskUserQuestion` ordering rules while explicitly scoping them to non-MCP CLI mode and documenting `am_render` -> link -> `am_wait_reply` for MCP mode.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/install.test.js test/skill-ask.test.js`
Expected: FAIL

- [ ] **Step 3: Create `skills/.mcp.json`, `src/harness-install.js`, `scripts/install-harness.mjs`, update `cordis.patch.yml`, `bin/am-mcp.js`, `package.json`, `SKILL.md`, `plugins/antigravity/rules/AGENTS.md`, `INSTALL.md`, and run `npm run build`**

- Create `skills/.mcp.json` using `${CLAUDE_PLUGIN_ROOT}/answer-me-with-html/scripts/am-mcp.mjs`.
- Update `cordis.patch.yml` with array-level `args: !!js [...]` expression.
- Implement `src/harness-install.js` and wire `install` subcommand in `bin/am-mcp.js` (`am-mcp.mjs install <target>`) + `scripts/install-harness.mjs` + `package.json` convenience script (`install:harness`).
- Update `skills/answer-me-with-html/SKILL.md` (`## 0` / `### When the am_render MCP tool is available` + `always-on` `open: false` note + CLI-only `AskUserQuestion` scoping), `plugins/antigravity/rules/AGENTS.md`, and `INSTALL.md`.
- Run `npm run build` to rebuild `skills/answer-me-with-html/scripts/am.mjs` and `skills/answer-me-with-html/scripts/am-mcp.mjs`.

- [ ] **Step 4: Run full test suite & verify everything passes**

Run: `npm run build; npm test`
If Chrome is available: `$env:AM_E2E='1'; node --test test/reply-browser.test.js test/mcp-viewer.test.js`
Expected: PASS across all tests with zero skipped assertions or warnings.

- [ ] **Step 5: Commit**

```bash
git add skills/.mcp.json cordis.patch.yml src/harness-install.js scripts/install-harness.mjs bin/am-mcp.js package.json skills/answer-me-with-html/SKILL.md skills/answer-me-with-html/scripts/am.mjs skills/answer-me-with-html/scripts/am-mcp.mjs plugins/antigravity/rules/AGENTS.md INSTALL.md test/install.test.js test/skill-ask.test.js
git commit -m "feat(install): add cross-harness MCP manifests, installer, and rebuilt bundles"
```
