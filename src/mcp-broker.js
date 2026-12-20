// Shared local HTTP + IPC feedback broker for multi-session MCP clients.
// Hosts one loopback HTTP server (127.0.0.1:0) and one private IPC endpoint (Named Pipe on Windows, Unix socket on POSIX).
// All HTTP security checks, live-reload HTML injection, and SSE watchers are reused from src/serve-core.js.
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer, connect } from 'node:net';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, rmSync, lstatSync, statSync, chmodSync, existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { amHome } from './config.js';
import { ensureHome, checkedTempHome } from './home.js';
import { isDenied, renameOver } from './sys.js';
import { inside } from './page-io.js';
import {
  HOST,
  HEADERS,
  MAX_STATE_BYTES,
  pageToken,
  validFileName,
  tokenMatches,
  hostAllowed,
  reply,
  notFound,
  readJsonBody,
  resolvePage,
  pageVersionForFile,
  withLiveReload,
  liveStreams,
} from './serve-core.js';
import {
  normalizeForCompare,
  samePath,
  normalizePageId,
  pageIdFromFile,
  stateKeyForPage,
  readMcpState,
  writeMcpState,
  mergeState,
} from './mcp-state.js';

const MAX_MESSAGE_BYTES = 128 * 1024;
const MAX_IPC_LINE_BYTES = 1024 * 1024;
const DELIVER_TIMEOUT_MS = 2000;
const LOCK_STALE_MS = 3000;
const READY_TIMEOUT_MS = 3000;
const PROBE_TIMEOUT_MS = 500;
const LOCK_RETRY_MS = 50;
const POSIX_SOCK_MAX_BYTES = 96;
const MESSAGE_KINDS = new Set(['panel', 'batch', 'done']);
const MCP_STATE_KEYS = ['reply', 'remark', 'sent'];

function homeBrokerId(resolvedHome) {
  return createHash('sha256').update(resolvedHome).digest('hex').slice(0, 16);
}

function parseIdleMs(raw) {
  if (raw === undefined || raw === null) return 10000;
  const trimmed = String(raw).trim();
  if (!trimmed) return 10000;
  return Number(trimmed);
}

export function brokerPaths(home, env = process.env, { runtimeDir, platform = process.platform } = {}) {
  const resolvedHome = resolve(home || amHome(env));
  const homeId = homeBrokerId(resolvedHome);
  const resolvedRuntimeDir = runtimeDir ? resolve(runtimeDir) : join(resolvedHome, 'broker');
  const lockDir = join(resolvedRuntimeDir, 'broker.lock');
  const infoFile = join(resolvedRuntimeDir, 'broker.json');
  let ipcPath;
  if (platform === 'win32') {
    ipcPath = `\\\\.\\pipe\\am-mcp-broker-${homeId}`;
  } else {
    const candidate = join(resolvedRuntimeDir, 'broker.sock');
    ipcPath = Buffer.byteLength(candidate, 'utf8') > POSIX_SOCK_MAX_BYTES
      ? join(checkedTempHome({ create: true, env }), `broker-${homeId}.sock`)
      : candidate;
  }
  return { runtimeDir: resolvedRuntimeDir, ipcPath, lockDir, infoFile };
}

