// MCP server (Antigravity / MCP Apps) exposing answer-me-with-html rendering, state persistence, and page listing.
import { readFileSync, readdirSync, existsSync, statSync, realpathSync } from 'node:fs';
import { join, resolve, dirname, basename } from 'node:path';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { registerAppTool, registerAppResource, getUiCapability, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { VERSION } from './assets.js';
import { getMcpViewerHtml } from './mcp-viewer/asset.js';
import { renderDoc } from './render.js';
import { loadThemes } from './themes/registry.js';
import { amHome, pagesDir } from './config.js';
import { ensureHome, tempHome, checkedTempHome } from './home.js';
import { isDenied } from './sys.js';
import { loadMath } from './math-load.js';
import { readPage, readPageTitle } from './page.js';
import { computePending } from './runtime/reply-pending.js';
import {
  loadConfig,
  draftTitle,
  nameSource,
  outputPath,
  inside,
  writeAtomic,
  savePage,
  removeEarlier,
  pagePath,
  summaryLine,
  formatWarningLines,
  reportError,
  patchHtmlPage,
} from './page-io.js';

export const VIEWER_URI = 'ui://answer-me-with-html/viewer.html';
export const LARGE_PAGE_BYTES = 512 * 1024;
export const MAX_STATE_BYTES = 64 * 1024;

const errorResult = (text) => ({ isError: true, content: [{ type: 'text', text }] });

function normalizePageId(raw) {
  const clean = String(raw ?? '').trim().replace(/\.html$/i, '');
  if (!clean || !/^[A-Za-z0-9._-]+$/.test(clean) || clean.startsWith('.') || clean.includes('..')) return null;
  return clean;
}

function pageIdFromFile(file) {
  return basename(file, '.html');
}

function managedPageFolders(env, config) {
  const folders = [resolve(pagesDir(env, config))];
  try {
    const tmp = checkedTempHome();
    if (tmp) {
      const tmpPages = resolve(tmp, 'pages');
      if (!folders.includes(tmpPages)) folders.push(tmpPages);
    }
  } catch {
    // Ignore untrusted temp folder when scanning.
  }
  return folders;
}

function findPageById(rawId, env, config) {
  const id = normalizePageId(rawId);
  if (!id) return null;
  const filename = `${id}.html`;
  for (const folder of managedPageFolders(env, config)) {
    const candidate = join(folder, filename);
    if (!inside(folder, candidate)) continue;
    const info = statSync(candidate, { throwIfNoEntry: false });
    if (info?.isFile()) return { pageId: id, filePath: candidate };
  }
  return null;
}

function resolveExplicitPage({ page, page_id }, env, config, cwd) {
  if (page_id !== undefined) {
    const found = findPageById(page_id, env, config);
    if (!found) return { error: `Unknown or invalid page_id "${page_id}".` };
    return found;
  }
  if (page !== undefined) {
    const resolved = pagePath(page, { env, io: { cwd } }, pagesDir(env, config));
    if (!resolved || !statSync(resolved, { throwIfNoEntry: false })?.isFile()) {
      return { error: `Page not found inside managed pages folder: "${page}".` };
    }
    return { pageId: pageIdFromFile(resolved), filePath: resolved };
  }
  return null;
}

function mcpStatePath(home, pageId) {
  return join(resolve(home), 'mcp-state', `${pageId}.json`);
}

function readMcpState(pageId, env) {
  const dirs = [amHome(env)];
  try {
    const tmp = checkedTempHome();
    if (tmp && resolve(tmp) !== resolve(dirs[0])) dirs.push(tmp);
  } catch {
    // Ignore untrusted temp folder when reading state.
  }
  for (const dir of dirs) {
    const file = mcpStatePath(dir, pageId);
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      return {};
    }
  }
  return {};
}

function writeMcpState(pageId, nextState, env) {
  const json = JSON.stringify(nextState);
  if (Buffer.byteLength(json, 'utf8') > MAX_STATE_BYTES) {
    return { error: `State exceeds ${MAX_STATE_BYTES} bytes.` };
  }
  const home = resolve(amHome(env));
  const primary = mcpStatePath(home, pageId);
  try {
    ensureHome(home);
    writeAtomic(primary, json, 0o600);
    return { file: primary };
  } catch (e) {
    if (!isDenied(e)) throw e;
    const tmp = checkedTempHome({ create: true });
    const spare = mcpStatePath(tmp, pageId);
    writeAtomic(spare, json, 0o600);
    return { file: spare };
  }
}

