# Antigravity MCP Server & MCP App Direct Reply Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Upgrade `answer-me-with-html` into an Antigravity MCP server and MCP App (`ui://answer-me-with-html/viewer.html`) that lets readers send individual panel comments immediately or batch-send all unsent comments, `ask` decisions, and `remark` annotations directly to the owning Agent conversation without manual copy-paste.

**Architecture:** `src/mcp.js` (bundled as `skills/answer-me-with-html/scripts/am-mcp.mjs` and runnable via `am mcp`) exposes `am_render` (render / patch / open / `{}` launch with `aux_pane` entrypoint), `am_list_pages`, and app-only state/fetch tools. `src/mcp-viewer/viewer.js` bundles `@modelcontextprotocol/ext-apps` and the `answer-me-with-html` page runtime into a single self-contained HTML resource (`MCP_VIEWER_HTML`), injecting `window.__amMcp` so `src/runtime/reply.js` renders per-panel **Send** buttons and a batch **Send all** button that call `app.sendMessage()` and track sent snapshots on disk while leaving offline/CLI HTML unchanged.

**Tech Stack:** Node.js `>=20` (ESM), `@modelcontextprotocol/sdk`, `@modelcontextprotocol/ext-apps`, `zod`, `esbuild`, `node:test`.

**Spec:** [docs/superpowers/specs/2026-12-18-mcp-app-reply-design.md](../specs/2026-12-18-mcp-app-reply-design.md)

## Global Constraints

- Node.js `>=20`, ESM (`"type": "module"`).
- `test/language.test.js`: repo source, comments, CLI output, `SKILL.md` (outside `description:`), and test names must be English; localized UI labels live in `src/languages/*.js` (all 6 files `en`, `zh`, `zh-Hant`, `ja`, `he`, `tr` must share identical keys).
- `test/page-format.test.js`: `<html...>` / `#am-source` parsing belongs exclusively in `src/page.js`; server-side HTML escaping uses `esc()` from `src/svg/text.js`.
- `test/install.test.js` & `scripts/smoke-install.mjs`: `package.json`, `skills/.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, and `plugins/antigravity/plugin.json` share the exact version; `skills/` contains no `package.json`, no `node_modules/`, no symlinks, and works standalone outside the repo; `plugins/antigravity/` contains no duplicate `SKILL.md`.
- `test/skill-dir.test.js`, `test/skill-ask.test.js`, `test/skill-output.test.js`: preserve all pinned rules/headings/command templates in `skills/answer-me-with-html/SKILL.md`.
- Security & CSP: `viewer.html` uses zero external CDN URLs and zero `eval` / `new Function`; `am_app_save_state` / `am_app_get_page` validate `pageId` (`/^[0-9a-f]{32}$/`) and cap state files at `64 * 1024` bytes with atomic writes (`0o600` + rename).
- Git constraint: commit each completed task locally; strictly **NO `git push`**.

## Review Focus

1. **Large rendered pages (`> 512 KiB`, e.g., embedded PNGs or Bangers font):** `am_render` omits `html` (`needsFetch: true`) so `CallToolResult` stays well under Antigravity's 1 MiB trajectory cap, and `viewer.html` fetches the full page via `am_app_get_page`.
2. **Re-mounting / patching an open `aux_pane` (`am_render` in patch mode):** Previous `window`/`document` listeners, timers, observers, `.am-reply-bar`, `.am-reply`, `.am-remark-pop`, and `.am-lightbox` tear down cleanly without duplicate handlers or lost reply/remark/sent state.
3. **Partial send + edit + batch send deduplication:** Sending Panel A individually marks Panel A sent; subsequent **Send all** sends only Panel B + touched `ask` + unsent `remark`; editing Panel A afterwards unmarks Panel A so it can be sent again; failed `sendMessage()` leaves state unsent for retry.
4. **Empty `{}` entrypoint launch & host without `message` capability (`global` view):** `{}` opens the latest page (or renders a clean page list via `am_app_list_pages`); missing `message` capability hides Send / Send all buttons while keeping Copy working.
5. **Hostile/malformed inputs (`pageId` traversal, state > 64 KiB, invalid draft, missing `content` in patch mode):** Rejected with actionable error messages and zero partial writes or crashes.

---

### Task 1: Install MCP Dependencies & Verify Baseline Suite

**Files:**
- Modify: `package.json`
- Create/Update: `package-lock.json`

**Interfaces:**
- Produces: installed `node_modules/` containing `@modelcontextprotocol/sdk`, `@modelcontextprotocol/ext-apps`, `zod`, plus existing dependencies (`@dagrejs/dagre`, `marked`, `temml`, `@fontsource/bangers`, `esbuild`, `yaml`).

- [ ] **Step 1: Commit the approved design spec and implementation plan**

```bash
git add docs/superpowers/specs/2026-12-18-mcp-app-reply-design.md docs/superpowers/plans/2026-12-19-mcp-app-reply.md
git commit -m "docs: add MCP App direct reply design spec and plan"
```

- [ ] **Step 2: Install existing dependencies and add `@modelcontextprotocol/sdk`, `@modelcontextprotocol/ext-apps`, `zod`**

Run: `npm install --registry=https://registry.npmjs.org/ && npm install --save --registry=https://registry.npmjs.org/ @modelcontextprotocol/sdk @modelcontextprotocol/ext-apps zod`
Expected: exits 0; `package.json` lists `@modelcontextprotocol/sdk`, `@modelcontextprotocol/ext-apps`, and `zod` under `dependencies`, and `package-lock.json` resolves every package from `https://registry.npmjs.org/` (`test/install.test.js` invariant).