export function writableBrokerPaths(home, env = process.env, { mkdir = mkdirSync, tempHome = checkedTempHome, platform = process.platform } = {}) {
  const resolvedHome = resolve(home || amHome(env));
  const primaryRuntimeDir = join(resolvedHome, 'broker');
  try {
    mkdir(primaryRuntimeDir, { recursive: true, mode: 0o700 });
    return { ...brokerPaths(resolvedHome, env, { runtimeDir: primaryRuntimeDir, platform }), fallback: false };
  } catch (err) {
    if (!isDenied(err)) throw err;
    const homeId = homeBrokerId(resolvedHome);
    const fallbackRuntimeDir = join(tempHome({ create: true, env }), `broker-${homeId}`);
    mkdir(fallbackRuntimeDir, { recursive: true, mode: 0o700 });
    return { ...brokerPaths(resolvedHome, env, { runtimeDir: fallbackRuntimeDir, platform }), fallback: true };
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

function writeBrokerInfo(paths, info) {
  mkdirSync(paths.runtimeDir, { recursive: true, mode: 0o700 });
  const tmp = `${paths.infoFile}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(info)}\n`, { mode: 0o600, flag: 'wx' });
    renameOver(tmp, paths.infoFile);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function removeBrokerInfo(paths, secret, port) {
  try {
    const info = JSON.parse(readFileSync(paths.infoFile, 'utf8'));
    if (info.secret === secret && info.port === port) {
      rmSync(paths.infoFile, { force: true });
    }
  } catch {
    // Already removed or replaced by a newer broker.
  }
}

function isOpaqueRequest(req) {
  const { origin, 'sec-fetch-dest': dest } = req.headers;
  return (origin === undefined || origin === 'null') && (dest === undefined || dest === 'empty');
}

function corsHeaders(allow) {
  return {
    'Access-Control-Allow-Origin': 'null',
    'Access-Control-Allow-Methods': allow,
    'Access-Control-Allow-Headers': 'content-type',
    'Access-Control-Max-Age': '600',
  };
}

function replyJson(req, res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    ...HEADERS,
    ...extraHeaders,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function parseRoute(url) {
  const parts = String(url ?? '').split(/[?#]/)[0].split('/');
  if (parts.length !== 4 || parts[0] !== '') return null;
  const [, prefix, token, rawFile] = parts;
  if (!token) return null;
  let file;
  try {
    file = decodeURIComponent(rawFile);
  } catch {
    return null;
  }
  if (!validFileName(file)) return null;
  return { prefix, token, file };
}

function restorableMcpState(record, version) {
  if (!record || version === null) return undefined;
  if (record.version !== undefined && record.version !== version) return undefined;
  const state = {};
  for (const key of MCP_STATE_KEYS) {
    if (record[key] !== undefined) state[key] = record[key];
  }
  return Object.keys(state).length ? state : undefined;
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
          // Keep the broker alive if an IPC handler throws synchronously.
        }
      }
    }
  });
}

function probeBroker(paths, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolveProbe) => {
    let settled = false;
    const socket = connect(paths.ipcPath);
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolveProbe(result);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    attachLineReader(socket, (msg) => {
      if (msg.type === 'hello_ok' && Number.isInteger(msg.port) && typeof msg.secret === 'string') {
        finish({ port: msg.port, secret: msg.secret, ipcPath: msg.ipcPath || paths.ipcPath });
      }
    });
    socket.once('error', () => finish(null));
    socket.once('close', () => finish(null));
    socket.once('connect', () => {
      if (!sendIpcJson(socket, { type: 'hello' })) finish(null);
    });
  });
}

async function preparePosixSocket(paths) {
  if (process.platform === 'win32' || !existsSync(paths.ipcPath)) return;
  const alive = await probeBroker(paths, 200);
  if (alive) throw new Error(`Broker is already running on ${paths.ipcPath}`);
  rmSync(paths.ipcPath, { force: true });
}

function isDirectPageFile(pagesDir, filePath, fileName) {
  return inside(pagesDir, filePath) && !relative(pagesDir, filePath).includes(sep) && basename(filePath) === fileName;
}

function validPathKind(targetPath, kind, { requireExist = false } = {}) {
  const info = lstatSync(targetPath, { throwIfNoEntry: false });
  if (!info) return !requireExist;
  if (info.isSymbolicLink()) return false;
  return kind === 'dir' ? info.isDirectory() : info.isFile();
}

function validBrokerTargetPaths({ pagesDir, filePath, workspaceRoot, requireExist = false }) {
  if (!validPathKind(pagesDir, 'dir', { requireExist })) return false;
  if (filePath && !validPathKind(filePath, 'file', { requireExist })) return false;
  if (workspaceRoot && !validPathKind(workspaceRoot, 'dir', { requireExist })) return false;
  const parentDir = dirname(pagesDir);
  if (basename(parentDir) === '.answer-me-with-html') {
    if (!validPathKind(parentDir, 'dir', { requireExist })) return false;
    if (!workspaceRoot && !validPathKind(dirname(parentDir), 'dir', { requireExist })) return false;
  }
  return true;
}

function validateDeliverPayload(body) {
  if (typeof body.targetSessionId !== 'string' || !body.targetSessionId.trim()) return false;
  if (typeof body.messageId !== 'string' || !body.messageId.trim()) return false;
  if (!MESSAGE_KINDS.has(body.kind)) return false;
  if (body.kind !== 'done' && typeof body.markdown !== 'string') return false;
  if (body.panelId !== undefined && body.panelId !== null && typeof body.panelId !== 'string') return false;
  return true;
}

