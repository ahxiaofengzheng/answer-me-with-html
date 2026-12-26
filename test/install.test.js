// Regression tests for install layouts: manifests agree on the version, referenced files exist, and the bundled skill directory runs outside the repository.
// The real npx skills / claude plugin validate install checks run in the CI install job (scripts/smoke-install.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, mkdtempSync, mkdirSync, symlinkSync, realpathSync, cpSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { parseDocument } from 'yaml';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const json = (rel) => JSON.parse(readFileSync(join(ROOT, rel), 'utf8'));
const VERSION = json('package.json').version;

test('install: package.json, plugin.json and marketplace.json have the same version', () => {
  assert.equal(json('skills/.claude-plugin/plugin.json').version, VERSION);
  for (const p of json('.claude-plugin/marketplace.json').plugins) assert.equal(p.version, VERSION, p.name);
});

test('install: every marketplace plugin exists and its name matches plugin.json', () => {
  for (const p of json('.claude-plugin/marketplace.json').plugins) {
    const manifest = join(p.source, '.claude-plugin/plugin.json');
    assert.ok(existsSync(join(ROOT, manifest)), `${p.name}: missing ${manifest}`);
    assert.equal(json(manifest).name, p.name);
  }
});

// Claude Code runs npm install in a copied plugin whose root has package.json and a lockfile, and the
// node_modules/.bin symlinks it leaves stop the plugin from being copied to an SSH host (#361).
test('install: no marketplace plugin root holds package.json or a symlink', () => {
  const symlinks = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isSymbolicLink() ? [join(dir, e.name)] : e.isDirectory() ? symlinks(join(dir, e.name)) : []);
  for (const p of json('.claude-plugin/marketplace.json').plugins) {
    assert.notEqual(p.source.replace(/\/$/, ''), '.', `${p.name}: the plugin root is the repository root`);
    assert.ok(!existsSync(join(ROOT, p.source, 'package.json')), `${p.name}: package.json in the plugin root`);
    // Git for Windows checks a symlink out as a text file by default, so a linked folder would be empty there.
    assert.deepEqual(symlinks(join(ROOT, p.source)), [], `${p.name}: symlinks in the plugin root`);
  }
});

// npm ci downloads from the lockfile's resolved URLs, so a local mirror written into the lock makes CI depend on that mirror.
test('install: every package in package-lock.json resolves from registry.npmjs.org', () => {
  const offRegistry = Object.entries(json('package-lock.json').packages)
    .filter(([, p]) => p.resolved && !p.resolved.startsWith('https://registry.npmjs.org/'))
    .map(([name, p]) => `${name}: ${p.resolved}`);
  assert.deepEqual(offRegistry, [], 'reinstall with npm install --registry=https://registry.npmjs.org/');
});

test('install: script paths referenced by commands and SKILL.md exist', () => {
  // The plugin root is skills/ (see .claude-plugin/marketplace.json).
  for (const f of readdirSync(join(ROOT, 'skills/commands'))) {
    for (const [, rel] of readFileSync(join(ROOT, 'skills/commands', f), 'utf8').matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([\w./-]+)/g)) {
      assert.ok(!rel.split('/').includes('..'), `${f}: ${rel} leaves the plugin root`);
      assert.ok(existsSync(join(ROOT, 'skills', rel)), `${f}: ${rel}`);
    }
  }
  const skill = readFileSync(join(ROOT, 'skills/answer-me-with-html/SKILL.md'), 'utf8');
  for (const [, rel] of skill.matchAll(/\$\{CLAUDE_SKILL_DIR\}\/([\w./-]+)/g)) {
    assert.ok(existsSync(join(ROOT, 'skills/answer-me-with-html', rel)), rel);
  }
});