- [ ] **Step 3: Run the existing test suite to establish a green baseline**

Run: `npm test`
Expected: all existing tests pass (`0` failures).

- [ ] **Step 4: Commit dependency updates**

```bash
git add package.json package-lock.json
git commit -m "build(deps): add MCP SDK, ext-apps, and zod"
```

---

### Task 2: Localize Send Labels & Implement Pending/Sent Deduplication Helpers

**Files:**
- Modify: `src/languages/en.js`, `src/languages/zh.js`, `src/languages/zh-Hant.js`, `src/languages/ja.js`, `src/languages/he.js`, `src/languages/tr.js`
- Create: `src/runtime/reply-pending.js`
- Modify: `test/reply.test.js`

**Interfaces:**
- Produces (`src/runtime/reply-pending.js`):
  - `export function normalizeSent(raw)` -> `{ comments: Record<string, string>, asks: Record<string, { touched: boolean, picked: string[] }>, remarks: Record<string, string> }`
  - `export function remarkSignature(mark)` -> `string`
  - `export function computePending({ decisions, comments, remarks, sent })` -> `{ decisions, comments, remarks, hasPending: boolean, hasAny: boolean }`
  - `export function markSentState(sent, batch)` -> next `{ comments, asks, remarks }` snapshot
- Consumes: `src/languages/registry.js` tests (`test/languages-registry.test.js`).

- [ ] **Step 1: Write failing tests in `test/reply.test.js` and `test/languages-registry.test.js`**

Add tests to `test/reply.test.js` for:
- Every language having `ui.reply.send`, `ui.reply.sendAll`, `ui.reply.sending`, `ui.reply.sent`, `ui.reply.allSent`, `ui.reply.sendFailed`, `ui.reply.hintMcp`.
- `computePending` and `markSentState`:
  - Per-panel send marks only that panel comment; a subsequent `computePending` omits that comment while keeping another panel's unsent comment, touched `ask`, and unsent `remark`.
  - Editing an already-sent comment makes it pending again.
  - Changing an already-sent `ask` option or adding/editing a `remark` makes only the changed item pending.
  - Untouched `ask`s are omitted when nothing else is pending, included once when other items or touched `ask`s are pending, and not repeated on later batches once recorded in `sent.asks`.

- [ ] **Step 2: Run tests to verify RED failure**

Run: `node --test test/reply.test.js test/languages-registry.test.js`
Expected: FAIL (`Cannot find module '../src/runtime/reply-pending.js'` / missing language keys).

- [ ] **Step 3: Add new `ui.reply` keys to all 6 files in `src/languages/*.js` and create `src/runtime/reply-pending.js`**

- Add `send`, `sendAll`, `sending`, `sent`, `allSent`, `sendFailed`, `hintMcp` in `en.js`, `zh.js`, `zh-Hant.js`, `ja.js`, `he.js`, `tr.js`.
- Implement `src/runtime/reply-pending.js` as a pure ES module (compatible with `compose.js` `unexport()` stripping `export ` just like `reply-text.js` and `remark-text.js` — no external imports).

