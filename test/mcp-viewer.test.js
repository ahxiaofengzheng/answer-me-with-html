import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildViewerHtml } from '../src/mcp-viewer/build.js';
import { createMountScope, extractPageParts, clearMountedPage } from '../src/mcp-viewer/mount.js';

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
  for (const rel of ['src/mcp-viewer/mount.js', 'src/mcp-viewer/viewer.js']) {
    const code = readFileSync(`${ROOT}/${rel}`, 'utf8');
    assert.doesNotMatch(code, /\beval\s*\(|\bnew\s+Function\s*\(/);
  }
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
