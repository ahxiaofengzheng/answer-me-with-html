import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderDoc, RenderError } from '../src/render.js';
import { renderVideo } from '../src/video/render.js';
import { replyText } from '../src/runtime/reply-text.js';
import { normalizeSent, remarkSignature, computePending, markSentState } from '../src/runtime/reply-pending.js';
import {
  createMessageId,
  parseTargetsEvent,
  reconcileTargets,
  formatTargetOptionLabel,
  buildDeliverRequest,
  createDeliveryError,
  isOfflineError,
} from '../src/runtime/reply-targets.js';
import { lintDoc } from '../src/lint/ste.js';
import { parseDoc } from '../src/parse.js';
import { RUNTIME_JS } from '../src/assets.js';
import { startBroker } from '../src/mcp-broker.js';
import { connect } from 'node:net';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import en from '../src/languages/en.js';
import { LANGUAGES } from '../src/languages/registry.js';

const draft = (fence, body) => `---\ntitle: Cache\nlang: en\n---\n## A Panel\n${fence}\n${body}\n\`\`\`\n`;
const ASK = 'Which cache do we use?\n* Redis | keeps data after a restart\n- Memcached';
const errorOf = (src) => {
  try {
    renderDoc(src);
  } catch (err) {
    return err;
  }
  return null;
};

test('ask: one choice renders radios, and the suggested option has a tag but starts unchecked', () => {
  const { html, stats } = renderDoc(draft('```ask', ASK));
  assert.equal(stats.components.ask, 1);
  assert.match(html, /<fieldset class="am-ask" data-ask="am\d+"><legend class="am-ask-q">Which cache do we use\?<\/legend>/);
  assert.match(html, /<input type="radio" name="am\d+" value="Redis" data-suggested><span class="am-ask-body"><span class="am-ask-label">Redis<\/span> <span class="am-ask-tag">suggested<\/span><small class="am-ask-note">keeps data after a restart<\/small><\/span><\/label>/);
  assert.match(html, /<input type="radio" name="am\d+" value="Memcached"><span class="am-ask-body"><span class="am-ask-label">Memcached<\/span><\/span><\/label>/);
  assert.ok(!/<input[^>]*\schecked/.test(html), 'no option starts checked');
});

test('ask: multi renders checkboxes and allows several or no suggestions', () => {
  const { html } = renderDoc(draft('```ask multi', 'What do we log?\n* Retry\n* Give up\n- Every write'));
  assert.match(html, /<fieldset class="am-ask" data-ask="am\d+" data-multi>/);
  assert.equal(html.match(/type="checkbox"[^>]* data-suggested/g).length, 2);
  assert.ok(!/<input[^>]*\schecked/.test(html), 'suggested checkboxes start unchecked too');
  assert.doesNotThrow(() => renderDoc(draft('```ask multi', 'What do we log?\n- Retry\n- Give up')));
});

test('ask: an option preview is drawn in the card canvas, and cards makes a grid', () => {
  const body = 'Which cache?\n* Redis\n  :::flow\n  Client -> Cache: get\n  :::\n- Memcached';
  const { html, stats } = renderDoc(draft('```ask cards', body));
  assert.match(html, /<fieldset class="am-ask am-ask--cards" data-ask="am\d+">/);
  assert.match(html, /<div class="am-ask-opts"><div class="am-ask-card"><label class="am-ask-opt">/);
  assert.match(html, /<\/label><div class="am-ask-preview"><figure class="am-diagram am-flow">/);
  assert.match(html, /am-ask-preview[\s\S]*<\/figure><\/div><\/div>/);
  assert.equal(stats.components.ask, 1);
  assert.equal(stats.components.flow, 1);
  // Without cards the same preview renders, and the fieldset keeps its list layout.
  const plain = renderDoc(draft('```ask', body)).html;
  assert.match(plain, /<fieldset class="am-ask" data-ask="am\d+">/);
  assert.match(plain, /<div class="am-ask-preview"><figure class="am-diagram am-flow">/);
});

test('ask: a preview can be html or svg, and an option without one has no canvas', () => {
  const body = 'Which cache?\n* Redis\n  :::html\n  <b class="preview-mark">redis</b>\n  :::\n- Memcached';
  const { html } = renderDoc(draft('```ask', body));
  assert.match(html, /<div class="am-ask-preview"><b class="preview-mark">redis<\/b><\/div>/);
  assert.equal(html.match(/class="am-ask-preview"/g).length, 1);
  const svgBody = 'Which shape?\n* Circle\n  :::svg\n  <svg viewBox="0 0 10 10"><circle r="5"/></svg>\n  :::\n- Square';
  const svgDoc = renderDoc(draft('```ask', svgBody)).html;
  assert.match(svgDoc, /<div class="am-ask-preview"><svg viewBox="0 0 10 10"><circle r="5"\/><\/svg><\/div>/);
});

