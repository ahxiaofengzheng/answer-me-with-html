// Shared disk-backed page lookup and MCP state persistence helpers for src/mcp.js and src/mcp-broker.js.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, existsSync, lstatSync } from 'node:fs';
import { join, resolve, basename, dirname } from 'node:path';
import { amHome, pagesDir } from './config.js';
import { ensureHome, checkedTempHome } from './home.js';
import { isDenied } from './sys.js';
import { readPageTitle } from './page.js';
import { computePending } from './runtime/reply-pending.js';
import { inside, writeAtomic, pagePath } from './page-io.js';
import { MAX_STATE_BYTES } from './serve-core.js';
import { isExcludedWorkspaceRoot, readWorkspaceIndex, workspaceRootFromPagePath } from './workspaces.js';

export { MAX_STATE_BYTES };

const WS_DIR_NAME = '.answer-me-with-html';
const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export const normalizeForCompare = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
export const samePath = (a, b) => normalizeForCompare(a) === normalizeForCompare(b);

function isRealDir(p) {
  const info = lstatSync(p, { throwIfNoEntry: false });
  return Boolean(info && !info.isSymbolicLink() && info.isDirectory());
}

function isRealFile(p) {
  const info = lstatSync(p, { throwIfNoEntry: false });
  return Boolean(info && !info.isSymbolicLink() && info.isFile());
}

