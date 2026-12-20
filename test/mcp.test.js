import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, utimesSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { EXTENSION_ID, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { createMcpServer } from '../src/mcp.js';
import { shouldOpen as pageIoShouldOpen } from '../src/page-io.js';
import { shouldOpen as cliShouldOpen } from '../src/cli.js';
import {
  MAX_STATE_BYTES,
  normalizePageId,
  pageIdFromFile,
  managedPageFolders,
  findPageById,
  resolveExplicitPage,
  mcpStatePath,
  readMcpState,
  writeMcpState,
  mergeState,
  hasPendingFeedback,
  listManagedPages,
} from '../src/mcp-state.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const VIEWER_URI = 'ui://answer-me-with-html/viewer.html';

function makeHome() {
  return mkdtempSync(join(tmpdir(), 'am-mcp-test-'));
}

function makeIsolatedEnv(home, extra = {}) {
  const tmp = join(home, 'tmp');
  mkdirSync(tmp, { recursive: true });
  return {
    ...process.env,
    AM_HOME: home,
    TEMP: tmp,
    TMP: tmp,
    TMPDIR: tmp,
    AM_BROKER_IDLE_MS: '200',
    ...extra,
  };
}

function makeStubBroker(overrides = {}) {
  const registered = [];
  const queue = [];
  const state = {
    sessionId: 'stub-session',
    connected: false,
    closed: false,
    registered,
    queue,
    async connect() {
      state.connected = true;
      return { sessionId: state.sessionId, port: 4321, secret: 'sec', baseUrl: 'http://127.0.0.1:4321', label: 'Stub' };
    },
    async registerPage({ pageId, filePath }) {
      registered.push({ pageId, filePath });
      return {
        url: `http://127.0.0.1:4321/p/tok/${basename(filePath)}`,
        token: 'tok',
        sessionId: state.sessionId,
        label: 'Stub',
      };
    },
    async waitForReply() {
      return { status: 'timeout', items: [] };
    },
    drainFeedback({ pageId, peek = false } = {}) {
      const match = (item) => !pageId || item.pageId === pageId;
      if (peek) return queue.filter(match);
      const out = [];
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        if (match(queue[i])) out.unshift(queue.splice(i, 1)[0]);
      }
      return out;
    },
    async close() {
      state.closed = true;
    },
    ...overrides,
  };
  return state;
}

async function waitForBrokerCleanup(home, timeoutMs = 2000) {
  const infoFile = join(home, 'broker', 'broker.json');
  const deadline = Date.now() + timeoutMs;
  while (existsSync(infoFile) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 40));
  }
}