- [ ] **Step 4: Run tests to verify GREEN**

Run: `node --test test/reply.test.js test/languages-registry.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/languages/ src/runtime/reply-pending.js test/reply.test.js
git commit -m "feat(reply): add localized send labels and pending feedback deduplication"
```

---

### Task 3: Upgrade Runtime Reply & Remark Scripts and Styles for Direct Send

**Files:**
- Modify: `src/runtime/remark.js`
- Modify: `src/runtime/reply.js`
- Modify: `src/runtime/compose.js`
- Modify: `src/themes/base.css`
- Modify: `test/reply.test.js`

**Interfaces:**
- Consumes: `src/runtime/reply-pending.js`, `window.__amMcp` (`{ pageId, canSend, restored, sendMessage, saveState, openLink }`), `window.__amRemarkData()`.
- Produces:
  - `window.__amRemarkData()` items include stable block `id` (`key`) alongside `{ panel, quote, kind, note }`.
  - `src/runtime/reply.js` renders per-panel `.am-comment-actions` (`.am-comment-status` + `.am-btn--send-one`) and batch `.am-reply-bar` / `.am-reply` **Send all** buttons (visible when `window.__amMcp?.canSend` is true; hidden when standalone).
  - Unifies `serve` and `mcp` state persistence via shared debounced `saveState` / `flushSave` helper inside `reply.js` / `remark.js`.

- [ ] **Step 1: Write failing tests in `test/reply.test.js` (DOM/runtime & CSS checks)**

Add tests verifying:
- `RUNTIME_JS` includes `computePending`, `markSentState`, `.am-comment-actions`, `am-btn--send-one`, and `__amMcp`.
- Running `RUNTIME_JS` in a lightweight/node or asserting `remark.js` includes `id: key` and `base.css` defines `.am-comment-actions`, `.am-comment-status`, `.am-btn--send-one`.
- `composeRuntime` strips all `export` keywords cleanly (`!/^export /m.test(RUNTIME_JS)`).

- [ ] **Step 2: Run test to verify RED**

Run: `node --test test/reply.test.js test/theme-files.test.js test/page-format.test.js`
Expected: FAIL on missing runtime classes/functions.

- [ ] **Step 3: Implement updates in `remark.js`, `reply.js`, `compose.js`, and `base.css`**

- `src/runtime/remark.js`:
  - Read `mcp = window.__amMcp` alongside `serve` for `load()`, `saveSoon()`, and `flushSave()`.
  - Include `id: key` in objects returned by `window.__amRemarkData()`.
- `src/runtime/compose.js`:
  - Include `unexport(read('reply-pending.js'))` inside the reply closure before `reply.js`.
- `src/runtime/reply.js`:
  - Read `mcp = window.__amMcp`; unify `restored` / `saveSoon` / `flushSave` across `serve` and `mcp`.
  - Track `sent = normalizeSent(saved.sent)` and persist `{ ...state, sent }` when saving.
  - Under each panel `.am-comment`, append `.am-comment-actions` (`.am-comment-status` + `.am-btn--send-one`); hide `.am-comment-actions` when `!mcp?.canSend`.
  - Wire per-panel **Send** button and `Ctrl/Cmd+Enter` inside panel comment `<textarea>`: send single-panel `replyText`, record `sent.comments[id] = box.value`, save eagerly, update status & bar; on error flash `ui.sendFailed` without marking sent.
  - In `.am-reply-bar` and `.am-reply` dialog: add **Send all** button when `mcp?.canSend` (primary `.am-btn--reply`), showing `computePending(...)`, sending pending batch via `mcp.sendMessage()`, recording `markSentState(sent, batch)`, updating all panel statuses and bar (`ui.allSent` when all entered feedback is sent). Keep **Copy reply** working in both modes.
- `src/themes/base.css`:
  - Style `.am-comment-actions`, `.am-comment-status`, `.am-btn--send-one`, `.am-btn--send-one:disabled`, and `.am-reply-bar` spacing cleanly using existing theme variables (`--paper`, `--ink`, `--ink-2`, `--ink-3`, `--accent`, `--ok`, `--err`, `--line-2`, `--radius`), and hide `.am-comment-actions` under `@media print`.

- [ ] **Step 4: Run tests to verify GREEN**

