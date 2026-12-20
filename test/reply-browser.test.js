// Browser seam for answering on the page: render a page with asks, then pick, comment, open Reply and reload in headless Chrome.
// Needs Chrome, so it runs only with AM_E2E=1 (CI job `video`) like test/layout-browser.test.js.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { connect as netConnect } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { connect, devtoolsUrl, findChrome } from '../src/video/export.js';
import { startServer, pageLink, pageToken } from '../src/serve.js';
import { startBroker } from '../src/mcp-broker.js';
import { readMcpState } from '../src/mcp-state.js';
import { getMcpViewerHtml } from '../src/mcp-viewer/asset.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CHROME = findChrome();
const SKIP = process.env.AM_E2E !== '1'
  ? 'set AM_E2E=1 to run the browser reply tests'
  : !CHROME ? 'no Chrome found (set AM_CHROME)' : typeof WebSocket === 'undefined' ? 'needs Node 22 (built-in WebSocket)' : false;

const DRAFT = `---
title: Cache for the session store
lang: en
---
## A The cache keeps sessions
\`\`\`ask
Which cache do we use?
* Redis | keeps data after a restart
- Memcached
\`\`\`

## B The worker retries
\`\`\`ask multi
Which events do we log?
* Retry
- Every write
\`\`\`

## D Release
\`\`\`ask
Do we ship it this week?
* Yes
- No
\`\`\`

## C Where the change goes
\`\`\`ts
export const TTL = 30 * 60
\`\`\`
`;

// A preview may contain a mock ask, a real ask, and a panel; none belongs to the page's decisions.
const PREVIEW_DRAFT = `---
title: Preview
lang: en
---
## A Nested
\`\`\`ask
Which outer?
* Outer A
  :::html
  <fieldset class="am-ask" data-ask="mock"><legend>Mock question?</legend><label><input type="radio" name="mock" value="Ghost" data-suggested checked>Ghost</label></fieldset>
  <section class="am-panel" id="panel-A"><div class="am-panel-body">Mock panel</div></section>
  :::
- Outer B
  :::ask
  Which inner?
  * Inner A
  - Inner B
  :::
\`\`\`
`;

// In cards the whole card looks clickable; a control in the drawing is still a picture.
const CARDS_DRAFT = `---
title: Cards
lang: en
---
## A Pick
\`\`\`ask cards
Which landing?
* Lead with the outcome | the headline states the result
  :::html
  <b class="pick-mark">lead</b>
  :::
- Open with a visual | a full-width image sets the tone
  :::html
  <b class="pick-mark">visual</b>
  <input type="text" class="mock-field" aria-label="mock">
  :::
\`\`\`
`;

let tmp;
let chrome;
let cdp;
let session;
let file;
let closingFile;
let openCommentsFile;
let previewFile;
let cardsFile;

const send = (method, params) => cdp.send(method, params, session);
const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`page script error: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r.result.value;
};
const load = async (page = file) => {
  const loaded = cdp.once('Page.loadEventFired');
  await send('Page.navigate', { url: pathToFileURL(page).href });
  await loaded;
};

before(async () => {
  if (SKIP) return;
  tmp = mkdtempSync(join(tmpdir(), 'am-reply-'));
  writeFileSync(join(tmp, 'd.md'), DRAFT);
  file = join(tmp, 'page.html');
  execFileSync(process.execPath, [join(ROOT, 'bin/am.js'), 'render', join(tmp, 'd.md'), '-o', file, '--no-open'], {
    env: { ...process.env, AM_NO_UPDATE_CHECK: '1', AM_HOME: join(tmp, 'home') }, stdio: 'pipe',
  });
  // The same draft, made while close_after_reply is on.
  const closingHome = join(tmp, 'closing-home');
  const am = (...args) => execFileSync(process.execPath, [join(ROOT, 'bin/am.js'), ...args], { env: { ...process.env, AM_NO_UPDATE_CHECK: '1', AM_HOME: closingHome }, stdio: 'pipe' });
  am('config', 'set', 'close_after_reply', 'on');
  closingFile = join(tmp, 'closing.html');
  am('render', join(tmp, 'd.md'), '-o', closingFile, '--no-open');
  // The same draft, made while comments_open is on.
  const commentsHome = join(tmp, 'comments-home');
  const commentsAm = (...args) => execFileSync(process.execPath, [join(ROOT, 'bin/am.js'), ...args], { env: { ...process.env, AM_NO_UPDATE_CHECK: '1', AM_HOME: commentsHome }, stdio: 'pipe' });
  commentsAm('config', 'set', 'comments_open', 'on');
  openCommentsFile = join(tmp, 'comments-open.html');
  commentsAm('render', join(tmp, 'd.md'), '-o', openCommentsFile, '--no-open');
  writeFileSync(join(tmp, 'preview.md'), PREVIEW_DRAFT);
  previewFile = join(tmp, 'preview.html');
  execFileSync(process.execPath, [join(ROOT, 'bin/am.js'), 'render', join(tmp, 'preview.md'), '-o', previewFile, '--no-open'], {
    env: { ...process.env, AM_NO_UPDATE_CHECK: '1', AM_HOME: join(tmp, 'home') }, stdio: 'pipe',
  });
  writeFileSync(join(tmp, 'cards.md'), CARDS_DRAFT);
  cardsFile = join(tmp, 'cards.html');
  execFileSync(process.execPath, [join(ROOT, 'bin/am.js'), 'render', join(tmp, 'cards.md'), '-o', cardsFile, '--no-open'], {
    env: { ...process.env, AM_NO_UPDATE_CHECK: '1', AM_HOME: join(tmp, 'home') }, stdio: 'pipe',
  });
  chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${join(tmp, 'profile')}`, '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  cdp = await connect(await devtoolsUrl(chrome));
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  ({ sessionId: session } = await cdp.send('Target.attachToTarget', { targetId, flatten: true }));
  await send('Page.enable');
});

