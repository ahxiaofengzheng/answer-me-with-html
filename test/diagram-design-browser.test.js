// Browser seam for diagram-design HTML diagrams: explore filtering & pinning, drag-selection quoting,
// and node-level Remark targeting in headless Chrome. Runs only with AM_E2E=1 like test/reply-browser.test.js.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { connect, devtoolsUrl, findChrome } from '../src/video/export.js';
import { renderDoc } from '../src/render.js';
import { writePngSlices } from '../src/export.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CHROME = findChrome();
const SKIP = process.env.AM_E2E !== '1'
  ? 'set AM_E2E=1 to run the browser diagram-design tests'
  : !CHROME ? 'no Chrome found (set AM_CHROME)' : typeof WebSocket === 'undefined' ? 'needs Node 22 (built-in WebSocket)' : false;

const DRAFT = `---
title: Diagram Select & Ask
lang: en
---
## A Service path
\`\`\`diagram title="Request Flow"
<div class="am-dd" data-dd-explore>
  <div class="am-dd-toolbar" data-dd-ui hidden>
    <label class="am-dd-filter"><input type="checkbox" data-dd-filter="sync" checked> sync</label>
    <label class="am-dd-filter"><input type="checkbox" data-dd-filter="async" checked> async</label>
    <button type="button" data-dd-reset>Reset</button>
  </div>
  <p class="am-dd-status" data-dd-status>Select a node</p>
  <div class="am-dd-stage">
    <svg class="am-dd-wires" aria-hidden="true" viewBox="0 0 600 120">
      <path d="M120 60 L260 60" data-dd-from="gw" data-dd-to="api" data-dd-kind="sync"/>
      <path d="M380 60 L500 60" data-dd-from="api" data-dd-to="db" data-dd-kind="async"/>
    </svg>
    <div class="am-dd-node" data-dd-node="gw" tabindex="0">
      <span class="am-dd-node-tag">EDGE</span>
      <span class="am-dd-node-title">Gateway</span>
      <span class="am-dd-node-sub">Terminates TLS</span>
    </div>
    <span class="am-dd-edge-label" data-dd-from="gw" data-dd-to="api" data-dd-kind="sync">HTTP</span>
    <div class="am-dd-node am-dd-node--accent" data-dd-node="api" tabindex="0">
      <span class="am-dd-node-tag">SERVICE</span>
      <span class="am-dd-node-title">API Router</span>
      <span class="am-dd-node-sub">Validates tokens</span>
    </div>
    <span class="am-dd-edge-label" data-dd-from="api" data-dd-to="db" data-dd-kind="async">Queue</span>
    <div class="am-dd-node" data-dd-node="db" tabindex="0">
      <span class="am-dd-node-tag">STORE</span>
      <span class="am-dd-node-title">Database</span>
      <span class="am-dd-node-sub">Stores sessions</span>
    </div>
  </div>
  <dl class="am-dd-details">
    <div class="am-dd-detail" data-dd-detail="gw"><dt>Gateway</dt><dd>Terminates incoming TLS.</dd></div>
    <div class="am-dd-detail" data-dd-detail="api"><dt>API Router</dt><dd>Routes authenticated calls.</dd></div>
    <div class="am-dd-detail" data-dd-detail="db"><dt>Database</dt><dd>Persists session records.</dd></div>
  </dl>
</div>
\`\`\`
`;

let tmp;
let chrome;
let cdp;
let session;
let pageFile;

