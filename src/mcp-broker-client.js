// Persistent NDJSON IPC client that connects an MCP server session to the shared local feedback broker.
import { connect } from 'node:net';
import { randomBytes } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { amHome } from './config.js';
import { ensureBroker } from './mcp-broker.js';
import { pageLink } from './serve-core.js';

const DEFAULT_SCRIPT_PATH = fileURLToPath(new URL('../bin/am-mcp.js', import.meta.url));
const MAX_IPC_LINE_BYTES = 1024 * 1024;
const MAX_SEEN_MESSAGE_IDS = 500;
const DEFAULT_WAIT_TIMEOUT_MS = 600_000;
const DEFAULT_HEARTBEAT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 5_000;

const HARNESS_RULES = [
  { match: (s) => s.includes('antigravity'), harness: 'antigravity', display: 'Antigravity' },
  { match: (s) => s.includes('codex'), harness: 'codex', display: 'Codex' },
  { match: (s) => s.includes('deepseek') || s.includes('dsh'), harness: 'deepseek-harness', display: 'DeepSeek Harness' },
  { match: (s) => s.includes('grok'), harness: 'grok-build', display: 'Grok Build' },
  { match: (s) => s.includes('claude'), harness: 'claude-code', display: 'Claude Code' },
];

export function normalizeHarnessInfo(clientInfo, cwd = process.cwd()) {
  const clientName = typeof clientInfo?.name === 'string' ? clientInfo.name.trim() : '';
  const lower = clientName.toLowerCase();
  const matched = HARNESS_RULES.find((rule) => rule.match(lower));
  const harness = matched ? matched.harness : (clientName || 'mcp-client');
  const display = matched ? matched.display : (clientName || 'MCP Client');
  const dirName = basename(resolve(cwd || process.cwd())) || 'workspace';
  return { clientName, harness, label: `${display} · ${dirName}` };
}

function sendIpcJson(socket, msg) {
  if (!socket || socket.destroyed || !socket.writable) return false;
  try {
    socket.write(`${JSON.stringify(msg)}\n`);
    return true;
  } catch {
    return false;
  }
}

function attachLineReader(socket, onMessage) {
  socket.setEncoding('utf8');
  let buffer = '';
  socket.on('data', (chunk) => {
    buffer += chunk;
    if (Buffer.byteLength(buffer, 'utf8') > MAX_IPC_LINE_BYTES) {
      socket.destroy();
      return;
    }
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        try {
          Promise.resolve(onMessage(parsed)).catch(() => {});
        } catch {
          // Keep the broker client alive if a message handler throws synchronously.
        }
      }
    }
  });
}

