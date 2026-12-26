import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, utimesSync, existsSync, symlinkSync, chmodSync } from 'node:fs';
import { join, basename, dirname, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { EXTENSION_ID, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { createMcpServer } from '../src/mcp.js';
import { shouldOpen as pageIoShouldOpen, sessionDateStamp } from '../src/page-io.js';
import { shouldOpen as cliShouldOpen } from '../src/cli.js';
import { ensureWorkspacePagesDir, registerWorkspace } from '../src/workspaces.js';
import {
  MAX_STATE_BYTES,
  normalizePageId,
  pageIdFromFile,
  stateKeyForPage,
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
    async registerPage({ pageId, filePath, pagesDir, workspaceRoot }) {
      registered.push({ pageId, filePath, pagesDir, workspaceRoot });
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
  cwd = ROOT,
  openUrl = () => true,
  brokerClient,
  useRealBroker = false,
  setupClient,
} = {}) {
  const capabilities = customCapabilities ?? (uiCap
    ? { extensions: { [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] } } }
    : {});
  const activeEnv = env ?? makeIsolatedEnv(home);
  const chosenBroker = useRealBroker ? undefined : (brokerClient ?? makeStubBroker());
  const created = createMcpServer({
    home,
    env: activeEnv,
    cwd,
    openUrl,
    ...(chosenBroker !== undefined ? { brokerClient: chosenBroker } : {}),
  });
  const { server } = created;
  const client = new Client({ name: clientName, version: '1.0.0' }, { capabilities });
  if (typeof setupClient === 'function') setupClient(client);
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
    assert.match(instructions, /diagram-design/);
    assert.match(instructions, /vendor\/diagram-design\/GUIDE\.md/);
    assert.match(instructions, /```diagram/);
    assert.match(instructions, /<img>/);
    assert.match(instructions, /static SVG/i);
    assert.match(instructions, /standalone HTML/i);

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
    assert.deepEqual(found, { pageId: 'alpha', filePath: pageFile, workspaceRoot: null });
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

const isWinTest = process.platform === 'win32';
function makeTestDirLink(target, linkPath) {
  symlinkSync(target, linkPath, isWinTest ? 'junction' : 'dir');
}
const canDirLink = (() => {
  const probe = mkdtempSync(join(tmpdir(), 'am-mcp-dlink-'));
  const target = join(probe, 't');
  mkdirSync(target);
  try {
    makeTestDirLink(target, join(probe, 'l'));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();
const canFileLink = (() => {
  const probe = mkdtempSync(join(tmpdir(), 'am-mcp-flink-'));
  const target = join(probe, 't.html');
  writeFileSync(target, '<html></html>');
  try {
    symlinkSync(target, join(probe, 'l.html'));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

test('mcp-state scoped pageId: normalizePageId, pageIdFromFile, and collision-free stateKeyForPage', () => {
  assert.equal(normalizePageId('my-page.html'), 'my-page');
  assert.equal(normalizePageId('demo_1'), 'demo_1');
  assert.equal(normalizePageId('2026-12-20-dsh/01-overview'), '2026-12-20-dsh/01-overview');
  assert.equal(normalizePageId('2026-12-20-dsh/01-overview.html'), '2026-12-20-dsh/01-overview');
  assert.equal(normalizePageId('2026-12-20-dsh\\01-overview'), '2026-12-20-dsh/01-overview');

  for (const bad of ['a/b/c', '../evil', '.hidden', '.hidden/a', 'a/.hidden', '中文/01-a', '', '2026-12-20-dsh/', '/01-a', 'a\x00b']) {
    assert.equal(normalizePageId(bad), null, `Expected reject for ${JSON.stringify(bad)}`);
  }

  const base = makeHome();
  try {
    const env = makeIsolatedEnv(base);
    const repoA = join(base, 'repo-a');
    const repoB = join(base, 'repo-b');
    const fileA = join(repoA, '.answer-me-with-html', '2026-12-20-setup', '01-overview.html');
    const fileB = join(repoB, '.answer-me-with-html', '2026-12-20-setup', '01-overview.html');
    mkdirSync(join(repoA, '.answer-me-with-html', '2026-12-20-setup'), { recursive: true });
    mkdirSync(join(repoB, '.answer-me-with-html', '2026-12-20-setup'), { recursive: true });
    writeFileSync(fileA, '<html><head><title>Repo A</title></head><body>A</body></html>');
    writeFileSync(fileB, '<html><head><title>Repo B</title></head><body>B</body></html>');

    const scopedId = '2026-12-20-setup/01-overview';
    assert.equal(pageIdFromFile(fileA, env), scopedId);
    assert.equal(pageIdFromFile(fileB, env), scopedId);

    const keyA = stateKeyForPage(scopedId, fileA, { workspace: true });
    const keyB = stateKeyForPage(scopedId, fileB, { workspace: true });
    assert.match(keyA, /^ws-[a-f0-9]{24}$/);
    assert.match(keyB, /^ws-[a-f0-9]{24}$/);
    assert.notEqual(keyA, keyB);
    assert.equal(stateKeyForPage(scopedId, fileA), keyA);

    const expectedPathA = join(base, 'mcp-state', `${keyA}.json`);
    assert.equal(mcpStatePath(base, scopedId, { filePath: fileA, workspace: true }), expectedPathA);
    assert.equal(mcpStatePath(base, '../evil'), null);

    // Custom global pages_dir retains exact flat <pageId>.json state key
    const customFile = join(base, 'custom-pages', 'demo-page.html');
    assert.equal(stateKeyForPage('demo-page', customFile), 'demo-page');
    assert.equal(mcpStatePath(base, 'demo-page', { filePath: customFile }), join(base, 'mcp-state', 'demo-page.json'));

    if (isWinTest) {
      const upper = resolve(fileA).replace(/^[a-z]:/, (m) => m.toUpperCase());
      const lower = resolve(fileA).replace(/^[A-Z]:/, (m) => m.toLowerCase());
      assert.equal(stateKeyForPage(scopedId, upper, { workspace: true }), stateKeyForPage(scopedId, lower, { workspace: true }));
    }

    // State isolation across Repo A and Repo B with identical scoped pageId
    const wA = writeMcpState(scopedId, { reply: { comments: { c: 'from-A' } } }, env, { filePath: fileA, workspace: true });
    const wB = writeMcpState(scopedId, { reply: { comments: { c: 'from-B' } } }, env, { filePath: fileB, workspace: true });
    assert.equal(wA.path, expectedPathA);
    assert.notEqual(wA.path, wB.path);
    assert.deepEqual(readMcpState(scopedId, env, { filePath: fileA, workspace: true }), { reply: { comments: { c: 'from-A' } } });
    assert.deepEqual(readMcpState(scopedId, env, { filePath: fileB, workspace: true }), { reply: { comments: { c: 'from-B' } } });
  } finally {
    cleanupHome(base);
  }
});

test('mcp-state workspace lookup: listManagedPages, findPageById disambiguation, resolveExplicitPage, and symlink rejection', () => {
  const base = makeHome();
  try {
    const home = join(base, 'am-home');
    const env = makeIsolatedEnv(home);
    const config = { values: {} };
    const globalPages = join(home, 'pages');
    mkdirSync(globalPages, { recursive: true });
    const globalFile = join(globalPages, 'global-note.html');
    writeFileSync(globalFile, '<html><head><title>Global Note</title></head><body>G</body></html>');

    const repoA = join(base, 'repo-alpha');
    const repoB = join(base, 'repo-beta');
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    assert.equal(ensureWorkspacePagesDir(repoA, env).ok, true);
    assert.equal(ensureWorkspacePagesDir(repoB, env).ok, true);

    const sessionA = join(repoA, '.answer-me-with-html', '2026-12-20-setup');
    const sessionB = join(repoB, '.answer-me-with-html', '2026-12-20-setup');
    mkdirSync(sessionA, { recursive: true });
    mkdirSync(sessionB, { recursive: true });

    const fileA = join(sessionA, '01-overview.html');
    const fileB = join(sessionB, '01-overview.html');
    writeFileSync(fileA, '<html><head><title>Alpha Overview</title></head><body>A</body></html>');
    writeFileSync(fileB, '<html><head><title>Beta Overview</title></head><body>B</body></html>');

    // Noise that must be skipped: 0-level .html, 2-level nested .html, .gitignore
    writeFileSync(join(repoA, '.answer-me-with-html', 'stray.html'), '<html></html>');
    mkdirSync(join(sessionA, 'nested'), { recursive: true });
    writeFileSync(join(sessionA, 'nested', 'deep.html'), '<html></html>');

    // Symlinked session dir and symlinked .html inside workspace must be skipped/rejected (checked in dedicated skip-guarded test below)

    // Register Repo A then Repo B so Repo B has newer lastUsedAt in workspaces.json
    assert.equal(registerWorkspace(repoA, env), true);
    const now = Date.now();
    // Ensure deterministic ordering even if Date.now() ticks are identical
    const idxFile = join(home, 'workspaces.json');
    assert.equal(registerWorkspace(repoB, env), true);
    const idxJson = JSON.parse(readFileSync(idxFile, 'utf8'));
    idxJson.workspaces = idxJson.workspaces.map((w) => ({
      ...w,
      lastUsedAt: resolve(w.root) === resolve(repoB) ? now + 5000 : now,
    }));
    writeFileSync(idxFile, JSON.stringify(idxJson, null, 2));

    // managedPageFolders keeps returning an Array<string>
    const folders = managedPageFolders(env, config, { workspaceRoot: repoA });
    assert.ok(Array.isArray(folders));
    assert.ok(folders.includes(resolve(globalPages)));
    assert.ok(folders.includes(resolve(join(repoA, '.answer-me-with-html'))));
    assert.ok(folders.includes(resolve(join(repoB, '.answer-me-with-html'))));

    // Pending feedback isolated per workspace in listManagedPages
    writeMcpState('2026-12-20-setup/01-overview', { reply: { comments: { p: 'draft-A' } } }, env, { filePath: fileA, workspace: true });

    const t0 = new Date(now - 20_000);
    const t1 = new Date(now - 10_000);
    const t2 = new Date(now);
    utimesSync(globalFile, t0, t0);
    utimesSync(fileA, t1, t1);
    utimesSync(fileB, t2, t2);

    const listed = listManagedPages(env, config, 50, { workspaceRoot: repoA });
    assert.equal(listed.length, 3);
    assert.deepEqual(listed.map((p) => p.filePath), [resolve(fileB), resolve(fileA), resolve(globalFile)]);
    assert.equal(listed[0].pageId, '2026-12-20-setup/01-overview');
    assert.equal(listed[0].session, '2026-12-20-setup');
    assert.equal(listed[0].workspaceRoot, resolve(repoB));
    assert.equal(listed[0].workspaceName, 'repo-beta');
    assert.equal(listed[0].scope, 'workspace');
    assert.equal(listed[0].hasPendingFeedback, false);

    assert.equal(listed[1].workspaceRoot, resolve(repoA));
    assert.equal(listed[1].workspaceName, 'repo-alpha');
    assert.equal(listed[1].scope, 'workspace');
    assert.equal(listed[1].hasPendingFeedback, true);

    assert.equal(listed[2].pageId, 'global-note');
    assert.equal(listed[2].session, null);
    assert.equal(listed[2].workspaceRoot, null);
    assert.equal(listed[2].workspaceName, null);
    assert.equal(listed[2].scope, 'global');

    const wsOnly = listManagedPages(env, config, 50, { workspaceRoot: repoA, excludeGlobal: true });
    assert.equal(wsOnly.length, 2);
    assert.ok(wsOnly.every((p) => p.scope === 'workspace'));

    // Cross-repo lookup precedence:
    // 1. Active workspaceRoot (repoA) beats newer indexed repoB
    assert.deepEqual(
      findPageById('2026-12-20-setup/01-overview', env, config, { workspaceRoot: repoA }),
      { pageId: '2026-12-20-setup/01-overview', filePath: resolve(fileA), workspaceRoot: resolve(repoA) },
    );
    // 2. When workspaceRoot is null, newest-used indexed workspace (repoB) wins
    assert.deepEqual(
      findPageById('2026-12-20-setup/01-overview', env, config),
      { pageId: '2026-12-20-setup/01-overview', filePath: resolve(fileB), workspaceRoot: resolve(repoB) },
    );
    // 3. Explicit filePath overrides even when workspaceRoot is null or points elsewhere
    assert.deepEqual(
      findPageById('2026-12-20-setup/01-overview', env, config, { filePath: fileA }),
      { pageId: '2026-12-20-setup/01-overview', filePath: resolve(fileA), workspaceRoot: resolve(repoA) },
    );
    assert.deepEqual(
      findPageById('2026-12-20-setup/01-overview', env, config, { workspaceRoot: repoB, filePath: fileA }),
      { pageId: '2026-12-20-setup/01-overview', filePath: resolve(fileA), workspaceRoot: resolve(repoA) },
    );

    // resolveExplicitPage accepts 2-level workspace paths and rejects non-workspace / bad depth
    assert.deepEqual(
      resolveExplicitPage({ page: fileA }, env, config, base),
      { pageId: '2026-12-20-setup/01-overview', filePath: resolve(fileA), workspaceRoot: resolve(repoA) },
    );
    assert.ok(resolveExplicitPage({ page: join(repoA, '.answer-me-with-html', 'stray.html') }, env, config, base).error);
    assert.ok(resolveExplicitPage({ page: join(sessionA, 'nested', 'deep.html') }, env, config, base).error);

    const outsidePlain = join(base, 'not-managed.html');
    writeFileSync(outsidePlain, '<html></html>');
    assert.ok(resolveExplicitPage({ page: outsidePlain }, env, config, base).error);
  } finally {
    cleanupHome(base);
  }
});

test('mcp-state workspace lookup: skips and rejects symlinked session dirs and .html files', {
  skip: (canDirLink || canFileLink) ? false : 'cannot create directory links/symlinks in this environment',
}, () => {
  const base = makeHome();
  try {
    const home = join(base, 'am-home');
    const env = makeIsolatedEnv(home);
    const config = { values: {} };
    const repo = join(base, 'repo-symlinks');
    const session = join(repo, '.answer-me-with-html', '2026-12-20-setup');
    mkdirSync(session, { recursive: true });
    assert.equal(ensureWorkspacePagesDir(repo, env).ok, true);
    const realFile = join(session, '01-real.html');
    writeFileSync(realFile, '<html><head><title>Real</title></head></html>');

    let linkSessionFile = null;
    let linkHtmlFile = null;
    if (canDirLink) {
      const outsideDir = join(base, 'outside-dir');
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(join(outsideDir, '01-linked-dir.html'), '<html><head><title>Linked Dir</title></head></html>');
      const linkSession = join(repo, '.answer-me-with-html', '2026-12-20-linked-dir');
      makeTestDirLink(outsideDir, linkSession);
      linkSessionFile = join(linkSession, '01-linked-dir.html');
    }
    if (canFileLink) {
      const outsideHtml = join(base, 'outside.html');
      writeFileSync(outsideHtml, '<html><head><title>Linked File</title></head></html>');
      linkHtmlFile = join(session, '02-linked-file.html');
      symlinkSync(outsideHtml, linkHtmlFile);
    }

    const listed = listManagedPages(env, config, 50, { workspaceRoot: repo, excludeGlobal: true });
    assert.deepEqual(listed.map((p) => p.filePath), [resolve(realFile)]);

    if (linkSessionFile) {
      assert.equal(findPageById('2026-12-20-linked-dir/01-linked-dir', env, config, { workspaceRoot: repo }), null);
      assert.ok(resolveExplicitPage({ page: linkSessionFile }, env, config, base, { workspaceRoot: repo }).error);
    }
    if (linkHtmlFile) {
      assert.equal(findPageById('2026-12-20-setup/02-linked-file', env, config, { workspaceRoot: repo }), null);
      assert.ok(resolveExplicitPage({ page: linkHtmlFile }, env, config, base, { workspaceRoot: repo }).error);
    }
  } finally {
    cleanupHome(base);
  }
});

test('workspace mode: multi-turn session grouping, explicit session switching, and cross-server untitled disambiguation', async () => {
  const base = makeHome();
  try {
    const home = join(base, 'am-home');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'config.json'), JSON.stringify({ storage: 'workspace' }));
    const env = makeIsolatedEnv(home);
    const repo = join(base, 'repo-session');
    mkdirSync(join(repo, '.git'), { recursive: true });

    const today = sessionDateStamp();
    const chineseDraft = `---\ntitle: 架构设计评审\nstyle: off\n---\n\n## 核心模块\n\n使用本地项目目录保存页面。\n`;

    const pair = await connectPair({ home, env, cwd: repo });
    try {
      const instructions = pair.client.getInstructions();
      assert.match(instructions, /\bsession\b/);
      assert.match(instructions, /\bfile\b/);
      assert.match(instructions, /\bproject_dir\b/);

      // 1st call: explicit session + file with Chinese draft
      const r1 = await pair.client.callTool({
        name: 'am_render',
        arguments: { draft: chineseDraft, session: 'dsh-broker', file: 'architecture' },
      });
      assert.equal(r1.isError, undefined, r1.content?.map((c) => c.text).join('\n'));
      const sc1 = r1.structuredContent;
      const expectedDir1 = join(repo, '.answer-me-with-html', `${today}-dsh-broker`);
      assert.equal(sc1.filePath, resolve(expectedDir1, '01-architecture.html'));
      assert.equal(sc1.pageId, `${today}-dsh-broker/01-architecture`);
      assert.equal(sc1.session, `${today}-dsh-broker`);
      assert.equal(sc1.workspaceRoot, resolve(repo));
      assert.equal(sc1.workspaceName, 'repo-session');
      assert.equal(sc1.scope, 'workspace');
      assert.ok(existsSync(sc1.filePath));
      assert.equal(readFileSync(join(repo, '.answer-me-with-html', '.gitignore'), 'utf8'), '*\n');
      assert.equal(pair.broker.registered[0].workspaceRoot, resolve(repo));

      // Verify repo registered in workspaces.json
      const wsIndex = JSON.parse(readFileSync(join(home, 'workspaces.json'), 'utf8'));
      assert.ok(wsIndex.workspaces.some((w) => resolve(w.root) === resolve(repo)));

      // 2nd call: same explicit session -> 02-verify.html
      const r2 = await pair.client.callTool({
        name: 'am_render',
        arguments: { draft: chineseDraft, session: 'dsh-broker', file: 'verify' },
      });
      assert.equal(r2.isError, undefined);
      assert.equal(r2.structuredContent.filePath, resolve(expectedDir1, '02-verify.html'));
      assert.equal(r2.structuredContent.pageId, `${today}-dsh-broker/02-verify`);

      // 3rd call: omit session -> reuses boundSessionByWorkspace -> 03-summary.html
      const r3 = await pair.client.callTool({
        name: 'am_render',
        arguments: { draft: chineseDraft, file: 'summary' },
      });
      assert.equal(r3.isError, undefined);
      assert.equal(r3.structuredContent.filePath, resolve(expectedDir1, '03-summary.html'));
      assert.equal(r3.structuredContent.pageId, `${today}-dsh-broker/03-summary`);

      // 4th call: switch explicit session -> new topic folder 01-start.html
      const r4 = await pair.client.callTool({
        name: 'am_render',
        arguments: { draft: chineseDraft, session: 'new-topic', file: 'start' },
      });
      assert.equal(r4.isError, undefined);
      const expectedDir2 = join(repo, '.answer-me-with-html', `${today}-new-topic`);
      assert.equal(r4.structuredContent.filePath, resolve(expectedDir2, '01-start.html'));
      assert.equal(r4.structuredContent.pageId, `${today}-new-topic/01-start`);

      // 5th call: omit session -> stays in new-topic (02-follow-up.html)
      const r5 = await pair.client.callTool({
        name: 'am_render',
        arguments: { draft: chineseDraft, file: 'follow-up' },
      });
      assert.equal(r5.isError, undefined);
      assert.equal(r5.structuredContent.filePath, resolve(expectedDir2, '02-follow-up.html'));
      assert.equal(r5.structuredContent.pageId, `${today}-new-topic/02-follow-up`);
    } finally {
      await pair.close();
    }

    // Untitled / non-ASCII-only drafts without session across two separate createMcpServer instances
    const repoUntitled = join(base, 'repo-untitled');
    mkdirSync(join(repoUntitled, '.git'), { recursive: true });
    const untitledCnDraft = `---\nstyle: off\n---\n\n## 中文节\n\n纯中文无英文标题。\n`;

    const pairA = await connectPair({ home, env, cwd: repoUntitled });
    try {
      const a1 = await pairA.client.callTool({ name: 'am_render', arguments: { draft: untitledCnDraft } });
      assert.equal(a1.isError, undefined);
      assert.equal(a1.structuredContent.pageId, `${today}-session/01-page`);
      const a2 = await pairA.client.callTool({ name: 'am_render', arguments: { draft: untitledCnDraft } });
      assert.equal(a2.structuredContent.pageId, `${today}-session/02-page`);
    } finally {
      await pairA.close();
    }

    const pairB = await connectPair({ home, env, cwd: repoUntitled });
    try {
      const b1 = await pairB.client.callTool({ name: 'am_render', arguments: { draft: untitledCnDraft } });
      assert.equal(b1.isError, undefined);
      assert.equal(b1.structuredContent.pageId, `${today}-session-2/01-page`);
    } finally {
      await pairB.close();
    }
  } finally {
    cleanupHome(base);
  }
});

