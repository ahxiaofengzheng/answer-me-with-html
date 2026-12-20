#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMcpServer } from '../src/mcp.js';
import { runBrokerCli } from '../src/mcp-broker.js';

export { runMcpServer };

const invoked = process.argv[1] ? realpathSync(resolve(process.argv[1])) : '';
const self = realpathSync(fileURLToPath(import.meta.url));
if (invoked === self) {
  const isBroker = process.argv[2] === '--broker';
  const main = isBroker ? () => runBrokerCli(process.argv.slice(3)) : () => runMcpServer();
  main().catch((err) => {
    process.stderr.write(`✗ MCP ${isBroker ? 'broker' : 'server'} error: ${err?.stack || err}\n`);
    process.exitCode = 1;
  });
}
