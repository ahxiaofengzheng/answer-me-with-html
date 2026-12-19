// DOM extraction and isolated lifecycle scope for mounting rendered pages inside the MCP App viewer.
// Ensures repeated tool-result updates (am_render in patch mode) leave zero leaked listeners, timers, or observers.

const PAGE_ROOT_ATTRS = ['lang', 'dir', 'data-theme', 'data-mode', 'data-style', 'data-scale', 'data-resize'];
const BODY_OVERLAY_SELECTORS = 'dialog.am-reply, .am-reply-bar, .am-remark-pop, .am-quote-pop, .am-image-lightbox, .am-closing';

export function extractPageParts(html, parser = new DOMParser()) {
  const doc = parser.parseFromString(String(html), 'text/html');
  const rootAttrs = {};
  for (const attr of doc.documentElement?.attributes ?? []) {
    rootAttrs[attr.name] = attr.value;
  }
  const css = [...(doc.head?.querySelectorAll('style') ?? [])].map((s) => s.textContent ?? '').join('\n');
  const bodyNodes = [...(doc.body?.childNodes ?? [])].filter((node) => node.tagName !== 'SCRIPT');
  return { rootAttrs, css, bodyNodes, title: doc.title ?? '' };
}

export function clearMountedPage({ win = window, doc = document, mount, styleEl } = {}) {
  for (const el of doc.querySelectorAll?.(BODY_OVERLAY_SELECTORS) ?? []) el.remove();
  if (mount) mount.replaceChildren();
  if (styleEl) styleEl.textContent = '';
  if (doc.body) {
    doc.body.className = '';
    doc.body.style.cssText = '';
  }
  if (doc.documentElement) {
    for (const attr of PAGE_ROOT_ATTRS) doc.documentElement.removeAttribute(attr);
    doc.documentElement.classList?.remove('am-bar-fit', 'am-ex', 'am-ex-anim');
    for (const prop of ['--am-scale', '--am-bar-w', '--am-bar-h', '--ex-bar-w', '--ex-bar-h', '--ex-head-h', '--ex-side']) {
      doc.documentElement.style?.removeProperty?.(prop);
    }
  }
  try {
    delete win.__amRemarkData;
    delete win.__amMcp;
  } catch {
    // Ignore non-configurable properties in restricted environments.
  }
}

