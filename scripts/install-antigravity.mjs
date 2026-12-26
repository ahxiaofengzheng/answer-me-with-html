// Assemble a standalone, symlink-free Antigravity plugin folder from this repository.
// Default target: ~/.gemini/config/plugins/answer-me-with-html (override via CLI arg or ANTIGRAVITY_PLUGIN_DIR).
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = fileURLToPath(new URL('..', import.meta.url));
const DEFAULT_TARGET = join(homedir(), '.gemini', 'config', 'plugins', 'answer-me-with-html');

export function installAntigravity({
  targetDir = process.env.ANTIGRAVITY_PLUGIN_DIR || DEFAULT_TARGET,
  rootDir = DEFAULT_ROOT,
} = {}) {
  const srcRoot = resolve(rootDir);
  const dest = resolve(targetDir);
  const pluginSrc = join(srcRoot, 'plugins', 'antigravity');
  const skillSrc = join(srcRoot, 'skills', 'answer-me-with-html');

  const required = [
    join(pluginSrc, 'plugin.json'),
    join(pluginSrc, 'mcp_config.json'),
    join(pluginSrc, 'rules', 'AGENTS.md'),
    join(srcRoot, 'docs', 'logo.svg'),
    join(skillSrc, 'SKILL.md'),
    join(skillSrc, 'scripts', 'am.mjs'),
    join(skillSrc, 'scripts', 'am-mcp.mjs'),
  ];
  for (const file of required) {
    if (!existsSync(file)) throw new Error(`Missing required build/plugin asset: ${file}. Run npm run build first.`);
  }

  rmSync(dest, { recursive: true, force: true });
  mkdirSync(join(dest, 'rules'), { recursive: true });
  mkdirSync(join(dest, 'assets'), { recursive: true });
  mkdirSync(join(dest, 'skills', 'answer-me-with-html', 'scripts'), { recursive: true });

  cpSync(join(pluginSrc, 'plugin.json'), join(dest, 'plugin.json'));
  cpSync(join(pluginSrc, 'mcp_config.json'), join(dest, 'mcp_config.json'));
  cpSync(join(pluginSrc, 'rules', 'AGENTS.md'), join(dest, 'rules', 'AGENTS.md'));
  cpSync(join(srcRoot, 'docs', 'logo.svg'), join(dest, 'assets', 'logo.svg'));

  cpSync(join(skillSrc, 'SKILL.md'), join(dest, 'skills', 'answer-me-with-html', 'SKILL.md'));
  cpSync(join(skillSrc, 'scripts', 'am.mjs'), join(dest, 'skills', 'answer-me-with-html', 'scripts', 'am.mjs'));
  cpSync(join(skillSrc, 'scripts', 'am-mcp.mjs'), join(dest, 'skills', 'answer-me-with-html', 'scripts', 'am-mcp.mjs'));

  for (const optionalDir of ['references', 'licenses', 'vendor']) {
    const dir = join(skillSrc, optionalDir);
    if (existsSync(dir)) {
      cpSync(dir, join(dest, 'skills', 'answer-me-with-html', optionalDir), { recursive: true, dereference: true });
    }
  }
  return dest;
}

const invoked = process.argv[1] ? resolve(process.argv[1]) : '';
const self = resolve(fileURLToPath(import.meta.url));
if (invoked === self) {
  const custom = process.argv[2];
  const installed = installAntigravity(custom ? { targetDir: custom } : {});
  writeFileSync(process.stdout.fd, `Installed Antigravity plugin at ${installed}\n`);
}