function cleanupHome(home) {
  rmSync(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
}

function postJson(url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const data = JSON.stringify(body);
    const req = request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: `${parsed.pathname}${parsed.search}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        Origin: 'null',
        'Sec-Fetch-Dest': 'empty',
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, text, json: text ? JSON.parse(text) : null });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

async function connectPair({
  home,
  uiCap = true,
  capabilities: customCapabilities,
  clientName = 'test-client',
  env,
  openUrl = () => true,
  brokerClient,
  useRealBroker = false,
} = {}) {
  const capabilities = customCapabilities ?? (uiCap
    ? { extensions: { [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] } } }
    : {});
  const activeEnv = env ?? makeIsolatedEnv(home);
  const chosenBroker = useRealBroker ? undefined : (brokerClient ?? makeStubBroker());
  const created = createMcpServer({
    home,
    env: activeEnv,
    cwd: ROOT,
    openUrl,
    ...(chosenBroker !== undefined ? { brokerClient: chosenBroker } : {}),
  });
  const { server } = created;
  const client = new Client({ name: clientName, version: '1.0.0' }, { capabilities });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    ...created,
    broker: chosenBroker,
    client,
    close: async () => { await client.close(); await server.close(); },
  };
}

const VALID_DRAFT = `---
title: Architecture Decision
style: off
---

## Option A

Compare trade-offs before shipping.

## Decision

\`\`\`ask
Pick one:
* Ship cleanly | lowest operational risk
- Wait for next cycle | defer migration
\`\`\`
`;

test('MCP resources and tools: exposes viewer resource, aux_pane am_render, and app-only state tools', async () => {
  const home = makeHome();
  const pair = await connectPair({ home });
  try {
    const { resources } = await pair.client.listResources();
    const viewerRes = resources.find((r) => r.uri === VIEWER_URI);
    assert.ok(viewerRes, 'viewer resource is listed');
    assert.equal(viewerRes.mimeType, RESOURCE_MIME_TYPE);

    const read = await pair.client.readResource({ uri: VIEWER_URI });
    assert.equal(read.contents.length, 1);
    assert.equal(read.contents[0].mimeType, RESOURCE_MIME_TYPE);
    assert.ok(read.contents[0].text.includes('id="am-mount"'));

    const instructions = pair.client.getInstructions();
    assert.ok(instructions && instructions.includes('am_render'));
    assert.match(instructions, /am_wait_reply/);
    assert.match(instructions, /am_get_feedback/);

    const { tools } = await pair.client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    assert.ok(byName.am_render);
    assert.ok(byName.am_list_pages);
    assert.ok(byName.am_app_get_page);
    assert.ok(byName.am_app_save_state);
    assert.ok(byName.am_app_list_pages);

    assert.equal(byName.am_render._meta?.ui?.resourceUri, VIEWER_URI);
    const entrypoints = byName.am_render._meta?.['com.google.antigravity/ui']?.entrypoints;
    assert.ok(Array.isArray(entrypoints));
    assert.ok(entrypoints.some((e) => e.type === 'aux_pane' && e.hideFloatingComposer === true));

    for (const appTool of [byName.am_app_get_page, byName.am_app_save_state, byName.am_app_list_pages]) {
      assert.deepEqual(appTool._meta?.ui?.visibility, ['app']);
    }
  } finally {
    await pair.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('am_render render mode: writes HTML file, returns structuredContent and UI-aware text without raw HTML', async () => {
  const home = makeHome();
  const uiPair = await connectPair({ home, uiCap: true });
  try {
    const res = await uiPair.client.callTool({ name: 'am_render', arguments: { draft: VALID_DRAFT } });
    assert.equal(res.isError, undefined, res.content?.map((c) => c.text).join('\n'));
    const text = res.content.map((c) => c.text).join('\n');
    assert.doesNotMatch(text, /<!doctype|<html/i);
    assert.match(text, /Rendered/i);
    assert.match(text, /do not call|ask_user_question|interactive/i);

    const sc = res.structuredContent;
    assert.ok(sc.pageId);
    assert.equal(sc.title, 'Architecture Decision');
    assert.ok(sc.filePath.startsWith(join(home, 'pages')));
    assert.ok(existsSync(sc.filePath));
    assert.ok(sc.html.includes('Pick one:'));
    assert.deepEqual(sc.state, {});
  } finally {
    await uiPair.close();
  }

  const headlessPair = await connectPair({ home, uiCap: false });
  try {
    const res = await headlessPair.client.callTool({ name: 'am_render', arguments: { draft: VALID_DRAFT } });
    assert.equal(res.isError, undefined);
    const text = res.content.map((c) => c.text).join('\n');
    assert.doesNotMatch(text, /<!doctype|<html/i);
    assert.ok(text.includes(join(home, 'pages')));
  } finally {
    await headlessPair.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('am_render validation and errors: reports line numbers on invalid drafts and rejects conflicting arguments', async () => {
  const home = makeHome();
  const pair = await connectPair({ home });
  try {
    const badDraft = `---\ntitle: Bad Flow\n---\n\n## Diagram\n\n\`\`\`flow\nA ->\n\`\`\`\n`;
    const errRes = await pair.client.callTool({ name: 'am_render', arguments: { draft: badDraft } });
    assert.equal(errRes.isError, true);
    const msg = errRes.content.map((c) => c.text).join('\n');
    assert.match(msg, /L\d+/);
    assert.match(msg, /Correct example:/);

    const bothSources = await pair.client.callTool({
      name: 'am_render',
      arguments: { draft: VALID_DRAFT, draft_path: 'draft.md' },
    });
    assert.equal(bothSources.isError, true);

    const missingContent = await pair.client.callTool({
      name: 'am_render',
      arguments: { panel: 'Option A' },
    });
    assert.equal(missingContent.isError, true);

    const missingPanel = await pair.client.callTool({
      name: 'am_render',
      arguments: { content: 'Updated body.' },
    });
    assert.equal(missingPanel.isError, true);
  } finally {
    await pair.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('am_app_save_state and patch mode: validates pageId/size, saves state atomically, and preserves state on panel patch', async () => {
  const home = makeHome();
  const pair = await connectPair({ home });
  try {
    const badId = await pair.client.callTool({
      name: 'am_app_save_state',
      arguments: { pageId: '../escape', patch: { reply: { comments: { 'option-a': 'Hi' } } } },
    });
    assert.equal(badId.isError, true);

    const rendered = await pair.client.callTool({ name: 'am_render', arguments: { draft: VALID_DRAFT } });
    assert.equal(rendered.isError, undefined, rendered.content?.map((c) => c.text).join('\n'));
    const { pageId, filePath } = rendered.structuredContent;

    const oversized = await pair.client.callTool({
      name: 'am_app_save_state',
      arguments: { pageId, patch: { reply: { comments: { 'option-a': 'x'.repeat(65 * 1024) } } } },
    });
    assert.equal(oversized.isError, true);

    const saveRes = await pair.client.callTool({
      name: 'am_app_save_state',
      arguments: {
        pageId,
        patch: {
          reply: { comments: { 'option-a': 'Need rollback plan' }, asks: { 'Pick one:': { touched: true, picked: ['Ship cleanly'] } } },
          remark: [{ key: 'remark-1', kind: 'question', note: 'Clarify SLA' }],
          sent: { comments: {}, asks: {}, remarks: {} },
        },
      },
    });
    assert.equal(saveRes.isError, undefined);

    const stateFile = join(home, 'mcp-state', `${pageId}.json`);
    assert.ok(existsSync(stateFile));

    const patched = await pair.client.callTool({
      name: 'am_render',
      arguments: { page_id: pageId, panel: 'Option A', content: 'Updated comparison with rollback details.' },
    });
    assert.equal(patched.isError, undefined);
    assert.equal(patched.structuredContent.pageId, pageId);
    assert.equal(patched.structuredContent.filePath, filePath);
    assert.ok(patched.structuredContent.html.includes('Updated comparison with rollback details.'));
    assert.equal(patched.structuredContent.state.reply.comments['option-a'], 'Need rollback plan');
    assert.equal(patched.structuredContent.state.remark[0].note, 'Clarify SLA');

    const diskHtml = readFileSync(filePath, 'utf8');
    assert.ok(diskHtml.includes('Updated comparison with rollback details.'));
  } finally {
    await pair.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('empty launch, large page threshold, list_pages sorting and pending feedback detection', async () => {
  const home = makeHome();
  const pair = await connectPair({ home });
  try {
    const emptyLaunch = await pair.client.callTool({ name: 'am_render', arguments: {} });
    assert.equal(emptyLaunch.structuredContent.empty, true);
    assert.deepEqual(emptyLaunch.structuredContent.recentPages, []);

    const first = await pair.client.callTool({
      name: 'am_render',
      arguments: { draft: `---\ntitle: First Page\nstyle: off\n---\n\n## Intro\n\nAlpha.\n` },
    });
    const firstId = first.structuredContent.pageId;
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(first.structuredContent.filePath, oldTime, oldTime);

    const bigPadding = 'x'.repeat(530 * 1024);
    const largeDraft = `---\ntitle: Large Page\nstyle: off\n---\n\n## Big\n\n<!-- pad ${bigPadding} -->\nLarge content.\n`;
    const largeRes = await pair.client.callTool({ name: 'am_render', arguments: { draft: largeDraft } });
    assert.equal(largeRes.structuredContent.needsFetch, true);
    assert.equal(largeRes.structuredContent.html, undefined);
    const largeId = largeRes.structuredContent.pageId;

    const fetched = await pair.client.callTool({ name: 'am_app_get_page', arguments: { pageId: largeId } });
    assert.equal(fetched.isError, undefined);
    assert.ok(fetched.structuredContent.html.includes('Large content.'));

    const latestLaunch = await pair.client.callTool({ name: 'am_render', arguments: {} });
    assert.equal(latestLaunch.structuredContent.pageId, largeId);
    assert.equal(latestLaunch.structuredContent.needsFetch, true);

    await pair.client.callTool({
      name: 'am_app_save_state',
      arguments: {
        pageId: firstId,
        patch: {
          reply: { comments: { intro: 'Unsent draft note' } },
          sent: { comments: {}, asks: {}, remarks: {} },
        },
      },
    });

    const modelList = await pair.client.callTool({ name: 'am_list_pages', arguments: {} });
    const appList = await pair.client.callTool({ name: 'am_app_list_pages', arguments: {} });
    assert.equal(modelList.structuredContent.pages.length, 2);
    assert.equal(appList.structuredContent.pages.length, 2);
    assert.equal(modelList.structuredContent.pages[0].pageId, largeId);
    assert.equal(modelList.structuredContent.pages[1].pageId, firstId);
    assert.equal(modelList.structuredContent.pages[0].hasPendingFeedback, false);
    assert.equal(modelList.structuredContent.pages[1].hasPendingFeedback, true);

    await pair.client.callTool({
      name: 'am_app_save_state',
      arguments: {
        pageId: firstId,
        patch: {
          sent: { comments: { intro: 'Unsent draft note' }, asks: {}, remarks: {} },
        },
      },
    });
    const afterSendList = await pair.client.callTool({ name: 'am_list_pages', arguments: {} });
    assert.equal(afterSendList.structuredContent.pages[1].hasPendingFeedback, false);
  } finally {
    await pair.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('stdio transport: bin/am-mcp.js, am-mcp.mjs bundle, and am mcp CLI initialize cleanly', async () => {
  const entrypoints = [
    [join(ROOT, 'bin', 'am-mcp.js')],
    [join(ROOT, 'bin', 'am.js'), 'mcp'],
  ];
  const bundlePath = join(ROOT, 'skills', 'answer-me-with-html', 'scripts', 'am-mcp.mjs');
  if (existsSync(bundlePath)) entrypoints.push([bundlePath]);

  for (const args of entrypoints) {
    const home = makeHome();
    mkdirSync(home, { recursive: true });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args,
      env: makeIsolatedEnv(home),
      cwd: ROOT,
    });
    const client = new Client({ name: 'stdio-test', version: '1.0.0' }, {});
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      assert.ok(tools.some((t) => t.name === 'am_render'));
      const read = await client.readResource({ uri: VIEWER_URI });
      assert.ok(read.contents[0].text.includes('id="am-mount"'));
    } finally {
      await client.close();
      await waitForBrokerCleanup(home);
      cleanupHome(home);
    }
  }
});

test('mcp-state helpers: pageId normalization, page lookup, state read/write/merge, and pending detection', () => {
  assert.equal(MAX_STATE_BYTES, 64 * 1024);
  assert.equal(normalizePageId('my-page.html'), 'my-page');
  assert.equal(normalizePageId('  demo_1  '), 'demo_1');
  assert.equal(normalizePageId('../evil'), null);
  assert.equal(normalizePageId('.hidden'), null);
  assert.equal(pageIdFromFile('/tmp/pages/hello.html'), 'hello');

  const home = makeHome();
  try {
    const pages = join(home, 'pages');
    mkdirSync(pages, { recursive: true });
    const pageFile = join(pages, 'alpha.html');
    writeFileSync(pageFile, '<!doctype html><html><head><title>Alpha Title</title></head><body>Hi</body></html>');
    const env = makeIsolatedEnv(home);
    const config = { values: {} };

    assert.ok(managedPageFolders(env, config).includes(pages));
    const found = findPageById('alpha', env, config);
    assert.deepEqual(found, { pageId: 'alpha', filePath: pageFile });
    assert.deepEqual(resolveExplicitPage({ page_id: 'alpha' }, env, config, ROOT), found);
    assert.deepEqual(resolveExplicitPage({ page: pageFile }, env, config, ROOT), found);
    assert.ok(resolveExplicitPage({ page_id: 'missing' }, env, config, ROOT).error);

    assert.equal(mcpStatePath(home, 'alpha'), join(home, 'mcp-state', 'alpha.json'));
    assert.deepEqual(readMcpState('alpha', env), {});

    const initial = { reply: { comments: { a: 'Draft' } }, version: '100:20:3' };
    const written = writeMcpState('alpha', initial, env);
    assert.ok(written.file);
    assert.deepEqual(readMcpState('alpha', env), initial);

    const merged = mergeState(readMcpState('alpha', env), {
      remark: [{ key: 'k1', kind: 'keep', note: 'Check' }],
      sent: { comments: {}, asks: {}, remarks: {} },
    });
    assert.equal(merged.version, '100:20:3');
    assert.equal(merged.reply.comments.a, 'Draft');
    assert.equal(merged.remark[0].note, 'Check');
    assert.equal(hasPendingFeedback(merged), true);
    writeMcpState('alpha', merged, env);

    const listedPending = listManagedPages(env, config, 10).filter((p) => p.filePath === pageFile);
    assert.equal(listedPending.length, 1);
    assert.equal(listedPending[0].title, 'Alpha Title');
    assert.equal(listedPending[0].hasPendingFeedback, true);

    const sentMerged = mergeState(merged, {
      sent: { comments: { a: 'Draft' }, asks: {}, remarks: { k1: 'keep\0Check' } },
    });
    writeMcpState('alpha', sentMerged, env);
    const listedSent = listManagedPages(env, config, 10).filter((p) => p.filePath === pageFile);
    assert.equal(listedSent[0].hasPendingFeedback, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('shouldOpen is exported from src/page-io.js and re-exported from src/cli.js', () => {
  assert.equal(typeof pageIoShouldOpen, 'function');
  assert.equal(cliShouldOpen, pageIoShouldOpen);
});

test('broker tools: registers am_wait_reply, am_get_feedback, and app-only am_app_open_browser', async () => {
  const home = makeHome();
  const pair = await connectPair({ home });
  try {
    const { tools } = await pair.client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    assert.ok(byName.am_wait_reply);
    assert.ok(byName.am_get_feedback);
    assert.ok(byName.am_app_open_browser);
    assert.equal(byName.am_wait_reply._meta?.ui?.visibility, undefined);
    assert.equal(byName.am_get_feedback._meta?.ui?.visibility, undefined);
    assert.deepEqual(byName.am_app_open_browser._meta?.ui?.visibility, ['app']);
    assert.equal(pair.broker.connected, true);
  } finally {
    await pair.close();
    assert.equal(pair.broker.closed, true);
    cleanupHome(home);
  }
});

test('am_render auto-open policy, ui:// text guidance, patch/open registration, and broker failure fallback', async () => {
  const home = makeHome();
  const openedUrls = [];
  const baseEnv = makeIsolatedEnv(home, { CI: '', AM_NO_OPEN: '' });
  const pair = await connectPair({
    home,
    uiCap: false,
    env: baseEnv,
    openUrl: (url) => { openedUrls.push(url); return true; },
  });
  try {
    const rendered = await pair.client.callTool({ name: 'am_render', arguments: { draft: VALID_DRAFT } });
    assert.equal(rendered.isError, undefined);
    const sc = rendered.structuredContent;
    assert.match(sc.brokerUrl, /^http:\/\/127\.0\.0\.1:4321\/p\/tok\//);
    assert.equal(sc.sessionId, 'stub-session');
    assert.ok(sc.renderId);
    assert.equal(sc.opened, true);
    assert.deepEqual(openedUrls, [sc.brokerUrl]);

    const noOpen = await pair.client.callTool({ name: 'am_render', arguments: { draft: VALID_DRAFT, open: false } });
    assert.equal(noOpen.structuredContent.opened, false);
    assert.equal(openedUrls.length, 1);

    const warnDraft = `---\ntitle: Warn Draft\nstyle: 80\n---\n\n## Intro\n\nThis very long sentence intentionally utilizes a large number of words and probably triggers a controlled writing style warning because it goes well beyond the standard twenty five word threshold limit.\n`;
    const warned = await pair.client.callTool({ name: 'am_render', arguments: { draft: warnDraft } });
    assert.equal(warned.structuredContent.opened, false);
    assert.equal(openedUrls.length, 1);

    const forced = await pair.client.callTool({ name: 'am_render', arguments: { draft: warnDraft, open: true } });
    assert.equal(forced.structuredContent.opened, true);
    assert.equal(openedUrls.length, 2);

    const patched = await pair.client.callTool({
      name: 'am_render',
      arguments: { page_id: sc.pageId, panel: 'Option A', content: 'Updated comparison.' },
    });
    assert.equal(patched.structuredContent.opened, true);
    assert.equal(patched.structuredContent.brokerUrl, sc.brokerUrl);
    assert.equal(openedUrls.length, 3);

    const reopened = await pair.client.callTool({ name: 'am_render', arguments: { page_id: sc.pageId } });
    assert.equal(reopened.structuredContent.opened, true);
    assert.equal(reopened.structuredContent.brokerUrl, sc.brokerUrl);
    assert.equal(openedUrls.length, 4);
  } finally {
    await pair.close();
  }

  // CI / AM_NO_OPEN / config.open = false suppress auto-open unless open: true.
  const ciPair = await connectPair({
    home,
    uiCap: false,
    env: makeIsolatedEnv(home, { CI: 'true', AM_NO_OPEN: '' }),
    openUrl: (url) => { openedUrls.push(url); return true; },
  });
  try {
    const res = await ciPair.client.callTool({ name: 'am_render', arguments: { draft: VALID_DRAFT } });
    assert.equal(res.structuredContent.opened, false);
    assert.equal(openedUrls.length, 4);
  } finally {
    await ciPair.close();
  }

  const noOpenEnvPair = await connectPair({
    home,
    uiCap: false,
    env: makeIsolatedEnv(home, { CI: '', AM_NO_OPEN: '1' }),
    openUrl: (url) => { openedUrls.push(url); return true; },
  });
  try {
    const res = await noOpenEnvPair.client.callTool({ name: 'am_render', arguments: { draft: VALID_DRAFT } });
    assert.equal(res.structuredContent.opened, false);
    assert.equal(openedUrls.length, 4);
  } finally {
    await noOpenEnvPair.close();
  }

  writeFileSync(join(home, 'config.json'), JSON.stringify({ open: false }));
  const cfgPair = await connectPair({
    home,
    uiCap: false,
    env: baseEnv,
    openUrl: (url) => { openedUrls.push(url); return true; },
  });
  try {
    const res = await cfgPair.client.callTool({ name: 'am_render', arguments: { draft: VALID_DRAFT } });
    assert.equal(res.structuredContent.opened, false);
    assert.equal(openedUrls.length, 4);
  } finally {
    await cfgPair.close();
    rmSync(join(home, 'config.json'), { force: true });
  }

  // Host-aware ui:// text guidance.
  const antigravityPair = await connectPair({ home, uiCap: true, clientName: 'antigravity-ide' });
  const codexPair = await connectPair({ home, uiCap: true, clientName: 'codex-cli' });
  try {
    const agRes = await antigravityPair.client.callTool({ name: 'am_render', arguments: { draft: VALID_DRAFT } });
    const agText = agRes.content.map((c) => c.text).join('\n');
    assert.match(agText, /Interactive viewer opened in MCP App pane/);
    assert.equal(agRes.structuredContent.opened, false);

    const cxRes = await codexPair.client.callTool({ name: 'am_render', arguments: { draft: VALID_DRAFT } });
    const cxText = cxRes.content.map((c) => c.text).join('\n');
    assert.match(cxText, /inline view/i);
    assert.match(cxText, /am_wait_reply/);
    assert.ok(cxText.includes(cxRes.structuredContent.brokerUrl));
  } finally {
    await antigravityPair.close();
    await codexPair.close();
  }

  // Broker failure degrades gracefully with brokerUrl undefined and no tool error.
  const failingBroker = makeStubBroker({
    async connect() { throw new Error('spawn_denied'); },
    async registerPage() { throw new Error('spawn_denied'); },
  });
  const failPair = await connectPair({ home, uiCap: false, env: baseEnv, brokerClient: failingBroker });
  try {
    const res = await failPair.client.callTool({ name: 'am_render', arguments: { draft: VALID_DRAFT } });
    assert.equal(res.isError, undefined);
    assert.equal(res.structuredContent.brokerUrl, undefined);
    assert.equal(res.structuredContent.opened, false);
    assert.ok(res.structuredContent.renderId);
  } finally {
    await failPair.close();
    cleanupHome(home);
  }
});

test('am_app_open_browser: validates pageId, deduplicates renderId up to 200 entries, and always opens manual calls', async () => {
  const home = makeHome();
  const openedUrls = [];
  const pair = await connectPair({
    home,
    uiCap: true,
    openUrl: (url) => { openedUrls.push(url); return true; },
  });
  try {
    const bad = await pair.client.callTool({ name: 'am_app_open_browser', arguments: { pageId: '../nope' } });
    assert.equal(bad.isError, true);

    const rendered = await pair.client.callTool({ name: 'am_render', arguments: { draft: VALID_DRAFT } });
    const { pageId, brokerUrl } = rendered.structuredContent;

    const auto1 = await pair.client.callTool({ name: 'am_app_open_browser', arguments: { pageId, renderId: 'r-0' } });
    assert.equal(auto1.isError, undefined);
    assert.deepEqual(auto1.structuredContent, { opened: true, brokerUrl });
    assert.equal(openedUrls.length, 1);

    const auto2 = await pair.client.callTool({ name: 'am_app_open_browser', arguments: { pageId, renderId: 'r-0' } });
    assert.deepEqual(auto2.structuredContent, { opened: false, brokerUrl });
    assert.equal(openedUrls.length, 1);

    const manual = await pair.client.callTool({ name: 'am_app_open_browser', arguments: { pageId } });
    assert.deepEqual(manual.structuredContent, { opened: true, brokerUrl });
    assert.equal(openedUrls.length, 2);

    // Fill 200 more unique renderIds to evict 'r-0'.
    for (let i = 1; i <= 200; i += 1) {
      await pair.client.callTool({ name: 'am_app_open_browser', arguments: { pageId, renderId: `r-${i}` } });
    }
    assert.equal(openedUrls.length, 202);
    const evicted = await pair.client.callTool({ name: 'am_app_open_browser', arguments: { pageId, renderId: 'r-0' } });
    assert.deepEqual(evicted.structuredContent, { opened: true, brokerUrl });
    assert.equal(openedUrls.length, 203);
  } finally {
    await pair.close();
    cleanupHome(home);
  }
});

test('hybrid ui:// auto-open suppression and uiSupported mimeTypes check', async () => {
  const home = makeHome();
  const openedUrls = [];
  const baseEnv = makeIsolatedEnv(home, { CI: '', AM_NO_OPEN: '' });
  const pair = await connectPair({
    home,
    uiCap: true,
    clientName: 'codex-gui',
    env: baseEnv,
    openUrl: (url) => { openedUrls.push(url); return true; },
  });
  try {
    // open: false on ui:// host suppresses viewer-triggered auto-open, while manual open still works.
    const explicitOff = await pair.client.callTool({ name: 'am_render', arguments: { draft: VALID_DRAFT, open: false } });
    assert.equal(explicitOff.structuredContent.autoOpen, false);
    assert.equal(explicitOff.structuredContent.opened, false);
    const autoOff = await pair.client.callTool({
      name: 'am_app_open_browser',
      arguments: { pageId: explicitOff.structuredContent.pageId, renderId: explicitOff.structuredContent.renderId },
    });
    assert.deepEqual(autoOff.structuredContent, { opened: false, brokerUrl: explicitOff.structuredContent.brokerUrl });
    assert.equal(openedUrls.length, 0);
    assert.match(explicitOff.content[0].text, /review it in the browser/i);

    const manual = await pair.client.callTool({
      name: 'am_app_open_browser',
      arguments: { pageId: explicitOff.structuredContent.pageId },
    });
    assert.deepEqual(manual.structuredContent, { opened: true, brokerUrl: explicitOff.structuredContent.brokerUrl });
    assert.equal(openedUrls.length, 1);

    // hasRetryWarnings on ui:// host suppresses viewer-triggered auto-open.
    const warnDraft = `---\ntitle: Warn Draft\nstyle: 80\n---\n\n## Intro\n\nThis very long sentence intentionally utilizes a large number of words and probably triggers a controlled writing style warning because it goes well beyond the standard twenty five word threshold limit.\n`;
    const warned = await pair.client.callTool({ name: 'am_render', arguments: { draft: warnDraft } });
    assert.equal(warned.structuredContent.autoOpen, false);
    const autoWarned = await pair.client.callTool({
      name: 'am_app_open_browser',
      arguments: { pageId: warned.structuredContent.pageId, renderId: warned.structuredContent.renderId },
    });
    assert.deepEqual(autoWarned.structuredContent, { opened: false, brokerUrl: warned.structuredContent.brokerUrl });
    assert.equal(openedUrls.length, 1);

    // open: true overrides retry warning and permits one auto-open.
    const forced = await pair.client.callTool({ name: 'am_render', arguments: { draft: warnDraft, open: true } });
    assert.equal(forced.structuredContent.autoOpen, true);
    const autoForced = await pair.client.callTool({
      name: 'am_app_open_browser',
      arguments: { pageId: forced.structuredContent.pageId, renderId: forced.structuredContent.renderId },
    });
    assert.deepEqual(autoForced.structuredContent, { opened: true, brokerUrl: forced.structuredContent.brokerUrl });
    assert.equal(openedUrls.length, 2);
  } finally {
    await pair.close();
  }

  // AM_NO_OPEN=1 on ui:// host suppresses viewer-triggered auto-open.
  const noOpenPair = await connectPair({
    home,
    uiCap: true,
    clientName: 'codex-gui',
    env: makeIsolatedEnv(home, { CI: '', AM_NO_OPEN: '1' }),
    openUrl: (url) => { openedUrls.push(url); return true; },
  });
  try {
    const res = await noOpenPair.client.callTool({ name: 'am_render', arguments: { draft: VALID_DRAFT } });
    assert.equal(res.structuredContent.autoOpen, false);
    const auto = await noOpenPair.client.callTool({
      name: 'am_app_open_browser',
      arguments: { pageId: res.structuredContent.pageId, renderId: res.structuredContent.renderId },
    });
    assert.deepEqual(auto.structuredContent, { opened: false, brokerUrl: res.structuredContent.brokerUrl });
    assert.equal(openedUrls.length, 2);
  } finally {
    await noOpenPair.close();
  }

  // ui extension advertised with empty mimeTypes must be treated as non-UI (uiSupported === false).
  const emptyMimePair = await connectPair({
    home,
    capabilities: { extensions: { [EXTENSION_ID]: { mimeTypes: [] } } },
    env: baseEnv,
    openUrl: (url) => { openedUrls.push(url); return true; },
  });
  try {
    const res = await emptyMimePair.client.callTool({ name: 'am_render', arguments: { draft: VALID_DRAFT } });
    assert.equal(res.structuredContent.autoOpen, true);
    assert.equal(res.structuredContent.opened, true);
    assert.equal(openedUrls.length, 3);
    assert.match(res.content[0].text, /Opened in browser at /);
  } finally {
    await emptyMimePair.close();
    cleanupHome(home);
  }
});

test('am_wait_reply and am_get_feedback: handles defaults, progress heartbeats, received/done/timeout, and peek/drain', async () => {
  const home = makeHome();
  let lastWaitArgs = null;
  let nextReply = { status: 'timeout', items: [] };
  const broker = makeStubBroker({
    async waitForReply(opts) {
      lastWaitArgs = opts;
      if (typeof opts.onHeartbeat === 'function') opts.onHeartbeat();
      return nextReply;
    },
  });
  const pair = await connectPair({ home, uiCap: false, brokerClient: broker });
  try {
    const rendered = await pair.client.callTool({ name: 'am_render', arguments: { draft: VALID_DRAFT } });
    const { pageId, brokerUrl } = rendered.structuredContent;

    const progressEvents = [];
    const timedOut = await pair.client.callTool(
      { name: 'am_wait_reply', arguments: { page_id: pageId } },
      undefined,
      { onprogress: (p) => { progressEvents.push(p); } },
    );
    assert.equal(timedOut.isError, undefined);
    assert.equal(lastWaitArgs.timeoutMs, 600_000);
    assert.equal(lastWaitArgs.pageId, pageId);
    assert.equal(typeof lastWaitArgs.onHeartbeat, 'function');
    assert.deepEqual(timedOut.structuredContent, { status: 'timeout', pageId, brokerUrl });
    assert.ok(timedOut.content[0].text.includes('600s'));
    assert.ok(timedOut.content[0].text.includes(brokerUrl));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(progressEvents.length, 1);
    assert.equal(progressEvents[0].total, 600);
    assert.equal(progressEvents[0].message, 'Waiting for browser feedback…');

    nextReply = {
      status: 'received',
      items: [
        { messageId: 'm1', pageId, markdown: '# Re: A\n\nLooks good.' },
        { messageId: 'm2', pageId, markdown: '# Re: B\n\nShip it.' },
      ],
    };
    const received = await pair.client.callTool({ name: 'am_wait_reply', arguments: { timeout_seconds: 30 } });
    assert.equal(lastWaitArgs.timeoutMs, 30_000);
    assert.equal(received.structuredContent.status, 'received');
    assert.equal(received.structuredContent.items.length, 2);
    assert.equal(received.content[0].text, '# Re: A\n\nLooks good.\n\n---\n\n# Re: B\n\nShip it.');

    nextReply = { status: 'done', items: [{ messageId: 'm3', pageId, kind: 'done', markdown: '' }] };
    const done = await pair.client.callTool({ name: 'am_wait_reply', arguments: { page_id: pageId, timeout_seconds: 5 } });
    assert.equal(done.content[0].text, 'Reader finished reviewing without comments.');
    assert.deepEqual(done.structuredContent, { status: 'done', pageId });

    // Direct progress notification invocation test (swallows rejected sendNotification).
    const emitted = [];
    const directRes = await pair.waitReplyTool.handler(
      { page_id: pageId, timeout_seconds: 42 },
      {
        _meta: { progressToken: 'pt-42' },
        sendNotification: async (n) => {
          emitted.push(n);
          throw new Error('client disconnected');
        },
      },
    );
    assert.equal(directRes.structuredContent.status, 'done');
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].method, 'notifications/progress');
    assert.equal(emitted[0].params.progressToken, 'pt-42');
    assert.equal(emitted[0].params.total, 42);
    assert.equal(emitted[0].params.message, 'Waiting for browser feedback…');

    broker.queue.push(
      { messageId: 'q1', pageId, markdown: 'Queued 1' },
      { messageId: 'q2', pageId: 'other', markdown: 'Queued 2' },
    );
    const peeked = await pair.client.callTool({ name: 'am_get_feedback', arguments: { page_id: pageId, peek: true } });
    assert.equal(peeked.structuredContent.count, 1);
    assert.equal(peeked.content[0].text, 'Queued 1');
    const drained = await pair.client.callTool({ name: 'am_get_feedback', arguments: { page_id: pageId } });
    assert.equal(drained.structuredContent.count, 1);
    const empty = await pair.client.callTool({ name: 'am_get_feedback', arguments: { page_id: pageId } });
    assert.equal(empty.structuredContent.count, 0);
  } finally {
    await pair.close();
    cleanupHome(home);
  }
});

test('real broker integration: am_render registers live URL, POST wakes am_wait_reply, and am_get_feedback drains queued feedback', async () => {
  const home = makeHome();
  const env = makeIsolatedEnv(home, { CI: '', AM_NO_OPEN: '' });
  const openedUrls = [];
  const pair = await connectPair({
    home,
    uiCap: false,
    env,
    useRealBroker: true,
    openUrl: (url) => { openedUrls.push(url); return true; },
  });
  try {
    const rendered = await pair.client.callTool({ name: 'am_render', arguments: { draft: VALID_DRAFT } });
    assert.equal(rendered.isError, undefined);
    const { pageId, brokerUrl, sessionId } = rendered.structuredContent;
    assert.match(brokerUrl, /^http:\/\/127\.0\.0\.1:\d+\/p\/[^/]+\/.+\.html$/);
    assert.ok(sessionId);
    assert.deepEqual(openedUrls, [brokerUrl]);

    const msgUrl = brokerUrl.replace('/p/', '/m/');
    const waitPromise = pair.client.callTool({ name: 'am_wait_reply', arguments: { page_id: pageId, timeout_seconds: 10 } });
    await new Promise((r) => setTimeout(r, 80));

    const post1 = await postJson(msgUrl, {
      targetSessionId: sessionId,
      messageId: 'live-1',
      kind: 'panel',
      panelId: 'option-a',
      markdown: '# Re: Architecture Decision\n\nLive feedback item.',
    });
    assert.equal(post1.status, 200, post1.text);
    assert.equal(post1.json.status, 'woke_waiter');

    const reply = await waitPromise;
    assert.equal(reply.structuredContent.status, 'received');
    assert.equal(reply.content[0].text, '# Re: Architecture Decision\n\nLive feedback item.');

    const post2 = await postJson(msgUrl, {
      targetSessionId: sessionId,
      messageId: 'live-2',
      kind: 'batch',
      markdown: '# Re: Architecture Decision\n\nQueued item.',
    });
    assert.equal(post2.status, 200, post2.text);
    assert.equal(post2.json.status, 'queued');

    const peek = await pair.client.callTool({ name: 'am_get_feedback', arguments: { page_id: pageId, peek: true } });
    assert.equal(peek.structuredContent.count, 1);
    const drained = await pair.client.callTool({ name: 'am_get_feedback', arguments: { page_id: pageId } });
    assert.equal(drained.structuredContent.count, 1);
    assert.equal(drained.content[0].text, '# Re: Architecture Decision\n\nQueued item.');
  } finally {
    await pair.close();
    await waitForBrokerCleanup(home);
    cleanupHome(home);
  }
});

function httpReq(url, { method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: `${parsed.pathname}${parsed.search}`,
      method,
      headers: {
        ...(data !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') });
      });
    });
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

function decodeStateAttr(html) {
  const m = html.match(/data-am-state="([^"]*)"/);
  if (!m) return null;
  return JSON.parse(
    m[1]
      .replaceAll('&quot;', '"')
      .replaceAll('&#39;', "'")
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&amp;', '&'),
  );
}

test('mcp-state preservation: am_app_save_state without version and am_render patch both restore in Broker GET /p/', async () => {
  const home = makeHome();
  const env = makeIsolatedEnv(home, { CI: '', AM_NO_OPEN: '1' });
  const pair = await connectPair({
    home,
    uiCap: false,
    env,
    useRealBroker: true,
  });
  try {
    const rendered = await pair.client.callTool({ name: 'am_render', arguments: { draft: VALID_DRAFT } });
    const { pageId, brokerUrl } = rendered.structuredContent;
    const stateUrl = brokerUrl.replace('/p/', '/r/');

    const savedPayload = {
      reply: {
        comments: { 'option-a': 'Keep rollback plan' },
        asks: { 'Pick one:': { touched: true, picked: ['Ship cleanly'] } },
      },
      remark: [{ key: 'rk-1', kind: 'question', note: 'Verify timeout' }],
      sent: { comments: { 'option-a': 'Keep rollback plan' }, asks: {}, remarks: {} },
    };

    // 1. am_app_save_state writes without version; Broker GET /p/ still restores it.
    const appSave = await pair.client.callTool({
      name: 'am_app_save_state',
      arguments: { pageId, patch: savedPayload },
    });
    assert.equal(appSave.isError, undefined);
    const page1 = await httpReq(brokerUrl, { headers: { 'Sec-Fetch-Dest': 'document' } });
    assert.equal(page1.status, 200);
    assert.deepEqual(decodeStateAttr(page1.text), savedPayload);

    // 2. Broker PUT /r/ merges into versionless state and stamps version; patch refreshes version so GET /p/ preserves it.
    const mergedRemark = [...savedPayload.remark, { key: 'rk-2', kind: 'concern', note: 'Added in browser' }];
    const putRes = await httpReq(stateUrl, {
      method: 'PUT',
      headers: { Origin: 'null', 'Sec-Fetch-Dest': 'empty' },
      body: { remark: mergedRemark },
    });
    assert.equal(putRes.status, 204);

    const diskBeforePatch = readMcpState(pageId, env);
    assert.equal(typeof diskBeforePatch.version, 'string');

    const patched = await pair.client.callTool({
      name: 'am_render',
      arguments: { page_id: pageId, panel: 'Option A', content: 'Updated trade-offs after review.' },
    });
    assert.equal(patched.isError, undefined);

    const diskAfterPatch = readMcpState(pageId, env);
    assert.equal(typeof diskAfterPatch.version, 'string');
    assert.equal(patched.structuredContent.state.version, diskAfterPatch.version);

    const page2 = await httpReq(brokerUrl, { headers: { 'Sec-Fetch-Dest': 'document' } });
    assert.equal(page2.status, 200);
    assert.deepEqual(decodeStateAttr(page2.text), {
      reply: savedPayload.reply,
      remark: mergedRemark,
      sent: savedPayload.sent,
    });

    // 3. Explicit mismatched version is still discarded by GET /p/.
    writeMcpState(pageId, { ...savedPayload, version: '0:0:0' }, env);
    const page3 = await httpReq(brokerUrl, { headers: { 'Sec-Fetch-Dest': 'document' } });
    assert.equal(page3.status, 200);
    assert.equal(decodeStateAttr(page3.text), null);
  } finally {
    await pair.close();
    await waitForBrokerCleanup(home);
    cleanupHome(home);
  }
});