export async function startBroker({
  home,
  env = process.env,
  idleMs = parseIdleMs(env.AM_BROKER_IDLE_MS),
  onClose,
} = {}) {
  const resolvedHome = resolve(home || amHome(env));
  const stateEnv = { ...env, AM_HOME: resolvedHome };
  const paths = writableBrokerPaths(resolvedHome, stateEnv);
  if (!paths.fallback) {
    try {
      ensureHome(resolvedHome);
    } catch (err) {
      if (!isDenied(err)) throw err;
    }
  }
  await preparePosixSocket(paths);

  const secret = randomBytes(32).toString('hex');
  const sessions = new Map(); // sessionId -> SessionRecord
  const pages = new Map(); // token -> PageRecord
  const pendingAcks = new Map(); // deliverId -> { sessionId, timer, resolve, reject }
  const watchers = new Map(); // pagesDir -> liveStreams
  const targetStreams = new Set(); // { res, originSessionId }
  const sseClients = new Set(); // res (both /e/ and /te/)
  const ipcSockets = new Set();
  let port = 0;
  let idleTimer = null;
  let inFlightHttp = 0;
  let closing = false;
  let closedPromise = null;
  let infoWritten = false;
  let ipcBound = false;

  const listActiveSessions = () => {
    const counts = new Map();
    for (const s of sessions.values()) {
      counts.set(s.label, (counts.get(s.label) ?? 0) + 1);
    }
    return [...sessions.values()].map((s) => {
      const suffix = Number.isInteger(s.pid) ? ` (${s.pid})` : ` (${s.sessionId.slice(0, 6)})`;
      return {
        sessionId: s.sessionId,
        clientName: s.clientName,
        harness: s.harness,
        label: counts.get(s.label) > 1 ? `${s.label}${suffix}` : s.label,
        cwd: s.cwd,
        pid: s.pid,
        startedAt: s.startedAt,
      };
    });
  };

  const emitTargets = (entry, active = listActiveSessions()) => {
    if (entry.res.writableEnded || entry.res.destroyed) return;
    const payload = JSON.stringify({ originSessionId: entry.originSessionId, sessions: active });
    entry.res.write(`event: targets\ndata: ${payload}\n\n`);
  };

  const broadcastTargets = () => {
    const active = listActiveSessions();
    for (const entry of targetStreams) emitTargets(entry, active);
  };

  const cancelIdle = () => {
    if (!idleTimer) return;
    clearTimeout(idleTimer);
    idleTimer = null;
  };

  const scheduleIdleIfNeeded = () => {
    if (closing || !Number.isFinite(idleMs) || idleMs < 0) return;
    if (sessions.size > 0 || sseClients.size > 0 || inFlightHttp > 0) return;
    cancelIdle();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (sessions.size === 0 && sseClients.size === 0 && inFlightHttp === 0) void close();
    }, idleMs);
  };

  const rejectSessionAcks = (sessionId, reason) => {
    for (const [deliverId, pending] of pendingAcks) {
      if (pending.sessionId !== sessionId) continue;
      clearTimeout(pending.timer);
      pendingAcks.delete(deliverId);
      pending.reject(new Error(reason));
    }
  };

  const dropSession = (sessionId, socket) => {
    const current = sessions.get(sessionId);
    if (!current || current.socket !== socket) return false;
    sessions.delete(sessionId);
    rejectSessionAcks(sessionId, 'session_offline');
    return true;
  };

  const getWatcher = (pagesDir) => {
    const key = normalizeForCompare(pagesDir);
    let live = watchers.get(key);
    if (!live) {
      live = liveStreams(resolvedHome, pagesDir);
      watchers.set(key, live);
    }
    return live;
  };

  const deliverToSession = (session, payload) => new Promise((resolveAck, rejectAck) => {
    const timer = setTimeout(() => {
      pendingAcks.delete(payload.id);
      rejectAck(new Error('ack_timeout'));
    }, DELIVER_TIMEOUT_MS);
    pendingAcks.set(payload.id, { sessionId: session.sessionId, timer, resolve: resolveAck, reject: rejectAck });
    if (!sendIpcJson(session.socket, payload)) {
      clearTimeout(timer);
      pendingAcks.delete(payload.id);
      rejectAck(new Error('session_offline'));
    }
  });

  const handleRegister = (socket, boundSessionIds, msg) => {
    if (typeof msg.sessionId !== 'string' || !msg.sessionId.trim()) return;
    const { sessionId } = msg;
    const previous = sessions.get(sessionId);
    if (previous && previous.socket !== socket) {
      rejectSessionAcks(sessionId, 'session_offline');
    }
    const pagesDir = (typeof msg.pagesDir === 'string' && msg.pagesDir.trim())
      ? resolve(msg.pagesDir)
      : join(resolvedHome, 'pages');
    sessions.set(sessionId, {
      sessionId,
      clientName: typeof msg.clientName === 'string' ? msg.clientName : '',
      harness: typeof msg.harness === 'string' ? msg.harness : '',
      label: typeof msg.label === 'string' && msg.label.trim() ? msg.label : sessionId,
      cwd: typeof msg.cwd === 'string' ? msg.cwd : '',
      pid: Number.isInteger(msg.pid) && msg.pid > 0 ? msg.pid : null,
      pagesDir,
      startedAt: Date.now(),
      socket,
    });
    boundSessionIds.add(sessionId);
    cancelIdle();
    sendIpcJson(socket, {
      type: 'registered',
      sessionId,
      port,
      baseUrl: `http://${HOST}:${port}`,
    });
    broadcastTargets();
  };

  const handleRegisterPage = (socket, msg) => {
    const normalizedId = normalizePageId(msg.pageId);
    if (
      !normalizedId
      || typeof msg.filePath !== 'string'
      || !msg.filePath.trim()
      || (msg.pagesDir !== undefined && typeof msg.pagesDir !== 'string')
      || (msg.workspaceRoot !== undefined && msg.workspaceRoot !== null && typeof msg.workspaceRoot !== 'string')
    ) {
      sendIpcJson(socket, { type: 'error', id: msg.id ?? null, error: 'invalid_page' });
      return;
    }
    const fileName = basename(msg.filePath);
    if (!validFileName(fileName)) {
      sendIpcJson(socket, { type: 'error', id: msg.id ?? null, error: 'invalid_page' });
      return;
    }
    const rawPagesDir = (typeof msg.pagesDir === 'string' && msg.pagesDir.trim())
      ? msg.pagesDir
      : (sessions.get(msg.sessionId)?.pagesDir ?? join(resolvedHome, 'pages'));
    const resolvedPagesDir = resolve(rawPagesDir);
    const resolvedFilePath = resolve(msg.filePath);
    const workspaceRoot = (typeof msg.workspaceRoot === 'string' && msg.workspaceRoot.trim())
      ? resolve(msg.workspaceRoot)
      : null;
    if (
      !isDirectPageFile(resolvedPagesDir, resolvedFilePath, fileName)
      || !validBrokerTargetPaths({
        pagesDir: resolvedPagesDir,
        filePath: resolvedFilePath,
        workspaceRoot,
        requireExist: false,
      })
    ) {
      sendIpcJson(socket, { type: 'error', id: msg.id ?? null, error: 'invalid_page' });
      return;
    }

    const isWorkspace = Boolean(workspaceRoot) || normalizedId.includes('/');
    const isDefaultPagesDir = samePath(resolvedPagesDir, join(resolvedHome, 'pages'));
    let tokenScope;
    if (isDefaultPagesDir && !isWorkspace) {
      tokenScope = 'pages';
    } else {
      const dirHash = createHash('sha256').update(normalizeForCompare(resolvedPagesDir)).digest('hex').slice(0, 12);
      tokenScope = isWorkspace ? `pages:ws:${dirHash}` : `pages:${dirHash}`;
    }

    const token = pageToken(secret, tokenScope, fileName);
    const stateKey = stateKeyForPage(normalizedId, resolvedFilePath, { workspace: isWorkspace });
    const originSession = msg.sessionId ? sessions.get(msg.sessionId) : null;
    pages.set(token, {
      pageId: normalizedId,
      fileName,
      filePath: resolvedFilePath,
      pagesDir: resolvedPagesDir,
      workspaceRoot,
      isWorkspace,
      tokenScope,
      stateKey,
      originSessionId: msg.sessionId ?? null,
      originLabel: originSession?.label ?? msg.sessionId ?? null,
    });
    sendIpcJson(socket, {
      type: 'page_registered',
      id: msg.id,
      token,
      url: `http://${HOST}:${port}/p/${token}/${encodeURIComponent(fileName)}`,
    });
  };

  const handleAck = (boundSessionIds, msg) => {
    const pending = pendingAcks.get(msg.id);
    if (!pending || !boundSessionIds.has(pending.sessionId)) return;
    clearTimeout(pending.timer);
    pendingAcks.delete(msg.id);
    pending.resolve({ ok: Boolean(msg.ok), status: msg.status, error: msg.error });
  };

  const handleIpcMessage = (socket, boundSessionIds, msg) => {
    switch (msg.type) {
      case 'hello':
        sendIpcJson(socket, { type: 'hello_ok', port, secret, ipcPath: paths.ipcPath });
        break;
      case 'register':
        handleRegister(socket, boundSessionIds, msg);
        break;
      case 'register_page':
        handleRegisterPage(socket, msg);
        break;
      case 'ack':
        handleAck(boundSessionIds, msg);
        break;
      default:
        break;
    }
  };

  const ipcServer = createNetServer((socket) => {
    const boundSessionIds = new Set();
    let cleaned = false;
    ipcSockets.add(socket);
    attachLineReader(socket, (msg) => handleIpcMessage(socket, boundSessionIds, msg));
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      ipcSockets.delete(socket);
      let changed = false;
      for (const sessionId of boundSessionIds) {
        if (dropSession(sessionId, socket)) changed = true;
      }
      boundSessionIds.clear();
      if (changed) broadcastTargets();
      scheduleIdleIfNeeded();
    };
    socket.on('error', cleanup);
    socket.on('close', cleanup);
  });

  const verifiedPageRecord = (token, file) => {
    const pageRecord = pages.get(token);
    if (!pageRecord || pageRecord.fileName !== file) return null;
    if (!tokenMatches(secret, pageRecord.tokenScope, file, token)) return null;
    return pageRecord;
  };

  const resolveBrokerPage = async (pageRecord, file) => {
    if (!validBrokerTargetPaths({
      pagesDir: pageRecord.pagesDir,
      workspaceRoot: pageRecord.workspaceRoot,
      requireExist: true,
    })) {
      return null;
    }
    return resolvePage(resolvedHome, 'pages', file, pageRecord.pagesDir);
  };

  const handlePageRoute = async (req, res, token, file, pageRecord) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      return reply(req, res, 405, 'text/plain; charset=utf-8', 'Method not allowed\n');
    }
    const dest = req.headers['sec-fetch-dest'];
    if (dest !== undefined && dest !== 'document') return notFound(req, res);
    const real = await resolveBrokerPage(pageRecord, file);
    if (!real) return notFound(req, res);
    const html = await readFile(real, 'utf8');
    const version = await pageVersionForFile(real);
    const pageId = normalizePageId(pageRecord.pageId);
    const state = pageId
      ? restorableMcpState(
        readMcpState(pageId, stateEnv, { filePath: pageRecord.filePath, workspace: pageRecord.isWorkspace }),
        version,
      )
      : undefined;
    const encoded = encodeURIComponent(file);
    const brokerDescriptor = {
      submit: `/m/${token}/${encoded}`,
      targets: `/t/${token}/${encoded}`,
      targetEvents: `/te/${token}/${encoded}`,
      originSessionId: pageRecord.originSessionId,
      originLabel: pageRecord.originLabel,
      pageId: pageRecord.pageId,
    };
    const body = withLiveReload(
      html,
      `/e/${token}/${encoded}`,
      { save: `/r/${token}/${encoded}`, state },
      brokerDescriptor,
    );
    return reply(req, res, 200, 'text/html; charset=utf-8', body);
  };

  const handleLiveEventRoute = async (req, res, pageRecord, file) => {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return reply(req, res, 405, 'text/plain; charset=utf-8', 'Method not allowed\n');
    }
    if (!isOpaqueRequest(req)) return notFound(req, res);
    if (!(await resolveBrokerPage(pageRecord, file))) return notFound(req, res);
    sseClients.add(res);
    cancelIdle();
    res.on('close', () => {
      sseClients.delete(res);
      scheduleIdleIfNeeded();
    });
    const live = getWatcher(pageRecord.pagesDir);
    await live.open(file, res, {
      ...HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Access-Control-Allow-Origin': 'null',
    });
    if (res.destroyed) {
      sseClients.delete(res);
      scheduleIdleIfNeeded();
    }
  };

  const handleSaveStateRoute = async (req, res, token, file) => {
    const allow = 'PUT, OPTIONS';
    const cors = corsHeaders(allow);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...HEADERS, ...cors, Allow: allow });
      return res.end();
    }
    if (req.method !== 'PUT') {
      res.setHeader('Allow', allow);
      return reply(req, res, 405, 'text/plain; charset=utf-8', 'Method not allowed\n');
    }
    const pageRecord = verifiedPageRecord(token, file);
    if (!isOpaqueRequest(req) || !pageRecord) return notFound(req, res);
    const pageId = normalizePageId(pageRecord.pageId);
    const real = pageId ? await resolveBrokerPage(pageRecord, file) : null;
    const version = real ? await pageVersionForFile(real) : null;
    if (!real || version === null) return notFound(req, res);
    const patch = await readJsonBody(req, res, MAX_STATE_BYTES);
    if (!patch) return;
    const part = {};
    for (const key of MCP_STATE_KEYS) {
      if (Object.hasOwn(patch, key)) part[key] = patch[key];
    }
    if (!Object.keys(part).length) return reply(req, res, 400, 'text/plain; charset=utf-8', 'Nothing to save\n');
    const stateOpts = { filePath: pageRecord.filePath, workspace: pageRecord.isWorkspace };
    const prev = readMcpState(pageId, stateEnv, stateOpts);
    const base = prev && (prev.version === undefined || prev.version === version) ? prev : {};
    const next = { ...mergeState(base, part), version, file };
    if (Buffer.byteLength(JSON.stringify(next), 'utf8') > MAX_STATE_BYTES) {
      return reply(req, res, 413, 'text/plain; charset=utf-8', 'State too large\n');
    }
    try {
      const saved = writeMcpState(pageId, next, stateEnv, stateOpts);
      if (saved?.error) return reply(req, res, 413, 'text/plain; charset=utf-8', `${saved.error}\n`);
    } catch {
      return reply(req, res, 500, 'text/plain; charset=utf-8', 'Cannot save the state\n');
    }
    res.writeHead(204, { ...HEADERS, ...cors });
    return res.end();
  };

  const handleTargetsRoute = (req, res, pageRecord) => {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return reply(req, res, 405, 'text/plain; charset=utf-8', 'Method not allowed\n');
    }
    if (!isOpaqueRequest(req)) return notFound(req, res);
    return replyJson(
      req,
      res,
      200,
      { originSessionId: pageRecord.originSessionId ?? null, sessions: listActiveSessions() },
      { 'Access-Control-Allow-Origin': 'null' },
    );
  };

  const handleTargetEventsRoute = (req, res, pageRecord) => {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return reply(req, res, 405, 'text/plain; charset=utf-8', 'Method not allowed\n');
    }
    if (!isOpaqueRequest(req)) return notFound(req, res);
    const entry = { res, originSessionId: pageRecord.originSessionId ?? null };
    sseClients.add(res);
    targetStreams.add(entry);
    cancelIdle();
    res.on('close', () => {
      targetStreams.delete(entry);
      sseClients.delete(res);
      scheduleIdleIfNeeded();
    });
    res.writeHead(200, {
      ...HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Access-Control-Allow-Origin': 'null',
    });
    emitTargets(entry);
  };

  const handleMessageRoute = async (req, res, token, file) => {
    const allow = 'POST, OPTIONS';
    const cors = corsHeaders(allow);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...HEADERS, ...cors, Allow: allow });
      return res.end();
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', allow);
      return reply(req, res, 405, 'text/plain; charset=utf-8', 'Method not allowed\n');
    }
    const pageRecord = verifiedPageRecord(token, file);
    if (!isOpaqueRequest(req) || !pageRecord) return notFound(req, res);
    const body = await readJsonBody(req, res, MAX_MESSAGE_BYTES);
    if (!body) return;
    if (!validateDeliverPayload(body)) {
      return replyJson(req, res, 400, { ok: false, error: 'invalid_message' }, cors);
    }
    const targetSession = sessions.get(body.targetSessionId);
    if (!targetSession || targetSession.socket.destroyed || !targetSession.socket.writable) {
      return replyJson(req, res, 409, { ok: false, error: 'session_offline', sessions: listActiveSessions() }, cors);
    }
    const deliverPayload = {
      type: 'deliver',
      id: randomBytes(12).toString('base64url'),
      pageId: pageRecord.pageId ?? pageIdFromFile(file),
      fileName: file,
      messageId: body.messageId,
      kind: body.kind,
      panelId: body.panelId ?? null,
      markdown: body.kind === 'done' ? (typeof body.markdown === 'string' ? body.markdown : '') : body.markdown,
      fromOrigin: Boolean(pageRecord.originSessionId === body.targetSessionId),
    };
    try {
      const ack = await deliverToSession(targetSession, deliverPayload);
      if (!ack.ok) {
        return replyJson(req, res, 502, {
          ok: false,
          sessionId: body.targetSessionId,
          label: targetSession.label,
          status: ack.status,
          error: ack.error ?? 'delivery_rejected',
        }, cors);
      }
      return replyJson(req, res, 200, {
        ok: true,
        sessionId: body.targetSessionId,
        label: targetSession.label,
        status: ack.status,
      }, cors);
    } catch (err) {
      if (err.message === 'broker_closed') {
        return replyJson(req, res, 503, {
          ok: false,
          error: 'broker_closed',
          sessions: listActiveSessions(),
        }, { ...cors, Connection: 'close' });
      }
      const offline = err.message === 'session_offline';
      return replyJson(req, res, offline ? 409 : 504, {
        ok: false,
        error: offline ? 'session_offline' : 'ack_timeout',
        sessions: listActiveSessions(),
      }, cors);
    }
  };

  const httpServer = createHttpServer(async (req, res) => {
    inFlightHttp += 1;
    cancelIdle();
    let released = false;
    res.once('close', () => {
      if (released) return;
      released = true;
      inFlightHttp -= 1;
      scheduleIdleIfNeeded();
    });
    try {
      if (!hostAllowed(req.headers.host)) return notFound(req, res);
      const route = parseRoute(req.url);
      if (!route) return notFound(req, res);
      const { prefix, token, file } = route;
      if (prefix === 'r') return await handleSaveStateRoute(req, res, token, file);
      if (prefix === 'm') return await handleMessageRoute(req, res, token, file);
      const pageRecord = verifiedPageRecord(token, file);
      if (!pageRecord) return notFound(req, res);
      if (prefix === 'p') return await handlePageRoute(req, res, token, file, pageRecord);
      if (prefix === 'e') return await handleLiveEventRoute(req, res, pageRecord, file);
      if (prefix === 't') return handleTargetsRoute(req, res, pageRecord);
      if (prefix === 'te') return handleTargetEventsRoute(req, res, pageRecord);
      return notFound(req, res);
    } catch {
      if (!res.headersSent) return notFound(req, res);
      return res.end();
    }
  });

  const close = () => {
    closedPromise ??= new Promise((done) => {
      closing = true;
      cancelIdle();
      const hadPendingAcks = pendingAcks.size > 0;
      for (const [, pending] of pendingAcks) {
        clearTimeout(pending.timer);
        pending.reject(new Error('broker_closed'));
      }
      pendingAcks.clear();
      for (const res of sseClients) {
        if (!res.writableEnded) res.end();
      }
      sseClients.clear();
      targetStreams.clear();
      for (const live of watchers.values()) live.close();
      watchers.clear();
      for (const socket of ipcSockets) socket.destroy();
      ipcSockets.clear();
      if (infoWritten) removeBrokerInfo(paths, secret, port);
      let forceCloseTimer = null;
      const finish = () => {
        if (forceCloseTimer) clearTimeout(forceCloseTimer);
        if (process.platform !== 'win32' && ipcBound) {
          rmSync(paths.ipcPath, { force: true });
        }
        onClose?.();
        done();
      };
      let pendingServers = 2;
      const onServerClosed = () => {
        pendingServers -= 1;
        if (pendingServers === 0) finish();
      };
      ipcServer.close(onServerClosed);
      httpServer.close(onServerClosed);
      if (hadPendingAcks) {
        httpServer.closeIdleConnections?.();
        forceCloseTimer = setTimeout(() => httpServer.closeAllConnections(), 50);
        forceCloseTimer.unref?.();
      } else {
        httpServer.closeAllConnections();
      }
    });
    return closedPromise;
  };

  try {
    await new Promise((done, fail) => {
      httpServer.once('error', fail);
      httpServer.listen(0, HOST, done);
    });
    port = httpServer.address().port;
    await new Promise((done, fail) => {
      ipcServer.once('error', fail);
      ipcServer.listen(paths.ipcPath, done);
    });
    ipcBound = true;
    if (process.platform !== 'win32') chmodSync(paths.ipcPath, 0o600);
    writeBrokerInfo(paths, { pid: process.pid, port, secret, ipcPath: paths.ipcPath, startedAt: Date.now() });
    infoWritten = true;
    scheduleIdleIfNeeded();
  } catch (err) {
    await close();
    throw err;
  }

  return { port, secret, ipcPath: paths.ipcPath, close };
}

