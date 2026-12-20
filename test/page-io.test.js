import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, basename, dirname } from 'node:path';
import {
  englishSlug,
  sessionDateStamp,
  resolveSessionDir,
  nextSequenceNumber,
  workspaceOutputPath,
  pagePath,
  patchHtmlPage,
} from '../src/page-io.js';
import { readConfig } from '../src/config.js';
import { loadThemes } from '../src/themes/registry.js';
import { renderDoc } from '../src/render.js';
import { tempHome } from '../src/home.js';

const isWin = process.platform === 'win32';
const HOME_VARS = ['HOME', 'USERPROFILE'];

function makeDirLink(target, linkPath) {
  symlinkSync(target, linkPath, isWin ? 'junction' : 'dir');
}

const canDirLink = (() => {
  const probe = mkdtempSync(join(tmpdir(), 'am-pio-dlink-'));
  const target = join(probe, 't');
  mkdirSync(target);
  try {
    makeDirLink(target, join(probe, 'l'));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

const canFileLink = (() => {
  const probe = mkdtempSync(join(tmpdir(), 'am-pio-flink-'));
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

const skipDirLinks = canDirLink ? false : 'cannot create directory links/symlinks in this environment';
const skipFileLinks = canFileLink ? false : 'cannot create file symlinks in this environment';

let tmp;
let fakeHome;
let env;
let savedHome;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'am-page-io-'));
  savedHome = HOME_VARS.map((k) => process.env[k]);
  fakeHome = join(tmp, 'user-home');
  mkdirSync(fakeHome, { recursive: true });
  for (const k of HOME_VARS) process.env[k] = fakeHome;
  env = { HOME: fakeHome, USERPROFILE: fakeHome, AM_HOME: join(fakeHome, '.answer-me-with-html') };
});

afterEach(() => {
  HOME_VARS.forEach((k, i) => {
    if (savedHome[i] === undefined) delete process.env[k];
    else process.env[k] = savedHome[i];
  });
  rmSync(tmp, { recursive: true, force: true });
});

test('englishSlug: extracts ASCII slugs, trims cleanly at word boundary, and falls back safely', () => {
  assert.equal(englishSlug('DSH 架构 & Broker Design'), 'dsh-broker-design');
  assert.equal(englishSlug('中文标题'), 'page');
  assert.equal(englishSlug('中文标题', 40, 'session'), 'session');
  assert.equal(englishSlug(''), 'page');
  assert.equal(englishSlug('   ---   ', 40, 'session'), 'session');
  assert.equal(englishSlug(null), 'page');
  assert.equal(englishSlug(undefined, 40, 'session'), 'session');
  assert.equal(englishSlug({}), 'page');
  assert.equal(englishSlug(12345), 'page');

  const longTitle = 'alpha beta gamma delta epsilon zeta eta theta iota';
  const slug40 = englishSlug(longTitle, 40);
  assert.ok(slug40.length <= 40, `length ${slug40.length} <= 40`);
  assert.ok(!slug40.endsWith('-'), 'no trailing hyphen');
  assert.equal(slug40, 'alpha-beta-gamma-delta-epsilon-zeta-eta');

  const exactBoundary = englishSlug('alpha beta gamma delta', 10);
  assert.equal(exactBoundary, 'alpha-beta');

  const singleLongToken = 'superlongwordwithoutanyhyphensatall1234567890extra';
  const hardCut = englishSlug(singleLongToken, 40);
  assert.equal(hardCut.length, 40);
  assert.equal(hardCut, singleLongToken.slice(0, 40));
});

test('sessionDateStamp: formats local YYYY-MM-DD deterministically and guards invalid Dates', () => {
  assert.equal(sessionDateStamp(new Date(2026, 0, 5, 8, 9, 10)), '2026-01-05');
  assert.equal(sessionDateStamp(new Date(2026, 11, 20, 23, 59, 59)), '2026-12-20');
  const today = sessionDateStamp(new Date());
  assert.match(today, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(sessionDateStamp(new Date('not-a-date')), today);
  assert.equal(sessionDateStamp('not-a-date'), today);
  assert.equal(sessionDateStamp(null), today);
});

test('resolveSessionDir: builds dated English folders, preserves date prefix, sanitizes separators, and reuses boundSessionDir', () => {
  const wsPages = join(tmp, 'repo', '.answer-me-with-html');
  mkdirSync(wsPages, { recursive: true });
  const date = new Date(2026, 11, 20, 10, 0, 0);

  assert.deepEqual(resolveSessionDir(wsPages, { topic: 'DSH 架构 & Broker Design', date }), {
    sessionDir: join(wsPages, '2026-12-20-dsh-broker-design'),
    sessionName: '2026-12-20-dsh-broker-design',
  });

  assert.deepEqual(resolveSessionDir(wsPages, { session: '2026-12-20-Custom Topic', date }), {
    sessionDir: join(wsPages, '2026-12-20-custom-topic'),
    sessionName: '2026-12-20-custom-topic',
  });

  const traversed = resolveSessionDir(wsPages, { session: '../a/b\\c/Topic', date });
  assert.equal(dirname(traversed.sessionDir), resolve(wsPages));
  assert.ok(!traversed.sessionName.includes('/') && !traversed.sessionName.includes('\\'));
  assert.equal(traversed.sessionName, '2026-12-20-a-b-c-topic');

  const bound = join(wsPages, '2026-12-19-active-topic');
  mkdirSync(bound, { recursive: true });
  assert.deepEqual(resolveSessionDir(wsPages, { boundSessionDir: bound, topic: 'Other Topic', date }), {
    sessionDir: resolve(bound),
    sessionName: '2026-12-19-active-topic',
  });

  // Invalid boundSessionDir outside workspacePagesRoot is ignored
  const outside = join(tmp, 'outside-session');
  mkdirSync(outside, { recursive: true });
  assert.deepEqual(resolveSessionDir(wsPages, { boundSessionDir: outside, topic: 'Fresh Topic', date }), {
    sessionDir: join(wsPages, '2026-12-20-fresh-topic'),
    sessionName: '2026-12-20-fresh-topic',
  });
});

test('resolveSessionDir: disambiguates fallback session folders only when occupied by .html files', () => {
  const wsPages = join(tmp, 'repo-fallback', '.answer-me-with-html');
  mkdirSync(wsPages, { recursive: true });
  const date = new Date(2026, 11, 20, 10, 0, 0);

  // Empty 2026-12-20-session directory (no .html files) is reused
  const s1 = join(wsPages, '2026-12-20-session');
  mkdirSync(s1, { recursive: true });
  writeFileSync(join(s1, 'notes.txt'), 'not html');
  assert.equal(resolveSessionDir(wsPages, { topic: '中文', date }).sessionName, '2026-12-20-session');

  // Once s1 holds an .html file, implicit fallback bumps to -2
  writeFileSync(join(s1, '01-page.html'), '<html></html>');
  assert.equal(resolveSessionDir(wsPages, { topic: '中文', date }).sessionName, '2026-12-20-session-2');
  assert.equal(resolveSessionDir(wsPages, { topic: '', date }).sessionName, '2026-12-20-session-2');

  // Once -2 also holds an .html file, bumps to -3
  const s2 = join(wsPages, '2026-12-20-session-2');
  mkdirSync(s2, { recursive: true });
  writeFileSync(join(s2, '01-page.html'), '<html></html>');
  assert.equal(resolveSessionDir(wsPages, { topic: '纯中文标题', date }).sessionName, '2026-12-20-session-3');

  // Explicit session still reuses 2026-12-20-session without bumping
  assert.equal(resolveSessionDir(wsPages, { session: '中文', date }).sessionName, '2026-12-20-session');
});

test('nextSequenceNumber & workspaceOutputPath: creates .gitignore once, numbers sequentially, and honors file override', () => {
  const repo = join(tmp, 'seq-repo');
  mkdirSync(repo, { recursive: true });
  const date = new Date(2026, 11, 20, 10, 0, 0);

  const first = workspaceOutputPath(repo, {
    title: 'DSH 架构 & Broker Design',
    session: 'dsh-broker',
    env,
    date,
  });
  assert.ok(first);
  assert.equal(first.workspacePagesRoot, join(resolve(repo), '.answer-me-with-html'));
  assert.equal(first.sessionDir, join(first.workspacePagesRoot, '2026-12-20-dsh-broker'));
  assert.equal(basename(first.filePath), '01-dsh-broker-design.html');
  assert.equal(readFileSync(join(first.workspacePagesRoot, '.gitignore'), 'utf8'), '*\n');

  // Custom .gitignore is preserved
  writeFileSync(join(first.workspacePagesRoot, '.gitignore'), '*\n!README.md\n');
  writeFileSync(first.filePath, '<html></html>');

  const second = workspaceOutputPath(repo, {
    title: 'Long Title Ignored When File Given',
    file: 'api-contract',
    boundSessionDir: first.sessionDir,
    env,
    date,
  });
  assert.ok(second);
  assert.equal(second.sessionDir, first.sessionDir);
  assert.equal(basename(second.filePath), '02-api-contract.html');
  assert.equal(readFileSync(join(first.workspacePagesRoot, '.gitignore'), 'utf8'), '*\n!README.md\n');

  // Sequence jumps past existing 09- file to 10-
  writeFileSync(join(first.sessionDir, '09-notes.html'), '<html></html>');
  assert.equal(nextSequenceNumber(first.sessionDir), 10);
  const tenth = workspaceOutputPath(repo, {
    title: 'Summary',
    boundSessionDir: first.sessionDir,
    env,
    date,
  });
  assert.equal(basename(tenth.filePath), '10-summary.html');
});

test('workspaceOutputPath: returns null and reports via fail when .answer-me-with-html cannot be created', () => {
  const repo = join(tmp, 'blocked-repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, '.answer-me-with-html'), 'blocking file');
  const errors = [];
  const res = workspaceOutputPath(repo, {
    title: 'Blocked',
    env,
    fail: (msg) => errors.push(msg),
  });
  assert.equal(res, null);
  assert.equal(errors.length, 1);
});

test('nextSequenceNumber: skips symlinked .html files and symlinked session directories', { skip: skipFileLinks && skipDirLinks }, () => {
  const repo = join(tmp, 'link-seq-repo');
  const wsPages = join(repo, '.answer-me-with-html');
  const sessionDir = join(wsPages, '2026-12-20-topic');
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, '02-real.html'), '<html></html>');

  if (canFileLink) {
    const outside = join(tmp, 'outside-99.html');
    writeFileSync(outside, '<html></html>');
    symlinkSync(outside, join(sessionDir, '99-symlink.html'));
    assert.equal(nextSequenceNumber(sessionDir), 3);
  }
  if (canDirLink) {
    const targetDir = join(tmp, 'target-session');
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, '50-outside.html'), '<html></html>');
    const linkSession = join(wsPages, '2026-12-20-linked');
    makeDirLink(targetDir, linkSession);
    assert.equal(nextSequenceNumber(linkSession), 1);
  }
});

