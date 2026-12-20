import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
  statSync,
  symlinkSync,
  chmodSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, parse } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { amHome } from '../src/config.js';
import { tempHome } from '../src/home.js';
import {
  isExcludedWorkspaceRoot,
  resolveWorkspaceRoot,
  ensureWorkspacePagesDir,
  workspaceKey,
  workspaceIndexPath,
  readWorkspaceIndex,
  registerWorkspace,
  workspaceForKey,
  workspaceRootFromPagePath,
} from '../src/workspaces.js';

const isWin = process.platform === 'win32';
const HOME_VARS = ['HOME', 'USERPROFILE'];

let tmp;
let fakeHome;
let env;
let savedHome;

function makeDirLink(target, linkPath) {
  symlinkSync(target, linkPath, isWin ? 'junction' : 'dir');
}

const canDirLink = (() => {
  const probe = mkdtempSync(join(tmpdir(), 'am-ws-link-probe-'));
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
const skipDirLinks = canDirLink ? false : 'cannot create directory links/symlinks in this environment';

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'am-ws-'));
  savedHome = HOME_VARS.map((k) => process.env[k]);
  fakeHome = join(tmp, 'home');
  const customTmp = join(tmp, 'tmp');
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(customTmp, { recursive: true });
  for (const k of HOME_VARS) process.env[k] = fakeHome;
  env = {
    AM_HOME: join(tmp, 'am-home'),
    TEMP: customTmp,
    TMP: customTmp,
    TMPDIR: customTmp,
  };
});

afterEach(() => {
  HOME_VARS.forEach((k, i) => {
    if (savedHome[i] === undefined) delete process.env[k];
    else process.env[k] = savedHome[i];
  });
  rmSync(tmp, { recursive: true, force: true });
});

test('isExcludedWorkspaceRoot: excludes bare filesystem, home, Desktop, Downloads, temp, and system roots', () => {
  const fsRoot = parse(tmp).root;
  const desktop = join(homedir(), 'Desktop');
  const downloads = join(homedir(), 'Downloads');
  for (const excluded of [
    fsRoot,
    homedir(),
    desktop,
    downloads,
    amHome(env),
    tempHome(env),
    tmpdir(),
    '/usr',
    '/etc',
    '/Windows',
    ...(isWin ? ['C:\\Windows'] : []),
  ]) {
    assert.equal(isExcludedWorkspaceRoot(excluded, env), true, `expected excluded: ${excluded}`);
  }
  assert.equal(isExcludedWorkspaceRoot(join(tmp, 'sysroot'), { ...env, SystemRoot: join(tmp, 'sysroot') }), true);

  // Respects env.HOME / env.USERPROFILE / env.TMPDIR / env.TEMP / env.TMP overrides without mutating process.env
  const altHome = join(tmp, 'alt-home');
  const altUserProfile = join(tmp, 'alt-profile');
  const altTmpDir = join(tmp, 'alt-tmpdir');
  const altEnv = { ...env, HOME: altHome, USERPROFILE: altUserProfile, TMPDIR: altTmpDir };
  for (const excluded of [
    altHome,
    join(altHome, 'Desktop'),
    join(altHome, 'Downloads'),
    altUserProfile,
    join(altUserProfile, 'Desktop'),
    join(altUserProfile, 'Downloads'),
    altTmpDir,
  ]) {
    assert.equal(isExcludedWorkspaceRoot(excluded, altEnv), true, `expected excluded via env override: ${excluded}`);
  }

  if (isWin) {
    assert.equal(isExcludedWorkspaceRoot(tmpdir().toLowerCase(), env), true);
    assert.equal(isExcludedWorkspaceRoot(tmpdir().toUpperCase(), env), true);
  }
  assert.equal(isExcludedWorkspaceRoot(join(tmp, 'my-repo'), env), false);
  assert.equal(isExcludedWorkspaceRoot(join(homedir(), 'projects', 'app'), env), false);
});