test('workspace mode: scoped args.replace overwrites in place, preserves broker URL & mcp-state, and supports .html suffix', async () => {
  const base = makeHome();
  try {
    const home = join(base, 'am-home');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'config.json'), JSON.stringify({ storage: 'workspace' }));
    const env = makeIsolatedEnv(home, { CI: '', AM_NO_OPEN: '1' });
    const repo = join(base, 'repo-replace');
    mkdirSync(join(repo, '.git'), { recursive: true });

    const pair = await connectPair({ home, env, cwd: repo, uiCap: false, useRealBroker: true });
    try {
      const initialDraft = `---\ntitle: Initial Architecture\nstyle: off\n---\n\n## Option A\n\nVersion one.\n`;
      const rendered = await pair.client.callTool({
        name: 'am_render',
        arguments: { draft: initialDraft, session: 'dsh-broker', file: 'architecture' },
      });
      assert.equal(rendered.isError, undefined);
      const { pageId, filePath, brokerUrl } = rendered.structuredContent;
      assert.match(pageId, /^\d{4}-\d{2}-\d{2}-dsh-broker\/01-architecture$/);

      // Save comment via am_app_save_state AND stamp version via Broker PUT /r/
      const saved = await pair.client.callTool({
        name: 'am_app_save_state',
        arguments: {
          pageId,
          filePath,
          patch: { reply: { comments: { 'option-a': 'Keep rollback note' } } },
        },
      });
      assert.equal(saved.isError, undefined);

      const stateUrl = brokerUrl.replace('/p/', '/r/');
      const putRes = await httpReq(stateUrl, {
        method: 'PUT',
        headers: { Origin: 'null', 'Sec-Fetch-Dest': 'empty' },
        body: { remark: [{ key: 'rk-ws', kind: 'question', note: 'Verify in-place' }] },
      });
      assert.equal(putRes.status, 204);

      // Replace by scoped page_id without .html (passing ignored new file name)
      const updatedDraft = `---\ntitle: Updated Architecture\nstyle: off\n---\n\n## Option A\n\nVersion two replaced.\n`;
      const rep1 = await pair.client.callTool({
        name: 'am_render',
        arguments: { replace: pageId, draft: updatedDraft, file: 'ignored-new-name' },
      });
      assert.equal(rep1.isError, undefined, rep1.content?.map((c) => c.text).join('\n'));
      assert.equal(rep1.structuredContent.pageId, pageId);
      assert.equal(rep1.structuredContent.filePath, filePath);
      assert.equal(rep1.structuredContent.brokerUrl, brokerUrl);
      assert.equal(existsSync(join(dirname(filePath), '02-ignored-new-name.html')), false);
      assert.ok(readFileSync(filePath, 'utf8').includes('Version two replaced.'));
      assert.equal(rep1.structuredContent.state.reply.comments['option-a'], 'Keep rollback note');
      assert.equal(rep1.structuredContent.state.remark[0].note, 'Verify in-place');

      // Broker GET /p/ still restores state because version was refreshed
      const fetched1 = await httpReq(brokerUrl, { headers: { 'Sec-Fetch-Dest': 'document' } });
      assert.equal(fetched1.status, 200);
      assert.equal(decodeStateAttr(fetched1.text).reply.comments['option-a'], 'Keep rollback note');

      // Replace by scoped page_id WITH .html suffix
      const updatedDraft3 = `---\ntitle: Updated Architecture 3\nstyle: off\n---\n\n## Option A\n\nVersion three via .html replace.\n`;
      const rep2 = await pair.client.callTool({
        name: 'am_render',
        arguments: { replace: `${pageId}.html`, draft: updatedDraft3 },
      });
      assert.equal(rep2.isError, undefined, rep2.content?.map((c) => c.text).join('\n'));
      assert.equal(rep2.structuredContent.pageId, pageId);
      assert.equal(rep2.structuredContent.filePath, filePath);
      assert.ok(readFileSync(filePath, 'utf8').includes('Version three via .html replace.'));
      assert.equal(rep2.structuredContent.state.reply.comments['option-a'], 'Keep rollback note');

      // Replace by explicit relative/OS file path routes as { page }
      const updatedDraft4 = `---\ntitle: Updated Architecture 4\nstyle: off\n---\n\n## Option A\n\nVersion four via path replace.\n`;
      const rep3 = await pair.client.callTool({
        name: 'am_render',
        arguments: { replace: filePath, draft: updatedDraft4 },
      });
      assert.equal(rep3.isError, undefined);
      assert.equal(rep3.structuredContent.filePath, filePath);
      assert.ok(readFileSync(filePath, 'utf8').includes('Version four via path replace.'));

      // Missing non-.html replace stays page_id error
      const missingRep = await pair.client.callTool({
        name: 'am_render',
        arguments: { replace: '2026-12-20-dsh-broker/99-missing', draft: updatedDraft4 },
      });
      assert.equal(missingRep.isError, true);
      assert.match(missingRep.content[0].text, /page_id/);
    } finally {
      await pair.close();
      await waitForBrokerCleanup(home);
    }
  } finally {
    cleanupHome(base);
  }
});

