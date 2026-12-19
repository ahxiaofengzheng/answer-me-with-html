# Panel Selection Quote & Rich Comment Input Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let readers select text inside any panel of a rendered `answer-me-with-html` page (both standalone `file://` / `am serve` browser tabs and the Antigravity MCP App viewer), click a floating **Quote** popover near the selection to insert a styled `❝ <quote>` token into that panel's comment box, and freely delete, copy, cut, and paste quote tokens across any comment box with full recognition and persistence.

**Architecture:** `src/runtime/comment-quote.js` provides pure canonical serialization (`❝ <text> ❞`), parsing, clipboard HTML encoding, and `# Re:` reply line formatting shared by `reply-text.js`, `reply-view.js`, and `comment-editor.js`. `src/runtime/comment-editor.js` replaces `<textarea>` in `.am-comment` with a `contenteditable="true"` `.am-comment-input` rich editor hosting atomic `.am-quote-chip` elements and synchronous `clipboardData` `copy`/`cut`/`paste` handlers (`text/html` + `text/plain`) that work offline on `file://`. `src/runtime/reply.js` adds `.am-quote-pop` click-only selection quoting (using `math-text.js` for formulas), `src/themes/base.css` styles everything via theme CSS tokens, and `scripts/build.mjs` + `scripts/install-antigravity.mjs` ship the updated bundles to `skills/` and Antigravity.

**Tech Stack:** Node.js `>=20` (ESM), browser DOM / Selection / Clipboard APIs, `esbuild`, `node:test`, headless Chrome CDP (`AM_E2E=1`).

**Spec:** [docs/superpowers/specs/2026-12-19-inline-quote-design.md](../specs/2026-12-19-inline-quote-design.md)

## Global Constraints

- Node.js `>=20`, ESM (`"type": "module"`).
- `test/language.test.js`: all `src/`, `bin/`, `scripts/`, `SKILL.md` (outside `description:`), and test names/comments must be English; localized UI labels live in `src/languages/*.js` (all 6 files `en`, `zh`, `zh-Hant`, `ja`, `he`, `tr` must share identical keys).
- `test/page-format.test.js`: `<html...>` / `#am-source` parsing stays in `src/page.js`; server-side HTML escaping uses `esc()` from `src/svg/text.js`.
- `test/theme-files.test.js`: `src/themes/base.css` uses existing CSS variables only (no hard-coded colors); `THEME_SELECTORS` in `src/themes/selectors.js` keeps all existing entries.
- `test/remark.test.js`: `RUNTIME_JS.slice(RUNTIME_JS.indexOf('data-am="remark"'))` scans `ui.<key>` against `ui.remark`, so reply/comment modules reading `ui.*` must appear **before** `remark.js` in `src/runtime/compose.js`.
- Strict CSP (`src/csp.js`): zero external network requests, zero `eval` / `new Function`, zero inline event attributes.
- Click-only `.am-quote-pop`: **no** global keyboard shortcut (`Ctrl+L`, etc.) is bound for quoting.
- Git constraint: commit each completed task locally; strictly **NO `git push`**.

## Review Focus