function mergeState(prev, patch) {
  const next = prev && typeof prev === 'object' ? { ...prev } : {};
  for (const key of ['reply', 'remark', 'sent']) {
    if (!Object.hasOwn(patch, key)) continue;
    const val = patch[key];
    if (val === undefined || val === null) delete next[key];
    else next[key] = val;
  }
  return next;
}

export function hasPendingFeedback(state) {
  if (!state || typeof state !== 'object') return false;
  const decisions = Object.entries(state.reply?.asks ?? {}).map(([question, a]) => ({
    question,
    touched: Boolean(a?.touched),
    picked: Array.isArray(a?.picked) ? a.picked.map(String) : [],
  }));
  const comments = Object.entries(state.reply?.comments ?? {}).map(([panel, text]) => ({
    panel,
    text: String(text ?? ''),
  }));
  const remarks = (Array.isArray(state.remark) ? state.remark : []).map((m) => ({
    id: m.key,
    kind: m.kind,
    note: m.note ?? '',
  }));
  return computePending({ decisions, comments, remarks, sent: state.sent }).hasPending;
}

function listManagedPages(env, config, limit = 50) {
  const entries = [];
  for (const folder of managedPageFolders(env, config)) {
    if (!existsSync(folder)) continue;
    for (const name of readdirSync(folder)) {
      if (!name.endsWith('.html')) continue;
      const filePath = join(folder, name);
      const info = statSync(filePath, { throwIfNoEntry: false });
      if (!info?.isFile()) continue;
      entries.push({ pageId: pageIdFromFile(name), fileName: name, filePath, mtimeMs: info.mtimeMs });
    }
  }
  entries.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.fileName.localeCompare(a.fileName));
  return entries.slice(0, limit).map((item) => {
    let title = item.pageId;
    try {
      const html = readFileSync(item.filePath, 'utf8');
      title = readPageTitle(html) || item.pageId;
    } catch {
      // Keep pageId fallback if unreadable.
    }
    const state = readMcpState(item.pageId, env);
    return {
      pageId: item.pageId,
      title,
      fileName: item.fileName,
      filePath: item.filePath,
      mtimeMs: item.mtimeMs,
      hasPendingFeedback: hasPendingFeedback(state),
    };
  });
}

