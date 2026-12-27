import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { amHome, configPath, readConfig, setConfig, resetConfig, CONFIG_KEYS, ConfigError, pagesDir, resolveStorageMode } from '../src/config.js';
import { defaultHome } from '../src/home.js';
import { renderDoc } from '../src/render.js';

let home;
let env;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'am-config-'));
  env = { AM_HOME: home };
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

test('configPath: is AM_HOME/config.json', () => {
  assert.equal(configPath(env), join(home, 'config.json'));
});

test('readConfig: returns the defaults when the file does not exist', () => {
  assert.deepEqual(readConfig(env).values, { open: true, theme: 'auto', mode: 'auto', style: '80', voice: 'auto', update_check: true, close_after_reply: false, comments_open: false, mirror_asks: true, colophon: true, pages_dir: '', storage: 'workspace', scale: 1, resize: false });
});

test('setConfig: booleans accept on/off/true/false/`开`/`关` and are written to the file', () => {
  setConfig('open', 'off', env);
  assert.equal(readConfig(env).values.open, false);
  setConfig('open', '开', env);
  assert.equal(readConfig(env).values.open, true);
  assert.deepEqual(JSON.parse(readFileSync(configPath(env), 'utf8')), { open: true });
});

test('close_after_reply: off by default, and on / off are saved like the other switches', () => {
  assert.equal(readConfig(env).values.close_after_reply, false);
  setConfig('close_after_reply', 'on', env);
  assert.equal(readConfig(env).values.close_after_reply, true);
  setConfig('close_after_reply', 'off', env);
  assert.equal(readConfig(env).values.close_after_reply, false);
  assert.throws(() => setConfig('close_after_reply', '3', env), ConfigError);
});

test('comments_open: off by default, and on / off are saved like the other switches', () => {
  assert.equal(readConfig(env).values.comments_open, false);
  setConfig('comments_open', 'on', env);
  assert.equal(readConfig(env).values.comments_open, true);
  setConfig('comments_open', 'off', env);
  assert.equal(readConfig(env).values.comments_open, false);
  assert.throws(() => setConfig('comments_open', '3', env), ConfigError);
});

test('mirror_asks: on by default, and on / off are saved like the other switches', () => {
  assert.equal(readConfig(env).values.mirror_asks, true);
  setConfig('mirror_asks', 'off', env);
  assert.equal(readConfig(env).values.mirror_asks, false);
  setConfig('mirror_asks', 'on', env);
  assert.equal(readConfig(env).values.mirror_asks, true);
  assert.throws(() => setConfig('mirror_asks', '3', env), ConfigError);
});

test('setConfig: validates enum values and lists the choices for an invalid one', () => {
  setConfig('theme', 'shadcn', env);
  assert.equal(readConfig(env).values.theme, 'shadcn');
  assert.throws(() => setConfig('theme', 'neon', env), (e) => e instanceof ConfigError && /blueprint \| shadcn/.test(e.message));
  assert.throws(() => setConfig('nope', '1', env), (e) => e instanceof ConfigError && /open/.test(e.message));
  assert.throws(() => setConfig('open', 'maybe', env), ConfigError);
});

test('resetConfig: resets one key or all keys to the defaults', () => {
  setConfig('open', 'off', env);
  setConfig('theme', 'shadcn', env);
  resetConfig('open', env);
  assert.deepEqual(readConfig(env).values, { open: true, theme: 'shadcn', mode: 'auto', style: '80', voice: 'auto', update_check: true, close_after_reply: false, comments_open: false, mirror_asks: true, colophon: true, pages_dir: '', storage: 'workspace', scale: 1, resize: false });
  resetConfig(undefined, env);
  assert.equal(existsSync(configPath(env)), false);
});

test('readConfig: falls back to the defaults with a warning when the file is broken', () => {
  writeFileSync(configPath(env), '{ not json');
  const { values, warning } = readConfig(env);
  assert.equal(values.open, true);
  assert.match(warning, /config\.json/);
});

test('readConfig: ignores unknown keys and invalid values', () => {
  writeFileSync(configPath(env), JSON.stringify({ open: 'yes-ish', theme: 'shadcn', extra: 1 }));
  assert.deepEqual(readConfig(env).values, { open: true, theme: 'shadcn', mode: 'auto', style: '80', voice: 'auto', update_check: true, close_after_reply: false, comments_open: false, mirror_asks: true, colophon: true, pages_dir: '', storage: 'workspace', scale: 1, resize: false });
});

test('scale: a number from 0.8 to 1.5 in steps of 0.05, stored as a number', () => {
  assert.equal(CONFIG_KEYS.scale.type, 'number');
  assert.equal(CONFIG_KEYS.scale.default, 1);
  assert.equal(readConfig(env).values.scale, 1);
  setConfig('scale', '1.15', env);
  assert.equal(readConfig(env).values.scale, 1.15);
  assert.equal(typeof JSON.parse(readFileSync(configPath(env), 'utf8')).scale, 'number');
  for (const bad of ['0.5', '2', 'big', '1.13']) {
    assert.throws(() => setConfig('scale', bad, env), (e) => e instanceof ConfigError && /0\.8/.test(e.message) && /1\.5/.test(e.message) && /0\.05/.test(e.message), bad);
  }
  resetConfig('scale', env);
  assert.equal(readConfig(env).values.scale, 1);
});