after(async () => {
  cdp?.close();
  if (chrome && chrome.exitCode === null) {
    await new Promise((r) => {
      const timer = setTimeout(r, 3000);
      chrome.once('exit', () => { clearTimeout(timer); r(); });
      chrome.kill();
    });
  }
  try {
    if (tmp) rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch (e) {
    console.warn(`Could not remove ${tmp}: ${e.message}`);
  }
});

test('reply: picks and comments become one reply, and both survive a reload', { skip: SKIP }, async () => {
  await load();
  assert.equal(await evaluate('document.querySelectorAll(".am-comment-btn").length'), 4);
  const bar = () => evaluate(`({ hidden: document.querySelector('.am-reply-bar').hidden, text: document.querySelector('.am-reply-bar-count').textContent })`);
  assert.equal((await bar()).hidden, true);
  // The suggestions carry a tag, but nothing starts selected.
  assert.equal(await evaluate('document.querySelectorAll("input[data-suggested]").length'), 3);
  assert.equal(await evaluate('document.querySelectorAll(".am-ask input:checked").length'), 0);
  await evaluate('document.querySelector("input[value=Memcached]").click()');
  assert.deepEqual(await bar(), { hidden: false, text: 'Answered: 1' });
  const reply = await evaluate(`(() => {
    document.querySelector('input[value="Yes"]').click();
    document.querySelector('#panel-C .am-comment-btn').click();
    const box = document.querySelector('#panel-C .am-comment-input');
    box.value = 'Make the TTL a setting.';
    box.dispatchEvent(new Event('input'));
    document.querySelector('[data-am="reply"]').click();
    const sheet = document.querySelector('dialog.am-reply');
    return {
      open: sheet.open,
      text: sheet.querySelector('textarea').value,
      heading: sheet.querySelector('.am-reply-view .am-rv-h1')?.textContent,
      rawOpen: sheet.querySelector('details.am-reply-raw').open,
    };
  })()`);
  assert.deepEqual(await bar(), { hidden: false, text: 'Answered: 2 · Comments: 1' });
  assert.equal(reply.open, true);
  assert.equal(reply.heading, 'Re: Cache for the session store');
  assert.equal(reply.rawOpen, false);
  assert.match(reply.text, /^# Re: Cache for the session store\n/);
  assert.match(reply.text, /1\. \[A\] Which cache do we use\?\n {3}→ \*\*Memcached\*\* _\(was: Redis\)_/);
  assert.match(reply.text, /2\. \[B\] Which events do we log\?\n {3}→ \*\*—\*\* _\(not answered; suggested: Retry\)_/);
  assert.match(reply.text, /3\. \[D\] Do we ship it this week\?\n {3}→ \*\*Yes\*\* _\(suggestion confirmed\)_/);
  assert.match(reply.text, /- \*\*C · Where the change goes\*\*\n {2}> Make the TTL a setting\./);

  await load();
  const after = await evaluate(`({
    memcached: document.querySelector('input[value="Memcached"]').checked,
    comment: document.querySelector('#panel-C .am-comment-input').value,
    open: !document.querySelector('#panel-C .am-comment').hidden,
  })`);
  assert.deepEqual(after, { memcached: true, comment: 'Make the TTL a setting.', open: true });
});

test('comments open: empty comment boxes start open and count as no comments', { skip: SKIP }, async () => {
  await load(openCommentsFile);
  const state = await evaluate(`(() => ({
    buttons: document.querySelectorAll('.am-comment-btn').length,
    open: [...document.querySelectorAll('.am-comment')].map((wrap) => !wrap.hidden),
    expanded: [...document.querySelectorAll('.am-comment-btn')].map((btn) => btn.getAttribute('aria-expanded')),
    values: [...document.querySelectorAll('.am-comment-input')].map((box) => box.value),
    marked: document.querySelectorAll('.am-comment-btn--on').length,
    barHidden: document.querySelector('.am-reply-bar').hidden,
  }))()`);
  assert.equal(state.buttons, 4);
  assert.deepEqual(state.open, [true, true, true, true]);
  assert.deepEqual(state.expanded, ['true', 'true', 'true', 'true']);
  assert.deepEqual(state.values, ['', '', '', '']);
  assert.equal(state.marked, 0);
  assert.equal(state.barHidden, true);
  // The reader can still close a box and open it again; an open empty box adds no comment to the reply.
  await evaluate('document.querySelector("#panel-C .am-comment-btn").click()');
  assert.equal(await evaluate('document.querySelector("#panel-C .am-comment").hidden'), true);
  await evaluate('document.querySelector("#panel-C .am-comment-btn").click()');
  assert.equal(await evaluate('document.querySelector("#panel-C .am-comment").hidden'), false);
  const reply = await evaluate(`(() => {
    document.querySelector('[data-am="reply"]').click();
    return document.querySelector('dialog.am-reply textarea').value;
  })()`);
  assert.doesNotMatch(reply, /^ {2}> /m);
});

test('reply: a mock ask, suggested control, real ask and panel inside a preview stay out of the reply', { skip: SKIP }, async () => {
  await load(previewFile);
  assert.equal(await evaluate('document.querySelectorAll(".am-comment-btn").length'), 1, 'the mock panel gets no comment box');
  assert.equal(await evaluate('document.querySelectorAll(".am-ask").length'), 3, 'the mock and the real ask render as drawings');
  // A pick in the preview ask is part of the drawing, not the reader's answer.
  await evaluate('document.querySelector(\'input[value="Inner A"]\').click()');
  assert.equal(await evaluate('document.querySelector(".am-reply-bar").hidden'), true, 'the preview ask does not mark an answer');
  await evaluate(`(() => {
    document.querySelector('input[value="Outer A"]').click();
    document.querySelector('#panel-A .am-comment-btn').click();
    const box = document.querySelector('#panel-A .am-comment-input');
    box.value = 'real note';
    box.dispatchEvent(new Event('input'));
  })()`);
  const text = await evaluate(`(() => {
    document.querySelector('[data-am="reply"]').click();
    const sheet = document.querySelector('dialog.am-reply');
    const value = sheet.querySelector('textarea').value;
    sheet.close();
    return value;
  })()`);
  assert.match(text, /1\. \[A\] Which outer\?\n {3}→ \*\*Outer A\*\* _\(suggestion confirmed\)_/);
  assert.match(text, /- \*\*A · Nested\*\*\n {2}> real note/);
  assert.doesNotMatch(text, /Mock question|Ghost|Which inner|Inner A|Inner B/);
  assert.equal((text.match(/^\d+\. /gm) ?? []).length, 1, 'only the real ask is a decision');
});

test('reply: a click on a card preview picks its option, and a control in the drawing does not', { skip: SKIP }, async () => {
  await load(cardsFile);
  const picked = (n) => `document.querySelectorAll('.am-ask-card')[${n}].querySelector('input[type="radio"]').checked`;
  await evaluate('document.querySelector(".mock-field").click()');
  assert.equal(await evaluate(picked(1)), false, 'a control in the preview picks nothing');
  assert.equal(await evaluate('document.querySelector(".am-reply-bar").hidden'), true);
  await evaluate('document.querySelectorAll(".am-ask-preview")[1].querySelector(".pick-mark").click()');
  assert.equal(await evaluate(picked(1)), true, 'the preview picks its option');
  assert.equal(await evaluate('document.querySelector(".am-reply-bar-count").textContent'), 'Answered: 1');
  const text = await evaluate(`(() => {
    document.querySelector('[data-am="reply"]').click();
    const sheet = document.querySelector('dialog.am-reply');
    const value = sheet.querySelector('textarea').value;
    sheet.close();
    return value;
  })()`);
  assert.match(text, /Which landing\?\n {3}→ \*\*Open with a visual\*\* _\(was: Lead with the outcome\)_/);
});

test('reply: an untouched answer saved by an older page, which preselected the suggestion, comes back unselected', { skip: SKIP }, async () => {
  await load();
  await evaluate(`(() => {
    const key = 'am-reply:' + location.pathname;
    localStorage.setItem(key, JSON.stringify({ asks: {
      'Which cache do we use?': { picked: ['Redis'], touched: false },
      'Do we ship it this week?': { picked: ['No'], touched: true },
    } }));
  })()`);
  await load();
  const state = await evaluate(`(() => {
    document.querySelector('[data-am="reply"]').click();
    const sheet = document.querySelector('dialog.am-reply');
    const result = {
      redis: document.querySelector('input[value="Redis"]').checked,
      no: document.querySelector('input[value="No"]').checked,
      bar: document.querySelector('.am-reply-bar-count').textContent,
      text: sheet.querySelector('textarea').value,
    };
    sheet.close();
    localStorage.clear();
    return result;
  })()`);
  assert.equal(state.redis, false);
  assert.equal(state.no, true);
  assert.equal(state.bar, 'Answered: 1');
  assert.match(state.text, /1\. \[A\] Which cache do we use\?\n {3}→ \*\*—\*\* _\(not answered; suggested: Redis\)_/);
  assert.match(state.text, /3\. \[D\] Do we ship it this week\?\n {3}→ \*\*No\*\* _\(was: Yes\)_/);
});

// Opens the page made with close_after_reply on, stubs the clipboard and window.close, opens Reply and clicks Copy.
const copyReply = async ({ clipboardFails = false } = {}) => {
  await load(closingFile);
  await evaluate(`(() => {
    window.__closed = 0;
    window.close = () => { window.__closed += 1; };
    navigator.clipboard.writeText = ${clipboardFails ? '() => Promise.reject(new Error("denied"))' : '() => Promise.resolve()'};
    document.querySelector('input[value="Yes"]').click();
    document.querySelector('[data-am="reply"]').click();
    document.querySelector('dialog.am-reply [data-act="copy"]').click();
  })()`);
};
const until = async (expression, ms = 5000) => {
  for (const start = Date.now(); Date.now() - start < ms;) {
    if (await evaluate(expression)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};
const SHEET_OPEN = 'document.querySelector("dialog.am-reply").open';
const NOTE_OPEN = 'document.querySelector(".am-closing")?.matches(":popover-open") ?? false';
const NOTE_TEXT = 'document.querySelector(".am-closing span").textContent';

test('close after reply: a copied reply closes the sheet, counts down and closes the tab, then says so when the browser refuses', { skip: SKIP }, async () => {
  await copyReply();
  assert.equal(await until(NOTE_OPEN), true, 'the countdown popover opens');
  assert.equal(await evaluate(SHEET_OPEN), false, 'the reply sheet is closed');
  assert.match(await evaluate(NOTE_TEXT), /^Closing this tab in [123]s$/);
  assert.equal(await evaluate('window.__closed'), 0);
  assert.equal(await until('window.__closed === 1', 5000), true, 'window.close runs after the countdown');
  assert.equal(await until(`${NOTE_TEXT} === "Reply copied. You can close this tab now."`, 2000), true, 'a tab that stays open says it can be closed');
  assert.equal(await evaluate(NOTE_OPEN), true);
  await evaluate('document.querySelector(".am-closing button").click()');
  assert.equal(await evaluate(NOTE_OPEN), false, 'the button dismisses the message');
});

test('close after reply: Keep open cancels the countdown', { skip: SKIP }, async () => {
  await copyReply();
  assert.equal(await until(NOTE_OPEN), true);
  await evaluate('document.querySelector(".am-closing button").click()');
  assert.equal(await evaluate(NOTE_OPEN), false);
  await new Promise((r) => setTimeout(r, 3600));
  assert.equal(await evaluate('window.__closed'), 0, 'window.close never runs');
  assert.equal(await evaluate(NOTE_OPEN), false);
});

test('close after reply: a clipboard that refuses starts no countdown and keeps the sheet open', { skip: SKIP }, async () => {
  await copyReply({ clipboardFails: true });
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(await evaluate(NOTE_OPEN), false);
  assert.equal(await evaluate(SHEET_OPEN), true);
  assert.equal(await evaluate('window.__closed'), 0);
});

test('close after reply: a page made without the setting never shows the countdown', { skip: SKIP }, async () => {
  await load();
  assert.equal(await evaluate('document.querySelector(".am-closing")'), null);
});

// Opens Reply on the plain page with the clipboard API refused and the fallback forced, then clicks Copy. The fallback is what
// runs on a file:// page, and its return value is the only signal the reader's browser gives.
const clickCopyWithFallback = async (fallbackWorks) => {
  await load();
  await evaluate(`(() => {
    navigator.clipboard.writeText = () => Promise.reject(new Error('denied'));
    document.execCommand = () => ${fallbackWorks};
    document.querySelector('input[value="Memcached"]').click();
    document.querySelector('[data-am="reply"]').click();
    document.querySelector('dialog.am-reply [data-act="copy"]').click();
  })()`);
};
const COPY_LABEL = 'document.querySelector("dialog.am-reply [data-act=\\"copy\\"]").textContent';
const STUCK = `(() => {
  const tmp = [...document.querySelectorAll('textarea')].find((t) => t.style.top === '-100px');
  const text = document.querySelector('dialog.am-reply textarea');
  return {
    stuck: Boolean(tmp),
    selected: Boolean(tmp) && document.activeElement === tmp && tmp.selectionStart === 0 && tmp.selectionEnd === tmp.value.length,
    same: Boolean(tmp) && tmp.value === text.value && text.value.startsWith('# Re:'),
  };
})()`;

test('reply: a copy the fallback also refuses says so and keeps the text selected', { skip: SKIP }, async () => {
  await clickCopyWithFallback(false);
  assert.equal(await until(`${COPY_LABEL} !== 'Copy reply'`), true, 'the button reports the outcome');
  assert.equal(await evaluate(COPY_LABEL), 'Copy failed — press Cmd/Ctrl+C');
  assert.deepEqual(await evaluate(STUCK), { stuck: true, selected: true, same: true }, 'the reply text stays selected for Cmd/Ctrl+C');
  assert.equal(await until(`${COPY_LABEL} === 'Copy reply'`, 4500), true, 'the label returns to Copy reply');
  assert.equal((await evaluate(STUCK)).selected, true, 'the selection outlives the message');
  await evaluate('document.querySelector("dialog.am-reply [data-act=\\"close\\"]").click()');
  assert.equal(await until(`${STUCK}.stuck === false`, 2000), true, 'closing the sheet drops the leftover textarea');
});

test('reply: a copy the fallback accepts still says Copied ✓ and leaves nothing behind', { skip: SKIP }, async () => {
  await clickCopyWithFallback(true);
  assert.equal(await until(`${COPY_LABEL} !== 'Copy reply'`), true, 'the button reports the outcome');
  assert.equal(await evaluate(COPY_LABEL), 'Copied ✓');
  assert.equal((await evaluate(STUCK)).stuck, false, 'the temporary textarea is removed');
});

// The fallback for real, not stubbed: the click runs as a user gesture so execCommand may copy, and the test reads the clipboard
// itself, because execCommand can report success while it copies nothing. Seeds the clipboard first, so a copy that did not
// happen leaves the seed.
const copyForReal = async (opener) => {
  await cdp.send('Browser.grantPermissions', { permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
  await load();
  const r = await send('Runtime.evaluate', { userGesture: true, awaitPromise: true, returnByValue: true, expression: `(async () => {
    await navigator.clipboard.writeText('SEED');
    const read = navigator.clipboard.readText.bind(navigator.clipboard);
    navigator.clipboard.writeText = () => Promise.reject(new Error('denied'));
    document.querySelector('input[value="Memcached"]').click();
    const btn = (${opener})();
    btn.click();
    await new Promise((r) => setTimeout(r, 100));
    return { label: btn.textContent, clipboard: (await read()).slice(0, 5) };
  })()` });
  if (r.exceptionDetails) throw new Error(`page script error: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r.result.value;
};

test('reply: with the clipboard API refused, the bottom bar still puts the reply on the clipboard', { skip: SKIP }, async () => {
  const r = await copyForReal(`() => document.querySelector('.am-reply-bar .am-btn--reply')`);
  assert.deepEqual(r, { label: 'Copied ✓', clipboard: '# Re:' });
});

test('reply: with the clipboard API refused, the sheet still puts the reply on the clipboard', { skip: SKIP }, async () => {
  const r = await copyForReal(`() => { document.querySelector('[data-am="reply"]').click(); return document.querySelector('dialog.am-reply [data-act="copy"]'); }`);
  assert.deepEqual(r, { label: 'Copied ✓', clipboard: '# Re:' });
});

test('reply: a served page keeps the answers across a server restart', { skip: SKIP }, async () => {
  const home = join(tmp, 'serve-home');
  mkdirSync(join(home, 'pages'), { recursive: true });
  const draft = join(tmp, 'served.md');
  writeFileSync(draft, DRAFT);
  execFileSync(process.execPath, [join(ROOT, 'bin/am.js'), 'render', draft, '-o', join(home, 'pages', 'served.html'), '--no-open'], {
    env: { ...process.env, AM_NO_UPDATE_CHECK: '1', AM_HOME: home }, stdio: 'pipe',
  });
  const navigate = async (url) => {
    const loaded = cdp.once('Page.loadEventFired');
    await send('Page.navigate', { url });
    await loaded;
  };
  const until = async (check) => {
    for (let i = 0; i < 60; i += 1) {
      if (await check()) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  };
  const secretFile = join(tmp, 'serve-secret');
  let srv = await startServer({ home, port: 0, secretFile });
  try {
    await navigate(pageLink(srv, 'pages', 'served.html'));
    await evaluate(`(() => {
      document.querySelector('input[value="Memcached"]').click();
      document.querySelector('#panel-C .am-comment-btn').click();
      const box = document.querySelector('#panel-C .am-comment-input');
      box.value = 'Survives the restart.';
      box.dispatchEvent(new Event('input'));
      return true;
    })()`);
    assert.ok(await until(() => {
      try {
        return readdirSync(join(home, 'serve-state')).length === 1;
      } catch {
        return false;
      }
    }), 'the page saved its answers to the server');
    await srv.close();
    srv = await startServer({ home, port: 0, secretFile });
    await navigate(pageLink(srv, 'pages', 'served.html'));
    assert.equal(await evaluate('document.querySelector("input[value=Memcached]").checked'), true, 'the answer is back');
    assert.equal(await evaluate('document.querySelector("#panel-C .am-comment-input").value'), 'Survives the restart.');
  } finally {
    await srv.close();
  }
});

test('reply: a served page sends the answer it still holds when the tab is hidden or closes', { skip: SKIP }, async () => {
  const home = join(tmp, 'hide-home');
  mkdirSync(join(home, 'pages'), { recursive: true });
  const draft = join(tmp, 'hidden.md');
  writeFileSync(draft, DRAFT);
  execFileSync(process.execPath, [join(ROOT, 'bin/am.js'), 'render', draft, '-o', join(home, 'pages', 'hidden.html'), '--no-open'], {
    env: { ...process.env, AM_NO_UPDATE_CHECK: '1', AM_HOME: home }, stdio: 'pipe',
  });
  const navigate = async (url) => {
    const loaded = cdp.once('Page.loadEventFired');
    await send('Page.navigate', { url });
    await loaded;
  };
  const until = async (check) => {
    for (let i = 0; i < 60; i += 1) {
      if (await check()) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  };
  const record = () => {
    try {
      const file = readdirSync(join(home, 'serve-state'))[0];
      return file ? JSON.parse(readFileSync(join(home, 'serve-state', file), 'utf8')) : null;
    } catch {
      return null;
    }
  };
  const srv = await startServer({ home, port: 0 });
  try {
    await navigate(pageLink(srv, 'pages', 'hidden.html'));
    // Freeze the tab first: the 400 ms debounce cannot run, and the browser reports the page as hidden.
    await send('Page.setWebLifecycleState', { state: 'frozen' });
    await evaluate(`(() => {
      document.querySelector('input[value="Memcached"]').click();
      document.dispatchEvent(new Event('visibilitychange'));
    })()`);
    assert.ok(await until(() => record()?.reply?.asks?.['Which cache do we use?']?.picked?.includes('Memcached')), 'the pending answer reached the server');
    assert.deepEqual(record().reply.asks['Which cache do we use?'], { picked: ['Memcached'], touched: true });
    // pagehide takes the same path: still frozen, the timer cannot run, and the change is saved on the way out.
    await evaluate(`(() => {
      document.querySelector('input[value="Redis"]').click();
      window.dispatchEvent(new Event('pagehide'));
    })()`);
    // Unload the page at once: the buffered PUT must survive the navigation.
    const away = cdp.once('Page.loadEventFired');
    await send('Page.navigate', { url: 'about:blank' });
    await away;
    assert.ok(await until(() => record()?.reply?.asks?.['Which cache do we use?']?.picked?.includes('Redis')), 'the pending answer reached the server on pagehide');
    assert.deepEqual(record().reply.asks['Which cache do we use?'], { picked: ['Redis'], touched: true });
  } finally {
    await send('Page.setWebLifecycleState', { state: 'active' });
    await srv.close();
  }
});

test('reply: a malformed saved answer does not break a served page', { skip: SKIP }, async () => {
  const home = join(tmp, 'bad-state-home');
  mkdirSync(join(home, 'pages'), { recursive: true });
  const draft = join(tmp, 'bad-state.md');
  writeFileSync(draft, DRAFT);
  execFileSync(process.execPath, [join(ROOT, 'bin/am.js'), 'render', draft, '-o', join(home, 'pages', 'bad.html'), '--no-open'], {
    env: { ...process.env, AM_NO_UPDATE_CHECK: '1', AM_HOME: home }, stdio: 'pipe',
  });
  const srv = await startServer({ home, port: 0 });
  try {
    const token = pageToken(srv.secret, 'pages', 'bad.html');
    const res = await fetch(`http://127.0.0.1:${srv.port}/r/${token}/bad.html`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        reply: {
          asks: {
            'Which cache do we use?': { picked: { 0: 'Memcached' }, touched: true },
            'Which events do we log?': { picked: ['Retry'], touched: true },
          },
        },
      }),
    });
    assert.equal(res.status, 204, 'the server stored the shape');
    const loaded = cdp.once('Page.loadEventFired');
    await send('Page.navigate', { url: pageLink(srv, 'pages', 'bad.html') });
    await loaded;
    assert.equal(await evaluate('document.querySelector(".am-reply-bar") !== null'), true, 'the reply script finished');
    assert.equal(await evaluate('document.querySelector("input[value=Retry]").checked'), true, 'the valid answer is restored');
    assert.equal(await evaluate('document.querySelector("input[value=Memcached]").checked'), false, 'the bad answer is ignored');
  } finally {
    await srv.close();
  }
});

