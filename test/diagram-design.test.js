import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { Writable } from 'node:stream';
import { renderDoc, RenderError, hasDiagramDesign } from '../src/render.js';
import { DD_CSS } from '../src/assets.js';
import { pageCss } from '../src/themes/index.js';
import { typeScaleCss } from '../src/themes/type-scale.js';
import { renderVideo } from '../src/video/render.js';
import { parseDoc } from '../src/parse.js';
import { lintDoc } from '../src/lint/ste.js';
import { main } from '../src/cli.js';
import { COMPONENTS, RAW_LANGS, getComponent } from '../src/components/index.js';
import { validateDiagramHtml } from '../src/components/diagram.js';

function captureCli(args) {
  let out = '';
  let err = '';
  const stdout = new Writable({ write(c, _e, cb) { out += c; cb(); } });
  const stderr = new Writable({ write(c, _e, cb) { err += c; cb(); } });
  return main(args, { stdout, stderr }).then((code) => ({ code, out, err }));
}

const VALID_BODY = `<div class="am-dd" data-dd-explore>
  <div class="am-dd-stage">
    <div class="am-dd-node" data-dd-node="gw" tabindex="0">Gateway</div>
    <div class="am-dd-node am-dd-node--accent" data-dd-node="api" tabindex="0">API</div>
  </div>
  <dl class="am-dd-details">
    <div class="am-dd-detail" data-dd-detail="gw"><dt>Gateway</dt><dd>Terminates TLS.</dd></div>
    <div class="am-dd-detail" data-dd-detail="api"><dt>API</dt><dd>Routes requests.</dd></div>
  </dl>
</div>`;

test('diagram: renders diagram and diagram-design fences with .am-dd wrapper and data-dd-* attributes', () => {
  const draft = [
    '## A Diagram',
    '```diagram',
    VALID_BODY,
    '```',
    '## B Alias',
    '```diagram-design',
    '<div class="am-dd-node" data-dd-node="db">Database</div>',
    '```',
  ].join('\n');

  const { html, stats } = renderDoc(draft);
  assert.match(html, /<div class="am-dd" id="am1" data-dd-explore>/);
  assert.match(html, /data-dd-node="gw"/);
  assert.match(html, /data-dd-detail="api"/);
  assert.match(html, /<div class="am-dd" id="am2"><div class="am-dd-node" data-dd-node="db">Database<\/div><\/div>/);
  assert.equal(stats.components.diagram, 2);
});

test('diagram: supports fence args title, eyebrow, subtitle, wide and single-root section', () => {
  const draft = [
    '## A Headed',
    '```diagram wide eyebrow="FLOW" title="Request Path" subtitle="One hop per box"',
    '<section class="am-dd" data-dd-explore><div class="am-dd-node" data-dd-node="a">A</div></section>',
    '```',
  ].join('\n');

  const { html } = renderDoc(draft);
  assert.match(html, /<section class="am-dd am-dd--wide" id="am1" data-dd-explore>/);
  assert.match(html, /<header class="am-dd-head"><span class="am-dd-eyebrow">FLOW<\/span><h3 class="am-dd-title">Request Path<\/h3><p class="am-dd-subtitle">One hop per box<\/p><\/header>/);
});

test('diagram: wraps single root that already declares an id so internal fragment refs stay valid', () => {
  const draft = [
    '## A Root Id',
    '```diagram',
    '<div class="am-dd" id="root"><a href="#root">Jump</a><div class="am-dd-node">Node</div></div>',
    '```',
  ].join('\n');

  const { html } = renderDoc(draft);
  assert.match(html, /<div class="am-dd" id="am1"><div class="am-dd" id="am1-root"><a href="#am1-root">Jump<\/a>/);
});

test('diagram: parses :::diagram and :::diagram-design colon blocks', () => {
  const draft = [
    '## A Colon',
    ':::diagram',
    '<div class="am-dd-node">Alpha</div>',
    ':::',
    ':::diagram-design',
    '<div class="am-dd-node">Beta</div>',
    ':::',
  ].join('\n');

  const { html, stats } = renderDoc(draft);
  assert.ok(html.includes('Alpha'));
  assert.ok(html.includes('Beta'));
  assert.equal(stats.components.diagram, 2);
});

