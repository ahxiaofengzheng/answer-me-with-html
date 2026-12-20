// am serve: a foreground HTTP server on 127.0.0.1 that serves rendered pages through per-page capability links.
// Every start makes a new secret and writes it to serve.json (mode 0600, removed on exit). A link is /p/<token>/<file> (pages) or
// /v/<token>/<file> (videos), with token = HMAC-SHA256(secret, "<dir>/<file>"). The server keeps no list of links, a link reveals
// nothing about other pages, and a restart (new secret) revokes every old link. Only .html files directly inside pages/ and videos/ are served.
// A served page also gets a script (src/runtime/live.js) that listens on /e/<token>/<file>, with the page's own token: the stream says
// only that the page file changed, and the page reloads.

import { createServer } from 'node:http';
import { connect, isIP } from 'node:net';
import { spawnSync } from 'node:child_process';
import { networkInterfaces, uptime } from 'node:os';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, rmSync, lstatSync, existsSync, openSync, fstatSync, closeSync, linkSync, constants as fsConstants } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve, dirname, basename } from 'node:path';
import { ensureHome } from './home.js';
import { withoutUpdateNotice } from './render.js';
import {
  resolveWorkspaceRoot,
  workspaceKey,
  workspaceForKey,
  workspaceRootFromPagePath,
  isExcludedWorkspaceRoot,
} from './workspaces.js';
import {
  HOST,
  SANDBOX,
  HEADERS,
  LOOPBACK_HOST,
  MAX_STATE_BYTES,
  STATE_KEYS,
  WORKSPACE_PAGE_PREFIX,
  WORKSPACE_EVENTS_PREFIX,
  WORKSPACE_SAVE_PREFIX,
  wsTokenScope,
  validWsKey,
  validSegment,
  pageToken,
  pageLink,
  eventLink,
  workspacePageLink,
  workspaceEventLink,
  validFileName,
  tokenMatches,
  hostAllowed,
  reply,
  notFound,
  readJsonBody,
  resolvePage,
  resolveWorkspacePage,
  pageVersion,
  pageVersionForFile,
  readServeState,
  writeServeState,
  restorable,
  withLiveReload,
  liveStreams,
} from './serve-core.js';

export {
  SANDBOX,
  MAX_STATE_BYTES,
  pageToken,
  pageLink,
  eventLink,
  validFileName,
  withLiveReload,
  WORKSPACE_PAGE_PREFIX,
  WORKSPACE_EVENTS_PREFIX,
  WORKSPACE_SAVE_PREFIX,
  wsTokenScope,
  validWsKey,
  validSegment,
  workspacePageLink,
  workspaceEventLink,
  resolveWorkspacePage,
};

export const DEFAULT_PORT = 8765;
const LAN_BIND = '0.0.0.0';
const PREFIX = Object.freeze({ p: 'pages', v: 'videos' });
// The event stream of a page in pages/: /e/<token>/<file>, where token is the token of the page link.
const EVENTS = 'e';
// The reply state of a page in pages/: /r/<token>/<file>, PUT to save, OPTIONS for the preflight.
const SAVE = 'r';
const samePath = (a, b) => (process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b));

// Which private range an address is in, most likely a person's own LAN first. Docker's bridge (172.17.0.1) sits in
// 172.16/12, so it ranks behind a 192.168/16 or 10/8 address.
function lanRank(address) {
  const [a, b] = address.split('.').map(Number);
  if (a === 192 && b === 168) return 0;
  if (a === 10) return 1;
  if (a === 172 && b >= 16 && b <= 31) return 2;
  return 3;
}

// Octet-by-octet comparison: a plain string sort would put 10.0.0.9 after 10.0.0.10.
const compareOctets = (x, y) => {
  const [p, q] = [x, y].map((address) => address.split('.').map(Number));
  const i = p.findIndex((n, k) => n !== q[k]);
  return i === -1 ? 0 : p[i] - q[i];
};