Run: `node --test test/reply.test.js test/theme-files.test.js test/page-format.test.js test/language.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/runtime/remark.js src/runtime/reply.js src/runtime/compose.js src/themes/base.css test/reply.test.js
git commit -m "feat(runtime): support per-panel send, batch send all, and MCP bridge"
```

---

### Task 4: Build Self-Contained MCP App Viewer (`viewer.html`) & Runtime Lifecycle Scope

**Files:**
- Create: `src/mcp-viewer/viewer.js`
- Create: `src/mcp-viewer/mount.js` (isolated DOM/listener/timer/observer mount & teardown scope + static runtime initializer calls without `eval`)
- Modify: `src/runtime/page.js`, `src/runtime/reply.js`, `src/runtime/remark.js`, `src/runtime/layout-dom.js`, `src/runtime/outline.js`, `src/runtime/export-menu.js`, `src/runtime/table.js`, `src/runtime/delta.js`, `src/runtime/steps.js`, `src/runtime/explorer-view.js`, `src/runtime/image-lightbox.js`, `src/runtime/reader-width.js`, `src/runtime/update.js` (only if needed so each runtime can run inside `mount.js` cleanly with `AbortController` — note: a small listener-capture helper in `mount.js` wraps `window`/`document` `addEventListener`, `setTimeout`, `setInterval`, `ResizeObserver`, `IntersectionObserver`, `MutationObserver` while executing the static bundle, keeping standalone `RUNTIME_JS` diff minimal and `eval`-free!)
- Modify: `src/assets.js`, `scripts/inline-assets.mjs`, `scripts/build.mjs`
- Create: `test/mcp-viewer.test.js`

**Interfaces:**
- Produces (`src/assets.js` & `scripts/inline-assets.mjs`): `export const MCP_VIEWER_HTML` (single-file self-contained HTML string `< 10 MiB` containing bundled `@modelcontextprotocol/ext-apps` + `viewer.js` + `answer-me-with-html` page runtimes, zero external CDN URLs, zero `eval`/`new Function`).
- Consumes (`viewer.js`): `ontoolinput`, `ontoolresult` (`structuredContent`: `{ pageId, title, filePath, html, state, needsFetch, empty, recentPages }`), `app.callServerTool('am_app_get_page' | 'am_app_save_state' | 'am_app_list_pages')`, `app.sendMessage()`, `app.openLink()`.

- [ ] **Step 1: Write failing tests in `test/mcp-viewer.test.js`**

Tests:
- `MCP_VIEWER_HTML` is a non-empty valid `<!doctype html>` document containing no external `<script src>` / `<link href="http...">` and no `eval(` / `new Function(`.
- Helper `parseRenderedPage(html)` in `src/mcp-viewer/mount.js` cleanly extracts root attributes (`lang`, `dir`, `data-theme`, `data-mode`, `data-style`, `data-scale`, `data-resize`), `<style>` text, and body markup stripped of `<script>` tags.
- `mountScope` aborts all listeners, clears timers/observers, and removes mounted overlay elements on `dispose()`.

- [ ] **Step 2: Run test to verify RED**

Run: `node --test test/mcp-viewer.test.js`
Expected: FAIL (`Cannot find module '../src/mcp-viewer/mount.js'`).

- [ ] **Step 3: Implement `src/mcp-viewer/mount.js`, `src/mcp-viewer/viewer.js`, viewer bundling in `scripts/build.mjs` / `scripts/inline-assets.mjs`, and `MCP_VIEWER_HTML` in `src/assets.js`**

Key details:
- Build `MCP_VIEWER_HTML` by bundling `src/mcp-viewer/viewer.js` with `esbuild` (`bundle: true, format: 'iife', platform: 'browser'`) into an inline `<script>` inside `viewer.html`.
- In `src/mcp-viewer/viewer.js`:
  - Register `app.ontoolinput`, `app.ontoolresult`, `app.onhostcontextchanged`, `app.ontoolcancelled` BEFORE `await app.connect()`.
  - Sync host theme (`applyDocumentTheme`, `applyHostStyleVariables`) and update `data-mode` when page mode is `"auto"`.
  - When `payload.needsFetch` is true, call `app.callServerTool({ name: 'am_app_get_page', arguments: { pageId: payload.pageId } })`.
  - When `payload.empty` is true, render a clean welcome/recent-pages screen (`recentPages`) where clicking a page calls `am_app_get_page` and mounts it.
  - Set `window.__amMcp` before calling `mountPage()` so `reply.js` and `remark.js` bind immediately; flush pending state saves on `visibilitychange`/`pagehide` and before switching pages.
  - Intercept `<a href="http...">` clicks and route via `app.openLink({ url })` when `app.getHostCapabilities()?.openLinks` is available.
  - Note for `test/language.test.js`: keep all JS strings and comments in `src/mcp-viewer/` in English!