test('diagram: registered once in COMPONENTS with alias lookup and valid example', () => {
  const names = [...COMPONENTS.keys()];
  assert.equal(names.filter((n) => n === 'diagram').length, 1);
  assert.equal(names.includes('diagram-design'), false);
  assert.equal(getComponent('diagram-design'), COMPONENTS.get('diagram'));

  const comp = COMPONENTS.get('diagram');
  assert.equal(comp.pageOnly, true);
  assert.equal(comp.scalesOwnSvg, true);
  const { html } = renderDoc(`## A Example\n${comp.example}\n`);
  assert.match(html, /class="am-dd"/);
});

test('diagram: am list shows diagram once and am help resolves diagram and diagram-design', async () => {
  const list = await captureCli(['list']);
  assert.equal(list.code, 0, list.err);
  assert.equal(list.out.match(/^\s{2}diagram\s+/gm)?.length, 1);
  assert.doesNotMatch(list.out, /^\s{2}diagram-design\s+/m);

  const helpMain = await captureCli(['help', 'diagram']);
  const helpAlias = await captureCli(['help', 'diagram-design']);
  assert.equal(helpMain.code, 0, helpMain.err);
  assert.equal(helpAlias.code, 0, helpAlias.err);
  assert.equal(helpAlias.out, helpMain.out);
});

test('diagram: scopes declared IDs and references per block without rewriting undeclared fragments', () => {
  const block = `<div class="am-dd" data-dd-explore>
  <svg class="am-dd-wires" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
    <defs><marker id="arrow"><path d="M0,0 L4,2 L0,4"/></marker></defs>
    <path d="M0,0 L10,0" marker-end="url(#arrow)"/>
    <use href="#arrow" xlink:href="#arrow"/>
  </svg>
  <!-- comment keeps id="arrow" href="#arrow" untouched -->
  <label for="f1">Filter</label>
  <input id="f1" type="checkbox" aria-controls="gw"/>
  <h4 id="t">Gateway</h4>
  <p id="d">Handles ingress</p>
  <div class="am-dd-node" id="gw" data-dd-node="gw" aria-labelledby="t d" aria-describedby="d">Gateway</div>
  <a href="#arrow">Arrow def</a>
  <a href="#panel-A">Panel A</a>
  <span style="mask: url('#arrow')">Mask</span>
</div>`;

  const draft = [
    '## A First',
    '```diagram',
    block,
    '```',
    '## B Second',
    '```diagram',
    block,
    '```',
  ].join('\n');

  const { html } = renderDoc(draft);
  for (const prefix of ['am1', 'am2']) {
    assert.ok(html.includes(`id="${prefix}"`), `root ${prefix}`);
    assert.ok(html.includes(`marker id="${prefix}-arrow"`), `marker ${prefix}`);
    assert.ok(html.includes(`marker-end="url(#${prefix}-arrow)"`), `url() ${prefix}`);
    assert.ok(html.includes(`href="#${prefix}-arrow"`), `href ${prefix}`);
    assert.ok(html.includes(`xlink:href="#${prefix}-arrow"`), `xlink:href ${prefix}`);
    assert.ok(html.includes(`for="${prefix}-f1"`), `for ${prefix}`);
    assert.ok(html.includes(`id="${prefix}-f1"`), `input id ${prefix}`);
    assert.ok(html.includes(`aria-controls="${prefix}-gw"`), `aria-controls ${prefix}`);
    assert.ok(html.includes(`id="${prefix}-gw"`), `node id ${prefix}`);
    assert.ok(html.includes(`aria-labelledby="${prefix}-t ${prefix}-d"`), `aria-labelledby ${prefix}`);
    assert.ok(html.includes(`aria-describedby="${prefix}-d"`), `aria-describedby ${prefix}`);
    assert.ok(html.includes(`url('#${prefix}-arrow')`), `quoted url() ${prefix}`);
  }
  assert.ok(html.includes('href="#panel-A"'), 'undeclared fragment stays unchanged');
  assert.ok(html.includes('<!-- comment keeps id="arrow" href="#arrow" untouched -->'));
  assert.ok(html.includes('data-dd-node="gw"'), 'data-dd-* logical id stays unchanged');
});