// IPv4 LAN addresses only: IPv6 is not enabled by the IPv4-only 0.0.0.0 listener.
// Ordered by range (192.168, 10, 172.16/12, others), then numerically: the first one becomes the printed link origin,
// and the startup message also lists every candidate.
export function lanIPv4Addresses(interfaces = networkInterfaces()) {
  return [...new Set(Object.values(interfaces).flatMap((entries) => entries ?? [])
    .filter(({ address, family, internal }) => (family === 'IPv4' || family === 4)
      && !internal && isIP(address) === 4 && address !== LAN_BIND
      && !address.startsWith('127.') && !address.startsWith('169.254.'))
    .map(({ address }) => address))].sort((x, y) => lanRank(x) - lanRank(y) || compareOctets(x, y));
}

// A public URL is a pure HTTP(S) origin. Credentials, paths, queries, fragments and
// exotic schemes would make printed capability links misleading or unsafe.
export function publicUrlOrigin(input) {
  const error = () => new ServeError('--public-url must be an http:// or https:// origin without a path, credentials, query or fragment');
  if (typeof input !== 'string' || !/^https?:\/\/[^\s/?#]+\/?$/i.test(input)) throw error();
  let url;
  try { url = new URL(input); } catch { throw error(); }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash
    || !url.hostname || url.hostname === LAN_BIND) throw error();
  return url.origin;
}

// The Tailscale CLI: on PATH, or the macOS app's bundled binary. TAILSCALE_BE_CLI keeps the app binary from starting its GUI.
const TAILSCALE_APP = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';

// run is a test seam: it takes the command and returns what spawnSync returns.
export function readTailscaleStatus(run = (cmd) => spawnSync(cmd, ['status', '--json'], { encoding: 'utf8', timeout: 5000, env: { ...process.env, TAILSCALE_BE_CLI: '1' } })) {
  let result = run('tailscale');
  if (result.error?.code === 'ENOENT' && process.platform === 'darwin' && existsSync(TAILSCALE_APP)) result = run(TAILSCALE_APP);
  if (result.error?.code === 'ENOENT') {
    throw new ServeError('--tailscale needs the tailscale CLI: install Tailscale (https://tailscale.com/download) and make sure `tailscale` is on PATH');
  }
  if (result.error || result.status !== 0) {
    const why = result.error?.message ?? (result.stderr || '').trim().split('\n')[0] ?? '';
    throw new ServeError(`tailscale status failed${why ? `: ${why}` : ''}`);
  }
  try { return JSON.parse(result.stdout); } catch { throw new ServeError('Cannot parse the output of tailscale status --json'); }
}

// This machine's tailnet address and the host name that links use: the MagicDNS name when it is on, else the address.
export function tailscaleTarget(status) {
  const state = status?.BackendState;
  if (state !== 'Running') {
    throw new ServeError(`Tailscale is not running (state: ${state ?? 'unknown'}); run \`tailscale up\` first`);
  }
  const address = (status.Self?.TailscaleIPs ?? []).find((ip) => isIP(ip) === 4);
  if (!address) throw new ServeError('This machine has no Tailscale IPv4 address; check `tailscale status`');
  const dns = typeof status.Self?.DNSName === 'string' ? status.Self.DNSName.replace(/\.$/, '') : '';
  return { address, host: status.CurrentTailnet?.MagicDNSEnabled === true && dns ? dns : address };
}

export class ServeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ServeError';
  }
}

const SECRET_PATTERN = /^[0-9a-f]{64}$/;

