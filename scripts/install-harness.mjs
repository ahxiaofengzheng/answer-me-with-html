#!/usr/bin/env node
import { runInstallCli } from '../src/harness-install.js';

runInstallCli(process.argv.slice(2)).catch((err) => {
  process.stderr.write(`✗ Harness install error: ${err?.stack || err}\n`);
  process.exitCode = 1;
});
