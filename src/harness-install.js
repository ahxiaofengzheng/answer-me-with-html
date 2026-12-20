// Cross-harness MCP installer using only Node.js built-ins so the bundled am-mcp.mjs runs with zero node_modules.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SERVER_NAME = 'answer-me-with-html';
const VALID_TARGETS = ['codex', 'grok', 'claude', 'antigravity', 'dsh', 'print'];
const SELF_PATH = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = resolve(dirname(SELF_PATH), '..');

const CODEX_TIMEOUT_SEC = 1800;
const GROK_TIMEOUT_SEC = 6000;
const DSH_TIMEOUT_MS = 1800000;

function resolveScriptPath(rootDir, scriptPath) {
  if (scriptPath) return resolve(scriptPath);
  if (SELF_PATH.endsWith('am-mcp.mjs')) return SELF_PATH;
  return join(rootDir, 'skills', SERVER_NAME, 'scripts', 'am-mcp.mjs');
}

function resolveHome(home, env) {
  return resolve(home || env?.HOME || env?.USERPROFILE || homedir());
}

function escapeTomlString(value) {
  let out = '';
  for (const ch of String(value)) {
    const code = ch.charCodeAt(0);
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\f') out += '\\f';
    else if (ch === '\r') out += '\\r';
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return out;
}

function formatTomlValue(value) {
  if (typeof value === 'string') return `"${escapeTomlString(value)}"`;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`TOML number must be finite: ${value}`);
    return String(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) return `[${value.map(formatTomlValue).join(', ')}]`;
  throw new TypeError(`Unsupported TOML value type: ${typeof value}`);
}

function formatTomlKey(key) {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : `"${escapeTomlString(key)}"`;
}

function formatTomlTable(serverName, entry, eol = '\n') {
  const header = `[mcp_servers.${formatTomlKey(serverName)}]`;
  const lines = [header];
  const keys = [];
  for (const key of ['command', 'args']) {
    if (key in entry && entry[key] !== undefined) keys.push(key);
  }
  for (const key of Object.keys(entry)) {
    if (!keys.includes(key) && entry[key] !== undefined) keys.push(key);
  }
  for (const key of keys) {
    lines.push(`${formatTomlKey(key)} = ${formatTomlValue(entry[key])}`);
  }
  return lines.join(eol);
}