// A persisted capability secret is deliberately a plain, private regular file. On POSIX,
// reject any group/other permission bits before reading it; invalid files are never replaced.
function loadSecret(secretFile) {
  if (secretFile === undefined) return randomBytes(32).toString('hex');
  try {
    // Windows has no O_NOFOLLOW flag. Check the path before opening there so a link cannot be accepted as a secret file.
    if (fsConstants.O_NOFOLLOW === undefined && lstatSync(secretFile).isSymbolicLink()) {
      throw new ServeError('--secret-file must not be a symbolic link');
    }
    const flags = fsConstants.O_RDONLY
      | (fsConstants.O_NOFOLLOW ?? 0)
      | (fsConstants.O_NONBLOCK ?? 0);
    const fd = openSync(secretFile, flags);
    try {
      const mode = fstatSync(fd);
      if (!mode.isFile()) throw new ServeError('--secret-file must be a regular file');
      if (process.platform !== 'win32' && (mode.mode & 0o044)) throw new ServeError('--secret-file must not be readable by group or others');
      const secret = readFileSync(fd, 'utf8');
      if (!SECRET_PATTERN.test(secret)) throw new ServeError('--secret-file must contain exactly 64 lowercase hex characters');
      return secret;
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    if (e instanceof ServeError) throw e;
    if (e?.code !== 'ENOENT') throw new ServeError(`Cannot read --secret-file: ${e.message}`);
    const secret = randomBytes(32).toString('hex');
    const tmp = `${secretFile}.${process.pid}.${randomBytes(16).toString('hex')}.tmp`;
    try {
      writeFileSync(tmp, secret, { mode: 0o600, flag: 'wx' });
      try {
        linkSync(tmp, secretFile);
      } catch (publishError) {
        if (publishError?.code === 'EEXIST') return loadSecret(secretFile);
        throw publishError;
      }
      return secret;
    } catch (writeError) {
      if (writeError instanceof ServeError) throw writeError;
      throw new ServeError(`Cannot create --secret-file: ${writeError.message}`);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
}

const infoPath = (home) => join(home, 'serve.json');

// Whether the pid is a live process of this user. EPERM means the pid belongs to another user: the server always runs as
// the user who renders (serve.json is 0600), so such a pid was reused, and the link would point at someone else's port.
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// A file written before the machine booted belongs to a server that is gone, and its pid may now be another process.
const BOOT_SLACK_MS = 5000;
const bootedBefore = (startedAt) => startedAt < Date.now() - uptime() * 1000 - BOOT_SLACK_MS;

// The running server's { pid, port, secret }, or null when there is none (no file, a bad file, a dead pid, or a file older than the boot).
export function readServeInfo(home) {
  try {
    const info = JSON.parse(readFileSync(infoPath(home), 'utf8'));
    const validBase = info?.baseUrl === undefined
      || (typeof info.baseUrl === 'string' && publicUrlOrigin(info.baseUrl) === info.baseUrl);
    const validWorkspaces = info?.workspaces === undefined
      || (Array.isArray(info.workspaces) && info.workspaces.every((w) => typeof w === 'string' && w.trim().length > 0));
    const ok = info && Number.isInteger(info.port) && typeof info.secret === 'string' && info.secret.length > 0
      && Number.isFinite(info.startedAt) && !bootedBefore(info.startedAt) && alive(info.pid) && validBase && validWorkspaces;
    // host: where the server listens, when that is not loopback (--tailscale); older files have none.
    const host = isIP(info.host) ? info.host : undefined;
    return ok ? {
      pid: info.pid,
      port: info.port,
      secret: info.secret,
      baseUrl: info.baseUrl,
      host,
      ...(Array.isArray(info.workspaces) ? { workspaces: info.workspaces } : {}),
    } : null;
  } catch {
    return null;
  }
}

// The link for a file just written by render / patch / video, or null. It never throws: a link problem must not break a render.
export function serveLink(home, file, pages = resolve(home, 'pages'), { env = process.env } = {}) {
  try {
    const info = readServeInfo(home);
    if (!info) return null;
    const path = resolve(file);
    const dir = [['pages', resolve(pages)], ['videos', resolve(home, 'videos')]].find(([, root]) => samePath(dirname(path), root))?.[0];
    const name = basename(path);
    if (dir && validFileName(name)) return pageLink(info, dir, name);

    const ws = workspaceRootFromPagePath(path, env);
    if (!ws || !validSegment(ws.session) || !validFileName(ws.fileName)) return null;
    if (Array.isArray(info.workspaces) && !info.workspaces.some((w) => samePath(w, ws.workspaceRoot))) return null;
    return workspacePageLink(info, workspaceKey(ws.workspaceRoot), ws.session, ws.fileName);
  } catch {
    return null;
  }
}

function writeInfo(home, info) {
  ensureHome(home);
  const tmp = `${infoPath(home)}.${process.pid}.tmp`;
  try {
    rmSync(tmp, { force: true }); // the mode applies only to a file that writeFileSync creates
    // wx: fail rather than write through a file or symlink that appeared after the rmSync.
    writeFileSync(tmp, `${JSON.stringify(info)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, infoPath(home));
  } finally {
    // A failed rename must not leave a secret-bearing temporary metadata file behind.
    rmSync(tmp, { force: true });
  }
}

// Remove serve.json only when it still describes this server.
function removeInfo(home, secret, port) {
  try {
    const info = JSON.parse(readFileSync(infoPath(home), 'utf8'));
    if (info.secret === secret && info.port === port) rmSync(infoPath(home), { force: true });
  } catch {
    // Already gone or replaced.
  }
}

const STATE_ALLOW = 'PUT, OPTIONS';
const stateCors = () => ({
  'Access-Control-Allow-Origin': 'null',
  'Access-Control-Allow-Methods': STATE_ALLOW,
  'Access-Control-Allow-Headers': 'content-type',
  'Access-Control-Max-Age': '600',
});

async function persistServeState(req, res, home, token, version, file, cors) {
  const patch = await readJsonBody(req, res, MAX_STATE_BYTES);
  if (!patch) return;
  const part = Object.fromEntries(STATE_KEYS.filter((k) => patch[k] !== undefined).map((k) => [k, patch[k]]));
  if (!Object.keys(part).length) return reply(req, res, 400, 'text/plain; charset=utf-8', 'Nothing to save\n');
  // A record from another version of the page is dropped rather than merged: its answers name panels that may be gone.
  const previous = readServeState(home, token);
  const base = previous && previous.version === version ? previous : {};
  // The cap covers the record that is stored, not each patch: reply and remark merge into one.
  const next = { ...base, ...part, version, file };
  if (Buffer.byteLength(`${JSON.stringify(next)}\n`) > MAX_STATE_BYTES) {
    return reply(req, res, 413, 'text/plain; charset=utf-8', 'State too large\n');
  }
  try {
    writeServeState(home, token, next);
  } catch {
    return reply(req, res, 500, 'text/plain; charset=utf-8', 'Cannot save the state\n');
  }
  res.writeHead(204, { ...HEADERS, ...cors });
  return res.end();
}

// PUT /r/<token>/<file>: the page's own capability saves its state. OPTIONS answers the preflight a JSON content type triggers.
async function saveState(req, res, home, secret, file, token, version) {
  const cors = stateCors();
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { ...HEADERS, ...cors, Allow: STATE_ALLOW });
    return res.end();
  }
  if (req.method !== 'PUT') {
    res.setHeader('Allow', STATE_ALLOW);
    return reply(req, res, 405, 'text/plain; charset=utf-8', 'Method not allowed\n');
  }
  // Same request shape as openEvents: a sandboxed page's own fetch arrives with an opaque origin and an empty destination.
  const { origin, 'sec-fetch-dest': dest } = req.headers;
  if ((origin !== undefined && origin !== 'null') || (dest !== undefined && dest !== 'empty')) return notFound(req, res);
  if (!tokenMatches(secret, 'pages', file, token) || version === null) return notFound(req, res);
  return await persistServeState(req, res, home, token, version, file, cors);
}

// Handle 6-part workspace capability routes (/wp/, /we/, /wr/), checking token before resolving paths on disk.
async function handleWorkspaceRoute(req, res, parts, { home, secret, live, workspaceRoots, env, cwd }) {
  const [, prefix, token, rawWsKey, rawSession, rawFile] = parts;
  if (![WORKSPACE_PAGE_PREFIX, WORKSPACE_EVENTS_PREFIX, WORKSPACE_SAVE_PREFIX].includes(prefix)) {
    return notFound(req, res);
  }
  let wsKey;
  let session;
  let file;
  try {
    wsKey = decodeURIComponent(rawWsKey);
    session = decodeURIComponent(rawSession);
    file = decodeURIComponent(rawFile);
  } catch {
    return notFound(req, res);
  }
  if (!token || !validWsKey(wsKey) || !validSegment(session) || !validFileName(file) || file === '.html') {
    return notFound(req, res);
  }
  if (!tokenMatches(secret, wsTokenScope(wsKey, session), file, token)) {
    return notFound(req, res);
  }

  const resolveWsRoot = () => {
    if (workspaceRoots.length > 0) {
      return workspaceRoots.find((root) => !isExcludedWorkspaceRoot(root, env) && workspaceKey(root) === wsKey) ?? null;
    }
    const cwdRoot = resolveWorkspaceRoot({ cwd, env });
    return workspaceForKey(wsKey, env, cwdRoot ? [cwdRoot] : []);
  };

  if (prefix === WORKSPACE_SAVE_PREFIX) {
    const cors = stateCors();
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...HEADERS, ...cors, Allow: STATE_ALLOW });
      return res.end();
    }
    if (req.method !== 'PUT') {
      res.setHeader('Allow', STATE_ALLOW);
      return reply(req, res, 405, 'text/plain; charset=utf-8', 'Method not allowed\n');
    }
    const { origin, 'sec-fetch-dest': dest } = req.headers;
    if ((origin !== undefined && origin !== 'null') || (dest !== undefined && dest !== 'empty')) {
      return notFound(req, res);
    }
    const wsRoot = resolveWsRoot();
    if (!wsRoot) return notFound(req, res);
    const real = await resolveWorkspacePage(wsRoot, session, file, env);
    if (!real) return notFound(req, res);
    const version = await pageVersionForFile(real);
    if (version === null) return notFound(req, res);
    return await persistServeState(req, res, home, token, version, file, cors);
  }

  if (prefix === WORKSPACE_EVENTS_PREFIX) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return reply(req, res, 405, 'text/plain; charset=utf-8', 'Method not allowed\n');
    }
    const { origin, 'sec-fetch-dest': dest } = req.headers;
    if ((origin !== undefined && origin !== 'null') || (dest !== undefined && dest !== 'empty')) {
      return notFound(req, res);
    }
    const wsRoot = resolveWsRoot();
    if (!wsRoot) return notFound(req, res);
    const real = await resolveWorkspacePage(wsRoot, session, file, env);
    if (!real) return notFound(req, res);
    return live.openInDir(dirname(real), file, res, {
      ...HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Access-Control-Allow-Origin': 'null',
    });
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    return reply(req, res, 405, 'text/plain; charset=utf-8', 'Method not allowed\n');
  }
  const dest = req.headers['sec-fetch-dest'];
  if (dest !== undefined && dest !== 'document') return notFound(req, res);
  const wsRoot = resolveWsRoot();
  if (!wsRoot) return notFound(req, res);
  const real = await resolveWorkspacePage(wsRoot, session, file, env);
  if (!real) return notFound(req, res);

  const html = await readFile(real);
  const page = LOOPBACK_HOST.test(req.headers.host) ? html.toString('utf8') : withoutUpdateNotice(html.toString('utf8'));
  const version = await pageVersionForFile(real);
  const body = withLiveReload(page, workspaceEventLink({ secret }, wsKey, session, file), {
    save: `/${WORKSPACE_SAVE_PREFIX}/${token}/${encodeURIComponent(wsKey)}/${encodeURIComponent(session)}/${encodeURIComponent(file)}`,
    state: restorable(readServeState(home, token), version) ?? undefined,
  });
  return reply(req, res, 200, 'text/html; charset=utf-8', body);
}

// The event stream of one page. The page is sandboxed without allow-same-origin, so its EventSource arrives with Origin: null and
// Sec-Fetch-Dest: empty; any other origin or destination is a 404, like a wrong token. GET only, and the stream carries no page content.
async function openEvents(req, res, home, file, live, pages = resolve(home, 'pages')) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return reply(req, res, 405, 'text/plain; charset=utf-8', 'Method not allowed\n');
  }
  const { origin, 'sec-fetch-dest': dest } = req.headers;
  // A request with neither header (curl, an old browser) passes, as on the page route: whoever holds the token can already fetch the
  // page itself, and the stream carries less than the page.
  if ((origin !== undefined && origin !== 'null') || (dest !== undefined && dest !== 'empty')) return notFound(req, res);
  if (!(await resolvePage(home, 'pages', file, pages))) return notFound(req, res);
  return live.open(file, res, { ...HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8', 'Access-Control-Allow-Origin': 'null' });
}

function handler(home, secret, allowedHosts, live, pages = resolve(home, 'pages'), workspaceContext = {}) {
  const { workspaceRoots = [], env = process.env, cwd = process.cwd() } = workspaceContext;
  return async (req, res) => {
    try {
      if (!hostAllowed(req.headers.host, allowedHosts)) return notFound(req, res);
      // Split the raw path by hand: URL would resolve dot segments (%2e%2e) before the checks below see them.
      const parts = req.url.split(/[?#]/)[0].split('/');
      if (parts.length === 6 && parts[0] === '') {
        return await handleWorkspaceRoute(req, res, parts, { home, secret, live, workspaceRoots, env, cwd });
      }
      if (parts.length !== 4 || parts[0] !== '') return notFound(req, res);
      const [, prefix, token, raw] = parts;
      let file;
      try {
        file = decodeURIComponent(raw);
      } catch {
        return notFound(req, res);
      }
      if (!validFileName(file)) return notFound(req, res);
      // The reply state has its own write route; every other route opens a page or a stream and is GET/HEAD only.
      if (prefix === SAVE) {
        const version = await pageVersion(home, file, pages);
        if (!token) return notFound(req, res);
        return await saveState(req, res, home, secret, file, token, version);
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        return reply(req, res, 405, 'text/plain; charset=utf-8', 'Method not allowed\n');
      }
      const events = prefix === EVENTS;
      const dir = events ? 'pages' : Object.hasOwn(PREFIX, prefix) ? PREFIX[prefix] : undefined;
      if (!dir || !token) return notFound(req, res);
      if (!tokenMatches(secret, dir, file, token)) return notFound(req, res);
      if (events) return await openEvents(req, res, home, file, live, pages);
      // A page is only opened, never fetched: a browser marks a script's fetch (or a service worker's) with another
      // destination, so a leaked token does not let a script read the page. curl sends no Sec-Fetch-Dest.
      const dest = req.headers['sec-fetch-dest'];
      if (dest !== undefined && dest !== 'document') return notFound(req, res);
      const real = await resolvePage(home, dir, file, pages);
      if (!real) return notFound(req, res);
      // The new-version button is for the person who made the page: a reader through a LAN or public address gets the page without it.
      const html = await readFile(real);
      const page = LOOPBACK_HOST.test(req.headers.host) ? html.toString('utf8') : withoutUpdateNotice(html.toString('utf8'));
      const body = dir === 'pages'
        ? withLiveReload(page, eventLink({ secret }, file), {
          save: `/${SAVE}/${token}/${encodeURIComponent(file)}`,
          state: restorable(readServeState(home, token), await pageVersion(home, file, pages)) ?? undefined,
        })
        : page;
      return reply(req, res, 200, 'text/html; charset=utf-8', body);
    } catch {
      return notFound(req, res);
    }
  };
}

// Whether something accepts connections on the port: a recorded server whose pid was reused by another process does not.
function listening(port, host = HOST, timeout = 500) {
  return new Promise((done) => {
    const socket = connect({ host, port });
    const end = (up) => { socket.destroy(); done(up); };
    socket.setTimeout(timeout, () => end(false));
    socket.once('connect', () => end(true));
    socket.once('error', () => end(false));
  });
}

// Default: loopback only. LAN listening, the Tailscale address and the public link origin are explicit opt-ins.
// tailscaleStatus and bindHost are test seams: the parsed `tailscale status --json`, and the address to listen on instead of the tailnet one.
export async function startServer({
  home, port = DEFAULT_PORT, lan = false, publicUrl, lanAddresses, secretFile,
  tailscale = false, tailscaleStatus, bindHost, pagesDir = resolve(home, 'pages'),
  workspaceDirs = [], env = process.env, cwd = process.cwd(),
}) {
  const resolvedWorkspaces = [];
  for (const rawDir of workspaceDirs ?? []) {
    if (!rawDir || typeof rawDir !== 'string' || !rawDir.trim()) {
      throw new ServeError('--workspace needs a valid project directory path');
    }
    const root = resolveWorkspaceRoot({ projectDir: rawDir, cwd, env });
    if (!root) {
      throw new ServeError(`--workspace must be an existing non-excluded project directory: ${rawDir}`);
    }
    if (!resolvedWorkspaces.some((w) => samePath(w, root))) resolvedWorkspaces.push(root);
  }
  const addresses = lan ? (lanAddresses ?? lanIPv4Addresses()) : [];
  if (lan && (!addresses.length || addresses.some((address) => isIP(address) !== 4
    || address === LAN_BIND || address.startsWith('127.')))) {
    throw new ServeError('--lan needs at least one active non-loopback IPv4 interface');
  }
  const publicOrigin = publicUrl === undefined ? null : publicUrlOrigin(publicUrl);
  if (tailscale && (lan || publicOrigin)) throw new ServeError('--tailscale cannot be combined with --lan or --public-url');
  const tail = tailscale ? tailscaleTarget(tailscaleStatus ? tailscaleStatus() : readTailscaleStatus()) : null;
  const listenHost = tail ? bindHost ?? tail.address : lan ? LAN_BIND : HOST;
  const allowedHosts = [...addresses, ...(publicOrigin ? [new URL(publicOrigin).host] : []), ...(tail ? [tail.address, tail.host] : [])]; // a bare MagicDNS host is what a browser sends on port 80
  const running = readServeInfo(home);
  if (running && await listening(running.port, running.host)) throw new ServeError(`am serve is already running on ${running.baseUrl ?? `http://${HOST}:${running.port}`} (pid ${running.pid}); stop it first`);
  // The tailnet address stays the same, so its links last across restarts unless --secret-file names another file.
  if (tail && !secretFile) ensureHome(home); // the default secret file lives in home, which may not exist yet
  const secret = loadSecret(secretFile ?? (tail ? join(home, 'serve-secret') : undefined));
  const live = liveStreams(home, pagesDir);
  const server = createServer(handler(home, secret, allowedHosts, live, pagesDir, { workspaceRoots: resolvedWorkspaces, env, cwd }));
  await new Promise((done, fail) => {
    server.once('error', (e) => fail(e.code === 'EADDRINUSE'
      ? new ServeError(`Port ${port} is already in use; pick another with am serve --port <n>`)
      : tail && e.code === 'EADDRNOTAVAIL'
        ? new ServeError(`Cannot listen on ${listenHost}: Tailscale in userspace-networking mode has no interface for it. For tailnet devices, run \`tailscale serve --bg ${port}\` and am serve --public-url https://<machine>.<tailnet>.ts.net; --lan reaches only the local network`)
        : e));
    server.listen(port, listenHost, done);
  });
  const actual = server.address().port;
  if (tail) allowedHosts.push(`${tail.host}:${actual}`); // port 0 is known only now; the handler reads the same array
  const baseUrl = publicOrigin ?? (tail ? new URL(`http://${tail.host}:${actual}`).origin : `http://${lan ? addresses[0] : HOST}:${actual}`);
  try {
    writeInfo(home, {
      pid: process.pid,
      port: actual,
      secret,
      startedAt: Date.now(),
      baseUrl,
      ...(tail ? { host: listenHost } : {}),
      ...(resolvedWorkspaces.length ? { workspaces: resolvedWorkspaces } : {}),
    });
  } catch (e) {
    // Do not leave a possibly LAN-exposed listener open if its secret cannot be persisted.
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    throw new ServeError(`Cannot save serve.json; server stopped: ${e.message}`);
  }
  let closed;
  const close = () => {
    closed ??= new Promise((done) => {
      removeInfo(home, secret, actual);
      live.close();
      server.close(() => done());
      server.closeAllConnections();
    });
    return closed;
  };
  return { port: actual, secret, close, baseUrl, addresses, lan, tailscale: !!tail, workspaces: resolvedWorkspaces, secretPath: tail && !secretFile ? join(home, 'serve-secret') : secretFile };
}

