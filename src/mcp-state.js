// Shared disk-backed page lookup and MCP state persistence helpers for src/mcp.js and src/mcp-broker.js.
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { amHome, pagesDir } from './config.js';
import { ensureHome, checkedTempHome } from './home.js';
import { isDenied } from './sys.js';
import { readPageTitle } from './page.js';
import { computePending } from './runtime/reply-pending.js';
import { inside, writeAtomic, pagePath } from './page-io.js';
import { MAX_STATE_BYTES } from './serve-core.js';

export { MAX_STATE_BYTES };

export function normalizePageId(raw) {
  const clean = String(raw ?? '').trim().replace(/\.html$/i, '');
  if (!clean || !/^[A-Za-z0-9._-]+$/.test(clean) || clean.startsWith('.') || clean.includes('..')) return null;
  return clean;
}

export function pageIdFromFile(file) {
  return basename(file, '.html');
}

export function managedPageFolders(env, config) {
  const folders = [resolve(pagesDir(env, config))];
  try {
    const tmp = checkedTempHome({ env });
    if (tmp) {
      const tmpPages = resolve(tmp, 'pages');
      if (!folders.includes(tmpPages)) folders.push(tmpPages);
    }
  } catch {
    // Ignore untrusted temp folder when scanning.
  }
  return folders;
}

export function findPageById(rawId, env, config) {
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

export function resolveExplicitPage({ page, page_id }, env, config, cwd) {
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

export function mcpStatePath(home, pageId) {
  return join(resolve(home), 'mcp-state', `${pageId}.json`);
}

export function readMcpState(pageId, env) {
  const dirs = [amHome(env)];
  try {
    const tmp = checkedTempHome({ env });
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

export function writeMcpState(pageId, nextState, env) {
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
    const tmp = checkedTempHome({ create: true, env });
    const spare = mcpStatePath(tmp, pageId);
    writeAtomic(spare, json, 0o600);
    return { file: spare };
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

export function listManagedPages(env, config, limit = 50) {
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