test('resolveWorkspaceRoot: finds .git upward from nested subdirectory (dir or worktree file)', () => {
  const repo = join(tmp, 'repo');
  const nested = join(repo, 'src', 'deep');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(nested, { recursive: true });
  assert.equal(resolveWorkspaceRoot({ cwd: nested, env }), resolve(repo));

  const worktree = join(tmp, 'worktree');
  const wtNested = join(worktree, 'packages', 'core');
  mkdirSync(wtNested, { recursive: true });
  writeFileSync(join(worktree, '.git'), 'gitdir: ../repo/.git/worktrees/wt\n');
  assert.equal(resolveWorkspaceRoot({ cwd: wtNested, env }), resolve(worktree));
});

test('resolveWorkspaceRoot: returns null for non-.git directories in tmpdir, homedir, Desktop, Downloads, or root', () => {
  const plainTmp = join(tmp, 'plain');
  const desktopSub = join(homedir(), 'Desktop', 'scratch');
  const downloadsSub = join(homedir(), 'Downloads', 'bundle');
  mkdirSync(plainTmp, { recursive: true });
  mkdirSync(desktopSub, { recursive: true });
  mkdirSync(downloadsSub, { recursive: true });

  assert.equal(resolveWorkspaceRoot({ cwd: plainTmp, env }), null);
  assert.equal(resolveWorkspaceRoot({ cwd: homedir(), env }), null);
  assert.equal(resolveWorkspaceRoot({ cwd: desktopSub, env }), null);
  assert.equal(resolveWorkspaceRoot({ cwd: downloadsSub, env }), null);
  assert.equal(resolveWorkspaceRoot({ cwd: parse(tmp).root, env }), null);
});

test('resolveWorkspaceRoot: stops strictly before homedir and env.HOME/USERPROFILE even when they contain .git', () => {
  mkdirSync(join(homedir(), '.git'), { recursive: true });
  const child = join(homedir(), 'notes', 'sub');
  mkdirSync(child, { recursive: true });
  assert.equal(resolveWorkspaceRoot({ cwd: child, env }), null);

  const envHome = join(tmp, 'env-home');
  const envChild = join(envHome, 'notes', 'sub');
  mkdirSync(join(envHome, '.git'), { recursive: true });
  mkdirSync(envChild, { recursive: true });
  assert.equal(resolveWorkspaceRoot({ cwd: envChild, env: { ...env, HOME: envHome } }), null);
  assert.equal(resolveWorkspaceRoot({ cwd: envChild, env: { ...env, USERPROFILE: envHome } }), null);
});

test('resolveWorkspaceRoot: rejects repo whose .answer-me-with-html is a regular file', () => {
  const repo = join(tmp, 'file-ws');
  mkdirSync(join(repo, '.git'), { recursive: true });
  writeFileSync(join(repo, '.answer-me-with-html'), 'not a directory\n');
  assert.equal(resolveWorkspaceRoot({ cwd: repo, env }), null);
});

test('resolveWorkspaceRoot: rejects repo whose .answer-me-with-html is a symlink', { skip: skipDirLinks }, () => {
  const repo = join(tmp, 'symlink-ws');
  const target = join(tmp, 'elsewhere');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(target, { recursive: true });
  makeDirLink(target, join(repo, '.answer-me-with-html'));
  assert.equal(resolveWorkspaceRoot({ cwd: repo, env }), null);
});

test('resolveWorkspaceRoot: explicit projectDir walks up to .git, allows non-excluded existing dirs, and rejects missing/excluded', () => {
  const repo = join(tmp, 'explicit-repo');
  const sub = join(repo, 'apps', 'web');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(sub, { recursive: true });

  assert.equal(resolveWorkspaceRoot({ projectDir: sub, cwd: tmp, env }), resolve(repo));

  const nonGitDir = join(tmp, 'standalone-project');
  mkdirSync(nonGitDir, { recursive: true });
  assert.equal(resolveWorkspaceRoot({ projectDir: nonGitDir, cwd: tmp, env }), resolve(nonGitDir));

  // Missing or file or excluded root returns null even if cwd is a valid repo
  const filePath = join(repo, 'README.md');
  writeFileSync(filePath, '# hi\n');
  assert.equal(resolveWorkspaceRoot({ projectDir: join(tmp, 'does-not-exist'), cwd: repo, env }), null);
  assert.equal(resolveWorkspaceRoot({ projectDir: filePath, cwd: repo, env }), null);
  for (const excluded of [homedir(), join(homedir(), 'Desktop'), join(homedir(), 'Downloads'), tempHome(env), tmpdir()]) {
    mkdirSync(excluded, { recursive: true, mode: 0o700 });
    assert.equal(resolveWorkspaceRoot({ projectDir: excluded, cwd: repo, env }), null);
  }
});

