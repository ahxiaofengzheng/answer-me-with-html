import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildViewerHtml } from '../src/mcp-viewer/build.js';
import { createMountScope, extractPageParts, clearMountedPage } from '../src/mcp-viewer/mount.js';
import { renderBrowserFallback } from '../src/mcp-viewer/fallback.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

test('viewer bundle: produces self-contained HTML without external assets or script tag breaks', async () => {
  const html = await buildViewerHtml();
  assert.match(html, /^<!doctype html>/i);
  assert.ok(Buffer.byteLength(html, 'utf8') < 10 * 1024 * 1024);
  assert.ok(html.includes('id="am-mount"'));
  assert.ok(html.includes('id="am-page-style"'));
  assert.doesNotMatch(html, /<(?:script|link)\b[^>]*(?:src|href)=["']?(?:https?:)?\/\//i);
  // Only the single closing </script> tag at the end of the viewer document.
  assert.equal(html.match(/<\/script>/gi)?.length, 1);
  for (const rel of ['src/mcp-viewer/mount.js', 'src/mcp-viewer/fallback.js', 'src/mcp-viewer/viewer.js']) {
    const code = readFileSync(`${ROOT}/${rel}`, 'utf8');
    assert.doesNotMatch(code, /\beval\s*\(|\bnew\s+Function\s*\(/);
  }
  assert.ok(html.includes('Opened in browser'));
  assert.ok(html.includes('am_app_open_browser'));
});

test('createMountScope: tracks listeners, timers, and observers and tears all down on dispose', () => {
  const listeners = [];
  const makeTarget = (name) => ({
    name,
    addEventListener(type, fn, opts) { listeners.push({ name, type, fn, opts, active: true }); },
    removeEventListener(type, fn) {
      for (const l of listeners) if (l.name === name && l.type === type && l.fn === fn) l.active = false;
    },
  });
  const realWindow = makeTarget('window');
  const realDoc = makeTarget('document');
  let clearedTimers = 0;
  let disconnected = 0;
  class FakeObserver {
    observe() {}
    disconnect() { disconnected += 1; }
  }
  const scope = createMountScope({
    win: realWindow,
    doc: realDoc,
    timers: {
      setTimeout: () => 101,
      clearTimeout: () => { clearedTimers += 1; },
      setInterval: () => 202,
      clearInterval: () => { clearedTimers += 1; },
      requestAnimationFrame: () => 303,
      cancelAnimationFrame: () => { clearedTimers += 1; },
    },
    observers: { ResizeObserver: FakeObserver, MutationObserver: FakeObserver, IntersectionObserver: FakeObserver },
  });

  const handler = () => {};
  scope.win.addEventListener('resize', handler);
  scope.doc.addEventListener('keydown', handler, true);
  scope.setTimeout(() => {}, 500);
  scope.setInterval(() => {}, 500);
  scope.requestAnimationFrame(() => {});
  new scope.ResizeObserver(() => {}).observe({});
  new scope.MutationObserver(() => {}).observe({});
  new scope.IntersectionObserver(() => {}).observe({});

  assert.equal(listeners.length, 2);
  assert.ok(listeners[0].opts?.signal instanceof AbortSignal);
  assert.equal(listeners[0].opts.signal.aborted, false);
  assert.equal(listeners[1].opts.capture, true);
  assert.equal(listeners[1].opts.signal.aborted, false);

  scope.dispose();
  assert.equal(listeners[0].opts.signal.aborted, true);
  assert.equal(listeners[1].opts.signal.aborted, true);
  assert.equal(clearedTimers, 3);
  assert.equal(disconnected, 3);
});

test('extractPageParts: copies html root attributes, inline styles, and body elements while stripping scripts', () => {
  const attrs = [
    { name: 'lang', value: 'zh-CN' },
    { name: 'data-theme', value: 'blueprint' },
    { name: 'data-mode', value: 'dark' },
    { name: 'data-style', value: '80' },
  ];
  const fakeScript = { tagName: 'SCRIPT' };
  const fakeMain = { tagName: 'MAIN', id: 'main' };
  const fakeDoc = {
    documentElement: { attributes: attrs },
    head: { querySelectorAll: (sel) => (sel === 'style' ? [{ textContent: 'body{color:red}' }] : []) },
    body: { childNodes: [fakeMain, fakeScript] },
  };
  const parts = extractPageParts('<fake>', { parseFromString: () => fakeDoc });
  assert.deepEqual(parts.rootAttrs, { lang: 'zh-CN', 'data-theme': 'blueprint', 'data-mode': 'dark', 'data-style': '80' });
  assert.equal(parts.css, 'body{color:red}');
  assert.deepEqual(parts.bodyNodes, [fakeMain]);
});

test('clearMountedPage: removes quote popover alongside reply and remark overlays', () => {
  let removed = [];
  const overlay = (sel) => ({ remove() { removed.push(sel); } });
  const fakeDoc = {
    querySelectorAll(sel) {
      assert.match(sel, /\.am-quote-pop/);
      return [overlay('quote-pop')];
    },
    body: { className: 'x', style: { cssText: 'x' } },
    documentElement: { removeAttribute() {}, classList: { remove() {} }, style: { removeProperty() {} } },
  };
  clearMountedPage({ win: {}, doc: fakeDoc, mount: { replaceChildren() {} }, styleEl: { textContent: '' } });
  assert.deepEqual(removed, ['quote-pop']);
});

function createFakeDom() {
  const makeNode = (tag) => {
    const listeners = {};
    const children = [];
    return {
      tagName: tag.toUpperCase(),
      className: '',
      type: '',
      textContent: '',
      style: { cssText: '' },
      children,
      append(...nodes) {
        children.push(...nodes);
      },
      replaceChildren(...nodes) {
        children.length = 0;
        children.push(...nodes);
      },
      addEventListener(type, fn) {
        (listeners[type] ??= []).push(fn);
      },
      click() {
        for (const fn of listeners.click ?? []) fn();
      },
    };
  };
  const doc = {
    createElement: (tag) => makeNode(tag),
  };
  const mount = makeNode('div');
  return { doc, mount };
}

test('renderBrowserFallback: renders launcher card, deduplicates auto-open per renderId, and supports manual reopen', async () => {
  const { doc, mount } = createFakeDom();
  const calls = [];
  const seen = new Set();
  const openBrowser = async (args) => {
    calls.push(args);
    return { opened: true, brokerUrl: 'http://127.0.0.1:4321/p/tok/demo.html' };
  };

  await renderBrowserFallback({
    doc,
    mount,
    payload: { pageId: 'demo', title: 'Demo Page', renderId: 'r-1', brokerUrl: '' },
    openBrowser,
    openedRenderIds: seen,
  });

  const card = mount.children[0];
  assert.ok(card);
  const h2 = card.children.find((n) => n.tagName === 'H2');
  const p = card.children.find((n) => n.tagName === 'P');
  const btn = card.children.find((n) => n.tagName === 'BUTTON');
  assert.equal(h2?.textContent, 'Opened in browser');
  assert.ok(p?.textContent.includes('Demo Page'));
  assert.equal(btn?.textContent, 'Open in Browser');
  assert.deepEqual(calls, [{ pageId: 'demo', renderId: 'r-1' }]);
  assert.ok(card.children.some((n) => n.textContent.includes('http://127.0.0.1:4321/p/tok/demo.html')));

  // Re-rendering the same renderId must not auto-open again.
  await renderBrowserFallback({
    doc,
    mount,
    payload: { pageId: 'demo', title: 'Demo Page', renderId: 'r-1' },
    openBrowser,
    openedRenderIds: seen,
  });
  assert.equal(calls.length, 1);

  // Manual button click omits renderId so server always opens.
  mount.children[0].children.find((n) => n.tagName === 'BUTTON').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls[1], { pageId: 'demo' });

  // Without renderId, no auto-open fires.
  await renderBrowserFallback({
    doc,
    mount,
    payload: { pageId: 'demo', title: 'Demo Page' },
    openBrowser,
    openedRenderIds: seen,
  });
  assert.equal(calls.length, 2);

  // New renderId auto-opens once.
  await renderBrowserFallback({
    doc,
    mount,
    payload: { pageId: 'demo', title: 'Demo Page', renderId: 'r-2' },
    openBrowser,
    openedRenderIds: seen,
  });
  assert.deepEqual(calls[2], { pageId: 'demo', renderId: 'r-2' });

  // Bounded dedup set evicts oldest after 200 unique renderIds.
  const bounded = new Set();
  for (let i = 0; i < 201; i += 1) {
    await renderBrowserFallback({
      doc,
      mount,
      payload: { pageId: 'demo', renderId: `id-${i}` },
      openBrowser: async () => ({ opened: true }),
      openedRenderIds: bounded,
    });
  }
  assert.equal(bounded.size, 200);
  assert.equal(bounded.has('id-0'), false);
  assert.equal(bounded.has('id-200'), true);

  // Rejected openBrowser shows fallback message without throwing.
  await renderBrowserFallback({
    doc,
    mount,
    payload: { pageId: 'demo', renderId: 'r-fail' },
    openBrowser: async () => { throw new Error('boom'); },
    openedRenderIds: seen,
  });
  assert.ok(mount.children[0].children.some((n) => /could not open/i.test(n.textContent)));

  // When autoOpen is false, do not auto-open or claim "Opened in browser", while manual button still opens.
  const suppressedCalls = [];
  await renderBrowserFallback({
    doc,
    mount,
    payload: { pageId: 'demo', title: 'Quiet Page', renderId: 'r-suppressed', autoOpen: false },
    openBrowser: async (args) => { suppressedCalls.push(args); return { opened: true }; },
    openedRenderIds: seen,
  });
  const sCard = mount.children[0];
  assert.equal(sCard.children.find((n) => n.tagName === 'H2')?.textContent, 'Open in browser');
  assert.match(sCard.children.find((n) => n.tagName === 'P')?.textContent, /is ready in your browser/);
  assert.equal(suppressedCalls.length, 0);
  sCard.children.find((n) => n.tagName === 'BUTTON').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(suppressedCalls, [{ pageId: 'demo' }]);
});

test('viewer.js: routes !hostCaps?.message to renderBrowserFallback and preserves interactive path', () => {
  const viewerCode = readFileSync(`${ROOT}/src/mcp-viewer/viewer.js`, 'utf8');
  assert.match(viewerCode, /renderBrowserFallback/);
  assert.match(viewerCode, /!hostCaps\?\.message/);
  assert.match(viewerCode, /am_app_open_browser/);
  assert.match(viewerCode, /runPageRuntime\(scope,\s*features\)/);
});