const send = (method, params) => cdp.send(method, params, session);
const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`page script error: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r.result.value;
};
const load = async (file = pageFile) => {
  const loaded = cdp.once('Page.loadEventFired');
  await send('Page.navigate', { url: pathToFileURL(file).href });
  await loaded;
};
const until = async (expr, timeout = 3000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await evaluate(expr)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return false;
};

before(async () => {
  if (SKIP) return;
  tmp = mkdtempSync(join(tmpdir(), 'am-dd-browser-'));
  const draftFile = join(tmp, 'diagram.md');
  pageFile = join(tmp, 'diagram.html');
  writeFileSync(draftFile, DRAFT);
  execFileSync(process.execPath, [join(ROOT, 'bin/am.js'), 'render', draftFile, '-o', pageFile, '--no-open'], {
    env: { ...process.env, AM_NO_UPDATE_CHECK: '1', AM_HOME: join(tmp, 'home') },
    stdio: 'pipe',
  });
  chrome = spawn(CHROME, [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${join(tmp, 'profile')}`,
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  cdp = await connect(await devtoolsUrl(chrome));
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  ({ sessionId: session } = await cdp.send('Target.attachToTarget', { targetId, flatten: true }));
  await send('Page.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.__errors = [];
      addEventListener('error', (e) => window.__errors.push(String(e.message)));
      addEventListener('unhandledrejection', (e) => window.__errors.push(String(e.reason)));`,
  });
});

after(async () => {
  cdp?.close();
  if (chrome && chrome.exitCode === null) {
    await new Promise((r) => {
      const timer = setTimeout(r, 3000);
      chrome.once('exit', () => { clearTimeout(timer); r(); });
      chrome.kill();
    });
  }
  try {
    if (tmp) rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch (e) {
    console.warn(`Could not remove ${tmp}: ${e.message}`);
  }
});

test('diagram browser: filter toggles edges/labels, click pins node and detail, Escape resets', { skip: SKIP }, async () => {
  await load();
  assert.deepEqual(await evaluate('window.__errors'), []);

  const state = await evaluate(`(async () => {
    const waitFor = async (pred) => {
      for (let i = 0; i < 20; i++) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 30));
      }
    };
    const toolbar = document.querySelector('[data-dd-ui]');
    const asyncCb = document.querySelector('[data-dd-filter="async"]');
    asyncCb.checked = false;
    asyncCb.dispatchEvent(new Event('change', { bubbles: true }));
    const filteredAsync = [...document.querySelectorAll('[data-dd-kind="async"]')].every((el) => el.classList.contains('is-filtered'));
    const syncVisible = [...document.querySelectorAll('[data-dd-kind="sync"]')].every((el) => !el.classList.contains('is-filtered'));

    const dd = document.querySelector('.am-dd');
    const probe = (props) => {
      const el = document.createElement('div');
      Object.assign(el.style, props);
      dd.append(el);
      const cs = getComputedStyle(el);
      const out = { bg: cs.backgroundColor, color: cs.color, border: cs.borderTopColor };
      el.remove();
      return out;
    };
    const tokens = {
      paper: probe({ backgroundColor: 'var(--paper)' }).bg,
      accent: probe({ color: 'var(--accent)' }).color,
      accentBg: probe({ backgroundColor: 'var(--accent-bg)' }).bg,
      line: probe({ borderTopColor: 'var(--line)' }).border,
    };

    const api = document.querySelector('[data-dd-node="api"]');
    const idleCs = getComputedStyle(api);
    const idle = {
      bg: idleCs.backgroundColor,
      borderLeftWidth: idleCs.borderLeftWidth,
      borderLeftColor: idleCs.borderLeftColor,
      borderTopColor: idleCs.borderTopColor,
      outlineStyle: idleCs.outlineStyle,
    };

    api.click();
    await waitFor(() => getComputedStyle(api).backgroundColor === tokens.accentBg && getComputedStyle(api).borderTopColor === tokens.accent);
    const pinnedCs = getComputedStyle(api);
    const detailEl = document.querySelector('[data-dd-detail="api"]');
    const detailCs = getComputedStyle(detailEl);
    const pinned = {
      toolbarShown: !toolbar.hidden,
      filteredAsync,
      syncVisible,
      apiPressed: api.getAttribute('aria-pressed'),
      gwDimmed: document.querySelector('[data-dd-node="gw"]').classList.contains('is-dimmed'),
      dbDimmed: document.querySelector('[data-dd-node="db"]').classList.contains('is-dimmed'),
      detailSelected: detailEl.classList.contains('is-selected'),
      detailOutlineStyle: detailCs.outlineStyle,
      detailOutlineOffset: detailCs.outlineOffset,
      status: document.querySelector('[data-dd-status]').textContent,
      bg: pinnedCs.backgroundColor,
      borderTopColor: pinnedCs.borderTopColor,
      outlineStyle: pinnedCs.outlineStyle,
      outlineColor: pinnedCs.outlineColor,
      outlineWidth: pinnedCs.outlineWidth,
      outlineOffset: pinnedCs.outlineOffset,
    };

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await waitFor(() => getComputedStyle(api).backgroundColor === tokens.paper);
    const resetCs = getComputedStyle(api);
    return {
      tokens,
      idle,
      ...pinned,
      afterEscPressed: api.getAttribute('aria-pressed'),
      afterEscDetail: document.querySelector('[data-dd-detail="api"]').classList.contains('is-selected'),
      afterEscDimmed: document.querySelectorAll('.am-dd .is-dimmed').length,
      afterEscBg: resetCs.backgroundColor,
      afterEscOutlineStyle: resetCs.outlineStyle,
    };
  })()`);

  assert.notEqual(state.tokens.paper, state.tokens.accentBg);
  assert.equal(state.idle.bg, state.tokens.paper, 'idle .am-dd-node--accent computes --paper instead of --accent-bg');
  assert.equal(state.idle.borderLeftWidth, '3px');
  assert.equal(state.idle.borderLeftColor, state.tokens.accent);
  assert.equal(state.idle.borderTopColor, state.tokens.line);
  assert.equal(state.idle.outlineStyle, 'none');

  assert.equal(state.toolbarShown, true);
  assert.equal(state.filteredAsync, true);
  assert.equal(state.syncVisible, true);
  assert.equal(state.apiPressed, 'true');
  assert.equal(state.gwDimmed, false);
  assert.equal(state.dbDimmed, true);
  assert.equal(state.detailSelected, true);
  assert.notEqual(state.detailOutlineStyle, 'none');
  assert.equal(state.detailOutlineOffset, '-2px');
  assert.match(state.status, /API Router.*pinned/i);
  assert.equal(state.bg, state.tokens.accentBg);
  assert.equal(state.borderTopColor, state.tokens.accent);
  assert.notEqual(state.outlineStyle, 'none');
  assert.equal(state.outlineColor, state.tokens.accent);
  assert.equal(state.outlineWidth, '2px');
  assert.equal(state.outlineOffset, '-2px');

  assert.equal(state.afterEscPressed, 'false');
  assert.equal(state.afterEscDetail, false);
  assert.equal(state.afterEscDimmed, 0);
  assert.equal(state.afterEscBg, state.tokens.paper);
  assert.equal(state.afterEscOutlineStyle, 'none');
});

test('diagram browser: drag-selecting text inside a node does not pin/dim and inserts quote into comment editor', { skip: SKIP }, async () => {
  await load();
  assert.deepEqual(await evaluate('window.__errors'), []);

  const rect = await evaluate(`(() => {
    const title = document.querySelector('[data-dd-node="api"] .am-dd-node-title');
    title.scrollIntoView({ block: 'center' });
    const tr = document.createRange();
    tr.selectNodeContents(title.firstChild);
    const r = tr.getBoundingClientRect();
    return { left: r.left, right: r.right, y: r.top + r.height / 2 };
  })()`);

  // Real pointer drag across the text inside [data-dd-node="api"] .am-dd-node-title.
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.left + 1, y: rect.y });
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, x: rect.left + 1, y: rect.y });
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, x: rect.right - 1, y: rect.y });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, x: rect.right - 1, y: rect.y });

  assert.ok(await until('!document.querySelector(".am-quote-pop").hidden'), 'quote popover appeared after drag selection');

  const beforeInsert = await evaluate(`(() => ({
    selected: String(window.getSelection()).trim(),
    apiPressed: document.querySelector('[data-dd-node="api"]').getAttribute('aria-pressed'),
    dimmedCount: document.querySelectorAll('.am-dd .is-dimmed').length,
  }))()`);
  assert.ok(beforeInsert.selected.includes('API Router'), `expected selected text to include API Router, got: ${beforeInsert.selected}`);
  assert.equal(beforeInsert.apiPressed, 'false');
  assert.equal(beforeInsert.dimmedCount, 0);

  await evaluate('document.querySelector(".am-quote-pop-btn").click()');
  const afterInsert = await evaluate(`(() => {
    const wrap = document.querySelector('#panel-A .am-comment');
    return {
      commentOpen: !wrap.hidden,
      popHidden: document.querySelector('.am-quote-pop').hidden,
      quoteText: wrap.querySelector('.am-quote-chip .am-quote-text')?.textContent,
      boxValue: wrap.querySelector('.am-comment-input').value,
    };
  })()`);
  assert.equal(afterInsert.commentOpen, true);
  assert.equal(afterInsert.popHidden, true);
  assert.equal(afterInsert.quoteText, 'API Router');
  assert.equal(afterInsert.boxValue, '\u275d API Router \u275e');
});

test('diagram browser: remark mode targets .am-dd-node without explore pinning, ignores toolbar, and saves to Remarks', { skip: SKIP }, async () => {
  await load();
  assert.deepEqual(await evaluate('window.__errors'), []);

  const result = await evaluate(`(async () => {
    const remarkBtn = document.querySelector('.am-btn--remark');
    const pop = document.querySelector('.am-remark-pop');
    const shown = (el) => !el.hidden && getComputedStyle(el).display !== 'none';
    const toolbar = document.querySelector('.am-dd-toolbar');
    const apiNode = document.querySelector('[data-dd-node="api"]');
    const apiTitle = apiNode.querySelector('.am-dd-node-title');

    remarkBtn.click();
    toolbar.click();
    const toolbarOpened = shown(pop);

    apiTitle.click();
    const afterClick = {
      popShown: shown(pop),
      apiPressed: apiNode.getAttribute('aria-pressed'),
      dimmedCount: document.querySelectorAll('.am-dd .is-dimmed').length,
    };

    [...pop.querySelectorAll('.am-remark-kind')].find((b) => b.dataset.kind === 'question').click();
    pop.querySelector('textarea').value = 'Should this validate JWT expiry?';
    pop.querySelector('.am-btn').click();

    const gwDt = document.querySelector('[data-dd-detail="gw"] dt');
    gwDt.click();
    [...pop.querySelectorAll('.am-remark-kind')].find((b) => b.dataset.kind === 'keep').click();
    pop.querySelector('.am-btn').click();

    await new Promise((r) => setTimeout(r, 250));
    const apiCs = getComputedStyle(apiNode);
    const unmarkedNodeCs = getComputedStyle(document.querySelector('[data-dd-node="gw"]'));
    const gwDetailCs = getComputedStyle(document.querySelector('[data-dd-detail="gw"]'));
    const unmarkedDetailCs = getComputedStyle(document.querySelector('[data-dd-detail="api"]'));

    const probe = document.createElement('div');
    probe.style.borderLeft = '3px solid var(--ok)';
    probe.style.background = 'var(--ok-bg)';
    document.querySelector('.am-dd').append(probe);
    const okCs = getComputedStyle(probe);
    const expectedOkBg = okCs.backgroundColor;
    const expectedOkBorder = okCs.borderLeftColor;
    probe.remove();

    document.querySelector('[data-am="reply"]').click();
    const reply = document.querySelector('dialog.am-reply textarea').value;

    return {
      toolbarOpened,
      ...afterClick,
      nodeMarked: apiNode.classList.contains('am-mark'),
      titleMarked: apiTitle.classList.contains('am-mark'),
      detailMarked: document.querySelector('[data-dd-detail="gw"]').classList.contains('am-mark'),
      dtMarked: gwDt.classList.contains('am-mark'),
      apiBorderLeftWidth: apiCs.borderLeftWidth,
      unmarkedNodeBorderLeftWidth: unmarkedNodeCs.borderLeftWidth,
      detailBorderLeftWidth: gwDetailCs.borderLeftWidth,
      detailBorderLeftColor: gwDetailCs.borderLeftColor,
      detailBg: gwDetailCs.backgroundColor,
      unmarkedDetailBg: unmarkedDetailCs.backgroundColor,
      expectedOkBorder,
      expectedOkBg,
      reply,
    };
  })()`);

  assert.equal(result.toolbarOpened, false);
  assert.equal(result.popShown, true);
  assert.equal(result.apiPressed, 'false');
  assert.equal(result.dimmedCount, 0);
  assert.equal(result.nodeMarked, true);
  assert.equal(result.titleMarked, false);
  assert.equal(result.detailMarked, true);
  assert.equal(result.dtMarked, false);
  assert.equal(result.apiBorderLeftWidth, '3px');
  assert.equal(result.unmarkedNodeBorderLeftWidth, '1px');
  assert.equal(result.detailBorderLeftWidth, '3px');
  assert.equal(result.detailBorderLeftColor, result.expectedOkBorder);
  assert.equal(result.detailBg, result.expectedOkBg);
  assert.notEqual(result.detailBg, result.unmarkedDetailBg);
  assert.match(result.reply, /## Remarks/);
  assert.match(result.reply, /API Router/);
  assert.match(result.reply, /Should this validate JWT expiry\?/);
  assert.match(result.reply, /Gateway/);
});

test('diagram browser: keyboard Remark mode opens popover on Enter/Space for [data-dd-node], applies .am-mark styles, and keeps tabindex', { skip: SKIP }, async () => {
  await load();
  await evaluate('localStorage.clear()');
  await load();
  assert.deepEqual(await evaluate('window.__errors'), []);

  const result = await evaluate(`(async () => {
    const remarkBtn = document.querySelector('.am-btn--remark');
    const pop = document.querySelector('.am-remark-pop');
    const shown = (el) => !el.hidden && getComputedStyle(el).display !== 'none';
    const dbNode = document.querySelector('[data-dd-node="db"]');
    const gwNode = document.querySelector('[data-dd-node="gw"]');

    remarkBtn.click();
    dbNode.focus();
    const dimmedOnFocus = document.querySelectorAll('.am-dd .is-dimmed').length;

    dbNode.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    const enterOpened = shown(pop);
    const enterPinned = dbNode.getAttribute('aria-pressed');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    const escClosed = !shown(pop);

    dbNode.focus();
    dbNode.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    const spaceOpened = shown(pop);
    const spacePinned = dbNode.getAttribute('aria-pressed');

    [...pop.querySelectorAll('.am-remark-kind')].find((b) => b.dataset.kind === 'concern').click();
    pop.querySelector('textarea').value = 'Check backup retention';
    pop.querySelector('.am-btn').click();

    await new Promise((r) => setTimeout(r, 250));
    const dbCs = getComputedStyle(dbNode);
    const gwCs = getComputedStyle(gwNode);
    const probe = document.createElement('div');
    probe.style.borderLeft = '3px solid var(--err)';
    probe.style.background = 'var(--err-bg)';
    document.querySelector('.am-dd').append(probe);
    const errCs = getComputedStyle(probe);
    const expectedErrBorder = errCs.borderLeftColor;
    const expectedErrBg = errCs.backgroundColor;
    probe.remove();

    remarkBtn.click();
    return {
      dimmedOnFocus,
      enterOpened,
      enterPinned,
      escClosed,
      spaceOpened,
      spacePinned,
      dbMarked: dbNode.classList.contains('am-mark'),
      dbBorderWidth: dbCs.borderLeftWidth,
      dbBorderColor: dbCs.borderLeftColor,
      dbBg: dbCs.backgroundColor,
      gwBg: gwCs.backgroundColor,
      expectedErrBorder,
      expectedErrBg,
      tabindexAfterExit: dbNode.getAttribute('tabindex'),
    };
  })()`);

  assert.equal(result.dimmedOnFocus, 0);
  assert.equal(result.enterOpened, true);
  assert.equal(result.enterPinned, 'false');
  assert.equal(result.escClosed, true);
  assert.equal(result.spaceOpened, true);
  assert.equal(result.spacePinned, 'false');
  assert.equal(result.dbMarked, true);
  assert.equal(result.dbBorderWidth, '3px');
  assert.equal(result.dbBorderColor, result.expectedErrBorder);
  assert.equal(result.dbBg, result.expectedErrBg);
  assert.notEqual(result.dbBg, result.gwBg);
  assert.equal(result.tabindexAfterExit, '0');
});

test('diagram browser: remark popover Escape preserves explore pin on first press, clears on second, and preserves .am-mark on pinned/selected/table', { skip: SKIP }, async () => {
  const extraFile = join(tmp, 'mark-escape.html');
  const draft = `---