test('workspace mode: external cwd with project_dir, codeDir resolution, and fresh server lookup via workspaces.json', async () => {
  const base = makeHome();
  try {
    const home = join(base, 'am-home');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'config.json'), JSON.stringify({ storage: 'workspace' }));
    const env = makeIsolatedEnv(home);
    const outsideDir = join(base, 'outside-cwd');
    const repo = join(base, 'repo-external');
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src', 'demo.js'), 'export const magicToken = 777;\n');

    const codeDraft = `---\ntitle: External Project\nstyle: off\n---\n\n## Intro\n\nInspect \`src/demo.js:1\`.\n\n\`\`\`js src=src/demo.js\n\`\`\`\n`;

    let pageId;
    let filePath;
    const pair1 = await connectPair({ home, env, cwd: outsideDir });
    try {
      const rendered = await pair1.client.callTool({
        name: 'am_render',
        arguments: { draft: codeDraft, project_dir: repo, session: 'ext-spawn', file: 'code-check' },
      });
      assert.equal(rendered.isError, undefined, rendered.content?.map((c) => c.text).join('\n'));
      pageId = rendered.structuredContent.pageId;
      filePath = rendered.structuredContent.filePath;
      assert.ok(filePath.startsWith(resolve(repo, '.answer-me-with-html')));
      assert.ok(rendered.structuredContent.html.includes('export const magicToken = 777;'));
      assert.doesNotMatch(rendered.content[0].text, /refs \d+ warning/);
      assert.equal(pair1.broker.registered[0].workspaceRoot, resolve(repo));
    } finally {
      await pair1.close();
    }

    // Fresh MCP server spawned outside repo without project_dir resolves page via workspaces.json
    const stubBroker = makeStubBroker({
      async waitForReply({ pageId: waitedId }) {
        return {
          status: 'received',
          items: [{ messageId: 'm-ws', pageId: waitedId, markdown: '# Re: External\n\nApproved.' }],
        };
      },
    });
    const pair2 = await connectPair({ home, env, cwd: outsideDir, brokerClient: stubBroker });
    try {
      const listed = await pair2.client.callTool({ name: 'am_list_pages', arguments: {} });
      assert.equal(listed.isError, undefined);
      assert.equal(listed.structuredContent.pages.length, 1);
      assert.equal(listed.structuredContent.pages[0].pageId, pageId);
      assert.equal(listed.structuredContent.pages[0].workspaceRoot, resolve(repo));
      assert.equal(listed.structuredContent.pages[0].workspaceName, 'repo-external');

      const got = await pair2.client.callTool({ name: 'am_app_get_page', arguments: { pageId } });
      assert.equal(got.isError, undefined);
      assert.equal(got.structuredContent.filePath, filePath);

      const saved = await pair2.client.callTool({
        name: 'am_app_save_state',
        arguments: { pageId, patch: { reply: { comments: { intro: 'Saved after restart' } } } },
      });
      assert.equal(saved.isError, undefined);

      const patched = await pair2.client.callTool({
        name: 'am_render',
        arguments: { page_id: pageId, panel: 'Intro', content: 'Patched `src/demo.js:1`\n\n```js src=src/demo.js\n```' },
      });
      assert.equal(patched.isError, undefined);
      assert.ok(patched.structuredContent.html.includes('export const magicToken = 777;'));
      assert.doesNotMatch(patched.content[0].text, /refs \d+ warning/);
      assert.equal(patched.structuredContent.state.reply.comments.intro, 'Saved after restart');
      assert.equal(stubBroker.registered.at(-1).workspaceRoot, resolve(repo));

      const waited = await pair2.client.callTool({ name: 'am_wait_reply', arguments: { page_id: pageId } });
      assert.equal(waited.isError, undefined);
      assert.equal(waited.structuredContent.status, 'received');

      // am_list_pages({ project_dir }) includes unindexed workspace pages
      const unindexedRepo = join(base, 'repo-unindexed');
      const unindexedSession = join(unindexedRepo, '.answer-me-with-html', '2026-12-20-manual');
      mkdirSync(join(unindexedRepo, '.git'), { recursive: true });
      mkdirSync(unindexedSession, { recursive: true });
      const manualFile = join(unindexedSession, '01-manual.html');
      writeFileSync(manualFile, '<!doctype html><html><head><title>Manual WS Page</title></head><body>Hi</body></html>');
      const listedWithProject = await pair2.client.callTool({
        name: 'am_list_pages',
        arguments: { project_dir: unindexedRepo },
      });
      assert.equal(listedWithProject.isError, undefined);
      assert.ok(listedWithProject.structuredContent.pages.some((p) => p.filePath === resolve(manualFile)));

      // draft_path inside a repo auto-detects workspaceRoot even when cwd is outside and project_dir is omitted
      const draftFile = join(unindexedRepo, 'docs', 'spec.md');
      mkdirSync(dirname(draftFile), { recursive: true });
      writeFileSync(draftFile, '---\ntitle: Draft Path Spec\nstyle: off\n---\n\n## Intro\n\nAuto-detected.\n');
      const fromDraftPath = await pair2.client.callTool({
        name: 'am_render',
        arguments: { draft_path: draftFile, session: 'draft-detect', file: 'spec' },
      });
      assert.equal(fromDraftPath.isError, undefined);
      assert.equal(fromDraftPath.structuredContent.workspaceRoot, resolve(unindexedRepo));
      assert.ok(fromDraftPath.structuredContent.filePath.startsWith(resolve(unindexedRepo, '.answer-me-with-html')));
    } finally {
      await pair2.close();
    }
  } finally {
    cleanupHome(base);
  }
});