test('diagram: guardrails reject forbidden markup and attributes with exact line offsets', () => {
  const cases = [
    { name: 'empty body', body: '   \n  ', line: 3 },
    { name: 'comment only', body: '<!-- nothing here -->', line: 3 },
    { name: 'doctype', body: '<div>Node</div>\n<!doctype html>', line: 4 },
    { name: 'html shell', body: '<html>\n<div>Node</div>\n</html>', line: 3 },
    { name: 'head shell', body: '<div>Node</div>\n<head><title>X</title></head>', line: 4 },
    { name: 'body shell', body: '<body><div>Node</div></body>', line: 3 },
    { name: 'script tag', body: '<div class="am-dd-node">A</div>\n<script>alert(1)</script>', line: 4 },
    { name: 'style tag', body: '<style>.x{color:red}</style>\n<div class="am-dd-node">A</div>', line: 3 },
    { name: 'link tag', body: '<link rel="stylesheet" href="https://example.com/a.css">\n<div class="am-dd-node">A</div>', line: 3 },
    { name: 'remote src', body: '<div class="am-dd-node">A</div>\n<video src="https://example.com/v.mp4"></video>', line: 4 },
    { name: 'remote href', body: '<div class="am-dd-node"><a href="http://example.com">Docs</a></div>', line: 3 },
    { name: 'protocol-relative URL', body: '<div class="am-dd-node"><a href="//cdn.example.com/a">CDN</a></div>', line: 3 },
    { name: 'remote url() in style', body: '<div class="am-dd-node" style="background: url(http://example.com/bg.png)">A</div>', line: 3 },
    { name: 'entity-encoded url() in style', body: '<div class="am-dd-node" style="background: &#117;rl(https://example.com/a.png)">A</div>', line: 3 },
    { name: 'img png', body: '<div class="am-dd-node">A<img src="shot.png"></div>', line: 3 },
    { name: 'img svg', body: '<div class="am-dd-node">A\n<img src="diagram.svg"></div>', line: 4 },
    { name: 'img data svg', body: '<div class="am-dd-node"><img src="data:image/svg+xml,<svg/>"></div>', line: 3 },
    { name: 'onclick handler', body: '<div class="am-dd-node" onclick="x()">A</div>', line: 3 },
    { name: 'javascript URL', body: '<div class="am-dd-node"><a href="javascript:alert(1)">Run</a></div>', line: 3 },
    { name: 'entity-encoded javascript URL', body: '<div class="am-dd-node"><a href="java&#x09;script:alert(1)">Run</a></div>', line: 3 },
    { name: 'vbscript URL', body: '<div class="am-dd-node"><a href="vbscript:msgbox(1)">Run</a></div>', line: 3 },
    { name: 'data html URL', body: '<div class="am-dd-node"><a href="data:text/html,<script>1</script>">Run</a></div>', line: 3 },
    { name: 'bare svg', body: '<svg viewBox="0 0 100 40"><rect width="100" height="40"/></svg>', line: 3 },
    { name: 'empty wrapper around aria-hidden svg', body: '<div><svg aria-hidden="true"><path d="M0 0 L10 10"/></svg></div>', line: 3 },
    { name: 'non-aria-hidden svg missing companion node/detail', body: '<div class="am-dd-plot"><svg viewBox="0 0 100 40"><rect width="10" height="10"/></svg><p>Caption</p></div>', line: 3 },
    { name: 'svg with data-dd-node missing companion html', body: '<svg data-dd-node="a"><rect/></svg><p>Caption</p>', line: 3 },
    { name: 'svg with am-dd-node class missing companion html', body: '<svg class="am-dd-node"><rect/></svg><p>Caption</p>', line: 3 },
  ];

  for (const tc of cases) {
    const draft = ['## A Guard', '```diagram', tc.body, '```'].join('\n');
    assert.throws(
      () => renderDoc(draft),
      (err) => err instanceof RenderError && err.line === tc.line && Boolean(err.example),
      `${tc.name} should throw RenderError at line ${tc.line}`,
    );
  }
});