- Keep `src/assets.js` able to build or read `MCP_VIEWER_HTML` in development (`esbuild.buildSync` or cached helper via `src/mcp-viewer/bundle.js` so `npm test` without a prior `npm run build` always tests live `src/mcp-viewer/` changes!).

- [ ] **Step 4: Run tests to verify GREEN**

Run: `node --test test/mcp-viewer.test.js test/language.test.js test/page-format.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/mcp-viewer/ src/assets.js scripts/inline-assets.mjs scripts/build.mjs test/mcp-viewer.test.js
git commit -m "feat(mcp-viewer): build self-contained MCP App HTML viewer and mount scope"
```

---

### Task 5: Implement MCP Server (`src/mcp.js`), Share Render/Write Helpers, & Build `am-mcp.mjs`

**Files:**
- Create: `src/mcp.js`
- Create: `bin/am-mcp.js`
- Modify: `src/cli.js` (extract/export shared render/patch/write helpers cleanly if needed + add `case 'mcp':`)
- Modify: `scripts/build.mjs` (build both `am.mjs` and `skills/answer-me-with-html/scripts/am-mcp.mjs`)
- Create: `test/mcp.test.js`

**Interfaces:**
- Produces (`src/mcp.js`):
  - `export function createMcpServer({ home, env, cwd, version } = {})` -> `{ server, renderTool, listPagesTool, appGetPageTool, appSaveStateTool, appListPagesTool }`
  - `export async function runMcpServer({ env, cwd } = {})` (connects `StdioServerTransport`)
  - Resource: `ui://answer-me-with-html/viewer.html` (`text/html;profile=mcp-app`)
  - Tools: `am_render` (`aux_pane` entrypoint, `hideFloatingComposer: true`), `am_list_pages`, `am_app_get_page`, `am_app_save_state`, `am_app_list_pages`.
- Consumes: `MCP_VIEWER_HTML` (`src/assets.js`), `renderDoc`, `loadMath`, `replacePanel`, `readPage`, `readConfig`, `loadThemes`, `amHome`, `pagesDir`.

- [ ] **Step 1: Write failing integration tests in `test/mcp.test.js`**

Using `@modelcontextprotocol/sdk` `Client` + `InMemoryTransport` (and one stdio spawn test using `bin/am-mcp.js` / `am-mcp.mjs`):
- `listResources` includes `ui://answer-me-with-html/viewer.html`; `readResource` returns `text/html;profile=mcp-app` containing `@modelcontextprotocol/ext-apps` viewer code.
- `listTools` exposes `am_render` (with `_meta.ui.resourceUri` and `com.google.antigravity/ui.entrypoints` containing `aux_pane` + `hideFloatingComposer: true`) and `am_list_pages`; app-only tools carry `visibility: ['app']`.
- `am_render` with valid `draft` writes `.html` into temp `AM_HOME/pages/`, returns `structuredContent` (`pageId`, `title`, `filePath`, `html`, `state`) and concise text summary (no raw HTML in `content`).
- `am_render` with invalid `draft` returns `isError: true` with line number and `Correct example:`.
- `am_render` with both `draft` and `draft_path` returns `isError: true`; with only `panel` (missing `content`) returns `isError: true`.
- `am_app_save_state` persists `{ reply, remark, sent }` atomically to `mcp-state/<pageId>.json`; rejects invalid `pageId` (`../etc`) and oversized state `> 64 * 1024` bytes.
- `am_render` in patch mode (`panel` + `content`) updates the HTML file in place AND preserves `mcp-state/<pageId>.json` (`reply`, `remark`, `sent`).
- `am_render` with `{}` opens the most recent page (or returns `{ empty: true, recentPages: [] }` when `pages/` is empty).
- `am_render` on a large page (`> 512 KiB`, e.g. large inline SVG/PNG) sets `needsFetch: true` without `html` in `structuredContent`, and `am_app_get_page` returns the full `html`.
- `am_list_pages` and `am_app_list_pages` return recent pages sorted newest-first with `hasPendingFeedback`.

