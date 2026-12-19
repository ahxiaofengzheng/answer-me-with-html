// Canonical serialization, parsing, clipboard HTML conversion, and reply formatting for inline panel quotes.
// A plain ES module for tests; compose.js strips `export` and `import` when bundling the page script.

export const QUOTE_OPEN = '\u275D';
export const QUOTE_CLOSE = '\u275E';

const WJ = new RegExp(String.fromCharCode(0x2060), 'g');
const BARE_QUOTE_RE = new RegExp(`^${QUOTE_OPEN}[ \\t]+([^\\n]+)`);

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

export function sanitizeQuoteSource(raw) {
  return String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(WJ, '')
    .replace(/\u275D/g, '\u201C')
    .replace(/\u275E/g, '\u201D')
    .trim();
}

function mergeSegments(segments) {
  const out = [];
  for (const seg of segments) {
    if (!seg) continue;
    if (seg.type === 'quote') {
      const clean = sanitizeQuoteSource(seg.text);
      if (clean) out.push({ type: 'quote', text: clean });
      continue;
    }
    const val = String(seg.value ?? '');
    if (!val) continue;
    const prev = out[out.length - 1];
    if (prev?.type === 'text') prev.value += val;
    else out.push({ type: 'text', value: val });
  }
  return out;
}

export function serializeCommentSegments(segments) {
  return mergeSegments(segments)
    .map((seg) => (seg.type === 'quote' ? `${QUOTE_OPEN} ${seg.text} ${QUOTE_CLOSE}` : seg.value))
    .join('');
}

export function parseCommentSegments(raw, { acceptBareLine = false } = {}) {
  const input = String(raw ?? '').replace(/\r\n?/g, '\n');
  if (!input) return [];
  const out = [];
  let i = 0;
  let textStart = 0;
  const flushText = (end) => {
    if (end > textStart) out.push({ type: 'text', value: input.slice(textStart, end) });
  };
  while (i < input.length) {
    if (input[i] !== QUOTE_OPEN) {
      i += 1;
      continue;
    }
    const close = input.indexOf(QUOTE_CLOSE, i + 1);
    const nextOpen = input.indexOf(QUOTE_OPEN, i + 1);
    if (close !== -1 && (nextOpen === -1 || close < nextOpen)) {
      flushText(i);
      const inner = sanitizeQuoteSource(input.slice(i + 1, close));
      if (inner) out.push({ type: 'quote', text: inner });
      i = close + 1;
      textStart = i;
      continue;
    }
    if (acceptBareLine && (i === 0 || input[i - 1] === '\n')) {
      const m = input.slice(i).match(BARE_QUOTE_RE);
      if (m) {
        flushText(i);
        const inner = sanitizeQuoteSource(m[1]);
        if (inner) out.push({ type: 'quote', text: inner });
        i += m[0].length;
        textStart = i;
        continue;
      }
    }
    i += 1;
  }
  flushText(input.length);
  return mergeSegments(out);
}

export function formatCommentReplyLines(raw) {
  const trimmed = String(raw ?? '').replace(/\r\n?/g, '\n').trim();
  if (!trimmed) return [];
  const segments = parseCommentSegments(trimmed);
  if (!segments.some((s) => s.type === 'quote')) {
    return trimmed.split('\n').map((l) => `  > ${l}`);
  }
  const lines = [];
  let afterQuote = false;
  for (const seg of segments) {
    if (seg.type === 'quote') {
      const qLines = seg.text.split('\n');
      qLines.forEach((l, idx) => lines.push(idx === 0 ? `  > ${QUOTE_OPEN} ${l}` : `  >   ${l}`));
      afterQuote = true;
      continue;
    }
    let val = seg.value;
    if (afterQuote) {
      if (val.startsWith('\n')) val = val.slice(1);
      else val = val.replace(/^[ \t]+/, '');
    }
    afterQuote = false;
    if (!val) continue;
    const tLines = val.split('\n');
    for (let k = 0; k < tLines.length; k += 1) {
      const l = tLines[k];
      if (k === tLines.length - 1 && l === '') continue;
      lines.push(`  > ${l}`);
    }
  }
  return lines;
}

export function segmentsToClipboardHtml(segments) {
  return mergeSegments(segments)
    .map((seg) => (seg.type === 'quote'
      ? `<span data-am-quote="${esc(seg.text)}">${QUOTE_OPEN} ${esc(seg.text)}</span>`
      : esc(seg.value).replace(/\n/g, '<br>')))
    .join('');
}

const BLOCK_TAGS = new Set(['DIV', 'P', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'PRE']);

export function clipboardNodesToSegments(root) {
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
    const quoted = node.getAttribute?.('data-am-quote');
    if (quoted != null) {
      const clean = sanitizeQuoteSource(quoted);
      if (clean) out.push({ type: 'quote', text: clean });
      return;
    }
    const tag = String(node.tagName ?? '').toUpperCase();
    if (tag === 'BR') {
      out.push({ type: 'text', value: '\n' });
      return;
    }
    if (tag === 'STYLE' || tag === 'SCRIPT') return;
    const isBlock = BLOCK_TAGS.has(tag);
    if (isBlock && out.length > 0 && !endsWithNewline()) out.push({ type: 'text', value: '\n' });
    for (const child of node.childNodes ?? []) walk(child);
    if (isBlock && out.length > 0 && !endsWithNewline()) out.push({ type: 'text', value: '\n' });
  };
  for (const child of root?.childNodes ?? []) walk(child);
  const merged = mergeSegments(out);
  if (merged.length && merged[merged.length - 1].type === 'text') {
    // Strip single trailing block separator added by wrapping DIV/P when source had none.
    if (merged[merged.length - 1].value === '\n' && root?.childNodes?.length === 1 && BLOCK_TAGS.has(String(root.childNodes[0].tagName ?? '').toUpperCase())) {
      merged.pop();
    }
  }
  return merged;
}
