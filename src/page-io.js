// Shared page configuration, error formatting, path resolution, atomic writes, and panel patching used by CLI and MCP.
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, statSync, chmodSync, openSync, closeSync } from 'node:fs';
import { join, resolve, relative, isAbsolute, dirname, basename, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { parseDoc, ParseError, DraftErrors, frontmatterValue } from './parse.js';
import { renderDoc, RenderError, LintError } from './render.js';
import { formatWarning } from './lint/ste.js';
import { amHome, readConfig } from './config.js';
import { ensureHome, tempHome, checkedTempHome, UnsafeTempHome } from './home.js';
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

export function slug(title) {
  const s = String(title || '').replace(/[^A-Za-z0-9]+/g, '-').toLowerCase().replace(/^-+|-+$/g, '');
  if (!s) return 'page';
  if (s.length <= 24) return s;
  const cut = s.slice(0, 24);
  const at = cut.lastIndexOf('-');
  return at > 0 ? cut.slice(0, at) : cut;
}

export function stamp(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function unusedPagePath(file) {
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? file : file.replace(/\.html$/, `-${n}.html`);
    if (!existsSync(candidate)) return candidate;
  }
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

export function pagePath(arg, { env, io }, pages = join(amHome(env), 'pages')) {
  const path = resolve(io.cwd ?? process.cwd(), arg);
  const folders = [resolve(pages), resolve(tempHome(), 'pages')];
  return folders.includes(dirname(path)) && basename(path).endsWith('.html') ? path : false;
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
export async function patchHtmlPage({ html, panel, content, overrides = {}, themes, config, cwd, update }) {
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
    codeDir: cwd,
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
