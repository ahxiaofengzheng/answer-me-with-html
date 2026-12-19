# Design: Panel Selection Quote & Rich Comment Input (`answer-me-with-html`)

## 1. Intent and Why

Today, readers reviewing a rendered `answer-me-with-html` page (either directly in a browser via `file://` / `am serve` or inside the Antigravity MCP App viewer) can type panel comments inside `.am-comment`, but quoting specific text from a panel requires manual copy-and-paste with no visual distinction between quoted source snippets and the reader's own remarks.

Adding **inline selection quoting** and **portable styled quote tokens** inside every panel's comment input box lets readers:
1. Select any text inside a panel and click a floating **Quote** popover near the selection (or press `Ctrl+L` / `⌘L` when focused in the page) to insert the selection directly into that panel's comment input box.
2. See the quoted snippet inside the comment input box with its own distinctive visual format (blue `❝` quote icon + quoted text, matching Antigravity's composer quote look), clearly separated from their own typed feedback.
3. Delete, copy, cut, and paste that quote token freely—including copying a quote from one panel's comment box and pasting it into **any** other panel's comment box (on the same page, another page, or via plain-text clipboard round-trips) while automatically recognizing and rendering it in the same quote format.
4. Preserve full functionality when opened **directly in a standalone browser** (`file://` or `am serve`), as well as inside the **Antigravity MCP App viewer** (`ui://answer-me-with-html/viewer.html`).

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- Show a floating **Quote** button near any non-empty text selection inside a real panel (`.am-panel`, excluding mock preview panels inside `.am-ask-preview` and excluding `.am-comment` inputs/controls).
- Extract selected text accurately across prose, lists, tables, code blocks, callouts, diagrams, and math formulas (preserving TeX delimiters via `src/runtime/math-text.js` and stripping RTL `\u2060` word joiners).
- Upgrade `.am-comment` from a plain `<textarea>` to a `contenteditable` rich comment editor (`.am-comment-input`) that embeds atomic `.am-quote-chip` tokens (`❝ <quoted text>` + subtle `×` delete button) inline with typed text.
- Support full editing and clipboard operations on quote tokens in both standalone browsers (`file://`, `http://`) and the MCP App iframe:
  - Delete via `×` button, clicking/selecting the chip + `Backspace`/`Delete`, pressing `Backspace` immediately after a chip, or pressing `Delete` immediately before a chip.
  - Copy (`Ctrl/Cmd+C`), Cut (`Ctrl/Cmd+X`), and Paste (`Ctrl/Cmd+V`) of single chips, multiple chips, or mixed text + chips across any comment box, using synchronous `clipboardData` (`text/html` + canonical `text/plain`) so it works even on `file://` origins where `navigator.clipboard` is restricted.
- Persist comments containing quotes across reloads and `am_render` panel patches using the existing string-valued `comments[panelId]` state channel (`localStorage`, `am serve`, and `am_app_save_state`).
- Format comments with quotes cleanly in `replyText()` (`# Re: ...`) and `replyViewHtml()` (Reply preview dialog) while preserving line-by-line `  > ` safety quoting.
- Localize all new UI strings across all 6 languages (`en`, `zh`, `zh-Hant`, `ja`, `he`, `tr`) and style solely with existing theme CSS variables (`--accent`, `--paper`, `--ink`, `--line-2`, `--fill`, `--radius`) for light, dark, built-in, and user themes, plus RTL support.

### Non-Goals
- Editing characters *inside* an already-inserted quote chip (Approach A keeps quote tokens atomic so original quoted text is never accidentally corrupted by typing next to it; readers delete or re-quote if they want a shorter span).
- Quoting text outside panels (such as the top-level `.am-intro` header, which has no panel comment box).
- Rendering comment boxes inside `am video` pages or Explorer view's hidden comment areas.

### Anti-Goals
- Breaking standalone HTML Content-Security-Policy (`default-src 'none'`, hashed inline script in `src/csp.js`).
- Breaking `test/language.test.js`, `test/languages-registry.test.js`, `test/page-format.test.js`, `test/theme-files.test.js`, or leaking listeners/overlays across `mount.js` patch remounts.
- Depending on async `navigator.clipboard` permissions for intra-editor copy/cut/paste (must work offline on `file://`).

## 3. Approach & Architecture

### Selected Approach (Approach A: Atomic Quote Tokens in a `contenteditable` Comment Editor)
Each panel's `.am-comment` uses a `contenteditable="true"` `.am-comment-input` container managed by a shared runtime module (`src/runtime/comment-editor.js`) paired with a pure serialization/parsing module (`src/runtime/comment-quote.js`).

```
Panel Selection (mouseup / keyup / debounced selectionchange)
   │
   ▼  (inside real .am-panel, outside .am-comment & controls)
Floating Popover (.am-quote-pop) ──[click or Ctrl/Cmd+L]──► Open target .am-comment
                                                                  │
                                                                  ▼
                                                        Insert .am-quote-chip
                                                                  │
   ┌──────────────────────────────────────────────────────────────┴────────────────────┐
   ▼                                                                                   ▼
Copy / Cut (`clipboardData`)                                               State Sync & Reply
- `text/html`: `<span data-am-quote="...">`                                - Canonical string: `❝ ... ❞`
- `text/plain`: `❝ ... ❞`                                                  - `replyText()`: `  > ❝ ...`
   │                                                                       - `replyViewHtml()`: blue `❝`
   ▼
Paste into ANY `.am-comment-input` (same panel, other panel, other page, or plain-text round-trip)
- Prefer `data-am-quote` in `text/html`; fallback to `parseCommentSegments(text/plain)`
```

### Why Atomic Chips + Canonical Text Serialization
1. **Rich Figure-2 visual format:** Native `<textarea>` cannot render an accent-colored `❝` icon alongside dark body text or visually bound a quote unit. `contenteditable` renders `.am-quote-chip` using CSS theme tokens (`--accent`, `--fill`, `--line-2`, `--ink`, `--radius`) cleanly in light/dark mode across all themes.
2. **Reliable cross-box recognition:** Writing both `data-am-quote` HTML and canonical `❝ <text> ❞` plain text to `event.clipboardData` ensures pasting works between any two comment boxes—even across different browser tabs/pages, or after copying into/out of a plain-text app, or on `file://` pages without `navigator.clipboard` access.
3. **Zero state schema churn:** Keeping `comments[panelId]` as a plain string means `state-sync.js`, `reply-pending.js`, `serve.js` (`PUT /r/...`), and `mcp.js` (`am_app_save_state` + `hasPendingFeedback`) keep working without schema migrations.

## 4. Detailed Component Specification

### 4.1 Canonical Quote Serialization (`src/runtime/comment-quote.js`)
Pure ES module (tested directly in Node, inlined into `RUNTIME_JS` and `virtual:am-page-runtime` via `src/runtime/compose.js` `unexport`/`unimport`):

- **Delimiters:** `QUOTE_OPEN = '\u275D'` (`❝`), `QUOTE_CLOSE = '\u275E'` (`❞`).
- **Sanitizing quoted text:** `sanitizeQuoteSource(raw)`:
  - Replaces `\r\n` / `\r` with `\n`, strips `\u2060`, trims leading/trailing whitespace.
  - Replaces any literal `\u275D` / `\u275E` inside captured page text with `\u201C` (`“`) / `\u201D` (`”`) so delimiters remain unambiguous without escaping backslashes in code snippets or Windows paths.
- **Data structure:** `Segment = { type: 'text', value: string } | { type: 'quote', text: string }`.
- **Functions exported:**
  - `serializeCommentSegments(segments)` -> `string`:
    - Each `{ type: 'quote', text }` serializes to `❝ ${sanitizeQuoteSource(text)} ❞` (or empty if `sanitizeQuoteSource(text)` is empty).
    - Adjacent text segments preserve exact user newlines/spaces. If a quote is immediately followed or preceded by non-whitespace text without a space/newline, keep segments as serialized (or insert natural spacing on paste/insert, not mangling round-trips).
  - `parseCommentSegments(raw, { acceptBareLine = false } = {})` -> `Segment[]`:
    - Scans `raw` for `❝ ... ❞` pairs (trimming the single surrounding space after `❝` and before `❞` that `serializeCommentSegments` added, while keeping intentional internal newlines/spaces).
    - When `acceptBareLine` is `true` (used on `paste` fallback if someone pastes an external `❝ some text` line without a closing `❞`), also parses lines matching `/^❝[ \t]+([^\n]+)$/` as `{ type: 'quote', text }`.
    - Adjacent text runs are merged; empty text runs are omitted.
  - `formatCommentReplyLines(raw)` -> `string[]`:
    - Parses `raw` via `parseCommentSegments(raw)`.
    - Emits `  > ` lines in order:
      - Text segments split by `\n`: each line becomes `  > ${line}` (skipping empty leading/trailing line noise when a quote already flushed).
      - Quote segments split by `\n`: first line prefixed with `❝ ` (`  > ❝ ${line0}`), subsequent lines indented (`  >   ${lineN}`) so multi-line quotes stay visually grouped under one `❝`.
      - When a quote and typed user text sit on the same line (e.g. `❝ foo ❞ bar`), the quote flushes onto its own `  > ❝ foo` line and the trimmed text flushes onto `  > bar` so the Markdown reply keeps clean structure.

### 4.2 Selection Detection & Floating Quote Popover (`src/runtime/reply.js`)
- **Target panel resolution (`selectionTarget()`):**
  - Reads `window.getSelection()`. Must have `rangeCount > 0` and `!sel.isCollapsed`.
  - Finds `startPanel = realPanelOf(range.startContainer)` and `endPanel = realPanelOf(range.endContainer)`, where `realPanelOf(node)` walks from `node.nodeType === 3 ? node.parentElement : node` to `.am-panel` and verifies `!panel.closest('.am-ask-preview')` (must be one of the page's real panels in `panels`).
  - Rejects if `startPanel !== endPanel` or `!startPanel`.
  - Rejects if selection starts or ends inside `.am-comment`, `.am-comment-btn`, `.am-quote-pop`, `.am-remark-pop`, or `input, textarea, select, [contenteditable="true"]`.
- **Selection text extraction (`extractRangeText(range, panel)`):**
  - Clones or walks the intersection of `range` within `panel`:
    - Ignores nodes inside `.am-comment`, `.am-comment-btn`, `.am-mark-note`, `.am-code-copy`, `.am-diagram-expand`, `button`, `script`, `style`.
    - Handles `<math data-am-tex="...">` via `formulaOf(node)` and `nodeText(node)` from `src/runtime/math-text.js` (so selecting a sentence with `$O(n \log n)$` quotes the TeX `$O(n \log n)$` cleanly once!).
    - Inserts `\n` between distinct block containers (`p, li, h1..h6, blockquote, pre, tr, dt, dd, figure, div.am-math-block, .am-callout, .am-tl-item`) and `<br>` elements, and `' '` between adjacent table cells (`td, th`) / `.am-kv` cells / `.am-timeline--h` items.
    - Strips `\u2060` (`WJ`). Normalizes excessive spaces around line breaks and trims.
  - Returns `null` if resulting text is empty after trimming.
- **Floating Popover (`.am-quote-pop`):**
  - Appended once to `document.body`, with `data-export-skip=""` and `hidden = true`.
  - Contains `<button type="button" class="am-quote-pop-btn">` with:
    - Accent quote SVG (`❝`)
    - Label `<span>` = `ui.quote`
    - Shortcut hint `<kbd>` = Apple `? '⌘L' : 'Ctrl+L'`
  - **Mouse/touch/keyboard triggers:**
    - `pointerdown` / `mousedown` on `.am-quote-pop`: `e.preventDefault()` so the browser does NOT collapse the selection before `click` runs.
    - `document.addEventListener('mouseup', scheduleShow)` & `keyup` (when Shift or selection changes) & `selectionchange` (debounced 120ms when pointer is not down, so keyboard / touch / long-press selection handles work smoothly without flickering during mouse drag).
    - `document.addEventListener('pointerdown', (e) => { if (!pop.contains(e.target)) hidePop(); })`.
    - `window.addEventListener('scroll', hidePop, { passive: true })` / `document.addEventListener('scroll', hidePop, { capture: true, passive: true })` (if scrolling outside, hides popover cleanly so it never floats detached; or repositions? Hiding on scroll or repositioning while selection remains visible — repositioning via `requestAnimationFrame` if still in viewport and hiding if scrolled out of viewport is smooth, or hiding on scroll and re-checking is simplest and matches standard popovers!). Let's reposition while selection rect is inside `[0, innerHeight]`, and hide if off-screen.
    - `document.addEventListener('keydown', ...)`:
      - `Escape` hides `.am-quote-pop`.
      - `(e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'l'` when `.am-quote-pop` is active (or a valid panel selection exists) and focus is NOT inside `input, textarea, select, [contenteditable]`: calls `e.preventDefault()` and runs the Quote insertion!
  - **Placement:**
    - Uses `range.getClientRects()` (falling back to `range.getBoundingClientRect()`). Anchors near the last non-empty client rect (like Figure 1, near the end of the selection), preferring just below (`rect.bottom + 6`) or flipping above (`rect.top - popHeight - 6`) when near the bottom edge of the viewport, clamped to `[8, innerWidth - popWidth - 8]`.
  - **Action on click / shortcut:**
    - Calls `show(true)` on the target panel's `.am-comment` wrap.
    - Calls `editor.insertQuote(text)` and clears the page text selection (`sel.removeAllRanges()`), hiding `.am-quote-pop`.
    - Moves focus to the panel's `.am-comment-input` right after the inserted quote chip (scrolling into view smoothly if off-screen).

### 4.3 Rich Comment Editor (`src/runtime/comment-editor.js`)
Creates and manages `.am-comment-input` (`<div class="am-comment-input" contenteditable="true" role="textbox" aria-multiline="true">`):

- **Public instance interface (also exposed on element where useful):**
  - `element`: the `<div class="am-comment-input">` DOM element.
  - `get value()` / `set value(next)`: reads/writes canonical `serializeCommentSegments(domToSegments())`, defined BOTH on the returned controller AND via `Object.defineProperty(element, 'value', ...)` so external callers/scripts reading `el.value` work consistently! Setting `value` parses `parseCommentSegments(next)` and renders DOM chips + text nodes cleanly (normalizing empty editor to `replaceChildren()` so `:empty` CSS placeholder applies).
  - `insertQuote(text)`: inserts a `.am-quote-chip` at the last known caret inside this editor (if focused or saved range belongs to this editor) or at the end (inserting `\n` before the chip when appending after non-whitespace text, or `' '` when inserting inline mid-text), and always ensures an editable caret landing spot right after the chip so the user can type immediately.
  - `focus()`: focuses `element` and places caret at end if no selection is inside `element`.
- **Chip DOM structure:**
  ```html
  <span class="am-quote-chip" contenteditable="false" data-am-quote="...">
    <span class="am-quote-icon" aria-hidden="true"><!-- ❝ SVG --></span>
    <span class="am-quote-text"><bdi>...</bdi></span>
    <button type="button" class="am-quote-remove" tabindex="-1" aria-label="..." title="...">×</button>
  </span>
  ```
  - Clicking `.am-quote-remove` removes the chip, normalizes empty editor DOM, focuses editor, and fires `input`.
  - Clicking `.am-quote-chip` (outside `.am-quote-remove`) sets browser Selection (`range.selectNode(chip)`) and marks `.is-selected`.
  - `selectionchange` on `document` toggles `.is-selected` on any `.am-quote-chip` inside this editor that falls within the current non-collapsed `Selection` range (`range.intersectsNode(chip)`).
- **Runtime sibling guards (`src/runtime/steps.js`, `src/runtime/explorer-view.js`, `src/runtime/remark.js`):**
  - Extend `input, textarea, select` keydown guards in `steps.js` and `explorer-view.js` to also skip `[contenteditable]` so Arrow/Escape keys inside `.am-comment-input` never hijack steps or explorer navigation.
  - Extend `LIVE` in `remark.js` to include `.am-comment` and `.am-quote-pop` so Remark mode clicks never interfere with comment editing or quoting.
  - Keep `reply.js`, `comment-editor.js`, and `comment-quote.js` placed *before* `data-am="remark"` inside `compose.js` so `test/remark.test.js`'s `ui.*` scan after `data-am="remark"` stays valid.
- **Keyboard editing inside `.am-comment-input`:**
  - Respects `e.isComposing` (never interferes with IME!).
  - `Enter` (without `Ctrl/Cmd` and without `isComposing`): prevents browser `<div>`/`<p>` divergence by inserting `\n` (and a trailing sentinel `<br>` only when at the very end of the editor so the browser renders the empty new line visually; ignored by `domToSegments()`!).
  - `Backspace` when selection is collapsed right after a `.am-quote-chip` (either `{ node: editor, offset }` where `childNodes[offset - 1]` is `.am-quote-chip`, or `{ node: textNode, offset: 0 }` whose `previousSibling` is `.am-quote-chip`): `e.preventDefault()`, removes that `.am-quote-chip`, normalizes DOM, fires `input`.
  - `Delete` when selection is collapsed right before a `.am-quote-chip`: `e.preventDefault()`, removes that `.am-quote-chip`, normalizes DOM, fires `input`.
  - Non-collapsed selection overlapping one or more `.am-quote-chip`s on `Backspace`/`Delete` or character input: native `contenteditable` or normalized deletion removes the selected chips & text cleanly and fires `input`.
  - `Ctrl/Cmd+Enter` is handled by `reply.js` to trigger `sendOne.click()` in MCP mode (unchanged behavior!).
- **Clipboard Copy / Cut / Paste:**
  - **`copy` and `cut` handlers on `.am-comment-input`:**
    - When `sel.rangeCount > 0` and `!range.collapsed`:
    - Collects all nodes in `range` (Wait: if `range` starts or ends *inside* a `.am-quote-chip`, expand the extracted boundary to include that `.am-quote-chip` cleanly, OR if selection is purely text inside `.am-quote-text`, wait — since `.am-quote-chip` is `contenteditable="false"`, clicking/selecting across it includes the chip in `range.cloneContents()`, and handling partial chip boundary guarantees the quote identity is never lost!).
    - Serializes the selected slice to `segments`:
      - Writes `e.clipboardData.setData('text/html', segmentsToClipboardHtml(segments))` (uses `<span data-am-quote="...">` and `<br>`).
      - Writes `e.clipboardData.setData('text/plain', serializeCommentSegments(segments))` (`❝ <text> ❞`).
      - Calls `e.preventDefault()`.
      - If `e.type === 'cut'`: deletes selected range (expanding to remove partially intersected chips), normalizes DOM (`<br>` cleanup), collapses caret, and fires `input`.
  - **`paste` handler on `.am-comment-input`:**
    - Reads `html = e.clipboardData?.getData('text/html') ?? ''` and `plain = e.clipboardData?.getData('text/plain') ?? ''`.
    - Always `e.preventDefault()` so arbitrary rich HTML from external pages cannot pollute the editor!
    - If `html` contains `data-am-quote`: parses with `DOMParser`, converts `[data-am-quote]` nodes to `{ type: 'quote', text: el.getAttribute('data-am-quote') }` and text/`<br>`/`<div>`/`<p>` to `{ type: 'text', value }`.
    - Else parses `plain` with `parseCommentSegments(plain, { acceptBareLine: true })`.
    - Deletes current selection (if non-collapsed), inserts resulting `.am-quote-chip` nodes + text nodes at caret, places caret after the last inserted node, normalizes DOM, and fires `input`.
- **DOM -> Segments normalization (`domToSegments`):**
  - Walks `element.childNodes`:
    - `.am-quote-chip` -> `{ type: 'quote', text: chip.dataset.amQuote }`
    - `Text` node -> `{ type: 'text', value: node.data }`
    - `<br>`: if it is ONLY a trailing sentinel `<br>` at the very end of the editor (or immediately inside an empty block wrapper created by browser), ignore if empty sentinel, else emit `\n`. (Specifically: intercepting `Enter` to insert `\n` + managing a marked `<br class="am-ce-tail">` sentinel makes `domToSegments()` ignore `.am-ce-tail` unambiguously!).
    - Any `<div>` / `<p>` (if a browser inserts one via spellcheck/input): emits `\n` separator between blocks and walks children.
  - Note on empty check: an editor whose segments have only whitespace and zero quotes has `value.trim() === ''` and normalizes DOM to empty (`replaceChildren()`) on blur/clear so `:empty::before` placeholder reappears!

### 4.4 Reply Formatting & Preview (`src/runtime/reply-text.js`, `src/runtime/reply-view.js`)
- `src/runtime/reply-text.js`:
  - Imports `parseCommentSegments` / `formatCommentReplyLines` from `./comment-quote.js` (stripped by `compose.js` `unimport` when building `RUNTIME_JS`).
  - `quoted(text)` uses `formatCommentReplyLines(text)`:
    - Text lines -> `  > <line>`
    - Quote segments -> `  > ❝ <first line>` (and `  >   <extra line>` for multi-line quotes).
- `src/runtime/reply-view.js`:
  - Recognizes `^ {2}> ❝ (.*)$` (and normal `^ {2}> ?(.*)$`): renders the `❝` prefix inside `.am-rv-quote` as `<span class="am-rv-qmark" aria-hidden="true">❝</span> <bdi dir="...">${escHtml(quote)}</bdi>` styled with `color: var(--accent)`.

### 4.5 Localization (`src/languages/*.js`)
Add `quote` and `removeQuote` under `ui.reply` in all 6 language files:
- `en.js`: `quote: 'Quote'`, `removeQuote: 'Remove quote'`
- `zh.js`: `quote: '引用'`, `removeQuote: '删除引用'`
- `zh-Hant.js`: `quote: '引用'`, `removeQuote: '刪除引用'`
- `ja.js`: `quote: '引用'`, `removeQuote: '引用を削除'`
- `he.js`: `quote: 'ציטוט'`, `removeQuote: 'הסרת ציטוט'`
- `tr.js`: `quote: 'Alıntı'`, `removeQuote: 'Alıntıyı kaldır'`

### 4.6 CSS & Theme Compatibility (`src/themes/base.css`, `src/themes/rtl.css`)
- Style `.am-comment-input`, `.am-quote-chip`, `.am-quote-icon`, `.am-quote-text`, `.am-quote-remove`, `.am-quote-pop`, `.am-quote-pop-btn`, `.am-quote-kbd`, `.am-rv-qmark` in `src/themes/base.css` using ONLY existing CSS variables (`--paper`, `--ink`, `--ink-2`, `--ink-3`, `--line-2`, `--fill`, `--accent`, `--accent-bg`, `--radius`, `--am-fs-text`, `--am-fs-small`, `--font-sans`, `--font-mono`).
- Hide `.am-quote-pop` and `.am-quote-remove` in `@media print` and mark `.am-quote-pop` with `data-export-skip=""`.
- Keep `.am-comment textarea` rules alongside `.am-comment-input` for safety, and preserve `THEME_SELECTORS` (`src/themes/selectors.js`).

### 4.7 MCP Viewer Lifecycle & Antigravity Plugin (`src/mcp-viewer/mount.js`, `skills/answer-me-with-html/SKILL.md`, build & install)
- Add `.am-quote-pop` to `BODY_OVERLAY_SELECTORS` in `src/mcp-viewer/mount.js` so `clearMountedPage` removes any floating popover on `am_render` patch remounts.
- All listeners and timers in `reply.js` / `comment-editor.js` / selection handler go through `document` / `window` / `setTimeout`, which `createMountScope` tracks and disposes automatically on remount.
- Document `> ❝` quoted lines briefly in `skills/answer-me-with-html/SKILL.md` Section 5 (ensuring all `test/skill-*.test.js` and `test/language.test.js` assertions pass).
- Rebuild bundles (`npm run build`) and reinstall Antigravity plugin (`npm run install:antigravity`).

## 5. Testing & Verification Strategy

1. **Unit Tests (`test/comment-quote.test.js`, `test/reply.test.js`):**
   - `serializeCommentSegments` / `parseCommentSegments`: single-line, multi-line, mixed text + multiple quotes, quotes containing `❝`/`❞`, Windows paths/backslashes, bare `❝ <line>` fallback on paste, empty/whitespace handling.
   - `replyText()` & `replyViewHtml()`: comments with quotes format as `  > ❝ ...`, Reply preview renders `.am-rv-qmark`, `computePending` tracks quote-only and quote+text comments without duplication.
   - `composeRuntime`: verify `RUNTIME_JS` includes `comment-quote.js` and `comment-editor.js` with no stray `export` or `import` statements.
   - `test/language.test.js`, `test/languages-registry.test.js`, `test/page-format.test.js`, `test/theme-files.test.js`, `test/csp.test.js`, `test/mcp-viewer.test.js`, `test/install.test.js`.
2. **Browser E2E Tests (`test/reply-browser.test.js`, run with `AM_E2E=1`):**
   - **Standalone HTML (`file://`)**:
     - Select text in Panel A -> verify `.am-quote-pop` appears near selection -> click Quote -> opens Panel A comment box, inserts `.am-quote-chip` with blue `❝` and selected text, focuses editor.
     - Test `Ctrl+L` shortcut on selection in Panel B -> inserts quote chip into Panel B.
     - Test math formula selection -> quotes `$...$` TeX verbatim.
     - Test delete (`×` button, click chip + `Backspace`, caret after chip + `Backspace`).
     - Test real `Copy` (`Ctrl+C`) and `Cut` (`Ctrl+X`) of a quote chip (alone and mixed with typed text) from Panel A -> `Paste` (`Ctrl+V`) into Panel C -> Panel C recognizes and renders `.am-quote-chip` + text; `Cut` removes from Panel A.
     - Test pasting plain-text `❝ some quote ❞` or `❝ some quote` into Panel D -> recognized as `.am-quote-chip`.
     - Reload page -> `localStorage` restores `.am-quote-chip` and typed text intact; Reply sheet & Copy reply include `  > ❝ ...` and `.am-rv-qmark`.
   - **`am serve` (`http://127.0.0.1`)**: verify quote comment persists across server restart.
   - **MCP App Viewer (`viewer.html` iframe)**: verify selection quote -> per-panel Send -> `Send all` deduplication -> `am_render` patch remount preserves `.am-quote-chip` and cleans up `.am-quote-pop` without duplicate listeners.
3. **Antigravity Live Acceptance:**
   - Run `npm run build` and `npm run install:antigravity` to update `C:\Users\杜雯婧\.gemini\config\plugins\answer-me-with-html\`.
   - Smoke-test MCP server handshake (`test/mcp.test.js` & `test/install.test.js`) and render a live page in Antigravity via `am_render` (plus provide a standalone `.html` sample if needed) for user acceptance.
