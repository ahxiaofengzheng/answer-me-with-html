import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { createServer as createNetServer, connect, Socket } from 'node:net';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  brokerPaths,
  writableBrokerPaths,
  startBroker,
  ensureBroker,
} from '../src/mcp-broker.js';
import {
  normalizeHarnessInfo,
  createBrokerClient,
} from '../src/mcp-broker-client.js';
import { stateKeyForPage } from '../src/mcp-state.js';
import { SANDBOX, pageToken } from '../src/serve-core.js';

const BIN_MCP = fileURLToPath(new URL('../bin/am-mcp.js', import.meta.url));

function makeEnv(home) {
  return { ...process.env, AM_HOME: home };
}

function makeFixture(prefix = 'am-broker-test-') {
  const home = mkdtempSync(join(tmpdir(), prefix));
  const pagesDir = join(home, 'pages');
  mkdirSync(pagesDir, { recursive: true });
  const pageId = 'demo-page';
  const fileName = `${pageId}.html`;
  const filePath = join(pagesDir, fileName);
  writeFileSync(filePath, '<!doctype html><html lang="en"><body><h1>Demo</h1></body></html>', 'utf8');
  return { home, env: makeEnv(home), pagesDir, pageId, fileName, filePath };
}

function connectIpcClient(ipcPath) {
  return new Promise((resolve, reject) => {
    const socket = connect(ipcPath);
    socket.setEncoding('utf8');
    let buffer = '';
    const queue = [];
    const waiters = [];

    const flush = () => {
      while (queue.length && waiters.length) {
        waiters.shift().resolve(queue.shift());
      }
    };

    const failWaiters = (err) => {
      while (waiters.length) {
        waiters.shift().reject(err);
      }
    };

    socket.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        queue.push(JSON.parse(line));
        flush();
      }
    });

    socket.on('error', (err) => {
      failWaiters(err);
      reject(err);
    });

    socket.on('close', () => {
      failWaiters(new Error('IPC socket closed'));
    });

    socket.once('connect', () => {
      resolve({
        socket,
        received: queue,
        send(msg) {
          socket.write(`${JSON.stringify(msg)}\n`);
        },
        nextMessage(timeoutMs = 2000) {
          if (queue.length) return Promise.resolve(queue.shift());
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const pos = waiters.findIndex((w) => w.resolve === wrappedResolve);
              if (pos !== -1) waiters.splice(pos, 1);
              rej(new Error(`Timed out waiting for IPC message after ${timeoutMs}ms`));
            }, timeoutMs);
            const wrappedResolve = (msg) => {
              clearTimeout(timer);
              res(msg);
            };
            const wrappedReject = (err) => {
              clearTimeout(timer);
              rej(err);
            };
            waiters.push({ resolve: wrappedResolve, reject: wrappedReject });
          });
        },
        close() {
          return new Promise((res) => {
            if (socket.destroyed || socket.closed) return res();
            socket.once('close', res);
            socket.destroy();
          });
        },
      });
    });
  });
}