function safeReadDir(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function globalPageFolders(env = process.env, config = null) {
  const folders = [resolve(pagesDir(env, config ?? undefined))];
  try {
    const tmp = checkedTempHome({ env });
    if (tmp) {
      const tmpPages = resolve(tmp, 'pages');
      if (!folders.some((f) => samePath(f, tmpPages))) folders.push(tmpPages);
    }
  } catch {
    // Ignore untrusted temp folder when scanning.
  }
  return folders;
}

function validWorkspacePagesRoot(wsRoot, env) {
  if (!wsRoot || typeof wsRoot !== 'string' || !wsRoot.trim()) return null;
  const root = resolve(wsRoot);
  if (isExcludedWorkspaceRoot(root, env)) return null;
  const rootInfo = lstatSync(root, { throwIfNoEntry: false });
  if (rootInfo && (rootInfo.isSymbolicLink() || !rootInfo.isDirectory())) return null;
  const pagesRoot = join(root, WS_DIR_NAME);
  const pagesInfo = lstatSync(pagesRoot, { throwIfNoEntry: false });
  if (pagesInfo && (pagesInfo.isSymbolicLink() || !pagesInfo.isDirectory())) return null;
  return { root, pagesRoot };
}

function candidateWorkspaceRoots(env = process.env, { workspaceRoot, includeIndexed = true } = {}) {
  const roots = [];
  const pushUnique = (rawRoot) => {
    const valid = validWorkspacePagesRoot(rawRoot, env);
    if (!valid) return;
    if (!roots.some((r) => samePath(r.root, valid.root))) roots.push(valid);
  };
  if (workspaceRoot) pushUnique(workspaceRoot);
  if (includeIndexed) {
    for (const entry of readWorkspaceIndex(env)) pushUnique(entry.root);
  }
  return roots;
}

export function normalizePageId(raw) {
  const clean = String(raw ?? '').trim().replace(/\\/g, '/').replace(/\.html$/i, '');
  if (!clean || clean.includes('..')) return null;
  const parts = clean.split('/');
  if (parts.length > 2) return null;
  if (parts.some((p) => !SEGMENT_RE.test(p))) return null;
  return clean;
}

export function pageIdFromFile(filePath, env = process.env) {
  if (!filePath || typeof filePath !== 'string' || !filePath.trim()) return null;
  const ws = workspaceRootFromPagePath(filePath, env);
  if (ws) return normalizePageId(`${ws.session}/${basename(ws.fileName, '.html')}`);
  return normalizePageId(basename(filePath));
}

export function stateKeyForPage(pageId, filePath, { workspace } = {}) {
  const id = normalizePageId(pageId);
  if (!id) return null;
  if (workspace === true || id.includes('/')) {
    if (typeof filePath !== 'string' || !filePath.trim()) return null;
    const hash = createHash('sha256').update(normalizeForCompare(filePath)).digest('hex').slice(0, 24);
    return `ws-${hash}`;
  }
  return id;
}

export function managedPageFolders(env = process.env, config = null, { workspaceRoot, includeIndexed = true } = {}) {
  const folders = globalPageFolders(env, config);
  for (const { pagesRoot } of candidateWorkspaceRoots(env, { workspaceRoot, includeIndexed })) {
    if (!folders.some((f) => samePath(f, pagesRoot))) folders.push(pagesRoot);
  }
  return folders;
}

export function findPageById(rawId, env = process.env, config = null, { workspaceRoot, filePath } = {}) {
  const id = normalizePageId(rawId);
  if (!id) return null;

  if (typeof filePath === 'string' && filePath.trim() !== '') {
    const resolved = resolve(filePath);
    if (id.includes('/')) {
      const ws = workspaceRootFromPagePath(resolved, env);
      if (!ws || !isRealFile(resolved)) return null;
      const actualId = normalizePageId(`${ws.session}/${basename(ws.fileName, '.html')}`);
      return actualId === id ? { pageId: id, filePath: resolved, workspaceRoot: ws.workspaceRoot } : null;
    }
    const parent = dirname(resolved);
    if (!globalPageFolders(env, config).some((f) => samePath(f, parent))) return null;
    if (!isRealDir(parent) || !isRealFile(resolved)) return null;
    return normalizePageId(basename(resolved)) === id
      ? { pageId: id, filePath: resolved, workspaceRoot: null }
      : null;
  }

  if (id.includes('/')) {
    const [session, stem] = id.split('/');
    for (const { pagesRoot } of candidateWorkspaceRoots(env, { workspaceRoot, includeIndexed: true })) {
      const candidate = join(pagesRoot, session, `${stem}.html`);
      if (!inside(pagesRoot, candidate)) continue;
      const ws = workspaceRootFromPagePath(candidate, env);
      if (!ws || !isRealFile(candidate)) continue;
      return { pageId: id, filePath: resolve(candidate), workspaceRoot: ws.workspaceRoot };
    }
    return null;
  }

  const filename = `${id}.html`;
  for (const folder of globalPageFolders(env, config)) {
    if (!isRealDir(folder)) continue;
    const candidate = join(folder, filename);
    if (!inside(folder, candidate)) continue;
    if (isRealFile(candidate)) return { pageId: id, filePath: candidate, workspaceRoot: null };
  }
  return null;
}

export function resolveExplicitPage({ page, page_id }, env = process.env, config = null, cwd = process.cwd(), { workspaceRoot } = {}) {
  if (page_id !== undefined) {
    const found = findPageById(page_id, env, config, { workspaceRoot });
    if (!found) return { error: `Unknown or invalid page_id "${page_id}".` };
    return found;
  }
  if (page !== undefined) {
    const resolved = pagePath(page, { env, io: { cwd } }, pagesDir(env, config ?? undefined), { workspaceRoot });
    if (!resolved || !isRealFile(resolved)) {
      return { error: `Page not found inside managed pages folder: "${page}".` };
    }
    if (globalPageFolders(env, config).some((f) => samePath(f, dirname(resolved)))) {
      const pageId = normalizePageId(basename(resolved));
      return pageId
        ? { pageId, filePath: resolved, workspaceRoot: null }
        : { error: `Page not found inside managed pages folder: "${page}".` };
    }
    const ws = workspaceRootFromPagePath(resolved, env);
    const pageId = ws ? normalizePageId(`${ws.session}/${basename(ws.fileName, '.html')}`) : null;
    if (!ws || !pageId) {
      return { error: `Page not found inside managed pages folder: "${page}".` };
    }
    return { pageId, filePath: resolved, workspaceRoot: ws.workspaceRoot };
  }
  return null;
}

export function mcpStatePath(dir, pageId, opts = {}) {
  if (!dir || typeof dir !== 'string' || !dir.trim()) return null;
  const { filePath, workspace } = opts ?? {};
  const key = stateKeyForPage(pageId, filePath, { workspace });
  return key ? join(resolve(dir), 'mcp-state', `${key}.json`) : null;
}

export function readMcpState(pageId, env = process.env, { filePath, workspace } = {}) {
  const dirs = [amHome(env)];
  try {
    const tmp = checkedTempHome({ env });
    if (tmp && resolve(tmp) !== resolve(dirs[0])) dirs.push(tmp);
  } catch {
    // Ignore untrusted temp folder when reading state.
  }
  for (const dir of dirs) {
    const file = mcpStatePath(dir, pageId, { filePath, workspace });
    if (!file || !existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      return {};
    }
  }
  return {};
}

export function writeMcpState(pageId, nextState, env = process.env, { filePath, workspace } = {}) {
  const home = resolve(amHome(env));
  const primary = mcpStatePath(home, pageId, { filePath, workspace });
  if (!primary) {
    return { error: 'Invalid pageId or missing filePath for state persistence.' };
  }
  const json = JSON.stringify(nextState);
  if (Buffer.byteLength(json, 'utf8') > MAX_STATE_BYTES) {
    return { error: `State exceeds ${MAX_STATE_BYTES} bytes.` };
  }
  try {
    ensureHome(home);
    writeAtomic(primary, json, 0o600);
    return { file: primary, path: primary };
  } catch (e) {
    if (!isDenied(e)) throw e;
    const tmp = checkedTempHome({ create: true, env });
    const spare = mcpStatePath(tmp, pageId, { filePath, workspace });
    writeAtomic(spare, json, 0o600);
    return { file: spare, path: spare };
  }
}

export function mergeState(prev, patch) {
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

export function listManagedPages(env = process.env, config = null, limit = 50, { workspaceRoot, excludeGlobal = false } = {}) {
  const entries = [];
  const seen = new Set();
  const addEntry = (entry) => {
    const key = normalizeForCompare(entry.filePath);
    if (seen.has(key)) return;
    seen.add(key);
    entries.push(entry);
  };

  if (!excludeGlobal) {
    for (const folder of globalPageFolders(env, config)) {
      if (!isRealDir(folder)) continue;
      for (const name of safeReadDir(folder)) {
        if (!name.endsWith('.html') || name === '.html') continue;
        const filePath = resolve(folder, name);
        const info = lstatSync(filePath, { throwIfNoEntry: false });
        if (!info || info.isSymbolicLink() || !info.isFile()) continue;
        const pageId = normalizePageId(name);
        if (!pageId) continue;
        addEntry({
          pageId,
          fileName: name,
          filePath,
          session: null,
          workspaceRoot: null,
          workspaceName: null,
          scope: 'global',
          mtimeMs: info.mtimeMs,
        });
      }
    }
  }

  for (const { root, pagesRoot } of candidateWorkspaceRoots(env, { workspaceRoot, includeIndexed: true })) {
    if (!isRealDir(root) || !isRealDir(pagesRoot)) continue;
    for (const session of safeReadDir(pagesRoot)) {
      if (!SEGMENT_RE.test(session) || session.includes('..')) continue;
      const sessionDir = join(pagesRoot, session);
      if (!isRealDir(sessionDir)) continue;
      for (const fileName of safeReadDir(sessionDir)) {
        if (!fileName.endsWith('.html') || fileName === '.html') continue;
        const filePath = resolve(sessionDir, fileName);
        const info = lstatSync(filePath, { throwIfNoEntry: false });
        if (!info || info.isSymbolicLink() || !info.isFile()) continue;
        const pageId = normalizePageId(`${session}/${basename(fileName, '.html')}`);
        if (!pageId) continue;
        addEntry({
          pageId,
          fileName,
          filePath,
          session,
          workspaceRoot: root,
          workspaceName: basename(root) || root,
          scope: 'workspace',
          mtimeMs: info.mtimeMs,
        });
      }
    }
  }

  entries.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.pageId.localeCompare(a.pageId));
  return entries.slice(0, limit).map((item) => {
    let title = item.pageId;
    try {
      const html = readFileSync(item.filePath, 'utf8');
      title = readPageTitle(html) || item.pageId;
    } catch {
      // Keep pageId fallback if unreadable.
    }
    const state = readMcpState(item.pageId, env, {
      filePath: item.filePath,
      workspace: item.scope === 'workspace',
    });
    return {
      pageId: item.pageId,
      title,
      fileName: item.fileName,
      filePath: item.filePath,
      session: item.session,
      workspaceRoot: item.workspaceRoot,
      workspaceName: item.workspaceName,
      scope: item.scope,
      mtimeMs: item.mtimeMs,
      hasPendingFeedback: hasPendingFeedback(state),
    };
  });
}