// Track multiline strings and bracket depth outside comments so nested arrays like ["a", "b"] never look like section headers.
function scanTomlLineState(line, state) {
  let i = 0;
  let inBasic = false;
  let inLiteral = false;
  while (i < line.length) {
    if (state.multilineBasic) {
      if (line.startsWith('"""', i)) {
        state.multilineBasic = false;
        i += 3;
      } else if (line[i] === '\\') {
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (state.multilineLiteral) {
      if (line.startsWith("'''", i)) {
        state.multilineLiteral = false;
        i += 3;
      } else {
        i += 1;
      }
      continue;
    }
    const ch = line[i];
    if (inBasic) {
      if (ch === '\\') i += 2;
      else if (ch === '"') { inBasic = false; i += 1; }
      else i += 1;
      continue;
    }
    if (inLiteral) {
      if (ch === "'") inLiteral = false;
      i += 1;
      continue;
    }
    if (ch === '#') break;
    if (line.startsWith('"""', i)) { state.multilineBasic = true; i += 3; continue; }
    if (line.startsWith("'''", i)) { state.multilineLiteral = true; i += 3; continue; }
    if (ch === '"') { inBasic = true; i += 1; continue; }
    if (ch === "'") { inLiteral = true; i += 1; continue; }
    if (ch === '[') state.bracketDepth += 1;
    else if (ch === ']' && state.bracketDepth > 0) state.bracketDepth -= 1;
    i += 1;
  }
}

function isSectionHeader(line) {
  let i = 0;
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
  if (line[i] !== '[') return false;
  const isArrayTable = line[i + 1] === '[';
  i += isArrayTable ? 2 : 1;
  const keyStart = i;
  let inBasic = false;
  let inLiteral = false;
  let hasKeyContent = false;
  let closed = false;

  while (i < line.length) {
    const ch = line[i];
    if (inBasic) {
      if (ch === '\\') i += 2;
      else if (ch === '"') { inBasic = false; i += 1; }
      else i += 1;
      continue;
    }
    if (inLiteral) {
      if (ch === "'") inLiteral = false;
      i += 1;
      continue;
    }
    if (ch === '"') { inBasic = true; hasKeyContent = true; i += 1; continue; }
    if (ch === "'") { inLiteral = true; hasKeyContent = true; i += 1; continue; }
    if (ch === '#' || ch === '[') return false;
    if (ch === ']') {
      if (i === keyStart || !hasKeyContent) return false;
      if (isArrayTable) {
        if (line[i + 1] !== ']') return false;
        i += 2;
      } else {
        i += 1;
      }
      closed = true;
      break;
    }
    if (ch !== ' ' && ch !== '\t') hasKeyContent = true;
    i += 1;
  }

  if (!closed) return false;
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
  return i === line.length || line[i] === '#';
}

function isTargetHeader(line, serverName) {
  const escapedBare = serverName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedQuoted = escapeTomlString(serverName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^\\s*\\[\\s*mcp_servers\\.(?:${escapedBare}|"${escapedQuoted}"|'${escapedBare}')\\s*\\]\\s*(?:#.*)?$`);
  return re.test(line);
}

export function upsertTomlMcpServer(tomlText, serverName, entry) {
  const source = typeof tomlText === 'string' ? tomlText : '';
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const blockLines = formatTomlTable(serverName, entry, eol).split(eol);

  if (!source.trim()) {
    return `${blockLines.join(eol)}${eol}`;
  }

  const normalized = source.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();

  const state = { multilineBasic: false, multilineLiteral: false, bracketDepth: 0 };
  let startIdx = -1;
  let nextHeaderIdx = lines.length;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const atTopLevel = !state.multilineBasic && !state.multilineLiteral && state.bracketDepth === 0;
    if (atTopLevel && isSectionHeader(line)) {
      if (startIdx === -1) {
        if (isTargetHeader(line, serverName)) {
          startIdx = i;
        }
      } else {
        nextHeaderIdx = i;
        break;
      }
    }
    scanTomlLineState(line, state);
  }

  if (startIdx === -1) {
    const trimmed = lines.join(eol).replace(/(?:\r?\n)+$/, '');
    return `${trimmed}${eol}${eol}${blockLines.join(eol)}${eol}`;
  }

  // Keep comments immediately attached to the following section header (or trailing blank-line-separated EOF comments).
  let preserveFrom = nextHeaderIdx;
  if (nextHeaderIdx < lines.length) {
    let cursor = nextHeaderIdx;
    while (cursor > startIdx + 1 && /^\s*#/.test(lines[cursor - 1])) cursor -= 1;
    preserveFrom = cursor;
  } else {
    let cursor = lines.length;
    while (cursor > startIdx + 1 && lines[cursor - 1].trim() === '') cursor -= 1;
    let commentStart = cursor;
    while (commentStart > startIdx + 1 && /^\s*#/.test(lines[commentStart - 1])) commentStart -= 1;
    if (commentStart < cursor && commentStart > startIdx + 1 && lines[commentStart - 1].trim() === '') {
      preserveFrom = commentStart;
    }
  }

  const before = lines.slice(0, startIdx);
  while (before.length && before[before.length - 1].trim() === '') before.pop();

  const after = lines.slice(preserveFrom);
  while (after.length && after[0].trim() === '') after.shift();

  const parts = [];
  if (before.length) parts.push(before.join(eol));
  parts.push(blockLines.join(eol));
  if (after.length) parts.push(after.join(eol));
  return `${parts.join(`${eol}${eol}`)}${eol}`;
}

function stripBom(text) {
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

function readJsonIfExists(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(stripBom(readFileSync(filePath, 'utf8')));
  } catch {
    return null;
  }
}

function upsertJsonMcpServer(filePath, entry, { dryRun = false } = {}) {
  let root = {};
  if (existsSync(filePath)) {
    const raw = stripBom(readFileSync(filePath, 'utf8'));
    try {
      root = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Invalid JSON in ${filePath}: ${err.message}`, { cause: err });
    }
    if (!root || typeof root !== 'object' || Array.isArray(root)) {
      throw new Error(`Expected JSON object in ${filePath}`);
    }
  }
  const mcpServers = root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers)
    ? { ...root.mcpServers }
    : {};
  mcpServers[SERVER_NAME] = entry;
  const content = `${JSON.stringify({ ...root, mcpServers }, null, 2)}\n`;
  if (!dryRun) {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, content, 'utf8');
  }
  return content;
}

function detectClaudePluginActive(claudeConfigDir) {
  const keyRe = /^answer-me-with-html(?:@|$)/;
  const disabled = new Set();
  const settings = readJsonIfExists(join(claudeConfigDir, 'settings.json'));
  const enabledPlugins = settings?.enabledPlugins;
  if (enabledPlugins && typeof enabledPlugins === 'object') {
    for (const [key, val] of Object.entries(enabledPlugins)) {
      if (!keyRe.test(key)) continue;
      if (val === true) return true;
      if (val === false) disabled.add(key);
    }
  }
  const installed = readJsonIfExists(join(claudeConfigDir, 'plugins', 'installed_plugins.json'));
  const pluginMap = installed?.plugins && typeof installed.plugins === 'object' ? installed.plugins : installed;
  if (pluginMap && typeof pluginMap === 'object') {
    for (const [key, val] of Object.entries(pluginMap)) {
      if (!keyRe.test(key)) continue;
      if (disabled.has(key) || disabled.has(key.split('@')[0])) continue;
      if (Array.isArray(val) ? val.length > 0 : Boolean(val)) return true;
    }
  }
  return false;
}

function formatDshGuidance() {
  return [
    'DeepSeek Harness (dsh) setup:',
    '  dsh plugin --profile <profile> add github:QingYunA/answer-me-with-html',
    '  (or pass your local checkout path instead of github:QingYunA/answer-me-with-html)',
    '',
    `The bundle patch (cordis.patch.yml) mounts both:`,
    '  - answer-me-with-html-skill (@deepseek-ai/dsh-skill-filesystem)',
    `  - answer-me-with-html-mcp (@deepseek-ai/dsh-mcp-client, toolCallTimeoutMs: ${DSH_TIMEOUT_MS})`,
    '',
    'Conflict warning: if @sugarforever/dsh-mcp-apps or @openma/dsh-mcp-apps is installed,',
    'disable one MCP server entry so am_* tools are not registered twice.',
  ].join('\n');
}

function formatPrintSnippets(execPath, scriptPath) {
  const codexToml = upsertTomlMcpServer('', SERVER_NAME, {
    command: execPath,
    args: [scriptPath],
    tool_timeout_sec: CODEX_TIMEOUT_SEC,
  }).trimEnd();
  const grokToml = upsertTomlMcpServer('', SERVER_NAME, {
    command: execPath,
    args: [scriptPath],
    tool_timeout_sec: GROK_TIMEOUT_SEC,
  }).trimEnd();
  const jsonSnippet = JSON.stringify({
    mcpServers: {
      [SERVER_NAME]: { command: execPath, args: [scriptPath] },
    },
  }, null, 2);

  return [
    '# Codex (~/.codex/config.toml)',
    codexToml,
    '',
    '# Grok Build (~/.grok/config.toml)',
    grokToml,
    '',
    '# Claude Code (~/.claude.json, standalone skill install only)',
    jsonSnippet,
    '',
    '# Antigravity (~/.gemini/antigravity/mcp_config.json, standalone install)',
    jsonSnippet,
    '',
    '# DeepSeek Harness (dsh)',
    formatDshGuidance(),
  ].join('\n');
}

function installTomlTarget(target, configPath, timeoutSec, execPath, scriptPath, dryRun) {
  const existing = existsSync(configPath) ? readFileSync(configPath, 'utf8') : '';
  const content = upsertTomlMcpServer(existing, SERVER_NAME, {
    command: execPath,
    args: [scriptPath],
    tool_timeout_sec: timeoutSec,
  });
  if (dryRun) {
    return {
      target,
      path: configPath,
      action: 'dry-run',
      content,
      message: `Dry run — would update ${configPath} with [mcp_servers.${SERVER_NAME}]`,
    };
  }
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, content, 'utf8');
  return {
    target,
    path: configPath,
    action: 'updated',
    content,
    message: `Updated ${configPath} with [mcp_servers.${SERVER_NAME}] (tool_timeout_sec = ${timeoutSec})`,
  };
}

export async function installHarness(target, {
  home,
  env = process.env,
  rootDir = DEFAULT_ROOT,
  scriptPath,
  execPath = process.execPath,
  dryRun = false,
} = {}) {
  const resolvedRoot = resolve(rootDir);
  const resolvedHome = resolveHome(home, env);
  const resolvedScript = resolveScriptPath(resolvedRoot, scriptPath);
  const resolvedExec = execPath || process.execPath;

  if (target === 'codex') {
    const configPath = join(env?.CODEX_HOME || join(resolvedHome, '.codex'), 'config.toml');
    return installTomlTarget('codex', configPath, CODEX_TIMEOUT_SEC, resolvedExec, resolvedScript, dryRun);
  }

  if (target === 'grok') {
    const configPath = join(env?.GROK_HOME || join(resolvedHome, '.grok'), 'config.toml');
    return installTomlTarget('grok', configPath, GROK_TIMEOUT_SEC, resolvedExec, resolvedScript, dryRun);
  }

  if (target === 'claude') {
    const claudeDir = env?.CLAUDE_CONFIG_DIR || join(resolvedHome, '.claude');
    if (detectClaudePluginActive(claudeDir)) {
      return {
        target: 'claude',
        action: 'plugin-active',
        message: 'Claude Code plugin answer-me-with-html is already installed/enabled; skills/.mcp.json already provides the MCP server. Skipped editing ~/.claude.json.',
      };
    }
    const configPath = join(resolvedHome, '.claude.json');
    const content = upsertJsonMcpServer(configPath, { command: resolvedExec, args: [resolvedScript] }, { dryRun });
    return {
      target: 'claude',
      path: configPath,
      action: dryRun ? 'dry-run' : 'updated',
      content,
      message: dryRun
        ? `Dry run — would update ${configPath} with mcpServers.${SERVER_NAME}`
        : `Updated ${configPath} with mcpServers.${SERVER_NAME}`,
    };
  }

  if (target === 'antigravity') {
    const pluginCfg = join(resolvedRoot, 'plugins', 'antigravity', 'mcp_config.json');
    const installerPath = join(resolvedRoot, 'scripts', 'install-antigravity.mjs');
    if (existsSync(pluginCfg) && existsSync(installerPath)) {
      const targetDir = env?.ANTIGRAVITY_PLUGIN_DIR || join(resolvedHome, '.gemini', 'config', 'plugins', SERVER_NAME);
      if (dryRun) {
        return {
          target: 'antigravity',
          path: targetDir,
          action: 'dry-run',
          message: `Dry run — would install Antigravity plugin at ${targetDir}`,
        };
      }
      const mod = await import(pathToFileURL(installerPath).href);
      const installed = mod.installAntigravity({ targetDir, rootDir: resolvedRoot });
      return {
        target: 'antigravity',
        path: installed,
        action: 'installed',
        message: `Installed Antigravity plugin at ${installed}`,
      };
    }

    const configPath = join(resolvedHome, '.gemini', 'antigravity', 'mcp_config.json');
    const content = upsertJsonMcpServer(configPath, { command: resolvedExec, args: [resolvedScript] }, { dryRun });
    return {
      target: 'antigravity',
      path: configPath,
      action: dryRun ? 'dry-run' : 'updated',
      content,
      message: dryRun
        ? `Dry run — would update ${configPath} with mcpServers.${SERVER_NAME}`
        : `Updated standalone ${configPath} with mcpServers.${SERVER_NAME}`,
    };
  }

  if (target === 'dsh') {
    const content = formatDshGuidance();
    return {
      target: 'dsh',
      action: 'print',
      content,
      message: 'DeepSeek Harness (dsh) uses cordis.patch.yml — no local config file was modified.',
    };
  }

  if (target === 'print') {
    const content = formatPrintSnippets(resolvedExec, resolvedScript);
    return {
      target: 'print',
      action: 'print',
      content,
      message: 'Cross-harness MCP configuration snippets:',
    };
  }

  throw new Error(`Unknown install target "${target}". Expected one of: ${VALID_TARGETS.join(', ')}`);
}

const USAGE = `Usage: am-mcp.mjs install <${VALID_TARGETS.join('|')}> [--dry-run] [--help]\n`;

export async function runInstallCli(argv = [], io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const env = io.env || process.env;
  const setExitCode = io.setExitCode || ((code) => { process.exitCode = code; });

  let dryRun = false;
  let help = false;
  const positional = [];

  for (const arg of argv) {
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--help' || arg === '-h') help = true;
    else if (arg.startsWith('-')) {
      stderr.write(`✗ Unknown option: ${arg}\n${USAGE}`);
      setExitCode(1);
      return 1;
    } else {
      positional.push(arg);
    }
  }

  if (help) {
    stdout.write(USAGE);
    return 0;
  }

  const target = positional[0];
  if (!target) {
    stderr.write(`✗ Missing install target.\n${USAGE}`);
    setExitCode(1);
    return 1;
  }
  if (!VALID_TARGETS.includes(target)) {
    stderr.write(`✗ Unknown install target: ${target}\n${USAGE}`);
    setExitCode(1);
    return 1;
  }

  const result = await installHarness(target, {
    home: io.home,
    env,
    rootDir: io.rootDir,
    scriptPath: io.scriptPath,
    execPath: io.execPath,
    dryRun,
  });

  stdout.write(`${result.message}\n`);
  if ((result.action === 'print' || result.action === 'dry-run') && result.content) {
    stdout.write(`\n${result.content.trimEnd()}\n`);
  }
  return 0;
}