title: Remark Mark & Escape
lang: en
---
## A Diagram
\`\`\`diagram
<div class="am-dd" data-dd-explore>
  <div class="am-dd-stage">
    <div class="am-dd-node" data-dd-node="gw" tabindex="0">Gateway</div>
    <div class="am-dd-node am-dd-node--accent" data-dd-node="api" tabindex="0">API Router</div>
  </div>
  <dl class="am-dd-details">
    <div class="am-dd-detail" data-dd-detail="api"><dt>API Router</dt><dd>Routes calls.</dd></div>
  </dl>
  <table>
    <thead><tr><th>Service</th><th>Port</th></tr></thead>
    <tbody><tr><td>API</td><td>443</td></tr></tbody>
  </table>
</div>
\`\`\`
`;
  writeFileSync(extraFile, renderDoc(draft).html);
  await load(extraFile);
  await evaluate('localStorage.clear()');
  await load(extraFile);
  assert.deepEqual(await evaluate('window.__errors'), []);

  // Pin node, open remark popover on it, then verify first Escape closes popover while keeping pin.
  await evaluate(`(() => {
    document.querySelector('[data-dd-node="api"]').click();
    document.querySelector('.am-btn--remark').click();
    document.querySelector('[data-dd-node="api"]').click();
  })()`);
  const popOpen = await evaluate('!document.querySelector(".am-remark-pop").hidden && document.querySelector("[data-dd-node=\\"api\\"]").getAttribute("aria-pressed") === "true"');
  assert.equal(popOpen, true, 'remark popover opened while api node is pinned');

  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });

  const afterFirstEsc = await evaluate(`(() => ({
    popHidden: document.querySelector('.am-remark-pop').hidden,
    apiPressed: document.querySelector('[data-dd-node="api"]').getAttribute('aria-pressed'),
    dimmedCount: document.querySelectorAll('.am-dd .is-dimmed').length,
  }))()`);
  assert.equal(afterFirstEsc.popHidden, true, 'first Escape closed .am-remark-pop');
  assert.equal(afterFirstEsc.apiPressed, 'true', 'first Escape kept explore pin intact');
  assert.ok(afterFirstEsc.dimmedCount > 0, 'first Escape kept explore dimming intact');

  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });

  const afterSecondEsc = await evaluate(`(() => ({
    apiPressed: document.querySelector('[data-dd-node="api"]').getAttribute('aria-pressed'),
    dimmedCount: document.querySelectorAll('.am-dd .is-dimmed').length,
  }))()`);
  assert.equal(afterSecondEsc.apiPressed, 'false', 'second Escape cleared explore pin');
  assert.equal(afterSecondEsc.dimmedCount, 0, 'second Escape cleared explore dimming');

  // Mark pinned node, selected detail, and table inside .am-dd and verify computed styles.
  const styles = await evaluate(`(async () => {
    const pop = document.querySelector('.am-remark-pop');
    const markEl = (el, kind) => {
      el.click();
      [...pop.querySelectorAll('.am-remark-kind')].find((b) => b.dataset.kind === kind).click();
      pop.querySelector('.am-btn').click();
    };
    const apiNode = document.querySelector('[data-dd-node="api"]');
    const apiDetail = document.querySelector('[data-dd-detail="api"]');
    const tbl = document.querySelector('.am-dd table');
    markEl(apiNode, 'keep');
    markEl(apiDetail, 'suggestion');
    markEl(tbl, 'keep');
    document.querySelector('.am-btn--remark').click();
    apiNode.click();

    const probe = (borderVar, bgVar) => {
      const d = document.createElement('div');
      d.style.borderLeft = \`3px solid var(\${borderVar})\`;
      d.style.background = \`var(\${bgVar})\`;
      document.querySelector('.am-dd').append(d);
      const cs = getComputedStyle(d);
      const out = { border: cs.borderLeftColor, bg: cs.backgroundColor };
      d.remove();
      return out;
    };
    const ok = probe('--ok', '--ok-bg');
    const warn = probe('--warn', '--warn-bg');
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 30));
      if (getComputedStyle(apiNode).borderLeftColor === ok.border && getComputedStyle(apiDetail).borderLeftColor === warn.border) break;
    }
    const nodeCs = getComputedStyle(apiNode);
    const detailCs = getComputedStyle(apiDetail);
    const tblCs = getComputedStyle(tbl);
    return {
      ok,
      warn,
      nodePinned: apiNode.getAttribute('aria-pressed'),
      nodeBorderWidth: nodeCs.borderLeftWidth,
      nodeBorderColor: nodeCs.borderLeftColor,
      nodeBg: nodeCs.backgroundColor,
      detailSelected: apiDetail.classList.contains('is-selected'),
      detailBorderWidth: detailCs.borderLeftWidth,
      detailBorderColor: detailCs.borderLeftColor,
      detailBg: detailCs.backgroundColor,
      tblMarked: tbl.classList.contains('am-mark'),
      tblBorderWidth: tblCs.borderLeftWidth,
      tblBorderColor: tblCs.borderLeftColor,
      tblBg: tblCs.backgroundColor,
    };
  })()`);

  assert.equal(styles.nodePinned, 'true');
  assert.equal(styles.nodeBorderWidth, '3px');
  assert.equal(styles.nodeBorderColor, styles.ok.border);
  assert.equal(styles.nodeBg, styles.ok.bg);
  assert.equal(styles.detailSelected, true);
  assert.equal(styles.detailBorderWidth, '3px');
  assert.equal(styles.detailBorderColor, styles.warn.border);
  assert.equal(styles.detailBg, styles.warn.bg);
  assert.equal(styles.tblMarked, true);
  assert.equal(styles.tblBorderWidth, '3px');
  assert.equal(styles.tblBorderColor, styles.ok.border);
  assert.equal(styles.tblBg, 'rgba(0, 0, 0, 0)');
});

