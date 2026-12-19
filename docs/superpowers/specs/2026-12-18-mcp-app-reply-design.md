# Design: Antigravity MCP Server & MCP App Direct Reply (`answer-me-with-html`)

## 1. Intent and Why

Today, `answer-me-with-html` generates standalone HTML pages where readers can select `ask` options, type per-panel comments (`.am-comment` textareas in `src/runtime/reply.js`), and attach block-level remarks (`src/runtime/remark.js`). However, there is no channel back to the Agent: readers must click **Reply / Copy** (`replyText()` in `src/runtime/reply-text.js`) and manually paste the Markdown text into the harness chat box.

Upgrading `answer-me-with-html` with an **MCP server and Antigravity MCP App** (`ui://` resource rendered inside Antigravity inline or in `aux_pane`) eliminates manual copy-paste:
- **Per-panel immediate send:** Every panel comment box includes a **Send** button so the reader can send that single comment directly to the owning Agent conversation immediately after typing it.
- **Batch send:** The bottom reply bar (`.am-reply-bar`) and Reply preview dialog (`.am-reply`) include a **Send all** button to send all unsent comments, `ask` decisions, and `remark` annotations in one message.
- **Antigravity verification:** Packaged as a native Antigravity plugin so `answer-me-with-html` works out of the box in Antigravity.

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- Ship a stdio MCP server (`src/mcp.js`, bundled to `skills/answer-me-with-html/scripts/am-mcp.mjs`, also runnable via `am mcp`) exposing model-visible tools `am_render` (supporting render, patch, open-existing, and `{}` launch) and `am_list_pages`, plus app-only tools `am_app_get_page`, `am_app_save_state`, and `am_app_list_pages`.
- Serve an MCP App UI resource `ui://answer-me-with-html/viewer.html` (`text/html;profile=mcp-app`) that renders `sheet`, `doc`, and `explorer` pages inside Antigravity (`aux_pane` with `hideFloatingComposer: true`, and inline with `scrollable: false`).
- Wire `src/runtime/reply.js` to an optional `window.__amMcp` bridge so:
  - Each panel `.am-comment` gets a **Send** button (plus `Ctrl/Cmd+Enter`) calling `app.sendMessage()`.
  - The bottom `.am-reply-bar` and `.am-reply` dialog get a **Send all** button calling `app.sendMessage()`, while retaining **Copy reply** as a fallback.
  - Sent snapshots are tracked and persisted so single-panel sends are not duplicated by a subsequent **Send all** unless edited afterwards.
- Persist reply, remark, and sent state on disk (`<amHome>/mcp-state/<pageId>.json`) via `am_app_save_state` because MCP App iframes do not preserve `localStorage`.
- Preserve 100% of existing standalone CLI (`am render`, `am patch`, `am serve`, `am video`, `am export`, `am clean`, `am config`, `am theme`) and offline HTML behavior.
- Package an Antigravity plugin metadata folder (`plugins/antigravity/`) with an installer (`scripts/install-antigravity.mjs`) that assembles `%USERPROFILE%\.gemini\config\plugins\answer-me-with-html\` without duplicating `SKILL.md` or bundles in git.

### Non-Goals
- Rendering `am video` explainer video players inside the MCP App (videos remain CLI/browser pages; `am_render` handles `sheet`, `doc`, and `explorer` pages).
- Pushing comments asynchronously from an external browser tab (`file://` or `am serve` in Chrome) without MCP App host capabilities (those environments keep the Copy workflow).

### Anti-Goals
- Blocking the Agent turn with a long-polling `wait_for_reply` MCP tool.
- Weakening standalone HTML CSP (`src/csp.js`) or violating `test/language.test.js` / `test/page-format.test.js` / `test/install.test.js` / `test/skill-*.test.js`.
- Breaking `skills/` self-containment (no `node_modules` or symlinks inside `skills/`).

## 3. Approaches Considered

