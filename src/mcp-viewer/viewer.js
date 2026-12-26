import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import { createMountScope, extractPageParts, clearMountedPage } from './mount.js';
import { renderBrowserFallback } from './fallback.js';
import { runPageRuntime } from 'virtual:am-page-runtime';

const mount = document.getElementById('am-mount');
const pageStyle = document.getElementById('am-page-style');
const statusEl = document.getElementById('am-viewer-status');
const emptyEl = document.getElementById('am-viewer-empty');

let activeScope = null;
let hasMountedPage = false;
let initialPageMode = 'auto';
let userPickedMode = false;
let activeLoadToken = 0;

const app = new App({ name: 'Answer me with HTML', version: '1.0.0' }, {});

function setStatus(text) {
  if (!statusEl) return;
  statusEl.textContent = text || '';
  statusEl.hidden = !text;
}

function showHostTheme(ctx) {
  if (!ctx) return;
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (!hasMountedPage && ctx.theme) {
    applyDocumentTheme(ctx.theme);
  } else if (hasMountedPage && initialPageMode === 'auto' && !userPickedMode && ctx.theme) {
    document.documentElement.setAttribute('data-mode', ctx.theme);
    const modeSelect = mount.querySelector('select[data-am="mode"]');
    if (modeSelect) modeSelect.value = ctx.theme;
  }
}

function showEmpty(recentPages = []) {
  activeScope?.dispose();
  activeScope = null;
  clearMountedPage({ mount, styleEl: pageStyle });
  hasMountedPage = false;
  showHostTheme(app.getHostContext());
  emptyEl.hidden = false;
  emptyEl.replaceChildren();

  const heading = document.createElement('h2');
  heading.textContent = 'Answer me with HTML';
  const desc = document.createElement('p');
  desc.textContent = recentPages.length
    ? 'Select a rendered page below, or ask your agent to render a new answer.'
    : 'Ask your agent a question or request a visual explanation to render a page here.';
  emptyEl.append(heading, desc);

  if (recentPages.length) {
    const list = document.createElement('ul');
    list.className = 'am-viewer-pages';
    for (const item of recentPages) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'am-viewer-page-btn';
      const title = document.createElement('strong');
      title.textContent = item.title || item.fileName || item.pageId;
      const meta = document.createElement('span');
      meta.textContent = item.workspaceName
        ? `${item.workspaceName} · ${item.session || item.fileName || item.filePath || ''}`
        : (item.fileName || item.filePath || '');
      btn.append(title, meta);
      btn.addEventListener('click', () => openPageById(item.pageId, item.filePath));
      li.append(btn);
      list.append(li);
    }
    emptyEl.append(list);
  }
}