function isLockStale(lockDir) {
  const ownerFile = join(lockDir, 'owner.json');
  try {
    const owner = JSON.parse(readFileSync(ownerFile, 'utf8'));
    if (!isPidAlive(owner.pid)) return true;
    return !Number.isFinite(owner.createdAt) || Date.now() - owner.createdAt > LOCK_STALE_MS;
  } catch {
    try {
      return Date.now() - statSync(lockDir).mtimeMs > LOCK_STALE_MS;
    } catch {
      return true;
    }
  }
}

async function acquireLockOrProbe(paths, deadlineMs) {
  mkdirSync(paths.runtimeDir, { recursive: true, mode: 0o700 });
  while (Date.now() < deadlineMs) {
    try {
      mkdirSync(paths.lockDir, { mode: 0o700 });
      try {
        writeFileSync(
          join(paths.lockDir, 'owner.json'),
          JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
          { mode: 0o600, flag: 'wx' },
        );
      } catch (writeErr) {
        rmSync(paths.lockDir, { recursive: true, force: true });
        throw writeErr;
      }
      return { locked: true, broker: null };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      const live = await probeBroker(paths);
      if (live) return { locked: false, broker: live };
      if (isLockStale(paths.lockDir)) {
        rmSync(paths.lockDir, { recursive: true, force: true });
        continue;
      }
      await sleep(LOCK_RETRY_MS);
    }
  }
  throw new Error(`Timed out waiting for broker lock at ${paths.lockDir}`);
}

