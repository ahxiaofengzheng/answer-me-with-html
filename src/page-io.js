// Shared page configuration, error formatting, path resolution, atomic writes, and panel patching used by CLI and MCP.
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, statSync, lstatSync, readdirSync, chmodSync, openSync, closeSync } from 'node:fs';
import { join, resolve, relative, isAbsolute, dirname, basename, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { parseDoc, ParseError, DraftErrors, frontmatterValue } from './parse.js';
import { renderDoc, RenderError, LintError } from './render.js';
import { formatWarning } from './lint/ste.js';
import { amHome, readConfig } from './config.js';
import { ensureHome, tempHome, checkedTempHome, UnsafeTempHome } from './home.js';
import { ensureWorkspacePagesDir, workspaceRootFromPagePath } from './workspaces.js';
import { renameOver, isDenied } from './sys.js';
import { loadMath } from './math-load.js';
import { replacePanel, PatchError } from './patch.js';
import { readPage } from './page.js';
import { readEmbeddedImages } from './images.js';
import { readEmbeddedCode } from './code.js';

export const MAX_LISTED_WARNINGS = 20;

export function count(n, noun) {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

export function themeWarnings({ fail, themes }) {
  themes.warnings.forEach((w) => fail(`! ${w}`));
}

export function loadConfig({ fail, env, themes }) {
  themeWarnings({ fail, themes });
  const config = readConfig(env, themes);
  if (config.warning) fail(`! ${config.warning}`);
  return config;
}

export function draftTitle(src) {
  const m = src.match(/^title:\s*["']?(.+?)["']?\s*$/m) ?? src.match(/^#\s+(.+)$/m);
  return m?.[1] ?? '';
}

export function nameSource({ file, title }) {
  return /[A-Za-z0-9]/.test(String(file ?? '')) ? file : title;
}

export function draftName(src) {
  return nameSource({ file: frontmatterValue(src, 'file'), title: draftTitle(src) });
}

const normalizeForCompare = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
const samePath = (a, b) => normalizeForCompare(a) === normalizeForCompare(b);

export function slug(title) {
  const s = String(title || '').replace(/[^A-Za-z0-9]+/g, '-').toLowerCase().replace(/^-+|-+$/g, '');
  if (!s) return 'page';
  if (s.length <= 24) return s;
  const cut = s.slice(0, 24);
  const at = cut.lastIndexOf('-');
  return at > 0 ? cut.slice(0, at) : cut;
}

/** Extract a lowercase ASCII [a-z0-9-]+ slug truncated at a word boundary, falling back when empty. */
export function englishSlug(raw, maxLen = 40, fallback = 'page') {
  if (typeof raw !== 'string') return fallback;
  const s = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!s) return fallback;
  if (maxLen <= 0) return fallback;
  if (s.length <= maxLen) return s;
  if (s[maxLen] === '-') return s.slice(0, maxLen).replace(/-+$/, '') || fallback;
  const cut = s.slice(0, maxLen);
  if (cut.endsWith('-')) return cut.replace(/-+$/, '') || fallback;
  const at = cut.lastIndexOf('-');
  return (at > 0 ? cut.slice(0, at) : cut) || fallback;
}

/** Format a Date as local YYYY-MM-DD for workspace session folder names. */
export function sessionDateStamp(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function stamp(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function unusedPagePath(file) {
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? file : file.replace(/\.html$/, `-${n}.html`);
    if (!existsSync(candidate) && !lstatSync(candidate, { throwIfNoEntry: false })) return candidate;
  }
}

function hasRegularHtmlFiles(dir) {
  const dirStat = lstatSync(dir, { throwIfNoEntry: false });
  if (!dirStat) return false;
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return true;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return true;
  }
  return entries.some((e) => {
    if (!e.name.endsWith('.html')) return false;
    const st = lstatSync(join(dir, e.name), { throwIfNoEntry: false });
    return Boolean(st && !st.isSymbolicLink() && st.isFile());
  });
}

/** Pick baseDir or baseDir-2, -3... when baseDir already holds regular .html files or cannot host a real directory. */
export function unusedDirPath(baseDir) {
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? baseDir : `${baseDir}-${n}`;
    if (!hasRegularHtmlFiles(candidate)) return candidate;
  }
}

/** Resolve the dated English session directory inside workspacePagesRoot, reusing valid bindings or disambiguating fallback names. */
export function resolveSessionDir(workspacePagesRoot, { session, topic, boundSessionDir, date } = {}) {
  const wsRoot = resolve(workspacePagesRoot);
  const cleanedSession = typeof session === 'string' ? session.replace(/[/\\]+/g, ' ').trim() : '';
  if (cleanedSession) {
    const dated = cleanedSession.match(/^(\d{4}-\d{2}-\d{2})-(.+)$/);
    const sessionName = dated
      ? `${dated[1]}-${englishSlug(dated[2], 40, 'session')}`
      : `${sessionDateStamp(date)}-${englishSlug(cleanedSession, 40, 'session')}`;
    return { sessionDir: join(wsRoot, sessionName), sessionName };
  }

  if (typeof boundSessionDir === 'string' && boundSessionDir.trim() !== '') {
    const resolvedBound = resolve(boundSessionDir);
    const info = lstatSync(resolvedBound, { throwIfNoEntry: false });
    if (samePath(dirname(resolvedBound), wsRoot) && basename(resolvedBound) && (!info || (!info.isSymbolicLink() && info.isDirectory()))) {
      return { sessionDir: resolvedBound, sessionName: basename(resolvedBound) };
    }
  }

  const rawTopic = typeof topic === 'string' ? topic.replace(/[/\\]+/g, ' ').trim() : '';
  const topicSlug = englishSlug(rawTopic, 40, '');
  const stampPrefix = sessionDateStamp(date);
  if (!topicSlug) {
    const sessionDir = unusedDirPath(join(wsRoot, `${stampPrefix}-session`));
    return { sessionDir, sessionName: basename(sessionDir) };
  }
  const sessionName = `${stampPrefix}-${topicSlug}`;
  return { sessionDir: join(wsRoot, sessionName), sessionName };
}

/** Return the next 1-based sequence number for <NN>-*.html files directly inside sessionDir, skipping symlinks. */
export function nextSequenceNumber(sessionDir) {
  const dirStat = lstatSync(sessionDir, { throwIfNoEntry: false });
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return 1;
  let entries;
  try {
    entries = readdirSync(sessionDir, { withFileTypes: true });
  } catch {
    return 1;
  }
  let max = 0;
  for (const entry of entries) {
    if (!entry.name.endsWith('.html')) continue;
    const st = lstatSync(join(sessionDir, entry.name), { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    const m = entry.name.match(/^(\d{2,})-/);
    if (!m) continue;
    const n = Number.parseInt(m[1], 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return max + 1;
}

/** Resolve and prepare the next sequential workspace HTML path, initializing <workspaceRoot>/.answer-me-with-html/.gitignore. */
export function workspaceOutputPath(workspaceRoot, { title, file, session, boundSessionDir, env = process.env, fail, date } = {}) {
  const ensured = ensureWorkspacePagesDir(workspaceRoot, env);
  if (!ensured.ok) {
    fail?.(`✗ Cannot prepare workspace pages directory: ${ensured.error}`);
    return null;
  }
  const topicCandidate = englishSlug(title, 40, '') ? title : file;
  const { sessionDir } = resolveSessionDir(ensured.workspacePagesRoot, {
    session,
    topic: topicCandidate,
    boundSessionDir,
    date,
  });
  try {
    mkdirSync(sessionDir, { recursive: true });
    const dirStat = lstatSync(sessionDir, { throwIfNoEntry: false });
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      fail?.(`✗ Session folder is not a real directory: ${sessionDir}`);
      return null;
    }
  } catch (e) {
    fail?.(`✗ Cannot create session folder ${sessionDir}: ${e.message}`);
    return null;
  }
  const seq = String(nextSequenceNumber(sessionDir)).padStart(2, '0');
  const fileSlug = englishSlug(nameSource({ file, title }), 40, 'page');
  const filePath = unusedPagePath(join(sessionDir, `${seq}-${fileSlug}.html`));
  return { filePath, sessionDir, workspacePagesRoot: ensured.workspacePagesRoot };
}

export function outputPath(dir, title, opts, { env, io, fail }, folder = join(amHome(env), dir)) {
  if (opts.out) {
    const file = resolve(io.cwd ?? process.cwd(), opts.out);
    if (statSync(file, { throwIfNoEntry: false })?.isDirectory()) {
      fail('✗ -o names a folder; give a file path, for example -o page.html');
      return null;
    }
    return file;
  }
  const file = join(folder, `${slug(title)}-${stamp(new Date(io.now?.() ?? Date.now()))}.html`);
  return opts.replace === undefined ? unusedPagePath(file) : file;
}

export const inside = (dir, target) => {
  const rel = relative(resolve(dir), resolve(target));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

export function modeOf(path) {
  try {
    return statSync(path, { throwIfNoEntry: false })?.mode;
  } catch (e) {
    if (!isDenied(e)) throw e;
    return 0o600;
  }
}

// Atomically overwrite target inside a managed folder using an exclusive temp file + renameOver.
export function writeAtomic(file, content, defaultMode = 0o600, modeFrom = null) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const existingMode = (modeFrom && modeOf(modeFrom)) ?? statSync(file, { throwIfNoEntry: false })?.mode;
  const openMode = existingMode === undefined ? defaultMode : 0o600;
  let fd = null;
  let created = false;
  try {
    fd = openSync(tmp, 'wx', openMode);
    created = true;
    writeFileSync(fd, content);
    closeSync(fd);
    fd = null;
    if (existingMode !== undefined) chmodSync(tmp, existingMode & 0o777);
    renameOver(tmp, file);
  } finally {
    if (fd !== null) closeSync(fd);
    if (created) rmSync(tmp, { force: true });
  }
}

export function writePage(file, html, env, pages = join(amHome(env), 'pages'), modeFrom = null) {
  const home = resolve(amHome(env));
  const path = resolve(file);
  if (inside(home, path)) ensureHome(home);
  mkdirSync(dirname(file), { recursive: true });
  if (!inside(pages, path)) return writeFileSync(file, html);
  writeAtomic(file, html, 0o666, modeFrom);
}

export function savePage(html, file, { fallback, inPlace, pages, modeFrom }, { fail, env }) {
  const home = amHome(env);
  const pageRoot = pages ?? join(home, 'pages');
  const inHome = inside(home, file);
  const hint = (path) => {
    if (inPlace) return 'Copy the page to a folder this session can write to and patch the copy';
    return inHome
      ? `If this session can write only inside the workspace, run the command again with -o "<workspace>/.tmp/answers/${basename(path)}"`
      : 'Give -o a file in a folder this session can write to';
  };
  const refuse = (path, e) => fail(`✗ Cannot write the page: permission denied (${e.code}) ${path}. ${hint(path)}`);
  try {
    writePage(file, html, env, pageRoot, modeFrom);
    return { file };
  } catch (e) {
    if (!isDenied(e)) throw e;
    if (!(fallback && inHome)) return refuse(file, e), null;
    const spare = join(tempHome(), fallback, basename(file));
    try {
      checkedTempHome({ create: true });
      writePage(spare, html, env, join(tempHome(), 'pages'), modeFrom);
      return { file: spare, notice: `  ! ${home} is not writable (${e.code}): saved in the temporary folder, which the system may clear` };
    } catch (t) {
      if (t instanceof UnsafeTempHome) fail(`✗ Cannot write the page: ${home} is not writable (${e.code}) and ${t.dir} is not a private folder of this user. Give -o a file in a folder this session can write to`);
      else if (isDenied(t)) refuse(spare, t);
      else throw t;
      return null;
    }
  }
}

export function removeEarlier(file, { fail }) {
  try {
    rmSync(file, { force: true });
  } catch (e) {
    if (!isDenied(e)) throw e;
    fail(`! Kept the earlier page ${file} (permission denied, ${e.code})`);
  }
}

/** Resolve a managed global or 2-level workspace .html page path, rejecting symlinks and out-of-scope paths. */
export function pagePath(arg, ctx, pages = join(amHome(ctx?.env), 'pages'), { workspaceRoot, allowWorkspace = true } = {}) {
  if (typeof arg !== 'string' || !arg.trim()) return false;
  const { env, io } = ctx ?? {};
  const path = resolve(io?.cwd ?? process.cwd(), arg);
  const name = basename(path);
  if (!name.endsWith('.html') || name === '.html') return false;

  const folders = [resolve(pages), resolve(tempHome(env), 'pages')];
  const parent = dirname(path);
  if (folders.some((f) => samePath(f, parent))) {
    const dirStat = lstatSync(parent, { throwIfNoEntry: false });
    if (dirStat && (dirStat.isSymbolicLink() || !dirStat.isDirectory())) return false;
    const fileStat = lstatSync(path, { throwIfNoEntry: false });
    if (fileStat && (fileStat.isSymbolicLink() || !fileStat.isFile())) return false;
    return path;
  }

  if (!allowWorkspace) return false;
  const ws = workspaceRootFromPagePath(path, env);
  if (!ws) return false;
  if (workspaceRoot && typeof workspaceRoot === 'string') {
    const rootStat = lstatSync(resolve(workspaceRoot), { throwIfNoEntry: false });
    if (samePath(ws.workspaceRoot, workspaceRoot) && rootStat && (rootStat.isSymbolicLink() || !rootStat.isDirectory())) {
      return false;
    }
  }
  return path;
}

export const hasRetryWarnings = (result) => result.warnings.length > 0 || (result.stats.codeWarnings ?? []).length > 0 || (result.stats.refWarnings ?? []).length > 0 || (result.stats.mathWarnings ?? []).length > 0;
export const hasWarnings = (result) => hasRetryWarnings(result) || (result.stats.componentWarnings ?? []).length > 0 || (result.stats.htmlWarnings ?? []).length > 0;

// Whether to open automatically: --open forces it > --no-open > AM_NO_OPEN (not 0) > CI environment > config open.
export function shouldOpen(opts, env, config) {
  if (opts.open) return true;
  if (opts['no-open']) return false;
  if (env.AM_NO_OPEN && env.AM_NO_OPEN !== '0') return false;
  if (env.CI) return false;
  return config.open !== false;
}

export function summaryLine(result) {
  const { meta, stats } = result;
  if (result.beats !== undefined) {
    return `video · ${meta.theme} · ${count(stats.panels, 'scene')} · ${count(result.beats, 'beat')} · ${result.duration.toFixed(1)}s · voice: ${result.voiceName}`;
  }
  const comps = Object.entries(stats.components).map(([k, v]) => `${k}×${v}`).join(' ');
  return `${meta.template} · ${meta.theme} · ${count(stats.panels, 'panel')}${comps ? ` · ${comps}` : ''}`;
}

export function formatWarningLines(result) {
  const lines = [];
  const long = result.stats.codeWarnings ?? [];
  if (long.length) {
    lines.push(`  code ${count(long.length, 'warning')} (trim the block and run again, or keep it if every line matters):`);
    long.forEach((w) => lines.push(`  L${w.line} [${w.rule}] ${w.message}`));
  }
  const refs = result.stats.refWarnings ?? [];
  if (refs.length) {
    lines.push(`  refs ${count(refs.length, 'warning')} (fix the path or the lines and run again; keep it if the path is from another project):`);
    refs.slice(0, MAX_LISTED_WARNINGS).forEach((w) => lines.push(`  L${w.line} [${w.rule}] ${w.message}`));
    if (refs.length > MAX_LISTED_WARNINGS) lines.push(`  … ${refs.length - MAX_LISTED_WARNINGS} more`);
  }
  const comps = result.stats.componentWarnings ?? [];
  if (comps.length) {
    lines.push(`  diagram ${count(comps.length, 'warning')} (the page is written; fix the draft if that is not what you meant):`);
    [...comps].sort((a, b) => a.line - b.line).slice(0, MAX_LISTED_WARNINGS).forEach((w) => lines.push(`  L${w.line} [${w.component}] ${w.message}`));
    if (comps.length > MAX_LISTED_WARNINGS) lines.push(`  … ${comps.length - MAX_LISTED_WARNINGS} more`);
  }
  const html = result.stats.htmlWarnings ?? [];
  const htmlLines = [...new Set([...html].sort((a, b) => a.line - b.line).map((w) => `L${w.line} [html] ${w.message}`))];
  if (htmlLines.length) {
    lines.push(`  html ${count(htmlLines.length, 'warning')} (the page differs from the draft here; fix the draft if that is not what you meant):`);
    htmlLines.slice(0, MAX_LISTED_WARNINGS).forEach((l) => lines.push(`  ${l}`));
    if (htmlLines.length > MAX_LISTED_WARNINGS) lines.push(`  … ${htmlLines.length - MAX_LISTED_WARNINGS} more`);
  }
  const math = result.stats.mathWarnings ?? [];
  if (math.length) {
    lines.push(`  math ${count(math.length, 'warning')} (the page is written; fix the TeX and render again):`);
    [...math].sort((a, b) => a.line - b.line).slice(0, MAX_LISTED_WARNINGS).forEach((w) => lines.push(`  L${w.line} [math] ${w.message}`));
    if (math.length > MAX_LISTED_WARNINGS) lines.push(`  … ${math.length - MAX_LISTED_WARNINGS} more`);
  }
  if (result.meta.style === 'off') {
    lines.push('  STE check is off');
  } else if (!result.warnings.length) {
    lines.push('  STE ✓ 0 warnings');
  } else {
    lines.push(`  STE ${count(result.warnings.length, 'warning')} (fix the draft and run again):`);
    result.warnings.slice(0, MAX_LISTED_WARNINGS).forEach((w) => lines.push(`  ${formatWarning(w)}`));
    if (result.warnings.length > MAX_LISTED_WARNINGS) lines.push(`  … ${result.warnings.length - MAX_LISTED_WARNINGS} more; run am lint to see all`);
  }
  return lines;
}

export function reportItem(e, fail) {
  if (e instanceof RenderError) {
    fail(`✗ L${e.line} [${e.component}] ${e.message}`);
    if (e.example) fail(`  Correct example:\n${e.example.replace(/^/gm, '    ')}`);
    fail(`  Full syntax: am help ${e.component}`);
    return true;
  }
  if (e instanceof ParseError) {
    fail(`✗ ${e.line ? `L${e.line} ` : ''}Cannot parse the draft: ${e.message}`);
    if (e.example) fail(`  Correct example:\n${e.example.replace(/^/gm, '    ')}`);
    return true;
  }
  return false;
}

export function reportError(e, fail) {
  if (e instanceof DraftErrors) {
    e.errors.slice(0, MAX_LISTED_WARNINGS).forEach((item) => reportItem(item, fail));
    if (e.errors.length > MAX_LISTED_WARNINGS) fail(`  … ${e.errors.length - MAX_LISTED_WARNINGS} more`);
    fail(`✗ ${e.errors.length} errors in the draft; no page was written`);
    return 1;
  }
  if (reportItem(e, fail)) return 1;
  if (e instanceof LintError) {
    fail(`✗ ${e.message}; no page was written:`);
    e.warnings.forEach((w) => fail(`  ${formatWarning(w)}`));
    return 1;
  }
  throw e;
}

export const isDraftError = (e) => e instanceof DraftErrors || e instanceof RenderError || e instanceof LintError || (e instanceof ParseError && e.line > 0);

// Replace one ## panel in an existing non-video HTML document and re-render with preserved settings/media.
export async function patchHtmlPage({ html, panel, content, overrides = {}, themes, config, cwd, codeDir, update }) {
  const page = readPage(html);
  if (page.source == null) return { error: 'The page has no #am-source, so the source draft cannot be recovered', code: 1 };
  if (page.video) return { error: 'Video pages cannot be patched over MCP; use am patch in the terminal', code: 2 };
  const problem = themes.problem(page.theme, 'page');
  if (problem && !overrides.theme) {
    return { error: `The page uses theme "${page.theme}", which is not installed or cannot be used (${problem}); choose another theme`, code: 1 };
  }
  let patched;
  try {
    patched = replacePanel(page.source, panel, content);
  } catch (e) {
    if (!(e instanceof PatchError)) throw e;
    return { error: e.message, code: 1 };
  }
  const merged = {
    template: overrides.template ?? page.template,
    theme: overrides.theme ?? page.theme,
    mode: overrides.mode ?? page.mode,
    style: overrides.style ?? page.style,
  };
  await loadMath(patched);
  const { theme, mode, style } = config.values;
  const result = renderDoc(patched, merged, { theme, mode, style }, {
    themes,
    previousLanguage: page.lang,
    baseDir: cwd,
    codeDir: codeDir ?? cwd,
    knownImages: readEmbeddedImages(html),
    knownCode: readEmbeddedCode(html),
    update,
    closeAfter: config.values.close_after_reply,
    commentsOpen: config.values.comments_open,
    colophon: config.values.colophon,
    scale: page.scale,
    resize: page.resize,
  });
  return { result, patched };
}