function httpRequest({ port, path, method = 'GET', host, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const reqHeaders = host === undefined ? { ...headers } : { ...headers, Host: host };
    const req = request(
      { host: '127.0.0.1', port, path, method, headers: reqHeaders, setHost: host === undefined },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function openSse(port, path) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers: { Origin: 'null', 'Sec-Fetch-Dest': 'empty' },
      },
      (res) => {
        res.setEncoding('utf8');
        let buffer = '';
        const events = [];
        const waiters = [];

        const emit = (evt) => {
          if (waiters.length) waiters.shift().resolve(evt);
          else events.push(evt);
        };

        res.on('data', (chunk) => {
          buffer += chunk;
          let split;
          while ((split = buffer.indexOf('\n\n')) !== -1) {
            const raw = buffer.slice(0, split);
            buffer = buffer.slice(split + 2);
            const eventLine = raw.split('\n').find((l) => l.startsWith('event: '));
            const dataLine = raw.split('\n').find((l) => l.startsWith('data: '));
            if (eventLine && dataLine) {
              emit({ event: eventLine.slice(7), data: JSON.parse(dataLine.slice(6)) });
            }
          }
        });

        resolve({
          status: res.statusCode,
          headers: res.headers,
          nextEvent(timeoutMs = 2000) {
            if (events.length) return Promise.resolve(events.shift());
            return new Promise((r, rej) => {
              const timer = setTimeout(() => rej(new Error('SSE event timeout')), timeoutMs);
              waiters.push({
                resolve: (evt) => {
                  clearTimeout(timer);
                  r(evt);
                },
              });
            });
          },
          close() {
            req.destroy();
          },
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function decodeHtmlAttr(html, name) {
  const re = new RegExp(`${name}="([^"]*)"`);
  const match = html.match(re);
  assert.ok(match, `Expected attribute ${name} in served HTML`);
  return match[1]
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

function waitFor(fn, timeoutMs = 1500, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const check = () => {
      if (fn()) return resolve();
      if (Date.now() > deadline) return reject(new Error(`Condition not met within ${timeoutMs}ms`));
      setTimeout(check, stepMs);
    };
    check();
  });
}

test('broker: multi-session registration, sandboxed page HTML, and targeted delivery', async () => {
  const fx = makeFixture();
  const broker = await startBroker({ home: fx.home, env: fx.env, idleMs: 2000 });
  const codex = await connectIpcClient(broker.ipcPath);
  const dsh = await connectIpcClient(broker.ipcPath);

  try {
    codex.send({
      type: 'register',
      sessionId: 'sess-codex',
      clientName: 'codex',
      harness: 'codex',
      label: 'Codex Session',
      cwd: fx.home,
      pid: 1001,
      pagesDir: fx.pagesDir,
    });
    const regCodex = await codex.nextMessage();
    assert.equal(regCodex.type, 'registered');
    assert.equal(regCodex.sessionId, 'sess-codex');
    assert.equal(regCodex.port, broker.port);
    assert.equal(regCodex.baseUrl, `http://127.0.0.1:${broker.port}`);

    dsh.send({
      type: 'register',
      sessionId: 'sess-dsh',
      clientName: 'dsh',
      harness: 'dsh',
      label: 'DSH Session',
      cwd: fx.home,
      pid: 1002,
      pagesDir: fx.pagesDir,
    });
    const regDsh = await dsh.nextMessage();
    assert.equal(regDsh.type, 'registered');
    assert.equal(regDsh.sessionId, 'sess-dsh');

    codex.send({
      type: 'register_page',
      id: 'rp-1',
      sessionId: 'sess-codex',
      pageId: fx.pageId,
      filePath: fx.filePath,
      pagesDir: fx.pagesDir,
    });
    const pageAck = await codex.nextMessage();
    assert.equal(pageAck.type, 'page_registered');
    assert.equal(pageAck.id, 'rp-1');
    const expectedToken = pageToken(broker.secret, 'pages', fx.fileName);
    assert.equal(pageAck.token, expectedToken);
    assert.equal(pageAck.url, `http://127.0.0.1:${broker.port}/p/${expectedToken}/${fx.fileName}`);

    // GET /p/<tok>/<file>
    const pageRes = await httpRequest({
      port: broker.port,
      path: `/p/${expectedToken}/${fx.fileName}`,
      headers: { 'Sec-Fetch-Dest': 'document' },
    });
    assert.equal(pageRes.status, 200);
    assert.equal(pageRes.headers['content-security-policy'], `frame-ancestors 'none'; ${SANDBOX}`);
    assert.equal(pageRes.headers['x-frame-options'], 'DENY');
    assert.equal(pageRes.headers['cross-origin-resource-policy'], 'same-origin');

    const brokerDesc = JSON.parse(decodeHtmlAttr(pageRes.body, 'data-am-broker'));
    assert.deepEqual(brokerDesc, {
      submit: `/m/${expectedToken}/${fx.fileName}`,
      targets: `/t/${expectedToken}/${fx.fileName}`,
      targetEvents: `/te/${expectedToken}/${fx.fileName}`,
      originSessionId: 'sess-codex',
      originLabel: 'Codex Session',
      pageId: fx.pageId,
    });

    // GET /t/<tok>/<file>
    const targetsRes = await httpRequest({
      port: broker.port,
      path: `/t/${expectedToken}/${fx.fileName}`,
      headers: { Origin: 'null', 'Sec-Fetch-Dest': 'empty' },
    });
    assert.equal(targetsRes.status, 200);
    assert.equal(targetsRes.headers['access-control-allow-origin'], 'null');
    const targets = JSON.parse(targetsRes.body);
    assert.equal(targets.originSessionId, 'sess-codex');
    assert.equal(targets.sessions.length, 2);
    assert.deepEqual(
      targets.sessions.map((s) => s.sessionId).sort(),
      ['sess-codex', 'sess-dsh'],
    );

    // POST /m/<tok>/<file> routes ONLY to targeted codex session
    const deliverPromise = codex.nextMessage().then((msg) => {
      assert.equal(msg.type, 'deliver');
      assert.equal(msg.pageId, fx.pageId);
      assert.equal(msg.fileName, fx.fileName);
      assert.equal(msg.messageId, 'msg-1');
      assert.equal(msg.kind, 'panel');
      assert.equal(msg.panelId, 'intro');
      assert.equal(msg.markdown, '# Re: Demo\nLooks good');
      assert.equal(msg.fromOrigin, true);
      codex.send({ type: 'ack', id: msg.id, ok: true, status: 'accepted' });
      return msg;
    });

    const postRes = await httpRequest({
      port: broker.port,
      path: `/m/${expectedToken}/${fx.fileName}`,
      method: 'POST',
      headers: {
        Origin: 'null',
        'Sec-Fetch-Dest': 'empty',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        targetSessionId: 'sess-codex',
        messageId: 'msg-1',
        kind: 'panel',
        panelId: 'intro',
        markdown: '# Re: Demo\nLooks good',
      }),
    });

    await deliverPromise;
    assert.equal(postRes.status, 200);
    assert.equal(postRes.headers['access-control-allow-origin'], 'null');
    assert.deepEqual(JSON.parse(postRes.body), {
      ok: true,
      sessionId: 'sess-codex',
      label: 'Codex Session',
      status: 'accepted',
    });
    assert.equal(dsh.received.length, 0);
  } finally {
    await codex.close();
    await dsh.close();
    await broker.close();
    rmSync(fx.home, { recursive: true, force: true });
  }
});

test('broker: disconnect broadcasts SSE targets update and returns 409 offline without fallback', async () => {
  const fx = makeFixture();
  const broker = await startBroker({ home: fx.home, env: fx.env, idleMs: 2000 });
  const codex = await connectIpcClient(broker.ipcPath);
  const dsh = await connectIpcClient(broker.ipcPath);
  let sse;

  try {
    codex.send({ type: 'register', sessionId: 'sess-codex', clientName: 'codex', harness: 'codex', label: 'Codex', cwd: fx.home, pid: 2001, pagesDir: fx.pagesDir });
    await codex.nextMessage();
    dsh.send({ type: 'register', sessionId: 'sess-dsh', clientName: 'dsh', harness: 'dsh', label: 'DSH', cwd: fx.home, pid: 2002, pagesDir: fx.pagesDir });
    await dsh.nextMessage();
    codex.send({ type: 'register_page', id: 'rp-2', sessionId: 'sess-codex', pageId: fx.pageId, filePath: fx.filePath, pagesDir: fx.pagesDir });
    const { token } = await codex.nextMessage();

    sse = await openSse(broker.port, `/te/${token}/${fx.fileName}`);
    assert.equal(sse.status, 200);
    assert.equal(sse.headers['access-control-allow-origin'], 'null');
    const initial = await sse.nextEvent();
    assert.equal(initial.event, 'targets');
    assert.equal(initial.data.sessions.length, 2);

    await codex.close();
    const afterClose = await sse.nextEvent();
    assert.equal(afterClose.event, 'targets');
    assert.deepEqual(afterClose.data.sessions.map((s) => s.sessionId), ['sess-dsh']);

    const postRes = await httpRequest({
      port: broker.port,
      path: `/m/${token}/${fx.fileName}`,
      method: 'POST',
      headers: {
        Origin: 'null',
        'Sec-Fetch-Dest': 'empty',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        targetSessionId: 'sess-codex',
        messageId: 'msg-offline',
        kind: 'batch',
        markdown: 'hello',
      }),
    });
    assert.equal(postRes.status, 409);
    const body = JSON.parse(postRes.body);
    assert.equal(body.ok, false);
    assert.equal(body.error, 'session_offline');
    assert.deepEqual(body.sessions.map((s) => s.sessionId), ['sess-dsh']);
    assert.equal(dsh.received.length, 0);
  } finally {
    sse?.close();
    await codex.close();
    await dsh.close();
    await broker.close();
    rmSync(fx.home, { recursive: true, force: true });
  }
});

test('broker: enforces Origin, Host, pageToken, Content-Type, and 128 KiB payload limits', async () => {
  const fx = makeFixture();
  const broker = await startBroker({ home: fx.home, env: fx.env, idleMs: 2000 });
  const client = await connectIpcClient(broker.ipcPath);

  try {
    client.send({ type: 'register', sessionId: 'sess-1', clientName: 'codex', harness: 'codex', label: 'One', cwd: fx.home, pid: 3001, pagesDir: fx.pagesDir });
    await client.nextMessage();
    client.send({ type: 'register_page', id: 'rp-3', sessionId: 'sess-1', pageId: fx.pageId, filePath: fx.filePath, pagesDir: fx.pagesDir });
    const { token } = await client.nextMessage();

    const badOrigin = await httpRequest({
      port: broker.port,
      path: `/t/${token}/${fx.fileName}`,
      headers: { Origin: 'https://evil.test', 'Sec-Fetch-Dest': 'empty' },
    });
    assert.equal(badOrigin.status, 404);

    const badHost = await httpRequest({
      port: broker.port,
      path: `/p/${token}/${fx.fileName}`,
      host: 'evil.test',
    });
    assert.equal(badHost.status, 404);

    const badToken = await httpRequest({
      port: broker.port,
      path: `/p/${'A'.repeat(22)}/${fx.fileName}`,
    });
    assert.equal(badToken.status, 404);

    const badType = await httpRequest({
      port: broker.port,
      path: `/m/${token}/${fx.fileName}`,
      method: 'POST',
      headers: { Origin: 'null', 'Sec-Fetch-Dest': 'empty', 'Content-Type': 'text/plain' },
      body: '{}',
    });
    assert.equal(badType.status, 415);

    const oversized = await httpRequest({
      port: broker.port,
      path: `/m/${token}/${fx.fileName}`,
      method: 'POST',
      headers: { Origin: 'null', 'Sec-Fetch-Dest': 'empty', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetSessionId: 'sess-1',
        messageId: 'msg-big',
        kind: 'batch',
        markdown: 'x'.repeat(128 * 1024 + 10),
      }),
    });
    assert.equal(oversized.status, 413);
  } finally {
    await client.close();
    await broker.close();
    rmSync(fx.home, { recursive: true, force: true });
  }
});

test('broker: PUT /r/<tok>/<file> persists reply, remark, and sent into mcp-state and restores data-am-state', async () => {
  const fx = makeFixture();
  const broker = await startBroker({ home: fx.home, env: fx.env, idleMs: 2000 });
  const client = await connectIpcClient(broker.ipcPath);

  try {
    client.send({ type: 'register', sessionId: 'sess-1', clientName: 'codex', harness: 'codex', label: 'One', cwd: fx.home, pid: 4001, pagesDir: fx.pagesDir });
    await client.nextMessage();
    client.send({ type: 'register_page', id: 'rp-4', sessionId: 'sess-1', pageId: fx.pageId, filePath: fx.filePath, pagesDir: fx.pagesDir });
    const { token } = await client.nextMessage();

    const statePatch = {
      reply: { asks: { q1: { picked: ['A'], touched: true } }, comments: { intro: 'Nice' } },
      remark: [{ key: 'm1', kind: 'comment', note: 'Check this' }],
      sent: { q1: ['A'] },
    };

    const putRes = await httpRequest({
      port: broker.port,
      path: `/r/${token}/${fx.fileName}`,
      method: 'PUT',
      headers: {
        Origin: 'null',
        'Sec-Fetch-Dest': 'empty',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(statePatch),
    });
    assert.equal(putRes.status, 204);
    assert.equal(putRes.headers['access-control-allow-origin'], 'null');

    const stateFile = join(fx.home, 'mcp-state', `${fx.pageId}.json`);
    assert.ok(existsSync(stateFile), 'Expected mcp-state JSON file to be written');
    const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.deepEqual(saved.reply, statePatch.reply);
    assert.deepEqual(saved.remark, statePatch.remark);
    assert.deepEqual(saved.sent, statePatch.sent);
    assert.equal(typeof saved.version, 'string');

    const pageRes = await httpRequest({
      port: broker.port,
      path: `/p/${token}/${fx.fileName}`,
      headers: { 'Sec-Fetch-Dest': 'document' },
    });
    assert.equal(pageRes.status, 200);
    const restored = JSON.parse(decodeHtmlAttr(pageRes.body, 'data-am-state'));
    assert.deepEqual(restored, statePatch);
  } finally {
    await client.close();
    await broker.close();
    rmSync(fx.home, { recursive: true, force: true });
  }
});

test('broker: idle auto-shutdown closes broker and deletes broker.json (and POSIX socket)', async () => {
  const fx = makeFixture();
  const paths = brokerPaths(fx.home, fx.env);
  const idleMs = 200;
  const broker = await startBroker({ home: fx.home, env: fx.env, idleMs });
  const client = await connectIpcClient(broker.ipcPath);
  let sse;

  try {
    assert.ok(existsSync(paths.infoFile));
    client.send({ type: 'register', sessionId: 'sess-idle', clientName: 'codex', harness: 'codex', label: 'Idle', cwd: fx.home, pid: 5001, pagesDir: fx.pagesDir });
    await client.nextMessage();
    client.send({ type: 'register_page', id: 'rp-5', sessionId: 'sess-idle', pageId: fx.pageId, filePath: fx.filePath, pagesDir: fx.pagesDir });
    const { token } = await client.nextMessage();

    sse = await openSse(broker.port, `/te/${token}/${fx.fileName}`);
    await sse.nextEvent();

    // Closing IPC while SSE is still open should keep broker alive past idleMs.
    await client.close();
    await new Promise((r) => setTimeout(r, idleMs + 150));
    assert.ok(existsSync(paths.infoFile), 'Broker must stay alive while SSE client is open');

    // Closing last SSE triggers idle shutdown within idleMs + 300ms.
    sse.close();
    await waitFor(() => !existsSync(paths.infoFile), idleMs + 300);
    if (process.platform !== 'win32') {
      assert.equal(existsSync(paths.ipcPath), false);
    }
  } finally {
    sse?.close();
    await client.close();
    await broker.close();
    rmSync(fx.home, { recursive: true, force: true });
  }
});

test('broker: ensureBroker spawns detached broker via scriptPath and reuses it on second call', async () => {
  const fx = makeFixture();
  const entry = join(fx.home, 'broker-entry.mjs');
  const brokerModuleUrl = new URL('../src/mcp-broker.js', import.meta.url).href;
  writeFileSync(
    entry,
    `import { runBrokerCli } from ${JSON.stringify(brokerModuleUrl)};\nawait runBrokerCli(process.argv.slice(2), { env: process.env });\n`,
    'utf8',
  );

  const env = { ...fx.env, AM_BROKER_IDLE_MS: '400' };
  const paths = brokerPaths(fx.home, env);
  try {
    const first = await ensureBroker({ home: fx.home, env, scriptPath: entry });
    assert.ok(Number.isInteger(first.port) && first.port > 0);
    assert.equal(typeof first.secret, 'string');
    assert.equal(first.ipcPath, paths.ipcPath);

    const second = await ensureBroker({ home: fx.home, env, scriptPath: entry });
    assert.deepEqual(second, first);

    await waitFor(() => !existsSync(paths.infoFile), 2000);
  } finally {
    rmSync(fx.home, { recursive: true, force: true });
  }
});

test('broker: uses resolved home for mcp-state even when env.AM_HOME points elsewhere', async () => {
  const fx = makeFixture();
  const otherHome = mkdtempSync(join(tmpdir(), 'am-broker-other-'));
  const env = { ...process.env, AM_HOME: otherHome };
  const broker = await startBroker({ home: fx.home, env, idleMs: 2000 });
  const client = await connectIpcClient(broker.ipcPath);

  try {
    client.send({ type: 'register', sessionId: 'sess-home', clientName: 'codex', harness: 'codex', label: 'Home', cwd: fx.home, pid: 6001, pagesDir: fx.pagesDir });
    await client.nextMessage();
    client.send({ type: 'register_page', id: 'rp-6', sessionId: 'sess-home', pageId: fx.pageId, filePath: fx.filePath, pagesDir: fx.pagesDir });
    const { token } = await client.nextMessage();

    const statePatch = {
      reply: { asks: { q2: { picked: ['B'], touched: true } }, comments: {} },
    };
    const putRes = await httpRequest({
      port: broker.port,
      path: `/r/${token}/${fx.fileName}`,
      method: 'PUT',
      headers: {
        Origin: 'null',
        'Sec-Fetch-Dest': 'empty',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(statePatch),
    });
    assert.equal(putRes.status, 204);

    assert.equal(existsSync(join(fx.home, 'mcp-state', `${fx.pageId}.json`)), true, 'Expected state under resolved home');
    assert.equal(existsSync(join(otherHome, 'mcp-state', `${fx.pageId}.json`)), false, 'Must not write state under stale env.AM_HOME');

    const pageRes = await httpRequest({
      port: broker.port,
      path: `/p/${token}/${fx.fileName}`,
      headers: { 'Sec-Fetch-Dest': 'document' },
    });
    assert.equal(pageRes.status, 200);
    const restored = JSON.parse(decodeHtmlAttr(pageRes.body, 'data-am-state'));
    assert.deepEqual(restored, statePatch);
  } finally {
    await client.close();
    await broker.close();
    rmSync(fx.home, { recursive: true, force: true });
    rmSync(otherHome, { recursive: true, force: true });
  }
});

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function createDeadPid() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', () => resolve(child.pid));
  });
}

