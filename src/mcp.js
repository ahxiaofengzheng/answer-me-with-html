// MCP server (universal stdio + MCP Apps) exposing answer-me-with-html rendering, broker feedback tools, state persistence, and page listing.
import { readFileSync } from 'node:fs';
import { resolve, dirname, basename } from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { RootsListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { registerAppTool, registerAppResource, getUiCapability, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { VERSION } from './assets.js';
import { getMcpViewerHtml } from './mcp-viewer/asset.js';
import { renderDoc } from './render.js';
import { loadThemes } from './themes/registry.js';
import { amHome, pagesDir, resolveStorageMode } from './config.js';
import { loadMath } from './math-load.js';
import { readPage, readPageTitle } from './page.js';
import { createBrokerClient } from './mcp-broker-client.js';
import { pageVersionForFile } from './serve-core.js';
import { resolveWorkspaceRoot, registerWorkspace, workspaceRootFromPagePath } from './workspaces.js';
import {
  loadConfig,
  nonEmptyOption,
  draftTitle,
  nameSource,
  outputPath,
  workspaceOutputPath,
  savePage,
  removeEarlier,
  hasRetryWarnings,
  shouldOpen,
  summaryLine,
  formatWarningLines,
  reportError,
  patchHtmlPage,
} from './page-io.js';
import {
  MAX_STATE_BYTES,
  normalizeForCompare,
  samePath,
  normalizePageId,
  pageIdFromFile,
  findPageById,
  resolveExplicitPage,
  readMcpState,
  writeMcpState,
  mergeState,
  hasPendingFeedback,
  listManagedPages,
} from './mcp-state.js';

export { MAX_STATE_BYTES, hasPendingFeedback };
export const VIEWER_URI = 'ui://answer-me-with-html/viewer.html';
export const LARGE_PAGE_BYTES = 512 * 1024;

const SELF_PATH = fileURLToPath(import.meta.url);
const DEFAULT_SCRIPT_PATH = SELF_PATH.endsWith('am-mcp.mjs')
  ? SELF_PATH
  : fileURLToPath(new URL('../bin/am-mcp.js', import.meta.url));
const DEFAULT_WAIT_TIMEOUT_SECONDS = 600;
const MAX_OPENED_RENDER_IDS = 200;
const MCP_ROOTS_TIMEOUT_MS = 500;

const SERVER_INSTRUCTIONS = [
  'Use am_render for rich multi-section explanations, flows, comparisons, or interactive ask decisions.',
  'For diagrams and legends, prioritize diagram-design (vendor/diagram-design/GUIDE.md) via embedded interactive HTML inside ```diagram fences (.am-dd-* classes and data-dd-* attributes; see references/diagram-design.md). Never emit <img>, static SVG-only pictures, or external standalone HTML files; reserve am DSLs for steps code-line linking, explorer, +/-/~ deltas, chart numeric tables, am video, and compact :::flow/:::state/:::tree ask previews (:::diagram is forbidden in ask previews).',
  'In workspace mode, always pass short English session (once per topic, or omit to reuse the active session) and file slugs to am_render (even when the draft is in Chinese or non-ASCII), and pass project_dir when the MCP server was launched outside the active repository.',
  'When am_render opens a browser page (returns a brokerUrl without a native inline ui/message pane), share a brief summary with the clickable brokerUrl and call am_wait_reply({ page_id }) immediately unless open: false was requested.',
  'Whenever the user says they submitted browser feedback or asks if you received their reply, call am_get_feedback immediately to drain queued items.',
  'Do not duplicate interactive ask prompts with blocking terminal question tools when using am_render.',
].join(' ');

const errorResult = (text) => ({ isError: true, content: [{ type: 'text', text }] });

function defaultOpenUrl(url) {
  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) return false;
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
      : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
    return true;
  } catch {
    return false;
  }
}

function rememberBounded(set, value, max = MAX_OPENED_RENDER_IDS) {
  if (!value) return false;
  if (set.has(value)) return true;
  set.add(value);
  while (set.size > max) {
    set.delete(set.values().next().value);
  }
  return false;
}

function isKnownMessageHost(clientInfo) {
  const name = typeof clientInfo?.name === 'string' ? clientInfo.name : '';
  return /antigravity|claude/i.test(name);
}

function formatGuidance({ uiSupported, clientInfo, brokerUrl, opened, autoOpen }) {
  if (uiSupported) {
    if (isKnownMessageHost(clientInfo)) {
      return 'Interactive viewer opened in MCP App pane. Do not repeat raw HTML in chat, and do not call blocking ask_user_question tools when interactive controls or feedback boxes are rendered in the page.';
    }
    const browserNote = autoOpen === false
      ? `review it in the browser${brokerUrl ? ` (${brokerUrl})` : ''}`
      : `the page will open in the browser${brokerUrl ? ` (${brokerUrl})` : ''}`;
    return `Interactive inline view opened${brokerUrl ? ` (${brokerUrl})` : ''}. Do not repeat raw HTML in chat, and do not call blocking ask_user_question tools when interactive controls are rendered. If the host does not show Send buttons, ${browserNote} and you can call am_wait_reply to wait for feedback.`;
  }
  if (brokerUrl && opened) {
    return `Opened in browser at ${brokerUrl}. Call am_wait_reply to wait for reader feedback, or am_get_feedback later.`;
  }
  if (brokerUrl) {
    return `Review in browser at ${brokerUrl} (not auto-opened). Call am_wait_reply after the user opens it, or am_get_feedback later.`;
  }
  return 'Open the rendered HTML file in a browser to review panels and collect feedback.';
}