export function createMountScope({ win = window, doc = document, timers = globalThis, observers = globalThis } = {}) {
  const controller = new AbortController();
  const { signal } = controller;
  const timeouts = new Set();
  const intervals = new Set();
  const rafs = new Set();
  const activeObservers = new Set();
  const restoreFns = [];

  const withSignal = (opts) => {
    if (opts === undefined || opts === false) return { signal };
    if (opts === true) return { capture: true, signal };
    if (typeof opts === 'object' && opts !== null) {
      if (opts.signal && typeof AbortSignal.any === 'function') {
        return { ...opts, signal: AbortSignal.any([opts.signal, signal]) };
      }
      return { ...opts, signal };
    }
    return { signal };
  };

  const trackListenerTarget = (target) => {
    if (!target || typeof target.addEventListener !== 'function') return;
    const hadOwn = Object.prototype.hasOwnProperty.call(target, 'addEventListener');
    const prev = target.addEventListener;
    target.addEventListener = function trackedAddEventListener(type, fn, opts) {
      return prev.call(this, type, fn, withSignal(opts));
    };
    restoreFns.push(() => {
      if (hadOwn) target.addEventListener = prev;
      else delete target.addEventListener;
    });
  };

  if (doc.body) trackListenerTarget(doc.body);

  const WIN_BOUND = new Set([
    'addEventListener', 'removeEventListener', 'dispatchEvent', 'getComputedStyle', 'matchMedia',
    'scrollTo', 'scrollBy', 'requestAnimationFrame', 'cancelAnimationFrame',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  ]);

  const scopedSetTimeout = (fn, delay, ...args) => {
    const id = timers.setTimeout((...a) => {
      timeouts.delete(id);
      fn(...a);
    }, delay, ...args);
    timeouts.add(id);
    return id;
  };
  const scopedClearTimeout = (id) => {
    timeouts.delete(id);
    timers.clearTimeout(id);
  };
  const scopedSetInterval = (fn, delay, ...args) => {
    const id = timers.setInterval(fn, delay, ...args);
    intervals.add(id);
    return id;
  };
  const scopedClearInterval = (id) => {
    intervals.delete(id);
    timers.clearInterval(id);
  };
  const scopedRaf = (fn) => {
    const id = timers.requestAnimationFrame((ts) => {
      rafs.delete(id);
      fn(ts);
    });
    rafs.add(id);
    return id;
  };
  const scopedCancelRaf = (id) => {
    rafs.delete(id);
    timers.cancelAnimationFrame(id);
  };

  const wrapObserver = (RealObserver) => {
    if (typeof RealObserver !== 'function') return RealObserver;
    return class ScopedObserver {
      constructor(...args) {
        const inner = new RealObserver(...args);
        activeObservers.add(inner);
        return inner;
      }
    };
  };

  const ResizeObserver = wrapObserver(observers.ResizeObserver);
  const MutationObserver = wrapObserver(observers.MutationObserver);
  const IntersectionObserver = wrapObserver(observers.IntersectionObserver);

  const scopedAdd = (type, fn, opts) => win.addEventListener(type, fn, withSignal(opts));
  const scopedRemove = (type, fn, opts) => win.removeEventListener(type, fn, opts);
  const scopedDispatch = (ev) => win.dispatchEvent(ev);

  const docProxy = new Proxy(doc, {
    get(target, prop) {
      if (prop === 'addEventListener') return (type, fn, opts) => target.addEventListener(type, fn, withSignal(opts));
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const winProxy = new Proxy(win, {
    get(target, prop) {
      if (prop === 'addEventListener') return scopedAdd;
      if (prop === 'removeEventListener') return scopedRemove;
      if (prop === 'dispatchEvent') return scopedDispatch;
      if (prop === 'setTimeout') return scopedSetTimeout;
      if (prop === 'clearTimeout') return scopedClearTimeout;
      if (prop === 'setInterval') return scopedSetInterval;
      if (prop === 'clearInterval') return scopedClearInterval;
      if (prop === 'requestAnimationFrame') return scopedRaf;
      if (prop === 'cancelAnimationFrame') return scopedCancelRaf;
      if (prop === 'ResizeObserver') return ResizeObserver;
      if (prop === 'MutationObserver') return MutationObserver;
      if (prop === 'IntersectionObserver') return IntersectionObserver;
      if (prop === 'document') return docProxy;
      const value = Reflect.get(target, prop, target);
      if (typeof value === 'function' && (WIN_BOUND.has(String(prop)) || !value.prototype)) {
        return value.bind(target);
      }
      return value;
    },
    set(target, prop, value) {
      target[prop] = value;
      return true;
    },
  });

  return {
    win: winProxy,
    doc: docProxy,
    addEventListener: scopedAdd,
    removeEventListener: scopedRemove,
    dispatchEvent: scopedDispatch,
    setTimeout: scopedSetTimeout,
    clearTimeout: scopedClearTimeout,
    setInterval: scopedSetInterval,
    clearInterval: scopedClearInterval,
    requestAnimationFrame: scopedRaf,
    cancelAnimationFrame: scopedCancelRaf,
    ResizeObserver,
    MutationObserver,
    IntersectionObserver,
    dispose() {
      controller.abort();
      for (const restore of restoreFns) restore();
      for (const id of timeouts) timers.clearTimeout(id);
      timeouts.clear();
      for (const id of intervals) timers.clearInterval(id);
      intervals.clear();
      for (const id of rafs) timers.cancelAnimationFrame(id);
      rafs.clear();
      for (const obs of activeObservers) obs.disconnect();
      activeObservers.clear();
    },
  };
}
