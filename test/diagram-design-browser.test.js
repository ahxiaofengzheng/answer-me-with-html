// Browser seam for diagram-design HTML diagrams: explore filtering & pinning, drag-selection quoting,
// and node-level Remark targeting in headless Chrome. Runs only with AM_E2E=1 like test/reply-browser.test.js.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { connect, devtoolsUrl, findChrome } from '../src/video/export.js';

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

  const state = await evaluate(`(() => {
    const toolbar = document.querySelector('[data-dd-ui]');
    const asyncCb = document.querySelector('[data-dd-filter="async"]');
    asyncCb.checked = false;
    asyncCb.dispatchEvent(new Event('change', { bubbles: true }));
    const filteredAsync = [...document.querySelectorAll('[data-dd-kind="async"]')].every((el) => el.classList.contains('is-filtered'));
    const syncVisible = [...document.querySelectorAll('[data-dd-kind="sync"]')].every((el) => !el.classList.contains('is-filtered'));

    const api = document.querySelector('[data-dd-node="api"]');
    api.click();
    const pinned = {
      toolbarShown: !toolbar.hidden,
      filteredAsync,
      syncVisible,
      apiPressed: api.getAttribute('aria-pressed'),
      gwDimmed: document.querySelector('[data-dd-node="gw"]').classList.contains('is-dimmed'),
      dbDimmed: document.querySelector('[data-dd-node="db"]').classList.contains('is-dimmed'),
      detailSelected: document.querySelector('[data-dd-detail="api"]').classList.contains('is-selected'),
      status: document.querySelector('[data-dd-status]').textContent,
    };

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return {
      ...pinned,
      afterEscPressed: api.getAttribute('aria-pressed'),
      afterEscDetail: document.querySelector('[data-dd-detail="api"]').classList.contains('is-selected'),
      afterEscDimmed: document.querySelectorAll('.am-dd .is-dimmed').length,
    };
  })()`);

  assert.equal(state.toolbarShown, true);
  assert.equal(state.filteredAsync, true);
  assert.equal(state.syncVisible, true);
  assert.equal(state.apiPressed, 'true');
  assert.equal(state.gwDimmed, false);
  assert.equal(state.dbDimmed, true);
  assert.equal(state.detailSelected, true);
  assert.match(state.status, /API Router.*pinned/i);
  assert.equal(state.afterEscPressed, 'false');
  assert.equal(state.afterEscDetail, false);
  assert.equal(state.afterEscDimmed, 0);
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

  const result = await evaluate(`(() => {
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

    document.querySelector('[data-am="reply"]').click();
    const reply = document.querySelector('dialog.am-reply textarea').value;

    return {
      toolbarOpened,
      ...afterClick,
      nodeMarked: apiNode.classList.contains('am-mark'),
      titleMarked: apiTitle.classList.contains('am-mark'),
      detailMarked: document.querySelector('[data-dd-detail="gw"]').classList.contains('am-mark'),
      dtMarked: gwDt.classList.contains('am-mark'),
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
  assert.match(result.reply, /## Remarks/);
  assert.match(result.reply, /API Router/);
  assert.match(result.reply, /Should this validate JWT expiry\?/);
  assert.match(result.reply, /Gateway/);
});
