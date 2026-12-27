import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { Writable } from 'node:stream';
import { renderDoc, RenderError, hasDiagramDesign } from '../src/render.js';
import * as assets from '../src/assets.js';
const { DD_CSS } = assets;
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
    { name: 'entity-encoded &quot; url() in style', body: '<div class="am-dd-node" style="background: url(&quot;https://example.com/a.png&quot;)">A</div>', line: 3 },
    { name: 'entity-encoded &apos; url() in style', body: '<div class="am-dd-node" style="background: url(&apos;https://example.com/a.png&apos;)">A</div>', line: 3 },
    { name: 'entity-encoded &lpar;/&rpar;/&sol; url() in style', body: '<div class="am-dd-node" style="background: url&lpar;https&colon;&sol;&sol;example.com/a.png&rpar;">A</div>', line: 3 },
    { name: 'entity-encoded uppercase &QUOT;/&SOL; url()', body: '<div class="am-dd-node" style="background: url(&QUOT;https&COLON;&SOL;&SOL;example.com/a.png&QUOT;)">A</div>', line: 3 },
    { name: 'entity-encoded https href', body: '<div class="am-dd-node"><a href="https&colon;&sol;&sol;example.com/docs">Docs</a></div>', line: 3 },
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
  assert.equal(hasDiagramDesign("<div class='am-dd' id='am1'></div>"), true);
  assert.equal(hasDiagramDesign('<div class="foo am-dd bar"></div>'), true);
  assert.equal(hasDiagramDesign("<div class='foo am-dd bar'></div>"), true);
  assert.equal(hasDiagramDesign('<div class="am-dd-node"></div>'), false);
  assert.equal(hasDiagramDesign("<div class='am-dd-node'></div>"), false);
  assert.equal(hasDiagramDesign('<div data-class="am-dd"></div>'), false);
  assert.equal(hasDiagramDesign('<div class="am-panel"></div>'), false);

  const singleQuoted = renderDoc(["## A Single", '```diagram', "<div class='am-dd'><div class='am-dd-node'>SQ</div></div>", '```'].join('\n')).html;
  assert.ok(singleQuoted.includes(DD_CSS.trim()), "single-quoted class='am-dd' embeds DD_CSS");
  assert.ok(singleQuoted.includes(assets.DD_JS), "single-quoted class='am-dd' embeds DD_JS");

  const unquotedWide = renderDoc(['## A Wide', '```diagram wide', '<div class=am-dd><div class="am-dd-node">UW</div></div>', '```'].join('\n')).html;
  assert.match(unquotedWide, /<div class="am-dd am-dd--wide" id="am1">/);
  assert.ok(unquotedWide.includes(DD_CSS.trim()), 'wide unquoted class=am-dd embeds DD_CSS');

  const unquotedPlain = renderDoc(['## A Unquoted', '```diagram', '<div class=am-dd><div class="am-dd-node">UP</div></div>', '```'].join('\n')).html;
  assert.match(unquotedPlain, /<div class="am-dd" id="am1">/);
  assert.ok(unquotedPlain.includes(DD_CSS.trim()), 'plain unquoted class=am-dd embeds DD_CSS');

  const rawNodeOnly = renderDoc('## A Raw Node\n```html\n<div class="am-dd-node">Not a diagram</div>\n```\n').html;
  const rawNodeStyle = rawNodeOnly.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? '';
  assert.doesNotMatch(rawNodeStyle, /\.am-dd\b/, 'raw class="am-dd-node" alone does not inject DD_CSS');
  assert.ok(!rawNodeOnly.includes(assets.DD_JS), 'raw class="am-dd-node" alone does not inject DD_JS');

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
  assert.match(printBlock, /\[data-dd-ui\]:not\(\.am-dd\)[\s\S]*display:\s*none\s*!important/);
  assert.doesNotMatch(printBlock, /(^|[^\w-])\[data-dd-ui\]\s*,/);
  assert.match(printBlock, /\[data-dd-reset\][\s\S]*display:\s*none\s*!important/);
  assert.match(printBlock, /\.am-dd,\s*\.am-dd-plot\s*\{[^}]*overflow:\s*visible\s*!important;[^}]*overflow-x:\s*visible\s*!important;/);
  assert.match(printBlock, /\.am-dd\s+\.is-dimmed[\s\S]*\.am-dd\s+\.is-step-dim\s*\{[^}]*opacity:\s*1\s*!important;[^}]*transition:\s*none\s*!important;/);

  assert.match(DD_CSS, /\.am-dd\.am-more-left,\s*\.am-dd\.am-more-right\s*\{\s*mask-image:\s*none;\s*\}/, 'DD_CSS defensively disables scroll fade mask on .am-dd');
  assert.match(
    DD_CSS,
    /\.am-dd-node--accent\s*\{[^}]*border-color:\s*var\(--line\);[^}]*border-inline-start:\s*3px solid var\(--accent\);[^}]*padding-inline-start:\s*10px;[^}]*background:\s*var\(--paper\);/,
    'idle .am-dd-node--accent uses left accent stripe on neutral --paper instead of --accent-bg',
  );
  assert.doesNotMatch(
    DD_CSS,
    /\.am-dd-node--accent\s*\{[^}]*background:\s*var\(--accent-bg\);/,
    'idle .am-dd-node--accent must not fill with --accent-bg',
  );

  assert.match(DD_CSS, /\.am-dd\s+\.is-active:not\(\.am-mark\),\s*\.am-dd\s+\[data-dd-node\]\[aria-pressed="true"\]:not\(\.am-mark\),\s*\.am-dd\s+\[data-dd-detail\]\.is-selected:not\(\.am-mark\),\s*\.am-dd\s+\.is-step-active:not\(\.am-mark\)\s*\{[^}]*border-color:\s*var\(--accent\);[^}]*background:\s*var\(--accent-bg\);[^}]*outline:\s*[^;]+;[^}]*outline-offset:\s*-2px;/);
  assert.match(
    DD_CSS,
    /\.am-dd\s+\[data-dd-node\]\[aria-pressed="true"\]:not\(\.am-mark\),\s*\.am-dd\s+\.is-step-active:not\(\.am-mark\)\s*\{[^}]*outline:\s*2px solid var\(--accent\);/,
    'pinned and step-active states get full var(--accent) outline',
  );
  const pinnedRuleIdx = DD_CSS.indexOf('.am-dd [data-dd-node][aria-pressed="true"]:not(.am-mark),\n.am-dd .is-step-active:not(.am-mark)');
  const focusRuleMatch = DD_CSS.match(/\[data-dd-node\]:focus-visible,\s*\.am-dd\s+\[data-dd-node\]:focus-visible,\s*\.am-dd\s+\[data-dd-node\]\[aria-pressed="true"\]:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent\);[^}]*outline-offset:\s*2px;/);
  assert.ok(pinnedRuleIdx > 0 && focusRuleMatch && focusRuleMatch.index > pinnedRuleIdx, '[data-dd-node]:focus-visible follows active/pinned rules with parity specificity and 2px offset');
  assert.match(DD_CSS, /\.am-dd\s+\.am-dd-wires\s+\.is-active\s*\{[^}]*--edge-color:\s*var\(--accent\);\s*outline:\s*none;/);
  assert.match(
    DD_CSS,
    /\.am-dd\s+\.am-dd-wires\s+\.is-step-active,\s*\.am-dd\s+\.am-dd-plot\s+svg\s+:is\(\.is-active,\s*\.is-step-active\)\s*\{\s*outline:\s*none;\s*\}/,
    'active and step-active SVG elements inside .am-dd-wires and .am-dd-plot clear outline',
  );
  assert.match(DD_CSS, /\.am-dd\s+\.am-dd-wires\s+:is\(:is\(path,\s*line,\s*polyline\)\.is-active,\s*g\.is-active\s+:is\(path,\s*line,\s*polyline\):not\(marker\s+\*\)\)\s*\{[^}]*stroke:\s*var\(--accent\)[^}]*stroke-width:\s*2/);
  assert.doesNotMatch(DD_CSS, /\.am-dd\s+\.am-dd-wires\s+:is\(\.is-active,/);
  assert.match(DD_CSS, /\.am-dd\s+\.am-dd-wires\s+:is\(g\.is-active polygon,\s*polygon\.is-active,\s*marker\.is-active\s+:is\(path,\s*polygon\)\)\s*\{[^}]*fill:\s*var\(--accent\)/);

  const markIdx = DD_CSS.indexOf('.am-dd.am-mark,');
  const tableMarkMatch = DD_CSS.match(/\.am-dd\s+table\.am-mark[^{]*\{\s*background:\s*none;\s*\}/);
  assert.ok(markIdx > 0 && tableMarkMatch && tableMarkMatch.index > markIdx, 'DD_CSS preserves table.am-mark { background: none; } after .am-dd .am-mark');

  assert.match(DD_CSS, /\.am-dd\.am-mark,\s*\.am-dd\s+\.am-mark,\s*\.am-dd\s+\.am-dd-node--accent\.am-mark\s*\{[^}]*border-inline-start:\s*3px solid var\(--mark\);[^}]*padding-inline-start:\s*10px;[^}]*background:\s*var\(--mark-bg\);[^}]*border-radius:\s*1px;/);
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