test('broker-client: normalizeHarnessInfo maps known harnesses and falls back cleanly', () => {
  assert.deepEqual(normalizeHarnessInfo({ name: 'Antigravity Desktop' }, '/work/demo-app'), {
    clientName: 'Antigravity Desktop',
    harness: 'antigravity',
    label: 'Antigravity · demo-app',
  });
  assert.deepEqual(normalizeHarnessInfo({ name: 'CODEX-cli' }, '/work/repo'), {
    clientName: 'CODEX-cli',
    harness: 'codex',
    label: 'Codex · repo',
  });
  assert.deepEqual(normalizeHarnessInfo({ name: 'DeepSeek IDE' }, '/work/ds'), {
    clientName: 'DeepSeek IDE',
    harness: 'deepseek-harness',
    label: 'DeepSeek Harness · ds',
  });
  assert.deepEqual(normalizeHarnessInfo({ name: 'my-dsh-host' }, '/work/ds2'), {
    clientName: 'my-dsh-host',
    harness: 'deepseek-harness',
    label: 'DeepSeek Harness · ds2',
  });
  assert.deepEqual(normalizeHarnessInfo({ name: 'Grok Build v1' }, '/work/gb'), {
    clientName: 'Grok Build v1',
    harness: 'grok-build',
    label: 'Grok Build · gb',
  });
  assert.deepEqual(normalizeHarnessInfo({ name: 'claude-code' }, '/work/cc'), {
    clientName: 'claude-code',
    harness: 'claude-code',
    label: 'Claude Code · cc',
  });
  assert.deepEqual(normalizeHarnessInfo({ name: 'Acme Editor' }, '/work/acme'), {
    clientName: 'Acme Editor',
    harness: 'Acme Editor',
    label: 'Acme Editor · acme',
  });
  assert.deepEqual(normalizeHarnessInfo(undefined, '/'), {
    clientName: '',
    harness: 'mcp-client',
    label: 'MCP Client · workspace',
  });
});

test('broker: cold-start concurrency race spawns a single live broker via bin/am-mcp.js --broker', async () => {
  const fx = makeFixture();
  const env = { ...fx.env, AM_BROKER_IDLE_MS: '400' };
  const paths = brokerPaths(fx.home, env);

  try {
    const results = await Promise.all([
      ensureBroker({ home: fx.home, env, scriptPath: BIN_MCP }),
      ensureBroker({ home: fx.home, env, scriptPath: BIN_MCP }),
      ensureBroker({ home: fx.home, env, scriptPath: BIN_MCP }),
    ]);

    assert.deepEqual(results[1], results[0]);
    assert.deepEqual(results[2], results[0]);
    assert.ok(Number.isInteger(results[0].port) && results[0].port > 0);
    assert.equal(typeof results[0].secret, 'string');
    assert.equal(results[0].ipcPath, paths.ipcPath);

    assert.ok(existsSync(paths.infoFile), 'Expected broker.json to exist');
    const info = JSON.parse(readFileSync(paths.infoFile, 'utf8'));
    assert.equal(info.port, results[0].port);
    assert.equal(info.secret, results[0].secret);
    assert.ok(isPidAlive(info.pid), `Expected live broker PID ${info.pid}`);

    await waitFor(() => !existsSync(paths.infoFile), 3000);
  } finally {
    rmSync(fx.home, { recursive: true, force: true });
  }
});

test('broker: recovers from stale broker.lock and stale broker.sock via bin/am-mcp.js --broker', async () => {
  const fx = makeFixture();
  const env = { ...fx.env, AM_BROKER_IDLE_MS: '400' };
  const paths = brokerPaths(fx.home, env);
  const deadPid = await createDeadPid();
  let probeClient;

  try {
    mkdirSync(paths.lockDir, { recursive: true });
    writeFileSync(
      join(paths.lockDir, 'owner.json'),
      JSON.stringify({ pid: deadPid, createdAt: Date.now() }),
      'utf8',
    );
    writeFileSync(
      paths.infoFile,
      JSON.stringify({
        pid: deadPid,
        port: 1,
        secret: 'stale-secret',
        ipcPath: paths.ipcPath,
        startedAt: Date.now() - 10_000,
      }),
      'utf8',
    );
    if (process.platform !== 'win32') {
      writeFileSync(paths.ipcPath, 'stale-socket', 'utf8');
    }

    const live = await ensureBroker({ home: fx.home, env, scriptPath: BIN_MCP });
    assert.ok(Number.isInteger(live.port) && live.port > 0);
    assert.notEqual(live.secret, 'stale-secret');
    assert.equal(live.ipcPath, paths.ipcPath);

    const info = JSON.parse(readFileSync(paths.infoFile, 'utf8'));
    assert.notEqual(info.pid, deadPid);
    assert.ok(isPidAlive(info.pid), 'Expected recovered broker PID to be alive');

    probeClient = await connectIpcClient(live.ipcPath);
    probeClient.send({ type: 'hello' });
    const helloOk = await probeClient.nextMessage();
    assert.deepEqual(helloOk, {
      type: 'hello_ok',
      port: live.port,
      secret: live.secret,
      ipcPath: live.ipcPath,
    });
    await probeClient.close();
    probeClient = null;

    await waitFor(() => !existsSync(paths.infoFile), 3000);
  } finally {
    await probeClient?.close();
    rmSync(fx.home, { recursive: true, force: true });
  }
});

