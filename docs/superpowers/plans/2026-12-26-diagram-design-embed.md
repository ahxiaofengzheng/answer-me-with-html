# Diagram-Design Interactive HTML Integration Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Embed `cathrynlavery/diagram-design` (v2.6, MIT) into `answer-me-with-html` and its Antigravity plugin so all diagrams/legends prioritize `diagram-design` and render inline as interactive, text-selectable HTML (` ```diagram `) integrated with Quote and Remark questioning.

**Architecture:** Vendor trimmed `diagram-design` assets/references/scripts under `skills/answer-me-with-html/vendor/diagram-design/`, add a first-class `diagram` (alias `diagram-design`) component with strict HTML/CSP/ID-scoping guardrails, power explore/step/tab interactivity via a CSP-hashed runtime (`src/runtime/diagram-design.js`) wired into both standalone pages and `src/mcp-viewer/`, extend `reply.js` Quote extraction and `remark.js` block targeting to `.am-dd-*` HTML nodes/cards, and update plugin instructions, bundles, and the installed Antigravity plugin.

**Tech Stack:** Node.js >=20 (`node --test`), ES modules, esbuild, HTML/CSS/SVG, Python 3 (optional upstream helper scripts in `vendor/diagram-design/scripts/`).

**Spec:** [2026-12-26-diagram-design-embed-design.md](../specs/2026-12-26-diagram-design-embed-design.md)

## Global Constraints