function spawnBrokerProcess(scriptPath, resolvedHome, env) {
  const resolvedScript = resolve(scriptPath);
  const neutralCwd = process.platform === 'win32' ? (process.env.SystemRoot || 'C:\\') : '/';
  return new Promise((resolveReady, rejectReady) => {
    const child = spawn(process.execPath, [resolvedScript, '--broker', '--home', resolvedHome], {
      cwd: neutralCwd,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    let stdoutBuf = '';
    let stderrBuf = '';
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.removeListener('data', onStdout);
      child.stderr?.removeListener('data', onStderr);
      child.removeListener('error', onError);
      child.removeListener('exit', onExit);
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (child.exitCode === null) {
        try { child.kill(); } catch { /* Already exited. */ }
      }
      rejectReady(err);
    };

    const onStdout = (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const nl = stdoutBuf.indexOf('\n');
      if (nl === -1) return;
      const line = stdoutBuf.slice(0, nl).trim();
      let ready;
      try {
        ready = JSON.parse(line);
      } catch {
        fail(new Error(`Invalid broker readiness output: ${line}`));
        return;
      }
      if (!ready || !Number.isInteger(ready.port) || typeof ready.secret !== 'string' || typeof ready.ipcPath !== 'string') {
        fail(new Error(`Incomplete broker readiness payload: ${line}`));
        return;
      }
      settled = true;
      cleanup();
      resolveReady({ port: ready.port, secret: ready.secret, ipcPath: ready.ipcPath });
    };

    const onStderr = (chunk) => {
      stderrBuf += chunk.toString('utf8');
    };

    const onError = (err) => fail(err);
    const onExit = (code) => {
      const detail = stderrBuf.trim();
      fail(new Error(`Broker exited before becoming ready (code ${code})${detail ? `: ${detail}` : ''}`));
    };

    const timer = setTimeout(() => {
      const detail = stderrBuf.trim();
      fail(new Error(`Timed out waiting for broker readiness${detail ? `: ${detail}` : ''}`));
    }, READY_TIMEOUT_MS);

    child.stdout.on('data', onStdout);
    child.stderr.on('data', onStderr);
    child.once('error', onError);
    child.once('exit', onExit);
  });
}

export async function ensureBroker({ home, env = process.env, scriptPath } = {}) {
  if (!scriptPath) throw new Error('ensureBroker requires scriptPath');
  const resolvedHome = resolve(home || amHome(env));
  const stateEnv = { ...env, AM_HOME: resolvedHome };
  const paths = writableBrokerPaths(resolvedHome, stateEnv);
  const existing = await probeBroker(paths);
  if (existing) return existing;

  const { locked, broker } = await acquireLockOrProbe(paths, Date.now() + READY_TIMEOUT_MS);
  if (!locked) return broker;
  try {
    const again = await probeBroker(paths);
    if (again) return again;
    return await spawnBrokerProcess(scriptPath, resolvedHome, env);
  } finally {
    rmSync(paths.lockDir, { recursive: true, force: true });
  }
}

function parseHomeArg(argv, env) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--home' && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith('--home=')) return argv[i].slice('--home='.length);
  }
  return amHome(env);
}

export async function runBrokerCli(argv, { env = process.env } = {}) {
  const home = parseHomeArg(argv, env);
  let resolveDone;
  const done = new Promise((res) => { resolveDone = res; });
  const broker = await startBroker({ home, env, onClose: () => resolveDone() });
  const stop = () => { void broker.close(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  process.stdout.write(`${JSON.stringify({ port: broker.port, secret: broker.secret, ipcPath: broker.ipcPath })}\n`);
  await done;
  process.removeListener('SIGINT', stop);
  process.removeListener('SIGTERM', stop);
}