test('diagram: allows header tag, comments mentioning script, xmlns URLs, and valid svg companions', () => {
  const draft = [
    '## A Safe',
    '```diagram',
    '<div class="am-dd">',
    '  <!-- ignore <script> and <style> in comments -->',
    '  <header class="am-dd-head"><h3>Title</h3></header>',
    '  <div class="am-dd-plot"><svg viewBox="0 0 10 10" xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg></div>',
    '  <dl class="am-dd-details"><dt>Node</dt><dd>Selectable detail</dd></dl>',
    '</div>',
    '```',
  ].join('\n');

  assert.doesNotThrow(() => validateDiagramHtml('<!-- ignore <img src="x.svg"> --><div class="am-dd-node">A</div>'));

  const { html } = renderDoc(draft);
  assert.ok(html.includes('<header class="am-dd-head">'));
  assert.ok(html.includes('Selectable detail'));

  const tableDraft = [
    '## A Table Companion',
    '```diagram',
    '<svg viewBox="0 0 10 10"><rect width="5" height="5"/></svg>',
    '<table><tr><th>Item</th></tr><tr><td>Row</td></tr></table>',
    '```',
  ].join('\n');
  assert.ok(renderDoc(tableDraft).html.includes('<td>Row</td>'));

  const dataNodeDraft = [
    '## A Data Node Companion',
    '```diagram',
    '<svg viewBox="0 0 10 10"><rect width="5" height="5"/></svg>',
    '<div data-dd-node="a">Alpha</div>',
    '```',
  ].join('\n');
  assert.ok(renderDoc(dataNodeDraft).html.includes('Alpha'));
});

test('diagram: rejects :::diagram and :::diagram-design inside ask option previews', () => {
  for (const lang of ['diagram', 'diagram-design']) {
    const draft = [
      '## A Choice',
      '```ask',
      'Pick a layout?',
      '* Option A',
      `  :::${lang}`,
      '  <div class="am-dd-node">Node</div>',
      '  :::',
      '- Option B',
      '```',
    ].join('\n');

    assert.throws(
      () => renderDoc(draft),
      (err) => err instanceof RenderError && err.line === 5 && /ask/i.test(err.message),
      `${lang} inside ask preview should throw RenderError at line 5`,
    );
  }
});

test('diagram: am video rejects diagram and diagram-design fences', async () => {
  for (const lang of ['diagram', 'diagram-design']) {
    const draft = [
      '---',
      'title: Video Test',
      '---',
      '## Scene One',
      `\`\`\`${lang}`,
      '<div class="am-dd-node">Node</div>',
      '```',
      '> Narration line.',
    ].join('\n');

    await assert.rejects(
      () => renderVideo(draft),
      (err) => err instanceof RenderError && /page only/i.test(err.message),
      `renderVideo should reject ${lang}`,
    );
  }
});

test('diagram: lintDoc skips diagram and diagram-design blocks even in strict mode', () => {
  const prose = 'This sentence is utilized in order to facilitate a very long passive check that should be skipped entirely inside diagrams because diagrams are visual markup.';
  const draft = [
    '---',
    'style: strict',
    'lang: en',
    '---',
    '## A Lint',
    '```diagram',
    `<div class="am-dd-node">${prose}</div>`,
    '```',
    '```diagram-design',
    `<div class="am-dd-node">${prose}</div>`,
    '```',
  ].join('\n');

  assert.deepEqual(lintDoc(parseDoc(draft)), []);
  assert.deepEqual(renderDoc(draft).warnings, []);
});

test('diagram: steps-panel recognizes diagram and diagram-design as diagrams, not code blocks', () => {
  for (const lang of ['diagram', 'diagram-design']) {
    const draft = [
      '## A Steps',
      `\`\`\`${lang}`,
      '<div class="am-dd-node">Node</div>',
      '```',
      '```steps',
      'Node: Explains the node.',
      '```',
    ].join('\n');

    assert.throws(
      () => renderDoc(draft),
      (err) => err instanceof RenderError && err.component === 'steps' && /not linked yet/.test(err.message),
      `steps should treat ${lang} as an unlinked diagram`,
    );
  }
});