test('broker-client: multi-session isolation, dedup, done handling, timeout queue, and reconnect via bin/am-mcp.js', async () => {
  const fx = makeFixture();
  const env = { ...fx.env, AM_BROKER_IDLE_MS: '400' };
  const paths = brokerPaths(fx.home, env);
  const clientA = createBrokerClient({
    home: fx.home,
    env,
    cwd: join(fx.home, 'proj-a'),
    scriptPath: BIN_MCP,
    clientInfo: { name: 'Codex CLI' },
    pagesDir: fx.pagesDir,
  });
  const clientB = createBrokerClient({
    home: fx.home,
    env,
    cwd: join(fx.home, 'proj-b'),
    scriptPath: BIN_MCP,
    clientInfo: { name: 'dsh-agent' },
    pagesDir: fx.pagesDir,
  });

  try {
    assert.match(clientA.sessionId, /^[0-9a-f]{32}$/);
    assert.match(clientB.sessionId, /^[0-9a-f]{32}$/);
    assert.notEqual(clientA.sessionId, clientB.sessionId);
    assert.equal(clientA.label, 'Codex · proj-a');
    assert.equal(clientB.label, 'DeepSeek Harness · proj-b');

    const [connA1, connA2] = await Promise.all([clientA.connect(), clientA.connect()]);
    assert.deepEqual(connA2, connA1);
    assert.equal(connA1.sessionId, clientA.sessionId);
    assert.equal(connA1.label, clientA.label);
    assert.equal(connA1.baseUrl, `http://127.0.0.1:${connA1.port}`);

    const connB = await clientB.connect();
    assert.equal(connB.port, connA1.port);
    assert.equal(connB.secret, connA1.secret);

    const reg = await clientA.registerPage({
      pageId: fx.pageId,
      filePath: fx.filePath,
      pagesDir: fx.pagesDir,
    });
    const expectedToken = pageToken(connA1.secret, 'pages', fx.fileName);
    assert.deepEqual(reg, {
      url: `http://127.0.0.1:${connA1.port}/p/${expectedToken}/${fx.fileName}`,
      token: expectedToken,
      sessionId: clientA.sessionId,
      label: clientA.label,
    });

    const postFeedback = (payload) => httpRequest({
      port: connA1.port,
      path: `/m/${reg.token}/${fx.fileName}`,
      method: 'POST',
      headers: {
        Origin: 'null',
        'Sec-Fetch-Dest': 'empty',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    // Live waiter wakes in <150ms while clientB stays isolated.
    const startedAt = Date.now();
    const waitPromise = clientA.waitForReply({ pageId: fx.pageId, timeoutMs: 2000 });
    const post1 = await postFeedback({
      targetSessionId: clientA.sessionId,
      messageId: 'dup-1',
      kind: 'panel',
      panelId: 'intro',
      markdown: '# Re: Demo\nHello',
    });
    assert.equal(post1.status, 200);
    assert.equal(JSON.parse(post1.body).status, 'woke_waiter');

    const reply1 = await waitPromise;
    assert.ok(Date.now() - startedAt < 150, `Expected waiter to wake in <150ms, took ${Date.now() - startedAt}ms`);
    assert.equal(reply1.status, 'received');
    assert.equal(reply1.items.length, 1);
    assert.equal(reply1.items[0].messageId, 'dup-1');
    assert.equal(reply1.items[0].pageId, fx.pageId);
    assert.equal(reply1.items[0].fileName, fx.fileName);
    assert.equal(reply1.items[0].kind, 'panel');
    assert.equal(reply1.items[0].panelId, 'intro');
    assert.equal(reply1.items[0].markdown, '# Re: Demo\nHello');
    assert.equal(typeof reply1.items[0].receivedAt, 'number');
    assert.deepEqual(clientB.drainFeedback(), []);

    // Duplicate messageId acks duplicate and does not queue or wake again.
    const postDup = await postFeedback({
      targetSessionId: clientA.sessionId,
      messageId: 'dup-1',
      kind: 'panel',
      panelId: 'intro',
      markdown: '# Re: Demo\nHello again',
    });
    assert.equal(postDup.status, 200);
    assert.equal(JSON.parse(postDup.body).status, 'duplicate');
    assert.deepEqual(clientA.drainFeedback(), []);
    assert.deepEqual(clientB.drainFeedback(), []);

    // 'done' wakes an active waiter with status 'done'.
    const doneWait = clientA.waitForReply({ pageId: fx.pageId, timeoutMs: 2000 });
    const postDone = await postFeedback({
      targetSessionId: clientA.sessionId,
      messageId: 'done-1',
      kind: 'done',
    });
    assert.equal(postDone.status, 200);
    assert.equal(JSON.parse(postDone.body).status, 'woke_waiter');
    const doneResult = await doneWait;
    assert.equal(doneResult.status, 'done');
    assert.equal(doneResult.items.length, 1);
    assert.equal(doneResult.items[0].messageId, 'done-1');

    // 'done' while idle is ignored and does not pollute feedbackQueue.
    const postDoneIdle = await postFeedback({
      targetSessionId: clientA.sessionId,
      messageId: 'done-idle',
      kind: 'done',
    });
    assert.equal(postDoneIdle.status, 200);
    assert.equal(JSON.parse(postDoneIdle.body).status, 'ignored');
    assert.deepEqual(clientA.drainFeedback(), []);

    // Timeout returns { status: 'timeout', items: [] }, and duplicate done does not wake it.
    const timeoutWait = clientA.waitForReply({ pageId: fx.pageId, timeoutMs: 80 });
    const postDoneDup = await postFeedback({
      targetSessionId: clientA.sessionId,
      messageId: 'done-1',
      kind: 'done',
    });
    assert.equal(postDoneDup.status, 200);
    assert.equal(JSON.parse(postDoneDup.body).status, 'duplicate');
    assert.deepEqual(await timeoutWait, { status: 'timeout', items: [] });

    // Subsequent POST /m/ queues cleanly and is retrieved via drainFeedback (with peek support).
    const postQueued = await postFeedback({
      targetSessionId: clientA.sessionId,
      messageId: 'queued-1',
      kind: 'batch',
      markdown: 'Queued body',
    });
    assert.equal(postQueued.status, 200);
    assert.equal(JSON.parse(postQueued.body).status, 'queued');
    assert.equal(clientA.drainFeedback({ pageId: fx.pageId, peek: true }).length, 1);
    assert.deepEqual(clientA.drainFeedback({ pageId: 'other-page' }), []);
    const drained = clientA.drainFeedback({ pageId: fx.pageId });
    assert.equal(drained.length, 1);
    assert.equal(drained[0].messageId, 'queued-1');
    assert.deepEqual(clientA.drainFeedback({ pageId: fx.pageId }), []);

    // Pre-queued item drains immediately in waitForReply without adding a waiter.
    const postQueued2 = await postFeedback({
      targetSessionId: clientA.sessionId,
      messageId: 'queued-2',
      kind: 'batch',
      markdown: 'Immediate body',
    });
    assert.equal(postQueued2.status, 200);
    assert.equal(JSON.parse(postQueued2.body).status, 'queued');
    const immediate = await clientA.waitForReply({ pageId: fx.pageId, timeoutMs: 2000 });
    assert.equal(immediate.status, 'received');
    assert.equal(immediate.items.length, 1);
    assert.equal(immediate.items[0].messageId, 'queued-2');

    // close() followed by connect() reconnects cleanly.
    await clientA.close();
    const reconnected = await clientA.connect();
    assert.equal(reconnected.sessionId, clientA.sessionId);
    assert.equal(reconnected.port, connA1.port);

    await clientA.close();
    await clientB.close();
    await waitFor(() => !existsSync(paths.infoFile), 3000);
  } finally {
    await clientA.close();
    await clientB.close();
    await waitFor(() => !existsSync(paths.infoFile), 3000).catch(() => {});
    rmSync(fx.home, { recursive: true, force: true });
  }
});

test('broker-client: heartbeat, AbortSignal cleanup, and 500-entry FIFO messageId deduplication', async () => {
  const fx = makeFixture();
  const paths = brokerPaths(fx.home, fx.env);
  mkdirSync(paths.runtimeDir, { recursive: true });
  let serverSocket;
  const acks = [];
  const ackWaiters = [];

  const nextAck = () => (acks.length
    ? Promise.resolve(acks.shift())
    : new Promise((resolve) => ackWaiters.push(resolve)));

  const fakeBroker = createNetServer((socket) => {
    serverSocket = socket;
    socket.setEncoding('utf8');
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.type === 'hello') {
          socket.write(`${JSON.stringify({ type: 'hello_ok', port: 43210, secret: 'sec', ipcPath: paths.ipcPath })}\n`);
        } else if (msg.type === 'register') {
          socket.write(`${JSON.stringify({ type: 'registered', sessionId: msg.sessionId, port: 43210, baseUrl: 'http://127.0.0.1:43210' })}\n`);
        } else if (msg.type === 'ack') {
          if (ackWaiters.length) ackWaiters.shift()(msg);
          else acks.push(msg);
        }
      }
    });
  });

  await new Promise((resolve) => fakeBroker.listen(paths.ipcPath, resolve));
  const client = createBrokerClient({
    home: fx.home,
    env: fx.env,
    cwd: fx.home,
    scriptPath: BIN_MCP,
    clientInfo: { name: 'codex' },
    pagesDir: fx.pagesDir,
  });

  try {
    await client.connect();

    // Heartbeat fires while waiting and stops after AbortSignal aborts.
    let heartbeats = 0;
    const ac = new AbortController();
    const waitAbort = client.waitForReply({
      pageId: fx.pageId,
      timeoutMs: 5000,
      heartbeatMs: 20,
      signal: ac.signal,
      onHeartbeat: () => { heartbeats += 1; },
    });
    await waitFor(() => heartbeats >= 2, 500);
    ac.abort();
    assert.deepEqual(await waitAbort, { status: 'timeout', items: [] });
    const countAfterAbort = heartbeats;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(heartbeats, countAfterAbort, 'Heartbeat must stop after abort');

    // Pre-aborted signal returns immediately without firing heartbeat.
    const preAborted = new AbortController();
    preAborted.abort();
    let preBeats = 0;
    assert.deepEqual(
      await client.waitForReply({
        pageId: fx.pageId,
        heartbeatMs: 10,
        signal: preAborted.signal,
        onHeartbeat: () => { preBeats += 1; },
      }),
      { status: 'timeout', items: [] },
    );
    assert.equal(preBeats, 0);

    // FIFO bounded seenMessageIds (max 500): sending 501 messages evicts msg-0 while retaining msg-500.
    const sendDeliver = async (id, messageId) => {
      serverSocket.write(`${JSON.stringify({
        type: 'deliver',
        id,
        pageId: fx.pageId,
        fileName: fx.fileName,
        messageId,
        kind: 'panel',
        panelId: 'p1',
        markdown: messageId,
      })}\n`);
      return nextAck();
    };

    for (let i = 0; i <= 500; i += 1) {
      const ack = await sendDeliver(`d-${i}`, `msg-${i}`);
      assert.equal(ack.status, 'queued');
    }

    const evicted = await sendDeliver('d-evicted', 'msg-0');
    assert.equal(evicted.status, 'queued');
    const retained = await sendDeliver('d-retained', 'msg-500');
    assert.equal(retained.status, 'duplicate');
  } finally {
    await client.close();
    serverSocket?.destroy();
    await new Promise((resolve) => fakeBroker.close(resolve));
    if (process.platform !== 'win32') rmSync(paths.ipcPath, { force: true });
    rmSync(fx.home, { recursive: true, force: true });
  }
});