test('diagram css: inline-assets bundles DD_CSS and export hides [data-dd-ui]/[data-dd-reset], resets dimmed opacity, and unclips .am-dd', () => {
  const inlineAssetsSrc = readFileSync(new URL('../scripts/inline-assets.mjs', import.meta.url), 'utf8');
  assert.match(inlineAssetsSrc, /export const DD_CSS = \$\{JSON\.stringify\(read\('\.\.\/src\/themes\/diagram-design\.css'\)\)\};/);

  const exportSrc = readFileSync(new URL('../src/export.js', import.meta.url), 'utf8');
  const chromeCss = exportSrc.match(/const CHROME_CSS = `([\s\S]*?)`;/)?.[1] ?? '';
  assert.ok(chromeCss.includes('[data-dd-ui]:not(.am-dd)'), 'CHROME_CSS hides child [data-dd-ui] without hiding root .am-dd[data-dd-ui]');
  assert.ok(chromeCss.includes('[data-dd-reset]'), 'CHROME_CSS hides [data-dd-reset]');
  assert.match(chromeCss, /\.am-dd,\s*\.am-dd-plot\s*\{\s*overflow:\s*visible\s*!important;\s*overflow-x:\s*visible\s*!important;\s*\}/);
  assert.match(chromeCss, /\.am-more-left,\s*\.am-more-right\s*\{\s*mask-image:\s*none\s*!important;\s*\}/);
  assert.match(chromeCss, /\.am-dd\s+\.is-dimmed,\s*\.am-dd\s+\.is-step-dim\s*\{\s*opacity:\s*1\s*!important;\s*transition:\s*none\s*!important;\s*\}/);

  const exportMenuSrc = readFileSync(new URL('../src/runtime/export-menu.js', import.meta.url), 'utf8');
  const menuChrome = exportMenuSrc.match(/const CHROME = '([^']+)';/)?.[1] ?? '';
  assert.ok(menuChrome.includes('[data-dd-ui]:not(.am-dd)'), 'export-menu CHROME removes child [data-dd-ui] without removing root .am-dd[data-dd-ui]');
  assert.ok(menuChrome.includes('[data-dd-reset]'), 'export-menu CHROME removes [data-dd-reset]');
  assert.match(exportMenuSrc, /clone\.querySelectorAll\('[^']*\.am-dd,\s*\.am-dd-plot[^']*'\)/, 'export-menu resets both .am-dd and .am-dd-plot overflow');
  assert.match(exportMenuSrc, /scroller\.style\.setProperty\('mask-image',\s*'none',\s*'important'\)/, 'export-menu clears scroll-fade mask-image on scrollers');
  const inlineIdx = exportMenuSrc.indexOf('inlineStyle(srcNodes[i], dstNodes[i]);');
  const opacityIdx = exportMenuSrc.indexOf("dimmed.style.setProperty('opacity', '1', 'important');");
  assert.ok(inlineIdx > 0 && opacityIdx > inlineIdx, 'export-menu resets .is-dimmed / .is-step-dim opacity after inlineStyle');
  assert.match(exportMenuSrc, /hideComments\.textContent = '[^']*\[data-dd-ui\]:not\(\.am-dd\)[^']*\[data-dd-reset\][^']*';/);
});