test('pagePath: accepts global and 2-level workspace pages, rejects bad depth and allowWorkspace=false', () => {
  const pages = join(env.AM_HOME, 'pages');
  mkdirSync(pages, { recursive: true });
  const globalPage = join(pages, 'note-20261220-100000.html');
  writeFileSync(globalPage, '<html></html>');

  const tmpPages = join(tempHome(env), 'pages');
  mkdirSync(tmpPages, { recursive: true });
  const tmpPage = join(tmpPages, 'spare-20261220-100000.html');
  writeFileSync(tmpPage, '<html></html>');

  const repo = join(tmp, 'repo-pagepath');
  const wsPages = join(repo, '.answer-me-with-html');
  const sessionDir = join(wsPages, '2026-12-20-topic');
  const wsPage = join(sessionDir, '01-overview.html');
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(wsPage, '<html></html>');

  const ctx = { env, io: { cwd: repo } };

  assert.equal(pagePath(globalPage, ctx, pages), resolve(globalPage));
  assert.equal(pagePath(tmpPage, ctx, pages), resolve(tmpPage));
  assert.equal(pagePath(wsPage, ctx, pages, { workspaceRoot: repo }), resolve(wsPage));
  assert.equal(pagePath(join('.answer-me-with-html', '2026-12-20-topic', '01-overview.html'), ctx, pages), resolve(wsPage));

  // allowWorkspace: false rejects workspace paths while keeping global paths
  assert.equal(pagePath(wsPage, ctx, pages, { workspaceRoot: repo, allowWorkspace: false }), false);
  assert.equal(pagePath(globalPage, ctx, pages, { workspaceRoot: repo, allowWorkspace: false }), resolve(globalPage));

  // Wrong depth or extension rejected
  const stray = join(wsPages, 'stray.html');
  writeFileSync(stray, '<html></html>');
  assert.equal(pagePath(stray, ctx, pages), false);

  const deepDir = join(sessionDir, 'nested');
  mkdirSync(deepDir, { recursive: true });
  const deepPage = join(deepDir, '01-deep.html');
  writeFileSync(deepPage, '<html></html>');
  assert.equal(pagePath(deepPage, ctx, pages), false);

  // Excluded root (homedir) rejected
  const homeWsPage = join(homedir(), '.answer-me-with-html', '2026-12-20-topic', '01-home.html');
  mkdirSync(dirname(homeWsPage), { recursive: true });
  writeFileSync(homeWsPage, '<html></html>');
  assert.equal(pagePath(homeWsPage, ctx, pages), false);
});