test('workspace mode: MCP roots detection caches listRoots and falls back gracefully on error or timeout', async () => {
  const base = makeHome();
  try {
    const home = join(base, 'am-home');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'config.json'), JSON.stringify({ storage: 'workspace' }));
    const env = makeIsolatedEnv(home);
    const outsideDir = join(base, 'outside-roots');
    const repo = join(base, 'repo-roots');
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src', 'demo.js'), 'export const rootHit = true;\n');

    // 1. Valid MCP roots response resolves workspaceRoot & codeDir, cached across renders
    let rootsCalls = 0;
    const rootsPair = await connectPair({
      home,
      env,
      cwd: outsideDir,
      capabilities: { roots: {} },
      setupClient: (client) => {
        client.setRequestHandler(ListRootsRequestSchema, async () => {
          rootsCalls += 1;
          return { roots: [{ uri: pathToFileURL(repo).href, name: 'repo-roots' }] };
        });
      },
    });
    try {
      const draft = `---\ntitle: Roots Code\nstyle: off\n---\n\n## Code\n\n\`\`\`js src=src/demo.js\n\`\`\`\n`;
      const r1 = await rootsPair.client.callTool({ name: 'am_render', arguments: { draft, session: 'roots', file: 'first' } });
      assert.equal(r1.isError, undefined);
      assert.ok(r1.structuredContent.filePath.startsWith(resolve(repo, '.answer-me-with-html')));
      assert.ok(r1.structuredContent.html.includes('export const rootHit = true;'));
      const r2 = await rootsPair.client.callTool({ name: 'am_render', arguments: { draft, file: 'second' } });
      assert.equal(r2.isError, undefined);
      assert.equal(rootsCalls, 1);
    } finally {
      await rootsPair.close();
    }

    // 2. Rejected listRoots falls back cleanly to global pages/
    const errPair = await connectPair({
      home,
      env,
      cwd: outsideDir,
      capabilities: { roots: {} },
      setupClient: (client) => {
        client.setRequestHandler(ListRootsRequestSchema, async () => {
          throw new Error('roots_unavailable');
        });
      },
    });
    try {
      const r = await errPair.client.callTool({ name: 'am_render', arguments: { draft: VALID_DRAFT } });
      assert.equal(r.isError, undefined);
      assert.ok(r.structuredContent.filePath.startsWith(join(home, 'pages')));
      assert.equal(r.structuredContent.scope, 'global');
    } finally {
      await errPair.close();
    }

    // 3. Hung listRoots (>500ms) times out gracefully and falls back to global pages/
    let releaseHang;
    const hangPair = await connectPair({
      home,
      env,
      cwd: outsideDir,
      capabilities: { roots: {} },
      setupClient: (client) => {
        client.setRequestHandler(ListRootsRequestSchema, () => new Promise((res) => { releaseHang = res; }));
      },
    });
    try {
      const started = Date.now();
      const r = await hangPair.client.callTool({ name: 'am_render', arguments: { draft: VALID_DRAFT } });
      const elapsed = Date.now() - started;
      assert.equal(r.isError, undefined);
      assert.ok(r.structuredContent.filePath.startsWith(join(home, 'pages')));
      assert.ok(elapsed < 3000, `expected quick timeout fallback, took ${elapsed}ms`);
    } finally {
      releaseHang?.({ roots: [] });
      await hangPair.close();
    }
  } finally {
    cleanupHome(base);
  }
});