export function createBrokerClient({
  home,
  env = process.env,
  cwd = process.cwd(),
  scriptPath = DEFAULT_SCRIPT_PATH,
  clientInfo,
  pagesDir,
} = {}) {
  const resolvedHome = resolve(home || amHome(env));
  const stateEnv = { ...env, AM_HOME: resolvedHome };
  const resolvedCwd = resolve(cwd || process.cwd());
  const resolvedPagesDir = pagesDir ? resolve(pagesDir) : join(resolvedHome, 'pages');
  const resolvedScriptPath = resolve(scriptPath || DEFAULT_SCRIPT_PATH);
  const sessionId = randomBytes(16).toString('hex');
  const harnessInfo = normalizeHarnessInfo(clientInfo, resolvedCwd);
  const { label } = harnessInfo;

  const seenMessageIds = new Set();
  const feedbackQueue = [];
  const waiters = [];
  const pendingRequests = new Map(); // id -> { timer, resolve, reject }

  let socket = null;
  let connectingSocket = null;
  let brokerInfo = null;
  let connectPromise = null;
  let connectEpoch = 0;

  const failPending = (err) => {
    for (const [id, pending] of pendingRequests) {
      clearTimeout(pending.timer);
      pendingRequests.delete(id);
      pending.reject(err);
    }
    while (waiters.length > 0) {
      waiters[0].reject(err);
    }
  };

  const rememberMessageId = (messageId) => {
    if (typeof messageId !== 'string' || !messageId) return false;
    if (seenMessageIds.has(messageId)) return true;
    seenMessageIds.add(messageId);
    while (seenMessageIds.size > MAX_SEEN_MESSAGE_IDS) {
      const oldest = seenMessageIds.values().next().value;
      seenMessageIds.delete(oldest);
    }
    return false;
  };

  const handleDeliver = (activeSocket, msg) => {
    if (rememberMessageId(msg.messageId)) {
      sendIpcJson(activeSocket, { type: 'ack', id: msg.id, ok: true, status: 'duplicate' });
      return;
    }
    const item = {
      messageId: msg.messageId,
      pageId: msg.pageId,
      fileName: msg.fileName,
      kind: msg.kind,
      panelId: msg.panelId ?? null,
      markdown: typeof msg.markdown === 'string' ? msg.markdown : '',
      receivedAt: Date.now(),
    };
    const waiterIdx = waiters.findIndex((waiter) => !waiter.pageId || waiter.pageId === msg.pageId);
    if (waiterIdx !== -1) {
      const [waiter] = waiters.splice(waiterIdx, 1);
      waiter.resolve({ status: msg.kind === 'done' ? 'done' : 'received', items: [item] });
      sendIpcJson(activeSocket, { type: 'ack', id: msg.id, ok: true, status: 'woke_waiter' });
      return;
    }
    if (msg.kind === 'done') {
      sendIpcJson(activeSocket, { type: 'ack', id: msg.id, ok: true, status: 'ignored' });
      return;
    }
    feedbackQueue.push(item);
    sendIpcJson(activeSocket, { type: 'ack', id: msg.id, ok: true, status: 'queued' });
  };

  const handleRequestReply = (msg) => {
    const pending = pendingRequests.get(msg.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingRequests.delete(msg.id);
    if (msg.type === 'error') {
      pending.reject(new Error(msg.error || 'broker_request_failed'));
    } else {
      pending.resolve(msg);
    }
  };

  const drainFeedback = ({ pageId, peek = false } = {}) => {
    const matches = (item) => !pageId || item.pageId === pageId;
    if (peek) return feedbackQueue.filter(matches);
    if (!pageId) return feedbackQueue.splice(0);
    const matched = [];
    const remaining = [];
    for (const item of feedbackQueue) {
      if (matches(item)) matched.push(item);
      else remaining.push(item);
    }
    feedbackQueue.length = 0;
    feedbackQueue.push(...remaining);
    return matched;
  };

  const connectionSummary = () => ({
    sessionId,
    port: brokerInfo.port,
    secret: brokerInfo.secret,
    baseUrl: brokerInfo.baseUrl,
    label,
  });

  const connectSession = () => {
    if (socket && !socket.destroyed && brokerInfo) {
      return Promise.resolve(connectionSummary());
    }
    if (connectPromise) return connectPromise;

    const epoch = connectEpoch;
    let run;
    run = (async () => {
      try {
        const ensured = await ensureBroker({ home: resolvedHome, env: stateEnv, scriptPath: resolvedScriptPath });
        if (epoch !== connectEpoch) throw new Error('broker_closed');

        const reg = await new Promise((resolveReg, rejectReg) => {
          let settled = false;
          const nextSocket = connect(ensured.ipcPath);
          connectingSocket = nextSocket;

          const finishReject = (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (connectingSocket === nextSocket) connectingSocket = null;
            nextSocket.destroy();
            rejectReg(err);
          };

          const timer = setTimeout(() => finishReject(new Error('broker_register_timeout')), REQUEST_TIMEOUT_MS);

          attachLineReader(nextSocket, (msg) => {
            if (!settled) {
              if (msg.type === 'registered' && msg.sessionId === sessionId) {
                settled = true;
                clearTimeout(timer);
                if (connectingSocket === nextSocket) connectingSocket = null;
                socket = nextSocket;
                resolveReg(msg);
              } else if (msg.type === 'error') {
                finishReject(new Error(msg.error || 'broker_register_failed'));
              }
              return;
            }
            if (msg.type === 'deliver') {
              handleDeliver(nextSocket, msg);
            } else if (msg.type === 'page_registered' || msg.type === 'error') {
              handleRequestReply(msg);
            }
          });

          nextSocket.once('connect', () => {
            if (epoch !== connectEpoch) {
              finishReject(new Error('broker_closed'));
              return;
            }
            const ok = sendIpcJson(nextSocket, {
              type: 'register',
              sessionId,
              clientName: harnessInfo.clientName,
              harness: harnessInfo.harness,
              label,
              cwd: resolvedCwd,
              pid: process.pid,
              pagesDir: resolvedPagesDir,
            });
            if (!ok) finishReject(new Error('broker_disconnected'));
          });

          nextSocket.on('error', (err) => {
            if (!settled) finishReject(err);
          });

          nextSocket.once('close', () => {
            if (!settled) {
              finishReject(new Error(epoch !== connectEpoch ? 'broker_closed' : 'broker_disconnected'));
              return;
            }
            if (socket === nextSocket) {
              socket = null;
              brokerInfo = null;
              failPending(new Error('broker_disconnected'));
            }
          });
        });

        if (epoch !== connectEpoch) {
          if (socket) {
            const stale = socket;
            socket = null;
            stale.destroy();
          }
          throw new Error('broker_closed');
        }

        if (!socket || socket.destroyed || socket.closed || !socket.writable) {
          if (socket) {
            const stale = socket;
            socket = null;
            stale.destroy();
          }
          brokerInfo = null;
          throw new Error('broker_disconnected');
        }

        brokerInfo = {
          port: reg.port,
          secret: ensured.secret,
          ipcPath: ensured.ipcPath,
          baseUrl: reg.baseUrl,
        };
        return connectionSummary();
      } finally {
        if (connectPromise === run) connectPromise = null;
      }
    })();

    connectPromise = run;
    return run;
  };

  const registerPage = async ({ pageId, filePath, pagesDir: pageDirOverride, workspaceRoot } = {}) => {
    if (!socket || socket.destroyed || !brokerInfo) await connectSession();
    const activeSocket = socket;
    const activeBroker = brokerInfo;
    if (!activeSocket || activeSocket.destroyed || !activeBroker) {
      throw new Error('broker_disconnected');
    }
    const id = randomBytes(12).toString('base64url');
    const ack = await new Promise((resolveAck, rejectAck) => {
      const timer = setTimeout(() => {
        pendingRequests.delete(id);
        rejectAck(new Error('register_page_timeout'));
      }, REQUEST_TIMEOUT_MS);
      pendingRequests.set(id, { timer, resolve: resolveAck, reject: rejectAck });
      const ok = sendIpcJson(activeSocket, {
        type: 'register_page',
        id,
        sessionId,
        pageId,
        filePath,
        pagesDir: typeof pageDirOverride === 'string' && pageDirOverride.trim() ? resolve(pageDirOverride.trim()) : resolvedPagesDir,
        ...(typeof workspaceRoot === 'string' && workspaceRoot.trim() ? { workspaceRoot: resolve(workspaceRoot.trim()) } : {}),
      });
      if (!ok) {
        clearTimeout(timer);
        pendingRequests.delete(id);
        rejectAck(new Error('broker_disconnected'));
      }
    });
    const fileName = basename(String(filePath ?? ''));
    const url = ack.url || (
      ack.token
        ? `${activeBroker.baseUrl ?? `http://127.0.0.1:${activeBroker.port}`}/p/${ack.token}/${encodeURIComponent(fileName)}`
        : pageLink(
          { port: activeBroker.port, secret: activeBroker.secret, baseUrl: activeBroker.baseUrl },
          'pages',
          fileName,
        )
    );
    return { url, token: ack.token, sessionId, label };
  };

  const waitForReply = ({
    pageId,
    timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
    signal,
    onHeartbeat,
    heartbeatMs = DEFAULT_HEARTBEAT_MS,
  } = {}) => {
    const queued = drainFeedback({ pageId });
    if (queued.length > 0) {
      return Promise.resolve({ status: 'received', items: queued });
    }
    if (signal?.aborted) {
      return Promise.resolve({ status: 'timeout', items: [] });
    }
    return new Promise((resolvePromise, rejectPromise) => {
      let settled = false;
      let timeoutTimer = null;
      let heartbeatTimer = null;

      const cleanup = () => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (signal) signal.removeEventListener('abort', onAbort);
        const pos = waiters.indexOf(waiter);
        if (pos !== -1) waiters.splice(pos, 1);
      };

      const finish = (result) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise(result);
      };

      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(err);
      };

      const onAbort = () => finish({ status: 'timeout', items: [] });
      const waiter = { pageId, resolve: finish, reject: fail };
      waiters.push(waiter);

      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      if (Number.isFinite(timeoutMs) && timeoutMs >= 0) {
        timeoutTimer = setTimeout(() => finish({ status: 'timeout', items: [] }), timeoutMs);
      }
      if (typeof onHeartbeat === 'function' && Number.isFinite(heartbeatMs) && heartbeatMs > 0) {
        heartbeatTimer = setInterval(() => {
          try {
            onHeartbeat();
          } catch {
            // Keep waiting if a heartbeat observer throws.
          }
        }, heartbeatMs);
      }
    });
  };

  const close = () => {
    connectEpoch += 1;
    connectPromise = null;
    failPending(new Error('broker_closed'));
    const active = socket ?? connectingSocket;
    socket = null;
    connectingSocket = null;
    brokerInfo = null;
    if (!active || active.destroyed || active.closed) return Promise.resolve();
    return new Promise((done) => {
      active.once('close', done);
      active.destroy();
    });
  };

  return {
    sessionId,
    label,
    connect: connectSession,
    registerPage,
    waitForReply,
    drainFeedback,
    close,
  };
}