1. **Quoted source containing `❝`, `❞`, Windows paths (`C:\foo`), or math (`$x^2$`):** `sanitizeQuoteSource()` preserves backslashes verbatim, normalizes literal `❝`/`❞` to curly quotes, and `extractRangeText()` reads `<math data-am-tex="...">` via `math-text.js` so formulas and Windows paths round-trip cleanly.
2. **Mixed text + chip selection in `copy` / `cut` / `paste` across `file://` and panels:** Copying a selection spanning `[typed1][chip][typed2]` writes both `text/html` (`data-am-quote`) and `text/plain` (`❝ ... ❞`), works without `navigator.clipboard` permissions on `file://`, removes selected chips/text cleanly on `cut`, and parses external `❝ line` plain text into chips on `paste`.
3. **Standalone browser vs MCP App patch remounts & keyboard interactions:** `.am-quote-pop` has `data-export-skip=""`, is hidden in `@media print`, is included in `BODY_OVERLAY_SELECTORS` (`src/mcp-viewer/mount.js`), and `steps.js` / `explorer-view.js` / `remark.js` ignore `[contenteditable]` / `.am-comment` / `.am-quote-pop` so typing Arrow/Escape/clicking inside a comment box never hijacks diagrams or remark mode.
4. **IME composition & empty state normalization:** During `e.isComposing`, `Enter` / `Backspace` / `Delete` inside `.am-comment-input` are never intercepted; deleting the last chip or text clears stray `<br>` nodes so `:empty::before` placeholder reappears and `box.value.trim() === ''` drops sent/pending badges cleanly.
5. **Cross-panel / cross-page pasting of multi-line quotes & RTL mixed runs:** Multi-line quotes stay wrapped cleanly inside `.am-quote-chip` with `<bdi>` direction isolation and render in `replyText()` as `  > ❝ line0` + `  >   line1` while keeping every line safely quoted behind `  > `.

---

### Task 1: Canonical Quote Serialization, Reply Formatting, Reply Preview, and Localization

**Files:**
- Create: `src/runtime/comment-quote.js`
- Modify: `src/runtime/reply-text.js`
- Modify: `src/runtime/reply-view.js`
- Modify: `src/runtime/compose.js`
- Modify: `src/languages/en.js`, `src/languages/zh.js`, `src/languages/zh-Hant.js`, `src/languages/ja.js`, `src/languages/he.js`, `src/languages/tr.js`
- Create: `test/comment-quote.test.js`
- Modify: `test/reply.test.js`

**Interfaces:**
- Produces (`src/runtime/comment-quote.js`):
  - `export const QUOTE_OPEN = '\u275D'` (`❝`), `export const QUOTE_CLOSE = '\u275E'` (`❞`)
  - `export function sanitizeQuoteSource(raw)` -> `string`
  - `export function serializeCommentSegments(segments)` -> `string`
  - `export function parseCommentSegments(raw, { acceptBareLine = false } = {})` -> `Array<{ type: 'text', value: string } | { type: 'quote', text: string }>`
  - `export function formatCommentReplyLines(raw)` -> `string[]` (lines prefixed with `  > `)
  - `export function segmentsToClipboardHtml(segments)` -> `string`
  - `export function clipboardNodesToSegments(root)` -> `Array<{ type: 'text', value: string } | { type: 'quote', text: string }>`
- Consumes (`src/runtime/reply-text.js`, `src/runtime/reply-view.js`):
  - `replyText.js` imports `{ formatCommentReplyLines }` from `./comment-quote.js`; `compose.js` places `unexport(read('comment-quote.js'))` before `reply-text.js` and `reply-view.js` (stripping imports with `unimport`).
  - `src/languages/*.js`: adds `ui.reply.quote` and `ui.reply.removeQuote`.

- [ ] **Step 1: Write failing tests in `test/comment-quote.test.js` and `test/reply.test.js`**

Create `test/comment-quote.test.js` covering:
- `sanitizeQuoteSource`: normalizes CRLF, strips `\u2060`, preserves Windows backslashes (`C:\Users\demo`), normalizes literal `\u275D`/`\u275E` inside source text to `\u201C`/`\u201D`.
- `serializeCommentSegments` and `parseCommentSegments`:
  - Single quote (`❝ hello ❞`), multi-line quote (`❝ line 1\nline 2 ❞`), mixed text + multiple quotes (`See ❝ alpha ❞ and ❝ beta ❞ here`).
  - `{ acceptBareLine: true }` parses bare `❝ single line quote` on paste fallback without touching lines when `acceptBareLine` is `false`.
