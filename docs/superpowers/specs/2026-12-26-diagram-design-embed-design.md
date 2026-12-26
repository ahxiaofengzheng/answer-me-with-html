# Design: Embed `diagram-design` as Interactive Selectable HTML Diagrams in `answer-me-with-html`

## 1. Intent and Why

The user wants to embed [cathrynlavery/diagram-design](https://github.com/cathrynlavery/diagram-design) (MIT, v2.6) into the `answer-me-with-html` plugin (`skills/`, `plugins/antigravity/`, and the MCP server) so that:

1. **Prioritize `diagram-design` for all diagrams/legends**: Whenever `answer-me-with-html` needs to output any visual diagram, architecture map, flowchart, sequence, timeline, comparison diagram, chart, or legend, it prioritizes `diagram-design`'s 54 visual types, semantic patterns, and editorial design rules.
2. **Always embedded inside the output HTML**: Diagrams are never left as standalone external `.html` / `.svg` / `.png` files or external links; they are rendered inline inside the single-file `answer-me-with-html` HTML page.
3. **Interactive HTML — never a static SVG image**: Rather than embedding `<img src="...svg">` or a non-interactive monolithic SVG picture, diagrams are embedded as **interactive, text-selectable HTML** inside the page panels. Readers must be able to:
   - Drag-select any node name, sublabel, edge label, legend item, or detail card and click **Quote (引用)** to insert it into the panel comment editor and ask questions.
   - Click individual diagram nodes, cards, or stages in **Remark (批注)** mode to attach questions/suggestions/concerns directly to specific elements.
   - Interact with the diagram natively in the HTML viewer (click/hover/focus nodes to trace connections and highlight details, filter edge/layer types, step through phases, or switch views) while strictly complying with `answer-me-with-html`'s Content-Security-Policy (`src/csp.js`), theme switching, and Light/Dark mode.

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Vendor trimmed `diagram-design` into the plugin skill directory**: Place `LICENSE`, `GUIDE.md` (adapted from upstream `SKILL.md` with YAML frontmatter stripped so recursive skill scanners do not register a second competing skill), `references/` (all 79 specs/guides/presets), `scripts/` (12 Python helpers), and the 8 core `assets/` templates/icon gallery under `skills/answer-me-with-html/vendor/diagram-design/`, excluding the 249 `example-*.html` gallery files (~4.4 MB) so the embedded footprint stays ~1.8 MB. Copy directly from the local upstream clone during implementation (verifying zero `package.json` and zero symlinks) so builds and installs remain 100% offline.
- **Keep Antigravity & cross-harness packaging in sync**: Update `scripts/install-antigravity.mjs` to copy `vendor/` into `~/.gemini/config/plugins/answer-me-with-html/skills/answer-me-with-html/vendor/`, preserving `package.json` `"files"` inclusion of `skills` and passing all `test/install.test.js` and `test/language.test.js` constraints.
- **First-class interactive HTML diagram component (` ```diagram `)**:
  - Add a `diagram` (and alias `diagram-design`) fenced component in `src/components/diagram.js`, registered in `src/components/index.js`, rendering interactive HTML inside a `<div class="am-dd">` container.
  - Enforce **HTML-first interactive structure**: nodes, cards, timelines, matrices, kanban columns, tables, legends, and detail directories are authored as semantic HTML elements (`div`, `article`, `dl`, `dt`, `dd`, `ul`, `li`, `table`, `details`, `span`, `code`) with `user-select: text`.
  - When curved/orthogonal routing or geometric plots are needed (e.g., Architecture, Flowchart, Data Flow, Sankey, Radar, Axonometric), orthogonal connector wires (`<svg class="am-dd-wires" aria-hidden="true">`) sit behind interactive HTML node cards, or geometric plots sit inside `.am-dd` paired with interactive HTML controls and linked selectable `<dl data-dd-detail>` / card elements.
- **CSP-safe bundled interactivity (`src/runtime/diagram-design.js`)**:
  - Bundle a dedicated runtime controller into `am`'s page script (`src/assets.js`, `scripts/inline-assets.mjs`) so interactivity works with zero inline `<script>` tags inside drafts under `src/csp.js`.
  - Support three declarative interaction behaviors matching `diagram-design`'s `template-explore.html` and `template-motion.html` patterns:
    1. **Explore & Trace (`[data-dd-explore]`)**: Connection/category filter checkboxes (`[data-dd-filter]`), node hover/focus/click pinning (`[data-dd-node]`) highlighting connected edges (`[data-dd-from][data-dd-to][data-dd-kind]`) and neighbor nodes, highlighting/revealing linked HTML detail items (`[data-dd-detail]`), live `[data-dd-status]`, and `Esc` / `[data-dd-reset]`. Click pinning MUST ignore drag-selections (`!window.getSelection()?.isCollapsed`) so selecting text never fights clicking.
    2. **Step-by-Step Walkthrough (`[data-dd-steps]`)**: Previous / Next / Reset / Play controls (`[data-dd-step-action]`) activating `[data-dd-step]` items and updating `[data-dd-step-status]` / step note.
    3. **View Tabs (`[data-dd-tabs]`)**: Accessible tab buttons (`[data-dd-tab]`) switching `[data-dd-tab-panel]` views (e.g., Before / Delta / After, Overview / Detail) via `hidden` and `aria-selected`.
  - Coordinate with Remark mode: when `.am-btn--remark.is-on` is active, clicking `[data-dd-node]` lets Remark mode mark the element instead of pinning/toggling explore state.
- **Seamless "Select & Ask" integration (`src/runtime/reply.js`, `src/runtime/remark.js`)**:
  - Extend `reply.js` `BLOCK_TEXT_SEL` and `CELL_TEXT_SEL` with `.am-dd-*` node/card/detail/stage/lane/edge-label/legend selectors so drag-selecting across an interactive diagram cleanly formats quoted text for the floating **Quote** popover (`❝ ... ❞`).
  - Extend `remark.js` `BLOCK` selector so readers can remark individual `.am-dd-node`, `.am-dd-card`, `.am-dd-detail`, `.am-dd-stage`, `.am-dd-lane` elements (falling back to `.am-dd` only if clicked outside an inner block).
  - Do NOT wrap `.am-dd` in `.am-diagram` lightbox cloning (`.am-diagram-expand` stays strictly for static SVG diagrams rendered by `flow`/`state`/`er`/etc., so interactive HTML diagrams remain directly selectable and interactive inside the panel).
- **Theme-aware styling & HTML/CSP guardrails**:
  - Add `src/themes/diagram-design.css` (included conditionally in `src/themes/index.js` only when `hasDiagramDesign(body)` is true, keeping all non-`diagram` pages byte-identical). Map `.am-dd` tokens to `am`'s CSS variables (`--paper`, `--bg`, `--ink`, `--ink-2`, `--ink-3`, `--line`, `--line-2`, `--fill`, `--accent`, `--accent-bg`, `--ok`, `--warn`, `--err`, `--font-sans`, `--font-mono`, `--radius`) while honoring `diagram-design`'s visual discipline (4px grid spacing, hairline borders, no drop shadows, 1–2 focal accents max, system font stack).
  - Guardrails in `src/components/diagram.js` and `src/render.js`:
    - Auto-scope every `id`, `for`, `aria-labelledby`, `aria-describedby`, `aria-controls`, `href="#..."`, `xlink:href="#..."`, and `url(#...)` inside each `diagram` block using the component `uid()` so multiple diagrams on one page never collide.
    - Reject (with actionable `ComponentError` + line number) full document shells (`<!doctype>`, `<html>`, `<head>`, `<body>`), `<script>` tags, `<style>` tags (preventing unscoped CSS leaks), remote `<link>` / `https://` / `http://` / `//` resources, and `<img>` elements inside ` ```diagram ` blocks so an agent cannot accidentally embed an SVG/PNG image or violate CSP.
    - Reject monolithic `<svg>` pictures lacking interactive/selectable HTML structure: require selectable HTML elements (such as `.am-dd-node`, `.am-dd-card`, `.am-dd-detail`, `.am-dd-stage`, `<dl>`, `<table>`, `<ul>`, `<article>`) outside any `<svg>`, and if `<svg>` is present without `aria-hidden="true"` (e.g., geometric Radar/Sankey/Axonometric plots inside `.am-dd-plot`), require companion HTML `[data-dd-detail]` / `.am-dd-details` / `.am-dd-cards` / `[data-dd-node]` elements so readers always have selectable HTML text and item-level questions.
    - Leave existing `RAW_LANGS` (`html` / `svg`) warning semantics unchanged so existing tests (`test/raw-html.test.js`, `test/csp.test.js`, `test/layout-browser.test.js`, `test/reply.test.js`) stay green.
  - **MCP App Viewer parity (`src/mcp-viewer/build.js`, `src/mcp-viewer/viewer.js`)**:
    - Wire `DD_JS` (`diagram-design.js`) into `runtimeModuleSource()` in `src/mcp-viewer/build.js` gated by `features.diagramDesign`, and detect `Boolean(mount.querySelector('.am-dd'))` in `src/mcp-viewer/viewer.js` so Antigravity's inline MCP App pane gets full explore/step/tab interactivity cleanly scoped under `createMountScope()`.
- **Update Skill, Plugin Rules, and MCP Server Instructions**:
  - Update `skills/answer-me-with-html/SKILL.md` (pure English, compliant with `test/language.test.js` & `test/skill-dir.test.js`), `skills/answer-me-with-html/references/codebase.md`, add `skills/answer-me-with-html/references/diagram-design.md`, and update `plugins/antigravity/rules/AGENTS.md` and `src/mcp.js` `SERVER_INSTRUCTIONS`:
    - Reverse the old "Do not hand-write HTML / CSS / SVG" blanket prohibition for diagrams: prioritize `diagram-design` (reading `vendor/diagram-design/GUIDE.md`, `references/visual-type-guide.md`, `references/semantic-patterns.md`, and the chosen `references/type-*.md`) and output **interactive HTML** inside a ` ```diagram ` fenced block embedded in the `am` draft.
    - Supersede general `am` structural DSLs (`flow`, `state`, `er`, `class`, `sequence`, `tree`, `timeline`, `limits`, `api`, `annot`) on standard `sheet`/`doc` pages by defaulting to ` ```diagram ` interactive HTML (including updating `references/codebase.md` to recommend ` ```diagram ` for codebase maps/architecture/data models unless `steps` line-level code linking is used). Keep `am` built-in DSLs strictly for: `steps` linked to `src=` code line numbers (`flow`/`state`/`tree`), `template: explorer` multi-level drill-down, `+`/`-`/`~` Before/Changes/After DSL switches, `chart` numeric tables, `am video`, and compact `:::flow`/`:::state`/`:::tree` previews inside `ask` cards.
    - Disallow `:::diagram` inside `ask` option previews (same `pageOnly` / preview restriction style as `steps` in `src/components/steps.js`), because `.am-ask--cards` binds `.am-ask-preview` clicks to option selection, which conflicts with interactive HTML node controls and text selection.
    - Explicitly state: never output standalone external `.html` files instead of embedding into `am_render` / `am render`; never embed diagrams as `<img>` or non-interactive static SVG pictures; use `am` theme CSS variables and offline system fonts (bypassing `diagram-design` §0 style-guide pause unless the user explicitly asks to restyle); on Windows use `python` (not Microsoft Store's `python3` stub) when invoking optional `vendor/diagram-design/scripts/*.py` import helpers (`mermaid_extract.py`, `drawio_extract.py`, `excalidraw_extract.py`, `plantuml_extract.py`).

### Non-Goals
- Writing a JS auto-layout compiler that translates all 54 `diagram-design` visual types from a custom DSL; the LLM authors semantic interactive HTML inside ` ```diagram ` blocks guided by `diagram-design`'s reference specs and `.am-dd` patterns.
- Bundling the 249 `assets/example-*.html` files (~4.4 MB) into the repository or plugin install.
- Executing arbitrary inline `<script>` tags inside rendered HTML drafts (forbidden by `src/csp.js`).
- Adding new `am` theme selector contracts to `THEME_SELECTORS` unless needed by external themes (`src/themes/diagram-design.css` reads existing theme tokens only).

### Anti-Goals
- Embedding diagrams as `<img src="...svg">` / `![...](*.svg)` / PNG screenshots or dead static `<svg>` blocks that prevent text selection, quoting, and node-level remarks.
- Breaking strict CSP (`test/csp.test.js`), English-only repository checks (`test/language.test.js`), skill-dir checks (`test/skill-dir.test.js`), install checks (`test/install.test.js`), existing `skill-ask` / `skill-audience` / `skill-links` / `skill-output` tests, or altering rendered HTML for existing pages that do not use ` ```diagram `.

## 3. Approaches Considered

1. **Approach A — Vendor `diagram-design` docs/scripts + update `SKILL.md` / `AGENTS.md` only (no `src/` changes)**:
   - Rejected because `src/csp.js` blocks inline `<script>` inside raw ` ```html ` fences, static `<svg>` blocks lack interactive filtering/highlighting/step controls, `reply.js`/`remark.js` do not recognize diagram node/card boundaries for clean quoting & node remarks, and duplicate `id`s across panels would collide.
2. **Approach B — Vendor trimmed `diagram-design` + first-class interactive HTML ` ```diagram ` component, runtime, selection/remark integration, and plugin/skill updates (Selected)**:
   - Solves CSP safely via a bundled runtime controller, enforces HTML-first selectable diagrams (blocking `<img ...svg>`, `<script>`, and full-HTML shells), provides native node-level quoting & remarks, inherits `am` themes + dark mode automatically, and keeps existing pages untouched.
3. **Approach C — Copy full 6.5 MB `diagram-design` as sibling `skills/diagram-design/`**:
   - Rejected because 249 example HTML files bloat the plugin ~4×, a separate `SKILL.md` competes with `answer-me-with-html` skill triggering, and `diagram-design`'s default workflow writes standalone `.html` files rather than embedding interactive HTML inside `am`.

## 4. Architecture & Detailed Design

### 4.1 Directory & Packaging Layout

```
skills/answer-me-with-html/
├── SKILL.md                          # Updated: prioritize diagram-design interactive HTML via ```diagram
├── references/
│   ├── codebase.md                   # Updated: use ```diagram interactive HTML unless steps code-line linking is needed
│   ├── diagram-design.md             # New (English): am-dd interactive HTML patterns, CSS classes, CSP/theme mapping, Python note
│   ├── settings.md
│   └── video.md
├── scripts/
│   ├── am.mjs                        # Rebuilt via npm run build
│   └── am-mcp.mjs                    # Rebuilt via npm run build
└── vendor/
    └── diagram-design/               # Trimmed from cathrynlavery/diagram-design (v2.6, MIT)
        ├── LICENSE
        ├── GUIDE.md                  # Upstream SKILL.md with YAML frontmatter stripped (avoids competing skill registration)
        ├── assets/                   # Only the 8 core templates/gallery (no example-*.html)
        ├── references/               # All 79 files (visual-type-guide, semantic-patterns, presets, 54 type-*.md, etc.)
        └── scripts/                  # All 12 Python helpers (import extractors, self_check, verify_geometry, exporters)
```

- **`scripts/install-antigravity.mjs`**: Extend `optionalDir` loop from `['references', 'licenses']` to `['references', 'licenses', 'vendor']` so `npm run install:antigravity` copies `vendor/diagram-design/` into `~/.gemini/config/plugins/answer-me-with-html/skills/answer-me-with-html/vendor/diagram-design/`. No symlinks, no `package.json` inside `plugins/antigravity/` (respecting `test/install.test.js`).
- **`test/language.test.js`**: Checks `skills/answer-me-with-html/SKILL.md` and `skills/answer-me-with-html/references/*.md`, NOT `vendor/` — so upstream `vendor/diagram-design/references/*.md` (which contains a few CJK font examples) does not break `language.test.js`, while `references/diagram-design.md` and `SKILL.md` remain strictly English.

### 4.2 `diagram` Component (`src/components/diagram.js`)

Registered in `src/components/index.js` as `name: 'diagram'` (and aliased or checked if `lang === 'diagram-design'` normalized in `render.js` / `COMPONENTS` — e.g. registering a thin alias or mapping `diagram` + `diagram-design` to the same renderer; note `am list` lists `COMPONENTS` values, so registering `diagram` in `COMPONENTS` and supporting `diagram-design` as an alias in `renderFence` or `COMPONENTS` avoids duplicate `am list` rows if desired, or let's specify exact handling: register `diagram` in `COMPONENTS` and map `'diagram-design'` to `COMPONENTS.get('diagram')` in `src/render.js`!).

1. **Input validation & guardrails** (throws `ComponentError` with relative line offset and valid `example` on violation):
   - Reject empty body.
   - Reject when rendered inside an `ask` option preview (via `ctx.inAskPreview` flag set in `src/components/ask.js` / `ctx`, preventing conflict between `.am-ask-preview` click-to-select-option and interactive diagram nodes).
   - Reject full HTML document wrappers (`<!doctype`, `<html`, `<head`, `<body` outside HTML comments/code) — tell author to embed only the `.am-dd` HTML fragment.
   - Reject `<script` tags inside the block — tell author to use declarative `data-dd-*` attributes powered by `am`'s built-in interactive runtime instead of inline scripts.
   - Reject `<style` tags inside the block — prevent unscoped CSS leakage; author uses `.am-dd-*` classes and inline `style="..."` custom properties.
   - Reject external font/stylesheet `<link` or remote URLs (`https://`, `http://`, `//`) in `href`/`src`/`url(...)` — tell author `am` pages are offline/CSP-strict and already provide theme fonts & tokens.
   - Reject `<img>` tags (`<img\b`) inside ` ```diagram ` — `diagram` is strictly for interactive HTML diagrams, never embedded SVG/PNG images; real UI screenshots continue using Markdown `![alt](path.png)`.
   - Reject bare static `<svg>` with no interactive/selectable HTML structure: require at least one HTML structural content element (`div`, `article`, `section`, `dl`, `table`, `ul`, `ol`, `details`, `button`, `fieldset`, `p`, `h3`, `h4`) outside `<svg>`, AND if the block contains a non-`aria-hidden` `<svg>` (e.g. a geometric `.am-dd-plot`), require companion HTML node/detail elements (`data-dd-node`, `data-dd-detail`, `.am-dd-node`, `.am-dd-card`, `.am-dd-details`, `<dl>`, `<table>`) so readers always have selectable HTML text and item-level questions.
2. **HTML Normalization & ID Scoping**:
   - Allocate one unique prefix per block via `uid()` (e.g. `am1`).
   - Rewrite every `id="foo"` to `id="am1-foo"`, and update corresponding references in `for="..."`, `aria-labelledby="..."`, `aria-describedby="..."`, `aria-controls="..."`, `href="#foo"`, `xlink:href="#foo"`, and `url(#foo)` in attributes/inline styles (whitespace-separated ID lists in `aria-labelledby` handled token-by-token).
   - Ensure the output is wrapped in `<div class="am-dd" id="${prefix}" ...>` (if the author already wrote a single root `<div class="am-dd"...>` or `<section class="am-dd"...>`, keep its `data-dd-*` attributes and add `am-dd` class + `id`; otherwise wrap the sanitized fragment in `<div class="am-dd" id="${prefix}">...</div>`).
   - Preserve `args` options on the fence line if provided, e.g. ```` ```diagram wide ```` or ```` ```diagram title="..." ````: render an optional `.am-dd-head` header if `title=`/`eyebrow=`/`subtitle=` is passed on fence args or read directly from HTML inside the block.
3. **STE Lint Exemption & Sanitization**:
   - `lintDoc` in `src/lint/ste.js` only runs on `md`, `callout`, and components with `.lint()`, so `diagram` blocks are automatically exempt from prose STE warnings.
   - `raw-html.js` is bypassed for component fences; `diagram.js` still rejects unsafe `on*` event handler attributes (`onclick=`, `onload=`, etc.) and `javascript:`/`vbscript:`/`data:text/html` links with `ComponentError` (never silently broken or XSS-vulnerable).
4. **Panel, Scale, Export, Explorer & Video Integration**:
   - `pageOnly: true, pageOnlyReason: 'a video cannot show interactive HTML diagrams'` on `diagram` component (matching `ask` and `api` — `am video` renders SVG scene frames, not interactive HTML).
   - `scalesOwnSvg: true` on `diagram` component so `scaleSvgBoxes()` in `src/render.js` does not resize `.am-dd-wires` `<svg>` independently of coordinate-positioned HTML nodes. In `src/runtime/page.js`, only `.am-dd-plot > svg` scales with `--am-scale` (`A−`/`A+`), while `.am-dd-stage--coords` + `.am-dd-wires` keeps aligned pixel coordinates and scales grid/card typography gracefully via `--am-scale`.
   - **Export & Print (`src/themes/diagram-design.css`, `src/export.js`, `src/runtime/export-menu.js`)**: Hide `[data-dd-ui]` interactive control bars in `@media print` and `CHROME_CSS` (`src/export.js`), mark transient control bars `data-export-skip`, and reset `.am-dd .is-dimmed` / `.is-step-dim` opacity to `1 !important` in `@media print` so PDF/static captures always show the complete high-contrast diagram.
   - `hasDiagramDesign(html)` in `src/render.js`: `/\bclass="[^"]*\bam-dd\b/.test(html)`, conditionally injecting `DD_CSS` in `pageCss(..., { diagramDesign })` and `DD_JS` in `shell()` script hash (and symmetrically via `features.diagramDesign` in `src/mcp-viewer/build.js` + `src/mcp-viewer/viewer.js`).

### 4.3 Interactive HTML Diagram Markup & CSS System (`src/themes/diagram-design.css`)

Provides a clean, modular, theme-token-driven HTML+CSS grammar aligned with `diagram-design`'s editorial rules (4px grid, hairline 1px `--line-2` / `--line` borders, no shadows, max 1–2 focal `--accent` items, monospace technical tags, accessible light/dark contrast):

- **Layout primitives**:
  - `.am-dd`: Outer interactive container (`min-width: 0`, `overflow-x: auto`, subtle horizontal scroll cues `.am-more-left` / `.am-more-right` inherited from `page.js` scrollers).
  - `.am-dd-toolbar`: Interactive control bar (`data-dd-ui`, `data-export-skip`) hosting filter checkboxes/pills (`[data-dd-filter]`), view tabs (`[data-dd-tab]`), step controls (`[data-dd-step-action]`), and reset (`[data-dd-reset]`). Hidden cleanly in `@media print` and image export.
  - `.am-dd-stage`: Responsive grid/flex or 4px-coordinate canvas (`display: grid` via `--dd-cols` / `--dd-gap`, or positioned stage `position: relative; min-width: var(--dd-w, auto); min-height: var(--dd-h, auto)` for explicit coordinate diagrams with `.am-dd-wires` SVG path layer underneath).
  - `.am-dd-wires`: Optional background `<svg aria-hidden="true">` (`position: absolute; inset: 0; pointer-events: none; z-index: 0`) strictly for orthogonal rounded-elbow connector paths (`r=8`) and arrowheads when a topology needs explicit routed arrows behind HTML nodes.
  - `.am-dd-zone`: Tier / trust boundary container (`background: color-mix(in srgb, var(--ink) 2%, transparent)`, dashed `1px solid var(--line-2)`, monospace eyebrow `.am-dd-eyebrow`).
  - `.am-dd-node`: Real selectable HTML node (`position: relative; z-index: 1; user-select: text; background: var(--paper); border: 1px solid var(--line); border-radius: 6px; padding: 10px 12px`). Variants: `--accent` (focal: `border-color: var(--accent); background: var(--accent-bg)`), `--link` (`border-color: var(--accent)` / link styling), `--muted` / `--dashed` (`border-style: dashed; background: var(--fill)`), `--boundary` (`border-style: dashed`).
  - `.am-dd-node-tag` / `.am-dd-node-title` / `.am-dd-node-sub` / `.am-dd-node-meta`: Editorial typographic hierarchy (mono eyebrow tag, 600-weight sans node name, mono sublabel).
  - `.am-dd-edge-label`: Real selectable HTML edge pill sitting above `.am-dd-wires` (`background: var(--paper); padding: 1px 6px; font-family: var(--font-mono)`), also linked via `data-dd-from` / `data-dd-to` / `data-dd-kind`.
  - `.am-dd-details` (`<dl>`) & `.am-dd-cards`: Linked HTML detail directory (`[data-dd-detail="<id>"]`) and varied-width editorial summary cards (`.am-dd-card`, `border: 1px solid var(--line-2); border-radius: 6px; background: var(--paper)`).
  - `.am-dd-legend`: Horizontal bottom legend strip (`.am-dd-legend-item`), selectable HTML chips.
  - Specialized pure-HTML layouts for non-graph types: `.am-dd-layers` (vertical layer stack), `.am-dd-kanban` / `.am-dd-matrix` / `.am-dd-timeline` / `.am-dd-quadrant` / `.am-dd-bytes` (packet bit grid) / `.am-dd-unit-grid` (10×10 grid) / `.am-dd-bars` (CSS proportion bars/waterfalls).
  - Interactive states: `.is-dimmed` (`opacity: 0.28`), `.is-filtered` (`display: none`), `.is-active` / `[aria-pressed="true"]` (accent border highlight without layout shift), `.is-step-active` / `.is-step-dim`, `.am-dd-status` live summary bar.

### 4.4 CSP-Safe Runtime Controller (`src/runtime/diagram-design.js`)

Single self-contained IIFE module (exported in `src/assets.js` and `scripts/inline-assets.mjs` as `DD_JS`, appended to `shell()`'s inline `<script>` when `hasDiagramDesign(body)` is true, automatically covered by `cspMeta()` SHA-256 hash):

1. **Explore mode (`[data-dd-explore]`)**:
   - Indexes `[data-dd-node]`, `[data-dd-from][data-dd-to]`, `[data-dd-filter]`, `[data-dd-detail]`, `[data-dd-status]`, and `[data-dd-reset]`.
   - **Progressive disclosure**: Controls inside `[data-dd-ui]` start `hidden` in HTML so static/no-JS fallback stays clean, and `DD_JS` reveals them on load.
   - **Selection-safe interaction**:
     - Hover (`pointerenter`/`pointerleave`, non-touch) or keyboard `focus`/`blur` previews connected edges & neighbors and highlights matching `[data-dd-detail]`.
     - Click on `[data-dd-node]` checks `!window.getSelection()?.isCollapsed` first — if the user just dragged to select text inside the node, **do nothing** so their selection & Quote popover remain intact! Otherwise toggle/pin `pinned = id` (`aria-pressed="true"`) and scroll/highlight the matching `[data-dd-detail]`.
     - If Remark mode is active (`document.querySelector('.am-btn--remark.is-on')`), skip pinning on click so `remark.js` can mark that node cleanly.
     - Keyboard `Enter`/`Space` on `[data-dd-node]` (or explicit pin button) pins; `Escape` or clicking blank background / `[data-dd-reset]` clears pin and resets filters.
   - Filter checkboxes/radios (`[data-dd-filter]`): show/hide `[data-dd-kind]` edges, edge-labels, and filterable nodes/cards, updating `[data-dd-status]`.
2. **Step mode (`[data-dd-steps]`)**:
   - Binds `[data-dd-step-action="prev|next|reset|play"]` and `[data-dd-step="N"]` items + optional `[data-dd-step-note]`.
   - Supports Prev/Next/Reset/Play, keyboard Left/Right/Escape when focused inside `[data-dd-steps]`, and `prefers-reduced-motion: reduce` (disables auto-play timers, keeps manual stepping instant).
   - Default initial state shows all steps readable (`data-dd-step-current="all"` or `0`) until the reader interacts, respecting `diagram-design`'s "complete static frame" rule.
3. **Tab mode (`[data-dd-tabs]`)**:
   - Accessible ARIA tablist switching `[data-dd-tab="<name>"]` and `[data-dd-tab-panel="<name>"]` via `hidden` and `aria-selected`.

### 4.5 Selection Quoting & Remark Integration (`reply.js`, `remark.js`, `page.js`)

- **`src/runtime/reply.js`**:
  - Extend `BLOCK_TEXT_SEL` with `.am-dd-node, .am-dd-card, .am-dd-detail, .am-dd-stage, .am-dd-lane, .am-dd-row, .am-dd-zone, .am-dd-legend-item`.
  - Extend `CELL_TEXT_SEL` with `.am-dd-edge-label, .am-dd-node-tag, .am-dd-node-title, .am-dd-node-sub, .am-dd-tag, .am-dd-cell`.
  - Result: Selecting across nodes, cards, or detail lines extracts structured multi-line quotes (`❝ ... ❞`) cleanly into the panel comment box.
- **`src/runtime/remark.js`**:
  - Extend `BLOCK` selector to include `.am-dd-node, .am-dd-card, .am-dd-detail, .am-dd-stage, .am-dd-lane, .am-dd` inside `main`. Because `target.closest(BLOCK)` returns the innermost matching ancestor, clicking a node/card marks that specific node/card (`am-dd-node` etc.), while clicking the overall diagram title/background targets `.am-dd`.
  - Update `remark.js` `paint()`/`chip()` if the target is a grid/flex node (same `el.append(chip)` works cleanly on `div`/`article`/`dd`, and `base.css` `.am-mark-note` styles it directly).
- **`src/runtime/page.js`**:
  - Include `.am-dd` in `scrollers` (`const scrollers = document.querySelectorAll('.am-diagram:not(.am-lightbox-canvas), .am-dd, .am-code, .am-annot-scroll');`) so wide interactive HTML diagrams get `.am-more-left` / `.am-more-right` horizontal scroll fade cues automatically.
  - Keep `.am-lightbox` strictly bound to `.am-diagram:not(.am-lightbox-canvas)` so interactive `.am-dd` HTML diagrams are NOT cloned into a static lightbox overlay.

### 4.6 Skill, Rules & MCP Guidance Updates

- **`skills/answer-me-with-html/SKILL.md`**, **`skills/answer-me-with-html/references/codebase.md`**, & **`skills/answer-me-with-html/references/diagram-design.md`**:
  - Rewrite the blanket "Do not hand-write HTML / CSS / SVG" rule to:
    - **Diagram priority rule**: When outputting any visual diagram, architecture, flow, sequence, state machine, timeline, ER/schema, matrix, comparison visual, or legend, read `${CLAUDE_SKILL_DIR}/vendor/diagram-design/GUIDE.md` + `references/visual-type-guide.md` + `references/semantic-patterns.md` + the matching `references/type-*.md`, and render it as **interactive HTML** inside a ```` ```diagram ```` block embedded directly in the `am` draft.
    - **Interactive HTML requirement**: Never embed diagrams as `<img>` / `![alt](*.svg)` / standalone `.html` files, and never output bare non-interactive `<svg>` pictures. Always construct selectable HTML nodes, detail directories (`<dl>`), summary cards, and declarative `data-dd-*` explore/step/tab attributes so readers can select any label/node to quote and ask questions.
    - **Fallback to `am` built-in DSL**: Use `am`'s `steps` (only when linking diagram items to `src=` code line ranges), `explorer` (only for multi-level code-linked drill-down), `+`/`-`/`~` delta switches, `chart` (numeric tables), `am video`, and compact `:::flow`/`:::state`/`:::tree` previews inside `ask` cards. Update `references/codebase.md` so codebase architecture / main-path / data-model sections default to ` ```diagram ` interactive HTML unless `steps` code-line linking is explicitly desired.
    - **Skin & Python notes**: Inherit `am` theme CSS variables and system fonts automatically (no `diagram-design` §0 interactive skin gate unless user asks to create a custom theme; no Google Fonts `<link>`). When importing existing `.mmd`/`.drawio`/`.excalidraw`/`.puml` sources, run `${CLAUDE_SKILL_DIR}/vendor/diagram-design/scripts/*_extract.py` via `python` (note: on Windows, `python3` may be a Microsoft Store stub; prefer `python`).
- **`plugins/antigravity/rules/AGENTS.md`** & **`src/mcp.js` (`SERVER_INSTRUCTIONS`)**:
  - Add concise instruction reinforcing: prioritize `diagram-design` via embedded interactive HTML (` ```diagram `) inside `am_render` drafts for any diagram/legend; never output external HTML/SVG image files instead of embedding into the rendered page.

## 5. Verification & Testing Plan

- **Unit & component tests (`test/diagram-design.test.js`)**:
  - Rendering ```` ```diagram ```` and ```` ```diagram-design ```` blocks produces `.am-dd` interactive HTML with conditional `DD_CSS` / `DD_JS` and valid SHA-256 CSP headers (`test/csp.test.js` invariants).
  - Multiple ` ```diagram ` blocks on one page get unique prefixed IDs across `id`, `for`, `aria-labelledby`, `href="#..."`, `url(#...)`.
  - Guardrails reject `<!doctype>`, `<html>`, `<script>`, external `https://` `<link>`, `<img ...>`, `on*` event attributes, `<style>`, `:::diagram` inside `ask` previews, and bare `<svg>` without interactive/selectable HTML nodes/structure, while leaving `RAW_LANGS` (`html`/`svg`) untouched.
  - STE linter skips ` ```diagram ` blocks; `am video` rejects ` ```diagram ` cleanly.
  - Pages without ` ```diagram ` omit `DD_CSS` and `DD_JS`.
- **Browser tests (`test/diagram-design-browser.test.js`, using Playwright like `test/reply-browser.test.js` if available)**:
  - Verify `data-dd-explore` filter toggling, click-to-pin node highlighting + detail card sync, `Esc` reset, drag-selecting text inside a node triggers the **Quote** popover without firing pin-toggle, clicking Quote inserts `❝ ... ❞` into the panel comment box, and Remark mode targets individual `.am-dd-node` / `.am-dd-card` elements.
- **Repo-wide regression suites**:
  - Run `npm run build` (rebuilds `am.mjs` and `am-mcp.mjs`).
  - Run `npm test` (validates `language.test.js`, `skill-dir.test.js`, `install.test.js`, `csp.test.js`, `bundle.test.js`, `theme-files.test.js`, etc.).
  - Run `npm run install:antigravity` and verify `~/.gemini/config/plugins/answer-me-with-html` updates cleanly with `vendor/diagram-design/` intact and MCP server passes handshake.

## 6. Left to the Builder

- Exact CSS visual polish (padding, border radii, responsive grid breakpoints, wire-layer z-index rules) inside `src/themes/diagram-design.css` consistent with `src/themes/base.css` and `diagram-design`'s 4px grid.
- Exact phrasing of `skills/answer-me-with-html/references/diagram-design.md` examples and concise `SKILL.md` edits without breaking existing assertions in `test/skill-*.test.js`.
- Whether `diagram-design` alias normalization lives directly in `src/render.js` or as a shared registry entry in `src/components/index.js` (keeping `am list` output clean).
