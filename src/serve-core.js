// Shared HTTP serving primitives for am serve and the local MCP broker:
// capability tokens, security headers, Host/Origin checks, JSON body parsing, atomic serve-state persistence,
// live-reload HTML injection, and SSE file watchers.
import { createHmac, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, rmSync, mkdirSync, watch } from 'node:fs';
import { lstat, realpath, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join, resolve, sep } from 'node:path';
import { resolveLanguage } from './language.js';
import { readPage } from './page.js';
import { esc } from './svg/text.js';
import { LIVE_SCRIPT_BODY } from './csp.js';
import { isExcludedWorkspaceRoot } from './workspaces.js';

export const HOST = '127.0.0.1';
const TOKEN_LENGTH = 22;
const PREFIX_OF = Object.freeze({ pages: 'p', videos: 'v' });
const EVENTS = 'e';
export const WORKSPACE_PAGE_PREFIX = 'wp';
export const WORKSPACE_EVENTS_PREFIX = 'we';
export const WORKSPACE_SAVE_PREFIX = 'wr';
// Editors and renders replace a file in several steps (src/cli.js writes a temp file and renames it): wait for them to settle.
const SETTLE_MS = 150;
// Only loopback names are accepted: an SSH tunnel may map any local port, but a DNS-rebinding page arrives with its own host name.
export const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/i;

// All pages share one origin over HTTP, and a page can hold a script (an ```html block). sandbox without allow-same-origin
// gives every page an opaque origin of its own, so a script can neither fetch another page nor read the localStorage keys
// that name other pages' links. The page keeps its scripts, its outbound links (popups that leave the sandbox) and the
// video export download; Reply answers then last until the page closes, as in a private window.
export const SANDBOX = 'sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads';
export const HEADERS = Object.freeze({
  'Content-Security-Policy': `frame-ancestors 'none'; ${SANDBOX}`,
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'Cross-Origin-Resource-Policy': 'same-origin',
});

const STATE_DIR = 'serve-state';
// The largest state a page may save: answers and comments are text, so anything bigger is a mistake or an attack.
export const MAX_STATE_BYTES = 64 * 1024;
export const STATE_KEYS = Object.freeze(['reply', 'remark']);

// The token of one page. dir is "pages" or "videos"; the CLI and the server both use this function.
export function pageToken(secret, dir, file) {
  return createHmac('sha256', secret).update(`${dir}/${file}`).digest('base64url').slice(0, TOKEN_LENGTH);
}

export function pageLink({ port, secret, baseUrl }, dir, file) {
  const origin = baseUrl ?? `http://${HOST}:${port}`;
  return `${origin}/${PREFIX_OF[dir]}/${pageToken(secret, dir, file)}/${encodeURIComponent(file)}`;
}

// The event stream of a page in pages/, as a path on the server that serves the page (the page may be opened through a LAN or public
// address, so the stream goes to the same origin). It carries the token of the page link.
export function eventLink({ secret }, file) {
  return `/${EVENTS}/${pageToken(secret, 'pages', file)}/${encodeURIComponent(file)}`;
}

/** Build the HMAC token scope string for a workspace session folder. */
export const wsTokenScope = (wsKey, session) => `ws:${wsKey}/${session}`;

/** Check that a workspace key is a 12-character lowercase hex digest. */
export function validWsKey(s) {
  return typeof s === 'string' && /^[a-f0-9]{12}$/.test(s);
}

/** Check that a path segment (such as a session directory) contains only safe single-segment ASCII characters. */
export function validSegment(s) {
  return typeof s === 'string' && !s.includes('..') && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s);
}

/** Build the full capability URL for a workspace session HTML page. */
export function workspacePageLink({ port, secret, baseUrl }, wsKey, session, file) {
  const origin = baseUrl ?? `http://${HOST}:${port}`;
  const token = pageToken(secret, wsTokenScope(wsKey, session), file);
  return `${origin}/${WORKSPACE_PAGE_PREFIX}/${token}/${encodeURIComponent(wsKey)}/${encodeURIComponent(session)}/${encodeURIComponent(file)}`;
}