test('workspace mode: cross-repo duplicate pageId disambiguation via filePath and global storage toggle', async () => {
  const base = makeHome();
  try {
    const home = join(base, 'am-home');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'config.json'), JSON.stringify({ storage: 'workspace' }));
    const env = makeIsolatedEnv(home);
    const outsideDir = join(base, 'outside-multi');
    const repoA = join(base, 'RepoA');
    const repoB = join(base, 'RepoB');
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(join(repoA, '.git'), { recursive: true });
    mkdirSync(join(repoB, '.git'), { recursive: true });

    const pair = await connectPair({ home, env, cwd: outsideDir });
    let pageId;
    let fileA;
    let fileB;
    try {
      const draftA = `---\ntitle: Repo A Setup\nstyle: off\n---\n\n## Intro\n\nAlpha repo.\n`;
      const draftB = `---\ntitle: Repo B Setup\nstyle: off\n---\n\n## Intro\n\nBeta repo.\n`;
      const resA = await pair.client.callTool({
        name: 'am_render',
        arguments: { draft: draftA, project_dir: repoA, session: 'setup', file: 'overview' },
      });
      const resB = await pair.client.callTool({
        name: 'am_render',
        arguments: { draft: draftB, project_dir: repoB, session: 'setup', file: 'overview' },
      });
      assert.equal(resA.isError, undefined);
      assert.equal(resB.isError, undefined);
      pageId = resA.structuredContent.pageId;
      assert.equal(resB.structuredContent.pageId, pageId);
      fileA = resA.structuredContent.filePath;
      fileB = resB.structuredContent.filePath;
      assert.notEqual(fileA, fileB);

      // Save state specifically for Repo A via filePath even though Repo B was rendered more recently
      const saveA = await pair.client.callTool({
        name: 'am_app_save_state',
        arguments: {
          pageId,
          filePath: fileA,
          patch: { reply: { comments: { A: 'Repo A note' } } },
        },
      });
      assert.equal(saveA.isError, undefined);

      const getA = await pair.client.callTool({ name: 'am_app_get_page', arguments: { pageId, filePath: fileA } });
      const getB = await pair.client.callTool({ name: 'am_app_get_page', arguments: { pageId, filePath: fileB } });
      assert.equal(getA.structuredContent.state.reply.comments.A, 'Repo A note');
      assert.equal(getA.structuredContent.workspaceRoot, resolve(repoA));
      assert.deepEqual(getB.structuredContent.state, {});
      assert.equal(getB.structuredContent.workspaceRoot, resolve(repoB));

      // am_app_open_browser passes filePath-disambiguated workspaceRoot to broker.registerPage
      const openA = await pair.client.callTool({
        name: 'am_app_open_browser',
        arguments: { pageId, filePath: fileA },
      });
      assert.equal(openA.isError, undefined);
      assert.equal(pair.broker.registered.at(-1).filePath, fileA);
      assert.equal(pair.broker.registered.at(-1).workspaceRoot, resolve(repoA));

      // am_list_pages shows both with distinct workspaceName labels
      const listed = await pair.client.callTool({ name: 'am_list_pages', arguments: {} });
      const names = listed.structuredContent.pages.map((p) => p.workspaceName);
      assert.ok(names.includes('RepoA'));
      assert.ok(names.includes('RepoB'));
      const listText = listed.content[0].text;
      assert.match(listText, /RepoA/);
      assert.match(listText, /RepoB/);
    } finally {
      await pair.close();
    }

    // Switching storage: 'global' writes flat pages inside a git repo while workspace pages stay readable
    writeFileSync(join(home, 'config.json'), JSON.stringify({ storage: 'global' }));
    const globalPair = await connectPair({ home, env, cwd: repoA });
    try {
      const globalRender = await globalPair.client.callTool({ name: 'am_render', arguments: { draft: VALID_DRAFT } });
      assert.equal(globalRender.isError, undefined);
      assert.ok(globalRender.structuredContent.filePath.startsWith(join(home, 'pages')));
      assert.equal(globalRender.structuredContent.scope, 'global');

      const listed = await globalPair.client.callTool({ name: 'am_list_pages', arguments: {} });
      assert.ok(listed.structuredContent.pages.some((p) => p.filePath === fileA));
      assert.ok(listed.structuredContent.pages.some((p) => p.filePath === globalRender.structuredContent.filePath));

      const oldWsPage = await globalPair.client.callTool({ name: 'am_app_get_page', arguments: { pageId, filePath: fileA } });
      assert.equal(oldWsPage.isError, undefined);
      assert.ok(oldWsPage.structuredContent.html.includes('Alpha repo.'));
    } finally {
      await globalPair.close();
    }
  } finally {
    cleanupHome(base);
  }
});