test('resolveWorkspaceRoot: respects candidate priority projectDir > dirname(draftPath) > mcpRoots (preferring cwd) > cwd', () => {
  const repoProject = join(tmp, 'repo-project');
  const repoDraft = join(tmp, 'repo-draft');
  const repoOtherMcp = join(tmp, 'repo-mcp-other');
  const repoCwdMcp = join(tmp, 'repo-mcp-cwd');
  const repoCwd = join(tmp, 'repo-cwd');
  for (const r of [repoProject, repoDraft, repoOtherMcp, repoCwdMcp, repoCwd]) {
    mkdirSync(join(r, '.git'), { recursive: true });
  }
  const draftFile = join(repoDraft, 'docs', 'spec.md');
  mkdirSync(join(repoDraft, 'docs'), { recursive: true });
  writeFileSync(draftFile, '# spec\n');
  const cwdInMcp = join(repoCwdMcp, 'packages', 'ui');
  mkdirSync(cwdInMcp, { recursive: true });

  const mcpRoots = [
    pathToFileURL(repoOtherMcp).href,
    pathToFileURL(repoCwdMcp).href,
  ];

  // projectDir beats everything
  assert.equal(
    resolveWorkspaceRoot({ projectDir: repoProject, draftPath: draftFile, mcpRoots, cwd: cwdInMcp, env }),
    resolve(repoProject),
  );
  // dirname(draftPath) beats mcpRoots and cwd
  assert.equal(
    resolveWorkspaceRoot({ draftPath: draftFile, mcpRoots, cwd: cwdInMcp, env }),
    resolve(repoDraft),
  );
  // mcpRoots prefers root enclosing cwd over earlier unrelated root
  assert.equal(
    resolveWorkspaceRoot({ mcpRoots, cwd: cwdInMcp, env }),
    resolve(repoCwdMcp),
  );
  // Falls back to cwd when mcpRoots has no valid roots
  assert.equal(
    resolveWorkspaceRoot({ mcpRoots: ['https://example.com/ignored'], cwd: repoCwd, env }),
    resolve(repoCwd),
  );
});

test('ensureWorkspacePagesDir: creates .answer-me-with-html/.gitignore with wx and preserves custom .gitignore', () => {
  const repo = join(tmp, 'gi-repo');
  mkdirSync(join(repo, '.git'), { recursive: true });

  const first = ensureWorkspacePagesDir(repo);
  assert.equal(first.ok, true);
  assert.equal(first.workspacePagesRoot, join(resolve(repo), '.answer-me-with-html'));
  const gi = join(first.workspacePagesRoot, '.gitignore');
  assert.equal(readFileSync(gi, 'utf8'), '*\n');

  writeFileSync(gi, '# custom\n*.html\n');
  const second = ensureWorkspacePagesDir(repo);
  assert.equal(second.ok, true);
  assert.equal(readFileSync(gi, 'utf8'), '# custom\n*.html\n');

  // Rejects regular file at .answer-me-with-html
  const fileRepo = join(tmp, 'file-repo');
  mkdirSync(fileRepo, { recursive: true });
  writeFileSync(join(fileRepo, '.answer-me-with-html'), 'not a dir\n');
  assert.equal(ensureWorkspacePagesDir(fileRepo).ok, false);
});

test('ensureWorkspacePagesDir: rejects symlinked .answer-me-with-html', { skip: skipDirLinks }, () => {
  const linkRepo = join(tmp, 'link-repo');
  const target = join(tmp, 'target-dir');
  mkdirSync(linkRepo, { recursive: true });
  mkdirSync(target, { recursive: true });
  makeDirLink(target, join(linkRepo, '.answer-me-with-html'));
  assert.equal(ensureWorkspacePagesDir(linkRepo).ok, false);
});