// am serve: run in the foreground until Ctrl-C / SIGTERM / SIGHUP. Resolves with the exit code.
export async function runServe({ home, port, lan = false, publicUrl, secretFile, tailscale = false, pagesDir, workspaceDirs = [], env = process.env, cwd = process.cwd(), print, fail }) {
  let srv;
  try {
    srv = await startServer({ home, port, lan, publicUrl, secretFile, tailscale, pagesDir, workspaceDirs, env, cwd });
  } catch (e) {
    if (!(e instanceof ServeError)) throw e;
    fail(`✗ ${e.message}`);
    return 1;
  }
  return new Promise((done) => {
    // Handle signals before printing the address, so a Ctrl-C right after it still removes serve.json.
    const stop = () => srv.close().then(() => done(0));
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    process.once('SIGHUP', stop); // the SSH session or terminal that runs the server closed
    process.once('exit', () => removeInfo(home, srv.secret, srv.port));
    if (srv.tailscale) {
      print(`Serving pages on ${srv.baseUrl} on your tailnet only (Ctrl-C to stop). am render prints a link for each page.`);
      print(`Links stay valid across restarts. To revoke every link, stop the server, delete ${srv.secretPath} and start it again.`);
    } else if (lan) {
      print(`Serving pages on ${LAN_BIND}:${srv.port} (Ctrl-C to stop). am render prints a link for each page.`);
      print('WARNING: --lan exposes this port on every IPv4 interface, without built-in TLS. A page link is a secret: use a trusted LAN or an HTTPS reverse proxy.');
      for (const address of srv.addresses) print(`LAN address: http://${address}:${srv.port}`);
    } else {
      print(`Serving pages on http://${HOST}:${srv.port} (Ctrl-C to stop). am render prints a link for each page.`);
      // With --public-url a reverse proxy or tunnel already reaches the server, so the SSH hint would mislead.
      if (!publicUrl) print(`Reaching it from another computer: run ssh -L ${srv.port}:${HOST}:${srv.port} user@host there, then open the links in its browser.`);
    }
    if (srv.workspaces.length) print(`Workspace scope: ${srv.workspaces.join(', ')}`);
    if (publicUrl) {
      print(`Public link origin: ${srv.baseUrl}`);
      if (srv.baseUrl.startsWith('http://')) print('WARNING: --public-url uses HTTP; links and their capability tokens are not encrypted in transit.');
    }
  });
}