test('workspace mode: listRoots/list_changed race guard, session binding preservation on replace, codeDir precedence, and flat filePath extension check', async () => {
  const base = makeHome();
  try {
    const home = join(base, 'am-home');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'config.json'), JSON.stringify({ storage: 'workspace' }));
    const env = makeIsolatedEnv(home);
    const outsideDir = join(base, 'outside');
    const repoA = join(base, 'repo-a');
    const repoB = join(base, 'repo-b');
    const repoC = join(base, 'repo-c');
    for (const r of [outsideDir, repoA, repoB, repoC]) mkdirSync(r, { recursive: true });
    for (const r of [repoA, repoB, repoC]) {
      mkdirSync(join(r, '.git'), { recursive: true });
      mkdirSync(join(r, 'src'), { recursive: true });
    }
    writeFileSync(join(repoA, 'src', 'info.js'), 'export const sourceRepo = 1001;\n');
    writeFileSync(join(repoB, 'src', 'info.js'), 'export const sourceRepo = 2002;\n');
    writeFileSync(join(repoC, 'src', 'info.js'), 'export const sourceRepo = 3003;\n');

    // 1. listRoots vs notifications/roots/list_changed race guard
    let rootsCalls = 0;
    const deferred = [];
    const racePair = await connectPair({
      home,
      env,
      cwd: outsideDir,
      capabilities: { roots: { listChanged: true } },
      setupClient: (client) => {
        client.setRequestHandler(ListRootsRequestSchema, () => new Promise((resolveRoot) => {
          rootsCalls += 1;
          deferred.push(resolveRoot);
        }));
      },
    });
    try {
      const p1 = racePair.client.callTool({
        name: 'am_render',
        arguments: { draft: VALID_DRAFT, session: 'race-one', file: 'first' },
      });
      while (deferred.length < 1) await new Promise((r) => setTimeout(r, 10));

      // Invalidate roots while flight #1 is still pending, resolve #1 BEFORE flight #2 starts -> must NOT cache repoA
      await racePair.client.notification({ method: 'notifications/roots/list_changed' });
      await racePair.client.listTools(); // barrier ensures server processed list_changed
      deferred[0]({ roots: [{ uri: pathToFileURL(repoA).href }] });
      await p1;

      // Next render starts flight #2 (must not have cached stale repoA)
      const p2 = racePair.client.callTool({
        name: 'am_render',
        arguments: { draft: VALID_DRAFT, session: 'race-two', file: 'second' },
      });
      while (deferred.length < 2) await new Promise((r) => setTimeout(r, 10));

      // Invalidate again while flight #2 is pending and start flight #3 concurrently
      await racePair.client.notification({ method: 'notifications/roots/list_changed' });
      await racePair.client.listTools();
      const p3 = racePair.client.callTool({
        name: 'am_render',
        arguments: { draft: VALID_DRAFT, session: 'race-three', file: 'third' },
      });
      while (deferred.length < 3) await new Promise((r) => setTimeout(r, 10));

      // Resolve stale flight #2 while flight #3 is still in flight; must NOT clear mcpRootsInFlight or cache repoA
      deferred[1]({ roots: [{ uri: pathToFileURL(repoA).href }] });
      await p2;

      const p3b = racePair.client.callTool({
        name: 'am_render',
        arguments: { draft: VALID_DRAFT, session: 'race-three', file: 'third-b' },
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(rootsCalls, 3, 'flight #2 finally must not clear flight #3 in-flight promise');

      deferred[2]({ roots: [{ uri: pathToFileURL(repoB).href }] });
      const [r3, r3b] = await Promise.all([p3, p3b]);
      assert.equal(r3.structuredContent.workspaceRoot, resolve(repoB));
      assert.equal(r3b.structuredContent.workspaceRoot, resolve(repoB));

      // Next render uses cached repoB (still 3 listRoots calls)
      const r4 = await racePair.client.callTool({
        name: 'am_render',
        arguments: { draft: VALID_DRAFT, file: 'fourth' },
      });
      assert.equal(r4.structuredContent.workspaceRoot, resolve(repoB));
      assert.equal(rootsCalls, 3);
    } finally {
      await racePair.close();
    }

    // 2. Replacing older session does not hijack boundSessionByWorkspace, codeDir precedence, and backslash replace + whitespace file/session
    const today = sessionDateStamp();
    const pair = await connectPair({ home, env, cwd: repoA });
    try {
      // Seed older session in repoA and repoB page
      const oldSessDir = join(repoA, '.answer-me-with-html', '2026-12-19-old-topic');
      mkdirSync(oldSessDir, { recursive: true });
      const oldPage = join(oldSessDir, '01-old.html');
      writeFileSync(oldPage, '<!doctype html><html><head><title>Old</title></head><body>Old</body></html>');

      const cur1 = await pair.client.callTool({
        name: 'am_render',
        arguments: { draft: VALID_DRAFT, session: 'current-topic', file: 'first' },
      });
      assert.equal(cur1.structuredContent.session, `${today}-current-topic`);

      // Replace older session page via backslash scoped ID
      const repOld = await pair.client.callTool({
        name: 'am_render',
        arguments: { replace: '2026-12-19-old-topic\\01-old', draft: VALID_DRAFT },
      });
      assert.equal(repOld.isError, undefined);
      assert.equal(repOld.structuredContent.filePath, resolve(oldPage));

      // Omitting session must stay bound to current-topic, not 2026-12-19-old-topic
      const cur2 = await pair.client.callTool({
        name: 'am_render',
        arguments: { draft: VALID_DRAFT, file: 'second' },
      });
      assert.equal(cur2.structuredContent.session, `${today}-current-topic`);
      assert.equal(
        cur2.structuredContent.filePath,
        resolve(repoA, '.answer-me-with-html', `${today}-current-topic`, '02-second.html'),
      );

      // Whitespace session/file do not override frontmatter session:/file:
      const fmDraft = `---\ntitle: Ignored\nsession: fm-sess\nfile: fm-file\nstyle: off\n---\n\n## A\n\nBody.\n`;
      const fmRes = await pair.client.callTool({
        name: 'am_render',
        arguments: { draft: fmDraft, session: '   ', file: '   ' },
      });
      assert.equal(fmRes.isError, undefined);
      assert.equal(fmRes.structuredContent.pageId, `${today}-fm-sess/01-fm-file`);

      // Create page in repoB, then replace it from cwd=repoA without project_dir -> codeDir resolves to repoB
      const bPageRes = await pair.client.callTool({
        name: 'am_render',
        arguments: {
          draft: '---\ntitle: B Code\nstyle: off\n---\n\n## Code\n\n```js src=src/info.js\n```\n',
          project_dir: repoB,
          session: 'b-code',
          file: 'info',
        },
      });
      assert.ok(bPageRes.structuredContent.html.includes('sourceRepo = 2002'));
      const repFromA = await pair.client.callTool({
        name: 'am_render',
        arguments: {
          replace: bPageRes.structuredContent.filePath,
          draft: '---\ntitle: B Code\nstyle: off\n---\n\n## Code\n\n```js src=src/info.js\n```\n',
        },
      });
      assert.ok(repFromA.structuredContent.html.includes('sourceRepo = 2002'));

      // Explicit project_dir overrides replacedWs.workspaceRoot for codeDir
      const repWithExplicitC = await pair.client.callTool({
        name: 'am_render',
        arguments: {
          replace: bPageRes.structuredContent.filePath,
          project_dir: repoC,
          draft: '---\ntitle: C Override\nstyle: off\n---\n\n## Code\n\n```js src=src/info.js\n```\n',
        },
      });
      assert.ok(repWithExplicitC.structuredContent.html.includes('sourceRepo = 3003'));
    } finally {
      await pair.close();
    }

    // 3. findPageById flat filePath override rejects non-.html and .html files
    const flatPages = join(home, 'pages');
    mkdirSync(flatPages, { recursive: true });
    writeFileSync(join(flatPages, 'plain'), 'not html');
    writeFileSync(join(flatPages, '.html'), 'dot html');
    assert.equal(findPageById('plain', env, { values: {} }, { filePath: join(flatPages, 'plain') }), null);
    assert.equal(findPageById('.html', env, { values: {} }, { filePath: join(flatPages, '.html') }), null);
  } finally {
    cleanupHome(base);
  }
});