### Approach A (Selected): Antigravity MCP App (`ui://` Viewer + `app.sendMessage`)
- **How it works:** The Agent calls `am_render` (either with a new draft or with `panel` + `content` to patch an existing page). The MCP server renders the page via `renderDoc()` (saving the `.html` to `pages/` as usual) and opens `ui://answer-me-with-html/viewer.html` in Antigravity (`aux_pane` or inline). The viewer mounts the page and attaches `window.__amMcp` wrapping `@modelcontextprotocol/ext-apps` `app.sendMessage()` and `app.callServerTool()`.
- **Pros:** Non-blocking; sends messages directly into the owning Agent conversation anytime across turns; supports both single-panel Send and batch Send all; updates the open side pane in place when `am_render` patches a panel.
- **Tradeoffs:** Direct Send buttons appear only inside hosts supporting MCP App `message` capability (e.g., Antigravity); external browsers fall back to Copy. Adds `@modelcontextprotocol/sdk`, `@modelcontextprotocol/ext-apps`, and `zod` dependencies (bundled into `am-mcp.mjs` and `viewer.html`).

### Approach B (Rejected): Standard MCP Server + External Browser (`am serve`) + Blocking Wait Tool
- **How it works:** Opens an external browser tab via `am serve` and relies on a blocking `wait_for_reply` tool call that resolves when the page POSTs to HTTP.
- **Why rejected:** Standard MCP cannot push a new user message into an idle Agent turn without an active blocking tool call. It blocks the chat input while waiting, breaks after each single-item send unless re-armed, and forces users out of Antigravity into an external browser.

## 4. Architecture and Detailed Specification

### 4.1 Packaging, Dependencies, and Build Pipeline
- **Dependencies (`package.json`):**
  - `@modelcontextprotocol/sdk` (server + stdio transport)
  - `@modelcontextprotocol/ext-apps` (browser `App` SDK + host styling helpers for `viewer.html`)
  - `zod` (tool input schemas)
