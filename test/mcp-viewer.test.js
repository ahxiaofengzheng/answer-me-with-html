import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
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

async function mountBundledViewer({ hostCapabilities = { message: { text: {} } }, onToolCall } = {}) {
  const html = await buildViewerHtml({ minify: false });
  const scriptMatch = html.match(/<script>([\s\S]*)<\/script>\s*<\/body>/i);
  assert.ok(scriptMatch, 'bundled viewer script block present');

  const makeEl = (tag, id = '') => {
    const listeners = {};
    const attrs = {};
    const children = [];
    const el = {
      tagName: tag.toUpperCase(),
      id,
      hidden: false,
      className: '',
      type: '',
      textContent: '',
      value: '',
      style: { cssText: '', height: '', setProperty() {}, removeProperty() {}, getPropertyValue: () => '' },
      classList: { contains: () => false, add() {}, remove() {} },
      attributes: [],
      children,
      get childNodes() { return children; },
      append(...nodes) { children.push(...nodes); },
      appendChild(node) { children.push(node); return node; },
      replaceChildren(...nodes) { children.length = 0; children.push(...nodes); },
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return attrs[k] ?? null; },
      removeAttribute(k) { delete attrs[k]; },
      getBoundingClientRect() { return { width: 800, height: 600 }; },
      addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
      removeEventListener(type, fn) {
        if (!listeners[type]) return;
        listeners[type] = listeners[type].filter((f) => f !== fn);
      },
      dispatchEvent(ev) {
        for (const fn of [...(listeners[ev.type] ?? [])]) fn(ev);
      },
      click() {
        for (const fn of [...(listeners.click ?? [])]) fn({ target: el });
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = (n) => {
          if (sel === 'button' && n.tagName === 'BUTTON') out.push(n);
          if (sel === 'span' && n.tagName === 'SPAN') out.push(n);
          for (const c of n.children ?? []) walk(c);
        };
        walk(el);
        return out;
      },
      querySelector(sel) {
        return el.querySelectorAll(sel)[0] ?? null;
      },
      closest() { return null; },
    };
    return el;
  };

  const elements = {
    'am-mount': makeEl('div', 'am-mount'),
    'am-page-style': makeEl('style', 'am-page-style'),
    'am-viewer-status': makeEl('div', 'am-viewer-status'),
    'am-viewer-empty': makeEl('div', 'am-viewer-empty'),
  };
  const docEl = makeEl('html');
  const doc = {
    title: 'Viewer',
    documentElement: docEl,
    head: makeEl('head'),
    body: makeEl('body'),
    getElementById: (id) => elements[id] ?? null,
    createElement: (tag) => makeEl(tag),
    importNode: (node) => node,
    querySelectorAll: () => [],
    addEventListener(type, fn) { doc.body.addEventListener(type, fn); },
  };

  const toolCalls = [];
  let initializedDone;
  const ready = new Promise((res) => { initializedDone = res; });
  const winListeners = {};
  const win = {
    document: doc,
    innerWidth: 800,
    addEventListener(type, fn) { (winListeners[type] ??= []).push(fn); },
    removeEventListener(type, fn) {
      if (winListeners[type]) winListeners[type] = winListeners[type].filter((f) => f !== fn);
    },
    dispatchEvent(ev) {
      for (const fn of [...(winListeners[ev.type] ?? [])]) fn(ev);
    },
    parent: {
      postMessage(msg) {
        const emit = (payload) => {
          queueMicrotask(() => {
            for (const fn of [...(winListeners.message ?? [])]) fn({ data: payload, source: win.parent });
          });
        };
        if (msg?.method === 'ui/initialize') {
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2026-01-26',
              hostInfo: { name: 'test-host', version: '1.0.0' },
              hostCapabilities,
              hostContext: {},
            },
          });
        } else if (msg?.method === 'ui/notifications/initialized') {
          initializedDone();
        } else if (msg?.method === 'tools/call') {
          toolCalls.push(JSON.parse(JSON.stringify({ name: msg.params.name, arguments: msg.params.arguments })));
          Promise.resolve(onToolCall?.(msg.params)).then((result) => {
            emit({ jsonrpc: '2.0', id: msg.id, result: result ?? { content: [], structuredContent: {} } });
          });
        }
      },
    },
  };
  win.window = win;

  class FakeDOMParser {
    parseFromString() {
      return {
        documentElement: { attributes: [{ name: 'data-mode', value: 'light' }] },
        head: { querySelectorAll: () => [] },
        body: { childNodes: [makeEl('main')] },
        title: 'Mounted Test Page',
      };
    }
  }
  class FakeObserver { observe() {} disconnect() {} }

  const context = {
    window: win,
    document: doc,
    DOMParser: FakeDOMParser,
    ResizeObserver: FakeObserver,
    MutationObserver: FakeObserver,
    IntersectionObserver: FakeObserver,
    AbortController,
    AbortSignal,
    Proxy,
    structuredClone,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: (fn) => setTimeout(() => fn(0), 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    console: { ...console, debug() {} },
    navigator: {},
    URL,
  };
  runInNewContext(scriptMatch[1], context);
  await Promise.race([
    ready,
    new Promise((_, rej) => setTimeout(() => rej(new Error('viewer initialize timeout')), 2000)),
  ]);

  const sendToolResult = async (structuredContent) => {
    for (const fn of [...(winListeners.message ?? [])]) {
      fn({
        data: {
          jsonrpc: '2.0',
          method: 'ui/notifications/tool-result',
          params: { content: [], structuredContent },
        },
        source: win.parent,
      });
    }
    await new Promise((r) => setTimeout(r, 20));
  };

  return { win, elements, toolCalls, sendToolResult };
}