test('broker-client: disconnect immediately after registered rejects connect() cleanly and allows reconnect', async () => {
  const fx = makeFixture();
  const paths = brokerPaths(fx.home, fx.env);
  mkdirSync(paths.runtimeDir, { recursive: true });
  const sockets = new Set();
  let registerCount = 0;

  const fakeBroker = createNetServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.setEncoding('utf8');
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.type === 'hello') {
          socket.write(`${JSON.stringify({ type: 'hello_ok', port: 43211, secret: 'sec', ipcPath: paths.ipcPath })}\n`);
        } else if (msg.type === 'register') {
          registerCount += 1;
          const reg = `${JSON.stringify({
            type: 'registered',
            sessionId: msg.sessionId,
            port: 43211,
            baseUrl: 'http://127.0.0.1:43211',
          })}\n`;
          if (registerCount === 1) {
            socket.end(reg);
          } else {
            socket.write(reg);
          }
        } else if (msg.type === 'register_page') {
          socket.write(`${JSON.stringify({
            type: 'page_registered',
            id: msg.id,
            token: 'tok-ok',
            url: `http://127.0.0.1:43211/p/tok-ok/${fx.fileName}`,
          })}\n`);
        }
      }
    });
  });

  await new Promise((resolve) => fakeBroker.listen(paths.ipcPath, resolve));
  const client = createBrokerClient({
    home: fx.home,
    env: fx.env,
    cwd: fx.home,
    scriptPath: BIN_MCP,
    clientInfo: { name: 'codex' },
    pagesDir: fx.pagesDir,
  });

  // Deterministically deliver 'close' after 'registered' is handled and before the await microtask resumes.
  const origEmit = Socket.prototype.emit;
  let injectedClose = false;
  Socket.prototype.emit = function emitWithEarlyClose(event, ...args) {
    const result = origEmit.call(this, event, ...args);
    if (!injectedClose && event === 'data' && String(args[0]).includes(client.sessionId) && String(args[0]).includes('"registered"')) {
      injectedClose = true;
      origEmit.call(this, 'close', false);
      this.destroy();
    }
    return result;
  };

  try {
    await assert.rejects(() => client.connect(), { message: 'broker_disconnected' });
    assert.equal(injectedClose, true);
    assert.equal(registerCount, 1);

    Socket.prototype.emit = origEmit;
    const conn = await client.connect();
    assert.equal(registerCount, 2);
    assert.equal(conn.sessionId, client.sessionId);
    assert.equal(conn.port, 43211);

    const reg = await client.registerPage({
      pageId: fx.pageId,
      filePath: fx.filePath,
      pagesDir: fx.pagesDir,
    });
    assert.equal(reg.token, 'tok-ok');
  } finally {
    Socket.prototype.emit = origEmit;
    await client.close();
    for (const s of sockets) s.destroy();
    await new Promise((resolve) => fakeBroker.close(resolve));
    if (process.platform !== 'win32') rmSync(paths.ipcPath, { force: true });
    rmSync(fx.home, { recursive: true, force: true });
  }
});

test('broker: detached broker spawned from temp cwd with relative scriptPath does not lock caller cwd', async () => {
  const fx = makeFixture('am-broker-cwd-');
  const workDir = mkdtempSync(join(tmpdir(), 'am-broker-caller-cwd-'));
  const relScript = relative(workDir, BIN_MCP);
  const brokerModuleUrl = new URL('../src/mcp-broker.js', import.meta.url).href;
  const env = { ...fx.env, AM_BROKER_IDLE_MS: '500' };
  const paths = brokerPaths(fx.home, env);
  let probeClient;

  try {
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { ensureBroker } from ${JSON.stringify(brokerModuleUrl)}; const res = await ensureBroker({ home: ${JSON.stringify(fx.home)}, env: process.env, scriptPath: ${JSON.stringify(relScript)} }); console.log(JSON.stringify(res));`,
      ],
      { cwd: workDir, env, encoding: 'utf8' },
    );
    const live = JSON.parse(out.trim().split('\n').pop());
    assert.ok(Number.isInteger(live.port) && live.port > 0);
    assert.equal(live.ipcPath, paths.ipcPath);

    // Delete caller workDir while the detached broker is still alive.
    rmSync(workDir, { recursive: true, force: true });
    assert.equal(existsSync(workDir), false, 'Detached broker must not hold caller cwd handle');

    probeClient = await connectIpcClient(live.ipcPath);
    probeClient.send({ type: 'hello' });
    const helloOk = await probeClient.nextMessage();
    assert.equal(helloOk.type, 'hello_ok');
    assert.equal(helloOk.port, live.port);
    await probeClient.close();
    probeClient = null;

    await waitFor(() => !existsSync(paths.infoFile), 3000);
  } finally {
    await probeClient?.close();
    rmSync(workDir, { recursive: true, force: true });
    rmSync(fx.home, { recursive: true, force: true });
  }
});

