// Workspace root resolution, .answer-me-with-html/.gitignore initialization, and <amHome>/workspaces.json index.
import {
  lstatSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { amHome } from './config.js';
import { ensureHome, tempHome } from './home.js';
import { isDenied, renameOver } from './sys.js';

const WS_DIR_NAME = '.answer-me-with-html';
const MAX_WORKSPACES = 50;

/** Normalize a filesystem path for cross-platform equality comparisons (lowercased on win32). */
export const normalizeForCompare = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
/** Return true when two filesystem paths resolve to the same location. */
export const samePath = (a, b) => normalizeForCompare(a) === normalizeForCompare(b);

function isDir(p) {
  const info = lstatSync(p, { throwIfNoEntry: false });
  return Boolean(info && !info.isSymbolicLink() && info.isDirectory());
}

function tryRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

function homeCandidates(env = process.env) {
  return [homedir(), env?.HOME, env?.USERPROFILE]
    .filter((v) => typeof v === 'string' && v.trim() !== '')
    .map((v) => resolve(v.trim()));
}

function buildExcludedSet(env = process.env) {
  const homes = homeCandidates(env);
  const temps = [tmpdir(), env?.TMPDIR, env?.TEMP, env?.TMP, tempHome(env), tempHome()]
    .filter((v) => typeof v === 'string' && v.trim() !== '')
    .map((v) => v.trim());
  const system = [
    env?.SystemRoot,
    process.env.SystemRoot,
    '/usr',
    '/etc',
    '/Windows',
    ...(process.platform === 'win32' ? ['C:\\Windows'] : []),
  ].filter((v) => typeof v === 'string' && v.trim() !== '');

  const candidates = [
    ...homes,
    ...homes.flatMap((h) => [join(h, 'Desktop'), join(h, 'Downloads')]),
    amHome(env),
    ...temps,
    ...system,
  ];
  const excludedSet = new Set();
  for (const candidate of candidates) {
    const res = resolve(candidate);
    excludedSet.add(normalizeForCompare(res));
    const real = tryRealpath(res);
    if (real) excludedSet.add(normalizeForCompare(real));
  }
  return excludedSet;
}

function isExcludedWithSet(dir, excludedSet) {
  if (!dir || typeof dir !== 'string') return true;
  const resolved = resolve(dir);
  const real = tryRealpath(resolved);
  for (const form of [resolved, real].filter(Boolean)) {
    if (samePath(form, parse(form).root)) return true;
    if (excludedSet.has(normalizeForCompare(form))) return true;
  }
  return false;
}

// Check that <root>/.answer-me-with-html is absent or a real non-symlink directory.
function hasValidWorkspaceSlot(root) {
  const info = lstatSync(join(resolve(root), WS_DIR_NAME), { throwIfNoEntry: false });
  return !info || (!info.isSymbolicLink() && info.isDirectory());
}

// Check that <root>/.answer-me-with-html exists as a real non-symlink directory.
function hasExistingWorkspaceSlot(root) {
  const info = lstatSync(join(resolve(root), WS_DIR_NAME), { throwIfNoEntry: false });
  return Boolean(info && !info.isSymbolicLink() && info.isDirectory());
}

/** Return true when dir is a filesystem, home, Desktop, Downloads, temp, or system bare root that must never host .answer-me-with-html. */
export function isExcludedWorkspaceRoot(dir, env = process.env) {
  if (!dir || typeof dir !== 'string') return true;
  return isExcludedWithSet(dir, buildExcludedSet(env));
}

// Walk upward from an existing directory looking for .git (directory or worktree file), stopping strictly before home and excluded roots.
function findGitRootRaw(startDir, env = process.env) {
  let cur = resolve(startDir);
  if (!statSync(cur, { throwIfNoEntry: false })?.isDirectory()) return null;
  const homes = homeCandidates(env);
  const excludedSet = buildExcludedSet(env);
  while (true) {
    if (isExcludedWithSet(cur, excludedSet) || homes.some((h) => samePath(cur, h))) return null;
    if (isDir(cur)) {
      const gitStat = lstatSync(join(cur, '.git'), { throwIfNoEntry: false });
      if (gitStat && (gitStat.isDirectory() || gitStat.isFile())) return cur;
    }
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function findGitRoot(startDir, env = process.env) {
  const root = findGitRootRaw(startDir, env);
  return root && hasValidWorkspaceSlot(root) ? root : null;
}

function parseMcpRoot(entry, cwd) {
  const raw = typeof entry === 'string' ? entry : entry?.uri;
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^file:/i.test(trimmed)) {
    try {
      return resolve(fileURLToPath(trimmed));
    } catch {
      return null;
    }
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]{1,}:/.test(trimmed)) return null;
  return resolve(cwd, trimmed);
}

function isInsideOrSame(parentDir, childDir) {
  const rel = relative(resolve(parentDir), resolve(childDir));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function orderMcpRoots(mcpRoots, cwd) {
  const parsed = mcpRoots.map((entry) => parseMcpRoot(entry, cwd)).filter(Boolean);
  const enclosing = [];
  const others = [];
  for (const r of parsed) {
    (isInsideOrSame(r, cwd) ? enclosing : others).push(r);
  }
  return [...enclosing, ...others];
}

/** Resolve the active workspace root from explicit projectDir or auto-detected draftPath, mcpRoots, and cwd. */
export function resolveWorkspaceRoot({ projectDir, draftPath, mcpRoots, cwd = process.cwd(), env = process.env } = {}) {
  const baseCwd = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : process.cwd();
  if (projectDir !== undefined && projectDir !== null && String(projectDir).trim() !== '') {
    const target = resolve(baseCwd, String(projectDir).trim());
    if (isExcludedWorkspaceRoot(target, env) || !isDir(target)) return null;
    const gitRoot = findGitRootRaw(target, env);
    const chosen = gitRoot ?? target;
    return hasValidWorkspaceSlot(chosen) ? chosen : null;
  }

  if (draftPath !== undefined && draftPath !== null && String(draftPath).trim() !== '') {
    const fromDraft = findGitRoot(dirname(resolve(baseCwd, String(draftPath).trim())), env);
    if (fromDraft) return fromDraft;
  }

  if (Array.isArray(mcpRoots)) {
    for (const candidate of orderMcpRoots(mcpRoots, baseCwd)) {
      const fromRoot = findGitRoot(candidate, env);
      if (fromRoot) return fromRoot;
    }
  }

  if (typeof cwd === 'string' && cwd.trim() !== '') {
    return findGitRoot(resolve(cwd.trim()), env);
  }
  return null;
}

/** Create <workspaceRoot>/.answer-me-with-html and initialize .gitignore ('*\n') without overwriting an existing one. */
export function ensureWorkspacePagesDir(workspaceRoot, env = process.env) {
  if (!workspaceRoot || typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
    return { ok: false, workspacePagesRoot: '', error: 'Missing workspace root' };
  }
  const root = resolve(workspaceRoot.trim());
  const workspacePagesRoot = join(root, WS_DIR_NAME);
  try {
    if (isExcludedWorkspaceRoot(root, env) || !isDir(root)) {
      return { ok: false, workspacePagesRoot, error: `Invalid workspace root: ${root}` };
    }
    const existing = lstatSync(workspacePagesRoot, { throwIfNoEntry: false });
    if (existing && (existing.isSymbolicLink() || !existing.isDirectory())) {
      return { ok: false, workspacePagesRoot, error: `${workspacePagesRoot} is not a real directory` };
    }
    mkdirSync(workspacePagesRoot, { recursive: true });
    const created = lstatSync(workspacePagesRoot, { throwIfNoEntry: false });
    if (!created || created.isSymbolicLink() || !created.isDirectory()) {
      return { ok: false, workspacePagesRoot, error: `${workspacePagesRoot} is not a real directory` };
    }
  } catch (e) {
    return { ok: false, workspacePagesRoot, error: e.message, denied: isDenied(e) };
  }
  try {
    writeFileSync(join(workspacePagesRoot, '.gitignore'), '*\n', { flag: 'wx' });
  } catch (e) {
    if (e.code !== 'EEXIST') {
      return { ok: false, workspacePagesRoot, error: e.message, denied: isDenied(e) };
    }
  }
  return { ok: true, workspacePagesRoot };
}

/** Return the 12-char lowercase hex SHA-256 key for a workspace root path. */
export function workspaceKey(workspaceRoot) {
  return createHash('sha256').update(normalizeForCompare(workspaceRoot)).digest('hex').slice(0, 12);
}

/** Return the path to <amHome>/workspaces.json. */
export function workspaceIndexPath(env = process.env) {
  return join(amHome(env), 'workspaces.json');
}

/** Read, validate, deduplicate, and prune the global workspace index, sorted newest lastUsedAt first. */
export function readWorkspaceIndex(env = process.env) {
  const file = workspaceIndexPath(env);
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
  const entries = Array.isArray(raw?.workspaces) ? raw.workspaces : [];
  const excludedSet = buildExcludedSet(env);
  const byPath = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry.root !== 'string' || !entry.root.trim()) continue;
    const root = resolve(entry.root);
    try {
      if (isExcludedWithSet(root, excludedSet) || !isDir(root) || !hasValidWorkspaceSlot(root)) continue;
    } catch {
      continue;
    }
    const lastUsedAt = Number.isFinite(entry.lastUsedAt) ? entry.lastUsedAt : 0;
    const id = normalizeForCompare(root);
    const prev = byPath.get(id);
    if (!prev || lastUsedAt > prev.lastUsedAt) {
      byPath.set(id, {
        root,
        key: workspaceKey(root),
        name: basename(root) || root,
        lastUsedAt,
      });
    }
  }
  return [...byPath.values()]
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
    .slice(0, MAX_WORKSPACES);
}