- Strict CSP (`src/csp.js`): `default-src 'none'`, `script-src` only SHA-256 hashes of `am`'s own inline script, `style-src 'unsafe-inline'`, `img-src data:`, `font-src data:`. Zero `<script>` tags, `<style>` tags, external font `<link>`s, or remote URLs inside ` ```diagram ` blocks.
- No SVG/PNG images for diagrams (`<img>` rejected inside ` ```diagram `); bare `<svg>` without interactive/selectable HTML nodes/cards/details is rejected.
- No `package.json`, symlinks, or duplicate `SKILL.md` under `plugins/antigravity/` or `skills/answer-me-with-html/vendor/diagram-design/` (`test/install.test.js`, recursive skill discovery).
- Repository docs and code comments/tests speak English; `skills/answer-me-with-html/SKILL.md` and `skills/answer-me-with-html/references/*.md` must contain no non-backticked CJK (`test/language.test.js`), must not define `$SKILL_DIR` / `SKILL_DIR=`, and every `${CLAUDE_SKILL_DIR}/...` path must exist (`test/skill-dir.test.js`).
- `src/components/*.js` must not introduce literal `px` font sizes or numeric `*FS`/`*_SIZE` constants (`test/type-scale.test.js`), and `src/themes/diagram-design.css` must use only existing `--am-fs-*` scale tokens and theme variables (`--paper`, `--bg`, `--ink`, `--ink-2`, `--ink-3`, `--line`, `--line-2`, `--fill`, `--accent`, `--accent-bg`, `--ok`, `--warn`, `--err`, `--font-sans`, `--font-mono`, `--radius`).
- Pages without ` ```diagram ` / `.am-dd` must NOT include `DD_CSS` or `DD_JS` (keep existing pages unchanged).

## Review Focus

1. Drag-selecting text inside an interactive `[data-dd-node]` accidentally triggers click-to-pin/dim instead of preserving the selection for the floating Quote popover. (Tested in Task 5 browser suite)
2. Clicking `[data-dd-node]` while Remark mode (`.am-btn--remark.is-on`) is active toggles explore state instead of letting Remark mark that specific node/card. (Tested in Task 5 browser suite)
3. Two ` ```diagram ` blocks on the same page sharing common IDs (`id="gateway"`, `id="arrow"`, `href="#arrow"`, `url(#arrow)`, `aria-labelledby="t d"`) collide across panels. (Tested in Task 2)
4. Author pastes a full standalone `diagram-design` HTML export (`<!doctype>`, Google Fonts `<link>`, `<style>`, `<script>`, `<img>`, or monolithic `<svg>` with no HTML nodes/details) into ` ```diagram `. (Tested in Task 2)
5. Re-rendering or patching a page in the Antigravity MCP App viewer (`src/mcp-viewer/`) fails to initialize `DD_JS` inside `#am-mount` or leaks listeners across remounts. (Tested in Task 4)

---

### Task 1: Vendor trimmed `diagram-design` and sync Antigravity installer

**Files:**
- Create: `skills/answer-me-with-html/vendor/diagram-design/LICENSE`
- Create: `skills/answer-me-with-html/vendor/diagram-design/GUIDE.md` (from upstream `SKILL.md` with YAML frontmatter stripped)
- Create: `skills/answer-me-with-html/vendor/diagram-design/assets/` (8 core files only, excluding `example-*.html`)
- Create: `skills/answer-me-with-html/vendor/diagram-design/references/` (all 79 files)
- Create: `skills/answer-me-with-html/vendor/diagram-design/scripts/` (all 12 Python files)
- Modify: `scripts/install-antigravity.mjs:43-48`
- Modify: `test/install.test.js:157-212`

**Interfaces:**
- Consumes: Local upstream clone `C:\Users\杜雯婧\.gemini\antigravity\brain\2c5c5f45-0a02-4044-ac53-a58063a31a41\scratch\diagram-design\skills\diagram-design\` (and `LICENSE` from clone root)
- Produces: Self-contained `skills/answer-me-with-html/vendor/diagram-design/` directory copied by `installAntigravity()` into `~/.gemini/config/plugins/answer-me-with-html/skills/answer-me-with-html/vendor/diagram-design/`.

- [ ] **Step 1: Add failing install tests for vendored `diagram-design` and Antigravity sync**

Append tests in `test/install.test.js` verifying:
1. `skills/answer-me-with-html/vendor/diagram-design/` exists with `LICENSE`, `GUIDE.md` (no leading `---` YAML frontmatter), `references/visual-type-guide.md`, `assets/template-explore.html`, and `scripts/mermaid_extract.py`; contains zero `SKILL.md`, zero `example-*.html`, zero `package.json`, and zero symlinks.
2. `installAntigravity({ targetDir, rootDir: ROOT })` copies `skills/answer-me-with-html/vendor/diagram-design/GUIDE.md` and `references/visual-type-guide.md` into `targetDir`.

- [ ] **Step 2: Run install tests to verify they fail**

Run: `node --test test/install.test.js`
Expected: FAIL because `skills/answer-me-with-html/vendor/diagram-design/` does not exist yet.

- [ ] **Step 3: Populate `skills/answer-me-with-html/vendor/diagram-design/` and update `scripts/install-antigravity.mjs`**

1. Copy from the local `diagram-design` clone:
   - `LICENSE` -> `skills/answer-me-with-html/vendor/diagram-design/LICENSE`
   - `skills/diagram-design/SKILL.md` with leading YAML frontmatter (`^---\r?\n[\s\S]*?\r?\n---\r?\n+`) stripped and a provenance note (`# Diagram Design (Embedded Upstream Guide — MIT)`) prepended -> `skills/answer-me-with-html/vendor/diagram-design/GUIDE.md`
   - Non-example files in `skills/diagram-design/assets/` (`icons.html`, `index.html`, `template*.html`) -> `skills/answer-me-with-html/vendor/diagram-design/assets/`
   - All files in `skills/diagram-design/references/` -> `skills/answer-me-with-html/vendor/diagram-design/references/`
   - All files in `skills/diagram-design/scripts/` -> `skills/answer-me-with-html/vendor/diagram-design/scripts/`
2. Update `scripts/install-antigravity.mjs` line 43 from `['references', 'licenses']` to `['references', 'licenses', 'vendor']`.

- [ ] **Step 4: Run install and language tests to verify they pass**

Run: `node --test test/install.test.js test/language.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add skills/answer-me-with-html/vendor/diagram-design scripts/install-antigravity.mjs test/install.test.js
git commit -m "chore: vendor trimmed diagram-design assets and sync antigravity installer"
```

---

### Task 2: Add `diagram` component (`src/components/diagram.js`), guardrails, and ID scoping

**Files:**
- Create: `src/components/diagram.js`
- Modify: `src/components/index.js:1-23`
- Modify: `src/components/ask.js:136-143`
- Modify: `src/render.js:183-220`
- Modify: `src/parse.js:194-196`
- Modify: `src/steps-panel.js:9`
- Test: `test/diagram-design.test.js`

**Interfaces:**
- Consumes: `ComponentError` (`src/components/error.js`), `uid()`, `inAskPreview` from component render context (`src/render.js`, `src/components/ask.js`)
- Produces: `COMPONENTS.get('diagram')` exporting `{ name: 'diagram', summary, syntax, example, pageOnly: true, pageOnlyReason, scalesOwnSvg: true, render(text, ctx) }`, plus `resolveComponent(lang)` / alias mapping so both `diagram` and `diagram-design` fences and `:::diagram` parse cleanly (while `am list` shows `diagram` once).

- [ ] **Step 1: Write failing tests in `test/diagram-design.test.js` covering rendering, ID scoping, and guardrails**

Write tests verifying:
1. Rendering ` ```diagram ` and ` ```diagram-design ` produces `<div class="am-dd" id="am1"...>` preserving interactive HTML nodes, detail lists, and `data-dd-*` attributes.
2. Two ` ```diagram ` blocks on one page with duplicate `id="arrow"`, `id="gw"`, `for="f1"`, `aria-labelledby="t d"`, `href="#arrow"`, `xlink:href="#arrow"`, and `marker-end="url(#arrow)"` get isolated per-block prefixes (`am1-*`, `am2-*`) across every reference without rewriting external fragment links (`https://` already rejected, `#...` scoped only to IDs declared in that block or all fragment refs inside the block).
3. Guardrails throw `RenderError` / `ComponentError` with line offsets for:
   - empty body
   - `<!doctype`, `<html>`, `<head>`, `<body>`
   - `<script>`
   - `<style>`
   - `<link href="https://...">` or `src="https://..."` / `url(http://...)`
   - `<img ...>` (including `<img src="x.svg">` and `<img src="data:image/svg+xml,...">`)
   - `onclick="..."` / `href="javascript:..."`
   - bare `<svg>...</svg>` with no HTML nodes/cards/details, and non-`aria-hidden` `<svg>` missing companion HTML `[data-dd-node]`/`.am-dd-node`/`[data-dd-detail]`/`.am-dd-card`/`<dl>`/`<table>`
   - `:::diagram` inside an `ask` option preview
4. `am video` rejects ` ```diagram ` (`pageOnly: true`), `lintDoc()` skips ` ```diagram ` blocks, and `RAW_LANGS` (`html`/`svg`) tests in `test/raw-html.test.js` remain unaffected.

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test test/diagram-design.test.js`
Expected: FAIL because `src/components/diagram.js` and `diagram` component are not defined.

- [ ] **Step 3: Implement `src/components/diagram.js` and wire into `index.js`, `parse.js`, `ask.js`, `render.js`, `steps-panel.js`**

1. In `src/components/diagram.js`:
   - `validateDiagramHtml(source)`: check empty, `<!doctype` / `<html` / `<head` / `<body`, `<script`, `<style`, `<link`, `<img`, unsafe `on*` event attributes, `javascript:` / `vbscript:` / `data:text/html` URLs, remote `https?:` / `//` URLs in `href`/`src`/`url(...)`, and verify presence of interactive/selectable HTML structure outside `<svg>` (plus companion HTML node/detail elements whenever a non-`aria-hidden` `<svg>` is present). Compute 1-based relative line offsets for every error.
   - `scopeDiagramIds(html, prefix)`: collect declared `id="..."` values in the block and prefix every `id`, `for`, `aria-labelledby`, `aria-describedby`, `aria-controls`, `href="#..."`, `xlink:href="#..."`, and `url(#...)` matching a declared ID with `${prefix}-`.
   - Wrap normalized HTML in `<div class="am-dd" id="${prefix}" ...>` (merging onto a single root `<div class="am-dd"...>`/`<section class="am-dd"...>` if already present, or wrapping fragments cleanly; honoring optional `title=`/`eyebrow=`/`subtitle=`/`wide` args on the fence line).
   - Export `{ name: 'diagram', summary, syntax, example, pageOnly: true, pageOnlyReason: 'a video cannot show interactive HTML diagrams', scalesOwnSvg: true, render }`; in `render(text, { args, uid, inAskPreview })`, throw `ComponentError` if `inAskPreview` is true.
2. In `src/components/index.js`: import and add `diagram` to `ALL`, and export helper `getComponent(lang)` returning `COMPONENTS.get(lang === 'diagram-design' ? 'diagram' : lang)`.
3. In `src/parse.js` (`colon && getComponent(colonName)`), `src/render.js` (`getComponent(lang)` + passing `{ inAskPreview: ctx.inAskPreview }` to `comp.render` + `render: (blocks, extra) => renderBlocks(blocks, extra ? { ...ctx, ...extra } : ctx)`), `src/components/ask.js` (`render([block], { inAskPreview: true })`), and `src/steps-panel.js` (`DIAGRAMS.add('diagram')`).

- [ ] **Step 4: Run tests to verify `diagram` component and existing suites pass**

Run: `node --test test/diagram-design.test.js test/raw-html.test.js test/cli.test.js test/type-scale.test.js test/steps.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/components/diagram.js src/components/index.js src/components/ask.js src/render.js src/parse.js src/steps-panel.js test/diagram-design.test.js
git commit -m "feat(components): add interactive HTML diagram component with guardrails and ID scoping"
```

---

### Task 3: Add `.am-dd` theme CSS and conditional page/export wiring

**Files:**
- Create: `src/themes/diagram-design.css`
- Modify: `src/assets.js:18-42`
- Modify: `scripts/inline-assets.mjs:25-48`
- Modify: `src/themes/index.js:4-47`
- Modify: `src/render.js:291-360`
- Modify: `src/export.js:18-24`
- Modify: `src/runtime/page.js:61-68,187-190`
- Test: `test/diagram-design.test.js`

**Interfaces:**
- Consumes: `DD_CSS`, `DD_JS` (stubbed empty or created alongside Task 4? Create minimal `src/runtime/diagram-design.js` IIFE shell or wire CSS first and `DD_JS` in Task 4 — better: create `src/themes/diagram-design.css` here and wire `DD_CSS` first, leaving `DD_JS` cleanly wired in Task 4, OR verify both `DD_CSS` and non-diagram byte-identity here!).
- Produces: `hasDiagramDesign(html)` in `src/render.js`, `DD_CSS` in `src/assets.js` & `scripts/inline-assets.mjs`, conditional `diagramDesign` option in `pageCss()`.

- [ ] **Step 1: Add failing CSS, CSP, scaling, and print/export tests in `test/diagram-design.test.js`**

Write tests verifying:
1. Rendered HTML containing ` ```diagram ` includes `.am-dd` rules from `DD_CSS` mapped to `--paper`, `--ink`, `--accent`, `--line`, `--line-2`, `--fill`, `--font-sans`, `--font-mono`, plus `@media print` rules hiding `[data-dd-ui]` and forcing `.is-dimmed` / `.is-step-dim` opacity `1`.
2. Rendered HTML **without** ` ```diagram ` contains NO `.am-dd` CSS rules (and matches existing non-diagram output).
3. `renderDoc()` with `{ scale: 1.5 }` on a `diagram` page containing `<svg class="am-dd-wires" viewBox="0 0 600 300" width="600" height="300">` preserves exact `width="600" height="300"` (because `scalesOwnSvg: true`).
4. `test/type-scale.test.js` and `test/theme-files.test.js` remain green (only valid `--am-fs-*` tokens from `src/themes/type-scale.js` are referenced in `src/themes/diagram-design.css`).

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test test/diagram-design.test.js test/type-scale.test.js`
Expected: FAIL because `DD_CSS` and `hasDiagramDesign` are not wired yet.

- [ ] **Step 3: Implement `src/themes/diagram-design.css` and conditional wiring**

1. Create `src/themes/diagram-design.css` covering:
   - `.am-dd`, `.am-dd-head`, `.am-dd-eyebrow`, `.am-dd-sub`
   - `.am-dd-toolbar` (`data-dd-ui`), filter pills/checkboxes (`.am-dd-filter`), tabs (`.am-dd-tabs`, `.am-dd-tab[aria-selected="true"]`), step controls, reset button
   - `.am-dd-stage`, `.am-dd-stage--coords`, `.am-dd-wires` (`position: absolute; inset: 0; pointer-events: none; z-index: 0`), `.am-dd-plot`
   - `.am-dd-zone`, `.am-dd-node` (`user-select: text`, `--accent`, `--link`, `--muted`, `--dashed`, `--boundary` variants, `z-index: 1`), `.am-dd-node-tag`, `.am-dd-node-title`, `.am-dd-node-sub`, `.am-dd-edge-label`
   - `.am-dd-details` (`<dl>`), `.am-dd-detail`, `.am-dd-cards`, `.am-dd-card`, `.am-dd-legend`, `.am-dd-legend-item`
   - Specialized HTML layouts: `.am-dd-layers`, `.am-dd-kanban`, `.am-dd-matrix`, `.am-dd-timeline`, `.am-dd-quadrant`, `.am-dd-bytes`, `.am-dd-unit-grid`, `.am-dd-bars`
   - Interactive states: `.is-dimmed`, `.is-filtered`, `[data-dd-node][aria-pressed="true"]`, `[data-dd-detail].is-selected`, `.is-step-active`, `.is-step-dim`, `.am-dd-status`
   - `@media print` hiding `[data-dd-ui]` / `[data-dd-reset]` and restoring `.is-dimmed` / `.is-step-dim` opacity to `1 !important`.
2. Export `DD_CSS` in `src/assets.js` and `scripts/inline-assets.mjs`.
3. Accept `{ diagramDesign = false }` in `pageCss()` (`src/themes/index.js`), pass `diagramDesign: hasDiagramDesign(body)` in `src/render.js`, add `[data-dd-ui]` to `CHROME_CSS` in `src/export.js`, add `.am-dd` to `scrollers` and `.am-dd-plot > svg` to `setScale` in `src/runtime/page.js`.

- [ ] **Step 4: Run tests to verify CSS, type-scale, and theme tests pass**

Run: `node --test test/diagram-design.test.js test/type-scale.test.js test/theme-files.test.js test/csp.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/themes/diagram-design.css src/assets.js scripts/inline-assets.mjs src/themes/index.js src/render.js src/export.js src/runtime/page.js test/diagram-design.test.js
git commit -m "feat(themes): add theme-aware interactive HTML diagram styles and conditional wiring"
```

---

### Task 4: Implement CSP-safe runtime (`src/runtime/diagram-design.js`) and `mcp-viewer` parity

**Files:**
- Create: `src/runtime/diagram-design.js`
- Modify: `src/assets.js`
- Modify: `scripts/inline-assets.mjs`
- Modify: `src/render.js:346-352`
- Modify: `src/mcp-viewer/build.js:9-56`
- Modify: `src/mcp-viewer/viewer.js:169-181`
- Test: `test/diagram-design.test.js`
- Test: `test/mcp-viewer.test.js`

**Interfaces:**
- Consumes: `[data-dd-explore]`, `[data-dd-steps]`, `[data-dd-tabs]` DOM contracts inside `.am-dd`; `window.getSelection()`, `.am-btn--remark.is-on`.
- Produces: `DD_JS` in `src/assets.js` & `scripts/inline-assets.mjs`; `features.diagramDesign` in `src/mcp-viewer/build.js` & `src/mcp-viewer/viewer.js`.

- [ ] **Step 1: Write failing tests for `DD_JS` inclusion, CSP pinning, and `mcp-viewer` integration**

1. In `test/diagram-design.test.js`: assert a rendered ` ```diagram ` page includes `DD_JS`, its inline `<script>` hash appears in `<meta http-equiv="Content-Security-Policy">`, and a page without ` ```diagram ` omits `DD_JS`.
2. In `test/mcp-viewer.test.js`: assert `buildViewerHtml()` handles `features.diagramDesign` inside `runPageRuntime(scope, features)`, and verify via `runInNewContext` (or JSDOM/Chrome if `AM_E2E=1`) that `viewer.js` detects `.am-dd` -> `features.diagramDesign: true` and `scope.dispose()` cleans up listeners/timers attached by `diagram-design.js`.

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test test/diagram-design.test.js test/mcp-viewer.test.js`
Expected: FAIL because `src/runtime/diagram-design.js` and `features.diagramDesign` do not exist.

- [ ] **Step 3: Implement `src/runtime/diagram-design.js` and wire `DD_JS` into `assets.js`, `inline-assets.mjs`, `render.js`, `mcp-viewer`**

1. Implement `src/runtime/diagram-design.js` as a clean IIFE supporting:
   - `[data-dd-explore]`: unhide `[data-dd-ui]`; filter `[data-dd-kind]` edges/labels/items via `[data-dd-filter]`; hover (`pointerenter`/`pointerleave` when `pointerType !== 'touch'`) & keyboard `focus`/`blur` preview; click pinning `[data-dd-node]` ONLY when `window.getSelection()?.isCollapsed !== false` and `!document.querySelector('.am-btn--remark.is-on')`; highlight connected `[data-dd-from][data-dd-to]` & neighbors & `[data-dd-detail]`; update `[data-dd-status]`; `Enter`/`Space` pin, `Escape` / blank click / `[data-dd-reset]` reset.
   - `[data-dd-steps]`: unhide `[data-dd-ui]`; bind `[data-dd-step-action="prev|next|reset|play"]` and `[data-dd-step]` items + `[data-dd-step-note]`; respect `matchMedia('(prefers-reduced-motion: reduce)')` for `play`; clear/reset cleanly.
   - `[data-dd-tabs]`: bind `[data-dd-tab]` & `[data-dd-tab-panel]` ARIA selection + `hidden` toggling.
2. Export `DD_JS` in `src/assets.js` and `scripts/inline-assets.mjs`, append `${hasDiagramDesign(body) ? DD_JS : ''}` to `script` in `src/render.js` `shell()`.
3. Wire `diagramDesignJs = readRuntime('diagram-design.js')` + `if (features.diagramDesign)` in `src/mcp-viewer/build.js`, and `diagramDesign: Boolean(mount.querySelector('.am-dd'))` in `src/mcp-viewer/viewer.js`.

- [ ] **Step 4: Run tests to verify `DD_JS`, CSP, and `mcp-viewer` tests pass**

Run: `node --test test/diagram-design.test.js test/mcp-viewer.test.js test/csp.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/runtime/diagram-design.js src/assets.js scripts/inline-assets.mjs src/render.js src/mcp-viewer/build.js src/mcp-viewer/viewer.js test/diagram-design.test.js test/mcp-viewer.test.js
git commit -m "feat(runtime): add CSP-safe diagram-design interactivity and wire mcp-viewer"
```

---

### Task 5: Integrate "Select & Ask" (`reply.js` Quote & `remark.js` node remarking)

**Files:**
- Modify: `src/runtime/reply.js:409-412`
- Modify: `src/runtime/remark.js:11-16`
- Create: `test/diagram-design-browser.test.js` (also add unit/smoke checks in `test/diagram-design.test.js` so selection/remark rules run even when `AM_E2E` is off)

**Interfaces:**
- Consumes: `.am-dd-*` HTML class selectors from `src/themes/diagram-design.css`.
- Produces: Clean text extraction across `.am-dd-*` nodes/cards/details in `reply.js` Quote popover, and individual node/card/stage targeting in `remark.js` Remark mode.

- [ ] **Step 1: Write failing tests for `.am-dd` Quote extraction and node-level Remark targeting**

1. In `test/diagram-design.test.js` (always-run unit checks): verify `BLOCK_TEXT_SEL` / `CELL_TEXT_SEL` in `src/runtime/reply.js` and `BLOCK` in `src/runtime/remark.js` include `.am-dd-node`, `.am-dd-card`, `.am-dd-detail`, `.am-dd-stage`, `.am-dd-lane`, and `.am-dd-edge-label`.
2. Create `test/diagram-design-browser.test.js` (gated by `AM_E2E === '1'` & Chrome like `test/reply-browser.test.js`) testing in real headless Chrome:
   - Filter checkbox toggles `[data-dd-kind]` edges/labels; clicking `[data-dd-node="api"]` pins neighbors & highlights `[data-dd-detail="api"]`; `Escape` resets.
   - Drag-selecting text inside `[data-dd-node="api"]` does **NOT** pin/dim the diagram and **does** show `.am-quote-pop`; clicking `.am-quote-pop-btn` inserts `❝ ... ❞` into the panel comment editor.
   - Enabling `.am-btn--remark` and clicking `[data-dd-node="api"]` opens `.am-remark-pop` targeting that specific `.am-dd-node` without triggering explore pinning, and saving produces a `Remarks` entry citing that node's text.

- [ ] **Step 2: Run unit test to verify failure**

Run: `node --test test/diagram-design.test.js`
Expected: FAIL because `reply.js` and `remark.js` do not include `.am-dd-*` selectors yet.

- [ ] **Step 3: Update `src/runtime/reply.js` and `src/runtime/remark.js`**

1. In `src/runtime/reply.js`:
   - Add `.am-dd-node, .am-dd-card, .am-dd-detail, .am-dd-stage, .am-dd-lane, .am-dd-row, .am-dd-zone, .am-dd-legend-item` to `BLOCK_TEXT_SEL`.
   - Add `.am-dd-edge-label, .am-dd-node-tag, .am-dd-node-title, .am-dd-node-sub, .am-dd-tag, .am-dd-cell` to `CELL_TEXT_SEL`.
2. In `src/runtime/remark.js`:
   - Add `.am-dd-node, .am-dd-card, .am-dd-detail, .am-dd-stage, .am-dd-lane, .am-dd` inside `BLOCK` (making sure `.am-dd-ui` / `[data-dd-ui]` controls stay in `LIVE` or ignore `.am-dd-toolbar *` via `:not(..., .am-dd-toolbar *)` so clicking controls doesn't open Remark!).

- [ ] **Step 4: Run tests (and browser test with `AM_E2E=1` if Chrome is installed)**

Run: `node --test test/diagram-design.test.js test/reply.test.js test/remark.test.js`
And if Chrome is present: `AM_E2E=1 node --test test/diagram-design-browser.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/runtime/reply.js src/runtime/remark.js test/diagram-design.test.js test/diagram-design-browser.test.js
git commit -m "feat(runtime): support selection quoting and node-level remarks on diagram-design HTML"
```

---

### Task 6: Update Skill Docs, Antigravity Rules, MCP Instructions, Rebuild Bundles & Reinstall Plugin

**Files:**
- Create: `skills/answer-me-with-html/references/diagram-design.md`
- Modify: `skills/answer-me-with-html/SKILL.md`
- Modify: `skills/answer-me-with-html/references/codebase.md`
- Modify: `plugins/antigravity/rules/AGENTS.md`
- Modify: `src/mcp.js:61-67`
- Modify: `test/mcp.test.js`
- Generated: `skills/answer-me-with-html/scripts/am.mjs`, `skills/answer-me-with-html/scripts/am-mcp.mjs`

**Interfaces:**
- Consumes: ` ```diagram ` syntax, `.am-dd-*` / `data-dd-*` HTML grammar, `${CLAUDE_SKILL_DIR}/vendor/diagram-design/GUIDE.md` & `references/` & `scripts/`.
- Produces: Updated skill instructions, Antigravity rules, MCP `SERVER_INSTRUCTIONS`, rebuilt bundles, and updated local Antigravity plugin install.

- [ ] **Step 1: Add failing skill/MCP test assertions**

Add assertions in `test/diagram-design.test.js` and `test/mcp.test.js` verifying:
1. `skills/answer-me-with-html/SKILL.md`, `skills/answer-me-with-html/references/diagram-design.md`, `plugins/antigravity/rules/AGENTS.md`, and `SERVER_INSTRUCTIONS` in `src/mcp.js` all instruct agents to prioritize `diagram-design` (`vendor/diagram-design/GUIDE.md`) via embedded interactive HTML (` ```diagram `) and forbid `<img>` / static SVG-only pictures / external standalone HTML files.
2. All existing `test/skill-*.test.js`, `test/skill-dir.test.js`, and `test/language.test.js` assertions continue to pass.

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test test/diagram-design.test.js test/mcp.test.js`
Expected: FAIL on the new instruction checks.

- [ ] **Step 3: Author `references/diagram-design.md` and update `SKILL.md`, `references/codebase.md`, `plugins/antigravity/rules/AGENTS.md`, and `src/mcp.js`**

1. Create `skills/answer-me-with-html/references/diagram-design.md` (pure English, no `$SKILL_DIR` variables, `${CLAUDE_SKILL_DIR}/vendor/diagram-design/...` paths verified by `test/skill-dir.test.js`):
   - Workflow: pick semantic pattern/visual type from `vendor/diagram-design/references/visual-type-guide.md` + `semantic-patterns.md` + `type-*.md`; emit interactive HTML inside ```` ```diagram ```` (using `.am-dd-*` classes + `data-dd-*` explore/step/tab attributes + `<dl class="am-dd-details">` / `.am-dd-cards`); inherit `am` CSS variables and system fonts (skip `§0` skin gate unless restyling); use `python` (not Windows store `python3`) for optional `*_extract.py` import helpers.
2. Update `skills/answer-me-with-html/SKILL.md`:
   - Preserve every invariant checked by `test/skill-ask.test.js`, `test/skill-audience.test.js`, `test/skill-links.test.js`, `test/skill-output.test.js`, and `test/skill-dir.test.js`.
   - Replace `"Do not hand-write HTML / CSS / SVG."` with clear `diagram` priority rules: prioritize `diagram-design` interactive HTML (` ```diagram `) embedded inside `am` drafts for all diagrams/legends; reserve `am` DSLs for `steps` code-line linking, `explorer`, `+`/`-`/`~` delta switches, `chart` numeric tables, `am video`, and compact `:::flow`/`:::state`/`:::tree` previews inside `ask` cards (`:::diagram` forbidden in `ask` previews).
3. Update `skills/answer-me-with-html/references/codebase.md`: prioritize ` ```diagram ` interactive HTML for architecture / main-path / data-model diagrams unless `steps` line-level code linking is needed.
4. Update `plugins/antigravity/rules/AGENTS.md` and `src/mcp.js` `SERVER_INSTRUCTIONS` with concise rules enforcing `diagram-design` priority via embedded interactive HTML (` ```diagram `).

- [ ] **Step 4: Build bundles, run full test suite, and reinstall Antigravity plugin**

1. Run: `npm run build`
2. Run: `npm test` (and `AM_E2E=1 node --test test/diagram-design-browser.test.js` if Chrome is available)
3. Run: `npm run install:antigravity`
4. Verify installed plugin at `C:\Users\杜雯婧\.gemini\config\plugins\answer-me-with-html` contains `vendor/diagram-design/GUIDE.md`, updated `SKILL.md`, `rules/AGENTS.md`, and rebuilt `am-mcp.mjs`, and verify `node ...am.mjs render` renders a ` ```diagram ` draft cleanly.

- [ ] **Step 5: Commit**

```bash
git add skills/answer-me-with-html/SKILL.md skills/answer-me-with-html/references/diagram-design.md skills/answer-me-with-html/references/codebase.md skills/answer-me-with-html/scripts/am.mjs skills/answer-me-with-html/scripts/am-mcp.mjs plugins/antigravity/rules/AGENTS.md src/mcp.js test/mcp.test.js test/diagram-design.test.js
git commit -m "feat(skill,plugin,mcp): prioritize embedded diagram-design interactive HTML and rebuild bundles"
```

---

## Self-Review

1. **Spec coverage**:
   - Trimmed vendoring (`GUIDE.md`, no `example-*.html`, no `SKILL.md` in `vendor/`): Task 1.
   - `diagram` / `diagram-design` component, ID scoping, strict HTML/CSP/no-`<img>`/no-bare-`<svg>` guardrails, `ask` preview block: Task 2.
   - Theme-token `.am-dd` CSS, conditional inclusion (`hasDiagramDesign`), scaling (`scalesOwnSvg: true`), export/print cleanup: Task 3.
   - CSP-safe runtime (`explore`, `steps`, `tabs`, selection-safe click, Remark-aware click) & `mcp-viewer` integration: Task 4.
   - Quote text selection (`reply.js`) & node-level Remark (`remark.js`) + Chrome browser E2E verification: Task 5.
   - Skill/codebase/Antigravity/MCP guidance, bundle rebuild, full tests, and Antigravity plugin reinstall: Task 6.
2. **Placeholder scan**: All file paths, symbols, CSS variables, test files, and CLI commands are exact; zero TBDs.
3. **Type & selector consistency**: `diagram` / `diagram-design`, `.am-dd`, `.am-dd-*`, `data-dd-*`, `DD_CSS`, `DD_JS`, `hasDiagramDesign`, `features.diagramDesign`, `inAskPreview` match across all 6 tasks.
4. **Review Focus coverage**: All 5 high-risk failure modes are explicitly covered by assertions in Tasks 2, 4, and 5.