test('workspaceKey, registerWorkspace, readWorkspaceIndex, workspaceForKey: dedupes, sorts, prunes, caps at 50, writes 0600', () => {
  const repoA = join(tmp, 'repo-a');
  const repoB = join(tmp, 'repo-b');
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  ensureWorkspacePagesDir(repoA);
  ensureWorkspacePagesDir(repoB);

  const expectedKeyA = createHash('sha256')
    .update(isWin ? resolve(repoA).toLowerCase() : resolve(repoA))
    .digest('hex')
    .slice(0, 12);
  assert.equal(workspaceKey(repoA), expectedKeyA);
  assert.match(workspaceKey(repoA), /^[a-f0-9]{12}$/);
  if (isWin) {
    const lowerDrive = resolve(repoA).replace(/^[A-Z]:/, (m) => m.toLowerCase());
    const upperDrive = resolve(repoA).replace(/^[a-z]:/, (m) => m.toUpperCase());
    assert.equal(workspaceKey(lowerDrive), workspaceKey(upperDrive));
  }
  assert.equal(workspaceIndexPath(env), join(env.AM_HOME, 'workspaces.json'));

  // Refuses when AM_NO_WORKSPACE_INDEX=1, excluded root, or missing .answer-me-with-html
  assert.equal(registerWorkspace(repoA, { ...env, AM_NO_WORKSPACE_INDEX: '1' }), false);
  assert.equal(existsSync(workspaceIndexPath(env)), false);
  assert.equal(registerWorkspace(homedir(), env), false);
  const noWsDir = join(tmp, 'no-ws-dir');
  mkdirSync(noWsDir, { recursive: true });
  assert.equal(registerWorkspace(noWsDir, env), false);

  // Register A then B, then re-register A to bump to front and dedupe
  assert.equal(registerWorkspace(repoA, env), true);
  assert.equal(registerWorkspace(repoB, env), true);
  assert.equal(registerWorkspace(repoA, env), true);

  if (!isWin) {
    assert.equal((statSync(workspaceIndexPath(env)).mode & 0o777).toString(8), '600');
  }
  const list = readWorkspaceIndex(env);
  assert.equal(list.length, 2);
  assert.equal(list[0].root, resolve(repoA));
  assert.equal(list[0].key, workspaceKey(repoA));
  assert.equal(list[0].name, 'repo-a');
  assert.equal(typeof list[0].lastUsedAt, 'number');
  assert.equal(list[1].root, resolve(repoB));

  // Missing dir is pruned
  rmSync(repoB, { recursive: true, force: true });
  assert.deepEqual(readWorkspaceIndex(env).map((e) => e.root), [resolve(repoA)]);

  // Cap at 50 entries
  for (let i = 0; i < 55; i++) {
    const r = join(tmp, 'bulk', `repo-${String(i).padStart(2, '0')}`);
    mkdirSync(r, { recursive: true });
    ensureWorkspacePagesDir(r);
    assert.equal(registerWorkspace(r, env), true);
  }
  const capped = readWorkspaceIndex(env);
  assert.equal(capped.length, 50);
  const rawJson = JSON.parse(readFileSync(workspaceIndexPath(env), 'utf8'));
  assert.equal(rawJson.version, 1);
  assert.equal(rawJson.workspaces.length, 50);

  // workspaceForKey resolves indexed and extraRoots
  const extra = join(tmp, 'extra-ws');
  mkdirSync(extra, { recursive: true });
  ensureWorkspacePagesDir(extra);
  assert.equal(workspaceForKey(workspaceKey(extra), env), null);
  assert.equal(workspaceForKey(workspaceKey(extra), env, [extra]), resolve(extra));
  if (isWin) {
    const lowerExtra = resolve(extra).replace(/^[A-Z]:/, (m) => m.toLowerCase());
    assert.equal(workspaceForKey(workspaceKey(lowerExtra), env), null);
    assert.equal(workspaceForKey(workspaceKey(lowerExtra), env, [extra]), resolve(extra));
  }
  assert.equal(workspaceForKey(capped[0].key, env), capped[0].root);
  assert.equal(workspaceForKey('000000000000', env), null);
});