- `formatCommentReplyLines` & `replyText`:
  - Quote-only comment formats as `  > ❝ alpha` (multi-line emits `  > ❝ line 1` and `  >   line 2`).
  - Mixed inline quote + typed text (`❝ foo ❞ bar`) flushes quote as `  > ❝ foo` and typed text as `  > bar`.
- `replyViewHtml`: renders `  > ❝ quoted text` with `<span class="am-rv-qmark" aria-hidden="true">❝</span>` and `<bdi dir="...">quoted text</bdi>`, while plain `  > typed` remains unchanged.
- `segmentsToClipboardHtml` and `clipboardNodesToSegments`: round-trip quote markers + `<br>` / `<p>` / `<div>` text nodes with a minimal mock DOM tree.

Add assertions in `test/reply.test.js` verifying every language in `LANGUAGES` defines non-empty `ui.reply.quote` and `ui.reply.removeQuote`, and `RUNTIME_JS` includes `parseCommentSegments` without stray `export` or `import`.

- [ ] **Step 2: Run tests to verify RED failure**

Run: `node --test test/comment-quote.test.js test/reply.test.js test/languages-registry.test.js`
Expected: FAIL (`Cannot find module '../src/runtime/comment-quote.js'` and missing `quote` / `removeQuote` keys).

- [ ] **Step 3: Implement `comment-quote.js`, update `reply-text.js`, `reply-view.js`, `compose.js`, and all 6 `src/languages/*.js`**

- Create `src/runtime/comment-quote.js` with pure ESM exports (zero external imports, compatible with `compose.js` `unexport()`).
- Update `src/runtime/reply-text.js`: import `{ formatCommentReplyLines }` from `./comment-quote.js` and format `comments` via `formatCommentReplyLines(c.text)` (remark `r.note` keeps plain `  > ` line quoting).
- Update `src/runtime/reply-view.js`: match `^ {2}> ❝ (.*)$` inside the `^ {2}> ?(.*)$` branch and emit `<span class="am-rv-qmark" aria-hidden="true">❝</span> <bdi dir="${dirOf(m2)}">${escHtml(m2)}</bdi>` inside `.am-rv-quote`.
- Update `src/runtime/compose.js`: inject `unexport(read('comment-quote.js'))` before `unimport(unexport(read('reply-text.js')))` inside the reply closure.
- Add `quote` and `removeQuote` to `ui.reply` in `en.js`, `zh.js`, `zh-Hant.js`, `ja.js`, `he.js`, `tr.js`.

- [ ] **Step 4: Run tests to verify GREEN**

Run: `node --test test/comment-quote.test.js test/reply.test.js test/languages-registry.test.js test/remark.test.js test/language.test.js`
Expected: PASS (`0` failures).

- [ ] **Step 5: Commit**

```bash
git add src/runtime/comment-quote.js src/runtime/reply-text.js src/runtime/reply-view.js src/runtime/compose.js src/languages/ test/comment-quote.test.js test/reply.test.js
git commit -m "feat(reply): add canonical quote serialization, reply formatting, and i18n labels"
```

---

### Task 2: Rich Comment Editor Module (`contenteditable` + Atomic `.am-quote-chip` + Copy/Cut/Paste/Delete)

**Files:**
- Create: `src/runtime/comment-editor.js`
- Modify: `src/runtime/compose.js`
- Create: `test/comment-editor.test.js`
- Modify: `test/reply.test.js`

