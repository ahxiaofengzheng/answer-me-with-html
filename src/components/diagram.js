import { parseAttrs } from '../attrs.js';
import { esc } from '../svg/text.js';
import { ComponentError } from './error.js';

const TOKEN_RE = /(<!--[\s\S]*?(?:-->|$))|(<!doctype(?=\s|>|$))|<(\/?)([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;
const ATTR_RE = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const URL_FUNC_RE = /url\(\s*(['"]?)([\s\S]*?)\1\s*\)/gi;
const ENTITY_RE = /&#x([0-9a-f]+);?|&#(\d+);?|&(tab|newline|colon|quot|apos|lpar|rpar|sol);?/gi;
const NAMED_ENTITIES = {
  tab: '\t',
  newline: '\n',
  colon: ':',
  quot: '"',
  apos: "'",
  lpar: '(',
  rpar: ')',
  sol: '/',
};

const SHELL_TAGS = new Set(['html', 'head', 'body']);
const STRUCTURAL_TAGS = new Set(['div', 'article', 'section', 'dl', 'table', 'ul', 'ol', 'details', 'button', 'fieldset', 'p', 'h3', 'h4']);
const COMPANION_TAGS = new Set(['dl', 'table']);
const COMPANION_CLASSES = new Set(['am-dd-node', 'am-dd-card', 'am-dd-details', 'am-dd-detail']);
const URL_ATTRS = new Set(['href', 'src', 'action', 'xlink:href', 'poster', 'cite', 'background', 'srcset', 'data', 'formaction']);
const ID_REF_ATTRS = new Set(['id', 'for']);
const ID_LIST_ATTRS = new Set(['aria-labelledby', 'aria-describedby', 'aria-controls']);
const FRAG_ATTRS = new Set(['href', 'xlink:href']);

const EXAMPLE = [
  '```diagram',
  '<div class="am-dd" data-dd-explore>',
  '  <div class="am-dd-stage">',
  '    <div class="am-dd-node" data-dd-node="client" tabindex="0">Client</div>',
  '    <div class="am-dd-node am-dd-node--accent" data-dd-node="api" tabindex="0">API</div>',
  '  </div>',
  '  <dl class="am-dd-details">',
  '    <div class="am-dd-detail" data-dd-detail="client"><dt>Client</dt><dd>Sends HTTP requests.</dd></div>',
  '    <div class="am-dd-detail" data-dd-detail="api"><dt>API</dt><dd>Validates and routes calls.</dd></div>',
  '  </dl>',
  '</div>',
  '```',
].join('\n');

const lineOf = (text, index) => text.slice(0, index).split('\n').length;

function decodeEntities(text) {
  return text.replace(ENTITY_RE, (_, hex, dec, name) => {
    if (name) return NAMED_ENTITIES[name.toLowerCase()];
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return code > 0x10ffff ? '' : String.fromCodePoint(code);
  });
}

function normalizeUrl(raw) {
  return decodeEntities(raw).replace(/[\x00-\x20\x7f]/g, '').toLowerCase();
}

function urlProblem(raw) {
  const url = normalizeUrl(raw);
  if (/^(javascript|vbscript):/.test(url)) return `unsafe URL scheme (${url.split(':')[0]}:)`;
  if (/^data:text\/html/.test(url)) return 'data:text/html URLs are not allowed';
  if (/^(?:https?:)?\/\//.test(url)) return 'remote URLs are not allowed (pages are offline and CSP-strict)';
  return null;
}

function attrValue(match) {
  return match[2] ?? match[3] ?? match[4] ?? '';
}

function classTokens(raw) {
  return raw.split(/\s+/).filter(Boolean);
}

function checkUrlAttr(attrName, value, line) {
  const candidates = attrName === 'srcset'
    ? value.split(',').map((part) => part.trim().split(/\s+/)[0]).filter(Boolean)
    : [value];
  for (const candidate of candidates) {
    const issue = urlProblem(candidate);
    if (issue) throw new ComponentError(`diagram: ${attrName} rejected because ${issue}`, line);
  }
}

function checkUrlFunctions(attrName, value, line) {
  const decoded = decodeEntities(value);
  for (const m of decoded.matchAll(URL_FUNC_RE)) {
    const issue = urlProblem(m[2]);
    if (issue) throw new ComponentError(`diagram: url() in ${attrName} rejected because ${issue}`, line);
  }
}

/**
 * Validate interactive HTML inside a diagram fence and throw ComponentError with a 1-based relative line on failure.
 */
export function validateDiagramHtml(source) {
  const text = String(source);
  if (!text.trim()) throw new ComponentError('diagram: block is empty; embed interactive HTML inside ```diagram', 1);

  let last = 0;
  let svgDepth = 0;
  let hasContent = false;
  let hasStructural = false;
  let hasCompanion = false;
  let hasVisibleText = false;
  let firstSvgLine = 0;
  const nonHiddenSvgs = [];

  for (const m of text.matchAll(TOKEN_RE)) {
    const gap = text.slice(last, m.index);
    if (gap.trim()) {
      hasContent = true;
      if (svgDepth === 0) hasVisibleText = true;
    }
    last = m.index + m[0].length;

    if (m[1]) continue;
    hasContent = true;

    const line = lineOf(text, m.index);
    if (m[2]) {
      throw new ComponentError('diagram: omit full document shell (<!doctype>); embed only the interactive .am-dd HTML fragment', line);
    }

    const isClose = m[3] === '/';
    const tag = m[4].toLowerCase();
    const rawAttrs = m[5] ?? '';
    const isSelfClosing = /\/\s*>$/.test(m[0]);

    if (SHELL_TAGS.has(tag)) {
      throw new ComponentError(`diagram: omit full document shell (<${isClose ? '/' : ''}${tag}>); embed only the interactive .am-dd HTML fragment`, line);
    }
    if (tag === 'script') {
      throw new ComponentError('diagram: <script> is not allowed (strict CSP); use declarative data-dd-* attributes for interactivity', line);
    }
    if (tag === 'style') {
      throw new ComponentError('diagram: <style> is not allowed; use .am-dd-* classes and theme CSS variables instead of unscoped styles', line);
    }
    if (!isClose && tag === 'link') {
      throw new ComponentError('diagram: <link> is not allowed; pages are offline and already provide theme fonts and styles', line);
    }
    if (!isClose && tag === 'img') {
      throw new ComponentError('diagram: <img> is not allowed inside ```diagram; build selectable HTML nodes instead (use Markdown ![alt](path) for real screenshots)', line);
    }

    if (isClose) {
      if (tag === 'svg' && svgDepth > 0) svgDepth--;
      continue;
    }

    let ariaHidden = false;
    const attrStartBase = m.index + 1 + m[4].length;
    for (const am of rawAttrs.matchAll(ATTR_RE)) {
      const attrName = am[1].toLowerCase();
      const val = attrValue(am);
      const attrLine = lineOf(text, attrStartBase + am.index);

      if (/^on[a-z]+$/.test(attrName)) {
        throw new ComponentError(`diagram: inline event handler "${attrName}" is not allowed; use declarative data-dd-* attributes`, attrLine);
      }
      if (attrName === 'srcdoc') {
        throw new ComponentError('diagram: srcdoc is not allowed inside ```diagram', attrLine);
      }
      if (URL_ATTRS.has(attrName)) checkUrlAttr(attrName, val, attrLine);
      checkUrlFunctions(attrName, val, attrLine);

      if (attrName === 'aria-hidden' && val.trim().toLowerCase() === 'true') ariaHidden = true;
      if (svgDepth === 0 && tag !== 'svg') {
        if (attrName === 'data-dd-node' || attrName === 'data-dd-detail') hasCompanion = true;
        if (attrName === 'class' && classTokens(val).some((c) => COMPANION_CLASSES.has(c))) hasCompanion = true;
      }
    }

    if (tag === 'svg') {
      if (!firstSvgLine) firstSvgLine = line;
      if (svgDepth === 0 && !ariaHidden) nonHiddenSvgs.push(line);
      if (!isSelfClosing) svgDepth++;
      continue;
    }

    if (svgDepth === 0) {
      if (STRUCTURAL_TAGS.has(tag)) hasStructural = true;
      if (COMPANION_TAGS.has(tag)) hasCompanion = true;
    }
  }

  const tail = text.slice(last);
  if (tail.trim()) {
    hasContent = true;
    if (svgDepth === 0) hasVisibleText = true;
  }

  if (!hasContent) throw new ComponentError('diagram: block is empty; embed interactive HTML inside ```diagram', 1);
  if (!hasStructural || !hasVisibleText) {
    throw new ComponentError('diagram: include selectable HTML nodes, cards, or details outside <svg> (bare SVG images are not allowed)', firstSvgLine || 1);
  }
  if (nonHiddenSvgs.length > 0 && !hasCompanion) {
    throw new ComponentError('diagram: a non-aria-hidden <svg> needs companion selectable HTML elements (.am-dd-node, .am-dd-card, .am-dd-details, [data-dd-node], [data-dd-detail], <dl>, or <table>)', nonHiddenSvgs[0]);
  }
}

function rewriteAttrValue(raw, transform) {
  return raw.replace(ATTR_RE, (full, name, dq, sq, uq) => {
    const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : '';
    const val = dq ?? sq ?? uq;
    if (val === undefined) return full;
    const next = transform(name.toLowerCase(), val);
    return next === val ? full : `${name}=${quote}${next}${quote}`;
  });
}

/**
 * Scope every declared id and every matching reference attribute / fragment link / url(#...) inside one diagram block.
 */
export function scopeDiagramIds(html, prefix) {
  const declared = new Set();
  for (const m of html.matchAll(TOKEN_RE)) {
    if (m[1] || m[2] || m[3] === '/') continue;
    for (const am of (m[5] ?? '').matchAll(ATTR_RE)) {
      if (am[1].toLowerCase() === 'id') {
        const id = attrValue(am).trim();
        if (id) declared.add(id);
      }
    }
  }
  if (!declared.size) return html;

  const prefixId = (id) => (declared.has(id) ? `${prefix}-${id}` : id);

  return html.replace(TOKEN_RE, (full, comment, doctype, close, tagName, rawAttrs) => {
    if (comment || doctype || close === '/' || !rawAttrs) return full;
    const scopedAttrs = rewriteAttrValue(rawAttrs, (attrName, val) => {
      let next = val;
      if (ID_REF_ATTRS.has(attrName)) {
        next = prefixId(next.trim());
      } else if (ID_LIST_ATTRS.has(attrName)) {
        next = next.replace(/\S+/g, prefixId);
      } else if (FRAG_ATTRS.has(attrName)) {
        const trimmed = next.trim();
        if (trimmed.startsWith('#')) {
          const target = trimmed.slice(1);
          if (declared.has(target)) next = `#${prefix}-${target}`;
        }
      }
      return next.replace(URL_FUNC_RE, (urlMatch, q, ref) => {
        if (!ref.startsWith('#')) return urlMatch;
        const target = ref.slice(1);
        return declared.has(target) ? `url(${q}#${prefix}-${target}${q})` : urlMatch;
      });
    });
    return `<${tagName}${scopedAttrs}>`;
  });
}

function renderHeader({ eyebrow, title, subtitle }) {
  if (!eyebrow && !title && !subtitle) return '';
  const parts = [
    eyebrow ? `<span class="am-dd-eyebrow">${esc(eyebrow)}</span>` : '',
    title ? `<h3 class="am-dd-title">${esc(title)}</h3>` : '',
    subtitle ? `<p class="am-dd-subtitle">${esc(subtitle)}</p>` : '',
  ].filter(Boolean);
  return `<header class="am-dd-head">${parts.join('')}</header>`;
}

function findSingleAmDdRoot(html) {
  const trimmed = html.trim();
  const open = trimmed.match(/^<(div|section)(?=[\s/>])((?:"[^"]*"|'[^']*'|[^>"'])*)>/i);
  if (!open || /\/\s*>$/.test(open[0])) return null;

  const rootTag = open[1].toLowerCase();
  const rawAttrs = open[2] ?? '';
  let hasClass = false;
  let hasId = false;
  for (const am of rawAttrs.matchAll(ATTR_RE)) {
    const attrName = am[1].toLowerCase();
    if (attrName === 'class' && classTokens(attrValue(am)).includes('am-dd')) hasClass = true;
    if (attrName === 'id') hasId = true;
  }
  if (!hasClass) return null;

  let depth = 1;
  const re = new RegExp(TOKEN_RE.source, TOKEN_RE.flags);
  re.lastIndex = open[0].length;
  let m;
  while ((m = re.exec(trimmed)) !== null) {
    if (m[1] || m[2]) continue;
    if (m[4].toLowerCase() !== rootTag) continue;
    if (m[3] === '/') depth--;
    else if (!/\/\s*>$/.test(m[0])) depth++;
    if (depth === 0) {
      if (re.lastIndex !== trimmed.length) return null;
      return { trimmed, rootTag: open[1], openTag: open[0], rawAttrs, hasId };
    }
  }
  return null;
}

function mergeRootAttrs(rootTag, rawAttrs, prefix, wide) {
  let idInserted = false;
  const updated = rawAttrs.replace(ATTR_RE, (full, name, dq, sq, uq) => {
    if (name.toLowerCase() !== 'class') return full;
    const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
    const val = dq ?? sq ?? uq ?? '';
    const tokens = classTokens(val);
    if (wide && !tokens.includes('am-dd--wide')) tokens.push('am-dd--wide');
    idInserted = true;
    return `${name}=${quote}${tokens.join(' ')}${quote} id="${prefix}"`;
  });
  const attrs = idInserted ? updated : ` id="${prefix}"${updated}`;
  return `<${rootTag}${attrs}>`;
}

function wrapDiagram(scoped, prefix, args) {
  const attrs = parseAttrs(args ?? '');
  const wide = attrs.wide === true;
  const header = renderHeader({
    eyebrow: typeof attrs.eyebrow === 'string' ? attrs.eyebrow.trim() : '',
    title: typeof attrs.title === 'string' ? attrs.title.trim() : '',
    subtitle: typeof attrs.subtitle === 'string' ? attrs.subtitle.trim() : '',
  });
  const root = findSingleAmDdRoot(scoped);
  if (root && !root.hasId) {
    const mergedOpen = mergeRootAttrs(root.rootTag, root.rawAttrs, prefix, wide);
    return `${mergedOpen}${header}${root.trimmed.slice(root.openTag.length)}`;
  }
  return `<div class="am-dd${wide ? ' am-dd--wide' : ''}" id="${prefix}">${header}${scoped.trim()}</div>`;
}

export default {
  name: 'diagram',
  summary: 'Interactive selectable HTML diagram (alias: diagram-design)',
  pageOnly: true,
  pageOnlyReason: 'a video cannot show interactive HTML diagrams',
  scalesOwnSvg: true,
  syntax: `\`\`\`diagram [wide] [eyebrow="..."] [title="..."] [subtitle="..."]
<div class="am-dd" data-dd-explore>
  <div class="am-dd-stage">
    <div class="am-dd-node" data-dd-node="a" tabindex="0">Node A</div>
  </div>
  <dl class="am-dd-details">
    <div class="am-dd-detail" data-dd-detail="a"><dt>Node A</dt><dd>Detail text.</dd></div>
  </dl>
</div>
\`\`\`
- Also accepts the fence alias \`\`\`diagram-design and :::diagram / :::diagram-design blocks.
- Build nodes, cards, legends, and detail lists as selectable HTML elements. An <svg> layer is allowed for connectors (with aria-hidden="true") or plots paired with companion HTML nodes/details.
- Rejects full HTML shells, <script>, <style>, <link>, <img>, inline on* handlers, and remote/unsafe URLs.
- Cannot be placed inside an ask option preview.`,
  example: EXAMPLE,
  render(text, { args, uid, inAskPreview } = {}) {
    if (inAskPreview) {
      throw new ComponentError('diagram: interactive diagrams cannot be used inside ask option previews; use a compact flow, state, or tree preview instead', 0);
    }
    validateDiagramHtml(text);
    const prefix = uid();
    const scoped = scopeDiagramIds(String(text), prefix);
    return wrapDiagram(scoped, prefix, args);
  },
};