test('mcp viewer: per-panel send, batch send-all deduplication, edit-after-send, and patch remount', { skip: SKIP }, async () => {
  const mcpDir = join(tmp, 'mcp-e2e');
  mkdirSync(mcpDir, { recursive: true });
  const initialFile = join(mcpDir, 'initial.html');
  execFileSync(process.execPath, [join(ROOT, 'bin/am.js'), 'render', join(tmp, 'd.md'), '-o', initialFile, '--no-open'], {
    env: { ...process.env, AM_NO_UPDATE_CHECK: '1', AM_HOME: mcpDir }, stdio: 'pipe',
  });
  const initialHtml = readFileSync(initialFile, 'utf8');
  execFileSync(process.execPath, [join(ROOT, 'bin/am.js'), 'patch', initialFile, '--panel', 'C', '--no-open'], {
    input: 'Patched panel C guidance for rollback readiness.\n',
    env: { ...process.env, AM_NO_UPDATE_CHECK: '1', AM_HOME: mcpDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const patchedHtml = readFileSync(initialFile, 'utf8');
  const viewerHtml = await getMcpViewerHtml();

  const hostHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Mock MCP Host</title></head>
<body>
<iframe id="am-frame" src="/viewer.html" style="width:1280px;height:900px;border:0"></iframe>
<script>
window.__mcpLog = { initialized: false, messages: [], toolCalls: [], state: {} };
const frame = document.getElementById('am-frame');
window.addEventListener('message', (ev) => {
  const msg = ev.data;
  if (!msg || msg.jsonrpc !== '2.0') return;
  if (msg.method === 'ui/initialize') {
    ev.source.postMessage({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2026-01-26',
        hostInfo: { name: 'mock-antigravity', version: '1.0.0' },
        hostCapabilities: { message: { text: {} }, openLinks: {}, serverTools: {} },
        hostContext: { theme: 'light' },
      },
    }, '*');
    return;
  }
  if (msg.method === 'ui/notifications/initialized') {
    window.__mcpLog.initialized = true;
    return;
  }
  if (msg.method === 'ui/message') {
    window.__mcpLog.messages.push(msg.params.content.map((c) => c.text).join('\\n'));
    ev.source.postMessage({ jsonrpc: '2.0', id: msg.id, result: {} }, '*');
    return;
  }
  if (msg.method === 'tools/call') {
    window.__mcpLog.toolCalls.push(msg.params);
    if (msg.params.name === 'am_app_save_state') {
      Object.assign(window.__mcpLog.state, msg.params.arguments.patch);
      ev.source.postMessage({
        jsonrpc: '2.0',
        id: msg.id,
        result: { content: [{ type: 'text', text: 'Saved state.' }], structuredContent: { pageId: msg.params.arguments.pageId, state: window.__mcpLog.state } },
      }, '*');
      return;
    }
    ev.source.postMessage({ jsonrpc: '2.0', id: msg.id, result: { content: [], structuredContent: {} } }, '*');
  }
});
window.__pushToolResult = (structuredContent) => {
  frame.contentWindow.postMessage({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: { content: [{ type: 'text', text: 'Rendered' }], structuredContent },
  }, '*');
};
</script>
</body>
</html>`;

  const server = createServer((req, res) => {
    if (req.url === '/viewer.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(viewerHtml);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(hostHtml);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  const until = async (expr) => {
    for (let i = 0; i < 60; i += 1) {
      if (await evaluate(expr)) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  };
  const inFrame = (body) => `(() => { const doc = document.getElementById('am-frame').contentDocument; ${body} })()`;

  try {
    const loaded = cdp.once('Page.loadEventFired');
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/host.html` });
    await loaded;
    assert.ok(await until('window.__mcpLog.initialized'), 'viewer completed MCP App handshake');

    await send('Runtime.evaluate', {
      expression: `window.__pushToolResult(${JSON.stringify({
        pageId: 'e2e-page',
        title: 'Cache for the session store',
        fileName: 'e2e-page.html',
        filePath: initialFile,
        html: initialHtml,
        state: {},
      })})`,
      returnByValue: true,
    });
    assert.ok(await until(inFrame('return doc.querySelectorAll(".am-btn--send-one").length >= 4;')), 'mounted interactive page');

    // Step 1: Per-panel Send from panel A.
    await evaluate(inFrame(`
      doc.querySelector('#panel-A .am-comment-btn').click();
      const box = doc.querySelector('#panel-A .am-comment-input');
      box.value = 'Keep Redis Cluster.';
      box.dispatchEvent(new Event('input', { bubbles: true }));
      doc.querySelector('#panel-A .am-btn--send-one').click();
    `));
    assert.ok(await until('window.__mcpLog.messages.length === 1'), 'sent single panel comment');
    const msg1 = await evaluate('window.__mcpLog.messages[0]');
    assert.match(msg1, /^# Re: Cache for the session store/);
    assert.ok(msg1.includes('Keep Redis Cluster.'));
    assert.doesNotMatch(msg1, /## Decisions/);
    assert.ok(await until(inFrame('return doc.querySelector("#panel-A .am-comment-status").textContent === "Sent ✓" && doc.querySelector("#panel-A .am-btn--send-one").disabled === true;')));
    assert.ok(await until('window.__mcpLog.state?.sent?.comments?.A === "Keep Redis Cluster."'), 'sent checkpoint persisted via am_app_save_state');

    // Step 2: Decide ask in panel A, comment in panel C, mark a block, then click bottom Send all (must not re-send panel A comment).
    await evaluate(inFrame(`
      doc.querySelector('#panel-A input[value="Memcached"]').click();
      doc.querySelector('#panel-C .am-comment-btn').click();
      const boxC = doc.querySelector('#panel-C .am-comment-input');
      boxC.value = 'Check retry backoff.';
      boxC.dispatchEvent(new Event('input', { bubbles: true }));
      doc.querySelector('.am-reply-bar .am-btn--reply').click();
    `));
    assert.ok(await until('window.__mcpLog.messages.length === 2'), 'batch Send all fired');
    const msg2 = await evaluate('window.__mcpLog.messages[1]');
    assert.ok(msg2.includes('Memcached'));
    assert.ok(msg2.includes('Check retry backoff.'));
    assert.equal(msg2.includes('Keep Redis Cluster.'), false, 'already sent panel A comment must not be duplicated');
    assert.ok(await until(inFrame('return doc.querySelector(".am-reply-bar-count").textContent === "All sent ✓" && doc.querySelector(".am-reply-bar .am-btn--reply").hidden === true;')));

    // Step 3: Edit panel A comment after sending -> re-enables Send and clears Sent status; Send all sends only the updated panel A comment.
    await evaluate(inFrame(`
      const boxA = doc.querySelector('#panel-A .am-comment-input');
      boxA.value = 'Keep Redis Cluster with sentinel.';
      boxA.dispatchEvent(new Event('input', { bubbles: true }));
    `));
    assert.ok(await until(inFrame('return doc.querySelector("#panel-A .am-btn--send-one").disabled === false && doc.querySelector("#panel-A .am-comment-status").textContent === "";')));
    await evaluate(inFrame('doc.querySelector(".am-reply-bar .am-btn--reply").click();'));
    assert.ok(await until('window.__mcpLog.messages.length === 3'));
    const msg3 = await evaluate('window.__mcpLog.messages[2]');
    assert.ok(msg3.includes('Keep Redis Cluster with sentinel.'));
    assert.equal(msg3.includes('Check retry backoff.'), false, 'panel C comment already sent');

    // Step 4: Patch remount with preserved host state, then send from panel D once (verifies mount scope disposes old listeners).
    await evaluate('window.__pushToolResult({ pageId: "e2e-page", title: "Cache for the session store", fileName: "e2e-page.html", filePath: ' + JSON.stringify(initialFile) + ', html: ' + JSON.stringify(patchedHtml) + ', state: JSON.parse(JSON.stringify(window.__mcpLog.state)) })');
    assert.ok(await until(inFrame('return doc.body.textContent.includes("Patched panel C guidance for rollback readiness.");')), 'patched body mounted');
    assert.ok(await until(inFrame('return doc.querySelector("#panel-A .am-comment-input").value === "Keep Redis Cluster with sentinel." && doc.querySelector("#panel-A .am-comment-status").textContent === "Sent ✓" && doc.querySelector("#panel-C .am-comment-input").value === "Check retry backoff.";')), 'saved comments and sent status survived patch remount');

    await evaluate(inFrame(`
      doc.querySelector('#panel-D .am-comment-btn').click();
      const boxD = doc.querySelector('#panel-D .am-comment-input');
      boxD.value = 'Ship Thursday morning.';
      boxD.dispatchEvent(new Event('input', { bubbles: true }));
      doc.querySelector('#panel-D .am-btn--send-one').click();
    `));
    assert.ok(await until('window.__mcpLog.messages.length === 4'));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(await evaluate('window.__mcpLog.messages.length'), 4, 'remount must not leave duplicate listeners');
    const msg4 = await evaluate('window.__mcpLog.messages[3]');
    assert.ok(msg4.includes('Ship Thursday morning.'));
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('reply: standalone file:// selection quote popover, chip delete/copy/cut/paste across panels, reply view, and reload', { skip: SKIP }, async () => {
  const quoteDraft = [
    '---',
    'title: Inline Quote E2E',
    'lang: en',
    '---',
    '## A Energy equation',
    'Keep budget bounded and check $E=mc^2$ in the cache.',
    '',
    '## B Follow-up panel',
    'Compare latency targets carefully.',
    '',
    '## C Third panel',
    'Verify rollback safety.',
    '',
  ].join('\n');
  writeFileSync(join(tmp, 'quote.md'), quoteDraft);
  const quoteFile = join(tmp, 'quote.html');
  execFileSync(process.execPath, [join(ROOT, 'bin/am.js'), 'render', join(tmp, 'quote.md'), '-o', quoteFile, '--no-open'], {
    env: { ...process.env, AM_NO_UPDATE_CHECK: '1', AM_HOME: join(tmp, 'home') }, stdio: 'pipe',
  });

  const until = async (expr) => {
    for (let i = 0; i < 50; i += 1) {
      if (await evaluate(expr)) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  };

  await load(quoteFile);

  // 1. Cross-panel selection hides the quote popover.
  await evaluate(`(() => {
    const pA = document.querySelector('#panel-A .am-panel-body p');
    const pB = document.querySelector('#panel-B .am-panel-body p');
    const r = document.createRange();
    r.setStartBefore(pA.firstChild);
    r.setEndAfter(pB.lastChild);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    document.dispatchEvent(new Event('selectionchange'));
  })()`);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(await evaluate('document.querySelector(".am-quote-pop").hidden'), true);

  // 2. Selecting prose + inline math in panel A shows click-only popover (no <kbd>, Ctrl+L leaves selection untouched).
  await evaluate(`(() => {
    const pA = document.querySelector('#panel-A .am-panel-body p');
    const r = document.createRange();
    r.selectNodeContents(pA);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    document.dispatchEvent(new Event('selectionchange'));
  })()`);
  assert.ok(await until('!document.querySelector(".am-quote-pop").hidden'), 'quote popover appeared for panel A selection');
  const popMeta = await evaluate(`(() => {
    const pop = document.querySelector('.am-quote-pop');
    const ev = new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, bubbles: true, cancelable: true });
    document.dispatchEvent(ev);
    return {
      hasKbd: pop.querySelector('kbd') !== null,
      ctrlLDefaultPrevented: ev.defaultPrevented,
      chipCountBeforeClick: document.querySelectorAll('#panel-A .am-quote-chip').length,
    };
  })()`);
  assert.deepEqual(popMeta, { hasKbd: false, ctrlLDefaultPrevented: false, chipCountBeforeClick: 0 });

  await evaluate('document.querySelector(".am-quote-pop-btn").click()');
  const afterQuote = await evaluate(`(() => {
    const wrap = document.querySelector('#panel-A .am-comment');
    const chip = wrap.querySelector('.am-quote-chip');
    const icon = chip?.querySelector('.am-quote-icon');
    const style = icon ? getComputedStyle(icon) : null;
    return {
      open: !wrap.hidden,
      popHidden: document.querySelector('.am-quote-pop').hidden,
      hasIconSvg: Boolean(icon?.querySelector('svg')),
      iconColor: style?.color,
      quoteText: chip?.querySelector('.am-quote-text')?.textContent,
      boxValue: wrap.querySelector('.am-comment-input').value,
    };
  })()`);
  assert.equal(afterQuote.open, true);
  assert.equal(afterQuote.popHidden, true);
  assert.equal(afterQuote.hasIconSvg, true);
  assert.notEqual(afterQuote.iconColor, 'rgb(0, 0, 0)');
  assert.equal(afterQuote.quoteText, 'Keep budget bounded and check $E=mc^2$ in the cache.');
  assert.equal(afterQuote.boxValue, '\u275d Keep budget bounded and check $E=mc^2$ in the cache. \u275e');

  // 3. Copy & paste mixed chip + text from panel A to panel B, then cut a second chip from panel A to panel C.
  const copyPaste = await evaluate(`(() => {
    const boxA = document.querySelector('#panel-A .am-comment-input');
    boxA.append(document.createTextNode('after note'));
    boxA.dispatchEvent(new Event('input', { bubbles: true }));
    const sel = window.getSelection();
    const r = document.createRange();
    r.setStartBefore(boxA.querySelector('.am-quote-chip'));
    r.setEndAfter(boxA.lastChild);
    sel.removeAllRanges();
    sel.addRange(r);
    const dt = new DataTransfer();
    boxA.dispatchEvent(new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true }));

    document.querySelector('#panel-B .am-comment-btn').click();
    const boxB = document.querySelector('#panel-B .am-comment-input');
    boxB.focus();
    const rB = document.createRange();
    rB.selectNodeContents(boxB);
    rB.collapse(false);
    sel.removeAllRanges();
    sel.addRange(rB);
    boxB.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));

    // Cut chip from panel A into panel C.
    const rCut = document.createRange();
    rCut.selectNode(boxA.querySelector('.am-quote-chip'));
    sel.removeAllRanges();
    sel.addRange(rCut);
    const dtCut = new DataTransfer();
    boxA.dispatchEvent(new ClipboardEvent('cut', { clipboardData: dtCut, bubbles: true, cancelable: true }));

    document.querySelector('#panel-C .am-comment-btn').click();
    const boxC = document.querySelector('#panel-C .am-comment-input');
    boxC.focus();
    const rC = document.createRange();
    rC.selectNodeContents(boxC);
    rC.collapse(false);
    sel.removeAllRanges();
    sel.addRange(rC);
    boxC.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dtCut, bubbles: true, cancelable: true }));

    // Paste plain canonical quote text into panel C too.
    const dtPlain = new DataTransfer();
    dtPlain.setData('text/plain', '\\u275dPlain quote text\\u275e extra');
    boxC.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dtPlain, bubbles: true, cancelable: true }));

    return {
      copiedHtmlHasMarker: dt.getData('text/html').includes('data-am-quote='),
      copiedPlain: dt.getData('text/plain'),
      aChips: boxA.querySelectorAll('.am-quote-chip').length,
      aVal: boxA.value,
      bChips: boxB.querySelectorAll('.am-quote-chip').length,
      bVal: boxB.value,
      cChips: boxC.querySelectorAll('.am-quote-chip').length,
      cVal: boxC.value,
    };
  })()`);
  assert.equal(copyPaste.copiedHtmlHasMarker, true);
  assert.match(copyPaste.copiedPlain, /^\u275d Keep budget bounded and check \$E=mc\^2\$ in the cache\. \u275e\s*after note$/);
  assert.equal(copyPaste.aChips, 0);
  assert.equal(copyPaste.aVal, 'after note');
  assert.equal(copyPaste.bChips, 1);
  assert.match(copyPaste.bVal, /^\u275d Keep budget bounded and check \$E=mc\^2\$ in the cache\. \u275e\s*after note$/);
  assert.equal(copyPaste.cChips, 2);
  assert.match(copyPaste.cVal, /Plain quote text/);

  // 4. Delete one chip in panel C by clicking .am-quote-remove, and add a new chip in panel A to test click+Backspace & caret+Backspace.
  const deleted = await evaluate(`(() => {
    const boxC = document.querySelector('#panel-C .am-comment-input');
    boxC.querySelector('.am-quote-remove').click();
    const boxA = document.querySelector('#panel-A .am-comment-input');
    boxA.value = '\u275dOne\u275e \u275dTwo\u275e';
    boxA.dispatchEvent(new Event('input', { bubbles: true }));
    // Select first chip by clicking it, then Backspace.
    const chipsA = boxA.querySelectorAll('.am-quote-chip');
    chipsA[0].click();
    boxA.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
    // Place collapsed caret right after remaining chip, then Backspace.
    const remaining = boxA.querySelector('.am-quote-chip');
    const r = document.createRange();
    r.setStartAfter(remaining);
    r.collapse(true);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    boxA.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
    return {
      cChipsLeft: boxC.querySelectorAll('.am-quote-chip').length,
      aChipsLeft: boxA.querySelectorAll('.am-quote-chip').length,
    };
  })()`);
  assert.deepEqual(deleted, { cChipsLeft: 1, aChipsLeft: 0 });

  // 5. Reply preview & raw output preserve quote lines, and localStorage persists across reload on file://.
  const replyOut = await evaluate(`(() => {
    document.querySelector('[data-am="reply"]').click();
    const sheet = document.querySelector('dialog.am-reply');
    const res = {
      qmarks: sheet.querySelectorAll('.am-reply-view .am-rv-qmark').length,
      raw: sheet.querySelector('textarea').value,
    };
    sheet.close();
    return res;
  })()`);
  assert.ok(replyOut.qmarks >= 2, 'reply preview renders blue quote marks');
  assert.match(replyOut.raw, /^  > \u275d Keep budget bounded and check \$E=mc\^2\$ in the cache\.$/m);

  await load(quoteFile);
  const reloaded = await evaluate(`({
    bOpen: !document.querySelector('#panel-B .am-comment').hidden,
    bChips: document.querySelectorAll('#panel-B .am-comment-input .am-quote-chip').length,
    bVal: document.querySelector('#panel-B .am-comment-input').value,
  })`);
  assert.equal(reloaded.bOpen, true);
  assert.equal(reloaded.bChips, 1);
  assert.match(reloaded.bVal, /^\u275d Keep budget bounded/);
});

test('mcp viewer: selection quote popover, per-panel send, and patch remount cleanup', { skip: SKIP }, async () => {
  const mcpDir = join(tmp, 'mcp-quote-e2e');
  mkdirSync(mcpDir, { recursive: true });
  const qDraft = [
    '---',
    'title: Viewer Quote E2E',
    'lang: en',
    '---',
    '## A Architecture',
    'Keep session tokens stateless across restarts.',
    '',
    '## B Rollback',
    'Initial rollback note.',
    '',
  ].join('\n');
  writeFileSync(join(mcpDir, 'q.md'), qDraft);
  const initialFile = join(mcpDir, 'initial.html');
  execFileSync(process.execPath, [join(ROOT, 'bin/am.js'), 'render', join(mcpDir, 'q.md'), '-o', initialFile, '--no-open'], {
    env: { ...process.env, AM_NO_UPDATE_CHECK: '1', AM_HOME: mcpDir }, stdio: 'pipe',
  });
  const initialHtml = readFileSync(initialFile, 'utf8');
  execFileSync(process.execPath, [join(ROOT, 'bin/am.js'), 'patch', initialFile, '--panel', 'B', '--no-open'], {
    input: 'Patched rollback checklist.\n',
    env: { ...process.env, AM_NO_UPDATE_CHECK: '1', AM_HOME: mcpDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const patchedHtml = readFileSync(initialFile, 'utf8');
  const viewerHtml = await getMcpViewerHtml();

  const hostHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Mock MCP Host Quote</title></head>
<body>
<iframe id="am-frame" src="/viewer.html" style="width:1280px;height:900px;border:0"></iframe>
<script>
window.__mcpLog = { initialized: false, messages: [], state: {} };
const frame = document.getElementById('am-frame');
window.addEventListener('message', (ev) => {
  const msg = ev.data;
  if (!msg || msg.jsonrpc !== '2.0') return;
  if (msg.method === 'ui/initialize') {
    ev.source.postMessage({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2026-01-26',
        hostInfo: { name: 'mock-antigravity', version: '1.0.0' },
        hostCapabilities: { message: { text: {} }, openLinks: {}, serverTools: {} },
        hostContext: { theme: 'light' },
      },
    }, '*');
    return;
  }
  if (msg.method === 'ui/notifications/initialized') {
    window.__mcpLog.initialized = true;
    return;
  }
  if (msg.method === 'ui/message') {
    window.__mcpLog.messages.push(msg.params.content.map((c) => c.text).join('\\n'));
    ev.source.postMessage({ jsonrpc: '2.0', id: msg.id, result: {} }, '*');
    return;
  }
  if (msg.method === 'tools/call') {
    if (msg.params.name === 'am_app_save_state') {
      Object.assign(window.__mcpLog.state, msg.params.arguments.patch);
      ev.source.postMessage({
        jsonrpc: '2.0',
        id: msg.id,
        result: { content: [{ type: 'text', text: 'Saved state.' }], structuredContent: { pageId: msg.params.arguments.pageId, state: window.__mcpLog.state } },
      }, '*');
      return;
    }
    ev.source.postMessage({ jsonrpc: '2.0', id: msg.id, result: { content: [], structuredContent: {} } }, '*');
  }
});
window.__pushToolResult = (structuredContent) => {
  frame.contentWindow.postMessage({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: { content: [{ type: 'text', text: 'Rendered' }], structuredContent },
  }, '*');
};
</script>
</body>
</html>`;

  const server = createServer((req, res) => {
    if (req.url === '/viewer.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(viewerHtml);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(hostHtml);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  const until = async (expr) => {
    for (let i = 0; i < 60; i += 1) {
      if (await evaluate(expr)) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  };
  const inFrame = (body) => `(() => { const doc = document.getElementById('am-frame').contentDocument; ${body} })()`;

  try {
    const loaded = cdp.once('Page.loadEventFired');
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/host.html` });
    await loaded;
    assert.ok(await until('window.__mcpLog.initialized'), 'viewer initialized');

    await send('Runtime.evaluate', {
      expression: `window.__pushToolResult(${JSON.stringify({
        pageId: 'mcp-quote-page',
        title: 'Viewer Quote E2E',
        fileName: 'mcp-quote-page.html',
        filePath: initialFile,
        html: initialHtml,
        state: {},
      })})`,
      returnByValue: true,
    });
    assert.ok(await until(inFrame('return doc.querySelectorAll(".am-panel").length >= 2;')), 'viewer mounted initial HTML');

    // Select text inside panel A of iframe viewer -> click Quote popover -> append note -> Send panel A.
    await evaluate(inFrame(`
      const pA = doc.querySelector('#panel-A .am-panel-body p');
      const r = doc.createRange();
      r.selectNodeContents(pA);
      const sel = doc.defaultView.getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
      doc.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      doc.dispatchEvent(new Event('selectionchange'));
    `));
    assert.ok(await until(inFrame('return doc.querySelector(".am-quote-pop") && !doc.querySelector(".am-quote-pop").hidden;')), 'quote popover visible inside MCP viewer');

    await evaluate(inFrame(`
      doc.querySelector('.am-quote-pop-btn').click();
      const boxA = doc.querySelector('#panel-A .am-comment-input');
      boxA.append(doc.createTextNode('Verify expiry window.'));
      boxA.dispatchEvent(new Event('input', { bubbles: true }));
      doc.querySelector('#panel-A .am-btn--send-one').click();
    `));
    assert.ok(await until('window.__mcpLog.messages.length === 1'), 'sent quoted comment from MCP viewer');
    const sentMsg = await evaluate('window.__mcpLog.messages[0]');
    assert.match(sentMsg, /^  > \u275d Keep session tokens stateless across restarts\.$/m);
    assert.match(sentMsg, /^  > Verify expiry window\.$/m);
    assert.ok(await until('window.__mcpLog.state?.reply?.comments?.A?.includes("Keep session tokens stateless")'), 'saved quoted state via MCP');

    // Leave selection open, then patch-remount panel B and verify old quote popover is cleaned up while panel A chip survives.
    await evaluate(inFrame(`
      const pB = doc.querySelector('#panel-B .am-panel-body p');
      const r = doc.createRange();
      r.selectNodeContents(pB);
      const sel = doc.defaultView.getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
      doc.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    `));
    assert.ok(await until(inFrame('return doc.querySelector(".am-quote-pop") && !doc.querySelector(".am-quote-pop").hidden;')));

    await evaluate('window.__pushToolResult({ pageId: "mcp-quote-page", title: "Viewer Quote E2E", fileName: "mcp-quote-page.html", filePath: ' + JSON.stringify(initialFile) + ', html: ' + JSON.stringify(patchedHtml) + ', state: JSON.parse(JSON.stringify(window.__mcpLog.state)) })');
    assert.ok(await until(inFrame('return doc.body.textContent.includes("Patched rollback checklist.");')), 'patched body mounted');
    const remounted = await evaluate(inFrame(`
      const pops = doc.querySelectorAll('.am-quote-pop');
      return {
        popCount: pops.length,
        popHidden: pops[0]?.hidden ?? null,
        chipCountA: doc.querySelectorAll('#panel-A .am-quote-chip').length,
      };
    `));
    assert.deepEqual(remounted, { popCount: 1, popHidden: true, chipCountA: 1 });
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('broker reply: target selector defaults to origin, routes per-harness, handles offline 409, survives reload, and sends done', { skip: SKIP }, async () => {
  const home = join(tmp, 'broker-e2e-home');
  const pagesDir = join(home, 'pages');
  mkdirSync(pagesDir, { recursive: true });
  const draft = join(tmp, 'broker-e2e.md');
  writeFileSync(draft, DRAFT);
  const pagePath = join(pagesDir, 'broker-e2e.html');
  execFileSync(process.execPath, [join(ROOT, 'bin/am.js'), 'render', draft, '-o', pagePath, '--no-open'], {
    env: { ...process.env, AM_NO_UPDATE_CHECK: '1', AM_HOME: home }, stdio: 'pipe',
  });

  const connectClient = async (ipcPath, info) => {
    const socket = netConnect(ipcPath);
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
          const status = typeof info.ackStatus === 'function'
            ? info.ackStatus(msg)
            : (msg.kind === 'done' ? 'woke_waiter' : 'woke_waiter');
          sendMsg({ type: 'ack', id: msg.id, ok: true, status });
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
    sendMsg({ type: 'register', ...info });
    await regDone;
    return {
      socket,
      delivered,
      registerPage(page) {
        const id = `req-${Math.random().toString(36).slice(2)}`;
        const p = new Promise((res) => waiters.set(id, res));
        sendMsg({ type: 'register_page', id, sessionId: info.sessionId, ...page });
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

  const waitFor = async (check, ms = 6000) => {
    for (const start = Date.now(); Date.now() - start < ms;) {
      if (await check()) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  };

  const broker = await startBroker({ home, idleMs: 60000 });
  let codexAckStatus = null;
  let codex;
  let dsh;
  try {
    codex = await connectClient(broker.ipcPath, {
      sessionId: 'codex-1',
      clientName: 'codex',
      harness: 'codex',
      label: 'Codex · repo',
      cwd: home,
      pid: 201,
      pagesDir,
      ackStatus: () => codexAckStatus ?? 'woke_waiter',
    });
    dsh = await connectClient(broker.ipcPath, {
      sessionId: 'dsh-1', clientName: 'dsh', harness: 'dsh', label: 'DSH · repo', cwd: home, pid: 202, pagesDir,
    });
    const reg = await codex.registerPage({ pageId: 'broker-e2e', filePath: pagePath, pagesDir });

    const loaded = cdp.once('Page.loadEventFired');
    await send('Page.navigate', { url: reg.url });
    await loaded;

    // Wait for SSE to populate both sessions; bar stays visible on load with codex selected and Done enabled.
    assert.ok(await waitFor(() => evaluate(`document.querySelectorAll('.am-reply-bar .am-target-select option').length === 2`)), 'target select populated with 2 sessions');
    const initial = await evaluate(`(() => {
      const bar = document.querySelector('.am-reply-bar');
      const sel = bar.querySelector('.am-target-select');
      const done = bar.querySelector('.am-btn--done');
      return {
        barHidden: bar.hidden,
        hasBodyClass: document.body.classList.contains('am-has-reply-bar'),
        selected: sel.value,
        doneDisabled: done.disabled,
        doneText: done.textContent,
      };
    })()`);
    assert.deepEqual(initial, {
      barHidden: false,
      hasBodyClass: true,
      selected: 'codex-1',
      doneDisabled: false,
      doneText: 'Done',
    });

    // Per-panel Send and batch Send all deliver ONLY to codex.
    await evaluate(`(() => {
      document.querySelector('#panel-A .am-comment-btn').click();
      const boxA = document.querySelector('#panel-A .am-comment-input');
      boxA.value = 'Note for codex panel A';
      boxA.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#panel-A .am-btn--send-one').click();
    })()`);
    assert.ok(await waitFor(() => codex.delivered.length === 1), 'codex received panel A comment');
    assert.ok(await waitFor(() => evaluate("document.querySelector('#panel-A .am-comment-status').textContent === 'Sent ✓'")), 'panel A marked sent in DOM');
    assert.equal(codex.delivered[0].kind, 'panel');
    assert.equal(dsh.delivered.length, 0);

    await evaluate(`(() => {
      document.querySelector('input[value="Memcached"]').click();
      document.querySelector('.am-reply-bar .am-btn--reply').click();
    })()`);
    assert.ok(await waitFor(() => codex.delivered.length === 2), 'codex received batch reply');
    assert.ok(await waitFor(() => evaluate("document.querySelector('.am-reply-bar-count').textContent === 'All sent ✓'")), 'batch marked All sent in DOM');
    assert.equal(codex.delivered[1].kind, 'batch');
    assert.ok(codex.delivered[1].markdown.includes('Memcached'));
    assert.equal(dsh.delivered.length, 0);

    // Switch <select> to dsh, verify dialog <select> syncs, send second comment -> ONLY dsh receives it.
    const syncedValue = await evaluate(`(() => {
      const sel = document.querySelector('.am-reply-bar .am-target-select');
      sel.value = 'dsh-1';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return document.querySelector('dialog.am-reply .am-target-select').value;
    })()`);
    assert.equal(syncedValue, 'dsh-1');

    await evaluate(`(() => {
      document.querySelector('#panel-C .am-comment-btn').click();
      const boxC = document.querySelector('#panel-C .am-comment-input');
      boxC.value = 'Note for dsh panel C';
      boxC.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#panel-C .am-btn--send-one').click();
    })()`);
    assert.ok(await waitFor(() => dsh.delivered.length === 1), 'dsh received panel C comment');
    assert.ok(await waitFor(() => evaluate("document.querySelector('#panel-C .am-comment-status').textContent === 'Sent ✓'")), 'panel C marked sent in DOM');
    assert.ok(dsh.delivered[0].markdown.includes('Note for dsh panel C'));
    assert.equal(codex.delivered.length, 2);

    // Disconnect dsh -> SSE marks dsh offline -> sending fails with Target session offline, preserves textarea, and does not mark sent.
    await dsh.close();
    assert.ok(await waitFor(() => evaluate(`(() => {
      const sel = document.querySelector('.am-reply-bar .am-target-select');
      const opt = [...sel.options].find((o) => o.value === 'dsh-1');
      return sel.value === 'dsh-1' && Boolean(opt && opt.textContent.includes('(offline)'));
    })()`)), 'SSE marked disconnected dsh offline without switching away');

    await evaluate(`(() => {
      const boxC = document.querySelector('#panel-C .am-comment-input');
      boxC.value = 'Unsent offline note';
      boxC.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#panel-C .am-btn--send-one').click();
    })()`);
    assert.ok(await waitFor(() => evaluate(`document.querySelector('#panel-C .am-comment-status').textContent === 'Target session offline'`)), 'offline error shown on panel C');
    const afterOffline = await evaluate(`({
      value: document.querySelector('#panel-C .am-comment-input').value,
      btnDisabled: document.querySelector('#panel-C .am-btn--send-one').disabled,
    })`);
    assert.deepEqual(afterOffline, { value: 'Unsent offline note', btnDisabled: false });
    assert.equal(codex.delivered.length, 2, 'offline delivery must not fall back to codex');

    // Wait for debounced PUT /r/ state save to land in mcp-state, then reload via Page.reload.
    assert.ok(
      await waitFor(() => readMcpState('broker-e2e', { ...process.env, AM_HOME: home })?.reply?.comments?.C === 'Unsent offline note', 4000),
      'debounced PUT /r/ persisted offline draft before reload',
    );
    const reloaded = cdp.once('Page.loadEventFired');
    await send('Page.reload', {});
    await reloaded;
    assert.ok(await waitFor(() => evaluate(`document.querySelectorAll('.am-reply-bar .am-target-select option').length >= 1`)));
    assert.equal(codex.delivered.some((m) => m.kind === 'done'), false, 'reload must not send done');
    const afterReload = await evaluate(`({
      memcached: document.querySelector('input[value="Memcached"]').checked,
      noteA: document.querySelector('#panel-A .am-comment-input').value,
      statusA: document.querySelector('#panel-A .am-comment-status').textContent,
      noteC: document.querySelector('#panel-C .am-comment-input').value,
      statusC: document.querySelector('#panel-C .am-comment-status').textContent,
      selected: document.querySelector('.am-reply-bar .am-target-select').value,
    })`);
    assert.deepEqual(afterReload, {
      memcached: true,
      noteA: 'Note for codex panel A',
      statusA: 'Sent ✓',
      noteC: 'Unsent offline note',
      statusC: '',
      selected: 'codex-1',
    });

    // Clear unsent offline note -> Done becomes visible again -> click Done -> codex receives kind: 'done'.
    assert.equal(await evaluate(`document.querySelector('.am-btn--done').hidden`), true, 'Done hides while Panel C has unsent draft');
    await evaluate(`(() => {
      const boxC = document.querySelector('#panel-C .am-comment-input');
      boxC.value = '';
      boxC.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    assert.equal(await evaluate(`document.querySelector('.am-btn--done').hidden`), false, 'Done reappears once unsent draft is cleared');
    await evaluate(`document.querySelector('.am-btn--done').click()`);
    assert.ok(await waitFor(() => codex.delivered.some((m) => m.kind === 'done')), 'codex received done');
    assert.ok(await waitFor(() => evaluate("document.querySelector('.am-btn--done').textContent === 'Done ✓' && document.querySelector('.am-btn--done').disabled")), 'Done button marked Done ✓ and disabled in DOM');
    const doneState = await evaluate(`(() => {
      const btn = document.querySelector('.am-btn--done');
      return { text: btn.textContent, disabled: btn.disabled };
    })()`);
    assert.deepEqual(doneState, { text: 'Done ✓', disabled: true });

    // Writing a follow-up comment after Done hides Done again, stays connected, and shows distinct queued status when agent is idle.
    codexAckStatus = 'queued';
    await evaluate(`(() => {
      const boxC = document.querySelector('#panel-C .am-comment-input');
      boxC.value = 'Queued follow-up after done';
      boxC.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#panel-C .am-btn--send-one').click();
    })()`);
    assert.ok(await waitFor(() => codex.delivered.some((m) => m.markdown.includes('Queued follow-up after done'))), 'codex received post-done comment');
    assert.ok(await waitFor(() => evaluate("document.querySelector('#panel-C .am-comment-status').textContent === 'Queued (agent idle)'")), 'panel C displays distinct idle queued status');
    const queuedState = await evaluate(`({
      isQueuedClass: document.querySelector('#panel-C .am-comment-status').classList.contains('is-queued'),
      isSentClass: document.querySelector('#panel-C .am-comment-status').classList.contains('is-sent'),
      doneHidden: document.querySelector('.am-btn--done').hidden,
    })`);
    assert.deepEqual(queuedState, { isQueuedClass: true, isSentClass: false, doneHidden: false });

    // Clear all removes sent picks and comments in one click when nothing is unsent, and survives Page.reload.
    assert.equal(await evaluate(`document.querySelector('.am-btn--reply-clear').hidden`), false, 'Clear all visible when sent content exists');
    await evaluate(`document.querySelector('.am-btn--reply-clear').click()`);
    assert.ok(await waitFor(() => evaluate(`document.querySelector('.am-btn--reply-clear').hidden === true && document.querySelector('#panel-C .am-comment-input').value === ''`)), 'Clear all emptied comment boxes and hid button');
    assert.ok(await waitFor(() => {
      const st = readMcpState('broker-e2e', { ...process.env, AM_HOME: home });
      return st && Object.keys(st.reply?.comments ?? {}).length === 0 && st.reply?.asks?.['Which cache do we use?']?.picked?.length === 0;
    }, 4000), 'immediate PUT /r/ persisted cleared state');

    const clearedReload = cdp.once('Page.loadEventFired');
    await send('Page.reload', {});
    await clearedReload;
    assert.ok(await waitFor(() => evaluate(`document.querySelectorAll('.am-reply-bar .am-target-select option').length >= 1`)));
    const afterClearReload = await evaluate(`({
      memcached: document.querySelector('input[value="Memcached"]').checked,
      noteA: document.querySelector('#panel-A .am-comment-input').value,
      noteC: document.querySelector('#panel-C .am-comment-input').value,
      clearHidden: document.querySelector('.am-btn--reply-clear').hidden,
      doneHidden: document.querySelector('.am-btn--done').hidden,
    })`);
    assert.deepEqual(afterClearReload, {
      memcached: false,
      noteA: '',
      noteC: '',
      clearHidden: true,
      doneHidden: false,
    });
  } finally {
    await codex?.close();
    await dsh?.close();
    await broker.close();
  }
});