test('diagram browser: active SVG wire group styles path only without leaking stroke onto polygon/text and fills marker path', { skip: SKIP }, async () => {
  const svgFile = join(tmp, 'wires-svg.html');
  const draft = `---
title: SVG Wires
lang: en
---
## A Wires
\`\`\`diagram
<div class="am-dd" data-dd-explore>
  <div class="am-dd-stage am-dd-stage--coords">
    <svg class="am-dd-wires" aria-hidden="true" viewBox="0 0 600 120">
      <defs>
        <marker id="arrow" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto" data-dd-from="gw" data-dd-to="api">
          <path d="M0,0 L6,3 L0,6 Z"/>
        </marker>
      </defs>
      <g data-dd-from="gw" data-dd-to="api">
        <path d="M120 60 L260 60" marker-end="url(#arrow)"/>
        <polygon points="260,60 250,55 250,65"/>
        <text x="190" y="50">HTTP</text>
      </g>
    </svg>
    <div class="am-dd-node" data-dd-node="gw" tabindex="0">Gateway</div>
    <div class="am-dd-node" data-dd-node="api" tabindex="0">API</div>
  </div>
</div>
\`\`\`
`;
  writeFileSync(svgFile, renderDoc(draft).html);
  await load(svgFile);
  assert.deepEqual(await evaluate('window.__errors'), []);

  const res = await evaluate(`(() => {
    document.querySelector('[data-dd-node="gw"]').click();
    const probe = document.createElement('div');
    probe.style.color = 'var(--accent)';
    document.querySelector('.am-dd').append(probe);
    const accent = getComputedStyle(probe).color;
    probe.remove();

    const g = document.querySelector('.am-dd-wires g');
    const path = g.querySelector('path');
    const poly = g.querySelector('polygon');
    const text = g.querySelector('text');
    const marker = document.querySelector('.am-dd-wires marker');
    const markerPath = marker.querySelector('path');
    const gCs = getComputedStyle(g);
    const pathCs = getComputedStyle(path);
    const polyCs = getComputedStyle(poly);
    const textCs = getComputedStyle(text);
    const markerPathCs = getComputedStyle(markerPath);
    return {
      accent,
      gActive: g.classList.contains('is-active'),
      markerActive: marker.classList.contains('is-active'),
      gOutlineStyle: gCs.outlineStyle,
      pathOutlineStyle: pathCs.outlineStyle,
      pathStroke: pathCs.stroke,
      pathWidth: pathCs.strokeWidth,
      polyFill: polyCs.fill,
      polyStroke: polyCs.stroke,
      textStroke: textCs.stroke,
      textWidth: textCs.strokeWidth,
      markerPathFill: markerPathCs.fill,
      markerPathWidth: markerPathCs.strokeWidth,
    };
  })()`);

  assert.equal(res.gActive, true);
  assert.equal(res.markerActive, true);
  assert.equal(res.gOutlineStyle, 'none');
  assert.equal(res.pathOutlineStyle, 'none');
  assert.equal(res.pathStroke, res.accent);
  assert.equal(res.pathWidth, '2px');
  assert.equal(res.polyFill, res.accent);
  assert.equal(res.polyStroke, 'none');
  assert.equal(res.textStroke, 'none');
  assert.notEqual(res.textWidth, '2px');
  assert.equal(res.markerPathFill, res.accent);
  assert.notEqual(res.markerPathWidth, '2px');
});