test('pagePath: rejects symlinked workspace files, session dirs, and .answer-me-with-html', { skip: skipDirLinks && skipFileLinks }, () => {
  const pages = join(env.AM_HOME, 'pages');
  mkdirSync(pages, { recursive: true });
  const repo = join(tmp, 'repo-links');
  const wsPages = join(repo, '.answer-me-with-html');
  const sessionDir = join(wsPages, '2026-12-20-topic');
  mkdirSync(sessionDir, { recursive: true });
  const ctx = { env, io: { cwd: repo } };

  if (canFileLink) {
    const outside = join(tmp, 'outside.html');
    writeFileSync(outside, '<html></html>');
    const linkFile = join(sessionDir, '01-link.html');
    symlinkSync(outside, linkFile);
    assert.equal(pagePath(linkFile, ctx, pages, { workspaceRoot: repo }), false);
  }

  if (canDirLink) {
    const targetDir = join(tmp, 'target-dir');
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, '01-inside.html'), '<html></html>');
    const linkSession = join(wsPages, '2026-12-20-linked');
    makeDirLink(targetDir, linkSession);
    assert.equal(pagePath(join(linkSession, '01-inside.html'), ctx, pages, { workspaceRoot: repo }), false);

    const repo2 = join(tmp, 'repo-root-link');
    mkdirSync(repo2, { recursive: true });
    const targetWs = join(tmp, 'target-ws');
    mkdirSync(join(targetWs, '2026-12-20-s'), { recursive: true });
    writeFileSync(join(targetWs, '2026-12-20-s', '01-a.html'), '<html></html>');
    makeDirLink(targetWs, join(repo2, '.answer-me-with-html'));
    assert.equal(
      pagePath(join(repo2, '.answer-me-with-html', '2026-12-20-s', '01-a.html'), ctx, pages, { workspaceRoot: repo2 }),
      false,
    );
  }
});

test('patchHtmlPage: embeds code from explicit codeDir even when cwd is different', async () => {
  const project = join(tmp, 'project-code');
  const otherCwd = join(tmp, 'other-cwd');
  mkdirSync(join(project, 'src'), { recursive: true });
  mkdirSync(otherCwd, { recursive: true });
  writeFileSync(join(project, 'src', 'example.js'), 'export const answer = 42;\n');

  const themes = loadThemes(env.AM_HOME);
  const config = readConfig(env, themes);
  const initialDraft = '---\ntitle: Code Patch\n---\n## Overview\nInitial text.\n';
  const rendered = renderDoc(initialDraft, {}, config.values, { themes, baseDir: project, codeDir: project });

  const patched = await patchHtmlPage({
    html: rendered.html,
    panel: 'Overview',
    content: '```js src=src/example.js\n```',
    themes,
    config,
    cwd: otherCwd,
    codeDir: project,
    update: null,
  });

  assert.equal(patched.error, undefined);
  assert.match(patched.result.html, /export const answer = 42;/);
});