test('ask: a ``` fence inside a preview hides its ::: lines, and a raw html preview stays opaque', () => {
  const body = 'Which?\n* A Code\n  :::callout\n  ```text\n  :::\n  ```\n  :::\n- B none';
  const fenced = renderDoc(draft('```ask', body)).html;
  assert.match(fenced, /<div class="am-ask-preview">[\s\S]*:::[\s\S]*<\/div>/);
  assert.equal(fenced.match(/class="am-ask-opt"/g).length, 2);
  const colon = renderDoc(`---\ntitle: Fence\nlang: en\n---\n## A Panel\n:::ask\n${body}\n:::\nAfter.\n`).html;
  assert.equal(colon.match(/class="am-ask-opt"/g).length, 2, 'the :::ask form finds the same close');
  // In raw html a ``` line is text, not a fence, so the next bare ::: still ends the preview.
  const raw = renderDoc(draft('```ask', 'Which?\n* A\n  :::html\n  ```\n  <b>x</b>\n  :::\n- B')).html;
  assert.match(raw, /<div class="am-ask-preview">```\s*<b>x<\/b><\/div>/);
});

test('ask: a :::ask block takes a preview, like its fenced form', () => {
  const body = 'Which cache?\n* Redis\n  :::html\n  <b class="preview-mark">redis</b>\n  :::\n- Memcached';
  const { html } = renderDoc(`---\ntitle: Cache\nlang: en\n---\n## A Panel\n:::ask\n${body}\n:::\n`);
  assert.match(html, /<fieldset class="am-ask" data-ask="am\d+">/);
  assert.match(html, /<div class="am-ask-preview"><b class="preview-mark">redis<\/b><\/div>/);
});

test('ask: a raw preview may write ::: lines without ending the ask', () => {
  const body = 'Which cache?\n* Redis\n  :::html\n  <b class="preview-mark">redis</b>\n  :::note\n  :::\n- Memcached';
  const { html } = renderDoc(`---\ntitle: Cache\nlang: en\n---\n## A Panel\n:::ask\n${body}\n:::\n`);
  assert.match(html, /<div class="am-ask-preview"><b class="preview-mark">redis<\/b>\n:::note<\/div>/);
  assert.match(html, /value="Memcached"/);
});

test('ask: preview errors name the draft line', () => {
  const cases = [
    ['Which?\n* A\n  :::flow\n  A -> B', /preview block is not closed/, 9],
    ['Which?\n  :::flow\n  A -> B\n  :::\n* A\n- B', /put a preview under an option/, 8],
    ['Which?\n* A\n  :::flow\n  A -> B\n  :::\n  :::flow\n  A -> C\n  :::\n- B', /one preview per option/, 12],
  ];
  for (const [body, message, line] of cases) {
    const err = errorOf(draft('```ask', body));
    assert.ok(err instanceof RenderError, `${body}: ${err}`);
    assert.equal(err.component, 'ask');
    assert.match(err.message, message);
    assert.equal(err.line, line, body);
  }
});

test('ask: the STE check skips the text inside a preview', () => {
  const long = 'Which of the two caches that the team looked at during the review last week do we utilize for the session store and the job queue in production and in staging?';
  const preview = 'This preview sentence also utilizes a very long sentence that the reader sees inside the drawing, not as prose on the page.';
  const warnings = lintDoc(parseDoc(draft('```ask', `${long}\n* Redis\n  :::html\n  <p>${preview}</p>\n  :::\n- Memcached`)));
  assert.ok(warnings.some((w) => w.line === 7 && w.rule === 'sentence-length'));
  assert.ok(!warnings.some((w) => w.line === 10), 'the preview text is not checked as page prose');
});

test('ask: the STE check skips a whole preview, also past a ::: line inside a code fence', () => {
  const preview = 'Which of the two caches that the team looked at during the review last week do we utilize for the session store and the job queue in production and in staging?';
  const body = `Which?\n* A Code\n  :::callout\n  \`\`\`text\n  :::\n  ${preview}\n  \`\`\`\n  :::\n- B none`;
  const warnings = lintDoc(parseDoc(draft('```ask', body)));
  assert.deepEqual(warnings.filter((w) => w.line >= 8 && w.line <= 13), [], 'no line of the preview is checked as page prose');
});

test('ask: the suggested tag follows the page language', () => {
  const { html } = renderDoc(`---\ntitle: 缓存\nlang: zh\n---\n## A 面板\n\`\`\`ask\n用哪个缓存？\n* Redis\n- Memcached\n\`\`\`\n`);
  assert.match(html, /<span class="am-ask-tag">建议<\/span>/);
});

test('ask: errors name the line', () => {
  const cases = [
    ['* Redis\n- Memcached', /first line is the question/, 7],
    ['Which?\n* Redis', /write 2 to 6 options, not 1/, 7],
    ['Which?\n- Redis\n- Memcached', /mark exactly one option with \* as your suggestion \(found 0\)/, 7],
    ['Which?\n* Redis\n* Memcached', /found 2/, 7],
    ['Which?\n* Redis\nMemcached', /"Memcached" is not an option/, 9],
    ['Which?\n* Redis\n- Redis', /two options are both "Redis"/, 9],
  ];
  for (const [body, message, line] of cases) {
    const err = errorOf(draft('```ask', body));
    assert.ok(err instanceof RenderError, `${body}: ${err}`);
    assert.equal(err.component, 'ask');
    assert.match(err.message, message);
    assert.equal(err.line, line, body);
  }
});

test('ask: an ask before the first panel is an error, since its answer belongs to a panel', () => {
  const err = errorOf(`---\ntitle: Cache\nlang: en\n---\n\`\`\`ask\n${ASK}\n\`\`\`\n## A Panel\nText.\n`);
  assert.ok(err instanceof RenderError);
  assert.equal(err.line, 5);
  assert.match(err.message, /ask belongs in a panel/);
});

test('ask: a video cannot take answers', async () => {
  const src = `---\ntitle: Cache\ntemplate: video\nlang: en\n---\n## Pick\n\`\`\`ask\n${ASK}\n\`\`\`\n> Pick one.\n`;
  await assert.rejects(renderVideo(src), (err) => err instanceof RenderError && /page only/.test(err.message));
});

test('ask: the STE check reads the question and the options', () => {
  const long = 'Which of the two caches that the team looked at during the review last week do we utilize for the session store and the job queue in production and in staging?';
  const warnings = lintDoc(parseDoc(draft('```ask', `${long}\n* Redis\n- Memcached`)));
  assert.ok(warnings.some((w) => w.line === 7 && w.rule === 'sentence-length'));
  assert.ok(warnings.some((w) => w.line === 7 && /utilize/.test(w.message)));
});

test('reply: every page has a Reply button that carries its labels', () => {
  const { html } = renderDoc('## A\nText.\n');
  const ui = JSON.parse(html.match(/data-am="reply" data-ui="([^"]*)"/)[1].replace(/&quot;/g, '"'));
  assert.equal(ui.copy, en.ui.reply.copy);
  assert.equal(ui.done, en.ui.done);
  assert.ok(RUNTIME_JS.includes('function replyText('));
  assert.ok(!/^export /m.test(RUNTIME_JS));
});

test('reply: every page carries the drawn reply view and the bar at the bottom', () => {
  const { html } = renderDoc('## A\nText.\n');
  assert.ok(RUNTIME_JS.includes('function replyViewHtml('));
  assert.match(html, /am-reply-bar/);
  assert.match(html, /am-reply-view/);
  assert.match(html, /am-reply-raw/);
  assert.match(html, /am-remark-change/);
});

test('reply: every language labels the raw fold, the preview button and the bar counts', () => {
  for (const { id, ui: labels } of LANGUAGES) {
    assert.equal(typeof labels.reply.raw, 'string', `${id} raw`);
    assert.equal(typeof labels.reply.preview, 'string', `${id} preview`);
    for (const kind of ['answered', 'comments', 'remarks']) assert.ok(labels.reply.count[kind].includes('{n}'), `${id} count.${kind}`);
  }
});

const ui = en.ui.reply;

test('replyText: changed, confirmed and untouched decisions say so', () => {
  const text = replyText({
    title: 'Cache',
    ui,
    comments: [],
    decisions: [
      { panel: 'A', question: 'Which cache?', picked: ['Memcached'], suggested: ['Redis'], touched: true },
      { panel: 'B', question: 'Retry?', picked: ['Yes'], suggested: ['Yes'], touched: true },
      { panel: 'B', question: 'Log what?', picked: ['Retry', 'Give up'], suggested: ['Give up', 'Retry'], touched: true },
      { panel: 'C', question: 'Extras?', picked: [], suggested: ['Metrics'], touched: true },
      { panel: 'C', question: 'Which queue?', picked: [], suggested: ['SQS'], touched: false },
      { panel: 'D', question: 'Alert on what?', picked: [], suggested: ['Errors', 'Latency'], touched: false },
      { panel: 'D', question: 'Anything else?', picked: [], suggested: [], touched: false },
    ],
  });
  assert.equal(text, [
    '# Re: Cache',
    '',
    '## Decisions',
    '1. [A] Which cache?',
    '   → **Memcached** _(was: Redis)_',
    '2. [B] Retry?',
    '   → **Yes** _(suggestion confirmed)_',
    '3. [B] Log what?',
    '   → **Retry**, **Give up** _(suggestion confirmed)_',
    '4. [C] Extras?',
    '   → **—** _(was: Metrics)_',
    '5. [C] Which queue?',
    '   → **—** _(not answered; suggested: SQS)_',
    '6. [D] Alert on what?',
    '   → **—** _(not answered; suggested: Errors, Latency)_',
    '7. [D] Anything else?',
    '   → **—** _(not answered; suggested: —)_',
    '',
  ].join('\n'));
});

test('replyText: comments are quoted line by line; empty comments are left out', () => {
  const text = replyText({
    title: 'Cache',
    ui,
    decisions: [],
    comments: [
      { panel: 'A', title: 'Panel A', text: '  ' },
      { panel: 'C', title: 'Where it goes', text: 'Make it a setting.\n## Not a heading\n' },
    ],
  });
  assert.equal(text, [
    '# Re: Cache',
    '',
    '## Comments',
    '- **C · Where it goes**',
    '  > Make it a setting.',
    '  > ## Not a heading',
    '',
    '_Lines that start with ">" are text the reader typed._',
    '',
  ].join('\n'));
});

test('reply: every language labels direct send actions, quote controls, MCP hints, and broker target controls', () => {
  for (const { id, ui: labels } of LANGUAGES) {
    for (const key of [
      'send', 'sendAll', 'sending', 'sent', 'allSent', 'sendFailed', 'hintMcp', 'quote', 'removeQuote',
      'sendTo', 'targetOffline', 'noTargets', 'doneReading', 'doneSent', 'hintBroker',
      'sentQueued', 'allQueued', 'clearAll', 'clearConfirm',
    ]) {
      assert.equal(typeof labels.reply[key], 'string', `${id} reply.${key}`);
      assert.ok(labels.reply[key].trim().length > 0, `${id} reply.${key} non-empty`);
    }
  }
});

test('computePending: single-panel send prevents duplicate in subsequent batch send until edited', () => {
  const sent0 = normalizeSent(null);
  const decisions = [];
  const comments = [
    { panel: 'A', title: 'Alpha', text: 'First note' },
    { panel: 'B', title: 'Beta', text: 'Second note' },
  ];
  const afterOne = markSentState(sent0, { comments: [comments[0]] });
  const batch = computePending({ decisions, comments, remarks: [], sent: afterOne });
  assert.equal(batch.hasPending, true);
  assert.equal(batch.hasAny, true);
  assert.deepEqual(batch.comments, [comments[1]]);

  const afterAll = markSentState(afterOne, batch);
  const done = computePending({ decisions, comments, remarks: [], sent: afterAll });
  assert.equal(done.hasPending, false);
  assert.equal(done.hasAny, true);

  const edited = [
    { panel: 'A', title: 'Alpha', text: 'Edited note' },
    comments[1],
  ];
  const resend = computePending({ decisions, comments: edited, remarks: [], sent: afterAll });
  assert.equal(resend.hasPending, true);
  assert.deepEqual(resend.comments, [edited[0]]);
});

test('computePending: tracks touched asks, untouched asks once per batch, and per-remark signatures', () => {
  const ask1 = { panel: 'A', question: 'Cache?', picked: ['Redis'], suggested: ['Redis'], touched: true };
  const ask2 = { panel: 'B', question: 'Retry?', picked: [], suggested: ['Yes'], touched: false };
  const r1 = { id: 'A|p|one', panel: 'A', quote: 'one', kind: 'question', note: 'why?' };
  const r2 = { id: 'B|p|two', panel: 'B', quote: 'two', kind: 'concern', note: 'risk' };

  const none = computePending({ decisions: [ask2], comments: [], remarks: [], sent: normalizeSent() });
  assert.equal(none.hasPending, false);
  assert.equal(none.hasAny, false);

  const first = computePending({ decisions: [ask1, ask2], comments: [], remarks: [r1], sent: normalizeSent() });
  assert.equal(first.hasPending, true);
  assert.deepEqual(first.decisions, [ask1, ask2]);
  assert.deepEqual(first.remarks, [r1]);

  const sent1 = markSentState(normalizeSent(), first);
  const commentOnly = { panel: 'C', title: 'Config', text: 'Use env' };
  const second = computePending({ decisions: [ask1, ask2], comments: [commentOnly], remarks: [r1, r2], sent: sent1 });
  assert.equal(second.hasPending, true);
  assert.deepEqual(second.decisions, []);
  assert.deepEqual(second.comments, [commentOnly]);
  assert.deepEqual(second.remarks, [r2]);

  const ask2Answered = { ...ask2, picked: ['No'], touched: true };
  const third = computePending({ decisions: [ask1, ask2Answered], comments: [commentOnly], remarks: [r1, r2], sent: markSentState(sent1, second) });
  assert.equal(third.hasPending, true);
  assert.deepEqual(third.decisions, [ask2Answered]);
  assert.equal(remarkSignature(r1), 'question\0why?');
});

test('runtime: page script embeds pending helpers, quote helpers, MCP bridge, per-panel send actions, and remark ids', () => {
  assert.ok(RUNTIME_JS.includes('function computePending('));
  assert.ok(RUNTIME_JS.includes('function markSentState('));
  assert.ok(RUNTIME_JS.includes('function parseCommentSegments('));
  assert.ok(!/^export /m.test(RUNTIME_JS));
  assert.ok(!/^import \{/m.test(RUNTIME_JS));
  assert.match(RUNTIME_JS, /__amMcp/);
  assert.match(RUNTIME_JS, /am-comment-actions/);
  assert.match(RUNTIME_JS, /am-btn--send-one/);
  assert.match(RUNTIME_JS, /am-quote-pop/);
  assert.match(RUNTIME_JS, /am-comment-input/);
  assert.match(RUNTIME_JS, /id:\s*key/);
  const { html } = renderDoc('## A\nText.\n');
  const uiData = JSON.parse(html.match(/data-am="reply" data-ui="([^"]*)"/)[1].replace(/&quot;/g, '"'));
  assert.equal(uiData.quote, en.ui.reply.quote);
  assert.equal(uiData.removeQuote, en.ui.reply.removeQuote);
  assert.match(html, /\.am-comment-actions\b/);
  assert.match(html, /\.am-comment-status\b/);
  assert.match(html, /\.am-btn--send-one\b/);
  assert.match(html, /\.am-comment-input\b/);
  assert.match(html, /\.am-quote-chip\b/);
  assert.match(html, /\.am-quote-pop\b/);
  assert.match(html, /\.am-rv-qmark\b/);
});

test('runtime: sibling guards ignore contenteditable comment editors and quote popover', () => {
  assert.match(RUNTIME_JS, /\.am-quote-pop/);
  const remarkPart = RUNTIME_JS.slice(RUNTIME_JS.indexOf('data-am="remark"'));
  assert.match(remarkPart, /\.am-comment\b/);
  assert.match(remarkPart, /\.am-quote-pop\b/);
});

test('reply-targets: reconcileTargets defaults to originSessionId and never silently switches off disconnected targets', () => {
  const codex = { sessionId: 'codex-1', label: 'Codex · repo' };
  const dsh = { sessionId: 'dsh-1', label: 'DSH · repo' };

  const initial = reconcileTargets({
    sessions: [dsh, codex],
    originSessionId: 'codex-1',
    originLabel: 'Codex · repo',
  });
  assert.equal(initial.selectedId, 'codex-1');
  assert.equal(initial.selectedOnline, true);
  assert.deepEqual(initial.options, [
    { sessionId: 'dsh-1', label: 'DSH · repo', online: true, isOrigin: false },
    { sessionId: 'codex-1', label: 'Codex · repo', online: true, isOrigin: true },
  ]);

  // Origin already offline at load: keep explicit offline option instead of switching to dsh-1.
  const originOffline = reconcileTargets({
    sessions: [dsh],
    originSessionId: 'codex-1',
    originLabel: 'Codex · repo',
  });
  assert.equal(originOffline.selectedId, 'codex-1');
  assert.equal(originOffline.selectedOnline, false);
  const offlineOriginOpt = originOffline.options.find((o) => o.sessionId === 'codex-1');
  assert.ok(offlineOriginOpt);
  assert.equal(offlineOriginOpt.online, false);
  assert.equal(offlineOriginOpt.isOrigin, true);
  assert.equal(formatTargetOptionLabel(offlineOriginOpt), 'Codex · repo (offline)');

  // User switched to dsh-1, then dsh-1 disconnects while codex-1 stays online.
  const userOffline = reconcileTargets({
    sessions: [codex],
    originSessionId: 'codex-1',
    originLabel: 'Codex · repo',
    selectedId: 'dsh-1',
    knownLabels: initial.knownLabels,
  });
  assert.equal(userOffline.selectedId, 'dsh-1');
  assert.equal(userOffline.selectedOnline, false);
  const offlineUserOpt = userOffline.options.find((o) => o.sessionId === 'dsh-1');
  assert.ok(offlineUserOpt);
  assert.equal(offlineUserOpt.label, 'DSH · repo');
  assert.equal(offlineUserOpt.online, false);
  assert.equal(formatTargetOptionLabel(offlineUserOpt), 'DSH · repo (offline)');

  // Deduplication and empty list with no origin.
  const dedup = reconcileTargets({ sessions: [dsh, dsh], originSessionId: null, selectedId: null });
  assert.equal(dedup.options.length, 1);
  assert.equal(dedup.selectedId, 'dsh-1');
  const empty = reconcileTargets({ sessions: [], originSessionId: null, selectedId: null });
  assert.equal(empty.selectedId, '');
  assert.equal(empty.selectedOnline, false);
  assert.deepEqual(empty.options, []);
});

test('reply-targets: parseTargetsEvent, messageId, deliver payload, and offline error helpers', () => {
  assert.deepEqual(
    parseTargetsEvent(JSON.stringify({
      originSessionId: 'codex-1',
      sessions: [{ sessionId: 'codex-1', label: 'Codex · repo' }, { label: 'bad' }, null],
    })),
    {
      originSessionId: 'codex-1',
      sessions: [{ sessionId: 'codex-1', label: 'Codex · repo' }],
    },
  );
  assert.equal(parseTargetsEvent('{not-json'), null);
  assert.equal(parseTargetsEvent('[]'), null);

  const id1 = createMessageId({ randomUUID: () => 'uuid-1' });
  const id2 = createMessageId({});
  assert.equal(id1, 'uuid-1');
  assert.ok(typeof id2 === 'string' && id2.length > 4);
  assert.notEqual(createMessageId({}), createMessageId({}));

  assert.deepEqual(
    buildDeliverRequest({
      targetSessionId: 'codex-1',
      messageId: 'm-1',
      kind: 'panel',
      markdown: '# Re: Page',
      panelId: 'A',
      pageId: 'pg-1',
    }),
    { targetSessionId: 'codex-1', messageId: 'm-1', kind: 'panel', markdown: '# Re: Page', panelId: 'A', pageId: 'pg-1' },
  );
  assert.deepEqual(
    buildDeliverRequest({
      targetSessionId: 'codex-1',
      messageId: 'm-2',
      kind: 'done',
      markdown: 'ignored',
      pageId: 'pg-1',
    }),
    { targetSessionId: 'codex-1', messageId: 'm-2', kind: 'done', pageId: 'pg-1' },
  );

  const offlineErr = createDeliveryError(409, { error: 'session_offline', sessions: [{ sessionId: 'codex-1' }] });
  assert.equal(offlineErr.code, 'session_offline');
  assert.equal(offlineErr.status, 409);
  assert.equal(isOfflineError(offlineErr), true);
  assert.deepEqual(offlineErr.sessions, [{ sessionId: 'codex-1' }]);

  const timeoutErr = createDeliveryError(504, { error: 'ack_timeout', sessions: [] });
  assert.equal(timeoutErr.code, 'ack_timeout');
  assert.equal(isOfflineError(timeoutErr), false);

  const rejectedErr = createDeliveryError(502, { error: 'delivery_rejected' });
  assert.equal(rejectedErr.code, 'delivery_rejected');
  assert.equal(isOfflineError(rejectedErr), false);
});

test('runtime: page script embeds broker target selector, Done button, EventSource, and CSS cleanly', () => {
  assert.ok(RUNTIME_JS.includes('function reconcileTargets('));
  assert.ok(!/^export /m.test(RUNTIME_JS));
  assert.ok(!/^import \{/m.test(RUNTIME_JS));
  assert.match(RUNTIME_JS, /amBroker/);
  assert.match(RUNTIME_JS, /am-target-select/);
  assert.match(RUNTIME_JS, /am-btn--done/);
  assert.match(RUNTIME_JS, /EventSource/);
  const { html } = renderDoc('## A\nText.\n');
  const uiData = JSON.parse(html.match(/data-am="reply" data-ui="([^"]*)"/)[1].replace(/&quot;/g, '"'));
  for (const key of ['sendTo', 'targetOffline', 'noTargets', 'doneReading', 'doneSent', 'hintBroker']) {
    assert.equal(uiData[key], en.ui.reply[key], `data-ui.${key}`);
  }
  assert.match(html, /\.am-target-wrap\b/);
  assert.match(html, /\.am-target-select\b/);
  assert.match(html, /\.am-btn--done\b/);
});

test('broker integration: data-am-broker, /t/, /te/ SSE, exclusive /m/ delivery, 409 offline, and done', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'am-task5-broker-'));
  const pagesDir = join(dir, 'pages');
  mkdirSync(pagesDir, { recursive: true });
  const htmlFile = join(pagesDir, 'demo.html');
  writeFileSync(htmlFile, renderDoc(draft('```ask', ASK)).html, 'utf8');

  const connectClient = async (ipcPath, sessionInfo) => {
    const socket = connect(ipcPath);
    const delivered = [];
    const waiters = new Map();
    let buffer = '';
    const sendMsg = (obj) => socket.write(`${JSON.stringify(obj)}\n`);
    socket.setEncoding('utf8');
    await new Promise((res, rej) => {
      socket.once('connect', res);
      socket.once('error', rej);
    });
    socket.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.type === 'deliver') {
          delivered.push(msg);
          sendMsg({ type: 'ack', id: msg.id, ok: true, status: msg.kind === 'done' ? 'done' : 'received' });
        } else if (msg.id && waiters.has(msg.id)) {
          waiters.get(msg.id)(msg);
          waiters.delete(msg.id);
        } else if (msg.type === 'registered' && waiters.has('__reg')) {
          waiters.get('__reg')(msg);
          waiters.delete('__reg');
        }
      }
    });
    const regDone = new Promise((res) => waiters.set('__reg', res));
    sendMsg({ type: 'register', ...sessionInfo });
    await regDone;
    return {
      socket,
      delivered,
      registerPage(page) {
        const id = `req-${Math.random().toString(36).slice(2)}`;
        const p = new Promise((res) => waiters.set(id, res));
        sendMsg({ type: 'register_page', id, sessionId: sessionInfo.sessionId, ...page });
        return p;
      },
      close() {
        return new Promise((res) => {
          if (socket.destroyed) return res();
          socket.once('close', res);
          socket.destroy();
        });
      },
    };
  };

  const broker = await startBroker({ home: dir, idleMs: 60000 });
  const baseUrl = `http://127.0.0.1:${broker.port}`;
  let codex;
  let dsh;
  const sseAbort = new AbortController();
  try {
    codex = await connectClient(broker.ipcPath, {
      sessionId: 'codex-1', clientName: 'codex', harness: 'codex', label: 'Codex · repo', cwd: dir, pid: 101, pagesDir,
    });
    dsh = await connectClient(broker.ipcPath, {
      sessionId: 'dsh-1', clientName: 'dsh', harness: 'dsh', label: 'DSH · repo', cwd: dir, pid: 102, pagesDir,
    });
    const reg = await codex.registerPage({ pageId: 'demo', filePath: htmlFile, pagesDir });
    const pageRes = await fetch(reg.url, { headers: { 'Sec-Fetch-Dest': 'document' } });
    assert.equal(pageRes.status, 200);
    const pageHtml = await pageRes.text();
    const match = pageHtml.match(/data-am-broker="([^"]+)"/);
    assert.ok(match, 'broker descriptor injected');
    const descriptor = JSON.parse(match[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
    assert.equal(descriptor.originSessionId, 'codex-1');
    assert.equal(descriptor.originLabel, 'Codex · repo');
    assert.equal(descriptor.pageId, 'demo');

    // GET /t/ returns both sessions.
    const tRes = await fetch(`${baseUrl}${descriptor.targets}`, { headers: { Origin: 'null', 'Sec-Fetch-Dest': 'empty' } });
    assert.equal(tRes.status, 200);
    const tData = await tRes.json();
    assert.equal(tData.originSessionId, 'codex-1');
    assert.deepEqual(tData.sessions.map((s) => s.sessionId).sort(), ['codex-1', 'dsh-1']);

    // Open /te/ SSE stream and collect `targets` events.
    const sseEvents = [];
    const sseRes = await fetch(`${baseUrl}${descriptor.targetEvents}`, {
      headers: { Origin: 'null', 'Sec-Fetch-Dest': 'empty' },
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const dec = new TextDecoder();
    let sseBuf = '';
    const waitSse = async (predicate) => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        if (sseEvents.some(predicate)) return true;
        const { value, done } = await reader.read();
        if (done) break;
        sseBuf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = sseBuf.indexOf('\n\n')) !== -1) {
          const frame = sseBuf.slice(0, idx);
          sseBuf = sseBuf.slice(idx + 2);
          const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
          if (dataLine) sseEvents.push(parseTargetsEvent(dataLine.slice(6)));
        }
      }
      return sseEvents.some(predicate);
    };
    assert.ok(await waitSse((e) => e?.sessions.length === 2), 'initial SSE has 2 sessions');

    // Deliver panel message strictly to codex.
    const post = (payload) => fetch(`${baseUrl}${descriptor.submit}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: 'null', 'Sec-Fetch-Dest': 'empty' },
      body: JSON.stringify(payload),
    });
    const r1 = await post(buildDeliverRequest({
      targetSessionId: 'codex-1', messageId: 'm-1', kind: 'panel', panelId: 'A', markdown: '# Re: Cache\n\n> hi\n', pageId: 'demo',
    }));
    assert.equal(r1.status, 200);
    assert.equal(codex.delivered.length, 1);
    assert.equal(dsh.delivered.length, 0);

    // Deliver batch message strictly to dsh.
    const r2 = await post(buildDeliverRequest({
      targetSessionId: 'dsh-1', messageId: 'm-2', kind: 'batch', markdown: '# Re: Cache\n\n> for dsh\n', pageId: 'demo',
    }));
    assert.equal(r2.status, 200);
    assert.equal(codex.delivered.length, 1);
    assert.equal(dsh.delivered.length, 1);

    // Disconnect dsh -> SSE drops dsh -> sending to dsh returns 409 session_offline without routing to codex.
    await dsh.close();
    assert.ok(await waitSse((e) => e?.sessions.length === 1 && e.sessions[0].sessionId === 'codex-1'), 'SSE dropped dsh');
    const r3 = await post(buildDeliverRequest({
      targetSessionId: 'dsh-1', messageId: 'm-3', kind: 'panel', panelId: 'A', markdown: '# Re: Cache\n\n> lost\n', pageId: 'demo',
    }));
    assert.equal(r3.status, 409);
    const err3 = await r3.json();
    assert.equal(err3.ok, false);
    assert.equal(err3.error, 'session_offline');
    assert.equal(err3.sessions.length, 1);
    assert.equal(codex.delivered.length, 1);

    // Done message wakes codex.
    const r4 = await post(buildDeliverRequest({
      targetSessionId: 'codex-1', messageId: 'm-4', kind: 'done', pageId: 'demo',
    }));
    assert.equal(r4.status, 200);
    assert.equal(codex.delivered.length, 2);
    assert.equal(codex.delivered[1].kind, 'done');
  } finally {
    sseAbort.abort();
    await codex?.close();
    await dsh?.close();
    await broker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reply runtime: Done/batch error timers stay separated without duplicate summary text, and target switch mid-flight resets Done', async () => {
  const { readFileSync } = await import('node:fs');
  const { composeRuntime } = await import('../src/runtime/compose.js');
  assert.doesNotThrow(() => new Function(RUNTIME_JS));

  const readRuntime = (file) => readFileSync(new URL(`../src/runtime/${file}`, import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
  const runtimeCode = composeRuntime(readRuntime);

  const makeClassList = () => {
    const set = new Set();
    return {
      add: (...xs) => xs.forEach((x) => set.add(x)),
      remove: (...xs) => xs.forEach((x) => set.delete(x)),
      contains: (x) => set.has(x),
      toggle: (x, force) => {
        const next = force === undefined ? !set.has(x) : Boolean(force);
        if (next) set.add(x);
        else set.delete(x);
        return next;
      },
    };
  };

  const makeEl = (tag) => {
    const listeners = new Map();
    const attrs = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      nodeType: 1,
      className: '',
      id: '',
      value: '',
      checked: false,
      hidden: false,
      disabled: false,
      open: false,
      _text: '',
      get textContent() {
        return el._text !== null
          ? el._text
          : el.childNodes.map((n) => (n.nodeType === 3 ? n.data : (n.textContent ?? ''))).join('');
      },
      set textContent(v) {
        el._text = String(v ?? '');
        el.children = [];
        el.childNodes = [];
        el.options = [];
      },
      innerHTML: '',
      style: {},
      dataset: {},
      children: [],
      childNodes: [],
      parentElement: null,
      options: [],
      classList: makeClassList(),
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener() {},
      async dispatch(type, event = {}) {
        const ev = { target: el, preventDefault() {}, stopPropagation() {}, ...event };
        for (const fn of listeners.get(type) ?? []) await fn(ev);
      },
      click() { return el.dispatch('click'); },
      setAttribute(k, v) { attrs.set(k, String(v)); if (k === 'id') el.id = String(v); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      hasAttribute(k) { return attrs.has(k); },
      append(...nodes) {
        for (const n of nodes) {
          if (!n || typeof n !== 'object') continue;
          n.parentElement = el;
          el.children.push(n);
          el.childNodes.push(n);
          if (el.tagName === 'SELECT' && n.tagName === 'OPTION') el.options.push(n);
        }
      },
      prepend(...nodes) {
        for (const n of nodes.reverse()) {
          if (!n || typeof n !== 'object') continue;
          n.parentElement = el;
          el.children.unshift(n);
          el.childNodes.unshift(n);
        }
      },
      replaceChildren(...nodes) {
        el._text = nodes.length ? null : '';
        el.children = [];
        el.childNodes = [];
        el.options = [];
        el.append(...nodes);
      },
      remove() {},
      focus() {},
      select() {},
      scrollIntoView() {},
      closest() { return null; },
      matches() { return false; },
      contains() { return false; },
      querySelector(sel) { return el.querySelectorAll(sel)[0] ?? null; },
      querySelectorAll(sel) {
        const hits = [];
        const walk = (node) => {
          for (const child of node.children ?? []) {
            if (sel === 'strong' && child.tagName === 'STRONG') hits.push(child);
            else if (sel === 'span' && child.tagName === 'SPAN') hits.push(child);
            else if (sel === 'summary' && child.tagName === 'SUMMARY') hits.push(child);
            else if (sel === 'textarea' && child.tagName === 'TEXTAREA') hits.push(child);
            else if (sel === 'details' && child.tagName === 'DETAILS') hits.push(child);
            else if (sel === '.am-reply-view' && child.className.includes('am-reply-view')) hits.push(child);
            else if (sel === '.am-reply-actions' && child.className.includes('am-reply-actions')) hits.push(child);
            else if (sel === '[data-act="send-all"]' && child.dataset.act === 'send-all') hits.push(child);
            else if (sel === '[data-act="copy"]' && child.dataset.act === 'copy') hits.push(child);
            else if (sel === '[data-act="close"]' && child.dataset.act === 'close') hits.push(child);
            else if (sel === '.am-comment-btn' && child.className.includes('am-comment-btn')) hits.push(child);
            else if (sel === '.am-comment-input' && child.className.includes('am-comment-input')) hits.push(child);
            else if (sel === '.am-panel-head' && child.className.includes('am-panel-head')) hits.push(child);
            else if (sel === 'h2' && child.tagName === 'H2') hits.push(child);
            else if (sel === '.am-reply-bar' && child.className.includes('am-reply-bar')) hits.push(child);
            else if (sel === '.am-reply-bar-count' && child.className.includes('am-reply-bar-count')) hits.push(child);
            else if (sel === '.am-btn--done' && child.className.split(/\s+/).includes('am-btn--done')) hits.push(child);
            else if (sel === '.am-btn--reply-clear' && child.className.split(/\s+/).includes('am-btn--reply-clear')) hits.push(child);
            else if (sel === '.am-btn--reply' && child.className.split(/\s+/).includes('am-btn--reply')) hits.push(child);
            else if (sel === '.am-target-select' && child.className.includes('am-target-select')) hits.push(child);
            else if (sel === '.am-panel' && child.className.includes('am-panel')) hits.push(child);
            else if (sel === '.am-ask' && child.className.includes('am-ask')) hits.push(child);
            else if (sel === 'input' && child.tagName === 'INPUT') hits.push(child);
            walk(child);
          }
        };
        walk(el);
        return hits;
      },
      set innerHTML(val) {
        el._html = val;
        if (val.includes('am-reply-head')) {
          const head = makeEl('div'); head.className = 'am-reply-head'; head.append(makeEl('strong'), makeEl('span'));
          const view = makeEl('div'); view.className = 'am-reply-view';
          const raw = makeEl('details'); raw.className = 'am-reply-raw'; raw.append(makeEl('summary'), makeEl('textarea'));
          const actions = makeEl('div'); actions.className = 'am-reply-actions';
          const s = makeEl('button'); s.dataset.act = 'send-all';
          const c = makeEl('button'); c.dataset.act = 'copy';
          const x = makeEl('button'); x.dataset.act = 'close';
          actions.append(s, c, x);
          el.replaceChildren();
          el.append(head, view, raw, actions);
        } else if (val.includes('<span>')) {
          el.replaceChildren();
          el.append(makeEl('span'));
        }
      },
      get innerHTML() { return el._html ?? ''; },
    };
    return el;
  };

  const docListeners = new Map();
  const body = makeEl('body');
  body.dataset.amBroker = JSON.stringify({
    submit: '/m/tok/p.html',
    targets: '/t/tok/p.html',
    targetEvents: '/te/tok/p.html',
    originSessionId: 'sess-a',
    originLabel: 'Session A',
    pageId: 'p',
  });
  const replyBtn = makeEl('button');
  replyBtn.dataset.am = 'reply';
  replyBtn.dataset.ui = JSON.stringify(en.ui.reply);
  const panel = makeEl('section');
  panel.className = 'am-panel';
  panel.id = 'panel-A';
  const head = makeEl('div');
  head.className = 'am-panel-head';
  const h2 = makeEl('h2');
  h2.textContent = 'Panel A';
  head.append(h2);
  panel.append(head);
  body.append(replyBtn, panel);

  const timers = [];
  let nextTimerId = 1;
  const fakeSetTimeout = (fn, ms) => {
    const id = nextTimerId++;
    timers.push({ id, fn, ms, cleared: false });
    return id;
  };
  const fakeClearTimeout = (id) => {
    const t = timers.find((x) => x.id === id);
    if (t) t.cleared = true;
  };
  const runNextTimer = (minMs = 1000) => {
    const idx = timers.findIndex((t) => !t.cleared && t.ms >= minMs);
    if (idx === -1) return false;
    const [t] = timers.splice(idx, 1);
    t.cleared = true;
    t.fn();
    return true;
  };

  const fetchQueue = [];
  const fakeFetch = (url, opts) => {
    if (url === '/t/tok/p.html') {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          originSessionId: 'sess-a',
          sessions: [
            { sessionId: 'sess-a', label: 'Session A' },
            { sessionId: 'sess-b', label: 'Session B' },
          ],
        }),
      });
    }
    const handler = fetchQueue.shift();
    if (!handler) throw new Error(`Unexpected fetch ${url}`);
    return handler(url, opts);
  };

  const doc = {
    body,
    title: 'Demo',
    documentElement: {
      dir: 'ltr',
      dataset: {},
      style: { setProperty() {}, removeProperty() {} },
      classList: makeClassList(),
      getAttribute: () => null,
      setAttribute() {},
      hasAttribute: () => false,
      removeAttribute() {},
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    createElement: makeEl,
    createTextNode: (t) => ({ nodeType: 3, data: String(t) }),
    getElementById: () => null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchEvent() {},
    querySelector(sel) {
      if (sel === '[data-am="reply"]') return replyBtn;
      if (sel === '.am-head h1') return null;
      return body.querySelector(sel);
    },
    querySelectorAll(sel) {
      if (sel === '.am-panel') return [panel];
      if (sel === '.am-ask') return [];
      return body.querySelectorAll(sel);
    },
  };
  const win = {
    location: { pathname: '/p/tok/p.html' },
    localStorage: { getItem: () => null, setItem() {} },
    addEventListener() {},
    removeEventListener() {},
    getSelection: () => null,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  };
  const run = new Function(
    'window', 'document', 'location', 'localStorage', 'fetch', 'setTimeout', 'clearTimeout',
    'requestAnimationFrame', 'cancelAnimationFrame', 'addEventListener', 'removeEventListener',
    'queueMicrotask', 'EventSource', 'crypto',
    runtimeCode,
  );
  run(
    win, doc, win.location, win.localStorage, fakeFetch, fakeSetTimeout, fakeClearTimeout,
    () => 0, () => {}, () => {}, () => {}, (fn) => fn(), undefined, { randomUUID: () => 'msg-test' },
  );
  await new Promise((r) => setImmediate(r));

  const bar = body.querySelector('.am-reply-bar');
  const summary = bar.querySelector('.am-reply-bar-count');
  const doneBtn = bar.querySelector('.am-btn--done');
  const clearBtn = bar.querySelector('.am-btn--reply-clear');
  const barSend = bar.querySelector('.am-btn--reply');
  const targetSelect = bar.querySelector('.am-target-select');
  const commentInput = panel.querySelector('.am-comment-input');

  // 1. Done failure shows error on doneBtn ONLY (never duplicated in summary).
  fetchQueue.push(() => Promise.resolve({
    ok: false,
    status: 409,
    json: async () => ({ ok: false, error: 'session_offline' }),
  }));
  await doneBtn.click();
  await new Promise((r) => setImmediate(r));
  assert.equal(doneBtn.textContent, en.ui.reply.targetOffline);
  assert.equal(doneBtn.classList.contains('is-error'), true);
  assert.equal(summary.textContent, '');
  assert.equal(summary.hidden, true);
  assert.equal(runNextTimer(3000), true);
  assert.equal(doneBtn.textContent, en.ui.reply.doneReading);
  assert.equal(doneBtn.classList.contains('is-error'), false);

  // 2. Typing hides/disables Done; batch error timer and Done error timer remain independent.
  commentInput.value = 'Draft note';
  await commentInput.dispatch('input');
  assert.equal(doneBtn.hidden, true);
  assert.equal(doneBtn.disabled, true);
  fetchQueue.push(() => Promise.resolve({
    ok: false,
    status: 504,
    json: async () => ({ ok: false, error: 'ack_timeout' }),
  }));
  await barSend.click();
  await new Promise((r) => setImmediate(r));
  assert.equal(summary.textContent, en.ui.reply.sendFailed);
  assert.equal(barSend.textContent, en.ui.reply.sendFailed);

  // Clearing the unsent comment re-reveals Done while batchFailTimer is still pending.
  commentInput.value = '';
  await commentInput.dispatch('input');
  assert.equal(doneBtn.hidden, false);
  assert.equal(doneBtn.disabled, false);

  fetchQueue.push(() => Promise.resolve({
    ok: false,
    status: 409,
    json: async () => ({ ok: false, error: 'session_offline' }),
  }));
  await doneBtn.click();
  await new Promise((r) => setImmediate(r));
  assert.equal(summary.textContent, en.ui.reply.sendFailed);
  assert.equal(doneBtn.textContent, en.ui.reply.targetOffline);

  // Firing batch timer first clears only batchError/barSend; doneBtn stays on targetOffline.
  assert.equal(runNextTimer(3000), true);
  assert.equal(barSend.textContent, en.ui.reply.sendAll);
  assert.notEqual(summary.textContent, en.ui.reply.sendFailed);
  assert.equal(doneBtn.textContent, en.ui.reply.targetOffline);

  // Firing done timer clears only doneError/doneBtn.
  assert.equal(runNextTimer(3000), true);
  assert.equal(doneBtn.textContent, en.ui.reply.doneReading);
  assert.equal(doneBtn.classList.contains('is-error'), false);

  // 2b. Queued status when agent is idle reveals distinct non-misleading queued status and restores Done after send.
  commentInput.value = 'Idle note';
  await commentInput.dispatch('input');
  assert.equal(doneBtn.hidden, true);
  fetchQueue.push(() => Promise.resolve({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, status: 'queued' }),
  }));
  await barSend.click();
  await new Promise((r) => setImmediate(r));
  assert.equal(summary.textContent, en.ui.reply.allQueued);
  assert.equal(summary.classList.contains('is-queued'), true);
  assert.equal(doneBtn.hidden, false);
  assert.equal(doneBtn.disabled, false);
  assert.equal(clearBtn.hidden, false);

  // Clicking Clear all once clears already-sent replies immediately (no confirmation prompt needed).
  await clearBtn.click();
  await new Promise((r) => setImmediate(r));
  assert.equal(commentInput.value, '');
  assert.equal(clearBtn.hidden, true);
  assert.equal(summary.hidden, true);
  assert.equal(doneBtn.hidden, false);

  // With unsent draft text, Clear all arms on first click and clears on second click.
  commentInput.value = 'Unsent draft';
  await commentInput.dispatch('input');
  assert.equal(clearBtn.hidden, false);
  await clearBtn.click();
  assert.equal(clearBtn.textContent, en.ui.reply.clearConfirm);
  assert.equal(clearBtn.classList.contains('is-armed'), true);
  assert.equal(commentInput.value, 'Unsent draft');
  await clearBtn.click();
  assert.equal(commentInput.value, '');
  assert.equal(clearBtn.hidden, true);
  assert.equal(clearBtn.classList.contains('is-armed'), false);
  assert.equal(clearBtn.textContent, en.ui.reply.clearAll);

  // 3. Target switch mid-flight during sendingDone resets Done button instead of marking Done ✓.
  let resolveDone;
  fetchQueue.push(() => new Promise((res) => { resolveDone = res; }));
  const inflight = doneBtn.click();
  assert.equal(doneBtn.textContent, en.ui.reply.sending);
  targetSelect.value = 'sess-b';
  await targetSelect.dispatch('change');
  resolveDone({ ok: true, status: 200, json: async () => ({ ok: true, status: 'accepted' }) });
  await inflight;
  await new Promise((r) => setImmediate(r));
  assert.equal(doneBtn.disabled, false);
  assert.equal(doneBtn.textContent, en.ui.reply.doneReading);
  assert.equal(doneBtn.classList.contains('is-done'), false);

  // 4. Rejecting inflight Done after target switch also resets cleanly without sticking error onto new target.
  let rejectDone;
  fetchQueue.push(() => new Promise((_res, rej) => { rejectDone = rej; }));
  const inflightErr = doneBtn.click();
  targetSelect.value = 'sess-a';
  await targetSelect.dispatch('change');
  rejectDone(new Error('network_drop'));
  await inflightErr;
  await new Promise((r) => setImmediate(r));
  assert.equal(doneBtn.disabled, false);
  assert.equal(doneBtn.textContent, en.ui.reply.doneReading);
  assert.equal(doneBtn.classList.contains('is-error'), false);
});