function mountPage(payload) {
  setStatus('');
  emptyEl.hidden = true;
  emptyEl.replaceChildren();

  activeScope?.dispose();
  activeScope = null;
  clearMountedPage({ mount, styleEl: pageStyle });

  const fileArg = payload.filePath ? { filePath: payload.filePath } : {};
  const hostCaps = app.getHostCapabilities();
  if (!hostCaps?.message) {
    hasMountedPage = false;
    document.title = payload.title || 'Answer me with HTML';
    showHostTheme(app.getHostContext());
    void renderBrowserFallback({
      doc: document,
      mount,
      payload,
      openBrowser: async (args) => {
        const res = await app.callServerTool({
          name: 'am_app_open_browser',
          arguments: { ...args, ...fileArg },
        });
        if (res?.isError) throw new Error('Failed to open browser');
        return res?.structuredContent;
      },
    });
    return;
  }

  const { rootAttrs, css, bodyNodes, title } = extractPageParts(payload.html);
  for (const [k, v] of Object.entries(rootAttrs)) {
    document.documentElement.setAttribute(k, v);
  }
  document.title = title || payload.title || 'Answer me with HTML';
  pageStyle.textContent = css;

  for (const node of bodyNodes) {
    mount.append(document.importNode(node, true));
  }

  hasMountedPage = true;
  initialPageMode = rootAttrs['data-mode'] || 'auto';
  userPickedMode = false;
  const ctx = app.getHostContext();
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (initialPageMode === 'auto' && ctx?.theme) {
    document.documentElement.setAttribute('data-mode', ctx.theme);
  }

  const restored = payload.state && typeof payload.state === 'object' ? structuredClone(payload.state) : {};
  window.__amMcp = {
    pageId: payload.pageId,
    ...fileArg,
    canSend: Boolean(hostCaps?.message),
    restored,
    sendMessage: async (text) => {
      const res = await app.sendMessage({ role: 'user', content: [{ type: 'text', text }] });
      if (res?.isError) throw new Error('Host rejected message');
    },
    saveState: async (patch) => {
      await app.callServerTool({
        name: 'am_app_save_state',
        arguments: { pageId: payload.pageId, ...fileArg, patch },
      });
    },
    openLink: async (url) => {
      await app.openLink({ url });
    },
  };

  const scope = createMountScope();
  activeScope = scope;

  const modeSelect = mount.querySelector('select[data-am="mode"]');
  modeSelect?.addEventListener('change', () => {
    userPickedMode = true;
  });

  if (hostCaps?.openLinks) {
    scope.doc.addEventListener('click', (e) => {
      const link = e.target?.closest?.('a[href]');
      if (!link) return;
      const href = link.getAttribute('href') || '';
      if (/^https?:\/\//i.test(href)) {
        e.preventDefault();
        app.openLink({ url: href }).catch(() => {});
      }
    });
  }

  const features = {
    resize: Boolean(mount.querySelector('main[data-am-resizable]')),
    table: Boolean(mount.querySelector('table[data-am-table]')),
    delta: Boolean(mount.querySelector('.am-delta-bar')),
    steps: Boolean(mount.querySelector('.am-steps')),
    diagramDesign: Boolean(mount.querySelector('.am-dd')),
    explorer: Boolean(mount.querySelector('main.am-doc.am-explorer')),
    image: Boolean(mount.querySelector('.am-md img, .am-intro img, .am-panel-body img[src]')),
    update: Boolean(mount.querySelector('[data-am="update"]')),
  };

  runPageRuntime(scope, features);
}

async function openPageById(pageId, filePath) {
  const token = ++activeLoadToken;
  setStatus('Loading page...');
  try {
    const res = await app.callServerTool({
      name: 'am_app_get_page',
      arguments: filePath ? { pageId, filePath } : { pageId },
    });
    if (token !== activeLoadToken) return;
    if (res?.isError || !res?.structuredContent?.html) {
      setStatus('Failed to load page.');
      return;
    }
    mountPage(res.structuredContent);
  } catch {
    if (token === activeLoadToken) setStatus('Failed to load page.');
  }
}

async function handleToolResult(result) {
  const token = ++activeLoadToken;
  const data = result?.structuredContent;
  if (!data) {
    setStatus('');
    return;
  }
  if (data.empty) {
    showEmpty(data.recentPages ?? []);
    setStatus('');
    return;
  }
  if (data.needsFetch && data.pageId) {
    if (!app.getHostCapabilities()?.message) {
      mountPage(data);
      return;
    }
    await openPageById(data.pageId, data.filePath);
    return;
  }
  if (data.html && token === activeLoadToken) {
    mountPage(data);
  }
}

app.ontoolinput = () => {
  setStatus('Rendering page...');
};
app.ontoolresult = (result) => {
  handleToolResult(result);
};
app.ontoolcancelled = () => {
  setStatus('');
};
app.onhostcontextchanged = (ctx) => {
  showHostTheme(ctx);
};

app.connect().then(() => {
  showHostTheme(app.getHostContext());
}).catch((err) => {
  setStatus(`Connection failed: ${err?.message || 'unknown error'}`);
});