test('scale: an invalid stored value falls back to 1', () => {
  writeFileSync(configPath(env), JSON.stringify({ scale: 1.13 }));
  assert.equal(readConfig(env).values.scale, 1);
  writeFileSync(configPath(env), JSON.stringify({ scale: '1.25' }));
  assert.equal(readConfig(env).values.scale, 1.25);
});

test('CONFIG_KEYS: every key has a label', () => {
  for (const [key, spec] of Object.entries(CONFIG_KEYS)) assert.ok(spec.label, key);
});

test('pages_dir: a folder path, empty by default, and a relative path is inside the data directory', () => {
  assert.equal(CONFIG_KEYS.pages_dir.type, 'path');
  assert.equal(CONFIG_KEYS.pages_dir.default, '');
  assert.equal(pagesDir(env, readConfig(env)), join(home, 'pages'));
  setConfig('pages_dir', join(home, 'notes'), env);
  assert.equal(readConfig(env).values.pages_dir, join(home, 'notes'));
  assert.equal(pagesDir(env, readConfig(env)), resolve(home, 'notes'));
  setConfig('pages_dir', 'out/pages', env);
  assert.equal(pagesDir(env, readConfig(env)), join(home, 'out', 'pages'));
  resetConfig('pages_dir', env);
  assert.equal(readConfig(env).values.pages_dir, '');
});

test('render: config gives the defaults, explicit draft frontmatter wins', () => {
  const defaults = { theme: 'shadcn', mode: 'dark', style: 'off' };
  const plain = renderDoc('## A\nUtilize it.', {}, defaults);
  assert.match(plain.html, /data-theme="shadcn" data-mode="dark"/);
  assert.equal(plain.warnings.length, 0, 'style: off comes from config');
  const explicit = renderDoc('---\ntheme: blueprint\n---\n## A\nx', {}, defaults);
  assert.match(explicit.html, /data-theme="blueprint"/);
  const flag = renderDoc('---\ntheme: blueprint\n---\n## A\nx', { theme: 'shadcn' }, defaults);
  assert.match(flag.html, /data-theme="shadcn"/, 'command-line arguments win');
});

test('storage: enum workspace | global, default workspace, and invalid value throws ConfigError', () => {
  assert.equal(CONFIG_KEYS.storage.type, 'enum');
  assert.deepEqual(CONFIG_KEYS.storage.choices, ['workspace', 'global']);
  assert.equal(CONFIG_KEYS.storage.default, 'workspace');
  assert.equal(readConfig(env).values.storage, 'workspace');

  setConfig('storage', 'global', env);
  assert.equal(readConfig(env).values.storage, 'global');
  setConfig('storage', 'workspace', env);
  assert.equal(readConfig(env).values.storage, 'workspace');
  assert.throws(() => setConfig('storage', 'cloud', env), (e) => e instanceof ConfigError && /workspace \| global/.test(e.message));
});

test('resolveStorageMode: respects pages_dir > explicit storage > AM_HOME > workspace default', () => {
  // Implicit AM_HOME without explicit storage resolves to global
  assert.equal(resolveStorageMode(env, readConfig(env)), 'global');

  // Explicit storage: workspace in config.stored overrides AM_HOME
  setConfig('storage', 'workspace', env);
  assert.equal(resolveStorageMode(env, readConfig(env)), 'workspace');

  // Non-empty pages_dir overrides explicit storage: workspace
  setConfig('pages_dir', 'custom-pages', env);
  assert.equal(resolveStorageMode(env, readConfig(env)), 'global');
  resetConfig('pages_dir', env);

  // Explicit storage: global without AM_HOME
  assert.equal(resolveStorageMode({}, { values: { storage: 'global', pages_dir: '' }, stored: { storage: 'global' } }), 'global');

  // Neither AM_HOME nor pages_dir nor explicit storage -> default workspace
  assert.equal(resolveStorageMode({}, { values: { storage: 'workspace', pages_dir: '' }, stored: {} }), 'workspace');
  assert.equal(resolveStorageMode({ AM_HOME: '   ' }, { values: { storage: 'workspace', pages_dir: '' }, stored: {} }), 'workspace');

  // Invalid stored storage falls back to AM_HOME -> global (or workspace without AM_HOME)
  writeFileSync(configPath(env), JSON.stringify({ storage: 'invalid' }));
  assert.equal(resolveStorageMode(env, readConfig(env)), 'global');
  assert.equal(resolveStorageMode({}, { values: { storage: 'workspace', pages_dir: '' }, stored: { storage: 'invalid' } }), 'workspace');
  assert.equal(amHome({ AM_HOME: '   ' }), defaultHome());
  assert.equal(amHome({ AM_HOME: `  ${home}  ` }), home);
});
