import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  QUOTE_OPEN,
  QUOTE_CLOSE,
  sanitizeQuoteSource,
  serializeCommentSegments,
  parseCommentSegments,
  formatCommentReplyLines,
  segmentsToClipboardHtml,
  clipboardNodesToSegments,
} from '../src/runtime/comment-quote.js';
import { replyText } from '../src/runtime/reply-text.js';
import { replyViewHtml } from '../src/runtime/reply-view.js';
import en from '../src/languages/en.js';

test('sanitizeQuoteSource: normalizes newlines, strips word joiners, keeps backslashes, and neutralizes quote delimiters', () => {
  assert.equal(sanitizeQuoteSource('  line1\r\nline2\u2060  '), 'line1\nline2');
  assert.equal(sanitizeQuoteSource('C:\\Users\\demo\\file.js'), 'C:\\Users\\demo\\file.js');
  assert.equal(sanitizeQuoteSource(`text with ${QUOTE_OPEN}inner${QUOTE_CLOSE}`), 'text with “inner”');
  assert.equal(sanitizeQuoteSource('   \n\t '), '');
});

test('serializeCommentSegments and parseCommentSegments: round-trip single, multiline, and mixed segments', () => {
  const segments = [
    { type: 'quote', text: 'first snippet' },
    { type: 'text', value: '\nCheck ' },
    { type: 'quote', text: 'line A\nline B' },
    { type: 'text', value: ' and C:\\repo\\a.js' },
  ];
  const serialized = serializeCommentSegments(segments);
  assert.equal(serialized, `${QUOTE_OPEN} first snippet ${QUOTE_CLOSE}\nCheck ${QUOTE_OPEN} line A\nline B ${QUOTE_CLOSE} and C:\\repo\\a.js`);
  assert.deepEqual(parseCommentSegments(serialized), segments);
  assert.deepEqual(parseCommentSegments(`${QUOTE_OPEN} empty next ${QUOTE_CLOSE}`), [{ type: 'quote', text: 'empty next' }]);
  assert.deepEqual(parseCommentSegments('plain only'), [{ type: 'text', value: 'plain only' }]);
  assert.deepEqual(parseCommentSegments(''), []);
});

test('parseCommentSegments: acceptBareLine recognizes pasted bare quote lines only when enabled', () => {
  const raw = `${QUOTE_OPEN} bare line quote\nmy reply`;
  assert.deepEqual(parseCommentSegments(raw), [{ type: 'text', value: raw }]);
  assert.deepEqual(parseCommentSegments(raw, { acceptBareLine: true }), [
    { type: 'quote', text: 'bare line quote' },
    { type: 'text', value: '\nmy reply' },
  ]);
});

test('formatCommentReplyLines and replyText: quote segments format cleanly inside > lines', () => {
  assert.deepEqual(
    formatCommentReplyLines(`${QUOTE_OPEN} alpha ${QUOTE_CLOSE}`),
    [`  > ${QUOTE_OPEN} alpha`],
  );
  assert.deepEqual(
    formatCommentReplyLines(`${QUOTE_OPEN} line 1\nline 2 ${QUOTE_CLOSE}\nmy comment`),
    [`  > ${QUOTE_OPEN} line 1`, '  >   line 2', '  > my comment'],
  );
  assert.deepEqual(
    formatCommentReplyLines(`${QUOTE_OPEN} foo ${QUOTE_CLOSE} bar`),
    [`  > ${QUOTE_OPEN} foo`, '  > bar'],
  );

  const md = replyText({
    title: 'Design',
    decisions: [],
    comments: [
      { panel: 'A', title: 'Overview', text: `${QUOTE_OPEN} local patch ${QUOTE_CLOSE}\nAdd details.` },
    ],
    ui: en.ui.reply,
  });
  assert.equal(md, [
    '# Re: Design',
    '',
    '## Comments',
    '- **A · Overview**',
    `  > ${QUOTE_OPEN} local patch`,
    '  > Add details.',
    '',
    `_${en.ui.reply.typed}_`,
    '',
  ].join('\n'));
});

test('replyViewHtml: renders quoted lines with accent quote mark and leaves normal comment lines intact', () => {
  const html = replyViewHtml([
    '# Re: Design',
    '',
    '## Comments',
    '- **A · Overview**',
    `  > ${QUOTE_OPEN} local patch`,
    '  > Add details.',
  ].join('\n'));
  assert.match(html, /<div class="am-rv-quote" dir="ltr"><span class="am-rv-qmark" aria-hidden="true">❝<\/span> <bdi dir="ltr">local patch<\/bdi><\/div>/);
  assert.match(html, /<div class="am-rv-quote" dir="ltr">Add details\.<\/div>/);
});

test('segmentsToClipboardHtml and clipboardNodesToSegments: round-trip quote markers and line breaks', () => {
  const segments = [
    { type: 'text', value: 'Look: ' },
    { type: 'quote', text: 'A & B <tag> "ok"' },
    { type: 'text', value: '\nNext line' },
  ];
  const html = segmentsToClipboardHtml(segments);
  assert.match(html, /data-am-quote="A &amp; B &lt;tag&gt; &quot;ok&quot;"/);

  const root = {
    childNodes: [
      { nodeType: 3, data: 'Look: ' },
      { nodeType: 1, tagName: 'SPAN', getAttribute: (n) => (n === 'data-am-quote' ? 'A & B <tag> "ok"' : null), childNodes: [] },
      { nodeType: 1, tagName: 'BR', getAttribute: () => null, childNodes: [] },
      { nodeType: 3, data: 'Next line' },
    ],
  };
  assert.deepEqual(clipboardNodesToSegments(root), segments);
});