test('diagram: leaves RAW_LANGS html and svg untouched', () => {
  assert.deepEqual([...RAW_LANGS].sort(), ['html', 'svg']);
  const { html, stats } = renderDoc('## A Raw\n```html\n<host onclick="x()"><script>1</script></host>\n```\n```svg\n<svg><rect width="10" height="10"/></svg>\n```\n');
  assert.ok(html.includes('<host onclick="x()"><script>1</script></host>'));
  assert.ok(html.includes('<svg><rect width="10" height="10"/></svg>'));
  assert.equal(stats.htmlWarnings.length, 1);
});

test('render: ask option previews preserve monotonic unique uid() values across siblings and later components', () => {
  const draft = [
    '## A Choice',
    '```ask',
    'Pick a topology?',
    '* Linear',
    '  :::flow',
    '  A -> B',
    '  :::',
    '- Branch',
    '  :::flow',
    '  A -> C',
    '  :::',
    '```',
    '## B Follow-up',
    '```diagram',
    '<div class="am-dd-node" data-dd-node="end">End</div>',
    '```',
  ].join('\n');

  const { html } = renderDoc(draft);
  const askName = html.match(/<fieldset class="am-ask" data-ask="(am\d+)"/)?.[1];
  const previewIds = [...html.matchAll(/<div class="am-ask-preview">[\s\S]*?<marker id="(am\d+)-arrow"/g)].map((m) => m[1]);
  const diagramId = html.match(/<div class="am-dd" id="(am\d+)"/)?.[1];

  assert.equal(previewIds.length, 2);
  const all = [askName, ...previewIds, diagramId];
  assert.deepEqual(all, ['am1', 'am2', 'am3', 'am4']);
});

test('diagram css: pages with diagram include theme-mapped DD_CSS, interactive states, user-select, and print rules', () => {
  const draft = ['## A Styled', '```diagram', VALID_BODY, '```'].join('\n');
  const { html } = renderDoc(draft);
  assert.equal(hasDiagramDesign('<div class="am-dd" id="am1"></div>'), true);
  assert.equal(hasDiagramDesign('<div class="am-panel"></div>'), false);

  const styleBlock = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? '';
  assert.ok(styleBlock.includes('.am-dd'), 'rendered diagram page includes .am-dd styles');
  assert.ok(styleBlock.includes(DD_CSS.trim()), 'rendered diagram page embeds DD_CSS verbatim');

  for (const token of ['--paper', '--ink', '--accent', '--line', '--line-2', '--fill', '--font-sans', '--font-mono']) {
    assert.ok(DD_CSS.includes(`var(${token}`), `DD_CSS references ${token}`);
  }
  assert.match(DD_CSS, /\.am-dd-node\s*\{[^}]*user-select:\s*text;/, '.am-dd-node enables text selection');
  assert.match(DD_CSS, /\.am-dd-wires\s*\{[^}]*position:\s*absolute;[^}]*inset:\s*0;[^}]*pointer-events:\s*none;[^}]*z-index:\s*0;/);
  assert.match(DD_CSS, /\.am-dd-node\s*\{[^}]*z-index:\s*1;/);

  for (const selector of [
    '.am-dd', '.am-dd--wide', '.am-dd-head', '.am-dd-eyebrow', '.am-dd-sub', '.am-dd-subtitle',
    '.am-dd-toolbar', '.am-dd-filter', '.am-dd-tabs', '.am-dd-tab[aria-selected="true"]',
    '.am-dd-stage', '.am-dd-stage--coords', '.am-dd-wires', '.am-dd-plot',
    '.am-dd-zone', '.am-dd-node', '.am-dd-node--accent', '.am-dd-node--link',
    '.am-dd-node--muted', '.am-dd-node--dashed', '.am-dd-node--boundary',
    '.am-dd-node-tag', '.am-dd-node-title', '.am-dd-node-sub', '.am-dd-edge-label',
    '.am-dd-details', '.am-dd-detail', '.am-dd-cards', '.am-dd-card',
    '.am-dd-legend', '.am-dd-legend-item',
    '.am-dd-layers', '.am-dd-kanban', '.am-dd-matrix', '.am-dd-timeline',
    '.am-dd-quadrant', '.am-dd-bytes', '.am-dd-unit-grid', '.am-dd-bars',
    '.is-dimmed', '.is-filtered', '[data-dd-node][aria-pressed="true"]',
    '[data-dd-detail].is-selected', '.is-step-active', '.is-step-dim', '.am-dd-status',
  ]) {
    assert.ok(DD_CSS.includes(selector), `DD_CSS styles ${selector}`);
  }

  const printBlock = DD_CSS.match(/@media\s+print\s*\{([\s\S]*)\}\s*$/)?.[1] ?? '';
  assert.match(printBlock, /\[data-dd-ui\][\s\S]*display:\s*none\s*!important/);
  assert.match(printBlock, /\[data-dd-reset\][\s\S]*display:\s*none\s*!important/);
  assert.match(printBlock, /\.am-dd\s+\.is-dimmed[\s\S]*\.am-dd\s+\.is-step-dim[\s\S]*opacity:\s*1\s*!important/);
});

