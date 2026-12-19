// Rich comment editor (contenteditable) hosting atomic quote chips with delete, copy, cut, paste, and cross-box recognition.
// A plain ES module for tests; compose.js drops `export` and the single-line `import` when bundling the page script.
import { sanitizeQuoteSource, serializeCommentSegments, parseCommentSegments, segmentsToClipboardHtml, clipboardNodesToSegments } from './comment-quote.js';

const QUOTE_ICON_SVG = '<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M6.7 3.2L5.9 2.2C3.3 3.8 2 6.2 2 9.1c0 2.3 1.2 3.9 3 3.9 1.3 0 2.3-1 2.3-2.3S6.3 8.4 5 8.4c-.3 0-.6.05-.9.15.3-1.9 1.2-3.6 2.6-5.35zm7.2 0l-.8-1c-2.6 1.6-3.9 4-3.9 6.9 0 2.3 1.2 3.9 3 3.9 1.3 0 2.3-1 2.3-2.3s-1-2.3-2.3-2.3c-.3 0-.6.05-.9.15.3-1.9 1.2-3.6 2.6-5.35z"/></svg>';

const BLOCK_WRAPPERS = new Set(['DIV', 'P']);

function defaultParseClipboardHtml(html) {
  if (typeof DOMParser === 'function') {
    return new DOMParser().parseFromString(String(html), 'text/html').body;
  }
  return null;
}