**Interfaces:**
- Consumes (`src/runtime/comment-quote.js`): `sanitizeQuoteSource`, `serializeCommentSegments`, `parseCommentSegments`, `segmentsToClipboardHtml`, `clipboardNodesToSegments`.
- Produces (`src/runtime/comment-editor.js`):
  - `export function createCommentEditor({ placeholder, ariaLabel, removeLabel, initialValue = '', onInput, onCtrlEnter })`:
    - Returns `{ element, getValue, setValue, insertQuote, focus, syncSelection }` where `element` is `<div class="am-comment-input" contenteditable="true" role="textbox" aria-multiline="true">` with `Object.defineProperty(element, 'value', { get: getValue, set: setValue })`.
    - Supports `insertQuote(text)` (inserts `.am-quote-chip` at the editor's active/last caret or end, ensures editable landing caret after chip, fires `input`).
    - Supports `×` remove click, chip click-to-select, `Backspace` / `Delete` deletion of adjacent or selected chips, `Enter` clean `\n` insertion (with `.am-ce-tail` sentinel `<br>` at end), IME `e.isComposing` pass-through, `Ctrl/Cmd+Enter` -> `onCtrlEnter()`, `copy` / `cut` synchronous `clipboardData` (`text/html` + `text/plain`), and `paste` recognition from both `data-am-quote` HTML and `parseCommentSegments(plain, { acceptBareLine: true })`.
- `src/runtime/compose.js`: includes `unexport(read('comment-editor.js'))` inside the reply closure right before `reply.js`.

- [ ] **Step 1: Write failing tests in `test/comment-editor.test.js` and `test/reply.test.js`**

Write tests using a lightweight DOM harness in `test/comment-editor.test.js` verifying:
- `createCommentEditor` initializes `.am-comment-input` with `contenteditable="true"`, restores `initialValue` with mixed text + `❝ ... ❞` into `.am-quote-chip` elements + text nodes, and `element.value` round-trips identically.
- `insertQuote(text)` inserts `.am-quote-chip` (`data-am-quote`, `.am-quote-icon`, `.am-quote-text`, `.am-quote-remove`), skips empty quotes, separates cleanly from preceding text, and exposes updated `element.value`.
- Clicking `.am-quote-remove` deletes the chip, clears empty DOM when nothing remains, and triggers `onInput`.
- `copy` / `cut` / `paste` handlers write `text/html` (`data-am-quote`) + `text/plain` (`❝ ... ❞`), remove selected content on `cut`, and reconstruct `.am-quote-chip` elements when pasting into a second editor instance (from either `text/html` or `text/plain` with bare `❝ line`).
- `test/reply.test.js`: assert `RUNTIME_JS` includes `createCommentEditor`, `am-quote-chip`, and has no `export` or `import` statements.

- [ ] **Step 2: Run tests to verify RED failure**

Run: `node --test test/comment-editor.test.js test/reply.test.js`
Expected: FAIL (`Cannot find module '../src/runtime/comment-editor.js'`).

- [ ] **Step 3: Implement `src/runtime/comment-editor.js` and wire into `src/runtime/compose.js`**

Implement `src/runtime/comment-editor.js` cleanly with small single-purpose helpers (`makeChip`, `domToSegments`, `renderSegments`, `normalizeEmpty`, `insertFragmentAtRange`, `extractRangeSegments`, `deleteSelectedRange`, `handleCopyOrCut`, `handlePaste`, `handleKeyDown`), keeping `document`/`window` listeners minimal (`selectionchange` synced cleanly so `createMountScope` tears down on remount). Update `src/runtime/compose.js`.

- [ ] **Step 4: Run tests to verify GREEN**

Run: `node --test test/comment-editor.test.js test/reply.test.js test/remark.test.js test/language.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/runtime/comment-editor.js src/runtime/compose.js test/comment-editor.test.js test/reply.test.js
git commit -m "feat(runtime): implement rich comment editor with portable quote chips"
```

---

### Task 3: Selection Quote Popover, Reply Integration, Runtime Guards, CSS, and MCP Mount Scope

**Files:**
- Modify: `src/runtime/reply.js`
- Modify: `src/runtime/steps.js`
- Modify: `src/runtime/explorer-view.js`
- Modify: `src/runtime/remark.js`
- Modify: `src/themes/base.css`
- Modify: `src/mcp-viewer/mount.js`
- Modify: `test/reply.test.js`
- Modify: `test/mcp-viewer.test.js`

**Interfaces:**
- Consumes (`src/runtime/reply.js`): `createCommentEditor` from `comment-editor.js`, `formulaOf` / `nodeText` from `math-text.js`, `ui.quote` / `ui.removeQuote` from `data-ui`.
- Produces:
  - `.am-comment` hosts `.am-comment-input` (replacing `<textarea>`) with `boxes.set(id, editor.element)`.
  - `.am-quote-pop` on `document.body` (`data-export-skip=""`, click-only, no global shortcut), shown when a non-empty selection sits inside a single real `.am-panel` outside `.am-comment` and controls; click opens panel comment box and calls `editor.insertQuote(text)`.
  - `BODY_OVERLAY_SELECTORS` in `src/mcp-viewer/mount.js` includes `.am-quote-pop`.
  - `steps.js` and `explorer-view.js` keydown guards skip `[contenteditable]`; `remark.js` `LIVE` includes `.am-comment, .am-quote-pop`.
  - `src/themes/base.css` styles `.am-comment-input`, `.am-quote-chip`, `.am-quote-icon`, `.am-quote-text`, `.am-quote-remove`, `.am-quote-pop`, `.am-quote-pop-btn`, `.am-rv-qmark` using existing theme tokens, and hides `.am-quote-pop` / `.am-quote-remove` in `@media print`.

- [ ] **Step 1: Write failing tests in `test/reply.test.js` and `test/mcp-viewer.test.js`**

- `test/reply.test.js`:
  - Verify rendered HTML and `RUNTIME_JS` contain `.am-quote-pop`, `.am-comment-input`, `.am-quote-chip`, `.am-rv-qmark`, `data-am-quote`.
  - Verify `RUNTIME_JS` includes `[contenteditable]` in `steps.js` and `.am-quote-pop` / `.am-comment` in `remark.js` `LIVE`.
  - Verify rendered HTML has `ui.quote` and `ui.removeQuote` in `data-am="reply" data-ui="..."`.
- `test/mcp-viewer.test.js`:
  - Verify `clearMountedPage` removes `.am-quote-pop` alongside `.am-remark-pop` and `.am-reply-bar`.

- [ ] **Step 2: Run tests to verify RED failure**

Run: `node --test test/reply.test.js test/mcp-viewer.test.js test/theme-files.test.js test/remark.test.js`
Expected: FAIL on missing `.am-quote-pop`, `.am-comment-input`, and `clearMountedPage` overlay removal.

- [ ] **Step 3: Implement updates across `reply.js`, `steps.js`, `explorer-view.js`, `remark.js`, `base.css`, and `mount.js`**

- `src/runtime/reply.js`:
  - Replace `<textarea>` creation with `createCommentEditor({ placeholder: ui.commentHint, ariaLabel: \`${ui.comment} ${id}\`, removeLabel: ui.removeQuote, initialValue: saved.comments?.[id] ?? '', onInput: ..., onCtrlEnter: ... })`.
  - Implement `selectionTarget()` and `extractRangeText(range, panel)` (skipping `.am-comment`, `.am-comment-btn`, `.am-mark-note`, `.am-code-copy`, `.am-diagram-expand`, `button`, `script`, `style`; using `formulaOf`/`nodeText`; stripping `WJ`; preserving block newlines).
  - Build `.am-quote-pop` (`data-export-skip=""`, `hidden = true`, `<button type="button" class="am-quote-pop-btn">` with accent `❝` SVG + `ui.quote`, `pointerdown`/`mousedown` `preventDefault()`), place near `range.getClientRects()` last rect clamped within viewport, show on `mouseup` / `keyup` / debounced `selectionchange`, hide on outside `pointerdown` / `Escape` / off-screen `scroll`, and insert quote into the target panel's editor on click.
- `src/runtime/steps.js` & `src/runtime/explorer-view.js`: add `[contenteditable]` to the keydown input target guard (`input, textarea, select, [contenteditable]`).
- `src/runtime/remark.js`: add `.am-comment, .am-quote-pop` to `LIVE`.
- `src/themes/base.css`: style `.am-comment-input` (matching textarea styling + `:empty::before` placeholder), `.am-quote-chip` (subtle `--accent` tint/border, blue `--accent` `❝` icon, crisp text, hover/focus `.am-quote-remove`, `.is-selected` outline), `.am-quote-pop` / `.am-quote-pop-btn`, `.am-rv-qmark`, and `@media print` hiding.
- `src/mcp-viewer/mount.js`: add `.am-quote-pop` to `BODY_OVERLAY_SELECTORS`.

- [ ] **Step 4: Run tests to verify GREEN**

Run: `node --test test/reply.test.js test/mcp-viewer.test.js test/theme-files.test.js test/remark.test.js test/language.test.js test/page-format.test.js test/csp.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/runtime/reply.js src/runtime/steps.js src/runtime/explorer-view.js src/runtime/remark.js src/themes/base.css src/mcp-viewer/mount.js test/reply.test.js test/mcp-viewer.test.js
git commit -m "feat(reply): add selection quote popover, rich comment styles, and remount cleanup"
```

---

### Task 4: Skill Guidance, Bundle Rebuild, and Browser E2E Verification (`file://`, `am serve`, `viewer.html`)

**Files:**
- Modify: `skills/answer-me-with-html/SKILL.md`
- Modify: `test/reply-browser.test.js`
- Rebuild: `skills/answer-me-with-html/scripts/am.mjs`, `skills/answer-me-with-html/scripts/am-mcp.mjs`

**Interfaces:**
- Consumes: built `am.mjs`, `am-mcp.mjs`, `getMcpViewerHtml()`, `reply.js`, `comment-editor.js`, `comment-quote.js`.
- Verifies: real headless Chrome CDP interactions in both standalone `file://` pages and MCP App `viewer.html` iframe.

- [ ] **Step 1: Update `test/reply-browser.test.js` selectors and add failing quote E2E tests**

- Update existing `.am-comment textarea` selectors in `test/reply-browser.test.js` to `.am-comment-input` (verifying existing standalone, `comments_open`, preview, `am serve`, and MCP viewer tests still test the exact user flows).
- Add new E2E tests in `test/reply-browser.test.js`:
  1. **Standalone HTML (`file://`) selection -> Quote popover -> chip formatting & delete:**
     - Create real text selection inside Panel A (including a math formula `$E = mc^2$`), trigger `mouseup` -> `.am-quote-pop` appears near selection, contains `Quote` (`❝`), no `<kbd>` shortcut.
     - Verify `Ctrl+L` keydown does NOT insert a quote or steal behavior.
     - Click `.am-quote-pop-btn` -> Panel A `.am-comment` opens, `.am-comment-input` receives `.am-quote-chip` with `❝` SVG and quoted text (with `$E = mc^2$` intact), focus is inside `.am-comment-input`, `.am-quote-pop` hides.
     - Test deleting via `.am-quote-remove` click, clicking chip + `Backspace`, and caret after chip + `Backspace`.
  2. **Real Copy, Cut, Paste across panels & reload persistence (`file://`):**
     - Insert quote + typed text in Panel A, select across chip + text, run real clipboard copy (`document.execCommand('copy')` / CDP or dispatched `ClipboardEvent` with `DataTransfer`—prefer real browser selection + CDP `Input.dispatchKeyEvent` / `execCommand` with real `DataTransfer`), paste into Panel C -> verify Panel C renders `.am-quote-chip` + text and updates `.am-reply-bar` & Reply preview (`.am-rv-qmark` and `  > ❝ ...`).
     - Cut from Panel A (`cut` / `Ctrl+X`), verify Panel A clears and Panel D paste recognizes `.am-quote-chip`.
     - Paste plain text `❝ External line quote` into Panel B -> recognized as `.am-quote-chip`.
     - Reload `file://` page -> verify `localStorage` restores `.am-quote-chip` and typed text.
  3. **MCP App Viewer (`viewer.html` iframe) quote + per-panel Send + batch Send all + patch remount:**
     - Select text in Panel A inside viewer iframe, click `.am-quote-pop-btn`, type comment, click per-panel **Send** -> verifies `ui/message` carries `  > ❝ ...` + comment.
     - Copy/paste quote to Panel C, verify `Send all` deduplication and `am_render` patch remount preserves quoted comment while cleaning up `.am-quote-pop`.

- [ ] **Step 2: Run E2E tests to verify new quote E2E cases fail or match build status before rebuild**

Run: `AM_E2E=1 node --test test/reply-browser.test.js` (note: run outside sandbox if Chrome crashpad requires host named pipes on Windows).
Expected: existing updated assertions run against updated `src/`; new quote tests verify exact real-browser behavior (and check `am.mjs` / `viewer.html` rebuild).

- [ ] **Step 3: Update `SKILL.md` Section 5 and rebuild `am.mjs` & `am-mcp.mjs`**

- In `skills/answer-me-with-html/SKILL.md` Section 5, add a concise bullet note explaining that lines inside a comment starting with `> ❝` are snippets the reader quoted directly from that panel (preserving all `test/skill-*.test.js` & `test/language.test.js` invariants).
- Run `npm run build` to regenerate `skills/answer-me-with-html/scripts/am.mjs` and `skills/answer-me-with-html/scripts/am-mcp.mjs` (which embeds updated `viewer.html`).

- [ ] **Step 4: Run E2E suite (`reply-browser`, `remark-browser`, `math-browser`) + `bundle.test.js` + `skill-*.test.js`**

Run:
- `node --test test/bundle.test.js test/skill-ask.test.js test/skill-dir.test.js test/skill-links.test.js test/skill-output.test.js test/language.test.js`
- `AM_E2E=1 node --test test/reply-browser.test.js test/remark-browser.test.js test/math-browser.test.js`
Expected: ALL pass (`0` failures).

- [ ] **Step 5: Commit**

```bash
git add skills/answer-me-with-html/SKILL.md skills/answer-me-with-html/scripts/am.mjs skills/answer-me-with-html/scripts/am-mcp.mjs test/reply-browser.test.js
git commit -m "feat(bundle): rebuild CLI/MCP bundles, document quote syntax, and verify E2E"
```

---

### Task 5: Antigravity Plugin Installation, Full Suite & Live Acceptance

**Files:**
- Assembled plugin target (outside repo): `~/.gemini/config/plugins/answer-me-with-html/`

**Interfaces:**
- Consumes: `scripts/install-antigravity.mjs`, built `skills/answer-me-with-html/scripts/am.mjs` and `am-mcp.mjs`.

- [ ] **Step 1: Run `npm run install:antigravity` and verify plugin integrity tests**

Run:
- `npm run install:antigravity`
- `node --test test/install.test.js test/mcp.test.js test/mcp-viewer.test.js`
- `npm run smoke:install`
Expected: plugin assembled cleanly at `C:\Users\杜雯婧\.gemini\config\plugins\answer-me-with-html\`, all install/MCP/smoke tests pass.

- [ ] **Step 2: Run full project test suite & inspect any environment-specific skips/failures**

Run: `npm test`
Expected: all code/unit/integration tests pass (explicitly inspect and report any pre-existing Windows-username/sandbox-link failures separately if present).

- [ ] **Step 3: Check git status cleanly (verify NO push occurred) & prepare live Antigravity acceptance**

Run: `git status; git log -n 8 --oneline`
Expected: clean working tree, all task commits present locally on `main`, nothing pushed.
Render a live verification page in Antigravity (or refresh MCP server + call `am_render` and also generate a standalone `.html` file) so the user can test selection quoting, delete/copy/cut/paste across panels in both Antigravity and a browser directly.