test('diagram export: export-menu rasterize preserves root[data-dd-ui], drops child [data-dd-ui]/[data-dd-reset], clears dimming, and resets .am-dd/.am-dd-plot overflow', async () => {
  const h = createDdHarness();
  const makeStyle = (init = '') => {
    const props = new Map();
    const parse = (css) => {
      props.clear();
      for (const decl of String(css).split(';')) {
        const idx = decl.indexOf(':');
        if (idx < 0) continue;
        props.set(decl.slice(0, idx).trim(), decl.slice(idx + 1).trim());
      }
    };
    if (init) parse(init);
    return {
      get cssText() {
        return [...props.entries()].map(([k, v]) => `${k}:${v}`).join(';');
      },
      set cssText(v) { parse(v); },
      get maxHeight() { return props.get('max-height') ?? ''; },
      set maxHeight(v) { props.set('max-height', String(v)); },
      getPropertyValue: (k) => props.get(k) ?? '',
      setProperty: (k, v, prio) => props.set(k, prio ? `${v} !${prio}` : String(v)),
      removeProperty: (k) => props.delete(k),
    };
  };
  const decorateTree = (node) => {
    node.style = makeStyle();
    node.getBoundingClientRect = () => ({ width: 800, height: 400, left: 0, right: 800, top: 0, bottom: 400 });
    node.scrollWidth = 800;
    node.scrollHeight = 400;
    node.cloneNode = (deep) => {
      const copy = h.makeEl(node.localName, {});
      if (node.getAttribute('class')) copy.setAttribute('class', node.getAttribute('class'));
      for (const k of ['data-dd-ui', 'data-dd-tabs', 'data-dd-reset', 'data-dd-node', 'id']) {
        if (node.hasAttribute(k)) copy.setAttribute(k, node.getAttribute(k));
      }
      if (node.textContent && node.children.length === 0) copy.textContent = node.textContent;
      if (deep) copy.append(...node.children.map((c) => c.cloneNode(true)));
      decorateTree(copy);
      return copy;
    };
    for (const c of node.children) decorateTree(c);
    return node;
  };

  const exportBtn = h.makeEl('button', { type: 'button', 'data-am': 'export', text: 'Export' });
  const copyItem = h.makeEl('button', { type: 'button', 'data-export': 'copy', 'aria-describedby': 'exp-copy-note' });
  const downloadItem = h.makeEl('button', { type: 'button', 'data-export': 'download', 'aria-describedby': 'exp-dl-note' });
  const pdfItem = h.makeEl('button', { type: 'button', 'data-export': 'pdf', 'aria-describedby': 'exp-pdf-note' });
  const menu = h.makeEl('div', { id: 'am-export', 'data-working': 'Working', 'data-copied': 'Copied', 'data-saved': 'Saved', 'data-failed': 'Failed' }, [
    copyItem, downloadItem, pdfItem,
    h.makeEl('span', { id: 'exp-copy-note' }),
    h.makeEl('span', { id: 'exp-dl-note' }),
    h.makeEl('span', { id: 'exp-pdf-note' }),
  ]);

  const ddChildUi = h.makeEl('div', { class: 'am-dd-toolbar', 'data-dd-ui': '', id: 'dd-child-ui' }, [
    h.makeEl('button', { type: 'button', 'data-dd-reset': '', id: 'dd-reset-inside', text: 'Reset' }),
  ]);
  const ddResetOutside = h.makeEl('button', { type: 'button', 'data-dd-reset': '', id: 'dd-reset-outside', text: 'Reset all' });
  const dimmedNode = h.makeEl('div', { class: 'am-dd-node is-dimmed', id: 'dim-node', text: 'Node' });
  const dimmedStep = h.makeEl('div', { class: 'am-dd-node is-step-dim', id: 'dim-step', text: 'Step' });
  const plotBox = h.makeEl('div', { class: 'am-dd-plot', id: 'dd-plot' }, [h.makeEl('svg', {})]);
  const ddRoot = h.makeEl('div', { class: 'am-dd', 'data-dd-tabs': '', 'data-dd-ui': '', id: 'dd-root' }, [
    ddChildUi, ddResetOutside, dimmedNode, dimmedStep, plotBox,
  ]);
  const main = h.makeEl('main', { class: 'am-doc' }, [ddRoot]);
  const head = h.makeEl('head');
  h.body.append(exportBtn, menu, main);
  decorateTree(main);
  decorateTree(exportBtn);
  decorateTree(menu);
  h.doc.head = head;
  h.doc.styleSheets = [];
  h.doc.fonts = { ready: Promise.resolve() };
  h.doc.getElementById = (id) => h.body.querySelector(`#${id}`);
  const origCreate = h.doc.createElement;
  h.doc.createElement = (tag) => {
    const el = origCreate(tag);
    decorateTree(el);
    if (tag === 'canvas') {
      el.getContext = () => ({ drawImage() {} });
      el.toBlob = (cb) => cb({ size: 16, type: 'image/png' });
    }
    return el;
  };
  h.doc.createElementNS = (_ns, tag) => decorateTree(origCreate(tag));

  let capturedSvg = null;
  let clipboardItems = null;
  let hideCssDuringMeasure = '';
  const exportErrors = [];
  const origMainRect = main.getBoundingClientRect;
  main.getBoundingClientRect = () => {
    hideCssDuringMeasure = head.children.map((s) => s.textContent).join('\n');
    return origMainRect();
  };

  const exportMenuCode = readFileSync(new URL('../src/runtime/export-menu.js', import.meta.url), 'utf8');
  runInNewContext(exportMenuCode, {
    window: {
      ...h.win,
      isSecureContext: true,
      devicePixelRatio: 1,
      scrollX: 0,
      scrollY: 0,
      scrollTo() {},
      dispatchEvent() {},
    },
    document: h.doc,
    navigator: {
      userAgent: 'Mozilla/5.0 Chrome/120.0.0.0',
      clipboard: {
        write: async (items) => {
          await items[0].map['image/png'];
          clipboardItems = items;
        },
      },
    },
    HTMLElement: { prototype: {} },
    XMLSerializer: class {
      serializeToString(svg) { capturedSvg = svg; return '<svg/>'; }
    },
    Image: class {
      set src(_v) { queueMicrotask(() => this.onload?.()); }
    },
    ClipboardItem: class {
      constructor(map) { this.map = map; }
    },
    Event: class { constructor(t) { this.type = t; } },
    getComputedStyle: (el) => {
      const vals = {
        color: 'rgb(0, 0, 0)',
        'font-family': 'sans-serif',
        'font-size': '16px',
        'line-height': '24px',
        'background-color': 'rgb(255, 255, 255)',
        'background-image': 'none',
        direction: 'ltr',
        content: 'none',
        opacity: el.classList.contains('is-dimmed') || el.classList.contains('is-step-dim') ? '0.28' : '1',
        'overflow-x': el.classList.contains('am-dd') || el.classList.contains('am-dd-plot') ? 'auto' : 'visible',
        height: el.classList.contains('am-dd') || el.classList.contains('am-dd-plot') ? '240px' : 'auto',
        'max-height': 'none',
      };
      const keys = Object.keys(vals);
      return Object.assign([...keys], {
        getPropertyValue: (k) => vals[k] ?? '',
      });
    },
    requestAnimationFrame: (fn) => fn(0),
    setTimeout,
    clearTimeout,
    console: { ...console, error: (...args) => exportErrors.push(args.map((a) => (a?.stack ?? String(a))).join(' ')) },
  });

  copyItem.dispatchEvent({ type: 'click' });
  for (let i = 0; i < 50 && (!clipboardItems || !capturedSvg) && !exportErrors.length; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.deepEqual(exportErrors, [], 'export-menu rasterize should not throw');
  assert.ok(capturedSvg, 'export-menu buildSvg produced SVG root');
  assert.ok(clipboardItems?.length === 1, 'clipboard write received PNG item');
  assert.match(hideCssDuringMeasure, /\[data-dd-ui\]:not\(\.am-dd\)/, 'hideComments leaves root[data-dd-ui] visible during measurement');

  const cloneMain = capturedSvg.querySelector('main');
  assert.ok(cloneMain.querySelector('#dd-root'), 'root .am-dd[data-dd-ui] stays in exported SVG');
  assert.equal(cloneMain.querySelector('#dd-child-ui'), null, 'child [data-dd-ui] is removed from exported SVG');
  assert.equal(cloneMain.querySelector('#dd-reset-outside'), null, '[data-dd-reset] is removed from exported SVG');
  assert.equal(cloneMain.querySelector('#dim-node').style.getPropertyValue('opacity'), '1 !important');
  assert.equal(cloneMain.querySelector('#dim-step').style.getPropertyValue('opacity'), '1 !important');
  assert.equal(cloneMain.querySelector('#dd-root').style.getPropertyValue('overflow'), 'visible !important');
  assert.equal(cloneMain.querySelector('#dd-root').style.getPropertyValue('mask-image'), 'none !important');
  assert.equal(cloneMain.querySelector('#dd-plot').style.getPropertyValue('overflow'), 'visible !important');
  assert.equal(cloneMain.querySelector('#dd-plot').style.getPropertyValue('mask-image'), 'none !important');
  assert.equal(cloneMain.querySelector('#dd-plot').style.getPropertyValue('height'), 'auto !important');
  assert.equal(cloneMain.querySelector('#dd-plot').style.getPropertyValue('max-height'), 'none !important');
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

test('diagram runtime: page.js tracks .am-dd-plot scroll cues (not .am-dd), scales .am-dd-plot svg only, and excludes .am-dd from lightbox', () => {
  const makeSvg = (w, h, { parentClass, className = '', role = null } = {}) => {
    const attrs = new Map([['width', String(w)], ['height', String(h)]]);
    if (role) attrs.set('role', role);
    return {
      parentClass,
      className,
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
  const ddPlotBox = makeScroller();
  const plotSvg = makeSvg(400, 200, { parentClass: 'am-dd-plot' });
  const wiresSvg = makeSvg(600, 300, { parentClass: 'am-dd-stage', className: 'am-dd-wires' });
  const diagramSvg = makeSvg(300, 150, { parentClass: 'am-diagram', role: 'img' });
  const svgs = [plotSvg, wiresSvg, diagramSvg];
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
  const matchesSvg = (svg, part) => {
    if (part === '.am-dd-plot > svg') return svg.parentClass === 'am-dd-plot';
    if (part === '.am-diagram:not(.am-lightbox-canvas) > svg:is([role="img"], [role="group"])') {
      return svg.parentClass === 'am-diagram' && ['img', 'group'].includes(svg.getAttribute('role'));
    }
    if (part === '.am-dd-wires') return svg.className.split(/\s+/).includes('am-dd-wires');
    if (part === '.am-dd svg' || part === '.am-dd-stage > svg') return svg.parentClass === 'am-dd-stage';
    return false;
  };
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
      const parts = splitTopLevelSelectors(sel);
      if (parts.includes('.am-dd-plot') || parts.includes('.am-dd')) {
        const hits = [];
        if (parts.includes('.am-dd')) hits.push(ddBox);
        if (parts.includes('.am-dd-plot')) hits.push(ddPlotBox);
        return hits;
      }
      const hits = svgs.filter((svg) => parts.some((p) => matchesSvg(svg, p)));
      return hits;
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

  assert.equal(ddPlotBox.classList.has('am-more-right'), true, '.am-dd-plot gets horizontal scroll fade cue');
  assert.equal(ddBox.classList.has('am-more-right'), false, '.am-dd does not get horizontal scroll fade cue');
  assert.equal(ddBox.classList.has('am-more-left'), false, '.am-dd does not get left horizontal scroll fade cue');
  assert.ok(queried.includes('.am-diagram:not(.am-lightbox-canvas), .am-dd-plot, .am-code, .am-annot-scroll'));
  assert.equal(queried.some((q) => splitTopLevelSelectors(q).includes('.am-dd')), false, 'scroll cues must not target .am-dd');
  assert.equal(queried.includes('.am-diagram:not(.am-lightbox-canvas)'), true, 'lightbox stays scoped to .am-diagram');
  assert.equal(ddBox.prepended.length, 0, '.am-dd does not receive a lightbox expand button');
  assert.equal(ddPlotBox.prepended.length, 0, '.am-dd-plot does not receive a lightbox expand button');

  scaleUp.on_click();
  assert.equal(rootProps.get('--am-scale'), '1.05');
  assert.equal(diagramSvg.getAttribute('width'), '315');
  assert.equal(diagramSvg.getAttribute('height'), '158');
  assert.equal(plotSvg.getAttribute('width'), '420');
  assert.equal(plotSvg.getAttribute('height'), '210');
  assert.equal(wiresSvg.getAttribute('width'), '600');
  assert.equal(wiresSvg.getAttribute('height'), '300');
});

function createDdHarness({ reducedMotion = false, direction = 'ltr', selectionText = '', remarkOn = false } = {}) {
  const matchSimple = (el, sel) => matchesSelector(el, sel);

  let doc;
  const makeEl = (tag, attrs = {}, children = []) => {
    const attrMap = new Map();
    const classes = new Set();
    const listeners = new Map();
    let textContent = '';
    const toAttr = (prop) => `data-${String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
    const el = {
      tagName: tag.toUpperCase(),
      get localName() { return el.tagName.toLowerCase(); },
      parentElement: null,
      children: [],
      get firstChild() { return el.children[0] ?? null; },
      checked: false,
      defaultChecked: undefined,
      disabled: false,
      value: '',
      tabIndex: -1,
      type: '',
      focused: false,
      offsetWidth: 120,
      offsetHeight: 48,
      style: {},
      get className() { return [...classes].join(' '); },
      set className(v) { el.setAttribute('class', v); },
      get hidden() { return attrMap.has('hidden'); },
      set hidden(v) {
        if (v) attrMap.set('hidden', '');
        else attrMap.delete('hidden');
      },
      dataset: new Proxy({}, {
        get: (_, prop) => attrMap.get(toAttr(prop)),
        set: (_, prop, v) => { attrMap.set(toAttr(prop), String(v)); return true; },
        deleteProperty: (_, prop) => { attrMap.delete(toAttr(prop)); return true; },
      }),
      get textContent() {
        return textContent || el.children.map((c) => c.textContent).join('');
      },
      set textContent(v) {
        textContent = String(v);
        if (el.children.length && textContent === '') el.children.length = 0;
      },
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        toggle: (n, force) => {
          const on = force === undefined ? !classes.has(n) : Boolean(force);
          if (on) classes.add(n);
          else classes.delete(n);
          return on;
        },
        contains: (n) => classes.has(n),
      },
      hasAttribute: (k) => attrMap.has(k),
      getAttribute: (k) => (attrMap.has(k) ? attrMap.get(k) : null),
      setAttribute: (k, v) => {
        const s = String(v);
        if (k === 'hidden') { attrMap.set('hidden', ''); return; }
        if (k === 'class') { classes.clear(); s.split(/\s+/).filter(Boolean).forEach((c) => classes.add(c)); }
        if (k === 'type') el.type = s;
        if (k === 'value') el.value = s;
        attrMap.set(k, s);
      },
      removeAttribute: (k) => {
        attrMap.delete(k);
      },
      append(...nodes) {
        for (const n of nodes) {
          if (typeof n === 'string') { textContent += n; continue; }
          n.parentElement = el;
          el.children.push(n);
        }
      },
      prepend(...nodes) {
        for (const n of [...nodes].reverse()) {
          if (typeof n === 'string') continue;
          n.parentElement = el;
          el.children.unshift(n);
        }
      },
      replaceChildren(...nodes) {
        el.children.length = 0;
        textContent = '';
        el.append(...nodes);
      },
      after(...nodes) {
        if (!el.parentElement) return;
        const siblings = el.parentElement.children;
        const idx = siblings.indexOf(el);
        for (let i = 0; i < nodes.length; i++) {
          const n = nodes[i];
          if (typeof n === 'string') continue;
          n.parentElement = el.parentElement;
          siblings.splice(idx + 1 + i, 0, n);
        }
      },
      before(...nodes) {
        if (!el.parentElement) return;
        const siblings = el.parentElement.children;
        const idx = siblings.indexOf(el);
        for (let i = 0; i < nodes.length; i++) {
          const n = nodes[i];
          if (typeof n === 'string') continue;
          n.parentElement = el.parentElement;
          siblings.splice(idx + i, 0, n);
        }
      },
      insertAdjacentElement(pos, node) {
        if (pos === 'afterend' && el.parentElement) {
          const siblings = el.parentElement.children;
          const idx = siblings.indexOf(el);
          node.parentElement = el.parentElement;
          siblings.splice(idx + 1, 0, node);
        }
        return node;
      },
      remove() {
        if (!el.parentElement) return;
        const siblings = el.parentElement.children;
        const idx = siblings.indexOf(el);
        if (idx >= 0) siblings.splice(idx, 1);
        el.parentElement = null;
      },
      getBoundingClientRect: () => ({ left: 16, right: 136, top: 20, bottom: 68, width: 120, height: 48 }),
      contains(target) {
        let cur = target;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      matches: (sel) => matchSimple(el, sel),
      closest(sel) {
        let cur = el;
        while (cur) {
          if (cur.matches(sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = (node) => {
          for (const child of node.children) {
            if (matchSimple(child, sel)) out.push(child);
            walk(child);
          }
        };
        walk(el);
        return out;
      },
      querySelector: (sel) => el.querySelectorAll(sel)[0] ?? null,
      addEventListener(type, fn, opts) {
        const list = listeners.get(type) ?? [];
        const capture = opts === true || Boolean(opts?.capture);
        const entry = { fn, capture, signal: opts?.signal };
        if (opts?.signal) {
          opts.signal.addEventListener('abort', () => {
            const arr = listeners.get(type);
            if (arr) listeners.set(type, arr.filter((x) => x !== entry));
          }, { once: true });
        }
        list.push(entry);
        listeners.set(type, list);
      },
      removeEventListener(type, fn, opts) {
        const arr = listeners.get(type);
        const capture = opts === true || Boolean(opts?.capture);
        if (arr) listeners.set(type, arr.filter((x) => x.fn !== fn || x.capture !== capture));
      },
      dispatchEvent(rawEv) {
        const ev = {
          bubbles: true,
          defaultPrevented: false,
          preventDefault() { this.defaultPrevented = true; },
          stopPropagation() { this._stopped = true; },
          ...rawEv,
          target: rawEv.target ?? el,
        };
        const path = [];
        let cur = el;
        while (cur) {
          path.push(cur);
          cur = cur.parentElement ?? (cur === doc.body ? doc : null);
        }
        for (let i = path.length - 1; i >= 0; i--) {
          ev.currentTarget = path[i];
          for (const entry of [...(path[i]._listeners?.get(ev.type) ?? [])]) {
            if (entry.capture && !entry.signal?.aborted) entry.fn(ev);
          }
          if (ev._stopped) return ev;
        }
        for (let i = 0; i < path.length; i++) {
          ev.currentTarget = path[i];
          for (const entry of [...(path[i]._listeners?.get(ev.type) ?? [])]) {
            if (!entry.capture && !entry.signal?.aborted) entry.fn(ev);
          }
          if (!ev.bubbles || ev._stopped) break;
        }
        return ev;
      },
      focus() {
        doc.activeElement = el;
        el.focused = true;
        el.dispatchEvent({ type: 'focus', bubbles: false });
      },
      blur() {
        if (doc.activeElement === el) doc.activeElement = body;
        el.focused = false;
        el.dispatchEvent({ type: 'blur', bubbles: false });
      },
      _listeners: listeners,
    };
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'text') el.textContent = v;
      else if (k === 'hidden') { if (v) attrMap.set('hidden', ''); }
      else if (k === 'checked') { el.checked = Boolean(v); el.defaultChecked = Boolean(v); }
      else if (k === 'disabled') el.disabled = Boolean(v);
      else el.setAttribute(k, v);
    }
    el.append(...children);
    return el;
  };

  const docEl = makeEl('html');
  const body = makeEl('body');
  const remarkBtn = makeEl('button', {
    class: remarkOn ? 'am-btn--remark is-on' : 'am-btn--remark',
    'data-am': 'remark',
    'data-ui': JSON.stringify({
      button: 'Remark',
      need: 'Pick a kind',
      hint: 'Add a note',
      save: 'Save',
      remove: 'Remove',
      clear: 'Clear',
      clearConfirm: 'Clear {n}?',
      section: 'Remarks',
      kinds: { suggestion: 'Suggestion', keep: 'Keep', question: 'Question', concern: 'Concern' },
    }),
  });
  body.append(remarkBtn);
  const docListeners = new Map();
  doc = {
    documentElement: docEl,
    body,
    activeElement: body,
    _listeners: docListeners,
    createElement: (tag) => makeEl(tag),
    createTreeWalker(rootEl) {
      const nodes = [];
      const walk = (n) => {
        if (n.children.length === 0 && n.textContent) {
          nodes.push({ nodeType: 3, data: n.textContent, parentElement: n });
          return;
        }
        for (const c of n.children) walk(c);
      };
      walk(rootEl);
      let idx = 0;
      return { nextNode: () => nodes[idx++] ?? null };
    },
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    querySelector: (sel) => body.querySelector(sel),
    addEventListener(type, fn, opts) {
      const list = docListeners.get(type) ?? [];
      const capture = opts === true || Boolean(opts?.capture);
      list.push({ fn, capture, signal: opts?.signal });
      docListeners.set(type, list);
    },
    removeEventListener(type, fn, opts) {
      const list = docListeners.get(type);
      const capture = opts === true || Boolean(opts?.capture);
      if (list) docListeners.set(type, list.filter((x) => x.fn !== fn || x.capture !== capture));
    },
    dispatchEvent(rawEv) {
      const ev = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...rawEv, target: rawEv.target ?? body };
      for (const entry of [...(docListeners.get(ev.type) ?? [])]) {
        if (entry.capture && !entry.signal?.aborted) entry.fn(ev);
      }
      for (const entry of [...(docListeners.get(ev.type) ?? [])]) {
        if (!entry.capture && !entry.signal?.aborted) entry.fn(ev);
      }
      return ev;
    },
  };

  let nextTimer = 1;
  const intervals = new Map();
  const timeouts = new Map();
  const state = { selectionText, remarkOn, reducedMotion, direction };
  const setRemark = (on) => {
    state.remarkOn = on;
    remarkBtn.classList.toggle('is-on', on);
  };
  const win = {
    document: doc,
    innerWidth: 1024,
    innerHeight: 768,
    scrollX: 0,
    scrollY: 0,
    getSelection: () => ({
      isCollapsed: !state.selectionText,
      toString: () => state.selectionText,
    }),
    matchMedia: (q) => ({ matches: q.includes('prefers-reduced-motion') ? state.reducedMotion : false }),
    getComputedStyle: () => ({ direction: state.direction, display: 'block' }),
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const run = (code) => {
    runInNewContext(code, {
      window: win,
      document: doc,
      location: { pathname: '/test-diagram' },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      NodeFilter: { SHOW_TEXT: 4 },
      Event: class Event { constructor(type) { this.type = type; } },
      getComputedStyle: win.getComputedStyle,
      setTimeout: (fn) => { const id = nextTimer++; timeouts.set(id, fn); return id; },
      clearTimeout: (id) => { timeouts.delete(id); },
      setInterval: (fn) => { const id = nextTimer++; intervals.set(id, fn); return id; },
      clearInterval: (id) => { intervals.delete(id); },
    });
  };
  const tickIntervals = () => {
    for (const fn of [...intervals.values()]) fn();
  };

  return { makeEl, body, doc, win, state, setRemark, run, intervals, timeouts, tickIntervals, remarkBtn };
}

test('diagram runtime: rendered diagram page includes DD_JS and pins its hash in CSP; non-diagram omits DD_JS', () => {
  assert.equal(typeof assets.DD_JS, 'string');
  assert.ok(assets.DD_JS.length > 0, 'DD_JS is exported and non-empty');
  assert.doesNotMatch(assets.DD_JS, /\bglobalThis\b/, 'DD_JS uses window/document/timers directly for mount scope isolation');
  assert.doesNotMatch(assets.DD_JS, /<\/script/i, 'DD_JS never embeds a closing script tag');

  const inlineAssetsSrc = readFileSync(new URL('../scripts/inline-assets.mjs', import.meta.url), 'utf8');
  assert.match(inlineAssetsSrc, /export const DD_JS = \$\{JSON\.stringify\(read\('\.\.\/src\/runtime\/diagram-design\.js'\)\)\};/);

  const { html } = renderDoc(['## A Diagram', '```diagram', VALID_BODY, '```'].join('\n'));
  const script = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)?.[1] ?? '';
  assert.ok(script.includes(assets.DD_JS), 'diagram page embeds DD_JS');

  const policy = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)">/)?.[1] ?? '';
  const digest = `'sha256-${createHash('sha256').update(script, 'utf8').digest('base64')}'`;
  assert.ok(policy.includes(digest), 'CSP meta pins exact inline script hash including DD_JS');

  const plain = renderDoc('## A Plain\nJust prose.\n').html;
  const plainScript = plain.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)?.[1] ?? '';
  assert.ok(!plainScript.includes(assets.DD_JS), 'non-diagram page omits DD_JS');
});

test('diagram runtime: explore mode handles filters, hover/focus preview, click pinning, selection/remark guards, and reset', () => {
  const h = createDdHarness();
  const status = h.makeEl('p', { class: 'am-dd-status', 'data-dd-status': '', text: 'Select a node' });
  const syncCb = h.makeEl('input', { type: 'checkbox', 'data-dd-filter': 'sync', checked: true });
  const asyncCb = h.makeEl('input', { type: 'checkbox', 'data-dd-filter': 'async', checked: true });
  const resetBtn = h.makeEl('button', { type: 'button', 'data-dd-reset': '', text: 'Reset' });
  const uiBar = h.makeEl('div', { class: 'am-dd-toolbar', 'data-dd-ui': '', hidden: true }, [syncCb, asyncCb, resetBtn]);

  const edgeSync = h.makeEl('path', { 'data-dd-from': 'gw', 'data-dd-to': 'api', 'data-dd-kind': 'sync' });
  const edgeAsync = h.makeEl('path', { 'data-dd-from': 'api', 'data-dd-to': 'q', 'data-dd-kind': 'async' });
  const labelAsync = h.makeEl('span', { class: 'am-dd-edge-label', 'data-dd-from': 'api', 'data-dd-to': 'q', 'data-dd-kind': 'async', text: 'async' });
  const nodeGw = h.makeEl('div', { class: 'am-dd-node', 'data-dd-node': 'gw', tabindex: '0' }, [h.makeEl('span', { class: 'am-dd-node-title', text: 'Gateway' })]);
  const nodeApi = h.makeEl('div', { class: 'am-dd-node', 'data-dd-node': 'api', tabindex: '0' }, [h.makeEl('span', { class: 'am-dd-node-title', text: 'API' })]);
  const nodeQ = h.makeEl('div', { class: 'am-dd-node', 'data-dd-node': 'q', tabindex: '0' }, [h.makeEl('span', { class: 'am-dd-node-title', text: 'Queue' })]);
  const stage = h.makeEl('div', { class: 'am-dd-stage' }, [edgeSync, edgeAsync, labelAsync, nodeGw, nodeApi, nodeQ]);

  const detailGw = h.makeEl('div', { class: 'am-dd-detail', 'data-dd-detail': 'gw', text: 'TLS edge' });
  const detailApi = h.makeEl('div', { class: 'am-dd-detail', 'data-dd-detail': 'api', text: 'Router' });
  const detailQ = h.makeEl('div', { class: 'am-dd-detail', 'data-dd-detail': 'q', text: 'Worker queue' });
  const root = h.makeEl('div', { class: 'am-dd', 'data-dd-explore': '' }, [uiBar, status, stage, detailGw, detailApi, detailQ]);
  h.body.append(root);

  h.run(assets.DD_JS);

  assert.equal(uiBar.hidden, false, '[data-dd-ui] is unhidden on load');

  // Filter hides matching [data-dd-kind] elements.
  asyncCb.checked = false;
  asyncCb.dispatchEvent({ type: 'change' });
  assert.equal(edgeAsync.classList.contains('is-filtered'), true);
  assert.equal(labelAsync.classList.contains('is-filtered'), true);
  assert.equal(edgeSync.classList.contains('is-filtered'), false);

  // Touch pointerenter is ignored; mouse pointerenter previews connected nodes/edges.
  nodeGw.dispatchEvent({ type: 'pointerenter', pointerType: 'touch' });
  assert.equal(nodeQ.classList.contains('is-dimmed'), false);
  nodeGw.dispatchEvent({ type: 'pointerenter', pointerType: 'mouse' });
  assert.equal(nodeGw.classList.contains('is-dimmed'), false);
  assert.equal(nodeApi.classList.contains('is-dimmed'), false);
  assert.equal(nodeQ.classList.contains('is-dimmed'), true);
  assert.equal(edgeSync.classList.contains('is-active'), true);
  assert.equal(detailGw.classList.contains('is-selected'), true);
  assert.equal(detailQ.classList.contains('is-dimmed'), true);
  assert.match(status.textContent, /Gateway/);
  nodeGw.dispatchEvent({ type: 'pointerleave', pointerType: 'mouse' });
  assert.equal(nodeQ.classList.contains('is-dimmed'), false);
  assert.equal(status.textContent, 'Select a node');

  // Keyboard focus previews, blur clears.
  nodeApi.focus();
  assert.equal(detailApi.classList.contains('is-selected'), true);
  assert.equal(nodeQ.classList.contains('is-dimmed'), true, 'filtered async edge does not pull Queue into API neighbors');
  nodeApi.blur();
  assert.equal(detailApi.classList.contains('is-selected'), false);

  // Non-collapsed text selection and Remark mode block click pinning.
  h.state.selectionText = 'Gateway';
  nodeGw.dispatchEvent({ type: 'click' });
  assert.equal(nodeGw.getAttribute('aria-pressed'), 'false');
  h.state.selectionText = '';
  h.setRemark(true);
  nodeGw.dispatchEvent({ type: 'click' });
  assert.equal(nodeGw.getAttribute('aria-pressed'), 'false');
  h.setRemark(false);

  // Click pins node; blank click resets; Enter pins; Escape resets.
  nodeGw.dispatchEvent({ type: 'click' });
  assert.equal(nodeGw.getAttribute('aria-pressed'), 'true');
  assert.equal(detailGw.classList.contains('is-selected'), true);
  assert.match(status.textContent, /Gateway.*pinned/i);
  stage.dispatchEvent({ type: 'click' });
  assert.equal(nodeGw.getAttribute('aria-pressed'), 'false');
  assert.equal(status.textContent, 'Select a node');

  const enterEv = nodeApi.dispatchEvent({ type: 'keydown', key: 'Enter' });
  assert.equal(enterEv.defaultPrevented, true);
  assert.equal(nodeApi.getAttribute('aria-pressed'), 'true');
  h.doc.dispatchEvent({ type: 'keydown', key: 'Escape', target: h.body });
  assert.equal(nodeApi.getAttribute('aria-pressed'), 'false');

  // Space pins; reset button clears selection and restores filter checkboxes.
  const spaceEv = nodeGw.dispatchEvent({ type: 'keydown', key: ' ' });
  assert.equal(spaceEv.defaultPrevented, true);
  assert.equal(nodeGw.getAttribute('aria-pressed'), 'true');
  resetBtn.dispatchEvent({ type: 'click' });
  assert.equal(nodeGw.getAttribute('aria-pressed'), 'false');
  assert.equal(asyncCb.checked, true);
  assert.equal(edgeAsync.classList.contains('is-filtered'), false);
});

test('diagram runtime: steps mode keeps all visible on load, navigates, clears play interval, and honors reduced motion', () => {
  const h = createDdHarness({ reducedMotion: false });
  const prevBtn = h.makeEl('button', { type: 'button', 'data-dd-step-action': 'prev', text: 'Prev' });
  const nextBtn = h.makeEl('button', { type: 'button', 'data-dd-step-action': 'next', text: 'Next' });
  const playBtn = h.makeEl('button', { type: 'button', 'data-dd-step-action': 'play', text: 'Play' });
  const resetBtn = h.makeEl('button', { type: 'button', 'data-dd-step-action': 'reset', text: 'Reset' });
  const status = h.makeEl('span', { 'data-dd-step-status': '', text: 'All steps' });
  const note = h.makeEl('div', { 'data-dd-step-note': '', hidden: true });
  const ui = h.makeEl('div', { 'data-dd-ui': '', hidden: true }, [prevBtn, nextBtn, playBtn, resetBtn, status]);
  const s1 = h.makeEl('div', { class: 'am-dd-node', 'data-dd-step': '1', 'data-dd-note': 'First hop', text: 'One' });
  const s2 = h.makeEl('div', { class: 'am-dd-node', 'data-dd-step': '2', 'data-dd-note': 'Second hop', text: 'Two' });
  const root = h.makeEl('div', { class: 'am-dd', 'data-dd-steps': '' }, [ui, s1, s2, note]);
  h.body.append(root);

  h.run(assets.DD_JS);

  assert.equal(ui.hidden, false);
  assert.equal(s1.classList.contains('is-step-dim'), false, 'all steps start visible');
  assert.equal(s2.classList.contains('is-step-dim'), false, 'all steps start visible');
  assert.equal(status.textContent, 'All steps');

  nextBtn.dispatchEvent({ type: 'click' });
  assert.equal(s1.classList.contains('is-step-active'), true);
  assert.equal(s2.classList.contains('is-step-dim'), true);
  assert.equal(note.textContent, 'First hop');
  assert.equal(note.hidden, false);
  assert.equal(status.textContent, 'Step 1 of 2');

  nextBtn.dispatchEvent({ type: 'click' });
  assert.equal(s2.classList.contains('is-step-active'), true);
  assert.equal(s1.classList.contains('is-step-dim'), true);
  assert.equal(note.textContent, 'Second hop');

  prevBtn.dispatchEvent({ type: 'click' });
  assert.equal(s1.classList.contains('is-step-active'), true);

  // Keyboard ArrowRight / Escape
  s1.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
  assert.equal(s2.classList.contains('is-step-active'), true);
  s2.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(s1.classList.contains('is-step-dim'), false);
  assert.equal(s2.classList.contains('is-step-dim'), false);
  assert.equal(status.textContent, 'All steps');

  // Play starts interval, stops automatically at the end, and clears on manual step/reset.
  playBtn.dispatchEvent({ type: 'click' });
  assert.equal(h.intervals.size, 1);
  assert.equal(s1.classList.contains('is-step-active'), true);
  h.tickIntervals();
  assert.equal(s2.classList.contains('is-step-active'), true);
  assert.equal(h.intervals.size, 0, 'play stops when reaching final step');

  playBtn.dispatchEvent({ type: 'click' });
  assert.equal(h.intervals.size, 1);
  nextBtn.dispatchEvent({ type: 'click' });
  assert.equal(h.intervals.size, 0, 'manual step stops play');

  playBtn.dispatchEvent({ type: 'click' });
  assert.equal(h.intervals.size, 1);
  resetBtn.dispatchEvent({ type: 'click' });
  assert.equal(h.intervals.size, 0, 'reset stops play');
  assert.equal(s1.classList.contains('is-step-dim'), false);

  // Reduced motion disables play timer creation.
  const rm = createDdHarness({ reducedMotion: true });
  const rmPlay = rm.makeEl('button', { type: 'button', 'data-dd-step-action': 'play', text: 'Play' });
  const rmS1 = rm.makeEl('div', { 'data-dd-step': '1', text: 'One' });
  const rmS2 = rm.makeEl('div', { 'data-dd-step': '2', text: 'Two' });
  rm.body.append(rm.makeEl('div', { class: 'am-dd', 'data-dd-steps': '' }, [rmPlay, rmS1, rmS2]));
  rm.run(assets.DD_JS);
  assert.equal(rmPlay.disabled, true);
  rmPlay.dispatchEvent({ type: 'click' });
  assert.equal(rm.intervals.size, 0);
});

test('diagram runtime: tabs mode toggles aria-selected, hidden panels, and supports ArrowLeft/ArrowRight', () => {
  const h = createDdHarness();
  const tabA = h.makeEl('button', { type: 'button', role: 'tab', 'data-dd-tab': 'a', 'aria-selected': 'true', text: 'Overview' });
  const tabB = h.makeEl('button', { type: 'button', role: 'tab', 'data-dd-tab': 'b', 'aria-selected': 'false', text: 'Details' });
  const tablist = h.makeEl('div', { class: 'am-dd-tabs', role: 'tablist', 'data-dd-tabs': '' }, [tabA, tabB]);
  const panelA = h.makeEl('div', { class: 'am-dd-tab-panel', 'data-dd-tab-panel': 'a', text: 'Panel A' });
  const panelB = h.makeEl('div', { class: 'am-dd-tab-panel', 'data-dd-tab-panel': 'b', hidden: true, text: 'Panel B' });
  h.body.append(h.makeEl('div', { class: 'am-dd' }, [tablist, panelA, panelB]));

  h.run(assets.DD_JS);

  assert.equal(tabA.getAttribute('aria-selected'), 'true');
  assert.equal(tabB.getAttribute('aria-selected'), 'false');
  assert.equal(panelA.hidden, false);
  assert.equal(panelB.hidden, true);

  tabB.dispatchEvent({ type: 'click' });
  assert.equal(tabA.getAttribute('aria-selected'), 'false');
  assert.equal(tabB.getAttribute('aria-selected'), 'true');
  assert.equal(panelA.hidden, true);
  assert.equal(panelB.hidden, false);

  tabB.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
  assert.equal(tabA.getAttribute('aria-selected'), 'true');
  assert.equal(tabA.focused, true);
  assert.equal(panelA.hidden, false);
  assert.equal(panelB.hidden, true);

  tabA.dispatchEvent({ type: 'keydown', key: 'ArrowLeft' });
  assert.equal(tabB.getAttribute('aria-selected'), 'true');
  assert.equal(panelB.hidden, false);
});

test('diagram runtime: idle steps Escape yields to explore, remark popover blocks Escape, hover/focus previews respect remark mode, and tablists stay isolated', () => {
  const h = createDdHarness();
  const nextBtn = h.makeEl('button', { type: 'button', 'data-dd-step-action': 'next', text: 'Next' });
  const nodeA = h.makeEl('div', { class: 'am-dd-node', 'data-dd-node': 'a', tabindex: '0', text: 'A' });
  const nodeB = h.makeEl('div', { class: 'am-dd-node', 'data-dd-node': 'b', tabindex: '0', text: 'B' });
  const step1 = h.makeEl('div', { class: 'am-dd-node', 'data-dd-step': '1', text: 'Step 1' });
  const step2 = h.makeEl('div', { class: 'am-dd-node', 'data-dd-step': '2', text: 'Step 2' });
  const remarkPop = h.makeEl('div', { class: 'am-remark-pop', hidden: true });
  const remarkChild = h.makeEl('button', { type: 'button', class: 'am-remark-kind', text: 'Question' });
  remarkPop.append(remarkChild);
  const root = h.makeEl('div', { class: 'am-dd', 'data-dd-explore': '', 'data-dd-steps': '' }, [nextBtn, nodeA, nodeB, step1, step2]);
  h.body.append(root, remarkPop);
  h.run(assets.DD_JS);

  // Pin nodeA while steps are idle; Escape inside .am-dd must clear explore pin.
  nodeA.dispatchEvent({ type: 'click' });
  assert.equal(nodeA.getAttribute('aria-pressed'), 'true');
  nodeA.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(nodeA.getAttribute('aria-pressed'), 'false', 'idle steps lets Escape clear explore pin');

  // When both explore and steps are active, Escape clears steps first, then explore.
  nodeA.dispatchEvent({ type: 'click' });
  nextBtn.dispatchEvent({ type: 'click' });
  assert.equal(step1.classList.contains('is-step-active'), true);
  assert.equal(nodeA.getAttribute('aria-pressed'), 'true');
  nodeA.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(step1.classList.contains('is-step-active'), false, 'first Escape resets active step');
  assert.equal(nodeA.getAttribute('aria-pressed'), 'true', 'first Escape leaves explore pin intact');
  nodeA.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(nodeA.getAttribute('aria-pressed'), 'false', 'second Escape clears explore pin');

  // Open .am-remark-pop blocks global Escape from clearing explore pin.
  nodeA.dispatchEvent({ type: 'click' });
  remarkPop.hidden = false;
  h.doc.dispatchEvent({ type: 'keydown', key: 'Escape', target: remarkChild });
  assert.equal(nodeA.getAttribute('aria-pressed'), 'true', 'visible .am-remark-pop preserves explore pin on Escape');
  remarkPop.hidden = true;
  h.doc.dispatchEvent({ type: 'keydown', key: 'Escape', target: remarkChild });
  assert.equal(nodeA.getAttribute('aria-pressed'), 'false', 'hidden .am-remark-pop no longer blocks Escape');

  // Real listener-order race: remark.js registers its document Escape listener before DD_JS.
  const race = createDdHarness();
  const raceNode = race.makeEl('div', { class: 'am-dd-node', 'data-dd-node': 'api', tabindex: '0', text: 'API' });
  const raceOther = race.makeEl('div', { class: 'am-dd-node', 'data-dd-node': 'db', tabindex: '0', text: 'DB' });
  const raceRoot = race.makeEl('div', { class: 'am-dd', 'data-dd-explore': '' }, [raceNode, raceOther]);
  const raceMain = race.makeEl('main', {}, [raceRoot]);
  race.body.append(raceMain);

  const readRuntime = (file) => readFileSync(new URL(`../src/runtime/${file}`, import.meta.url), 'utf8');
  const unexport = (src) => src.replace(/^export /gm, '');
  const remarkBundle = [
    '(() => {',
    unexport(readRuntime('math-text.js')),
    readRuntime('state-sync.js'),
    unexport(readRuntime('remark-text.js')),
    readRuntime('remark.js'),
    '})();',
  ].join('\n');
  race.run(`${remarkBundle}\n${assets.DD_JS}`);

  raceNode.dispatchEvent({ type: 'click' });
  assert.equal(raceNode.getAttribute('aria-pressed'), 'true', 'node pinned before remark popover opens');
  assert.equal(raceOther.classList.contains('is-dimmed'), true);

  race.remarkBtn.dispatchEvent({ type: 'click' });
  raceNode.dispatchEvent({ type: 'click' });
  const livePop = race.doc.querySelector('.am-remark-pop');
  assert.ok(livePop && !livePop.hidden, 'remark.js opened .am-remark-pop over pinned node');

  // First Escape closes .am-remark-pop (which runs before DD_JS bubble handler) without clearing explore pin.
  race.doc.activeElement.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(livePop.hidden, true, 'first Escape closes .am-remark-pop');
  assert.equal(raceNode.getAttribute('aria-pressed'), 'true', 'first Escape preserves explore pin despite remark.js closing popover first');
  assert.equal(raceOther.classList.contains('is-dimmed'), true);

  // Second Escape clears explore pin.
  race.doc.activeElement.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(raceNode.getAttribute('aria-pressed'), 'false', 'second Escape clears explore pin');
  assert.equal(raceOther.classList.contains('is-dimmed'), false);

  // Hover and focus previews are suppressed in Remark mode.
  h.setRemark(true);
  nodeA.dispatchEvent({ type: 'pointerenter', pointerType: 'mouse' });
  assert.equal(nodeB.classList.contains('is-dimmed'), false, 'pointerenter does not preview in Remark mode');
  nodeA.focus();
  assert.equal(nodeB.classList.contains('is-dimmed'), false, 'focus does not preview in Remark mode');
  h.setRemark(false);

  // Tab-only diagram unhides [data-dd-ui] and isolates sibling panels across multiple tablists.
  const th = createDdHarness();
  const uiBar = th.makeEl('div', { class: 'am-dd-toolbar', 'data-dd-ui': '', hidden: true });
  const g1a = th.makeEl('button', { type: 'button', 'data-dd-tab': 'g1a', 'aria-selected': 'true', text: 'G1A' });
  const g1b = th.makeEl('button', { type: 'button', 'data-dd-tab': 'g1b', 'aria-selected': 'false', text: 'G1B' });
  const g2a = th.makeEl('button', { type: 'button', 'data-dd-tab': 'g2a', 'aria-selected': 'true', text: 'G2A' });
  const g2b = th.makeEl('button', { type: 'button', 'data-dd-tab': 'g2b', 'aria-selected': 'false', text: 'G2B' });
  const list1 = th.makeEl('div', { class: 'am-dd-tabs', 'data-dd-tabs': '' }, [g1a, g1b]);
  const list2 = th.makeEl('div', { class: 'am-dd-tabs', 'data-dd-tabs': '' }, [g2a, g2b]);
  const p1a = th.makeEl('div', { 'data-dd-tab-panel': 'g1a', text: 'P1A' });
  const p1b = th.makeEl('div', { 'data-dd-tab-panel': 'g1b', hidden: true, text: 'P1B' });
  const p2a = th.makeEl('div', { 'data-dd-tab-panel': 'g2a', text: 'P2A' });
  const p2b = th.makeEl('div', { 'data-dd-tab-panel': 'g2b', hidden: true, text: 'P2B' });
  th.body.append(th.makeEl('div', { class: 'am-dd' }, [uiBar, list1, p1a, p1b, list2, p2a, p2b]));
  th.run(assets.DD_JS);

  assert.equal(uiBar.hidden, false, 'tab-only diagram unhides [data-dd-ui]');
  assert.equal(p1a.hidden, false);
  assert.equal(p1b.hidden, true);
  assert.equal(p2a.hidden, false, 'second tablist panel stays visible after first tablist initializes');
  assert.equal(p2b.hidden, true);
  g1b.dispatchEvent({ type: 'click' });
  assert.equal(p1a.hidden, true);
  assert.equal(p1b.hidden, false);
  assert.equal(p2a.hidden, false, 'clicking first tablist does not hide second tablist active panel');
  assert.equal(p2b.hidden, true);
});

function extractQuoteConst(src, name) {
  const m = src.match(new RegExp(`const ${name} = '([^']+)';`));
  assert.ok(m, `expected ${name} constant`);
  return m[1];
}

function splitTopLevelSelectors(input) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    if (input[i] === '(') depth++;
    else if (input[i] === ')') depth--;
    else if (input[i] === ',' && depth === 0) {
      parts.push(input.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(input.slice(start).trim());
  return parts.filter(Boolean);
}

function matchesSelector(el, sel) {
  const s = sel.trim();
  if (!s) return false;
  const list = splitTopLevelSelectors(s);
  if (list.length > 1) return list.some((part) => matchesSelector(el, part));

  // Split descendant combinator outside parens.
  const tokens = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')') depth--;
    else if (/\s/.test(s[i]) && depth === 0) {
      if (i > start) tokens.push(s.slice(start, i));
      while (i + 1 < s.length && /\s/.test(s[i + 1])) i++;
      start = i + 1;
    }
  }
  if (start < s.length) tokens.push(s.slice(start));
  if (tokens.length > 1) {
    if (!matchesSelector(el, tokens[tokens.length - 1])) return false;
    const prefix = tokens.slice(0, -1).join(' ');
    let cur = el.parentElement;
    while (cur) {
      if (matchesSelector(cur, prefix)) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  let rest = tokens[0];
  while (rest) {
    if (rest.startsWith(':is(') || rest.startsWith(':not(')) {
      const negate = rest.startsWith(':not(');
      let d = 0;
      let end = -1;
      for (let i = rest.indexOf('('); i < rest.length; i++) {
        if (rest[i] === '(') d++;
        else if (rest[i] === ')') {
          d--;
          if (d === 0) { end = i; break; }
        }
      }
      assert.ok(end > 0, `unbalanced pseudo-class in selector: ${rest}`);
      const inner = rest.slice(rest.indexOf('(') + 1, end);
      const hit = matchesSelector(el, inner);
      if (negate ? hit : !hit) return false;
      rest = rest.slice(end + 1);
      continue;
    }
    if (rest.startsWith('*')) {
      rest = rest.slice(1);
      continue;
    }
    const tagMatch = rest.match(/^[a-zA-Z][\w-]*/);
    if (tagMatch) {
      if (el.tagName !== tagMatch[0].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
      continue;
    }
    const classMatches = rest.match(/^\.([\w-]+)/);
    if (classMatches) {
      if (!el.classList.contains(classMatches[1])) return false;
      rest = rest.slice(classMatches[0].length);
      continue;
    }
    const idMatch = rest.match(/^#([\w-]+)/);
    if (idMatch) {
      if (el.getAttribute('id') !== idMatch[1]) return false;
      rest = rest.slice(idMatch[0].length);
      continue;
    }
    const attrMatch = rest.match(/^\[([^\]=~|^$*]+)(?:([~|^$*]?=)"([^"]*)")?\]/);
    if (attrMatch) {
      const [, name, op, val] = attrMatch;
      if (!el.hasAttribute(name)) return false;
      if (op) {
        const actual = el.getAttribute(name) ?? '';
        if (op === '=' && actual !== val) return false;
        if (op === '*=' && !actual.includes(val)) return false;
        if (op === '~=' && !actual.split(/\s+/).includes(val)) return false;
        if (op === '^=' && !actual.startsWith(val)) return false;
        if (op === '$=' && !actual.endsWith(val)) return false;
        if (op === '|=' && actual !== val && !actual.startsWith(`${val}-`)) return false;
      }
      rest = rest.slice(attrMatch[0].length);
      continue;
    }
    throw new Error(`unsupported selector token in test matcher: ${rest} (from ${sel})`);
  }
  return true;
}

function makeMiniNode(tag, attrs = {}, children = []) {
  const classes = new Set((attrs.class ?? '').split(/\s+/).filter(Boolean));
  const attrMap = new Map(Object.entries(attrs).filter(([k]) => k !== 'class'));
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    parentElement: null,
    childNodes: [],
    classList: { contains: (c) => classes.has(c) },
    hasAttribute: (k) => attrMap.has(k),
    getAttribute: (k) => (attrMap.has(k) ? attrMap.get(k) : null),
    matches: (sel) => matchesSelector(el, sel),
    closest(sel) {
      let cur = el;
      while (cur) {
        if (cur.nodeType === 1 && cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
  };
  for (const child of children) {
    const node = typeof child === 'string'
      ? { nodeType: 3, data: child, parentElement: el }
      : Object.assign(child, { parentElement: el });
    el.childNodes.push(node);
  }
  return el;
}

test('diagram select & ask: reply.js selectors include .am-dd-* and extractRangeText produces clean text', () => {
  const replySrc = readFileSync(new URL('../src/runtime/reply.js', import.meta.url), 'utf8');
  const skipSel = extractQuoteConst(replySrc, 'SKIP_NODE_SEL');
  const blockSel = extractQuoteConst(replySrc, 'BLOCK_TEXT_SEL');
  const cellSel = extractQuoteConst(replySrc, 'CELL_TEXT_SEL');

  for (const s of ['.am-dd-node', '.am-dd-card', '.am-dd-detail', '.am-dd-stage', '.am-dd-lane', '.am-dd-row', '.am-dd-zone', '.am-dd-legend-item']) {
    assert.ok(splitTopLevelSelectors(blockSel).includes(s), `BLOCK_TEXT_SEL includes ${s}`);
  }
  for (const s of ['.am-dd-edge-label', '.am-dd-node-tag', '.am-dd-node-title', '.am-dd-node-sub', '.am-dd-tag', '.am-dd-cell']) {
    assert.ok(splitTopLevelSelectors(cellSel).includes(s), `CELL_TEXT_SEL includes ${s}`);
  }
  assert.ok(splitTopLevelSelectors(skipSel).includes('.am-dd-toolbar'), 'SKIP_NODE_SEL skips .am-dd-toolbar');

  const start = replySrc.indexOf('const SKIP_NODE_SEL =');
  const end = replySrc.indexOf('const selectionTarget =');
  assert.ok(start > 0 && end > start, 'found extractRangeText block in reply.js');
  const extractRangeText = runInNewContext(`${replySrc.slice(start, end)}\nextractRangeText;`, {
    WJ: /\u2060/g,
  });

  const panel = makeMiniNode('section', { class: 'am-panel', id: 'panel-A' }, [
    makeMiniNode('div', { class: 'am-dd', 'data-dd-explore': '' }, [
      makeMiniNode('div', { class: 'am-dd-toolbar', 'data-dd-ui': '' }, [
        makeMiniNode('label', { class: 'am-dd-filter' }, ['sync']),
        makeMiniNode('button', { type: 'button' }, ['Reset']),
      ]),
      makeMiniNode('div', { class: 'am-dd-stage' }, [
        makeMiniNode('div', { class: 'am-dd-zone' }, [
          makeMiniNode('div', { class: 'am-dd-node', 'data-dd-node': 'gw' }, [
            makeMiniNode('span', { class: 'am-dd-node-tag' }, ['EDGE']),
            makeMiniNode('span', { class: 'am-dd-node-title' }, ['Gateway']),
            makeMiniNode('span', { class: 'am-dd-node-sub' }, ['TLS']),
          ]),
          makeMiniNode('span', { class: 'am-dd-edge-label' }, ['HTTP']),
          makeMiniNode('div', { class: 'am-dd-node', 'data-dd-node': 'api' }, [
            makeMiniNode('span', { class: 'am-dd-node-title' }, ['API']),
          ]),
        ]),
      ]),
      makeMiniNode('div', { class: 'am-dd-details' }, [
        makeMiniNode('div', { class: 'am-dd-detail', 'data-dd-detail': 'api' }, [
          makeMiniNode('dt', {}, ['API']),
          makeMiniNode('dd', {}, ['Routes calls.']),
        ]),
      ]),
      makeMiniNode('div', { class: 'am-dd-legend' }, [
        makeMiniNode('span', { class: 'am-dd-legend-item' }, ['Solid: sync']),
        makeMiniNode('span', { class: 'am-dd-legend-item' }, ['Dashed: async']),
      ]),
    ]),
  ]);

  const fullRange = {
    startContainer: null,
    endContainer: null,
    startOffset: 0,
    endOffset: 0,
    intersectsNode: () => true,
  };
  assert.equal(
    extractRangeText(fullRange, panel),
    [
      'EDGE Gateway TLS',
      'HTTP',
      'API',
      'API',
      'Routes calls.',
      'Solid: sync',
      'Dashed: async',
    ].join('\n'),
  );
});

test('diagram select & ask: remark.js BLOCK and LIVE target nodes/details/cards and ignore toolbar', () => {
  const remarkSrc = readFileSync(new URL('../src/runtime/remark.js', import.meta.url), 'utf8');
  const blockSel = extractQuoteConst(remarkSrc, 'BLOCK');
  const liveSel = extractQuoteConst(remarkSrc, 'LIVE');

  for (const s of ['.am-dd-node', '.am-dd-card', '.am-dd-detail', '.am-dd-stage', '.am-dd-lane', '.am-dd']) {
    assert.ok(blockSel.includes(s), `remark BLOCK includes ${s}`);
  }
  for (const s of ['.am-dd-toolbar *', '.am-dd-node *', '.am-dd-detail *']) {
    assert.ok(blockSel.includes(s), `remark BLOCK excludes ${s}`);
  }
  assert.ok(splitTopLevelSelectors(liveSel).includes('.am-dd-toolbar'), 'remark LIVE includes .am-dd-toolbar');

  const start = remarkSrc.indexOf('const BLOCK =');
  const end = remarkSrc.indexOf('const WJ =');
  assert.ok(start > 0 && end > start, 'found blockAt block in remark.js');
  const blockAt = runInNewContext(`${remarkSrc.slice(start, end)}\nblockAt;`);

  const filterText = makeMiniNode('span', {}, ['sync']);
  const filterLabel = makeMiniNode('label', { class: 'am-dd-filter' }, [filterText]);
  const toolbar = makeMiniNode('div', { class: 'am-dd-toolbar', 'data-dd-ui': '' }, [filterLabel]);

  const nodeTitle = makeMiniNode('span', { class: 'am-dd-node-title' }, ['API']);
  const nodePara = makeMiniNode('p', {}, ['Routes calls']);
  const node = makeMiniNode('div', { class: 'am-dd-node', 'data-dd-node': 'api' }, [nodeTitle, nodePara]);
  const stage = makeMiniNode('div', { class: 'am-dd-stage' }, [node]);

  const detailDt = makeMiniNode('dt', {}, ['API']);
  const detailDd = makeMiniNode('dd', {}, ['Routes calls.']);
  const detail = makeMiniNode('div', { class: 'am-dd-detail', 'data-dd-detail': 'api' }, [detailDt, detailDd]);

  const cardPara = makeMiniNode('p', {}, ['Card note']);
  const card = makeMiniNode('div', { class: 'am-dd-card' }, [cardPara]);
  const lane = makeMiniNode('div', { class: 'am-dd-lane' }, []);
  const dd = makeMiniNode('div', { class: 'am-dd' }, [toolbar, stage, detail, card, lane]);
  makeMiniNode('main', {}, [dd]);

  assert.equal(blockAt(nodeTitle), node, 'clicking node title targets .am-dd-node');
  assert.equal(blockAt(nodePara), node, 'clicking p inside node targets .am-dd-node');
  assert.equal(blockAt(detailDt), detail, 'clicking dt inside detail targets .am-dd-detail');
  assert.equal(blockAt(detailDd), detail, 'clicking dd inside detail targets .am-dd-detail');
  assert.equal(blockAt(card), card, 'clicking card targets .am-dd-card');
  assert.equal(blockAt(cardPara), cardPara, 'clicking p inside card still targets p');
  assert.equal(blockAt(stage), stage, 'clicking stage targets .am-dd-stage');
  assert.equal(blockAt(lane), lane, 'clicking lane targets .am-dd-lane');
  assert.equal(blockAt(dd), dd, 'clicking diagram shell targets .am-dd');
  assert.equal(blockAt(toolbar), null, 'clicking toolbar returns null');
  assert.equal(blockAt(filterLabel), null, 'clicking filter label inside toolbar returns null');
  assert.equal(blockAt(filterText), null, 'clicking filter text inside toolbar returns null');

  const pickStart = remarkSrc.indexOf('const pickKey =');
  const pickEnd = remarkSrc.indexOf('const focusable =', pickStart);
  assert.ok(pickStart > 0 && pickEnd > pickStart, 'found pickKey in remark.js');
  const opened = [];
  const pickKey = runInNewContext(`${remarkSrc.slice(pickStart, pickEnd)}\npickKey;`, {
    blockAt,
    open: (el) => opened.push(el),
  });
  const makeEv = (target, key) => ({
    key,
    target,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    prevented: false,
    preventDefault() { this.prevented = true; },
  });
  const enterNode = makeEv(node, 'Enter');
  const spaceNode = makeEv(node, ' ');
  const enterChild = makeEv(nodeTitle, 'Enter');
  const enterToolbar = makeEv(toolbar, 'Enter');
  pickKey(enterNode);
  pickKey(spaceNode);
  pickKey(enterChild);
  pickKey(enterToolbar);
  assert.equal(enterNode.prevented, true);
  assert.equal(spaceNode.prevented, true);
  assert.equal(enterChild.prevented, false);
  assert.equal(enterToolbar.prevented, false);
  assert.deepEqual(opened, [node, node], 'Enter/Space pick [data-dd-node] even without data-am-pick');
});

test('diagram docs: SKILL.md, references/diagram-design.md, references/codebase.md, and Antigravity rules prioritize embedded diagram-design HTML', () => {
  const skillPath = new URL('../skills/answer-me-with-html/SKILL.md', import.meta.url);
  const refPath = new URL('../skills/answer-me-with-html/references/diagram-design.md', import.meta.url);
  const codebasePath = new URL('../skills/answer-me-with-html/references/codebase.md', import.meta.url);
  const rulesPath = new URL('../plugins/antigravity/rules/AGENTS.md', import.meta.url);

  assert.ok(existsSync(refPath), 'skills/answer-me-with-html/references/diagram-design.md must exist');

  const skill = readFileSync(skillPath, 'utf8');
  const ref = readFileSync(refPath, 'utf8');
  const codebase = readFileSync(codebasePath, 'utf8');
  const rules = readFileSync(rulesPath, 'utf8');

  // SKILL.md prioritizes diagram-design interactive HTML inside ```diagram and removes the blanket ban on HTML.
  assert.doesNotMatch(skill, /Do not hand-write HTML \/ CSS \/ SVG\./);
  assert.match(skill, /diagram-design/);
  assert.match(skill, /references\/diagram-design\.md/);
  assert.match(skill, /vendor\/diagram-design\/GUIDE\.md/);
  assert.match(skill, /```diagram/);
  assert.match(skill, /<img>/);
  assert.match(skill, /static SVG/i);
  assert.match(skill, /standalone HTML/i);
  assert.match(skill, /ask`?\s+cards|:::diagram.*ask|ask.*:::diagram/is);
  assert.match(skill, /except `steps`[^)]*`diagram`\/`diagram-design`[^)]*`html`\/`svg`/);

  // references/diagram-design.md documents workflow, .am-dd-*/data-dd-* grammar, and explicit overrides of vendored GUIDE.md.
  assert.match(ref, /\$\{CLAUDE_SKILL_DIR\}\/vendor\/diagram-design\/GUIDE\.md/);
  assert.match(ref, /\$\{CLAUDE_SKILL_DIR\}\/vendor\/diagram-design\/references\/visual-type-guide\.md/);
  assert.match(ref, /\$\{CLAUDE_SKILL_DIR\}\/vendor\/diagram-design\/references\/semantic-patterns\.md/);
  assert.match(ref, /```diagram/);
  assert.match(ref, /\.am-dd-stage/);
  assert.match(ref, /\.am-dd-node/);
  assert.match(ref, /\.am-dd-details/);
  assert.match(ref, /data-dd-explore/);
  assert.match(ref, /data-dd-steps/);
  assert.match(ref, /data-dd-tabs/);
  assert.match(ref, /§0|section 0/i);
  assert.match(ref, /<style>/);
  assert.match(ref, /<script>/);
  assert.match(ref, /<!doctype>/i);
  assert.match(ref, /<html>/);
  assert.match(ref, /Google Fonts/i);
  assert.match(ref, /<img>/);
  assert.match(ref, /bare `<svg>`|bare <svg>/i);
  assert.match(ref, /example-\*\.html/);
  assert.match(ref, /\bpython\b.*python3|python3.*\bpython\b/is);
  assert.match(ref, /static SVG/i);
  assert.match(ref, /standalone HTML/i);

  // references/codebase.md prioritizes ```diagram for architecture/main-path/data-model unless steps code-line linking is needed.
  assert.match(codebase, /```diagram/);
  assert.match(codebase, /diagram-design/);
  assert.match(codebase, /steps/);
  assert.match(codebase, /code[- ]line|line-level/i);

  // plugins/antigravity/rules/AGENTS.md enforces diagram-design priority and forbids <img> / static SVG / standalone HTML.
  assert.match(rules, /diagram-design/);
  assert.match(rules, /vendor\/diagram-design\/GUIDE\.md/);
  assert.match(rules, /```diagram/);
  assert.match(rules, /<img>/);
  assert.match(rules, /static SVG/i);
  assert.match(rules, /standalone HTML/i);
});