test('workspaceRootFromPagePath: matches 2-level workspace session pages and rejects symlinks, excluded roots, and wrong depth', () => {
  const repo = join(tmp, 'page-repo');
  const wsRoot = join(repo, '.answer-me-with-html');
  const sessionDir = join(wsRoot, '2026-12-20-topic');
  const pageFile = join(sessionDir, '01-overview.html');
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(pageFile, '<html></html>');

  assert.deepEqual(workspaceRootFromPagePath(pageFile, env), {
    workspaceRoot: resolve(repo),
    workspacePagesRoot: resolve(wsRoot),
    session: '2026-12-20-topic',
    fileName: '01-overview.html',
  });

  // Also works for a candidate path not yet written on disk when existing dirs are clean
  assert.deepEqual(workspaceRootFromPagePath(join(sessionDir, '02-next.html'), env), {
    workspaceRoot: resolve(repo),
    workspacePagesRoot: resolve(wsRoot),
    session: '2026-12-20-topic',
    fileName: '02-next.html',
  });

  // Wrong depth or extension or non-.answer-me-with-html parent
  assert.equal(workspaceRootFromPagePath(join(wsRoot, '01-overview.html'), env), null);
  assert.equal(workspaceRootFromPagePath(join(sessionDir, 'nested', '01-overview.html'), env), null);
  assert.equal(workspaceRootFromPagePath(join(sessionDir, '01-overview.txt'), env), null);
  assert.equal(workspaceRootFromPagePath(join(repo, 'other', '2026-12-20-topic', '01-overview.html'), env), null);

  // Excluded root rejected
  const homePage = join(homedir(), '.answer-me-with-html', '2026-12-20-topic', '01-overview.html');
  mkdirSync(join(homedir(), '.answer-me-with-html', '2026-12-20-topic'), { recursive: true });
  writeFileSync(homePage, '<html></html>');
  assert.equal(workspaceRootFromPagePath(homePage, env), null);
});

test('workspaceRootFromPagePath: rejects symlinked session directory and symlinked workspaceRoot', { skip: skipDirLinks }, () => {
  const repo = join(tmp, 'page-link-repo');
  const wsRoot = join(repo, '.answer-me-with-html');
  mkdirSync(wsRoot, { recursive: true });
  const linkTarget = join(tmp, 'link-target');
  mkdirSync(linkTarget, { recursive: true });
  const linkSession = join(wsRoot, '2026-12-20-linked');
  makeDirLink(linkTarget, linkSession);
  writeFileSync(join(linkTarget, '01-linked.html'), '<html></html>');
  assert.equal(workspaceRootFromPagePath(join(linkSession, '01-linked.html'), env), null);

  // Symlinked workspaceRoot targeting homedir() is excluded via realpathSync and rejected via lstatSync
  const linkToHome = join(tmp, 'link-to-home');
  makeDirLink(homedir(), linkToHome);
  assert.equal(isExcludedWorkspaceRoot(linkToHome, env), true);
  const homePageViaLink = join(linkToHome, '.answer-me-with-html', '2026-12-20-topic', '01-overview.html');
  assert.equal(workspaceRootFromPagePath(homePageViaLink, env), null);

  // Symlinked workspaceRoot targeting a valid repo is rejected as symlinked root
  const realRepo = join(tmp, 'real-target-repo');
  mkdirSync(join(realRepo, '.answer-me-with-html', '2026-12-20-topic'), { recursive: true });
  const linkToRepo = join(tmp, 'link-to-repo');
  makeDirLink(realRepo, linkToRepo);
  assert.equal(
    workspaceRootFromPagePath(join(linkToRepo, '.answer-me-with-html', '2026-12-20-topic', '01-overview.html'), env),
    null,
  );
  assert.equal(resolveWorkspaceRoot({ projectDir: linkToRepo, cwd: tmp, env }), null);
});

