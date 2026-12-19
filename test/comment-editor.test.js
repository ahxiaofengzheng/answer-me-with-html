import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCommentEditor } from '../src/runtime/comment-editor.js';
import { QUOTE_OPEN, QUOTE_CLOSE } from '../src/runtime/comment-quote.js';
import { RUNTIME_JS } from '../src/assets.js';

function createMockEnv() {
  class Node {
    constructor(nodeType) {
      this.nodeType = nodeType;
      this.parentNode = null;
      this.parentElement = null;
      this.childNodes = [];
    }
    get previousSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.childNodes.indexOf(this);
      return i > 0 ? this.parentNode.childNodes[i - 1] : null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.childNodes.indexOf(this);
      return i >= 0 && i + 1 < this.parentNode.childNodes.length ? this.parentNode.childNodes[i + 1] : null;
    }
    remove() {
      if (!this.parentNode) return;
      const list = this.parentNode.childNodes;
      const i = list.indexOf(this);
      if (i !== -1) list.splice(i, 1);
      this.parentNode = null;
      this.parentElement = null;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
  }

  class Text extends Node {
    constructor(data) {
      super(3);
      this.data = String(data);
    }
    get textContent() { return this.data; }
    set textContent(v) { this.data = String(v); }
  }

  class Element extends Node {
    constructor(tagName) {
      super(1);
      this.tagName = tagName.toUpperCase();
      this.attrs = new Map();
      this.dataset = {};
      this._classes = new Set();
      this.listeners = new Map();
      this.tabIndex = 0;
      this.title = '';
      this.type = '';
      this.classList = {
        add: (...names) => names.forEach((n) => this._classes.add(n)),
        remove: (...names) => names.forEach((n) => this._classes.delete(n)),
        toggle: (name, force) => (force === undefined
          ? (this._classes.has(name) ? this._classes.delete(name) : this._classes.add(name))
          : (force ? this._classes.add(name) : this._classes.delete(name))),
        contains: (name) => this._classes.has(name),
      };
    }
    get className() { return [...this._classes].join(' '); }
    set className(v) {
      this._classes = new Set(String(v).split(/\s+/).filter(Boolean));
    }
    setAttribute(name, value) {
      const str = String(value);
      this.attrs.set(name, str);
      if (name.startsWith('data-')) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[camel] = str;
      }
    }
    getAttribute(name) {
      if (name.startsWith('data-')) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        if (camel in this.dataset) return String(this.dataset[camel]);
      }
      return this.attrs.has(name) ? this.attrs.get(name) : null;
    }
    hasAttribute(name) { return this.getAttribute(name) !== null; }
    append(...items) {
      for (const item of items) {
        const node = typeof item === 'string' ? new Text(item) : item;
        node.remove();
        node.parentNode = this;
        node.parentElement = this;
        this.childNodes.push(node);
      }
    }
    replaceChildren(...items) {
      for (const c of [...this.childNodes]) c.remove();
      this.append(...items);
    }
    insertBefore(node, ref) {
      if (!ref) {
        this.append(node);
        return node;
      }
      node.remove();
      const idx = this.childNodes.indexOf(ref);
      node.parentNode = this;
      node.parentElement = this;
      this.childNodes.splice(idx === -1 ? this.childNodes.length : idx, 0, node);
      return node;
    }
    get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
    set textContent(v) { this.replaceChildren(...(v ? [new Text(v)] : [])); }
    get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
    querySelectorAll(sel) {
      const res = [];
      const cls = sel.startsWith('.') ? sel.slice(1) : null;
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (c.nodeType === 1) {
            if (cls && c.classList.contains(cls)) res.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return res;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
    closest(sel) {
      const cls = sel.startsWith('.') ? sel.slice(1) : null;
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (cls && cur.classList.contains(cls)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatchEvent(ev) {
      let stopped = false;
      const eventObj = ev;
      if (!('target' in eventObj) || eventObj.target === null) {
        try { Object.defineProperty(eventObj, 'target', { value: this, configurable: true }); } catch {}
      }
      if (typeof eventObj.stopPropagation !== 'function') {
        eventObj.stopPropagation = () => { stopped = true; };
      }
      let cur = this;
      while (cur) {
        for (const fn of cur.listeners.get(eventObj.type) ?? []) fn(eventObj);
        if (stopped || eventObj.bubbles === false) break;
        cur = cur.parentElement;
      }
      return !eventObj.defaultPrevented;
    }
    focus() { doc.activeElement = this; }
  }

  class Range {
    constructor() {
      this.startContainer = null;
      this.startOffset = 0;
      this.endContainer = null;
      this.endOffset = 0;
    }
    get collapsed() { return this.startContainer === this.endContainer && this.startOffset === this.endOffset; }
    setStart(node, offset) { this.startContainer = node; this.startOffset = offset; }
    setEnd(node, offset) { this.endContainer = node; this.endOffset = offset; }
    setStartBefore(node) { this.startContainer = node.parentNode; this.startOffset = node.parentNode.childNodes.indexOf(node); }
    setEndAfter(node) { this.endContainer = node.parentNode; this.endOffset = node.parentNode.childNodes.indexOf(node) + 1; }
    setStartAfter(node) { this.startContainer = node.parentNode; this.startOffset = node.parentNode.childNodes.indexOf(node) + 1; }
    selectNode(node) { this.setStartBefore(node); this.setEndAfter(node); }
    selectNodeContents(node) { this.setStart(node, 0); this.setEnd(node, node.childNodes.length); }
    collapse(toStart) {
      if (toStart) { this.endContainer = this.startContainer; this.endOffset = this.startOffset; }
      else { this.startContainer = this.endContainer; this.startOffset = this.endOffset; }
    }
    cloneRange() {
      const r = new Range();
      r.startContainer = this.startContainer;
      r.startOffset = this.startOffset;
      r.endContainer = this.endContainer;
      r.endOffset = this.endOffset;
      return r;
    }
    intersectsNode(node) {
      if (this.startContainer === node.parentNode) {
        const i = node.parentNode.childNodes.indexOf(node);
        return i >= this.startOffset && i < this.endOffset;
      }
      return node.contains(this.startContainer) || node.contains(this.endContainer);
    }
    cloneContents() {
      const frag = new Element('DIV');
      if (this.startContainer === this.endContainer && this.startContainer?.nodeType === 1) {
        for (const c of this.startContainer.childNodes.slice(this.startOffset, this.endOffset)) {
          const clone = c.nodeType === 3 ? new Text(c.data) : (() => {
            const el = new Element(c.tagName);
            el.className = c.className;
            Object.assign(el.dataset, c.dataset);
            return el;
          })();
          frag.append(clone);
        }
      } else if (this.startContainer === this.endContainer && this.startContainer?.nodeType === 3) {
        frag.append(new Text(this.startContainer.data.slice(this.startOffset, this.endOffset)));
      }
      return frag;
    }
    deleteContents() {
      if (this.startContainer === this.endContainer && this.startContainer?.nodeType === 1) {
        const targets = this.startContainer.childNodes.slice(this.startOffset, this.endOffset);
        for (const t of targets) t.remove();
        this.endOffset = this.startOffset;
      } else if (this.startContainer === this.endContainer && this.startContainer?.nodeType === 3) {
        const t = this.startContainer;
        t.data = t.data.slice(0, this.startOffset) + t.data.slice(this.endOffset);
        this.endOffset = this.startOffset;
      }
    }
    insertNode(node) {
      if (this.startContainer?.nodeType === 1) {
        const ref = this.startContainer.childNodes[this.startOffset] ?? null;
        this.startContainer.insertBefore(node, ref);
      } else if (this.startContainer?.nodeType === 3) {
        const t = this.startContainer;
        const parent = t.parentNode;
        const after = t.data.slice(this.startOffset);
        t.data = t.data.slice(0, this.startOffset);
        const ref = t.nextSibling;
        parent.insertBefore(node, ref);
        if (after) parent.insertBefore(new Text(after), node.nextSibling);
      }
    }
  }

  const docListeners = new Map();
  const sel = {
    ranges: [],
    get rangeCount() { return this.ranges.length; },
    getRangeAt(i) { return this.ranges[i]; },
    removeAllRanges() { this.ranges = []; },
    addRange(r) { this.ranges = [r]; },
  };
  const doc = {
    activeElement: null,
    createElement: (tag) => new Element(tag),
    createTextNode: (t) => new Text(t),
    createRange: () => new Range(),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchEvent(ev) {
      for (const fn of docListeners.get(ev.type) ?? []) fn(ev);
    },
  };
  const win = {
    getSelection: () => sel,
  };
  const parseClipboardHtml = (html) => {
    const body = new Element('BODY');
    const tokenRe = /<span data-am-quote="([^"]*)">[\s\S]*?<\/span>|<br\s*\/?>|([^<]+)/gi;
    let m;
    while ((m = tokenRe.exec(html))) {
      if (m[1] !== undefined) {
        const span = new Element('SPAN');
        span.setAttribute('data-am-quote', m[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
        body.append(span);
      } else if (m[2] !== undefined) {
        body.append(new Text(m[2].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')));
      } else {
        body.append(new Element('BR'));
      }
    }
    return body;
  };
  return { doc, win, sel, parseClipboardHtml };
}

function makeEvent(type, extra = {}) {
  return {
    type,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    ...extra,
  };
}

test('createCommentEditor: restores quoted comments into chips and round-trips value', () => {
  const env = createMockEnv();
  const editor = createCommentEditor({
    placeholder: 'Your comment',
    ariaLabel: 'Comment A',
    removeLabel: 'Remove quote',
    initialValue: `${QUOTE_OPEN} initial quote ${QUOTE_CLOSE}\nCheck this`,
    doc: env.doc,
    win: env.win,
    parseClipboardHtml: env.parseClipboardHtml,
  });
  assert.equal(editor.element.getAttribute('contenteditable'), 'true');
  assert.equal(editor.element.getAttribute('data-placeholder'), 'Your comment');
  const chips = editor.element.querySelectorAll('.am-quote-chip');
  assert.equal(chips.length, 1);
  assert.equal(chips[0].dataset.amQuote, 'initial quote');
  assert.equal(editor.element.value, `${QUOTE_OPEN} initial quote ${QUOTE_CLOSE}\nCheck this`);

  editor.element.value = '';
  assert.equal(editor.element.childNodes.length, 0);
  assert.equal(editor.getValue(), '');
});

test('createCommentEditor: insertQuote and remove button update value and trigger onInput', () => {
  const env = createMockEnv();
  let inputs = 0;
  const editor = createCommentEditor({
    placeholder: 'Hint',
    ariaLabel: 'Comment B',
    removeLabel: 'Remove quote',
    onInput: () => { inputs += 1; },
    doc: env.doc,
    win: env.win,
    parseClipboardHtml: env.parseClipboardHtml,
  });
  editor.insertQuote('quoted line');
  assert.equal(inputs, 1);
  assert.equal(editor.element.value, `${QUOTE_OPEN} quoted line ${QUOTE_CLOSE}`);

  const removeBtn = editor.element.querySelector('.am-quote-remove');
  removeBtn.dispatchEvent(makeEvent('click'));
  assert.equal(inputs, 2);
  assert.equal(editor.element.value, '');
  assert.equal(editor.element.childNodes.length, 0);
});

test('createCommentEditor: copy, cut, and paste work across two comment editors', () => {
  const env = createMockEnv();
  const editorA = createCommentEditor({
    placeholder: 'A',
    ariaLabel: 'Comment A',
    removeLabel: 'Remove quote',
    initialValue: `${QUOTE_OPEN} panel A snippet ${QUOTE_CLOSE} note`,
    doc: env.doc,
    win: env.win,
    parseClipboardHtml: env.parseClipboardHtml,
  });
  const editorB = createCommentEditor({
    placeholder: 'B',
    ariaLabel: 'Comment B',
    removeLabel: 'Remove quote',
    doc: env.doc,
    win: env.win,
    parseClipboardHtml: env.parseClipboardHtml,
  });

  const fullRange = env.doc.createRange();
  fullRange.selectNodeContents(editorA.element);
  env.sel.addRange(fullRange);

  const store = new Map();
  const clipboardData = {
    setData: (type, val) => store.set(type, val),
    getData: (type) => store.get(type) ?? '',
  };
  const copyEv = makeEvent('copy', { clipboardData });
  editorA.element.dispatchEvent(copyEv);
  assert.equal(copyEv.defaultPrevented, true);
  assert.match(store.get('text/html'), /data-am-quote="panel A snippet"/);
  assert.equal(store.get('text/plain'), `${QUOTE_OPEN} panel A snippet ${QUOTE_CLOSE} note`);

  // Paste into editor B using HTML clipboard data
  const caretB = env.doc.createRange();
  caretB.selectNodeContents(editorB.element);
  caretB.collapse(false);
  env.sel.addRange(caretB);
  editorB.element.dispatchEvent(makeEvent('paste', { clipboardData }));
  assert.equal(editorB.element.querySelectorAll('.am-quote-chip').length, 1);
  assert.equal(editorB.element.value, `${QUOTE_OPEN} panel A snippet ${QUOTE_CLOSE} note`);

  // Cut from editor A removes content from A
  env.sel.addRange(fullRange);
  editorA.element.dispatchEvent(makeEvent('cut', { clipboardData }));
  assert.equal(editorA.element.value, '');

  // Paste bare plain-text quote into editor A
  store.clear();
  store.set('text/plain', `${QUOTE_OPEN} pasted bare line`);
  const caretA = env.doc.createRange();
  caretA.selectNodeContents(editorA.element);
  caretA.collapse(false);
  env.sel.addRange(caretA);
  editorA.element.dispatchEvent(makeEvent('paste', { clipboardData }));
  assert.equal(editorA.element.querySelectorAll('.am-quote-chip').length, 1);
  assert.equal(editorA.element.value, `${QUOTE_OPEN} pasted bare line ${QUOTE_CLOSE}`);
});

test('runtime: page script embeds createCommentEditor', () => {
  assert.ok(RUNTIME_JS.includes('function createCommentEditor('));
  assert.ok(RUNTIME_JS.includes('am-quote-chip'));
  assert.ok(!/^export /m.test(RUNTIME_JS));
  assert.ok(!/^import \{/m.test(RUNTIME_JS));
});