test('diagram css: pages without diagram omit DD_CSS and match default pageCss', () => {
  const plain = renderDoc('## A Plain\nJust text.\n```flow\nA -> B\n```\n').html;
  const styleBlock = plain.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? '';
  assert.doesNotMatch(styleBlock, /\.am-dd\b/);
  assert.equal(pageCss(), pageCss(undefined, { diagramDesign: false }));
  assert.ok(!pageCss(undefined, { diagramDesign: false }).includes('.am-dd'));
  assert.ok(pageCss(undefined, { diagramDesign: true }).includes('.am-dd'));
});

test('diagram css: diagram-design.css uses only defined type-scale tokens and no literal px font sizes', () => {
  const defined = new Set([...typeScaleCss().matchAll(/--(am-fs-(?:d-)?[\w-]+|am-ln-[\w-]+)\s*:/g)].map((m) => m[1]));
  const used = [...DD_CSS.matchAll(/var\(--(am-fs-(?:d-)?[\w-]+|am-ln-[\w-]+)/g)].map((m) => m[1]);
  assert.ok(used.length > 0, 'DD_CSS uses type-scale tokens');
  for (const name of used) assert.ok(defined.has(name), `--${name} must exist in typeScaleCss()`);

  const pxFonts = [...DD_CSS.matchAll(/\b(font|font-size)\s*:\s*([^;{}]*)/g)]
    .filter(([, , value]) => /\b[\d.]+px\b/.test(value))
    .map(([decl]) => decl.trim());
  assert.deepEqual(pxFonts, [], 'DD_CSS must not hard-code px font sizes');
});

test('diagram css: inline-assets bundles DD_CSS and export CHROME_CSS hides [data-dd-ui]', () => {
  const inlineAssetsSrc = readFileSync(new URL('../scripts/inline-assets.mjs', import.meta.url), 'utf8');
  assert.match(inlineAssetsSrc, /export const DD_CSS = \$\{JSON\.stringify\(read\('\.\.\/src\/themes\/diagram-design\.css'\)\)\};/);

  const exportSrc = readFileSync(new URL('../src/export.js', import.meta.url), 'utf8');
  const chromeCss = exportSrc.match(/const CHROME_CSS = `([\s\S]*?)`;/)?.[1] ?? '';
  assert.ok(chromeCss.includes('[data-dd-ui]'), 'CHROME_CSS hides [data-dd-ui]');
});

test('diagram scale: renderDoc keeps .am-dd-wires svg dimensions unchanged at scale 1.5', () => {
  const draft = [
    '## A Wires',
    '```diagram',
    '<div class="am-dd" data-dd-explore>',
    '  <div class="am-dd-stage am-dd-stage--coords">',
    '    <svg class="am-dd-wires" aria-hidden="true" viewBox="0 0 600 300" width="600" height="300"><path d="M0 0 L600 300"/></svg>',
    '    <div class="am-dd-node" data-dd-node="a">A</div>',
    '  </div>',
    '</div>',
    '```',
  ].join('\n');

  const { html } = renderDoc(draft, {}, {}, { scale: 1.5 });
  assert.match(html, /<svg class="am-dd-wires" aria-hidden="true" viewBox="0 0 600 300" width="600" height="300">/);
});

test('diagram runtime: page.js tracks .am-dd scroll cues, scales .am-dd-plot svg only, and excludes .am-dd from lightbox', () => {
  const makeSvg = (w, h) => {
    const attrs = new Map([['width', String(w)], ['height', String(h)]]);
    return {
      viewBox: { baseVal: { width: w, height: h } },
      setAttribute: (k, v) => attrs.set(k, v),
      getAttribute: (k) => attrs.get(k),
    };
  };
  const makeScroller = () => {
    const classes = new Set();
    return {
      scrollWidth: 800,
      clientWidth: 400,
      scrollLeft: 0,
      classList: {
        toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)),
        has: (name) => classes.has(name),
      },
      listeners: {},
      addEventListener(type, fn) { this.listeners[type] = fn; },
      prepended: [],
      prepend(el) { this.prepended.push(el); },
    };
  };

  const ddBox = makeScroller();
  const plotSvg = makeSvg(400, 200);
  const wiresSvg = makeSvg(600, 300);
  const listeners = {};
  const makeBtn = () => ({
    dataset: { min: '0.8', max: '1.5', step: '0.05' },
    hidden: true,
    attrs: new Map(),
    setAttribute(k, v) { this.attrs.set(k, v); },
    getAttribute(k) { return this.attrs.get(k) ?? null; },
    removeAttribute(k) { this.attrs.delete(k); },
    addEventListener(type, fn) { this[`on_${type}`] = fn; },
  });
  const scaleDown = makeBtn();
  const scaleUp = makeBtn();
  const queried = [];
  const rootProps = new Map();
  const document = {
    documentElement: {
      style: { setProperty: (k, v) => rootProps.set(k, v) },
      getAttribute: () => null,
      setAttribute: () => {},
      classList: { add: () => {} },
    },
    body: { style: {} },
    fonts: null,
    createElement: () => ({ setAttribute: () => {}, addEventListener: () => {} }),
    querySelector(sel) {
      if (sel === '[data-am="scale-down"]') return scaleDown;
      if (sel === '[data-am="scale-up"]') return scaleUp;
      return null;
    },
    querySelectorAll(sel) {
      queried.push(sel);
      if (sel === '.am-diagram:not(.am-lightbox-canvas), .am-dd, .am-code, .am-annot-scroll') return [ddBox];
      if (sel === '.am-diagram:not(.am-lightbox-canvas) > svg:is([role="img"], [role="group"]), .am-dd-plot > svg') return [plotSvg];
      return [];
    },
  };
  const pageJs = readFileSync(new URL('../src/runtime/page.js', import.meta.url), 'utf8');
  runInNewContext(pageJs, {
    document,
    window: { dispatchEvent: () => {}, addEventListener: () => {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    getComputedStyle: () => ({ getPropertyValue: () => '1', direction: 'ltr' }),
    Event: class Event { constructor(type) { this.type = type; } },
    addEventListener: (type, fn) => { listeners[type] = fn; },
  });

  assert.equal(ddBox.classList.has('am-more-right'), true, '.am-dd gets horizontal scroll fade cue');
  assert.ok(queried.includes('.am-diagram:not(.am-lightbox-canvas), .am-dd, .am-code, .am-annot-scroll'));
  assert.equal(queried.includes('.am-diagram:not(.am-lightbox-canvas)'), true, 'lightbox stays scoped to .am-diagram');
  assert.equal(ddBox.prepended.length, 0, '.am-dd does not receive a lightbox expand button');

  scaleUp.on_click();
  assert.equal(rootProps.get('--am-scale'), '1.05');
  assert.equal(plotSvg.getAttribute('width'), '420');
  assert.equal(plotSvg.getAttribute('height'), '210');
  assert.equal(wiresSvg.getAttribute('width'), '600');
  assert.equal(wiresSvg.getAttribute('height'), '300');
});