- [ ] **Step 2: Run tests to verify RED**

Run: `node --test test/mcp.test.js`
Expected: FAIL (`Cannot find module '../src/mcp.js'`).

- [ ] **Step 3: Implement `src/mcp.js`, `bin/am-mcp.js`, `am mcp` wiring in `src/cli.js`, and `am-mcp.mjs` target in `scripts/build.mjs`**

- Avoid duplicating `cmdRender` / `cmdPatch` file-writing and error-formatting logic between `src/cli.js` and `src/mcp.js`: export clean helpers (or extract `src/page-io.js` if cleaner) used by both CLI and MCP.
- Respect `test/page-format.test.js` (`readPage` only from `src/page.js`, `esc` only from `src/svg/text.js`) and `test/language.test.js` (English-only strings/comments).
- Check `server.server.getClientCapabilities()` for MCP App UI extension (`getUiCapability`) to tailor the guidance line in tool `content`.

- [ ] **Step 4: Build bundles and run tests to verify GREEN**

Run: `npm run build && node --test test/mcp.test.js test/cli.test.js test/page-format.test.js test/language.test.js`
Expected: `am.mjs` and `am-mcp.mjs` build cleanly; all tests PASS.

- [ ] **Step 5: Commit**

```bash
git add src/mcp.js src/cli.js bin/am-mcp.js scripts/build.mjs skills/answer-me-with-html/scripts/am.mjs skills/answer-me-with-html/scripts/am-mcp.mjs test/mcp.test.js
git commit -m "feat(mcp): implement MCP server with am_render, state tools, and am-mcp bundle"
```

---

### Task 6: Antigravity Plugin Packaging, `SKILL.md` Update, Installer & Tests

**Files:**
- Create: `plugins/antigravity/plugin.json`
- Create: `plugins/antigravity/mcp_config.json`
- Create: `plugins/antigravity/rules/AGENTS.md`
- Create: `scripts/install-antigravity.mjs`
- Modify: `package.json` (add `"install:antigravity"` script)
- Modify: `scripts/release.mjs` (include `plugins/antigravity/plugin.json`)
- Modify: `skills/answer-me-with-html/SKILL.md` (add concise MCP App workflow note without altering lines pinned by `test/skill-*.test.js`)
- Modify: `test/install.test.js` (verify `plugins/antigravity/plugin.json` version matches `package.json`, `mcp_config.json` parses and points to `${PLUGIN_ROOT}/skills/answer-me-with-html/scripts/am-mcp.mjs`, no `SKILL.md` inside `plugins/antigravity/`, and `installAntigravity()` assembles a complete self-contained plugin into a temp dir that renders without `node_modules`)

**Interfaces:**
- Produces:
  - `plugins/antigravity/` metadata files
  - `scripts/install-antigravity.mjs` (`export function installAntigravity({ targetDir, rootDir })`)
  - Updated `skills/answer-me-with-html/SKILL.md`

- [ ] **Step 1: Write failing tests in `test/install.test.js` for Antigravity plugin packaging and installer**

Tests:
- `plugins/antigravity/plugin.json` has `version === VERSION` and `name === 'answer-me-with-html'`.
- `plugins/antigravity/mcp_config.json` declares `mcpServers['answer-me-with-html']` pointing to `${PLUGIN_ROOT}/skills/answer-me-with-html/scripts/am-mcp.mjs`.
- `plugins/antigravity/` contains no `SKILL.md` (so `npx skills add` never sees duplicates) and no symlinks.
- `installAntigravity({ targetDir: tmpDir })` creates `plugin.json`, `mcp_config.json`, `rules/AGENTS.md`, `assets/logo.svg`, and `skills/answer-me-with-html/scripts/am-mcp.mjs` + `am.mjs` with zero symlinks and zero `node_modules`, and the assembled `am-mcp.mjs` starts and answers an MCP `initialize` request outside the repo.

- [ ] **Step 2: Run install and skill tests to verify RED**

Run: `node --test test/install.test.js test/skill-dir.test.js test/skill-ask.test.js test/skill-output.test.js`
Expected: FAIL on missing `plugins/antigravity/plugin.json` and `scripts/install-antigravity.mjs`.

