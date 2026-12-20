#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMcpServer } from '../src/mcp.js';
import { runBrokerCli } from '../src/mcp-broker.js';
import { runInstallCli } from '../src/harness-install.js';

export { runMcpServer };

const invoked = process.argv[1] ? realpathSync(resolve(process.argv[1])) : '';
const self = realpathSync(fileURLToPath(import.meta.url));
if (invoked === self) {
  const cmd = process.argv[2];
  const isBroker = cmd === '--broker';
  const isInstall = cmd === 'install';
  const main = isBroker
    ? () => runBrokerCli(process.argv.slice(3))
    : isInstall
      ? () => runInstallCli(process.argv.slice(3))
      : () => runMcpServer();
  const label = isBroker ? 'broker' : isInstall ? 'install' : 'server';
  main().catch((err) => {
    process.stderr.write(`✗ MCP ${label} error: ${err?.stack || err}\n`);
    process.exitCode = 1;
  });
}