test('diagram browser: clipboard rasterize and writePngSlices keep root[data-dd-ui], hide child controls, restore opacity, and unclip .am-dd/.am-dd-plot', { skip: SKIP }, async () => {
  const expFile = join(tmp, 'dd-export.html');
  const draft = `---
title: Diagram Export
lang: en
---
## A Tabs & Plot
\`\`\`diagram
<div class="am-dd" data-dd-tabs data-dd-ui hidden>
  <div class="am-dd-tabs" role="tablist">
    <button class="am-dd-tab" type="button" role="tab" data-dd-tab="a" aria-selected="true">Plot</button>
    <button class="am-dd-tab" type="button" role="tab" data-dd-tab="b" aria-selected="false">Notes</button>
  </div>
  <div class="am-dd-tab-panel" data-dd-tab-panel="a">
    <div class="am-dd-plot">
      <svg viewBox="0 0 1400 80" width="1400" height="80" style="min-width: 1400px"><rect width="1400" height="80" fill="currentColor"/></svg>
    </div>
    <div class="am-dd-card">Plot summary</div>
  </div>
  <div class="am-dd-tab-panel" data-dd-tab-panel="b" hidden>Panel B</div>
</div>
\`\`\`
## B Explore
\`\`\`diagram
<div class="am-dd" data-dd-explore>
  <div class="am-dd-toolbar" data-dd-ui hidden>
    <button type="button" data-dd-reset>Reset</button>
  </div>
  <div class="am-dd-stage">
    <div class="am-dd-node" data-dd-node="gw" tabindex="0">Gateway</div>
    <div class="am-dd-node" data-dd-node="db" tabindex="0">Database</div>
  </div>
</div>
\`\`\`
`;
  writeFileSync(expFile, renderDoc(draft).html);
  await load(expFile);
  assert.deepEqual(await evaluate('window.__errors'), []);

  const clip = await evaluate(`(async () => {
    const rootWithUi = document.querySelector('.am-dd[data-dd-tabs][data-dd-ui]');
    const initiallyShown = !rootWithUi.hidden;
    const plotHadMoreRight = document.querySelector('.am-dd-plot').classList.contains('am-more-right');
    document.querySelector('[data-dd-node="gw"]').click();

    let svgSrc = null;
    let captured = null;
    const origSrc = Object.getOwnPropertyDescriptor(Image.prototype, 'src');
    Object.defineProperty(Image.prototype, 'src', {
      set(val) {
        if (typeof val === 'string' && val.startsWith('data:image/svg+xml')) svgSrc = decodeURIComponent(val.split(',')[1]);
        origSrc.set.call(this, val);
      },
      get() { return origSrc.get.call(this); },
      configurable: true,
    });
    try {
      Object.defineProperty(navigator.clipboard, 'write', { configurable: true, value: async (items) => { captured = items; } });
    } catch {
      navigator.clipboard.write = async (items) => { captured = items; };
    }
    document.querySelector('[data-export="copy"]').click();
    for (let i = 0; i < 200 && (!captured || !svgSrc); i++) await new Promise((r) => setTimeout(r, 50));
    Object.defineProperty(Image.prototype, 'src', origSrc);

    const blob = captured ? await captured[0].getType('image/png') : null;
    const buf = blob ? new Uint8Array(await blob.arrayBuffer()) : [];
    const doc = svgSrc ? new DOMParser().parseFromString(svgSrc, 'image/svg+xml') : null;
    return {
      initiallyShown,
      png: buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47,
      hasRootUi: Boolean(doc?.querySelector('.am-dd[data-dd-tabs][data-dd-ui]')),
      hasChildUi: Boolean(doc?.querySelector('.am-dd-toolbar[data-dd-ui]')),
      hasReset: Boolean(doc?.querySelector('[data-dd-reset]')),
      dbOpacity: doc?.querySelector('[data-dd-node="db"]')?.style?.opacity ?? null,
      ddOverflow: doc?.querySelector('.am-dd')?.style?.overflow ?? null,
      plotOverflow: doc?.querySelector('.am-dd-plot')?.style?.overflow ?? null,
      plotMask: doc?.querySelector('.am-dd-plot')?.style?.maskImage ?? null,
      plotHadMoreRight,
    };
  })()`);

  assert.equal(clip.initiallyShown, true);
  assert.equal(clip.plotHadMoreRight, true);
  assert.equal(clip.png, true);
  assert.equal(clip.hasRootUi, true);
  assert.equal(clip.hasChildUi, false);
  assert.equal(clip.hasReset, false);
  assert.equal(clip.dbOpacity, '1');
  assert.equal(clip.ddOverflow, 'visible');
  assert.equal(clip.plotOverflow, 'visible');
  assert.equal(clip.plotMask, 'none');

  const pngDir = join(tmp, 'dd-pngs');
  const slices = await writePngSlices({ page: send, evaluate }, expFile, pngDir);
  assert.ok(slices.length >= 1, 'writePngSlices wrote at least one PNG slice');
  const bytes = readFileSync(slices[0]);
  assert.deepEqual([...bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

  const pngDom = await evaluate(`(() => {
    const rootUi = document.querySelector('.am-dd[data-dd-tabs][data-dd-ui]');
    const childUi = document.querySelector('.am-dd-toolbar[data-dd-ui]');
    const resetBtn = document.querySelector('[data-dd-reset]');
    const dbNode = document.querySelector('[data-dd-node="db"]');
    const plot = document.querySelector('.am-dd-plot');
    return {
      rootUiDisplay: getComputedStyle(rootUi).display,
      childUiDisplay: getComputedStyle(childUi).display,
      resetDisplay: getComputedStyle(resetBtn).display,
      dbOpacity: getComputedStyle(dbNode).opacity,
      rootOverflow: getComputedStyle(rootUi).overflow,
      rootOverflowX: getComputedStyle(rootUi).overflowX,
      plotOverflow: getComputedStyle(plot).overflow,
      plotOverflowX: getComputedStyle(plot).overflowX,
      plotMask: getComputedStyle(plot).maskImage,
    };
  })()`);

  assert.notEqual(pngDom.rootUiDisplay, 'none');
  assert.equal(pngDom.childUiDisplay, 'none');
  assert.equal(pngDom.resetDisplay, 'none');
  assert.equal(pngDom.dbOpacity, '1');
  assert.equal(pngDom.rootOverflow, 'visible');
  assert.equal(pngDom.rootOverflowX, 'visible');
  assert.equal(pngDom.plotOverflow, 'visible');
  assert.equal(pngDom.plotOverflowX, 'visible');
  assert.equal(pngDom.plotMask, 'none');
});

test('diagram browser: overflowing .am-dd never masks .am-dd-details while .am-dd-plot keeps scroll fade cues and focus-visible keeps 2px offset', { skip: SKIP }, async () => {
  const overflowFile = join(tmp, 'dd-overflow-focus.html');
  const draft = `---
title: Overflow & Focus
lang: en
---
## A Overflowing stage & plot
\`\`\`diagram
<div class="am-dd" data-dd-explore>
  <div class="am-dd-stage am-dd-stage--coords" style="--dd-w: 960px">
    <div class="am-dd-node" data-dd-node="gw" tabindex="0">Gateway</div>
    <div class="am-dd-node am-dd-node--accent" data-dd-node="api" tabindex="0">API Router</div>
  </div>
  <div class="am-dd-plot">
    <svg viewBox="0 0 1200 80" width="1200" height="80" style="min-width: 1200px"><rect width="1200" height="80" fill="currentColor"/></svg>
  </div>
  <dl class="am-dd-details">
    <div class="am-dd-detail" data-dd-detail="gw"><dt>Gateway</dt><dd>Terminates TLS.</dd></div>
    <div class="am-dd-detail" data-dd-detail="api"><dt>API Router</dt><dd>Routes traffic.</dd></div>
  </dl>
</div>
\`\`\`
`;
  writeFileSync(overflowFile, renderDoc(draft).html);
  await send('Emulation.setDeviceMetricsOverride', { width: 760, height: 900, deviceScaleFactor: 1, mobile: false });
  try {
    await load(overflowFile);
    assert.deepEqual(await evaluate('window.__errors'), []);
    await evaluate('new Promise((r) => setTimeout(r, 150))');

    const scrollState = await evaluate(`(() => {
      const dd = document.querySelector('.am-dd');
      const details = document.querySelector('.am-dd-details');
      const plot = document.querySelector('.am-dd-plot');
      const initial = {
        ddOverflows: dd.scrollWidth > dd.clientWidth,
        ddMoreRight: dd.classList.contains('am-more-right'),
        ddMoreLeft: dd.classList.contains('am-more-left'),
        ddMask: getComputedStyle(dd).maskImage,
        detailsMask: getComputedStyle(details).maskImage,
        plotOverflows: plot.scrollWidth > plot.clientWidth,
        plotMoreRight: plot.classList.contains('am-more-right'),
        plotMask: getComputedStyle(plot).maskImage,
      };
      dd.classList.add('am-more-right');
      const forcedDdMask = getComputedStyle(dd).maskImage;
      dd.classList.remove('am-more-right');
      return { ...initial, forcedDdMask };
    })()`);

    assert.equal(scrollState.ddOverflows, true);
    assert.equal(scrollState.ddMoreRight, false, '.am-dd does not receive .am-more-right');
    assert.equal(scrollState.ddMoreLeft, false, '.am-dd does not receive .am-more-left');
    assert.equal(scrollState.ddMask, 'none');
    assert.equal(scrollState.forcedDdMask, 'none', '.am-dd.am-more-right defensively keeps maskImage none');
    assert.equal(scrollState.detailsMask, 'none');
    assert.equal(scrollState.plotOverflows, true);
    assert.equal(scrollState.plotMoreRight, true, '.am-dd-plot receives .am-more-right');
    assert.notEqual(scrollState.plotMask, 'none');

    // Keyboard focus via Tab on pinned [data-dd-node] preserves full --accent outline and 2px offset.
    await evaluate('document.querySelector(\'[data-dd-node="api"]\').click()');
    await evaluate('document.querySelector(\'[data-dd-node="gw"]\').focus()');
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    const focusState = await evaluate(`(() => {
      const api = document.querySelector('[data-dd-node="api"]');
      const probe = document.createElement('div');
      probe.style.color = 'var(--accent)';
      document.querySelector('.am-dd').append(probe);
      const accent = getComputedStyle(probe).color;
      probe.remove();
      const cs = getComputedStyle(api);
      return {
        accent,
        activeElIsApi: document.activeElement === api,
        apiPressed: api.getAttribute('aria-pressed'),
        focusVisible: api.matches(':focus-visible'),
        isActive: api.classList.contains('is-active'),
        outlineColor: cs.outlineColor,
        outlineOffset: cs.outlineOffset,
      };
    })()`);
    assert.equal(focusState.activeElIsApi, true);
    assert.equal(focusState.apiPressed, 'true');
    assert.equal(focusState.focusVisible, true);
    assert.equal(focusState.isActive, true);
    assert.equal(focusState.outlineColor, focusState.accent);
    assert.equal(focusState.outlineOffset, '2px');
  } finally {
    await send('Emulation.clearDeviceMetricsOverride');
  }
});