function writeIndexAtomic(file, data) {
  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let fd = null;
  let created = false;
  try {
    fd = openSync(tmp, 'wx', 0o600);
    created = true;
    writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`);
    closeSync(fd);
    fd = null;
    renameOver(tmp, file);
  } finally {
    if (fd !== null) closeSync(fd);
    if (created) rmSync(tmp, { force: true });
  }
}

/** Record or bump a workspace root in <amHome>/workspaces.json atomically with mode 0600. */
export function registerWorkspace(workspaceRoot, env = process.env) {
  if (env?.AM_NO_WORKSPACE_INDEX === '1') return false;
  if (!workspaceRoot || typeof workspaceRoot !== 'string') return false;
  const root = resolve(workspaceRoot);
  if (isExcludedWorkspaceRoot(root, env) || !isDir(root) || !hasExistingWorkspaceSlot(root)) {
    return false;
  }
  const entry = {
    root,
    key: workspaceKey(root),
    name: basename(root) || root,
    lastUsedAt: Date.now(),
  };
  const rest = readWorkspaceIndex(env).filter((item) => !samePath(item.root, root));
  const workspaces = [entry, ...rest]
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
    .slice(0, MAX_WORKSPACES);
  try {
    ensureHome(amHome(env));
    writeIndexAtomic(workspaceIndexPath(env), { version: 1, workspaces });
    return true;
  } catch (e) {
    if (isDenied(e)) return false;
    throw e;
  }
}

/** Resolve a 12-char workspace key using extraRoots first, then the global workspace index. */
export function workspaceForKey(key, env = process.env, extraRoots = []) {
  if (!key || typeof key !== 'string') return null;
  for (const extra of extraRoots ?? []) {
    if (!extra || typeof extra !== 'string') continue;
    const root = resolve(extra);
    if (!isExcludedWorkspaceRoot(root, env) && workspaceKey(root) === key && isDir(root) && hasValidWorkspaceSlot(root)) {
      return root;
    }
  }
  const match = readWorkspaceIndex(env).find((item) => item.key === key);
  return match ? match.root : null;
}

/** Parse <workspaceRoot>/.answer-me-with-html/<session>/<file>.html, rejecting symlinks, excluded roots, and invalid depths. */
export function workspaceRootFromPagePath(filePath, env = process.env) {
  if (!filePath || typeof filePath !== 'string') return null;
  const resolvedFile = resolve(filePath);
  const fileName = basename(resolvedFile);
  if (!fileName.endsWith('.html') || fileName === '.html') return null;
  const sessionDir = dirname(resolvedFile);
  const session = basename(sessionDir);
  if (!session || session === '.' || session === '..') return null;
  const workspacePagesRoot = dirname(sessionDir);
  if (basename(workspacePagesRoot) !== WS_DIR_NAME) return null;
  const workspaceRoot = dirname(workspacePagesRoot);
  if (!workspaceRoot || samePath(workspaceRoot, workspacePagesRoot)) return null;
  if (isExcludedWorkspaceRoot(workspaceRoot, env)) return null;

  const rootStat = lstatSync(workspaceRoot, { throwIfNoEntry: false });
  if (rootStat && (rootStat.isSymbolicLink() || !rootStat.isDirectory())) return null;
  const pagesStat = lstatSync(workspacePagesRoot, { throwIfNoEntry: false });
  if (pagesStat && (pagesStat.isSymbolicLink() || !pagesStat.isDirectory())) return null;
  const sessionStat = lstatSync(sessionDir, { throwIfNoEntry: false });
  if (sessionStat && (sessionStat.isSymbolicLink() || !sessionStat.isDirectory())) return null;
  const fileStat = lstatSync(resolvedFile, { throwIfNoEntry: false });
  if (fileStat && (fileStat.isSymbolicLink() || !fileStat.isFile())) return null;

  return { workspaceRoot, workspacePagesRoot, session, fileName };
}