test('workspace mode: am_app_* skips listRoots when filePath is given, and invalid project_dir or blocked .answer-me-with-html falls back with ! notice', async () => {
  const base = makeHome();
  try {
    const home = join(base, 'am-home');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'config.json'), JSON.stringify({ storage: 'workspace' }));
    const env = makeIsolatedEnv(home);
    const outsideDir = join(base, 'outside-app');
    const repo = join(base, 'repo-app');
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(join(repo, '.git'), { recursive: true });

    let rootsCalls = 0;
    const pair = await connectPair({
      home,
      env,
      cwd: outsideDir,
      capabilities: { roots: {} },
      setupClient: (client) => {
        client.setRequestHandler(ListRootsRequestSchema, async () => {
          rootsCalls += 1;
          return { roots: [] };
        });
      },
    });
    try {
      const rendered = await pair.client.callTool({
        name: 'am_render',
        arguments: { draft: VALID_DRAFT, project_dir: repo, session: 'app-check', file: 'one' },
      });
      assert.equal(rendered.isError, undefined);
      assert.equal(rootsCalls, 0);
      const { pageId, filePath } = rendered.structuredContent;

      // am_app_get_page, am_app_save_state, am_app_open_browser with filePath must NOT trigger listRoots
      const got = await pair.client.callTool({ name: 'am_app_get_page', arguments: { pageId, filePath } });
      assert.equal(got.isError, undefined);
      const saved = await pair.client.callTool({
        name: 'am_app_save_state',
        arguments: { pageId, filePath, patch: { reply: { comments: { A: 'ok' } } } },
      });
      assert.equal(saved.isError, undefined);
      const opened = await pair.client.callTool({ name: 'am_app_open_browser', arguments: { pageId, filePath } });
      assert.equal(opened.isError, undefined);
      assert.equal(rootsCalls, 0, 'am_app_* with filePath must skip listRoots');

      // Invalid / missing and excluded project_dir emit non-fatal ! diagnostic warning and fall back to global pages/
      for (const badProject of [join(base, 'missing-project'), homedir()]) {
        const res = await pair.client.callTool({
          name: 'am_render',
          arguments: { draft: VALID_DRAFT, project_dir: badProject },
        });
        assert.equal(res.isError, undefined);
        assert.equal(res.structuredContent.scope, 'global');
        assert.ok(res.structuredContent.filePath.startsWith(join(home, 'pages')));
        const text = res.content.map((c) => c.text).join('\n');
        assert.match(text, /^! Workspace .+ is missing, symlinked, or excluded; using global pages folder\./m);
      }

      // Blocked session path inside .answer-me-with-html falls back to global pages/ with ! notice
      const blockedRepo = join(base, 'repo-blocked');
      mkdirSync(join(blockedRepo, '.git'), { recursive: true });
      ensureWorkspacePagesDir(blockedRepo, env);
      const today = sessionDateStamp();
      writeFileSync(join(blockedRepo, '.answer-me-with-html', `${today}-blocked-sess`), 'blocking regular file');
      const blockedRes = await pair.client.callTool({
        name: 'am_render',
        arguments: { draft: VALID_DRAFT, project_dir: blockedRepo, session: 'blocked-sess' },
      });
      assert.equal(blockedRes.isError, undefined);
      assert.equal(blockedRes.structuredContent.scope, 'global');
      assert.ok(blockedRes.structuredContent.filePath.startsWith(join(home, 'pages')));
      assert.match(blockedRes.content.map((c) => c.text).join('\n'), /^! Workspace pages folder unavailable .*falling back to global pages folder\./m);

      // POSIX read-only .answer-me-with-html fallback check
      if (process.platform !== 'win32' && process.getuid?.() !== 0) {
        const roRepo = join(base, 'repo-ro');
        mkdirSync(join(roRepo, '.git'), { recursive: true });
        const ensured = ensureWorkspacePagesDir(roRepo, env);
        assert.equal(ensured.ok, true);
        chmodSync(ensured.workspacePagesRoot, 0o500);
        try {
          const roRes = await pair.client.callTool({
            name: 'am_render',
            arguments: { draft: VALID_DRAFT, project_dir: roRepo, session: 'ro-sess' },
          });
          assert.equal(roRes.isError, undefined);
          assert.equal(roRes.structuredContent.scope, 'global');
          assert.match(roRes.content.map((c) => c.text).join('\n'), /^! Workspace pages folder unavailable .*falling back to global pages folder\./m);
        } finally {
          chmodSync(ensured.workspacePagesRoot, 0o700);
        }
      }
    } finally {
      await pair.close();
    }
  } finally {
    cleanupHome(base);
  }
});
