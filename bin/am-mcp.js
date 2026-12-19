#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMcpServer } from '../src/mcp.js';

export { runMcpServer };

const invoked = process.argv[1] ? realpathSync(resolve(process.argv[1])) : '';
const self = realpathSync(fileURLToPath(import.meta.url));
if (invoked === self) {
  runMcpServer().catch((err) => {
    process.stderr.write(`✗ MCP server error: ${err?.stack || err}\n`);
    process.exitCode = 1;
  });
}