export function createCommentEditor({
  placeholder = '',
  ariaLabel = '',
  removeLabel = 'Remove quote',
  initialValue = '',
  onInput,
  onCtrlEnter,
  doc = document,
  win = window,
  parseClipboardHtml = defaultParseClipboardHtml,
} = {}) {
  const el = doc.createElement('div');
  el.className = 'am-comment-input';
  el.setAttribute('contenteditable', 'true');
  el.setAttribute('role', 'textbox');
  el.setAttribute('aria-multiline', 'true');
  if (ariaLabel) el.setAttribute('aria-label', ariaLabel);
  if (placeholder) el.setAttribute('data-placeholder', placeholder);

  let lastRange = null;

  const isChip = (node) => Boolean(node?.nodeType === 1 && node.classList?.contains('am-quote-chip'));
  const closestChip = (node) => {
    let cur = node?.nodeType === 3 ? node.parentElement : node;
    while (cur && cur !== el) {
      if (isChip(cur)) return cur;
      cur = cur.parentElement;
    }
    return null;
  };
  const closestRemove = (node) => {
    let cur = node?.nodeType === 3 ? node.parentElement : node;
    while (cur && cur !== el) {
      if (cur.classList?.contains('am-quote-remove')) return cur;
      cur = cur.parentElement;
    }
    return null;
  };

  const makeChip = (text) => {
    const clean = sanitizeQuoteSource(text);
    const chip = doc.createElement('span');
    chip.className = 'am-quote-chip';
    chip.setAttribute('contenteditable', 'false');
    chip.dataset.amQuote = clean;

    const icon = doc.createElement('span');
    icon.className = 'am-quote-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = QUOTE_ICON_SVG;

    const body = doc.createElement('span');
    body.className = 'am-quote-text';
    const bdi = doc.createElement('bdi');
    bdi.textContent = clean;
    body.append(bdi);

    const remove = doc.createElement('button');
    remove.type = 'button';
    remove.className = 'am-quote-remove';
    remove.tabIndex = -1;
    remove.setAttribute('aria-label', removeLabel);
    remove.title = removeLabel;
    remove.textContent = '×';

    chip.append(icon, body, remove);
    return chip;
  };

  const domToSegments = () => {
    const out = [];
    const endsWithNewline = () => {
      const last = out[out.length - 1];
      return !last || (last.type === 'text' && last.value.endsWith('\n'));
    };
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        if (node.data) out.push({ type: 'text', value: node.data });
        return;
      }
      if (node.nodeType !== 1) return;
      if (isChip(node)) {
        const clean = sanitizeQuoteSource(node.dataset?.amQuote ?? node.getAttribute?.('data-am-quote'));
        if (clean) out.push({ type: 'quote', text: clean });
        return;
      }
      const tag = String(node.tagName ?? '').toUpperCase();
      if (tag === 'BR') {
        if (!node.classList?.contains('am-ce-tail')) out.push({ type: 'text', value: '\n' });
        return;
      }
      const isBlock = BLOCK_WRAPPERS.has(tag);
      if (isBlock && out.length > 0 && !endsWithNewline()) out.push({ type: 'text', value: '\n' });
      for (const child of node.childNodes ?? []) walk(child);
      if (isBlock && out.length > 0 && !endsWithNewline()) out.push({ type: 'text', value: '\n' });
    };
    for (const child of el.childNodes ?? []) walk(child);
    return out;
  };

  const getValue = () => serializeCommentSegments(domToSegments());

  const syncTailSentinel = () => {
    for (const br of el.querySelectorAll('.am-ce-tail')) br.remove();
    const val = getValue();
    if (val.endsWith('\n')) {
      const br = doc.createElement('br');
      br.className = 'am-ce-tail';
      el.append(br);
    }
  };

  const normalizeEmpty = () => {
    const hasChip = Boolean(el.querySelector('.am-quote-chip'));
    if (hasChip) {
      syncTailSentinel();
      return;
    }
    const text = el.textContent ?? '';
    if (!text) el.replaceChildren();
    else syncTailSentinel();
  };

  const setValue = (raw) => {
    const segments = parseCommentSegments(raw);
    const nodes = [];
    for (const seg of segments) {
      if (seg.type === 'quote') nodes.push(makeChip(seg.text));
      else if (seg.value) nodes.push(doc.createTextNode(seg.value));
    }
    el.replaceChildren(...nodes);
    lastRange = null;
    normalizeEmpty();
  };

  const emitInput = () => {
    if (typeof Event === 'function') el.dispatchEvent(new Event('input', { bubbles: true }));
    else if (typeof onInput === 'function') onInput();
  };

  const selectionInEditor = () => {
    const sel = win.getSelection?.();
    if (!sel || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) return null;
    return { sel, range };
  };

  const setCaret = (node, offset) => {
    const sel = win.getSelection?.();
    if (!sel) return;
    const r = doc.createRange();
    r.setStart(node, offset);
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
    lastRange = r.cloneRange();
  };

  const setCaretAfter = (node) => {
    const sel = win.getSelection?.();
    if (!sel || !node?.parentNode) return;
    const r = doc.createRange();
    r.setStartAfter(node);
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
    lastRange = r.cloneRange();
  };

  const syncSelection = () => {
    const active = selectionInEditor();
    if (active) lastRange = active.range.cloneRange();
    const chips = el.querySelectorAll('.am-quote-chip');
    for (const chip of chips) {
      let selected = false;
      if (active && !active.range.collapsed) {
        try {
          selected = active.range.intersectsNode(chip);
        } catch {
          selected = false;
        }
      }
      chip.classList.toggle('is-selected', selected);
    }
  };

  const clearSelectedChips = () => {
    for (const chip of el.querySelectorAll('.am-quote-chip.is-selected')) {
      chip.classList.remove('is-selected');
    }
  };

  const expandRangeAcrossChips = (range) => {
    const expanded = range.cloneRange();
    const startChip = closestChip(expanded.startContainer);
    if (startChip) expanded.setStartBefore(startChip);
    const endChip = closestChip(expanded.endContainer);
    if (endChip) expanded.setEndAfter(endChip);
    return expanded;
  };

  const deleteRangeSafely = (range) => {
    const expanded = expandRangeAcrossChips(range);
    expanded.deleteContents();
    return expanded;
  };

  const adjacentChip = (range, dir) => {
    if (!range.collapsed) return null;
    const skipEmpty = (node, stepProp) => {
      let cur = node;
      while (cur && cur.nodeType === 3 && !cur.data) cur = cur[stepProp];
      return cur;
    };
    const { startContainer: sc, startOffset: so } = range;
    if (sc === el) {
      const idx = dir < 0 ? so - 1 : so;
      const cand = el.childNodes[idx];
      if (!cand) return null;
      const hit = skipEmpty(cand, dir < 0 ? 'previousSibling' : 'nextSibling');
      return isChip(hit) ? hit : null;
    }
    if (sc.nodeType === 3) {
      if (dir < 0 && so === 0) {
        const prev = skipEmpty(sc.previousSibling, 'previousSibling');
        return isChip(prev) ? prev : null;
      }
      if (dir > 0 && so === sc.data.length) {
        const next = skipEmpty(sc.nextSibling, 'nextSibling');
        return isChip(next) ? next : null;
      }
    }
    return null;
  };

  const removeChip = (chip) => {
    if (!chip || !el.contains(chip)) return;
    const parent = chip.parentNode;
    const idx = [...parent.childNodes].indexOf(chip);
    chip.remove();
    normalizeEmpty();
    if (el.childNodes.length) {
      const nextPos = Math.min(idx, el.childNodes.length);
      setCaret(parent, nextPos);
    }
    syncSelection();
    emitInput();
  };

  const insertNodesAtRange = (range, nodes) => {
    if (!nodes.length) return;
    let working = range.cloneRange ? range.cloneRange() : range;
    for (const br of el.querySelectorAll('.am-ce-tail')) br.remove();
    if (working.startContainer === el && working.startOffset > el.childNodes.length) {
      working.setStart(el, el.childNodes.length);
    }
    if (working.endContainer === el && working.endOffset > el.childNodes.length) {
      working.setEnd(el, el.childNodes.length);
    }
    if (!working.collapsed) working = deleteRangeSafely(working);
    const parentChip = closestChip(working.startContainer);
    if (parentChip) working.setStartAfter(parentChip);
    working.collapse(true);
    for (const node of nodes) {
      working.insertNode(node);
      working.setStartAfter(node);
      working.collapse(true);
    }
    const last = nodes[nodes.length - 1];
    normalizeEmpty();
    setCaretAfter(last);
    syncSelection();
    emitInput();
  };

  const insertSegmentsAtRange = (range, segments) => {
    const nodes = [];
    for (const seg of segments) {
      if (seg.type === 'quote') {
        const clean = sanitizeQuoteSource(seg.text);
        if (clean) nodes.push(makeChip(clean));
      } else if (seg.value) {
        nodes.push(doc.createTextNode(seg.value));
      }
    }
    insertNodesAtRange(range, nodes);
  };

  const insertQuote = (text) => {
    const clean = sanitizeQuoteSource(text);
    if (!clean) return false;
    const active = selectionInEditor();
    let targetRange = active?.range ?? (lastRange && el.contains(lastRange.startContainer) ? lastRange.cloneRange() : null);
    const atEnd = !targetRange;
    if (!targetRange) {
      targetRange = doc.createRange();
      targetRange.selectNodeContents(el);
      targetRange.collapse(false);
    }
    if (!targetRange.collapsed) targetRange = deleteRangeSafely(targetRange);
    const parentChip = closestChip(targetRange.startContainer);
    if (parentChip) targetRange.setStartAfter(parentChip);
    targetRange.collapse(true);

    const nodes = [];
    const beforeChar = (() => {
      const { startContainer: sc, startOffset: so } = targetRange;
      if (sc.nodeType === 3) {
        if (so > 0) return sc.data[so - 1];
        const prev = sc.previousSibling;
        return isChip(prev) ? 'CHIP' : (prev?.nodeType === 3 ? prev.data.slice(-1) : '');
      }
      if (sc === el && so > 0) {
        const prev = el.childNodes[so - 1];
        if (isChip(prev)) return 'CHIP';
        if (prev?.nodeType === 3) return prev.data.slice(-1);
      }
      return '';
    })();
    if (beforeChar === 'CHIP' || (beforeChar && !/\s/.test(beforeChar))) {
      nodes.push(doc.createTextNode(atEnd ? '\n' : ' '));
    }
    nodes.push(makeChip(clean));
    insertNodesAtRange(targetRange, nodes);
    return true;
  };

  const focus = () => {
    el.focus();
    if (!selectionInEditor()) {
      const r = doc.createRange();
      r.selectNodeContents(el);
      r.collapse(false);
      const sel = win.getSelection?.();
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(r);
      }
      lastRange = r.cloneRange();
    }
  };

  el.addEventListener('mousedown', (e) => {
    if (closestRemove(e.target)) e.preventDefault();
  });

  el.addEventListener('click', (e) => {
    const rm = closestRemove(e.target);
    if (rm) {
      e.preventDefault();
      e.stopPropagation();
      const chip = closestChip(rm);
      el.focus();
      removeChip(chip);
      return;
    }
    const chip = closestChip(e.target);
    if (chip) {
      const sel = win.getSelection?.();
      if (sel) {
        const r = doc.createRange();
        r.selectNode(chip);
        sel.removeAllRanges();
        sel.addRange(r);
      }
      el.focus();
      syncSelection();
    }
  });

  el.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      if (typeof onCtrlEnter === 'function') onCtrlEnter(e);
      return;
    }
    const active = selectionInEditor();
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      const r = active?.range ?? (() => {
        const end = doc.createRange();
        end.selectNodeContents(el);
        end.collapse(false);
        return end;
      })();
      insertSegmentsAtRange(r, [{ type: 'text', value: '\n' }]);
      return;
    }
    if (!active) return;
    if (e.key === 'Backspace' || e.key === 'Delete') {
      if (!active.range.collapsed) {
        const expanded = expandRangeAcrossChips(active.range);
        if (expanded.cloneContents && clipboardNodesToSegments(expanded.cloneContents()).some((s) => s.type === 'quote')) {
          e.preventDefault();
          expanded.deleteContents();
          expanded.collapse(true);
          normalizeEmpty();
          const sel = active.sel;
          sel.removeAllRanges();
          sel.addRange(expanded);
          lastRange = expanded.cloneRange();
          syncSelection();
          emitInput();
        }
        return;
      }
      const hit = adjacentChip(active.range, e.key === 'Backspace' ? -1 : 1);
      if (hit) {
        e.preventDefault();
        removeChip(hit);
      }
    }
  });

  el.addEventListener('input', () => {
    normalizeEmpty();
    syncSelection();
    if (typeof onInput === 'function') onInput();
  });

  const handleCopyOrCut = (e, isCut) => {
    const active = selectionInEditor();
    if (!active || active.range.collapsed || !e.clipboardData) return;
    const expanded = expandRangeAcrossChips(active.range);
    const frag = expanded.cloneContents();
    const segments = clipboardNodesToSegments(frag);
    if (!segments.length) return;
    e.preventDefault();
    e.clipboardData.setData('text/html', segmentsToClipboardHtml(segments));
    e.clipboardData.setData('text/plain', serializeCommentSegments(segments));
    if (isCut) {
      expanded.deleteContents();
      expanded.collapse(true);
      normalizeEmpty();
      active.sel.removeAllRanges();
      active.sel.addRange(expanded);
      lastRange = expanded.cloneRange();
      syncSelection();
      emitInput();
    }
  };

  el.addEventListener('copy', (e) => handleCopyOrCut(e, false));
  el.addEventListener('cut', (e) => handleCopyOrCut(e, true));

  el.addEventListener('paste', (e) => {
    if (!e.clipboardData) return;
    e.preventDefault();
    const html = e.clipboardData.getData('text/html') ?? '';
    const plain = e.clipboardData.getData('text/plain') ?? '';
    let segments = null;
    if (html.includes('data-am-quote')) {
      const body = parseClipboardHtml(html);
      if (body) segments = clipboardNodesToSegments(body);
    }
    if (!segments || !segments.length) {
      segments = parseCommentSegments(plain, { acceptBareLine: true });
    }
    if (!segments.length) return;
    const active = selectionInEditor();
    const targetRange = active?.range ?? (() => {
      const r = doc.createRange();
      r.selectNodeContents(el);
      r.collapse(false);
      return r;
    })();
    insertSegmentsAtRange(targetRange, segments);
  });

  el.addEventListener('blur', clearSelectedChips);
  doc.addEventListener('selectionchange', syncSelection);

  Object.defineProperty(el, 'value', {
    get: getValue,
    set: setValue,
    configurable: true,
  });

  if (initialValue) setValue(initialValue);

  return {
    element: el,
    getValue,
    setValue,
    insertQuote,
    focus,
    syncSelection,
  };
}