test('broker: malformed register and register_page IPC payloads do not crash broker', async () => {
  const fx = makeFixture('am-broker-invalid-ipc-');
  const broker = await startBroker({ home: fx.home, env: fx.env, idleMs: 2000 });
  const bad = await connectIpcClient(broker.ipcPath);
  const good = await connectIpcClient(broker.ipcPath);

  try {
    bad.send({ type: 'register', sessionId: 'sess-bad', label: 123, pid: 'nope', pagesDir: { bad: true } });
    const regBad = await bad.nextMessage();
    assert.equal(regBad.type, 'registered');
    assert.equal(regBad.sessionId, 'sess-bad');

    for (const [id, payload] of [
      ['bad-null-file', { sessionId: 'sess-bad', pageId: 'demo', filePath: null }],
      ['bad-num-file', { sessionId: 'sess-bad', pageId: 'demo', filePath: 42 }],
      ['bad-blank-file', { sessionId: 'sess-bad', pageId: 'demo', filePath: '   ' }],
      ['bad-null-dir', { sessionId: 'sess-bad', pageId: 'demo', filePath: fx.filePath, pagesDir: null }],
      ['bad-obj-dir', { sessionId: 'sess-bad', pageId: 'demo', filePath: fx.filePath, pagesDir: {} }],
    ]) {
      bad.send({ type: 'register_page', id, ...payload });
      const errMsg = await bad.nextMessage();
      assert.deepEqual(errMsg, { type: 'error', id, error: 'invalid_page' });
    }

    bad.send({ type: 'register_page', sessionId: 'sess-bad', pageId: 'demo', filePath: 99 });
    const noIdErr = await bad.nextMessage();
    assert.deepEqual(noIdErr, { type: 'error', id: null, error: 'invalid_page' });

    good.send({ type: 'register', sessionId: 'sess-good', label: 'Good', pid: 7001, pagesDir: fx.pagesDir });
    const regGood = await good.nextMessage();
    assert.equal(regGood.type, 'registered');
    good.send({ type: 'register_page', id: 'rp-ok', sessionId: 'sess-good', pageId: fx.pageId, filePath: fx.filePath, pagesDir: fx.pagesDir });
    const pageOk = await good.nextMessage();
    assert.equal(pageOk.type, 'page_registered');
    assert.equal(pageOk.id, 'rp-ok');
  } finally {
    await bad.close();
    await good.close();
    await broker.close();
    rmSync(fx.home, { recursive: true, force: true });
  }
});

test('broker: POSIX long socket paths use distinct broker-<homeId>.sock and writableBrokerPaths falls back on EACCES/EPERM/EROFS', () => {
  const longA = join(tmpdir(), 'a'.repeat(110));
  const longB = join(tmpdir(), 'b'.repeat(110));
  const pathsA = brokerPaths(longA, {}, { platform: 'linux' });
  const pathsB = brokerPaths(longB, {}, { platform: 'linux' });
  assert.match(basename(pathsA.ipcPath), /^broker-[0-9a-f]{16}\.sock$/);
  assert.match(basename(pathsB.ipcPath), /^broker-[0-9a-f]{16}\.sock$/);
  assert.notEqual(pathsA.ipcPath, pathsB.ipcPath);

  const fx = makeFixture('am-broker-perm-');
  const fakeTemp = join(fx.home, 'temp-fallback');
  try {
    for (const code of ['EACCES', 'EPERM', 'EROFS']) {
      let calls = 0;
      const resolved = writableBrokerPaths(fx.home, fx.env, {
        platform: 'linux',
        tempHome: () => fakeTemp,
        mkdir: (dir) => {
          calls += 1;
          if (calls === 1) {
            const err = new Error(`denied ${dir}`);
            err.code = code;
            throw err;
          }
          mkdirSync(dir, { recursive: true, mode: 0o700 });
        },
      });
      assert.equal(resolved.fallback, true);
      assert.ok(resolved.runtimeDir.startsWith(fakeTemp));
      assert.match(basename(resolved.runtimeDir), /^broker-[0-9a-f]{16}$/);
    }

    assert.throws(() => writableBrokerPaths(fx.home, fx.env, {
      mkdir: () => {
        const err = new Error('disk full');
        err.code = 'ENOSPC';
        throw err;
      },
    }), { code: 'ENOSPC' });
  } finally {
    rmSync(fx.home, { recursive: true, force: true });
  }
});

test('broker: duplicate labels get PID/sessionId suffixes, spoofed acks are ignored, empty idle env defaults to 10000, and broker_closed returns 503', async () => {
  const fx = makeFixture('am-broker-hardening-');
  const paths = brokerPaths(fx.home, fx.env);

  // Empty/whitespace AM_BROKER_IDLE_MS must default to 10000ms (not 0ms).
  const idleBroker = await startBroker({ home: fx.home, env: { ...fx.env, AM_BROKER_IDLE_MS: '   ' } });
  try {
    await new Promise((r) => setTimeout(r, 250));
    assert.ok(existsSync(paths.infoFile), 'Broker with blank AM_BROKER_IDLE_MS must stay alive past 250ms');
  } finally {
    await idleBroker.close();
  }

  const broker = await startBroker({ home: fx.home, env: fx.env, idleMs: 2000 });
  const owner = await connectIpcClient(broker.ipcPath);
  const attacker = await connectIpcClient(broker.ipcPath);
  const third = await connectIpcClient(broker.ipcPath);
  let sse;

  try {
    owner.send({ type: 'register', sessionId: 'abcdef111111', label: 'Codex · repo', pid: 8101, pagesDir: fx.pagesDir });
    await owner.nextMessage();
    attacker.send({ type: 'register', sessionId: 'fedcba222222', label: 'Codex · repo', pid: 8202, pagesDir: fx.pagesDir });
    await attacker.nextMessage();
    third.send({ type: 'register', sessionId: '123456abcdef', label: 'Codex · repo', pid: null, pagesDir: fx.pagesDir });
    await third.nextMessage();

    owner.send({ type: 'register_page', id: 'rp-dup', sessionId: 'abcdef111111', pageId: fx.pageId, filePath: fx.filePath, pagesDir: fx.pagesDir });
    const { token } = await owner.nextMessage();

    const targetsRes = await httpRequest({
      port: broker.port,
      path: `/t/${token}/${fx.fileName}`,
      headers: { Origin: 'null', 'Sec-Fetch-Dest': 'empty' },
    });
    assert.equal(targetsRes.status, 200);
    const byId = Object.fromEntries(JSON.parse(targetsRes.body).sessions.map((s) => [s.sessionId, s.label]));
    assert.deepEqual(byId, {
      abcdef111111: 'Codex · repo (8101)',
      fedcba222222: 'Codex · repo (8202)',
      '123456abcdef': 'Codex · repo (123456)',
    });

    sse = await openSse(broker.port, `/te/${token}/${fx.fileName}`);
    const sseEvt = await sse.nextEvent();
    const sseById = Object.fromEntries(sseEvt.data.sessions.map((s) => [s.sessionId, s.label]));
    assert.deepEqual(sseById, byId);
    sse.close();
    sse = null;

    // Spoofed ack from attacker must be ignored; real ack from owner succeeds.
    const postPromise = httpRequest({
      port: broker.port,
      path: `/m/${token}/${fx.fileName}`,
      method: 'POST',
      headers: { Origin: 'null', 'Sec-Fetch-Dest': 'empty', 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetSessionId: 'abcdef111111', messageId: 'spoof-1', kind: 'panel', panelId: 'a', markdown: 'hi' }),
    });
    const delivered = await owner.nextMessage();
    assert.equal(delivered.type, 'deliver');
    attacker.send({ type: 'ack', id: delivered.id, ok: true, status: 'spoofed' });
    await new Promise((r) => setTimeout(r, 40));
    owner.send({ type: 'ack', id: delivered.id, ok: true, status: 'owner_ok' });
    const postRes = await postPromise;
    assert.equal(postRes.status, 200);
    assert.equal(JSON.parse(postRes.body).status, 'owner_ok');

    // Closing the broker while a POST /m/ awaits ack yields HTTP 503 broker_closed.
    const inflightPost = httpRequest({
      port: broker.port,
      path: `/m/${token}/${fx.fileName}`,
      method: 'POST',
      headers: { Origin: 'null', 'Sec-Fetch-Dest': 'empty', 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetSessionId: 'abcdef111111', messageId: 'close-1', kind: 'batch', markdown: 'bye' }),
    });
    const delivered2 = await owner.nextMessage();
    assert.equal(delivered2.type, 'deliver');
    const closeDone = broker.close();
    const closedRes = await inflightPost;
    await closeDone;
    assert.equal(closedRes.status, 503);
    const closedBody = JSON.parse(closedRes.body);
    assert.equal(closedBody.ok, false);
    assert.equal(closedBody.error, 'broker_closed');
    assert.ok(Array.isArray(closedBody.sessions));
  } finally {
    sse?.close();
    await owner.close();
    await attacker.close();
    await third.close();
    await broker.close();
    rmSync(fx.home, { recursive: true, force: true });
  }
});