- [ ] **Step 3: Create `plugins/antigravity/*`, `scripts/install-antigravity.mjs`, update `scripts/release.mjs`, `package.json`, and `skills/answer-me-with-html/SKILL.md`**

- `skills/answer-me-with-html/SKILL.md`: add an introductory MCP note before `## 2. Workflow (one Bash call)` (or inside a dedicated `### When MCP tools are available` subsection) instructing Agents with the `am_render` MCP tool to prefer calling `am_render` directly (and to skip blocking choice tools when the interactive MCP App opens), without touching any of the lines asserted by `test/skill-dir.test.js`, `test/skill-ask.test.js`, `test/skill-output.test.js`, or `test/language.test.js`.

- [ ] **Step 4: Run tests and rebuild**

Run: `npm run build && node --test test/install.test.js test/skill-dir.test.js test/skill-ask.test.js test/skill-output.test.js test/bundle.test.js test/language.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add plugins/antigravity/ scripts/install-antigravity.mjs scripts/release.mjs package.json skills/answer-me-with-html/SKILL.md test/install.test.js
git commit -m "feat(antigravity): add plugin bundle, installer, and MCP skill instructions"
```

---

### Task 7: End-to-End Browser Verification, Full Suite, Snapshot Check & Antigravity Live Install

**Files:**
- Modify: `test/reply-browser.test.js` (add headless Chrome E2E tests driving `MCP_VIEWER_HTML` with a mocked `postMessage` MCP host for per-panel Send, edit-after-send, batch Send all, and `am_render` patch re-mount!)

**Interfaces:**
- Verifies every end-to-end requirement from the spec and user request in real Chromium + real Antigravity plugin installation.

- [ ] **Step 1: Add Chrome E2E tests for `MCP_VIEWER_HTML` in `test/reply-browser.test.js`**

Test scenario in real headless Chrome (via `iframe` hosted in a minimal `postMessage` parent harness):
1. Load `MCP_VIEWER_HTML`, handle `ui/initialize` -> `ui/notifications/initialized`, send `ui/notifications/tool-result` with a rendered `sheet` + `ask` + 2 panels.
2. Type comment in Panel A -> click Panel A's `.am-btn--send-one` -> assert `ui/message` payload contains Panel A's comment only (`# Re: ...`, `## Comments`, Panel A), button becomes disabled, `.am-comment-status` reads `Sent ✓`, `am_app_save_state` tool call recorded.
3. Type comment in Panel C, answer `ask`, add `remark`, click `.am-reply-bar` **Send all** -> assert `ui/message` payload contains `Decisions` + Panel C + `Remarks` and does NOT duplicate Panel A! Assert `.am-reply-bar` updates to `All sent ✓`.
4. Edit Panel A comment -> assert Panel A Send button re-enables and status clears; click **Send all** -> assert only Panel A's updated comment is sent.
5. Deliver a second `ui/notifications/tool-result` (simulating `am_render` patch) -> assert updated content renders, state restores cleanly, and clicking Send once fires exactly 1 `ui/message` (no leaked listeners).

- [ ] **Step 2: Run full test suite (`npm test` and `AM_E2E=1`) and snapshot diff check**

Run:
- `npm run build`
- `npm test`
- `AM_E2E=1 node --test test/reply-browser.test.js`
- `node scripts/snapshot.mjs` (inspect any expected snapshot diffs from `ui.reply` / `base.css` additions, verify zero unintended regressions)

Expected: `npm test` passes 100%, `AM_E2E=1` browser reply + MCP viewer tests pass 100%.

- [ ] **Step 3: Commit E2E tests and any final fixes**

```bash
git add test/reply-browser.test.js
git commit -m "test(e2e): verify MCP App viewer per-panel send, batch send, and patch remount"
```

- [ ] **Step 4: Install plugin into Antigravity & verify live discovery**

Run:
- `npm run install:antigravity` (installs to `C:\Users\杜雯婧\.gemini\config\plugins\answer-me-with-html\`)
- Query `GetAllPlugins` (via Windows PowerShell snippet from `plugin` skill, outside sandbox only if localhost is blocked in sandbox) and verify `answer-me-with-html` appears with `skills: ["answer-me-with-html"]` and `mcp: ["answer-me-with-html_answer-me-with-html"]` (or expected server name), and verify `RefreshMcpServers` or stdio handshake with the installed `am-mcp.mjs` succeeds.
- Verify `git status` is clean and **DO NOT `git push`**.