- **Bundling (`scripts/build.mjs`):**
  1. Build the MCP App viewer first from `src/mcp-viewer/viewer.js` + `src/mcp-viewer/viewer.html` (or template assembled in JS) into an in-memory/inline single-file HTML asset (`MCP_VIEWER_HTML` via `scripts/inline-assets.mjs` / `src/assets.js`, so `src/mcp.js` requires no external disk reads when bundled).
     - `viewer.html` MUST be one self-contained HTML file with inline `<script>` and `<style>` (no external scripts/stylesheets, obeying default MCP App CSP `default-src 'none'`).
  2. Build `bin/am.js` -> `skills/answer-me-with-html/scripts/am.mjs` (existing CLI bundle; keeps `am render` startup lean without bundling the MCP SDK unless `am mcp` delegates cleanly or spawns `am-mcp.mjs`, wait — let's keep `am.mjs` lean by making `bin/am-mcp.js` -> `skills/answer-me-with-html/scripts/am-mcp.mjs` the standalone MCP bundle, and having `am mcp` in `src/cli.js` dynamically import `src/mcp.js` in dev or spawn `am-mcp.mjs` when bundled).
  3. Keep `skills/` free of `package.json`, `node_modules/`, and symlinks so `test/install.test.js` and `scripts/smoke-install.mjs` pass.

### 4.2 MCP Server (`src/mcp.js`)

#### Tool Surface & Resource
- **Resource:**
  - URI: `ui://answer-me-with-html/viewer.html`
  - Name: `Answer me with HTML Viewer`
  - MIME Type: `text/html;profile=mcp-app`
  - `_meta`: `{ ui: { prefersBorder: false }, "com.google.antigravity/ui": { scrollable: false } }`
- **Model-visible Tools (builder call: unify render/patch/open on a single `aux_pane` tool `am_render` so the `+` menu shows one `"Answer me with HTML"` entry and subsequent patches/opens update the same open side pane in place):**
  1. `am_render` (all fields optional so `{}` `+`-menu entrypoint launches succeed):
     - `_meta`: `{ ui: { resourceUri: 'ui://answer-me-with-html/viewer.html' }, "com.google.antigravity/ui": { entrypoints: [{ type: 'aux_pane', title: 'Answer me with HTML', hideFloatingComposer: true }] } }`
     - `inputSchema` (Zod):
       - `draft`: `z.string().optional()` — extended Markdown draft text (render mode).
       - `draft_path`: `z.string().optional()` — path to a Markdown draft file (render mode, mutually exclusive with `draft`).
       - `page`: `z.string().optional()` — existing rendered `.html` file path (for patch mode when paired with `panel` + `content`, or open-existing mode when given alone).
       - `page_id`: `z.string().optional()` — existing page ID (alternative to `page` for patch or open-existing mode).
       - `panel`: `z.string().optional()` — panel ID, title, or `"ID title"` (patch mode; requires `content` and resolves `page` / `page_id` or defaults to the most recent page in `pagesDir`).
       - `content`: `z.string().optional()` — replacement Markdown section for `panel` (patch mode).
       - `cwd`: `z.string().optional()` — working directory for resolving relative `src=` code paths and image paths (defaults to `process.cwd()`).
       - `theme`: `z.string().optional()` — theme override (`auto`, `blueprint`, `shadcn`, `paper`, or installed user theme).
       - `template`: `z.enum(['sheet', 'doc', 'explorer']).optional()`.
       - `mode`: `z.enum(['auto', 'light', 'dark']).optional()`.
       - `style`: `z.enum(['off', '80', 'strict']).optional()`.
       - `out`: `z.string().optional()` — optional output `.html` path (render mode).
       - `replace`: `z.string().optional()` — existing page path to replace upon success (render mode).
     - Mode routing:
       - **Patch mode** (`panel` or `content` provided): requires both `panel` and `content` (returns actionable `isError: true` if one is missing); resolves target HTML via `page` / `page_id` / latest page in `pagesDir`; calls `readPage`, `replacePanel`, `loadMath`, `renderDoc`, overwrites the HTML file in place, updates stored `version` in `mcp-state/<pageId>.json` while **preserving** the user's `reply`, `remark`, and `sent` state across the patch (mirroring `remark.js` and `reply.js` cross-patch behavior).
       - **Open mode** (`page` or `page_id` provided without `draft`, `draft_path`, `panel`, `content`): reads that existing `.html` file inside `pagesDir` (or `tempHome/pages`) and returns its `structuredContent` + persisted `state`.
       - **Empty / `+`-menu launch** (`{}` — none of `draft`, `draft_path`, `page`, `page_id`, `panel`, `content`): loads the most recently modified `.html` page in `pagesDir` (and attaches `recentPages`), or if none exists returns `{ empty: true, recentPages: [] }` so the viewer displays a clean welcome view.
       - **Render mode** (`draft` or `draft_path` provided; rejects if both are provided): runs `loadMath` + `renderDoc` (same config/themes/warnings pipeline as `cmdRender` in `src/cli.js`), writes `.html` atomically via shared helper, removes `replace` target if applicable, computes `pageId` = 16-byte SHA-256 hex prefix of the resolved canonical file path, and loads existing state if `version` (`${mtimeMs}:${size}:${ino}`) matches.
     - Payload & client capability handling:
       - Checks client UI support via `@modelcontextprotocol/ext-apps` `getUiCapability(server.server.getClientCapabilities())` (or checks extension `'io.modelcontextprotocol/ui'`).
       - `content` (text returned to the model — never dumps raw HTML): includes `✓ <filePath>`, summary line, and any STE/code/ref/math/diagram/html warnings. When the client supports MCP App UI, instructs the model that the page is rendered in the interactive MCP App view (with direct per-panel Send and batch Send all) so the model should NOT invoke a separate blocking choice tool (`ask_user_question`) or tell the user to switch to an external browser. When the client does NOT support MCP App UI, advises sharing the `[file:///...](file:///...)` link.
       - `structuredContent`:
         - If `Buffer.byteLength(html, 'utf8') <= 512 * 1024`: `{ pageId, title, filePath, warnings, state, html }`.
         - Else: `{ pageId, title, filePath, warnings, state, needsFetch: true }` (so the MCP App calls `am_app_get_page`).
       - On `ParseError`, `RenderError`, `DraftErrors`, `LintError`: returns `{ isError: true, content: [{ type: 'text', text: formattedErrors }] }` with exact line numbers and examples so the model can fix the draft and re-call `am_render`.
  2. `am_list_pages`:
     - `annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }`
     - `inputSchema`: `{ limit: z.number().int().min(1).max(50).default(15) }`
     - Lists recent rendered `.html` files in `pagesDir` with `{ pageId, fileName, filePath, title, updatedAt, hasPendingFeedback }`.
- **App-only Tools (`_meta: { ui: { visibility: ['app'] } }`):**
  3. `am_app_get_page`:
     - `inputSchema`: `{ pageId: z.string() }`
     - Validates `pageId` format (`/^[0-9a-f]{32}$/`), looks up the registered file path in `mcp-state/<pageId>.json` (or scans `pagesDir` for matching hash), reads the HTML file, and returns `{ pageId, title, filePath, html, state }`.
  4. `am_app_save_state`:
     - `inputSchema`: `{ pageId: z.string(), patch: z.object({ reply: z.any().optional(), remark: z.any().optional(), sent: z.any().optional() }) }`
     - Atomically merges `patch` into `<amHome>/mcp-state/<pageId>.json` (`0o600`, max 64 KiB, with canonical `filePath` and `version`), matching the atomic write pattern of `src/serve.js`.
  5. `am_app_list_pages`:
     - `inputSchema`: `{ limit: z.number().int().min(1).max(50).default(20) }`
     - Allows the viewer's empty/welcome state or switcher to list and open recent pages via `am_app_get_page`.

### 4.3 Runtime Reply, Per-Panel Send & Batch Send (`src/runtime/reply.js`, `src/runtime/remark.js`, `src/themes/base.css`, `src/languages/*.js`)

#### Host Bridge Contract (`window.__amMcp`)
`viewer.html` sets `window.__amMcp` before executing page runtime scripts:
```js
{
  pageId: string,
  canSend: boolean,           // Boolean(app.getHostCapabilities()?.message)
  restored: { reply?, remark?, sent? } | null,
  sendMessage: (text: string) => Promise<void>, // calls app.sendMessage({ role: 'user', content: [{ type: 'text', text }] })
  saveState: (patch: object) => Promise<void>,  // debounced/eagerly persisted via app.callServerTool('am_app_save_state', ...)
  openLink: (url: string) => Promise<void>,     // calls app.openLink({ url })
}
```
Notice: `reply.js` and `remark.js` already support a `serve` persistence channel (`restored` + `saveSoon` + `flushSave`). We unify persistence across `localStorage`, `serve`, and `mcp` into one clean storage helper so there is no duplicated debounce/flush code.

#### Sent-State Tracking & Deduplication
`reply.js` maintains:
- `sent.comments`: `{ [panelId]: string }` — exact `box.value` last sent for that panel.
- `sent.asks`: `{ [questionKey]: { touched: boolean, picked: string[] } }` — exact snapshot last sent for each `ask`.
- `sent.remarks`: `string` — serialized JSON of the remark list (`[{ key, kind, note }]`) last sent (tracked via `window.__amRemarkSnapshot?.()` or comparing against current `window.__amRemarkData()`).

Helper rules:
- A panel comment is **unsent** when `box.value.trim() !== '' && box.value !== (sent.comments[id] ?? '')`.
- A panel comment is **already sent** when `box.value.trim() !== '' && box.value === sent.comments[id]`.
- An `ask` decision is **pending** when:
  - `touched.has(ask)` and its `{ touched: true, picked }` differs from `sent.asks[key]`, OR
  - `!touched.has(ask)` and `sent.asks[key]` is undefined AND there is at least one other pending item (touched ask, unsent comment, or unsent remark) being batch-sent — wait: simpler and clearer: `pendingDecisions()` includes any `ask` whose current `{ touched, picked }` has changed relative to `sent.asks[key]`, PROVIDED that if ALL remaining asks are untouched and NO comments/remarks/touched asks are pending, nothing is pending! Once batch-sent, every `ask` included in that batch records its `{ touched, picked }` in `sent.asks`, so a later batch send after commenting on another panel does NOT repeat untouched or already-sent asks unless the user changes an option!
- Remarks are **pending** when `currentRemarksKey !== sent.remarks` and `currentRemarks.length > 0` (if remarks were cleared back to 0, nothing is pending). Note: when remarks are cleared or modified, `sent.remarks` comparison naturally detects changes! Even better: track `sent.remarkItems` as a map/set of serialized `panel|quote|kind|note` (or `key -> { kind, note }`) so if remark #1 was already sent and the user adds remark #2, **Send all** only sends remark #2 (the newly added/edited remark)! Let's expose `window.__amRemarkRaw?.()` or `id` on each item returned by `window.__amRemarkData()` (`{ id: key, panel, quote, kind, note }`) — wait: check `test/reply.test.js` (`replyText` ignores extra properties on remark objects, so adding `id: key` or reading `key` inside `reply.js` breaks zero existing tests!). Recording `sent.remarks[item.id] = `${item.kind}\0${item.note}`` gives exact per-remark deduplication too!

#### UI Changes in `src/runtime/reply.js` & `src/themes/base.css`
1. **Per-panel comment box (`.am-comment`):**
   - Add `<div class="am-comment-actions">` inside `.am-comment` right below `<textarea>`.
   - When `mcp?.canSend` is falsy (standalone HTML / `am serve` / global view without `message` capability), set `actions.hidden = true`.
   - Inside `.am-comment-actions`:
     - `<span class="am-comment-status" aria-live="polite"></span>` (displays `ui.sent` e.g. `"Sent ✓"` / `"已发送 ✓"` when `box.value.trim()` matches `sent.comments[id]`, cleared as soon as the user edits the textarea).
     - `<button type="button" class="am-btn am-btn--send-one">` labeled `ui.send` (`"Send"` / `"发送"`). Disabled when `!box.value.trim()` or when already sent unchanged or while sending.
   - Clicking **Send** (or pressing `Ctrl/Cmd+Enter` inside the comment `<textarea>` when enabled):
     - Builds Markdown via `replyText({ title, decisions: [], comments: [{ panel: id, title: panelOf(box).title, text: box.value }], remarks: [], ui, rtl })`.
     - Disables button (`ui.sending`), awaits `mcp.sendMessage(msg)`.
     - On success: stores `sent.comments[id] = box.value`, saves state, updates `.am-comment-status` to `ui.sent`, disables Send button until edited, refreshes `.am-reply-bar`.
     - On failure: briefly shows `ui.sendFailed` (`"Send failed"` / `"发送失败"`) and re-enables the button without marking sent.
2. **Bottom floating bar (`.am-reply-bar`):**
   - Shows pending counts when `mcp?.canSend` (or total counts in standalone mode).Wait: what if the user sent Panel A individually, and now there are 0 pending items? If we still allow clicking **Preview** to view/copy the full reply OR hide the bar when 0 items exist vs show `"Sent ✓"`? Better UX:
     - When there are **pending** items (`pendingCount > 0`): `.am-reply-bar` is visible, shows pending counts, **Preview**, **Copy reply** (if standalone or secondary), and when `mcp?.canSend`: primary **Send all** button (`am-btn--reply`, text `ui.sendAll`).
     - When `pendingCount === 0` and at least one item was sent (`hasAnyInput`): keep `.am-reply-bar` visible with `ui.allSent` (`"All sent ✓"` / `"已全部发送 ✓"`) + **Preview** (which shows full reply for reference/copy), and hide/disable **Send all** so the user gets calm confirmation instead of wondering where their comment went!
     - When `hasAnyInput === false`: `bar.hidden = true` (unchanged).
3. **Reply Preview Dialog (`.am-reply`):**
   - In MCP mode (`mcp?.canSend`):
     - Shows `composePending()` if pending items exist (with a primary **Send all** button + **Copy reply** + **Close**), or if nothing is pending shows `compose()` (with **Send all** disabled and **Copy reply** enabled so the user can still copy the full historical summary if desired).
   - Clicking **Send all** (from either `.am-reply-bar` or `.am-reply` dialog):
     - Awaits `mcp.sendMessage(pendingText)`.
     - On success: marks all included comments, asks, and remarks as sent in `sent`, saves state, closes the dialog if open, refreshes `.am-comment` statuses and `.am-reply-bar`.
4. **Localization (`src/languages/*.js`):**
   - Add required keys to `ui.reply` across all 6 language files (`en.js`, `zh.js`, `zh-Hant.js`, `ja.js`, `he.js`, `tr.js`):
     - `send`: `'Send'` / `'发送'` / `'傳送'` / `'送信'` / `'שליחה'` / `'Gönder'`
     - `sendAll`: `'Send all'` / `'统一发送'` / `'統一傳送'` / `'まとめて送信'` / `'שליחת הכל'` / `'Tümünü gönder'`
     - `sending`: `'Sending…'` / `'发送中…'` / `'傳送中…'` / `'送信中…'` / `'שולח…'` / `'Gönderiliyor…'`
     - `sent`: `'Sent ✓'` / `'已发送 ✓'` / `'已傳送 ✓'` / `'送信済み ✓'` / `'נשלח ✓'` / `'Gönderildi ✓'`
     - `allSent`: `'All sent ✓'` / `'已全部发送 ✓'` / `'已全部傳送 ✓'` / `'すべて送信済み ✓'` / `'הכל נשלח ✓'` / `'Tümü gönderildi ✓'`
     - `sendFailed`: `'Send failed'` / `'发送失败'` / `'傳送失敗'` / `'送信失敗'` / `'השליחה נכשלה'` / `'Gönderilemedi'`
     - `hintMcp`: localized hint for the Reply dialog when `mcp?.canSend` is true (e.g. `"Send directly to the agent conversation, or copy as Markdown."` / `"直接发送到当前 Agent 对话，或复制 Markdown 文本。"`).
   - Ensures `test/languages-registry.test.js` passes 100%.

### 4.4 MCP App Viewer (`src/mcp-viewer/viewer.js`)
- Uses `@modelcontextprotocol/ext-apps` (`App`, `applyDocumentTheme`, `applyHostStyleVariables`).
- Registers handlers **before** `await app.connect()`:
  - `app.ontoolinput`: shows lightweight loading banner while `renderDoc` runs.
  - `app.ontoolresult`: extracts `structuredContent`; if `needsFetch` is true, calls `app.callServerTool({ name: 'am_app_get_page', arguments: { pageId } })`; then calls `mountPage(payload)`.
  - `app.onhostcontextchanged`: updates `applyDocumentTheme`, `applyHostStyleVariables`, and if page `data-mode="auto"`, reflects host `light`/`dark` cleanly.
  - `app.ontoolcancelled`: clears loading indicator.
- **`mountPage(payload)` lifecycle:**
  1. Tears down any previous mounted page: aborts previous `AbortController`, clears any registered timeouts/intervals/observers, removes previous `.am-reply`, `.am-reply-bar`, `.am-remark-pop`, `.am-closing`, `.am-lightbox`, and clears `#am-mount` and `#am-page-style`.
  2. Parses `payload.html` with `DOMParser`:
     - Copies `<html>` attributes (`lang`, `dir`, `data-theme`, `data-mode`, `data-style`, `data-scale`, `data-resize`) to `document.documentElement` (and resets omitted ones).
     - Moves `<style>` text into `<style id="am-page-style">`.
     - Moves body elements (excluding `<script>` tags) into `#am-mount`.
  3. Initializes `window.__amMcp` with:
     - `pageId: payload.pageId`
     - `canSend: Boolean(app.getHostCapabilities()?.message)`
     - `restored: payload.state ?? null`
     - `sendMessage`: sends via `app.sendMessage({ role: 'user', content: [{ type: 'text', text }] })`
     - `saveState`: debounces rapid typing (400 ms) and persists via `app.callServerTool({ name: 'am_app_save_state', arguments: { pageId, patch } })` (and flushes immediately on send or `visibilitychange` / `pagehide`).
  4. Runs the bundled `answer-me-with-html` runtime initializers (`RUNTIME_JS` + conditional `WIDTH_JS`, `TABLE_JS`, `DELTA_JS`, `STEPS_JS`, `EXPLORER_JS`, `IMAGE_LIGHTBOX_JS`, `UPDATE_JS` — evaluated or invoked inside a scoped mount function whose global `document.addEventListener`, `window.addEventListener`, `setInterval`, `setTimeout`, and `ResizeObserver`/`MutationObserver` are tracked against the mount `AbortController` so re-mounting via `am_patch` leaves zero stale listeners!).
     - Note: `eval` / `new Function` are blocked by `default-src 'none'` CSP without `'unsafe-eval'`, so **never** use `eval` or `new Function`! Instead, compile/bundle the runtime initializers directly as ES module functions imported into `src/mcp-viewer/viewer.js` (wrapping each conditional module `initTable()`, `initDelta()`, `initSteps()`, `initExplorer()`, `initLightbox()`, `initWidth()`, `initRuntime()`, `initUpdate()` or composing them statically in `viewer.js` under a small listener-tracking scope)! Zero `eval`, 100% CSP compliant!
  5. Intercepts outbound `<a href="http...">` clicks inside `#am-mount` and routes them through `app.openLink({ url })` when `app.getHostCapabilities()?.openLinks` is present.
  6. Note on snapshot parity (`scripts/snapshot.mjs`): check whether adding the new `ui.reply` keys and `.am-comment-actions` CSS changes standalone HTML snapshots vs `origin/main` — yes, `renderDoc` includes `ui.reply` in `data-ui` and the new CSS rules in `base.css`, which is an intended feature addition per `CONTRIBUTING.md`. When `mcp` is absent, `.am-comment-actions` is `hidden` and standalone HTML behaves identically for offline readers.

### 4.5 Antigravity Plugin Integration & Skill Guidance
- **Antigravity plugin metadata (`plugins/antigravity/` in repo, no duplicate `SKILL.md` or built bundles in git) + installer (`scripts/install-antigravity.mjs`):**
  - `plugins/antigravity/plugin.json`: `name: "answer-me-with-html"`, `displayName: "Answer me with HTML"`, `version` (pinned with `package.json` in `test/install.test.js` and updated by `scripts/release.mjs`), `description`, `logo: "assets/logo.svg"`, `suggestedPrompts` (3 starter prompts).
  - `plugins/antigravity/mcp_config.json`:
    ```json
    {
      "mcpServers": {
        "answer-me-with-html": {
          "command": "node",
          "args": ["${PLUGIN_ROOT}/skills/answer-me-with-html/scripts/am-mcp.mjs"]
        }
      }
    }
    ```
  - `plugins/antigravity/rules/AGENTS.md`: concise instruction (only active when the plugin is enabled) telling the Agent in Antigravity to call the `am_render` MCP tool (both for new pages and for patching via `panel` + `content`), skip calling `ask_user_question` when `am_render` opens the interactive MCP App view, and avoid telling users to open an external browser when MCP App UI is active.
  - `scripts/install-antigravity.mjs` (also exposed as `npm run install:antigravity`): assembles `%USERPROFILE%\.gemini\config\plugins\answer-me-with-html\` (or `$HOME/.gemini/config/plugins/answer-me-with-html`) cleanly without symlinks by copying `plugins/antigravity/*`, `docs/logo.svg` -> `assets/logo.svg`, and `skills/answer-me-with-html/` -> `skills/answer-me-with-html/`. Keeping `skills/answer-me-with-html/` absent from `plugins/antigravity/` in git avoids duplicate `SKILL.md` detection by `npx skills add` (`scripts/smoke-install.mjs`) and avoids committing duplicate multi-MB bundles.
- **`skills/answer-me-with-html/SKILL.md` updates:**
  - Add an MCP section explaining that when the `am_render` MCP tool is available, prefer calling it with the Markdown draft (or `panel` + `content` to patch) so the interactive page opens inside the host UI with per-panel Send and batch Send all — and skip the blocking chat choice tool (`ask_user_question` / `AskUserQuestion`) when the MCP App UI is active, while preserving all existing lines/headings required by `test/skill-dir.test.js`, `test/skill-ask.test.js`, `test/skill-output.test.js`, and `test/language.test.js`.

## 5. Testing & Verification Strategy
- **Unit & Integration Tests (`npm test`):**
  - `test/reply.test.js`: test `replyText` and pending/sent deduplication logic (`composePending`, single-panel message formatting, editing after send resets sent status).
  - `test/mcp.test.js`: test MCP server over in-memory/stdio client (`Client` from `@modelcontextprotocol/sdk`):
    - `listResources` & `readResource('ui://answer-me-with-html/viewer.html')` returns `text/html;profile=mcp-app` self-contained HTML without external network links or `eval`.
    - `am_render` with `{}` entrypoint launch, with valid draft, with large >512 KiB image draft (`needsFetch` + `am_app_get_page`), with invalid draft (`isError: true` + line numbers), with `panel` + `content` patch mode (updates HTML in place and preserves `mcp-state`), and with `page` / `page_id` open mode.
    - `am_app_save_state` persists atomically and enforces size/ID validation.
    - `am_list_pages` and `am_app_list_pages`.
  - `test/install.test.js`, `test/language.test.js`, `test/page-format.test.js`, `test/languages-registry.test.js`, `test/skill-*.test.js`, `test/bundle.test.js`: all pass!
- **Browser E2E Tests (`AM_E2E=1`):**
  - Test `viewer.html` in headless Chrome with a mocked `window.parent.postMessage` MCP Apps host:
    - Verify `ui/initialize` handshake, rendering a rendered page (`sheet`, `doc`, `ask`, `remark`, `flow` diagram).
    - Type a comment in Panel A, click per-panel **Send** -> verifies `ui/message` JSON-RPC request fires with Panel A's Markdown comment, status shows `"Sent ✓"`, Send button disables.
    - Edit Panel A or add Panel C comment + answer `ask` + add `remark`, click **Send all** in `.am-reply-bar` -> verifies `ui/message` sends only unsent/modified items (no duplicate Panel A if unedited), marks all sent, `.am-reply-bar` shows `"All sent ✓"`.
    - Call `ontoolresult` again (`am_render` in patch mode) -> verifies DOM updates cleanly without duplicate listeners or stale `.am-reply-bar`, and preserves state.
- **Live Antigravity Acceptance Verification:**
  - Install plugin into `C:\Users\杜雯婧\.gemini\config\plugins\answer-me-with-html\`, verify discovery via `GetAllPlugins` (and `RefreshMcpServers`), test `am_mcp` server startup and MCP handshake, and provide clear verification steps for the user in Antigravity!