function openRawSse(port, path) {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers: { Origin: 'null', 'Sec-Fetch-Dest': 'empty' },
      },
      (res) => {
        res.setEncoding('utf8');
        let buffer = '';
        const events = [];
        const waiters = [];
        const emit = (evt) => {
          if (waiters.length) waiters.shift().resolve(evt);
          else events.push(evt);
        };
        res.on('data', (chunk) => {
          buffer += chunk;
          let split;
          while ((split = buffer.indexOf('\n\n')) !== -1) {
            const raw = buffer.slice(0, split);
            buffer = buffer.slice(split + 2);
            const eventLine = raw.split('\n').find((l) => l.startsWith('event: '));
            const dataLine = raw.split('\n').find((l) => l.startsWith('data: '));
            if (eventLine || dataLine) {
              emit({ event: eventLine?.slice(7) ?? null, data: dataLine?.slice(6) ?? null });
            }
          }
        });
        resolvePromise({
          status: res.statusCode,
          events,
          nextEvent(timeoutMs = 2000) {
            if (events.length) return Promise.resolve(events.shift());
            return new Promise((r, rej) => {
              const timer = setTimeout(() => rej(new Error('SSE event timeout')), timeoutMs);
              waiters.push({
                resolve: (evt) => {
                  clearTimeout(timer);
                  r(evt);
                },
              });
            });
          },
          close() {
            req.destroy();
          },
        });
      },
    );
    req.on('error', rejectPromise);
    req.end();
  });
}

test('broker: workspace isolation separates tokens, SSE watchers, PUT/GET mcp-state, and message pageIds across repos', async () => {
  const base = mkdtempSync(join(tmpdir(), 'am-broker-ws-'));
  const home = join(base, 'am-home');
  const env = makeEnv(home);
  const repoA = join(base, 'repo-a');
  const repoB = join(base, 'repo-b');
  const dirA = join(repoA, '.answer-me-with-html', '2026-12-20-setup');
  const dirB = join(repoB, '.answer-me-with-html', '2026-12-20-setup');
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });

  const fileName = '01-overview.html';
  const fileA = join(dirA, fileName);
  const fileB = join(dirB, fileName);
  writeFileSync(fileA, '<!doctype html><html lang="en"><body><h1>Repo A Overview</h1></body></html>', 'utf8');
  writeFileSync(fileB, '<!doctype html><html lang="en"><body><h1>Repo B Overview</h1></body></html>', 'utf8');

  const scopedId = '2026-12-20-setup/01-overview';
  const broker = await startBroker({ home, env, idleMs: 2000 });
  const clientA = createBrokerClient({
    home,
    env,
    cwd: repoA,
    scriptPath: BIN_MCP,
    clientInfo: { name: 'codex' },
  });
  const clientB = createBrokerClient({
    home,
    env,
    cwd: repoB,
    scriptPath: BIN_MCP,
    clientInfo: { name: 'dsh' },
  });

  let sseA;
  let sseB;
  try {
    await clientA.connect();
    await clientB.connect();

    const regA = await clientA.registerPage({ pageId: scopedId, filePath: fileA, pagesDir: dirA, workspaceRoot: repoA });
    const regB = await clientB.registerPage({ pageId: scopedId, filePath: fileB, pagesDir: dirB, workspaceRoot: repoB });

    assert.notEqual(regA.token, regB.token);
    assert.notEqual(regA.url, regB.url);
    assert.match(regA.url, new RegExp(`^http://127\\.0\\.0\\.1:${broker.port}/p/${regA.token}/${fileName}$`));
    assert.match(regB.url, new RegExp(`^http://127\\.0\\.0\\.1:${broker.port}/p/${regB.token}/${fileName}$`));

    // Forged unscoped 'pages' token and cross-file token requests must return 404 across all routes
    const forgedPagesToken = pageToken(broker.secret, 'pages', fileName);
    for (const [method, path, headers] of [
      ['GET', `/p/${forgedPagesToken}/${fileName}`, { 'Sec-Fetch-Dest': 'document' }],
      ['GET', `/e/${forgedPagesToken}/${fileName}`, { Origin: 'null', 'Sec-Fetch-Dest': 'empty' }],
      ['PUT', `/r/${forgedPagesToken}/${fileName}`, { Origin: 'null', 'Sec-Fetch-Dest': 'empty', 'Content-Type': 'application/json' }],
      ['POST', `/m/${forgedPagesToken}/${fileName}`, { Origin: 'null', 'Sec-Fetch-Dest': 'empty', 'Content-Type': 'application/json' }],
      ['GET', `/t/${forgedPagesToken}/${fileName}`, { Origin: 'null', 'Sec-Fetch-Dest': 'empty' }],
      ['GET', `/te/${forgedPagesToken}/${fileName}`, { Origin: 'null', 'Sec-Fetch-Dest': 'empty' }],
      ['GET', `/p/${regA.token}/other.html`, { 'Sec-Fetch-Dest': 'document' }],
      ['PUT', `/r/${regA.token}/other.html`, { Origin: 'null', 'Sec-Fetch-Dest': 'empty', 'Content-Type': 'application/json' }],
      ['POST', `/m/${regA.token}/other.html`, { Origin: 'null', 'Sec-Fetch-Dest': 'empty', 'Content-Type': 'application/json' }],
    ]) {
      const badRes = await httpRequest({ port: broker.port, path, method, headers, body: method === 'GET' ? undefined : '{}' });
      assert.equal(badRes.status, 404, `Expected 404 for ${method} ${path}`);
    }

    // Independent PUT /r/ and GET /p/ state isolation
    const patchA = { reply: { comments: { intro: 'Only for Repo A' } } };
    const patchB = { reply: { comments: { intro: 'Only for Repo B' } } };

    const putA = await httpRequest({
      port: broker.port,
      path: `/r/${regA.token}/${fileName}`,
      method: 'PUT',
      headers: { Origin: 'null', 'Sec-Fetch-Dest': 'empty', 'Content-Type': 'application/json' },
      body: JSON.stringify(patchA),
    });
    const putB = await httpRequest({
      port: broker.port,
      path: `/r/${regB.token}/${fileName}`,
      method: 'PUT',
      headers: { Origin: 'null', 'Sec-Fetch-Dest': 'empty', 'Content-Type': 'application/json' },
      body: JSON.stringify(patchB),
    });
    assert.equal(putA.status, 204);
    assert.equal(putB.status, 204);

    const keyA = stateKeyForPage(scopedId, fileA, { workspace: true });
    const keyB = stateKeyForPage(scopedId, fileB, { workspace: true });
    assert.ok(existsSync(join(home, 'mcp-state', `${keyA}.json`)));
    assert.ok(existsSync(join(home, 'mcp-state', `${keyB}.json`)));
    assert.equal(existsSync(join(home, 'mcp-state', `${basename(fileName, '.html')}.json`)), false);

    const pageA = await httpRequest({
      port: broker.port,
      path: `/p/${regA.token}/${fileName}`,
      headers: { 'Sec-Fetch-Dest': 'document' },
    });
    const pageB = await httpRequest({
      port: broker.port,
      path: `/p/${regB.token}/${fileName}`,
      headers: { 'Sec-Fetch-Dest': 'document' },
    });
    assert.equal(pageA.status, 200);
    assert.equal(pageB.status, 200);
    assert.ok(pageA.body.includes('Repo A Overview'));
    assert.ok(pageB.body.includes('Repo B Overview'));
    assert.deepEqual(JSON.parse(decodeHtmlAttr(pageA.body, 'data-am-state')), patchA);
    assert.deepEqual(JSON.parse(decodeHtmlAttr(pageB.body, 'data-am-state')), patchB);

    // Separate directory watchers on /e/ SSE
    sseA = await openRawSse(broker.port, `/e/${regA.token}/${fileName}`);
    sseB = await openRawSse(broker.port, `/e/${regB.token}/${fileName}`);
    assert.equal(sseA.status, 200);
    assert.equal(sseB.status, 200);

    writeFileSync(fileA, '<!doctype html><html lang="en"><body><h1>Repo A Updated</h1></body></html>', 'utf8');
    const changedA = await sseA.nextEvent(2000);
    assert.equal(changedA.event, 'changed');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(sseB.events.length, 0, 'Repo B SSE watcher must stay quiet when Repo A changes');

    // POST /m/ delivers scoped pageId to Repo B client cleanly
    const waitB = clientB.waitForReply({ pageId: scopedId, timeoutMs: 2000 });
    const postB = await httpRequest({
      port: broker.port,
      path: `/m/${regB.token}/${fileName}`,
      method: 'POST',
      headers: { Origin: 'null', 'Sec-Fetch-Dest': 'empty', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetSessionId: clientB.sessionId,
        messageId: 'ws-msg-b',
        kind: 'panel',
        panelId: 'overview',
        markdown: '# Re: Overview\nFeedback for B',
      }),
    });
    assert.equal(postB.status, 200);
    const replyB = await waitB;
    assert.equal(replyB.status, 'received');
    assert.equal(replyB.items[0].pageId, scopedId);
    assert.deepEqual(clientA.drainFeedback(), []);
  } finally {
    sseA?.close();
    sseB?.close();
    await clientA.close();
    await clientB.close();
    await broker.close();
    rmSync(base, { recursive: true, force: true });
  }
});