test('resolveWorkspaceRoot: handles { uri } mcpRoots objects and null/empty cwd gracefully', () => {
  const repoA = join(tmp, 'uri-repo-a');
  const repoB = join(tmp, 'uri-repo-b');
  mkdirSync(join(repoA, '.git'), { recursive: true });
  mkdirSync(join(repoB, '.git'), { recursive: true });
  const subB = join(repoB, 'packages', 'core');
  mkdirSync(subB, { recursive: true });

  // { uri } objects (preferred enclosing cwd over earlier unrelated root, invalid URIs skipped)
  assert.equal(
    resolveWorkspaceRoot({
      mcpRoots: [
        { uri: 'https://example.com/ignored' },
        { uri: 'file://not%ZZvalid' },
        { uri: '   ' },
        { uri: 123 },
        { uri: pathToFileURL(repoA).href, name: 'repo-a' },
        { uri: pathToFileURL(repoB).href, name: 'repo-b' },
      ],
      cwd: subB,
      env,
    }),
    resolve(repoB),
  );

  // Plain directory path in { uri } works as well
  assert.equal(
    resolveWorkspaceRoot({
      mcpRoots: [{ uri: repoA }],
      cwd: null,
      env,
    }),
    resolve(repoA),
  );

  // cwd: null / "" never throws
  assert.equal(resolveWorkspaceRoot({ cwd: null, env }), null);
  assert.equal(resolveWorkspaceRoot({ cwd: '', env }), null);
  assert.equal(resolveWorkspaceRoot({ projectDir: repoA, cwd: null, env }), resolve(repoA));
});

test('readWorkspaceIndex: tolerates malformed workspaces.json, non-array payloads, and invalid/excluded entries', () => {
  const repo = join(tmp, 'resilient-repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  ensureWorkspacePagesDir(repo, env);
  mkdirSync(env.AM_HOME, { recursive: true });

  // Corrupt JSON
  writeFileSync(workspaceIndexPath(env), '{not valid json');
  assert.deepEqual(readWorkspaceIndex(env), []);

  // Non-array workspaces payload
  writeFileSync(workspaceIndexPath(env), JSON.stringify({ version: 1, workspaces: 'bad' }));
  assert.deepEqual(readWorkspaceIndex(env), []);

  // Mixed invalid, missing, excluded, and valid entries
  writeFileSync(workspaceIndexPath(env), JSON.stringify({
    version: 1,
    workspaces: [
      null,
      { root: 123 },
      { root: '   ' },
      { root: join(tmp, 'does-not-exist') },
      { root: homedir() },
      { root: repo, lastUsedAt: 42 },
    ],
  }));
  const list = readWorkspaceIndex(env);
  assert.equal(list.length, 1);
  assert.equal(list[0].root, resolve(repo));
  assert.equal(list[0].lastUsedAt, 42);
});

test('ensureWorkspacePagesDir & readWorkspaceIndex: handle EACCES cleanly on POSIX', {
  skip: process.platform === 'win32' || process.getuid?.() === 0 ? 'chmod does not deny access here' : false,
}, () => {
  const lockedParent = join(tmp, 'locked-parent');
  const repo = join(lockedParent, 'repo');
  const validRepo = join(tmp, 'valid-repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(join(validRepo, '.git'), { recursive: true });
  ensureWorkspacePagesDir(validRepo, env);
  registerWorkspace(validRepo, env);

  mkdirSync(env.AM_HOME, { recursive: true });
  writeFileSync(workspaceIndexPath(env), JSON.stringify({
    version: 1,
    workspaces: [
      { root: repo, lastUsedAt: Date.now() + 1000 },
      { root: validRepo, lastUsedAt: Date.now() },
    ],
  }));

  chmodSync(lockedParent, 0o000);
  try {
    const res = ensureWorkspacePagesDir(repo, env);
    assert.equal(res.ok, false);
    assert.equal(res.denied, true);

    const indexed = readWorkspaceIndex(env);
    assert.deepEqual(indexed.map((e) => e.root), [resolve(validRepo)]);
  } finally {
    chmodSync(lockedParent, 0o700);
  }
});