function buildPageToolResult({ verb, pageId, title, filePath, html, state, result, uiSupported, warnings = [] }) {
  const fileName = basename(filePath);
  const needsFetch = Buffer.byteLength(html, 'utf8') > LARGE_PAGE_BYTES;
  const structuredContent = {
    pageId,
    title,
    fileName,
    filePath,
    state,
    ...(needsFetch ? { needsFetch: true } : { html }),
  };
  const lines = [`${verb} "${title}" (${filePath})`];
  if (result) lines.push(`  ${summaryLine(result)}`);
  for (const w of warnings) lines.push(w);
  if (result) {
    const warnLines = formatWarningLines(result).filter((l) => l.trim() !== 'STE ✓ 0 warnings');
    lines.push(...warnLines);
  }
  lines.push(uiSupported
    ? 'Interactive viewer opened in MCP App pane. Do not repeat raw HTML in chat, and do not call blocking ask_user_question tools when interactive controls or feedback boxes are rendered in the page.'
    : 'Open the rendered HTML file in a browser to review panels and collect feedback.');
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

export function createMcpServer({ home, env = process.env, cwd = process.cwd(), version = VERSION } = {}) {
  const activeEnv = home ? { ...env, AM_HOME: home } : env;
  const server = new McpServer({ name: 'answer-me-with-html', version });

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

  const uiSupported = () => Boolean(getUiCapability(server.server.getClientCapabilities()));

  const renderSchema = z.object({
    draft: z.string().optional().describe('Markdown draft text to render as an interactive HTML page.'),
    draft_path: z.string().optional().describe('Path to a Markdown draft file to render.'),
    page: z.string().optional().describe('Path to an existing rendered HTML page to open or patch.'),
    page_id: z.string().optional().describe('Page identifier of an existing rendered page to open or patch.'),
    panel: z.string().optional().describe('Heading title or #id of a single ## panel to replace in place.'),
    content: z.string().optional().describe('Replacement Markdown body/section for the targeted panel.'),
    replace: z.string().optional().describe('Earlier page path or page_id to replace after rendering.'),
    theme: z.string().optional().describe('Theme override (auto, paper, blueprint, shadcn, or installed theme name).'),
    template: z.string().optional().describe('Template override (sheet, doc, explorer).'),
    style: z.string().optional().describe('STE writing style override (off, 80, strict).'),
    mode: z.string().optional().describe('Color mode override (auto, light, dark).'),
  });

  const renderTool = registerAppTool(
    server,
    'am_render',
    {
      title: 'Answer me with HTML',
      description: 'Render an extended Markdown draft into a visual interactive HTML page, patch a single ## panel in place, or open an existing/latest rendered page inside the MCP App side pane.',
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

      // Mode B: Patch one panel in place.
      if (args.panel !== undefined) {
        let target;
        if (args.page !== undefined || args.page_id !== undefined) {
          target = resolveExplicitPage(args, activeEnv, config, cwd);
          if (target.error) return errorResult(target.error);
        } else {
          const latest = listManagedPages(activeEnv, config, 1)[0];
          if (!latest) return errorResult('No rendered page found to patch.');
          target = { pageId: latest.pageId, filePath: latest.filePath };
        }
        let existingHtml;
        try {
          existingHtml = readFileSync(target.filePath, 'utf8');
        } catch (e) {
          return errorResult(`Cannot read the HTML: ${e.message}`);
        }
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
            update: null,
          });
        } catch (e) {
          const { err } = captureCli(({ fail }) => reportError(e, fail));
          if (err.length) return errorResult(err.join('\n'));
          throw e;
        }
        if (patched.error) return errorResult(patched.error);
        const savedCap = captureCli(({ fail }) => savePage(patched.result.html, target.filePath, { inPlace: true, pages }, { fail, env: activeEnv }));
        if (!savedCap.val) return errorResult(savedCap.err.join('\n') || 'Failed to save patched page.');
        const pageId = pageIdFromFile(savedCap.val.file);
        const state = readMcpState(pageId, activeEnv);
        const title = readPageTitle(patched.result.html) || patched.result.meta.title || pageId;
        return buildPageToolResult({
          verb: 'Patched',
          pageId,
          title,
          filePath: savedCap.val.file,
          html: patched.result.html,
          state,
          result: patched.result,
          uiSupported: uiSupported(),
          warnings: notes,
        });
      }

      // Mode A: Render a full draft from inline Markdown or draft_path.
      if (args.draft !== undefined || args.draft_path !== undefined) {
        let src = args.draft;
        let baseDir = cwd;
        if (args.draft_path !== undefined) {
          const resolvedDraft = resolve(cwd, args.draft_path);
          try {
            src = readFileSync(resolvedDraft, 'utf8');
            baseDir = dirname(resolvedDraft);
          } catch (e) {
            return errorResult(`Cannot read draft_path "${args.draft_path}": ${e.message}`);
          }
        }
        let replaced = null;
        if (args.replace !== undefined) {
          const found = resolveExplicitPage(
            args.replace.endsWith('.html') || args.replace.includes('/') || args.replace.includes('\\')
              ? { page: args.replace }
              : { page_id: args.replace },
            activeEnv,
            config,
            cwd,
          );
          if (found?.error) return errorResult(found.error);
          replaced = found.filePath;
        }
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
              codeDir: cwd,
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
        const pathCap = captureCli(({ fail }) => outputPath(
          'pages',
          nameSource(result.meta),
          { replace: replaced ?? undefined },
          { env: activeEnv, io: { cwd }, fail },
          pages,
        ));
        if (!pathCap.val) return errorResult(pathCap.err.join('\n') || 'Failed to resolve output file path.');
        const saveCap = captureCli(({ fail }) => savePage(
          result.html,
          pathCap.val,
          { fallback: 'pages', pages, modeFrom: replaced },
          { fail, env: activeEnv },
        ));
        if (!saveCap.val) return errorResult(saveCap.err.join('\n') || 'Failed to write HTML page.');
        if (replaced && replaced !== resolve(saveCap.val.file)) {
          captureCli(({ fail }) => removeEarlier(replaced, { fail }));
        }
        const pageId = pageIdFromFile(saveCap.val.file);
        const state = readMcpState(pageId, activeEnv);
        const title = readPageTitle(result.html) || result.meta.title || draftTitle(src) || pageId;
        if (saveCap.val.notice) notes.push(saveCap.val.notice);
        return buildPageToolResult({
          verb: 'Rendered',
          pageId,
          title,
          filePath: saveCap.val.file,
          html: result.html,
          state,
          result,
          uiSupported: uiSupported(),
          warnings: notes,
        });
      }

      // Mode C / D: Open explicit page/page_id, or launch latest (empty state if none exist).
      let target = null;
      if (args.page !== undefined || args.page_id !== undefined) {
        target = resolveExplicitPage(args, activeEnv, config, cwd);
        if (target.error) return errorResult(target.error);
      } else {
        const recent = listManagedPages(activeEnv, config, 10);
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
      const title = readPageTitle(html) || target.pageId;
      const state = readMcpState(target.pageId, activeEnv);
      return buildPageToolResult({
        verb: 'Opened',
        pageId: target.pageId,
        title,
        filePath: target.filePath,
        html,
        state,
        uiSupported: uiSupported(),
        warnings: notes,
      });
    },
  );

  const listSchema = z.object({
    limit: z.number().int().min(1).max(100).optional().describe('Maximum number of recent pages to return (default 50).'),
  });

  const handleListPages = async ({ limit } = {}) => {
    const themes = loadThemes(amHome(activeEnv));
    const config = loadConfig({ fail: () => {}, env: activeEnv, themes });
    const pages = listManagedPages(activeEnv, config, limit ?? 50);
    const lines = pages.length
      ? pages.map((p) => `- ${p.title} [${p.pageId}]${p.hasPendingFeedback ? ' (pending feedback)' : ''} — ${p.filePath}`)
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
      description: 'List rendered HTML pages sorted newest first, including pending feedback status.',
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
      inputSchema: z.object({ pageId: z.string() }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ pageId }) => {
      const themes = loadThemes(amHome(activeEnv));
      const config = loadConfig({ fail: () => {}, env: activeEnv, themes });
      const found = findPageById(pageId, activeEnv, config);
      if (!found) return errorResult(`Unknown or invalid pageId "${pageId}".`);
      let html;
      try {
        html = readFileSync(found.filePath, 'utf8');
      } catch (e) {
        return errorResult(`Cannot read page "${found.pageId}": ${e.message}`);
      }
      const title = readPageTitle(html) || found.pageId;
      const state = readMcpState(found.pageId, activeEnv);
      return {
        content: [{ type: 'text', text: title }],
        structuredContent: {
          pageId: found.pageId,
          title,
          fileName: basename(found.filePath),
          filePath: found.filePath,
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
        patch: z.record(z.string(), z.unknown()),
      }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ pageId, patch }) => {
      const themes = loadThemes(amHome(activeEnv));
      const config = loadConfig({ fail: () => {}, env: activeEnv, themes });
      const found = findPageById(pageId, activeEnv, config);
      if (!found) return errorResult(`Unknown or invalid pageId "${pageId}".`);
      const prev = readMcpState(found.pageId, activeEnv);
      const next = mergeState(prev, patch);
      const written = writeMcpState(found.pageId, next, activeEnv);
      if (written.error) return errorResult(written.error);
      return {
        content: [{ type: 'text', text: 'Saved state.' }],
        structuredContent: { pageId: found.pageId, state: next },
      };
    },
  );

  return { server, renderTool, listPagesTool, appGetPageTool, appSaveStateTool, appListPagesTool };
}

export async function runMcpServer({ env = process.env, cwd = process.cwd() } = {}) {
  const { server } = createMcpServer({ env, cwd });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}