const canBrokerFileSymlink = (() => {
  const probe = mkdtempSync(join(tmpdir(), 'am-broker-flink-'));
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

test('broker: custom pages_dir keeps flat state key and dir-scoped token, and direct IPC scoped pageId isolates without workspaceRoot', async () => {
  const base = mkdtempSync(join(tmpdir(), 'am-broker-custom-'));
  const home = join(base, 'am-home');
  const env = makeEnv(home);
  const customDir = join(base, 'custom-pages');
  const directScopedDir = join(base, 'direct-scoped');
  mkdirSync(customDir, { recursive: true });
  mkdirSync(directScopedDir, { recursive: true });

  const customFile = join(customDir, 'demo-page.html');
  writeFileSync(customFile, '<!doctype html><html><body>Custom</body></html>', 'utf8');
  const directScopedFile = join(directScopedDir, '01-note.html');
  writeFileSync(directScopedFile, '<!doctype html><html><body>Direct Scoped</body></html>', 'utf8');

  const broker = await startBroker({ home, env, idleMs: 2000 });
  const ipc = await connectIpcClient(broker.ipcPath);
  try {
    ipc.send({ type: 'register', sessionId: 'sess-custom', label: 'Custom', cwd: base, pid: 9101, pagesDir: customDir });
    await ipc.nextMessage();

    // Custom global pages_dir (flat pageId) uses pages:<dirHash> tokenScope and flat <pageId>.json state file
    ipc.send({
      type: 'register_page',
      id: 'rp-custom',
      sessionId: 'sess-custom',
      pageId: 'demo-page',
      filePath: customFile,
      pagesDir: customDir,
    });
    const customAck = await ipc.nextMessage();
    assert.equal(customAck.type, 'page_registered');
    const normCustomDir = process.platform === 'win32' ? resolve(customDir).toLowerCase() : resolve(customDir);
    const customHash = createHash('sha256').update(normCustomDir).digest('hex').slice(0, 12);
    assert.equal(customAck.token, pageToken(broker.secret, `pages:${customHash}`, 'demo-page.html'));

    const putCustom = await httpRequest({
      port: broker.port,
      path: `/r/${customAck.token}/demo-page.html`,
      method: 'PUT',
      headers: { Origin: 'null', 'Sec-Fetch-Dest': 'empty', 'Content-Type': 'application/json' },
      body: JSON.stringify({ reply: { comments: { a: 'custom-ok' } } }),
    });
    assert.equal(putCustom.status, 204);
    assert.equal(existsSync(join(home, 'mcp-state', 'demo-page.json')), true);

    // Direct IPC scoped pageId without workspaceRoot still isolates tokenScope (pages:ws:<hash>) and ws-... state
    const scopedId = '2026-12-20-direct/01-note';
    ipc.send({
      type: 'register_page',
      id: 'rp-direct-scoped',
      sessionId: 'sess-custom',
      pageId: scopedId,
      filePath: directScopedFile,
      pagesDir: directScopedDir,
    });
    const directAck = await ipc.nextMessage();
    assert.equal(directAck.type, 'page_registered');
    const normDirectDir = process.platform === 'win32' ? resolve(directScopedDir).toLowerCase() : resolve(directScopedDir);
    const directHash = createHash('sha256').update(normDirectDir).digest('hex').slice(0, 12);
    assert.equal(directAck.token, pageToken(broker.secret, `pages:ws:${directHash}`, '01-note.html'));

    const putDirect = await httpRequest({
      port: broker.port,
      path: `/r/${directAck.token}/01-note.html`,
      method: 'PUT',
      headers: { Origin: 'null', 'Sec-Fetch-Dest': 'empty', 'Content-Type': 'application/json' },
      body: JSON.stringify({ reply: { comments: { b: 'direct-ok' } } }),
    });
    assert.equal(putDirect.status, 204);
    const directStateKey = stateKeyForPage(scopedId, directScopedFile, { workspace: true });
    assert.equal(existsSync(join(home, 'mcp-state', `${directStateKey}.json`)), true);
  } finally {
    await ipc.close();
    await broker.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('broker: rejects symlinked page files on register_page', {
  skip: canBrokerFileSymlink ? false : 'cannot create file symlinks in this environment',
}, async () => {
  const base = mkdtempSync(join(tmpdir(), 'am-broker-sym-'));
  const home = join(base, 'am-home');
  const env = makeEnv(home);
  const customDir = join(base, 'custom-pages');
  mkdirSync(customDir, { recursive: true });
  const linkTarget = join(base, 'outside-link.html');
  const linkPath = join(customDir, 'linked.html');
  writeFileSync(linkTarget, '<html></html>');
  symlinkSync(linkTarget, linkPath);

  const broker = await startBroker({ home, env, idleMs: 2000 });
  const ipc = await connectIpcClient(broker.ipcPath);
  try {
    ipc.send({ type: 'register', sessionId: 'sess-sym', label: 'Sym', cwd: base, pid: 9201, pagesDir: customDir });
    await ipc.nextMessage();
    ipc.send({
      type: 'register_page',
      id: 'rp-symlink',
      sessionId: 'sess-sym',
      pageId: 'linked',
      filePath: linkPath,
      pagesDir: customDir,
    });
    const symErr = await ipc.nextMessage();
    assert.deepEqual(symErr, { type: 'error', id: 'rp-symlink', error: 'invalid_page' });
  } finally {
    await ipc.close();
    await broker.close();
    rmSync(base, { recursive: true, force: true });
  }
});

const canBrokerDirSymlink = (() => {
  const probe = mkdtempSync(join(tmpdir(), 'am-broker-dlink-'));
  const target = join(probe, 't');
  mkdirSync(target);
  try {
    symlinkSync(target, join(probe, 'l'), process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

test('broker: rejects symlinked workspace repo root when workspaceRoot is omitted on register_page', {
  skip: canBrokerDirSymlink ? false : 'cannot create directory links/symlinks in this environment',
}, async () => {
  const base = mkdtempSync(join(tmpdir(), 'am-broker-ws-sym-'));
  const home = join(base, 'am-home');
  const env = makeEnv(home);
  const realRepo = join(base, 'real-repo');
  const sessionDir = join(realRepo, '.answer-me-with-html', '2026-12-20-topic');
  mkdirSync(sessionDir, { recursive: true });
  const realPage = join(sessionDir, '01-overview.html');
  writeFileSync(realPage, '<html></html>');
  const linkRepo = join(base, 'link-repo');
  symlinkSync(realRepo, linkRepo, process.platform === 'win32' ? 'junction' : 'dir');
  const linkedSessionDir = join(linkRepo, '.answer-me-with-html', '2026-12-20-topic');
  const linkedPage = join(linkedSessionDir, '01-overview.html');

  const broker = await startBroker({ home, env, idleMs: 2000 });
  const ipc = await connectIpcClient(broker.ipcPath);
  try {
    ipc.send({ type: 'register', sessionId: 'sess-ws-sym', label: 'WsSym', cwd: base, pid: 9202, pagesDir: join(home, 'pages') });
    await ipc.nextMessage();
    ipc.send({
      type: 'register_page',
      id: 'rp-ws-sym',
      sessionId: 'sess-ws-sym',
      pageId: '2026-12-20-topic/01-overview',
      filePath: linkedPage,
      pagesDir: linkedSessionDir,
    });
    const err = await ipc.nextMessage();
    assert.deepEqual(err, { type: 'error', id: 'rp-ws-sym', error: 'invalid_page' });
  } finally {
    await ipc.close();
    await broker.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('broker-client: ignores whitespace-only workspaceRoot on registerPage', async () => {
  const base = mkdtempSync(join(tmpdir(), 'am-broker-ws-trim-'));
  const home = join(base, 'am-home');
  const env = makeEnv(home);
  const pagesDir = join(home, 'pages');
  mkdirSync(pagesDir, { recursive: true });
  const pageFile = join(pagesDir, 'flat-note.html');
  writeFileSync(pageFile, '<!doctype html><html><body>Flat</body></html>');

  const broker = await startBroker({ home, env, idleMs: 2000 });
  const client = createBrokerClient({ home, env, cwd: base, pagesDir, clientInfo: { name: 'test-client' } });
  try {
    await client.connect();
    const reg = await client.registerPage({
      pageId: 'flat-note',
      filePath: pageFile,
      pagesDir,
      workspaceRoot: '   ',
    });
    assert.ok(reg.url);
    const putRes = await httpRequest({
      port: broker.port,
      path: `/r/${reg.token}/flat-note.html`,
      method: 'PUT',
      headers: { Origin: 'null', 'Sec-Fetch-Dest': 'empty', 'Content-Type': 'application/json' },
      body: JSON.stringify({ reply: { comments: { a: 'flat-ok' } } }),
    });
    assert.equal(putRes.status, 204);
    assert.equal(existsSync(join(home, 'mcp-state', 'flat-note.json')), true);
  } finally {
    await client.close();
    await broker.close();
    rmSync(base, { recursive: true, force: true });
  }
});