function buildPageToolResult({
  verb,
  pageId,
  title,
  filePath,
  session = null,
  workspaceRoot = null,
  workspaceName = null,
  scope = 'global',
  html,
  state,
  result,
  uiSupported,
  clientInfo,
  brokerUrl,
  sessionId,
  renderId,
  opened,
  autoOpen,
  warnings = [],
}) {
  const fileName = basename(filePath);
  const needsFetch = Buffer.byteLength(html, 'utf8') > LARGE_PAGE_BYTES;
  const structuredContent = {
    pageId,
    title,
    fileName,
    filePath,
    session,
    workspaceRoot,
    workspaceName,
    scope,
    state,
    brokerUrl,
    sessionId,
    renderId,
    opened,
    autoOpen,
    ...(needsFetch ? { needsFetch: true } : { html }),
  };
  const lines = [`${verb} "${title}" (${filePath})`];
  if (result) lines.push(`  ${summaryLine(result)}`);
  for (const w of warnings) lines.push(w);
  if (result) {
    const warnLines = formatWarningLines(result).filter((l) => l.trim() !== 'STE ✓ 0 warnings');
    lines.push(...warnLines);
  }
  lines.push(formatGuidance({ uiSupported, clientInfo, brokerUrl, opened, autoOpen }));
  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    structuredContent,
  };
}

function captureCli(fn) {
  const out = [];
  const err = [];
  const val = fn({ print: (l) => out.push(l), fail: (l) => err.push(l) });
  return { val, out, err };
}

function isExplicitPathArg(raw) {
  const s = String(raw);
  return s.startsWith('/')
    || s.startsWith('~')
    || /^[A-Za-z]:/.test(s)
    || s.includes('\\')
    || s.startsWith('./')
    || s.startsWith('../')
    || s.split('/').length > 2;
}

function resolveReplaceTarget(rawReplace, env, config, cwd, workspaceRoot) {
  const opts = { workspaceRoot };
  if (isExplicitPathArg(rawReplace)) {
    const byPage = resolveExplicitPage({ page: rawReplace }, env, config, cwd, opts);
    if (!byPage?.error) return byPage;
    if (normalizePageId(rawReplace)) {
      const byId = resolveExplicitPage({ page_id: rawReplace }, env, config, cwd, opts);
      if (!byId?.error || !rawReplace.endsWith('.html')) return byId;
    }
    return byPage;
  }
  const byId = resolveExplicitPage({ page_id: rawReplace }, env, config, cwd, opts);
  if (byId && !byId.error) return byId;
  if (rawReplace.endsWith('.html')) {
    return resolveExplicitPage({ page: rawReplace }, env, config, cwd, opts);
  }
  return byId;
}

function workspaceMetaForFile(filePath, env) {
  const wsInfo = workspaceRootFromPagePath(filePath, env);
  const workspaceRoot = wsInfo?.workspaceRoot ?? null;
  return {
    wsInfo,
    session: wsInfo?.session ?? null,
    workspaceRoot,
    workspaceName: workspaceRoot ? (basename(workspaceRoot) || workspaceRoot) : null,
    scope: wsInfo ? 'workspace' : 'global',
  };
}

async function loadAndRefreshMcpState(pageId, filePath, env, { refreshVersion = false } = {}) {
  const isWorkspace = Boolean(workspaceRootFromPagePath(filePath, env));
  const stateOpts = { filePath, workspace: isWorkspace };
  let state = readMcpState(pageId, env, stateOpts);
  if (refreshVersion && Object.keys(state).length > 0) {
    const version = await pageVersionForFile(filePath);
    if (version !== null) {
      const refreshed = { ...state, version, file: basename(filePath) };
      const written = writeMcpState(pageId, refreshed, env, stateOpts);
      if (!written?.error) state = refreshed;
    }
  }
  return { state, isWorkspace };
}

