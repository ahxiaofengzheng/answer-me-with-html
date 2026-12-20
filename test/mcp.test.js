import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, utimesSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { EXTENSION_ID, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { createMcpServer } from '../src/mcp.js';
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

async function connectPair({ home, uiCap = true } = {}) {
  const capabilities = uiCap
    ? { extensions: { [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] } } }
    : {};
  const { server } = createMcpServer({ home, env: { ...process.env, AM_HOME: home }, cwd: ROOT });
  const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { server, client, close: async () => { await client.close(); await server.close(); } };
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
      env: { ...process.env, AM_HOME: home },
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
      rmSync(home, { recursive: true, force: true });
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
    const env = { ...process.env, AM_HOME: home };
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