test('install: the skill directory copied elsewhere renders a page without node_modules', () => {
  const dir = mkdtempSync(join(tmpdir(), 'am-install-'));
  try {
    cpSync(join(ROOT, 'skills/answer-me-with-html'), join(dir, 'skill'), { recursive: true });
    const out = execFileSync(process.execPath, [join(dir, 'skill/scripts/am.mjs'), 'render', '-', '--no-open', '-o', join(dir, 'p.html')], {
      input: '## A 标题\n```flow\nA -> B\n```\n',
      env: { ...process.env, AM_HOME: join(dir, 'home'), AM_NO_UPDATE_CHECK: '1' },
      encoding: 'utf8',
    });
    assert.match(out, /✓ .*p\.html/);
    assert.match(readFileSync(join(dir, 'p.html'), 'utf8'), /<svg/);
    assert.match(execFileSync(process.execPath, [join(dir, 'skill/scripts/am.mjs'), '--version'], { encoding: 'utf8' }), new RegExp(VERSION.replace(/\./g, '\\.')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('install: package.json declares the DSH bundle patch, and the patch ships in the package', () => {
  const pkg = json('package.json');
  const patch = pkg.dsh?.bundle?.patch;
  assert.equal(patch, './cordis.patch.yml');
  assert.ok(existsSync(join(ROOT, patch)), `missing ${patch}`);
  assert.ok(pkg.files.includes(patch.replace(/^\.\//, '')), 'cordis.patch.yml must be listed in "files"');
});

// dsh-plugin-hub 1.6.6 and older resolve the entry as exports["."], then main, then index.js, and block a git install that lacks it (#218).
test('install: the package entry ships in the package and has no side effects on import', async () => {
  const pkg = json('package.json');
  assert.equal(pkg.exports?.['.'], undefined, 'exports would hide answer-me-with-html/package.json from cordis.patch.yml');
  const entry = (pkg.main ?? 'index.js').replace(/^\.\//, '');
  assert.equal(entry, 'index.js');
  assert.ok(existsSync(join(ROOT, entry)), `missing ${entry}`);
  assert.ok(pkg.files.includes(entry), `${entry} must be listed in "files"`);
  assert.deepEqual(Object.keys(await import(pathToFileURL(join(ROOT, entry)).href)), []);
});

// DSH's plugin page reads the icon and locale/<language>.json from the installed package; a bad file makes it reject the package's metadata.
test('install: the DSH icon and display text ship in the package and fit what DSH reads', () => {
  const pkg = json('package.json');
  const icon = pkg.icon.replace(/^\.\//, '');
  assert.match(icon, /\.svg$/);
  assert.ok(pkg.files.includes(icon), `${icon} must be listed in "files"`);
  assert.ok(readFileSync(join(ROOT, icon)).length <= 256 * 1024, 'DSH refuses an icon over 256 KiB');
  assert.ok(pkg.files.includes('locale'));
  const locales = readdirSync(join(ROOT, 'locale'));
  assert.ok(locales.includes('en.json'), 'DSH reads the other languages only next to en.json');
  for (const file of locales) {
    const { meta } = json(`locale/${file}`);
    for (const key of ['title', 'description']) assert.ok(typeof meta[key] === 'string' && meta[key].trim(), `${file}: meta.${key}`);
  }
});

// The `!!js` expression is the one thing that can silently drop the skill from every DSH session, so run the shipped text the way the loader does.
const skipSymlink = process.platform === 'win32' ? 'creating directory symlinks on Windows needs privileges' : false;
test('install: the DSH patch resolves bundledSkillDir to the skills directory of the installed package', { skip: skipSymlink }, () => {
  const expr = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8').match(/bundledSkillDir:\s*!!js\s*(.+)$/m)?.[1];
  assert.ok(expr, 'cordis.patch.yml has no `bundledSkillDir: !!js <expr>` line');
  const profile = mkdtempSync(join(tmpdir(), 'am-dsh-'));
  try {
    mkdirSync(join(profile, 'node_modules'));
    symlinkSync(ROOT, join(profile, 'node_modules', json('package.json').name), 'dir');
    const dir = new Function('baseUrl', `return ${expr}`)(`${profile}/`);
    assert.equal(realpathSync(dir), realpathSync(join(ROOT, 'skills')));
    assert.ok(existsSync(join(dir, 'answer-me-with-html/SKILL.md')));
    assert.ok(existsSync(join(dir, 'answer-me-with-html/scripts/am.mjs')));
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
});

test('install: Antigravity plugin metadata matches version, points to am-mcp.mjs, and has no duplicate SKILL.md', () => {
  const pkg = json('package.json');
  const plugin = json('plugins/antigravity/plugin.json');
  assert.equal(plugin.name, 'answer-me-with-html');
  assert.equal(plugin.version, pkg.version);
  assert.ok(existsSync(join(ROOT, 'plugins/antigravity/rules/AGENTS.md')));

  const mcp = json('plugins/antigravity/mcp_config.json');
  const entry = mcp.mcpServers?.['answer-me-with-html'];
  assert.equal(entry?.command, 'node');
  assert.ok(Array.isArray(entry?.args) && entry.args.includes('${PLUGIN_ROOT}/skills/answer-me-with-html/scripts/am-mcp.mjs'));

  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    assert.equal(e.isSymbolicLink(), false, `unexpected symlink: ${full}`);
    return e.isDirectory() ? walk(full) : [full];
  });
  const files = walk(join(ROOT, 'plugins/antigravity'));
  assert.equal(files.some((f) => f.endsWith('SKILL.md')), false, 'plugins/antigravity must not duplicate SKILL.md');
});

test('install: installAntigravity assembles a standalone plugin directory that starts MCP without node_modules', async () => {
  const { installAntigravity } = await import('../scripts/install-antigravity.mjs');
  const tmp = mkdtempSync(join(tmpdir(), 'am-agy-install-'));
  const targetDir = join(tmp, 'answer-me-with-html');
  const home = join(tmp, 'am-home');
  try {
    installAntigravity({ targetDir, rootDir: ROOT });
    for (const rel of [
      'plugin.json',
      'mcp_config.json',
      'rules/AGENTS.md',
      'assets/logo.svg',
      'skills/answer-me-with-html/SKILL.md',
      'skills/answer-me-with-html/scripts/am.mjs',
      'skills/answer-me-with-html/scripts/am-mcp.mjs',
      'skills/answer-me-with-html/vendor/diagram-design/GUIDE.md',
      'skills/answer-me-with-html/vendor/diagram-design/references/visual-type-guide.md',
    ]) {
      assert.ok(existsSync(join(targetDir, rel)), `missing assembled ${rel}`);
    }
    const walkDirs = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      assert.equal(e.isSymbolicLink(), false);
      assert.notEqual(e.name, 'node_modules');
      assert.notEqual(e.name, 'package.json');
      const full = join(dir, e.name);
      return e.isDirectory() ? walkDirs(full) : [];
    });
    walkDirs(targetDir);

    const mcpCfg = JSON.parse(readFileSync(join(targetDir, 'mcp_config.json'), 'utf8'));
    const srv = mcpCfg.mcpServers['answer-me-with-html'];
    const args = srv.args.map((a) => a.replace('${PLUGIN_ROOT}', targetDir));
    const transport = new StdioClientTransport({
      command: srv.command,
      args,
      env: { ...process.env, AM_HOME: home, AM_BROKER_IDLE_MS: '100' },
      cwd: ROOT,
    });
    const client = new Client({ name: 'agy-install-test', version: '1.0.0' }, {});
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      assert.ok(tools.some((t) => t.name === 'am_render'));
    } finally {
      await client.close();
      const brokerFile = join(home, 'broker.json');
      if (existsSync(brokerFile)) {
        try {
          const { pid } = JSON.parse(readFileSync(brokerFile, 'utf8'));
          const deadline = Date.now() + 1500;
          while (Date.now() < deadline && existsSync(brokerFile)) {
            await new Promise((r) => setTimeout(r, 50));
          }
          if (pid && existsSync(brokerFile)) {
            try { process.kill(pid); } catch { /* Already exited. */ }
          }
        } catch { /* Ignore cleanup parse race. */ }
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('install: vendored diagram-design contains trimmed core files and no SKILL.md, examples, package.json, or symlinks', () => {
  const vendorDir = join(ROOT, 'skills/answer-me-with-html/vendor/diagram-design');
  for (const rel of [
    'LICENSE',
    'GUIDE.md',
    'references/visual-type-guide.md',
    'assets/template-explore.html',
    'scripts/mermaid_extract.py',
  ]) {
    assert.ok(existsSync(join(vendorDir, rel)), `missing vendored ${rel}`);
  }

  const guide = readFileSync(join(vendorDir, 'GUIDE.md'), 'utf8');
  assert.equal(/^---\r?\n/.test(guide), false, 'GUIDE.md must not start with YAML frontmatter');

  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    assert.equal(e.isSymbolicLink(), false, `unexpected symlink: ${full}`);
    return e.isDirectory() ? walk(full) : [full];
  });
  const files = walk(vendorDir);
  assert.equal(files.some((f) => /(?:^|[\\/])SKILL\.md$/.test(f)), false, 'vendor/diagram-design must not contain SKILL.md');
  assert.equal(files.some((f) => /(?:^|[\\/])package\.json$/.test(f)), false, 'vendor/diagram-design must not contain package.json');
  assert.equal(files.some((f) => /(?:^|[\\/])example-.*\.html$/.test(f)), false, 'vendor/diagram-design must not contain example-*.html');
});

test('install: skills/.mcp.json points Claude Code and Grok Build to am-mcp.mjs inside the plugin root', () => {
  const plugin = json('skills/.claude-plugin/plugin.json');
  assert.equal(plugin.skills, './');

  const mcp = json('skills/.mcp.json');
  const entry = mcp.mcpServers?.['answer-me-with-html'];
  assert.equal(entry?.command, 'node');
  assert.deepEqual(entry?.args, ['${CLAUDE_PLUGIN_ROOT}/answer-me-with-html/scripts/am-mcp.mjs']);

  for (const arg of entry.args) {
    const match = arg.match(/^\$\{CLAUDE_PLUGIN_ROOT\}\/(.+)$/);
    assert.ok(match, `expected \${CLAUDE_PLUGIN_ROOT} prefix in ${arg}`);
    const rel = match[1];
    assert.ok(!rel.split('/').includes('..'), `${rel} leaves the plugin root`);
    assert.ok(existsSync(join(ROOT, 'skills', plugin.skills, rel)), `missing skills/${rel}`);
  }
});

test('install: cordis.patch.yml preserves skill provider and adds dsh-mcp-client with valid !!js args', () => {
  const raw = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8');
  const jsTag = { tag: 'tag:yaml.org,2002:js', resolve: (str) => ({ __jsExpr: str }) };
  const doc = parseDocument(raw, { customTags: [jsTag] });
  assert.deepEqual(doc.errors, [], `YAML parse errors: ${doc.errors.map((e) => e.message).join('; ')}`);
  assert.deepEqual(doc.warnings, [], `YAML parse warnings: ${doc.warnings.map((w) => w.message).join('; ')}`);

  const rows = doc.toJSON();
  assert.ok(Array.isArray(rows) && rows.length === 1 && Array.isArray(rows[0].insert));
  const items = rows[0].insert;
  assert.equal(items.length, 2);

  const skillItem = items.find((i) => i.id === 'answer-me-with-html-skill');
  assert.ok(skillItem, 'missing answer-me-with-html-skill');
  assert.equal(skillItem.name, '@deepseek-ai/dsh-skill-filesystem');
  assert.equal(skillItem.config.providerName, 'answer-me-with-html');
  assert.equal(skillItem.config.includeDefaultRoots, false);
  assert.equal(typeof skillItem.config.bundledSkillDir?.__jsExpr, 'string');

  const mcpItem = items.find((i) => i.id === 'answer-me-with-html-mcp');
  assert.ok(mcpItem, 'missing answer-me-with-html-mcp');
  assert.equal(mcpItem.name, '@deepseek-ai/dsh-mcp-client');
  assert.equal(mcpItem.config.serverName, 'answer-me-with-html');
  assert.equal(mcpItem.config.transport, 'stdio');
  assert.equal(mcpItem.config.command, 'node');
  assert.equal(mcpItem.config.toolCallTimeoutMs, 1800000);
  assert.equal(typeof mcpItem.config.args?.__jsExpr, 'string');

  const profile = mkdtempSync(join(tmpdir(), 'am-dsh-mcp-'));
  try {
    const pkgDir = join(profile, 'node_modules', json('package.json').name);
    mkdirSync(join(pkgDir, 'skills', 'answer-me-with-html', 'scripts'), { recursive: true });
    cpSync(join(ROOT, 'package.json'), join(pkgDir, 'package.json'));
    cpSync(join(ROOT, 'skills', 'answer-me-with-html', 'scripts', 'am-mcp.mjs'), join(pkgDir, 'skills', 'answer-me-with-html', 'scripts', 'am-mcp.mjs'));

    const baseUrl = pathToFileURL(join(profile, 'index.js')).href;
    const skillDir = new Function('baseUrl', `return ${skillItem.config.bundledSkillDir.__jsExpr}`)(baseUrl);
    assert.equal(realpathSync(skillDir), realpathSync(join(pkgDir, 'skills')));

    const args = new Function('baseUrl', `return ${mcpItem.config.args.__jsExpr}`)(baseUrl);
    assert.ok(Array.isArray(args) && args.length === 1);
    assert.equal(realpathSync(args[0]), realpathSync(join(pkgDir, 'skills', 'answer-me-with-html', 'scripts', 'am-mcp.mjs')));
    assert.ok(existsSync(join(ROOT, 'skills', 'answer-me-with-html', 'scripts', 'am-mcp.mjs')));
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
});

test('install: upsertTomlMcpServer preserves unrelated tables, multiline arrays, and comments, escapes Windows paths, and is idempotent', async () => {
  const { upsertTomlMcpServer } = await import('../src/harness-install.js');
  const winPath = 'C:\\Users\\Alice "A"\\skills\\am-mcp.mjs';
  const entry = {
    command: 'C:\\Program Files\\nodejs\\node.exe',
    args: [winPath],
    tool_timeout_sec: 1800,
    enabled: true,
  };

  const fromEmpty = upsertTomlMcpServer('', 'answer-me-with-html', entry);
  assert.match(fromEmpty, /^\[mcp_servers\.answer-me-with-html\]/m);
  assert.ok(fromEmpty.includes('command = "C:\\\\Program Files\\\\nodejs\\\\node.exe"'));
  assert.ok(fromEmpty.includes('args = ["C:\\\\Users\\\\Alice \\"A\\"\\\\skills\\\\am-mcp.mjs"]'));
  assert.ok(fromEmpty.includes('tool_timeout_sec = 1800'));
  assert.ok(fromEmpty.includes('enabled = true'));
  assert.equal(upsertTomlMcpServer(fromEmpty, 'answer-me-with-html', entry), fromEmpty);

  const existing = [
    '# Top-level comment',
    'model = "gpt-5"',
    '',
    '[mcp_servers.answer-me-with-html]',
    'command = "old-node"',
    'args = [',
    '  "old-script.mjs",',
    '  ["nested", "value"],',
    ']',
    'tool_timeout_sec = 60',
    '',
    '# Keep this comment for other',
    '[mcp_servers.other]',
    'command = "other-cmd"',
    'args = [',
    '  "--flag",',
    ']',
    '',
  ].join('\n');

  const updated = upsertTomlMcpServer(existing, 'answer-me-with-html', entry);
  assert.ok(updated.includes('# Top-level comment'));
  assert.ok(updated.includes('model = "gpt-5"'));
  assert.ok(!updated.includes('old-node'));
  assert.ok(!updated.includes('old-script.mjs'));
  assert.ok(!updated.includes('["nested", "value"]'));
  assert.ok(!updated.includes('tool_timeout_sec = 60'));
  assert.ok(updated.includes('# Keep this comment for other\n[mcp_servers.other]'));
  assert.ok(updated.includes('command = "other-cmd"'));
  assert.ok(updated.includes('  "--flag",'));
  assert.equal(upsertTomlMcpServer(updated, 'answer-me-with-html', entry), updated);
});

test('install: upsertTomlMcpServer handles quoted brackets and rejects unbalanced headers', async () => {
  const { upsertTomlMcpServer } = await import('../src/harness-install.js');
  const entry = { command: 'node', args: ['C:\\am-mcp.mjs'], tool_timeout_sec: 1800 };

  const codexConfig = [
    '[mcp_servers.answer-me-with-html]',
    'command = "old"',
    'tool_timeout_sec = 60',
    '',
    '[projects."D:\\\\work\\\\[v2]\\\\app"]',
    'trust_level = "trusted"',
    '',
    '[mcp_servers."quoted]name"]',
    'command = "keep-quoted"',
    '',
    '[[projects]]',
    'path = "D:\\\\next\\\\[id]"',
    '',
    '[notice]',
    'hide = true',
    '',
  ].join('\n');

  const updated = upsertTomlMcpServer(codexConfig, 'answer-me-with-html', entry);
  assert.ok(!updated.includes('command = "old"'));
  assert.ok(updated.includes('[projects."D:\\\\work\\\\[v2]\\\\app"]\ntrust_level = "trusted"'));
  assert.ok(updated.includes('[mcp_servers."quoted]name"]\ncommand = "keep-quoted"'));
  assert.ok(updated.includes('[[projects]]\npath = "D:\\\\next\\\\[id]"'));
  assert.ok(updated.includes('[notice]\nhide = true'));
  assert.equal(upsertTomlMcpServer(updated, 'answer-me-with-html', entry), updated);

  // Unbalanced or empty bracket lines must not prematurely terminate the target table.
  const unbalanced = [
    '[mcp_servers.answer-me-with-html]',
    'command = "old"',
    '[a]]',
    '[]',
    '[[]]',
    'leftover = "drop"',
    '',
    '[valid.next]',
    'keep = true',
    '',
  ].join('\n');

  const cleaned = upsertTomlMcpServer(unbalanced, 'answer-me-with-html', entry);
  assert.ok(!cleaned.includes('[a]]'));
  assert.ok(!cleaned.includes('[]'));
  assert.ok(!cleaned.includes('[[]]'));
  assert.ok(!cleaned.includes('leftover = "drop"'));
  assert.ok(cleaned.includes('[valid.next]\nkeep = true'));

  const unclosedArrayHeader = [
    '[mcp_servers.answer-me-with-html]',
    'command = "old"',
    '[[a]',
    'leftover = "drop"',
    '',
  ].join('\n');
  const cleanedArray = upsertTomlMcpServer(unclosedArrayHeader, 'answer-me-with-html', entry);
  assert.ok(!cleanedArray.includes('[[a]'));
  assert.ok(!cleanedArray.includes('leftover = "drop"'));

  const quotedTargetUpdated = upsertTomlMcpServer(updated, 'quoted]name', { command: 'new-quoted', args: [] });
  assert.ok(quotedTargetUpdated.includes('[mcp_servers."quoted]name"]\ncommand = "new-quoted"'));
  assert.ok(!quotedTargetUpdated.includes('command = "keep-quoted"'));
  assert.ok(quotedTargetUpdated.includes('[projects."D:\\\\work\\\\[v2]\\\\app"]\ntrust_level = "trusted"'));
  assert.ok(quotedTargetUpdated.includes('[[projects]]\npath = "D:\\\\next\\\\[id]"'));
  assert.ok(quotedTargetUpdated.includes('[notice]\nhide = true'));
});

test('install: installHarness handles codex, grok, claude, antigravity, dsh, and print', async () => {
  const { installHarness } = await import('../src/harness-install.js');
  const tmp = mkdtempSync(join(tmpdir(), 'am-harness-'));
  try {
    const home = join(tmp, 'home');
    const codexHome = join(tmp, 'custom-codex');
    const grokHome = join(tmp, 'custom-grok');
    const claudeDir = join(tmp, 'custom-claude');
    const scriptPath = 'C:\\test\\am-mcp.mjs';
    const execPath = 'node';

    // codex dryRun then real write + idempotency
    const codexDry = await installHarness('codex', { home, env: { CODEX_HOME: codexHome }, scriptPath, execPath, dryRun: true });
    assert.equal(codexDry.action, 'dry-run');
    assert.equal(existsSync(join(codexHome, 'config.toml')), false);
    assert.match(codexDry.content, /tool_timeout_sec = 1800/);

    const codexRes = await installHarness('codex', { home, env: { CODEX_HOME: codexHome }, scriptPath, execPath });
    assert.equal(codexRes.action, 'updated');
    const codexToml = readFileSync(join(codexHome, 'config.toml'), 'utf8');
    assert.ok(codexToml.includes('[mcp_servers.answer-me-with-html]'));
    assert.ok(codexToml.includes('args = ["C:\\\\test\\\\am-mcp.mjs"]'));
    assert.ok(codexToml.includes('tool_timeout_sec = 1800'));

    await installHarness('codex', { home, env: { CODEX_HOME: codexHome }, scriptPath, execPath });
    assert.equal(readFileSync(join(codexHome, 'config.toml'), 'utf8'), codexToml);

    // grok
    const grokRes = await installHarness('grok', { home, env: { GROK_HOME: grokHome }, scriptPath, execPath });
    assert.equal(grokRes.action, 'updated');
    const grokToml = readFileSync(join(grokHome, 'config.toml'), 'utf8');
    assert.ok(grokToml.includes('tool_timeout_sec = 6000'));

    // claude with active plugin in settings.json -> do not mutate ~/.claude.json
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'answer-me-with-html@answer-me-with-html': true } }));
    const claudeActive = await installHarness('claude', { home, env: { CLAUDE_CONFIG_DIR: claudeDir }, scriptPath, execPath });
    assert.equal(claudeActive.action, 'plugin-active');
    assert.match(claudeActive.message, /skills\/\.mcp\.json/);
    assert.equal(existsSync(join(home, '.claude.json')), false);

    // claude with installed_plugins.json and no disabled setting -> also plugin-active
    rmSync(join(claudeDir, 'settings.json'));
    mkdirSync(join(claudeDir, 'plugins'), { recursive: true });
    writeFileSync(join(claudeDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'answer-me-with-html@answer-me-with-html': [{ version: VERSION }] } }));
    const claudeInstalled = await installHarness('claude', { home, env: { CLAUDE_CONFIG_DIR: claudeDir }, scriptPath, execPath });
    assert.equal(claudeInstalled.action, 'plugin-active');
    assert.equal(existsSync(join(home, '.claude.json')), false);

    // claude explicitly disabled -> standalone upsert preserving unrelated keys
    writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'answer-me-with-html@answer-me-with-html': false } }));
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'x', args: [] } } }, null, 2));
    const claudeStandalone = await installHarness('claude', { home, env: { CLAUDE_CONFIG_DIR: claudeDir }, scriptPath, execPath });
    assert.equal(claudeStandalone.action, 'updated');
    const claudeCfg = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'));
    assert.equal(claudeCfg.theme, 'dark');
    assert.deepEqual(claudeCfg.mcpServers.other, { command: 'x', args: [] });
    assert.deepEqual(claudeCfg.mcpServers['answer-me-with-html'], { command: execPath, args: [scriptPath] });

    // antigravity repo checkout (dryRun + real install)
    const agyDry = await installHarness('antigravity', { home, env: {}, rootDir: ROOT, scriptPath, execPath, dryRun: true });
    assert.equal(agyDry.action, 'dry-run');
    assert.equal(existsSync(join(home, '.gemini', 'config', 'plugins', 'answer-me-with-html')), false);

    const agyRepo = await installHarness('antigravity', { home, env: {}, rootDir: ROOT, scriptPath, execPath });
    assert.equal(agyRepo.action, 'installed');
    assert.ok(existsSync(join(home, '.gemini', 'config', 'plugins', 'answer-me-with-html', 'mcp_config.json')));

    // antigravity standalone (no plugins/antigravity/)
    const standaloneRoot = join(tmp, 'standalone-root');
    mkdirSync(standaloneRoot, { recursive: true });
    const agyStandalone = await installHarness('antigravity', { home, env: {}, rootDir: standaloneRoot, scriptPath, execPath });
    assert.equal(agyStandalone.action, 'updated');
    const agyCfg = JSON.parse(readFileSync(join(home, '.gemini', 'antigravity', 'mcp_config.json'), 'utf8'));
    assert.deepEqual(agyCfg.mcpServers['answer-me-with-html'], { command: execPath, args: [scriptPath] });

    // dsh guidance
    const dshRes = await installHarness('dsh', { home, env: {}, scriptPath, execPath });
    assert.equal(dshRes.action, 'print');
    assert.match(dshRes.content, /dsh plugin --profile/);
    assert.match(dshRes.content, /cordis\.patch\.yml/);
    assert.match(dshRes.content, /1800000/);
    assert.match(dshRes.content, /@sugarforever\/dsh-mcp-apps/);
    assert.match(dshRes.content, /@openma\/dsh-mcp-apps/);

    // print snippets
    const printRes = await installHarness('print', { home, env: {}, scriptPath, execPath });
    assert.equal(printRes.action, 'print');
    assert.match(printRes.content, /tool_timeout_sec = 1800/);
    assert.match(printRes.content, /tool_timeout_sec = 6000/);
    assert.match(printRes.content, /mcpServers/);
    assert.match(printRes.content, /dsh plugin --profile/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('install: runInstallCli supports --help, --dry-run, and rejects missing or unknown targets', async () => {
  const { runInstallCli } = await import('../src/harness-install.js');
  const makeIo = () => {
    const out = [];
    const err = [];
    let exitCode = 0;
    return {
      out,
      err,
      get exitCode() { return exitCode; },
      io: {
        stdout: { write: (s) => out.push(s) },
        stderr: { write: (s) => err.push(s) },
        env: {},
        setExitCode: (code) => { exitCode = code; },
      },
    };
  };

  const help = makeIo();
  await runInstallCli(['--help'], help.io);
  assert.equal(help.exitCode, 0);
  assert.match(help.out.join(''), /codex\|grok\|claude\|antigravity\|dsh\|print/);

  const missing = makeIo();
  await runInstallCli([], missing.io);
  assert.equal(missing.exitCode, 1);
  assert.match(missing.err.join(''), /target/i);

  const unknown = makeIo();
  await runInstallCli(['nope'], unknown.io);
  assert.equal(unknown.exitCode, 1);
  assert.match(unknown.err.join(''), /unknown/i);

  const tmp = mkdtempSync(join(tmpdir(), 'am-cli-install-'));
  try {
    const dry = makeIo();
    dry.io.env = { CODEX_HOME: join(tmp, 'codex') };
    await runInstallCli(['codex', '--dry-run'], dry.io);
    assert.equal(dry.exitCode, 0);
    assert.match(dry.out.join(''), /\[mcp_servers\.answer-me-with-html\]/);
    assert.equal(existsSync(join(tmp, 'codex', 'config.toml')), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('install: standalone am-mcp.mjs runs install codex with zero node_modules and package.json exposes install:harness', () => {
  assert.equal(json('package.json').scripts['install:harness'], 'node scripts/install-harness.mjs');
  const tmp = mkdtempSync(join(tmpdir(), 'am-standalone-install-'));
  try {
    const skillDir = join(tmp, 'skill');
    const codexHome = join(tmp, 'codex-home');
    cpSync(join(ROOT, 'skills/answer-me-with-html'), skillDir, { recursive: true });
    const mcpScript = join(skillDir, 'scripts', 'am-mcp.mjs');
    const out = execFileSync(process.execPath, [mcpScript, 'install', 'codex'], {
      env: { ...process.env, HOME: tmp, CODEX_HOME: codexHome },
      encoding: 'utf8',
    });
    assert.match(out, /config\.toml/);
    const toml = readFileSync(join(codexHome, 'config.toml'), 'utf8');
    const escapedPath = mcpScript.replace(/\\/g, '\\\\');
    assert.ok(toml.includes(escapedPath), `expected ${escapedPath} in:\n${toml}`);
    assert.ok(toml.includes('tool_timeout_sec = 1800'));

    const helpOut = execFileSync(process.execPath, [join(ROOT, 'scripts/install-harness.mjs'), '--help'], { encoding: 'utf8' });
    assert.match(helpOut, /codex\|grok\|claude\|antigravity\|dsh\|print/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('install: JSON config handles UTF-8 BOM, invalid JSON includes file path and cause, and bare Claude disable key suppresses namespaced plugin', async () => {
  const { installHarness } = await import('../src/harness-install.js');
  const tmp = mkdtempSync(join(tmpdir(), 'am-install-bom-'));
  try {
    const home = join(tmp, 'home');
    const claudeDir = join(tmp, 'claude');
    const scriptPath = 'C:\\test\\am-mcp.mjs';
    mkdirSync(home, { recursive: true });
    mkdirSync(join(claudeDir, 'plugins'), { recursive: true });

    // Bare key "answer-me-with-html": false in BOM-prefixed settings.json suppresses "answer-me-with-html@answer-me-with-html".
    writeFileSync(
      join(claudeDir, 'settings.json'),
      `\uFEFF${JSON.stringify({ enabledPlugins: { 'answer-me-with-html': false } })}`,
      'utf8',
    );
    writeFileSync(
      join(claudeDir, 'plugins', 'installed_plugins.json'),
      JSON.stringify({ version: 2, plugins: { 'answer-me-with-html@answer-me-with-html': [{ version: VERSION }] } }),
      'utf8',
    );

    // UTF-8 BOM-prefixed .claude.json updates cleanly.
    const claudeJson = join(home, '.claude.json');
    writeFileSync(
      claudeJson,
      `\uFEFF${JSON.stringify({ theme: 'light', mcpServers: {} }, null, 2)}`,
      'utf8',
    );
    const updated = await installHarness('claude', { home, env: { CLAUDE_CONFIG_DIR: claudeDir }, scriptPath, execPath: 'node' });
    assert.equal(updated.action, 'updated');
    const parsed = JSON.parse(readFileSync(claudeJson, 'utf8'));
    assert.equal(parsed.theme, 'light');
    assert.deepEqual(parsed.mcpServers['answer-me-with-html'], { command: 'node', args: [scriptPath] });

    // Invalid JSON throws Error naming the file path and preserving the original SyntaxError cause.
    writeFileSync(claudeJson, '{not valid json', 'utf8');
    await assert.rejects(
      () => installHarness('claude', { home, env: { CLAUDE_CONFIG_DIR: claudeDir }, scriptPath, execPath: 'node' }),
      (err) => {
        assert.ok(err instanceof Error);
        assert.ok(err.message.includes('Invalid JSON in'));
        assert.ok(err.message.includes(claudeJson));
        assert.ok(err.cause instanceof SyntaxError);
        return true;
      },
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