export function createMcpServer({
  home,
  env = process.env,
  cwd = process.cwd(),
  version = VERSION,
  scriptPath = DEFAULT_SCRIPT_PATH,
  openUrl = defaultOpenUrl,
  brokerClient,
} = {}) {
  const activeEnv = home ? { ...env, AM_HOME: home } : env;
  const server = new McpServer(
    { name: 'answer-me-with-html', version },
    { instructions: SERVER_INSTRUCTIONS },
  );

  let activeBroker = brokerClient ?? null;
  let lastBrokerUrl = null;
  let cachedMcpRoots = null;
  let mcpRootsInFlight = null;
  let rootsEpoch = 0;
  const brokerUrlByPage = new Map();
  const openedRenderIds = new Set();
  const suppressedAutoOpenRenderIds = new Set();
  const boundSessionByWorkspace = new Map();

  server.server.setNotificationHandler(RootsListChangedNotificationSchema, () => {
    rootsEpoch += 1;
    cachedMcpRoots = null;
    mcpRootsInFlight = null;
  });

  const getMcpRoots = async () => {
    if (!server.server.getClientCapabilities()?.roots) return [];
    if (cachedMcpRoots !== null) return cachedMcpRoots;
    if (mcpRootsInFlight) return mcpRootsInFlight;
    const epoch = rootsEpoch;
    const currentFlight = (async () => {
      let timer = null;
      try {
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('listRoots_timeout')), MCP_ROOTS_TIMEOUT_MS);
          timer.unref?.();
        });
        const reqPromise = Promise.resolve().then(() => server.server.listRoots());
        reqPromise.catch(() => {});
        const res = await Promise.race([reqPromise, timeoutPromise]);
        const roots = Array.isArray(res?.roots) ? res.roots : [];
        if (epoch === rootsEpoch) cachedMcpRoots = roots;
        return roots;
      } catch {
        if (epoch === rootsEpoch) cachedMcpRoots = [];
        return [];
      } finally {
        if (timer) clearTimeout(timer);
        if (mcpRootsInFlight === currentFlight) mcpRootsInFlight = null;
      }
    })();
    mcpRootsInFlight = currentFlight;
    return currentFlight;
  };

  const resolveActiveWorkspace = async ({ projectDir, draftPath, notes } = {}) => {
    const hasProjectDir = projectDir !== undefined && projectDir !== null && String(projectDir).trim() !== '';
    const mcpRoots = hasProjectDir ? undefined : await getMcpRoots();
    const root = resolveWorkspaceRoot({ projectDir, draftPath, mcpRoots, cwd, env: activeEnv });
    if (hasProjectDir && !root && notes) {
      notes.push(`! Workspace "${projectDir}" is missing, symlinked, or excluded; using global pages folder.`);
    }
    return root;
  };

  const lookupWorkspaceRoot = (filePath) => (
    nonEmptyOption(filePath) ? Promise.resolve(null) : resolveActiveWorkspace()
  );

  const recordBrokerUrl = (pageId, url) => {
    if (!url) return;
    lastBrokerUrl = url;
    if (pageId) {
      brokerUrlByPage.delete(pageId);
      brokerUrlByPage.set(pageId, url);
      while (brokerUrlByPage.size > MAX_OPENED_RENDER_IDS) {
        brokerUrlByPage.delete(brokerUrlByPage.keys().next().value);
      }
    }
  };

  const getBrokerClient = () => {
    if (!activeBroker) {
      const themes = loadThemes(amHome(activeEnv));
      const config = loadConfig({ fail: () => {}, env: activeEnv, themes });
      activeBroker = createBrokerClient({
        home: amHome(activeEnv),
        env: activeEnv,
        cwd,
        scriptPath,
        clientInfo: server.server.getClientVersion(),
        pagesDir: pagesDir(activeEnv, config),
      });
    }
    return activeBroker;
  };

  const ensureBrokerSession = async () => {
    const client = getBrokerClient();
    if (typeof client.connect === 'function') await client.connect();
    return client;
  };

  const prevOnInitialized = server.server.oninitialized;
  server.server.oninitialized = () => {
    prevOnInitialized?.();
    ensureBrokerSession().catch((err) => {
      process.stderr.write(`! answer-me-with-html broker connect warning: ${err?.message || err}\n`);
    });
  };

  const prevOnClose = server.server.onclose;
  server.server.onclose = () => {
    prevOnClose?.();
    if (activeBroker && typeof activeBroker.close === 'function') {
      Promise.resolve(activeBroker.close()).catch(() => {});
    }
  };

  registerAppResource(
    server,
    'Answer me with HTML Viewer',
    VIEWER_URI,
    {
      mimeType: RESOURCE_MIME_TYPE,
      description: 'Single-file interactive HTML explainer viewer with direct MCP comment and decision sending.',
    },
    async () => ({
      contents: [{
        uri: VIEWER_URI,
        mimeType: RESOURCE_MIME_TYPE,
        text: await getMcpViewerHtml(),
        _meta: {
          ui: { csp: {}, prefersBorder: true },
          'com.google.antigravity/ui': { scrollable: false },
        },
      }],
    }),
  );

  const uiSupported = () => Boolean(getUiCapability(server.server.getClientCapabilities())?.mimeTypes?.includes(RESOURCE_MIME_TYPE));
  const currentClientInfo = () => server.server.getClientVersion();

  const registerAndMaybeOpen = async ({ pageId, filePath, workspaceRoot, args, config, result, isUiSupported, notes }) => {
    const renderId = randomBytes(8).toString('hex');
    let brokerUrl;
    let sessionId;
    try {
      const client = await ensureBrokerSession();
      const reg = await client.registerPage({
        pageId,
        filePath,
        pagesDir: dirname(filePath),
        ...(workspaceRoot ? { workspaceRoot } : {}),
      });
      brokerUrl = reg?.url;
      sessionId = reg?.sessionId ?? client.sessionId;
      recordBrokerUrl(pageId, brokerUrl);
    } catch (err) {
      const msg = err?.message || String(err);
      process.stderr.write(`! answer-me-with-html broker unavailable: ${msg}\n`);
      notes.push(`! Feedback broker unavailable (${msg}); review the rendered file directly.`);
    }

    const retryWarned = result ? hasRetryWarnings(result) : false;
    const autoOpen = args.open === true || (args.open !== false && shouldOpen({}, activeEnv, config.values) && !retryWarned);
    let opened = false;
    if (!isUiSupported && brokerUrl && autoOpen) {
      opened = openUrl(brokerUrl) !== false;
      if (opened) rememberBounded(openedRenderIds, renderId);
    } else if (isUiSupported && !autoOpen) {
      rememberBounded(suppressedAutoOpenRenderIds, renderId);
    }
    return { brokerUrl, sessionId, renderId, opened, autoOpen };
  };

  const renderSchema = z.object({
    draft: z.string().optional().describe('Markdown draft text to render as an interactive HTML page.'),
    draft_path: z.string().optional().describe('Path to a Markdown draft file to render.'),
    page: z.string().optional().describe('Path to an existing rendered HTML page to open or patch.'),
    page_id: z.string().optional().describe('Page identifier of an existing rendered page to open or patch.'),
    panel: z.string().optional().describe('Heading title or #id of a single ## panel to replace in place.'),
    content: z.string().optional().describe('Replacement Markdown body/section for the targeted panel.'),
    replace: z.string().optional().describe('Earlier page path or page_id to replace after rendering.'),
    session: z.string().optional().describe('Optional short English session/topic folder name (e.g. "dsh-broker") for workspace mode; defaults to reusing the active session folder.'),
    file: z.string().optional().describe('Optional short English file stem (e.g. "architecture") for workspace mode (saved as <NN>-<file>.html).'),
    project_dir: z.string().optional().describe('Optional workspace/project root directory when the host launched the MCP server outside the active repository.'),
    theme: z.string().optional().describe('Theme override (auto, paper, blueprint, shadcn, or installed theme name).'),
    template: z.string().optional().describe('Template override (sheet, doc, explorer).'),
    style: z.string().optional().describe('STE writing style override (off, 80, strict).'),
    mode: z.string().optional().describe('Color mode override (auto, light, dark).'),
    open: z.boolean().optional().describe('Override auto-opening the rendered page in the browser on non-UI hosts.'),
  });

  const renderTool = registerAppTool(
    server,
    'am_render',
    {
      title: 'Answer me with HTML',
      description: 'Render an extended Markdown draft into a visual interactive HTML page, patch a single ## panel in place, or open an existing/latest rendered page inside the MCP App side pane or browser. Pass short English session and file slugs for workspace storage (even for non-English drafts), and project_dir if launched outside the target repository. On browser-delivery hosts (when brokerUrl is returned without native inline ui/message), call am_wait_reply({ page_id }) right after sharing the link unless open: false.',
      inputSchema: renderSchema,
      _meta: {
        ui: { resourceUri: VIEWER_URI },
        'com.google.antigravity/ui': {
          entrypoints: [{ type: 'aux_pane', title: 'Answer me with HTML', hideFloatingComposer: true }],
        },
      },
    },
    async (args = {}) => {
      if (args.draft !== undefined && args.draft_path !== undefined) {
        return errorResult('Pass either draft or draft_path, not both.');
      }
      if ((args.panel !== undefined) !== (args.content !== undefined)) {
        return errorResult('Patch mode requires both panel and content.');
      }
      if ((args.draft !== undefined || args.draft_path !== undefined) && args.panel !== undefined) {
        return errorResult('Cannot combine draft/draft_path with panel/content.');
      }
      if (args.page !== undefined && args.page_id !== undefined) {
        return errorResult('Pass either page or page_id, not both.');
      }

      const themes = loadThemes(amHome(activeEnv));
      const notes = [];
      const config = loadConfig({ fail: (l) => notes.push(l), env: activeEnv, themes });
      const pages = pagesDir(activeEnv, config);
      const isUiSupported = uiSupported();
      const clientInfo = currentClientInfo();

      // Mode B: Patch one panel in place.
      if (args.panel !== undefined) {
        const workspaceRoot = await resolveActiveWorkspace({ projectDir: args.project_dir, notes });
        let target;
        if (args.page !== undefined || args.page_id !== undefined) {
          target = resolveExplicitPage(args, activeEnv, config, cwd, { workspaceRoot });
          if (target.error) return errorResult(target.error);
        } else {
          const latest = listManagedPages(activeEnv, config, 1, { workspaceRoot })[0];
          if (!latest) return errorResult('No rendered page found to patch.');
          target = { pageId: latest.pageId, filePath: latest.filePath };
        }
        let existingHtml;
        try {
          existingHtml = readFileSync(target.filePath, 'utf8');
        } catch (e) {
          return errorResult(`Cannot read the HTML: ${e.message}`);
        }
        const targetWs = workspaceRootFromPagePath(target.filePath, activeEnv);
        const patchCodeDir = targetWs?.workspaceRoot ?? workspaceRoot ?? cwd;
        let patched;
        try {
          patched = await patchHtmlPage({
            html: existingHtml,
            panel: args.panel,
            content: args.content,
            overrides: { theme: args.theme, template: args.template, mode: args.mode, style: args.style },
            themes,
            config,
            cwd,
            codeDir: patchCodeDir,
            update: null,
          });
        } catch (e) {
          const { err } = captureCli(({ fail }) => reportError(e, fail));
          if (err.length) return errorResult(err.join('\n'));
          throw e;
        }
        if (patched.error) return errorResult(patched.error);
        const savedCap = captureCli(({ fail }) => savePage(
          patched.result.html,
          target.filePath,
          { inPlace: true, pages: targetWs ? targetWs.workspacePagesRoot : pages },
          { fail, env: activeEnv },
        ));
        if (!savedCap.val) return errorResult(savedCap.err.join('\n') || 'Failed to save patched page.');
        const savedPath = savedCap.val.file;
        const wsMeta = workspaceMetaForFile(savedPath, activeEnv);
        if (wsMeta.workspaceRoot) registerWorkspace(wsMeta.workspaceRoot, activeEnv);
        const pageId = pageIdFromFile(savedPath, activeEnv) ?? pageIdFromFile(savedPath);
        const { state } = await loadAndRefreshMcpState(pageId, savedPath, activeEnv, { refreshVersion: true });
        const title = readPageTitle(patched.result.html) || patched.result.meta.title || pageId;
        const brokerMeta = await registerAndMaybeOpen({
          pageId,
          filePath: savedPath,
          workspaceRoot: wsMeta.workspaceRoot,
          args,
          config,
          result: patched.result,
          isUiSupported,
          notes,
        });
        return buildPageToolResult({
          verb: 'Patched',
          pageId,
          title,
          filePath: savedPath,
          session: wsMeta.session,
          workspaceRoot: wsMeta.workspaceRoot,
          workspaceName: wsMeta.workspaceName,
          scope: wsMeta.scope,
          html: patched.result.html,
          state,
          result: patched.result,
          uiSupported: isUiSupported,
          clientInfo,
          ...brokerMeta,
          warnings: notes,
        });
      }

      // Mode A: Render a full draft from inline Markdown or draft_path.
      if (args.draft !== undefined || args.draft_path !== undefined) {
        let src = args.draft;
        let resolvedDraftPath;
        if (args.draft_path !== undefined) {
          resolvedDraftPath = resolve(cwd, args.draft_path);
          try {
            src = readFileSync(resolvedDraftPath, 'utf8');
          } catch (e) {
            return errorResult(`Cannot read draft_path "${args.draft_path}": ${e.message}`);
          }
        }
        const hasExplicitProjectDir = args.project_dir !== undefined && args.project_dir !== null && String(args.project_dir).trim() !== '';
        const workspaceRoot = await resolveActiveWorkspace({
          projectDir: args.project_dir,
          draftPath: resolvedDraftPath,
          notes,
        });
        const explicitWorkspaceRoot = hasExplicitProjectDir ? workspaceRoot : null;
        const storageMode = resolveStorageMode(activeEnv, config);
        let replaced = null;
        if (args.replace !== undefined) {
          const found = resolveReplaceTarget(args.replace, activeEnv, config, cwd, workspaceRoot);
          if (found?.error) return errorResult(found.error);
          replaced = found.filePath;
        }
        const replacedWs = replaced ? workspaceRootFromPagePath(replaced, activeEnv) : null;
        const effectiveCodeDir = explicitWorkspaceRoot ?? replacedWs?.workspaceRoot ?? workspaceRoot ?? cwd;
        const baseDir = resolvedDraftPath ? dirname(resolvedDraftPath) : effectiveCodeDir;

        await loadMath(src);
        const { theme, mode, style } = config.values;
        let result;
        try {
          result = renderDoc(
            src,
            { theme: args.theme, template: args.template, style: args.style, mode: args.mode },
            { theme, mode, style },
            {
              themes,
              baseDir,
              codeDir: effectiveCodeDir,
              update: null,
              closeAfter: config.values.close_after_reply,
              commentsOpen: config.values.comments_open,
              colophon: config.values.colophon,
              scale: config.values.scale,
              resize: config.values.resize,
            },
          );
        } catch (e) {
          const { err } = captureCli(({ fail }) => reportError(e, fail));
          if (err.length) return errorResult(err.join('\n'));
          throw e;
        }

        const saveGlobal = () => {
          const pathCap = captureCli(({ fail }) => outputPath(
            'pages',
            nameSource(result.meta),
            { replace: replaced ?? undefined },
            { env: activeEnv, io: { cwd }, fail },
            pages,
          ));
          if (!pathCap.val) return { error: pathCap.err.join('\n') || 'Failed to resolve output file path.' };
          const cap = captureCli(({ fail }) => savePage(
            result.html,
            pathCap.val,
            { fallback: 'pages', pages, modeFrom: replaced },
            { fail, env: activeEnv },
          ));
          if (!cap.val) return { error: cap.err.join('\n') || 'Failed to write HTML page.' };
          return { saved: cap.val };
        };

        let saved = null;
        if (replacedWs) {
          const cap = captureCli(({ fail }) => savePage(
            result.html,
            replaced,
            { inPlace: true, pages: replacedWs.workspacePagesRoot, modeFrom: replaced },
            { fail, env: activeEnv },
          ));
          if (!cap.val) return errorResult(cap.err.join('\n') || 'Failed to write HTML page.');
          saved = cap.val;
        } else if (storageMode === 'workspace' && workspaceRoot) {
          const wsKey = normalizeForCompare(workspaceRoot);
          const wsCap = captureCli(({ fail }) => workspaceOutputPath(workspaceRoot, {
            title: nameSource(result.meta),
            file: nonEmptyOption(args.file) ?? nonEmptyOption(result.meta.file),
            session: nonEmptyOption(args.session) ?? nonEmptyOption(result.meta.session),
            boundSessionDir: boundSessionByWorkspace.get(wsKey),
            env: activeEnv,
            fail,
          }));
          if (wsCap.val) {
            const cap = captureCli(({ fail }) => savePage(
              result.html,
              wsCap.val.filePath,
              { pages: wsCap.val.workspacePagesRoot, modeFrom: replaced },
              { fail, env: activeEnv },
            ));
            if (cap.val) {
              saved = cap.val;
            } else {
              notes.push(`! Workspace page save failed (${cap.err.join('; ') || 'permission denied'}); falling back to global pages folder.`);
            }
          } else if (wsCap.err.length) {
            notes.push(`! Workspace pages folder unavailable (${wsCap.err.join('; ')}); falling back to global pages folder.`);
          }
          if (!saved) {
            const fallbackRes = saveGlobal();
            if (fallbackRes.error) return errorResult(fallbackRes.error);
            saved = fallbackRes.saved;
          }
        } else {
          const globalRes = saveGlobal();
          if (globalRes.error) return errorResult(globalRes.error);
          saved = globalRes.saved;
        }

        const savedPath = saved.file;
        if (!replacedWs && replaced && !samePath(replaced, savedPath)) {
          captureCli(({ fail }) => removeEarlier(replaced, { fail }));
        }
        const savedWs = workspaceRootFromPagePath(savedPath, activeEnv);
        if (savedWs) {
          if (!replacedWs) {
            boundSessionByWorkspace.set(normalizeForCompare(savedWs.workspaceRoot), dirname(savedPath));
          }
          registerWorkspace(savedWs.workspaceRoot, activeEnv);
        }
        const wsMeta = workspaceMetaForFile(savedPath, activeEnv);
        const pageId = pageIdFromFile(savedPath, activeEnv) ?? pageIdFromFile(savedPath);
        const { state } = await loadAndRefreshMcpState(pageId, savedPath, activeEnv, {
          refreshVersion: Boolean(replacedWs || (replaced && samePath(replaced, savedPath))),
        });
        const title = readPageTitle(result.html) || result.meta.title || draftTitle(src) || pageId;
        if (saved.notice) notes.push(saved.notice);
        const brokerMeta = await registerAndMaybeOpen({
          pageId,
          filePath: savedPath,
          workspaceRoot: wsMeta.workspaceRoot,
          args,
          config,
          result,
          isUiSupported,
          notes,
        });
        return buildPageToolResult({
          verb: 'Rendered',
          pageId,
          title,
          filePath: savedPath,
          session: wsMeta.session,
          workspaceRoot: wsMeta.workspaceRoot,
          workspaceName: wsMeta.workspaceName,
          scope: wsMeta.scope,
          html: result.html,
          state,
          result,
          uiSupported: isUiSupported,
          clientInfo,
          ...brokerMeta,
          warnings: notes,
        });
      }

      // Mode C / D: Open explicit page/page_id, or launch latest (empty state if none exist).
      const workspaceRoot = await resolveActiveWorkspace({ projectDir: args.project_dir, notes });
      let target = null;
      if (args.page !== undefined || args.page_id !== undefined) {
        target = resolveExplicitPage(args, activeEnv, config, cwd, { workspaceRoot });
        if (target.error) return errorResult(target.error);
      } else {
        const recent = listManagedPages(activeEnv, config, 10, { workspaceRoot });
        if (recent.length === 0) {
          return {
            content: [{ type: 'text', text: 'No rendered pages found yet. Ask your agent to render a draft with am_render.' }],
            structuredContent: { empty: true, recentPages: [] },
          };
        }
        target = { pageId: recent[0].pageId, filePath: recent[0].filePath };
      }

      let html;
      try {
        html = readFileSync(target.filePath, 'utf8');
      } catch (e) {
        return errorResult(`Cannot read page "${target.filePath}": ${e.message}`);
      }
      readPage(html);
      const wsMeta = workspaceMetaForFile(target.filePath, activeEnv);
      if (wsMeta.workspaceRoot) registerWorkspace(wsMeta.workspaceRoot, activeEnv);
      const title = readPageTitle(html) || target.pageId;
      const { state } = await loadAndRefreshMcpState(target.pageId, target.filePath, activeEnv);
      const brokerMeta = await registerAndMaybeOpen({
        pageId: target.pageId,
        filePath: target.filePath,
        workspaceRoot: wsMeta.workspaceRoot,
        args,
        config,
        result: null,
        isUiSupported,
        notes,
      });
      return buildPageToolResult({
        verb: 'Opened',
        pageId: target.pageId,
        title,
        filePath: target.filePath,
        session: wsMeta.session,
        workspaceRoot: wsMeta.workspaceRoot,
        workspaceName: wsMeta.workspaceName,
        scope: wsMeta.scope,
        html,
        state,
        uiSupported: isUiSupported,
        clientInfo,
        ...brokerMeta,
        warnings: notes,
      });
    },
  );

  const waitReplyTool = server.registerTool(
    'am_wait_reply',
    {
      title: 'Wait for Browser Reply',
      description: 'Wait for the reader to submit feedback or finish reviewing a rendered page in the browser. Always call right after am_render opens a browser page (unless open: false); emits progress heartbeats cleanly and returns non-error timeout status if no reply arrives in time.',
      inputSchema: z.object({
        page_id: z.string().optional().describe('Optional page identifier to wait for; omit to accept feedback from any page in this session.'),
        timeout_seconds: z.number().int().min(1).max(3600).optional().describe('Maximum seconds to wait before returning timeout status (default 600).'),
      }),
    },
    async (args = {}, extra) => {
      const pageId = args.page_id !== undefined ? normalizePageId(args.page_id) : undefined;
      if (args.page_id !== undefined && !pageId) {
        return errorResult(`Invalid page_id "${args.page_id}".`);
      }
      const timeoutSec = args.timeout_seconds ?? DEFAULT_WAIT_TIMEOUT_SECONDS;
      let client;
      try {
        client = await ensureBrokerSession();
      } catch (err) {
        return errorResult(`Feedback broker unavailable: ${err?.message || err}`);
      }
      const progressToken = extra?._meta?.progressToken;
      const startMs = Date.now();
      const onHeartbeat = progressToken !== undefined
        ? () => {
          const progress = Math.min(timeoutSec, Math.max(1, Math.round((Date.now() - startMs) / 1000)));
          Promise.resolve(extra.sendNotification?.({
            method: 'notifications/progress',
            params: {
              progressToken,
              progress,
              total: timeoutSec,
              message: 'Waiting for browser feedback…',
            },
          })).catch(() => {});
        }
        : undefined;

      let outcome;
      try {
        outcome = await client.waitForReply({
          pageId,
          timeoutMs: timeoutSec * 1000,
          signal: extra?.signal,
          onHeartbeat,
        });
      } catch (err) {
        return errorResult(`Failed while waiting for reply: ${err?.message || err}`);
      }

      const items = outcome?.items ?? [];
      if (outcome?.status === 'received') {
        const text = items.map((i) => i.markdown).filter(Boolean).join('\n\n---\n\n');
        return {
          content: [{ type: 'text', text }],
          structuredContent: { status: 'received', items },
        };
      }
      if (outcome?.status === 'done') {
        return {
          content: [{ type: 'text', text: 'Reader finished reviewing without comments.' }],
          structuredContent: { status: 'done', pageId: items[0]?.pageId ?? pageId ?? null },
        };
      }
      const timeoutUrl = (pageId && brokerUrlByPage.get(pageId)) || lastBrokerUrl;
      return {
        content: [{
          type: 'text',
          text: `No reply received within ${timeoutSec}s. The page remains open in the browser${timeoutUrl ? ` (${timeoutUrl})` : ''}; call am_wait_reply to continue waiting or am_get_feedback later.`,
        }],
        structuredContent: { status: 'timeout', pageId: pageId ?? null, brokerUrl: timeoutUrl ?? null },
      };
    },
  );

  const getFeedbackTool = server.registerTool(
    'am_get_feedback',
    {
      title: 'Get Queued Feedback',
      description: 'Drain or peek queued browser feedback received for this session without waiting. Call this immediately whenever the user says they submitted comments/choices in the browser or asks if you received their feedback.',
      inputSchema: z.object({
        page_id: z.string().optional().describe('Optional page identifier to filter queued feedback.'),
        peek: z.boolean().optional().describe('When true, keep items in the queue after reading them.'),
      }),
    },
    async (args = {}) => {
      const pageId = args.page_id !== undefined ? normalizePageId(args.page_id) : undefined;
      if (args.page_id !== undefined && !pageId) {
        return errorResult(`Invalid page_id "${args.page_id}".`);
      }
      let client;
      try {
        client = await ensureBrokerSession();
      } catch (err) {
        if (!activeBroker) {
          return {
            content: [{ type: 'text', text: 'No queued feedback.' }],
            structuredContent: { count: 0, items: [] },
          };
        }
        client = activeBroker;
        process.stderr.write(`! answer-me-with-html broker connect warning: ${err?.message || err}\n`);
      }
      const items = client.drainFeedback({ pageId, peek: Boolean(args.peek) });
      const text = items.length
        ? (items.map((i) => i.markdown).filter(Boolean).join('\n\n---\n\n') || `${items.length} feedback item(s) received.`)
        : 'No queued feedback.';
      return {
        content: [{ type: 'text', text }],
        structuredContent: { count: items.length, items },
      };
    },
  );

  const listSchema = z.object({
    limit: z.number().int().min(1).max(100).optional().describe('Maximum number of recent pages to return (default 50).'),
    project_dir: z.string().optional().describe('Optional workspace/project root directory to include when listing pages.'),
  });

  const handleListPages = async ({ limit, project_dir } = {}) => {
    const themes = loadThemes(amHome(activeEnv));
    const config = loadConfig({ fail: () => {}, env: activeEnv, themes });
    const workspaceRoot = await resolveActiveWorkspace({ projectDir: project_dir });
    const pages = listManagedPages(activeEnv, config, limit ?? 50, { workspaceRoot });
    const lines = pages.length
      ? pages.map((p) => `- ${p.title} [${p.pageId}]${p.workspaceName ? ` (${p.workspaceName})` : ''}${p.hasPendingFeedback ? ' (pending feedback)' : ''} — ${p.filePath}`)
      : ['No rendered pages found.'];
    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: { pages },
    };
  };

  const listPagesTool = server.registerTool(
    'am_list_pages',
    {
      title: 'List Rendered Pages',
      description: 'List rendered HTML pages across global and registered workspaces sorted newest first, including workspace labels and pending feedback status.',
      annotations: { readOnlyHint: true },
      inputSchema: listSchema,
    },
    handleListPages,
  );

  const appListPagesTool = registerAppTool(
    server,
    'am_app_list_pages',
    {
      title: 'List Pages (App)',
      description: 'Internal viewer tool to list rendered pages.',
      annotations: { readOnlyHint: true },
      inputSchema: listSchema,
      _meta: { ui: { visibility: ['app'] } },
    },
    handleListPages,
  );

  const appGetPageTool = registerAppTool(
    server,
    'am_app_get_page',
    {
      title: 'Get Page HTML (App)',
      description: 'Internal viewer tool to load full HTML and saved state by pageId.',
      annotations: { readOnlyHint: true },
      inputSchema: z.object({
        pageId: z.string(),
        filePath: z.string().optional(),
      }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ pageId, filePath }) => {
      const themes = loadThemes(amHome(activeEnv));
      const config = loadConfig({ fail: () => {}, env: activeEnv, themes });
      const workspaceRoot = await lookupWorkspaceRoot(filePath);
      const found = findPageById(pageId, activeEnv, config, { workspaceRoot, filePath });
      if (!found) return errorResult(`Unknown or invalid pageId "${pageId}".`);
      let html;
      try {
        html = readFileSync(found.filePath, 'utf8');
      } catch (e) {
        return errorResult(`Cannot read page "${found.pageId}": ${e.message}`);
      }
      const wsMeta = workspaceMetaForFile(found.filePath, activeEnv);
      if (wsMeta.workspaceRoot) registerWorkspace(wsMeta.workspaceRoot, activeEnv);
      const title = readPageTitle(html) || found.pageId;
      const state = readMcpState(found.pageId, activeEnv, {
        filePath: found.filePath,
        workspace: Boolean(wsMeta.wsInfo),
      });
      return {
        content: [{ type: 'text', text: title }],
        structuredContent: {
          pageId: found.pageId,
          title,
          fileName: basename(found.filePath),
          filePath: found.filePath,
          session: wsMeta.session,
          workspaceRoot: wsMeta.workspaceRoot,
          workspaceName: wsMeta.workspaceName,
          scope: wsMeta.scope,
          html,
          state,
        },
      };
    },
  );

  const appSaveStateTool = registerAppTool(
    server,
    'am_app_save_state',
    {
      title: 'Save Page State (App)',
      description: 'Internal viewer tool to persist user replies, remarks, and sent checkpoints.',
      inputSchema: z.object({
        pageId: z.string(),
        filePath: z.string().optional(),
        patch: z.record(z.string(), z.unknown()),
      }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ pageId, filePath, patch }) => {
      const themes = loadThemes(amHome(activeEnv));
      const config = loadConfig({ fail: () => {}, env: activeEnv, themes });
      const workspaceRoot = await lookupWorkspaceRoot(filePath);
      const found = findPageById(pageId, activeEnv, config, { workspaceRoot, filePath });
      if (!found) return errorResult(`Unknown or invalid pageId "${pageId}".`);
      const wsInfo = workspaceRootFromPagePath(found.filePath, activeEnv);
      const stateOpts = { filePath: found.filePath, workspace: Boolean(wsInfo) };
      const prev = readMcpState(found.pageId, activeEnv, stateOpts);
      const next = mergeState(prev, patch);
      const written = writeMcpState(found.pageId, next, activeEnv, stateOpts);
      if (written.error) return errorResult(written.error);
      return {
        content: [{ type: 'text', text: 'Saved state.' }],
        structuredContent: { pageId: found.pageId, state: next },
      };
    },
  );

  const appOpenBrowserTool = registerAppTool(
    server,
    'am_app_open_browser',
    {
      title: 'Open Page in Browser (App)',
      description: 'Internal viewer tool to register a rendered page with the local broker and open it in the default browser.',
      inputSchema: z.object({
        pageId: z.string(),
        filePath: z.string().optional(),
        renderId: z.string().optional(),
      }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ pageId, filePath, renderId }) => {
      const themes = loadThemes(amHome(activeEnv));
      const config = loadConfig({ fail: () => {}, env: activeEnv, themes });
      const workspaceRoot = await lookupWorkspaceRoot(filePath);
      const found = findPageById(pageId, activeEnv, config, { workspaceRoot, filePath });
      if (!found) return errorResult(`Unknown or invalid pageId "${pageId}".`);
      const wsInfo = workspaceRootFromPagePath(found.filePath, activeEnv);
      if (wsInfo) registerWorkspace(wsInfo.workspaceRoot, activeEnv);
      let brokerUrl;
      try {
        const client = await ensureBrokerSession();
        const reg = await client.registerPage({
          pageId: found.pageId,
          filePath: found.filePath,
          pagesDir: dirname(found.filePath),
          ...(wsInfo?.workspaceRoot ? { workspaceRoot: wsInfo.workspaceRoot } : {}),
        });
        brokerUrl = reg?.url;
        recordBrokerUrl(found.pageId, brokerUrl);
      } catch (err) {
        return errorResult(`Feedback broker unavailable: ${err?.message || err}`);
      }
      if (!brokerUrl) return errorResult('Feedback broker did not return a page URL.');
      let opened = false;
      if (renderId !== undefined && renderId !== '') {
        if (!suppressedAutoOpenRenderIds.has(renderId) && !rememberBounded(openedRenderIds, renderId)) {
          opened = openUrl(brokerUrl) !== false;
        }
      } else {
        opened = openUrl(brokerUrl) !== false;
      }
      return {
        content: [{ type: 'text', text: brokerUrl }],
        structuredContent: { opened, brokerUrl },
      };
    },
  );

  return {
    server,
    renderTool,
    waitReplyTool,
    getFeedbackTool,
    listPagesTool,
    appGetPageTool,
    appSaveStateTool,
    appListPagesTool,
    appOpenBrowserTool,
  };
}

export async function runMcpServer({ env = process.env, cwd = process.cwd() } = {}) {
  const { server } = createMcpServer({ env, cwd });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}