test('viewer.js: empty-state picker displays workspaceName metadata and propagates filePath across get_page, save_state, and open_browser', async () => {
  const filePath = '/tmp/RepoA/.answer-me-with-html/2026-12-20-setup/01-overview.html';
  const pageId = '2026-12-20-setup/01-overview';

  // 1. Interactive host: empty picker -> am_app_get_page -> mountPage -> am_app_save_state
  const interactive = await mountBundledViewer({
    hostCapabilities: { message: { text: {} } },
    onToolCall: ({ name, arguments: args }) => {
      if (name === 'am_app_get_page') {
        return {
          content: [{ type: 'text', text: 'Overview' }],
          structuredContent: {
            pageId: args.pageId,
            filePath: args.filePath,
            title: 'RepoA Overview',
            html: '<!doctype html><html><head></head><body><main>Hi</main></body></html>',
            state: {},
          },
        };
      }
      return { content: [], structuredContent: {} };
    },
  });

  await interactive.sendToolResult({
    empty: true,
    recentPages: [{
      pageId,
      title: 'RepoA Overview',
      fileName: '01-overview.html',
      filePath,
      session: '2026-12-20-setup',
      workspaceName: 'RepoA',
    }],
  });

  const emptyEl = interactive.elements['am-viewer-empty'];
  const metaSpan = emptyEl.querySelector('span');
  assert.equal(metaSpan?.textContent, 'RepoA · 2026-12-20-setup');

  const pickBtn = emptyEl.querySelector('button');
  assert.ok(pickBtn);
  pickBtn.click();
  await new Promise((r) => setTimeout(r, 20));

  assert.deepEqual(interactive.toolCalls[0], {
    name: 'am_app_get_page',
    arguments: { pageId, filePath },
  });

  await interactive.win.__amMcp.saveState({ reply: { comments: { A: 'Note' } } });
  assert.deepEqual(interactive.toolCalls[1], {
    name: 'am_app_save_state',
    arguments: { pageId, filePath, patch: { reply: { comments: { A: 'Note' } } } },
  });

  // 2. needsFetch on interactive host forwards filePath to am_app_get_page
  await interactive.sendToolResult({
    pageId,
    filePath,
    needsFetch: true,
  });
  assert.deepEqual(interactive.toolCalls[2], {
    name: 'am_app_get_page',
    arguments: { pageId, filePath },
  });

  // 3. Fallback host (no message capability): mountPage passes filePath to am_app_open_browser
  const fallback = await mountBundledViewer({
    hostCapabilities: {},
    onToolCall: () => ({
      content: [],
      structuredContent: { opened: true, brokerUrl: 'http://127.0.0.1:4321/p/tok/01-overview.html' },
    }),
  });
  await fallback.sendToolResult({
    pageId,
    filePath,
    title: 'RepoA Overview',
    renderId: 'render-ws-1',
    autoOpen: true,
    html: '<!doctype html><html><body><main>Hi</main></body></html>',
  });

  assert.deepEqual(fallback.toolCalls[0], {
    name: 'am_app_open_browser',
    arguments: { pageId, renderId: 'render-ws-1', filePath },
  });

  const openBtn = fallback.elements['am-mount'].querySelector('button');
  assert.ok(openBtn);
  openBtn.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(fallback.toolCalls[1], {
    name: 'am_app_open_browser',
    arguments: { pageId, filePath },
  });
});