/** Build the same-origin live-reload SSE path for a workspace session HTML page. */
export function workspaceEventLink({ secret }, wsKey, session, file) {
  const token = pageToken(secret, wsTokenScope(wsKey, session), file);
  return `/${WORKSPACE_EVENTS_PREFIX}/${token}/${encodeURIComponent(wsKey)}/${encodeURIComponent(session)}/${encodeURIComponent(file)}`;
}

// A servable file name: one path segment, no traversal, .html only.
export function validFileName(name) {
  return typeof name === 'string' && name.length > 0 && name.endsWith('.html') && !/[/\\\0]/.test(name) && !name.includes('..');
}

export function tokenMatches(secret, dir, file, token) {
  const expected = Buffer.from(pageToken(secret, dir, file));
  const given = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// A fixed public hostname is matched exactly. LAN IPs may carry a port chosen by
// the client or reverse proxy; unknown DNS names never enter the allowlist.
export function hostAllowed(host, additional = []) {
  if (LOOPBACK_HOST.test(host ?? '')) return true;
  if (typeof host !== 'string') return false;
  const value = host.toLowerCase();
  return additional.some((allowed) => {
    if (value === allowed.toLowerCase()) return true;
    if (isIP(allowed) !== 4 || !value.startsWith(allowed + ':')) return false;
    const port = value.slice(allowed.length + 1);
    return /^[1-9][0-9]{0,4}$/.test(port) && Number(port) <= 65535;
  });
}

export function reply(req, res, status, type, body = '') {
  res.writeHead(status, { ...HEADERS, 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
  res.end(req.method === 'HEAD' ? undefined : body);
}

export const notFound = (req, res) => reply(req, res, 404, 'text/plain; charset=utf-8', 'Not found\n');

// Read and parse an application/json request body up to maxBytes, sending 415/413/400 and returning null on failure.
export async function readJsonBody(req, res, maxBytes = MAX_STATE_BYTES) {
  const type = (req.headers['content-type'] ?? '').toLowerCase();
  if (!type.startsWith('application/json')) {
    reply(req, res, 415, 'text/plain; charset=utf-8', 'Unsupported media type\n');
    return null;
  }
  // Keep the chunks as bytes and decode once: decoding each one on its own would corrupt a character split across two reads.
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    chunks.push(chunk);
    if (size > maxBytes) {
      res.setHeader('Connection', 'close');
      reply(req, res, 413, 'text/plain; charset=utf-8', 'State too large\n');
      return null;
    }
  }
  const body = Buffer.concat(chunks).toString('utf8');
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    reply(req, res, 400, 'text/plain; charset=utf-8', 'Invalid JSON\n');
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    reply(req, res, 400, 'text/plain; charset=utf-8', 'Invalid JSON\n');
    return null;
  }
  return parsed;
}

// The real path of a page that is a regular file directly inside its folder, or null. pages is the configured pages folder.
export async function resolvePage(home, dir, file, pages = resolve(home, 'pages')) {
  try {
    const root = await realpath(dir === 'pages' ? pages : join(home, dir));
    const path = join(root, file);
    if (!(await lstat(path)).isFile()) return null; // lstat does not follow links, so a symlink is not a regular file
    const real = await realpath(path);
    return real.startsWith(root + sep) ? real : null;
  } catch {
    return null;
  }
}

/** Resolve a regular non-symlink .html file inside <wsRoot>/.answer-me-with-html/<session>/, or return null. */
export async function resolveWorkspacePage(wsRoot, session, file, env = process.env) {
  try {
    if (!wsRoot || typeof wsRoot !== 'string') return null;
    if (!validSegment(session) || !validFileName(file) || file === '.html') return null;
    const rootPath = resolve(wsRoot);
    if (isExcludedWorkspaceRoot(rootPath, env)) return null;
    const rootStat = await lstat(rootPath);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
    const realRoot = await realpath(rootPath);
    if (isExcludedWorkspaceRoot(realRoot, env)) return null;

    const wsDirPath = join(realRoot, '.answer-me-with-html');
    const wsDirStat = await lstat(wsDirPath);
    if (wsDirStat.isSymbolicLink() || !wsDirStat.isDirectory()) return null;
    const realWsDir = await realpath(wsDirPath);
    const rootPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
    if (!realWsDir.startsWith(rootPrefix)) return null;

    const sessionPath = join(realWsDir, session);
    const sessionStat = await lstat(sessionPath);
    if (sessionStat.isSymbolicLink() || !sessionStat.isDirectory()) return null;
    const realSession = await realpath(sessionPath);
    if (!realSession.startsWith(realWsDir + sep)) return null;

    const targetPath = join(realSession, file);
    const targetStat = await lstat(targetPath);
    if (targetStat.isSymbolicLink() || !targetStat.isFile()) return null;
    const realFile = await realpath(targetPath);
    return realFile.startsWith(realSession + sep) ? realFile : null;
  } catch {
    return null;
  }
}

export async function pageVersionForFile(filePath) {
  try {
    const s = await stat(filePath);
    return `${s.mtimeMs}:${s.size}:${s.ino}`;
  } catch {
    return null;
  }
}

// A record is keyed to the page's version, so a re-render drops the old reply instead of attaching it to the new page.
export async function pageVersion(home, file, pages = resolve(home, 'pages')) {
  const real = await resolvePage(home, 'pages', file, pages);
  return real ? pageVersionForFile(real) : null;
}

// The record file name is a hash of the token: the token names the page, and the data directory should not hold it in clear.
const stateFile = (home, token) => join(home, STATE_DIR, `${createHash('sha256').update(token).digest('hex')}.json`);

export function readServeState(home, token) {
  try {
    const record = JSON.parse(readFileSync(stateFile(home, token), 'utf8'));
    return record && typeof record === 'object' ? record : null;
  } catch {
    return null;
  }
}

export function writeServeState(home, token, record) {
  const dir = join(home, STATE_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = stateFile(home, token);
  const tmp = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

// The state to hand a page: only the parts it may restore, and only while the page file is the one the state was saved for.
export function restorable(record, version) {
  if (!record || version === null || record.version !== version) return null;
  const state = Object.fromEntries(STATE_KEYS.filter((k) => record[k] !== undefined).map((k) => [k, record[k]]));
  return Object.keys(state).length ? state : null;
}

// The page as served: the reload script goes in before </body>, with the event link and the labels in the page language.
// The file on disk is not changed, and a page opened from file:// has no script. `serve` adds what the page needs to save and
// restore its reply state: the save link, and the state itself when the server holds one for this version of the page.
// `broker` optionally adds `data-am-broker` metadata for broker-backed feedback submission.
export function withLiveReload(html, eventPath, serve, broker) {
  const { ui } = resolveLanguage({ declared: readPage(html).lang });
  const script = `<script data-live="${esc(JSON.stringify({ url: eventPath, ui: ui.live }))}">${LIVE_SCRIPT_BODY}</script>\n`;
  const attrs = [
    serve ? ` data-am-save="${esc(serve.save)}"${serve.state ? ` data-am-state="${esc(JSON.stringify(serve.state))}"` : ''}` : '',
    broker ? ` data-am-broker="${esc(JSON.stringify(broker))}"` : '',
  ].join('');
  // A function, not a string: the restored state may hold `$&`, `$1`, `` $` `` or `$$`, which replace() would expand inside the page.
  const withState = attrs && /<body\b[^>]*>/i.test(html)
    ? html.replace(/(<body\b)([^>]*)>/i, (_m, tag, own) => `${tag}${own}${attrs}>`)
    : html;
  // Search the page itself: toLowerCase() can change the length of some characters (İ), which would shift the index.
  const at = withState.search(/<\/body>(?![\s\S]*<\/body>)/i);
  return at === -1 ? withState + script : withState.slice(0, at) + script + withState.slice(at);
}

// The open event streams, by page file. One watcher on pages/ serves all of them. After a burst of file events settles, each page with
// a stream is compared with what it was; a page that changed gets one "changed" event on its own streams, and other pages get nothing.
// The watcher runs only while a stream is open or opening: the last stream to close closes it and the next stream opens a new one, so
// a pages/ folder that was removed and made again is watched again (on Linux the old watcher can go quiet there without an error).
export function liveStreams(home, pages = resolve(home, 'pages')) {
  const channels = new Map();
  const normKey = (dir) => (process.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir));

  const createChannel = (channelKey, watchDir, versionFn, pruneOnIdle) => {
    const streams = new Map(); // file -> Set of responses
    const seen = new Map(); // file -> the page's version when it was last compared
    let watcher = null;
    let timer = null;
    let running = false;
    let again = false;
    let opening = 0; // streams between startWatching() and being added to streams
    const stopWatching = () => {
      clearTimeout(timer);
      timer = null;
      watcher?.close();
      watcher = null;
    };
    const stopIfIdle = () => {
      if (streams.size === 0 && opening === 0) {
        stopWatching();
        if (pruneOnIdle) channels.delete(channelKey);
      }
    };
    const compare = async () => {
      for (const [file, open] of streams) {
        const now = await versionFn(file);
        if (now === null || now === seen.get(file)) continue;
        seen.set(file, now);
        for (const res of open) if (!res.writableEnded) res.write('event: changed\ndata: changed\n\n');
      }
    };
    const run = async () => {
      timer = null;
      if (running) {
        again = true;
        return;
      }
      running = true;
      try {
        do {
          again = false;
          await compare();
        } while (again);
      } catch {
        // A page that cannot be read now is compared again on the next event.
      } finally {
        running = false;
      }
    };
    const settle = () => {
      clearTimeout(timer);
      timer = setTimeout(run, SETTLE_MS);
    };
    const startWatching = () => {
      if (watcher) return;
      // The folder, not the file: a page replaced by a rename is a new file, and a watch on the old one would go quiet.
      // Without a watcher (the folder went away) the stream stays open and quiet, and the next stream tries again.
      try {
        watcher = watch(watchDir, settle);
      } catch {
        return;
      }
      watcher.on('error', stopWatching);
    };
    return {
      // The headers go out only after the page's version is recorded, so a change right after the stream opens is not missed.
      async open(file, res, headers) {
        startWatching();
        opening += 1;
        let now;
        try {
          now = await versionFn(file);
        } finally {
          opening -= 1;
        }
        if (res.destroyed) return stopIfIdle();
        if (!streams.has(file)) {
          streams.set(file, new Set());
          seen.set(file, now);
        }
        streams.get(file).add(res);
        res.on('close', () => {
          const open = streams.get(file);
          open?.delete(res);
          if (open?.size === 0) {
            streams.delete(file);
            seen.delete(file);
          }
          stopIfIdle();
        });
        res.writeHead(200, headers);
        res.write(': open\n\n'); // sends the headers now, so the browser sees the stream open
      },
      close() {
        stopWatching();
        for (const open of streams.values()) for (const res of open) res.end();
        streams.clear();
        seen.clear();
      },
    };
  };

  // null when the page is gone, or in the middle of a replace: the next file event compares it again.
  const defaultKey = 'default';
  const defaultChannel = createChannel(defaultKey, pages, (file) => pageVersion(home, file, pages), false);
  channels.set(defaultKey, defaultChannel);

  const dirFileVersion = async (watchDir, file) => {
    try {
      const dirStat = await lstat(watchDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
      const root = await realpath(watchDir);
      const target = join(root, file);
      const fileStat = await lstat(target);
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) return null;
      const real = await realpath(target);
      const prefix = root.endsWith(sep) ? root : root + sep;
      return real.startsWith(prefix) ? pageVersionForFile(real) : null;
    } catch {
      return null;
    }
  };

  return {
    open(file, res, headers) {
      return defaultChannel.open(file, res, headers);
    },
    openInDir(dir, file, res, headers) {
      const resolvedDir = resolve(dir);
      const key = `dir:${normKey(resolvedDir)}`;
      let ch = channels.get(key);
      if (!ch) {
        ch = createChannel(key, resolvedDir, (f) => dirFileVersion(resolvedDir, f), true);
        channels.set(key, ch);
      }
      return ch.open(file, res, headers);
    },
    close() {
      for (const ch of channels.values()) ch.close();
      channels.clear();
      channels.set(defaultKey, defaultChannel);
    },
  };
}
