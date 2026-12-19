// qsyy standalone app server.
// A self-contained local web app: browse your QiShui collections via the
// official API (session reused from the installed client), play tracks from
// the local LunaCacheV2 cache, and download/convert with the existing chain.
//
//   node app/standalone/server.mjs   →  http://127.0.0.1:18790
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  CLIENT_DATA, OS_CACHE_ROOT, resolveClientCookiesPath, probeAndroidSoda, isAndroid,
  openFolder, openClient,
  findPortHolderPid, nodeChildLaunch, isMac,
} from './platform.mjs';
import {
  classifyQrPoll, collectCookies, cookieHeader, followRedirects, nextQrPollView,
  qrPollShouldWait, qrScanHint, QR_RATE_LIMIT_COOLDOWN_MS, qrPollDetail,
  shouldFallbackToGet, checkQrconnectGetUrl, serializeQrPending, restoreQrPending,
  pickWebSessionCookies, QR_PENDING_TTL_MS, mergeCookiePayload, shouldCommitQrSession,
  isSignedPassportUrl, scanLoginUrl, scanLoginComputerName,
} from './qr-login.mjs';
import { qrSvgDataUrl } from './qr-encode.mjs';
import { readClientCookies } from './cookies.mjs';
import { buildLyrics, parseLyricFile } from './lyrics.mjs';
import { parseTrustedUrl } from './net-guard.mjs';
import { zipBuildStream, zipParse } from './zip.mjs';
import { createPlayerControlHub } from './player-control.mjs';
import { parseTtmlIndex, matchTtmlEntry, searchTtmlEntries, isSafeTtmlFile, ttmlIndexUrls, ttmlFileUrls, hasWordTimings } from './ttml-db.mjs';
import { buildFoliaLyricPayload } from './lyric-api.mjs';
import { markChorus } from './chorus.mjs';
import { normalizeDiscoverItems, normalizeRadioTracks, exposureIds } from './discover.mjs';

const require = createRequire(import.meta.url);
const { RestoreService } = require('../bridge/lib/restore-service.js');
const { decodeCover, normalizeRestoreInput } = require('../bridge/lib/restore-input.js');
const { DownloadEventBus } = require('../bridge/lib/events.js');
const { createLogger } = require('../bridge/lib/logger.js');
const { createRuntimeResolver } = require('../bridge/lib/runtime.js');
const { decodeSpadeA, decryptMp4 } = require('../bridge/lib/cenc.js');

const root = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(root, 'public');
const PORT = Number(process.env.QSYY_PORT || process.env.SODA_APP_PORT || 18790);
// 127.0.0.1 by default; QSYY_HOST=0.0.0.0 exposes the app on the LAN so
// phones / tablets (Android, iOS, any browser) can open the same UI.
const HOST = process.env.QSYY_HOST || '127.0.0.1';
const API_BASE = 'https://api.qishui.com';
const CACHE_DIR = process.env.QSYY_CACHE_DIR
  || (CLIENT_DATA.cache ? path.join(CLIENT_DATA.cache, 'LunaCacheV2') : '');
const DOWNLOAD_DIR = process.env.QSYY_DOWNLOAD_DIR || path.join(os.homedir(), 'Downloads', 'qsyy');
const COOKIES_DB = process.env.QSYY_COOKIES_DB || CLIENT_DATA.cookies;
// 应用版本号(侧栏 GitHub 行展示 + 检查更新比对):桌面壳由 main.mjs 经
// QSYY_VERSION 注入 app.getVersion();源码运行读仓库 desktop/package.json;
// 兜底 'dev'(此时检查更新只报远端版本,不做新旧判定)。
const APP_VERSION = (() => {
  if (process.env.QSYY_VERSION) return process.env.QSYY_VERSION;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, '..', '..', 'desktop', 'package.json'), 'utf8'));
    if (pkg.version) return pkg.version;
  } catch (_) {}
  return 'dev';
})();
const APP_REPO = 'https://github.com/shiaho777/qsyy';
// 最新 Release 解析(检查更新兜底):api.github.com 未登录限流 60 次/小时，
// 共享出口 IP 极易被耗尽(403)；github.com 网页的 /releases/latest 302 跳转
// 不受该限制，直接读 Location 拿 tag。结果缓存 5 分钟。
let latestReleaseCache = { tag: '', at: 0 };
function resolveLatestRelease() {
  if (latestReleaseCache.tag && Date.now() - latestReleaseCache.at < 5 * 60 * 1000) {
    return Promise.resolve(latestReleaseCache.tag);
  }
  return new Promise(resolve => {
    const req = https.get(`${APP_REPO}/releases/latest`, { headers: { 'user-agent': 'qsyy-update-check' } }, res => {
      res.resume();
      const m = (res.headers.location || '').match(/\/releases\/tag\/([^/?#]+)/);
      const tag = m ? decodeURIComponent(m[1]) : '';
      if (tag) latestReleaseCache = { tag, at: Date.now() };
      resolve(tag);
    });
    req.on('error', () => resolve(''));
    req.setTimeout(8000, () => { try { req.destroy(); } catch (_) {} resolve(''); });
  });
}
// Full release metadata for the in-app update dialog (changelog body).
// GitHub API first (60 req/h unauthenticated — the 30 min cache keeps us far
// below), 302-tag fallback only yields the tag so body stays empty there.
let releaseInfoCache = { data: null, at: 0 };
function resolveReleaseInfo() {
  if (releaseInfoCache.data && Date.now() - releaseInfoCache.at < 30 * 60 * 1000) {
    return Promise.resolve(releaseInfoCache.data);
  }
  const fromApi = () => new Promise(resolve => {
    const req = https.get('https://api.github.com/repos/shiaho777/qsyy/releases/latest', {
      headers: { 'user-agent': 'qsyy-update-check', accept: 'application/vnd.github+json' },
    }, res => {
      if (res.statusCode !== 200) { res.resume(); resolve(null); return; }
      let size = 0;
      const chunks = [];
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) { try { req.destroy(); } catch (_) {} resolve(null); return; }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          const d = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const tag = String(d.tag_name || '');
          resolve(tag ? {
            ok: true, tag, version: tag.replace(/^v/, ''),
            name: String(d.name || tag), body: String(d.body || ''),
            url: String(d.html_url || `${APP_REPO}/releases/latest`),
            publishedAt: String(d.published_at || ''), prerelease: Boolean(d.prerelease),
          } : null);
        } catch (_) { resolve(null); }
      });
      res.on('error', () => resolve(null));
    });
    req.on('error', () => resolve(null));
    req.setTimeout(8000, () => { try { req.destroy(); } catch (_) {} resolve(null); });
  });
  return fromApi().then(async info => {
    if (!info) {
      const tag = await resolveLatestRelease();
      info = tag ? {
        ok: true, tag, version: tag.replace(/^v/, ''), name: tag, body: '',
        url: `${APP_REPO}/releases/tag/${encodeURIComponent(tag)}`, publishedAt: '', prerelease: false,
      } : { ok: false, error: 'unavailable' };
    }
    if (info.ok) releaseInfoCache = { data: info, at: Date.now() };
    return info;
  });
}

const RESTORE_SCRIPT = path.join(root, '..', 'bridge', 'restore_cache.js');
const LMDB_MODULE = path.join(root, '..', 'bridge', 'node_modules', 'lmdb');
// Decrypted copies / lyrics / incremental stores live under the OS cache root.
const DECRYPT_DIR = path.join(OS_CACHE_ROOT, 'qsyy');
// One-time migration from the previous app name (SodaCollection).
try {
  const legacyDir = path.join(os.homedir(), 'Library', 'Caches', 'SodaCollection');
  if (fs.existsSync(legacyDir) && !fs.existsSync(DECRYPT_DIR)) fs.renameSync(legacyDir, DECRYPT_DIR);
} catch (_) {}

// Session files contain cookies / QR state. Keep them owner-only on POSIX;
// Windows ignores the mode bits and relies on the per-user profile ACL.
function writePrivateFile(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data, { mode: 0o600 });
  hardenPrivateFile(file);
}
function hardenPrivateFile(file) {
  if (process.platform === 'win32') return;
  try { fs.chmodSync(file, 0o600); } catch (_) {}
}

// ---------------------------------------------------------------- instance lock
// One file under the cache dir records the live instance (pid/port/version/
// kind). A later instance uses it — together with the /api/version probe — to
// tell "a qsyy sibling is squatting on the port" apart from a foreign process,
// and to terminate only the former. Written on 'listening', removed on clean
// exit; SIGKILL leaves a stale file that the next start simply overwrites.
const INSTANCE_FILE = path.join(DECRYPT_DIR, 'server.json');
function writeInstanceFile(port) {
  try {
    writePrivateFile(INSTANCE_FILE, JSON.stringify({
      pid: process.pid,
      port,
      host: HOST,
      version: APP_VERSION,
      kind: process.versions.electron ? 'electron' : 'standalone',
      startedAt: Date.now(),
    }));
  } catch (_) {}
}
function readInstanceFile() {
  try { return JSON.parse(fs.readFileSync(INSTANCE_FILE, 'utf8')); } catch (_) { return null; }
}
function removeInstanceFile() {
  try {
    // Only remove our own record — a newer instance may already hold it.
    if (readInstanceFile()?.pid === process.pid) fs.unlinkSync(INSTANCE_FILE);
  } catch (_) {}
}

// Ask whoever owns the port to identify itself. /api/version is an in-memory
// route present in every released build; a matching `repo` means the holder is
// a qsyy sibling (stale dev server, crashed-then-revived process, an older
// packaged version). Anything else — foreign app, dead socket — is off-limits.
function probeInstance(port) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/version', timeout: 1200 }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          const json = JSON.parse(body);
          resolve(json && json.repo === APP_REPO ? json : null);
        } catch (_) { resolve(null); }
      });
    });
    req.on('timeout', () => { try { req.destroy(); } catch (_) {} resolve(null); });
    req.on('error', () => resolve(null));
  });
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

// Reclaim the port from a qsyy sibling: the newest instance always wins, so a
// forgotten dev server or an older app build gets SIGTERM'd (SIGKILL as a
// fallback) instead of squatting forever. pid sources are limited to ones
// provably tied to this port — the live /api/version response (newer builds)
// and the OS-level socket lookup (older builds) — because a stale instance
// file can point at a pid that has since been recycled or moved to another
// port; killing on that word alone is how innocent processes die.
async function evictPortHolder(port) {
  const info = await probeInstance(port);
  if (!info) return false;
  const pid = Number(info.pid) || findPortHolderPid(port);
  if (!pid || pid === process.pid || !pidAlive(pid)) return false;
  console.error(`[qsyy] port ${port} held by qsyy instance pid ${pid} (v${info.version || '?'}), taking over`);
  try { process.kill(pid, 'SIGTERM'); } catch (_) { return false; }
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (!pidAlive(pid) || !(await probeInstance(port))) return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  try { process.kill(pid, 'SIGKILL'); } catch (_) {}
  const hardDeadline = Date.now() + 1500;
  while (Date.now() < hardDeadline) {
    if (!pidAlive(pid)) return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return false;
}

const logger = createLogger(path.join(root, '..', 'debug', 'qsyy.log'));
const events = new DownloadEventBus({ logger });

// Child processes run plain Node scripts. When this server lives inside the
// Electron desktop shell, process.execPath points at the Electron binary,
// which needs ELECTRON_RUN_AS_NODE=1 to behave as node — without it the
// binary swallows the script silently (exit 0, no output), so cache scans
// found nothing and the UI showed every track as uncached. Pure-node runs
// already have execPath=node; the extra env var is harmless there.
const CHILD_NODE_ENV = { ...process.env };
if (!CHILD_NODE_ENV.ELECTRON_RUN_AS_NODE && process.versions.electron) {
  CHILD_NODE_ENV.ELECTRON_RUN_AS_NODE = '1';
}

// Every spawned child registers here. Orphaned children outlive the server
// as ghost processes (re-parented to launchd on macOS, immune to normal
// Dock quit), so the whole set — not just ttnet-helper — is torn down on
// exit. Previously only ttnet-helper was killed; scan/decrypt/download
// children leaked whenever the desktop shell quit mid-flight.
const spawnedChildren = new Set();
function trackChild(child) {
  spawnedChildren.add(child);
  const drop = () => spawnedChildren.delete(child);
  child.on('close', drop);
  child.on('error', drop);
  return child;
}
// POSIX: spawn the child as its own process-group leader, so kill(-pid)
// takes down its own spawns too (ffmpeg transcodes, restore_cache.js's scan
// grandchild). Windows has no kill(-pid) and `detached` opens a console —
// plain child.kill() is the best effort there.
function spawnTracked(command, args, options = {}) {
  const opts = process.platform === 'win32' ? options : { ...options, detached: true };
  return trackChild(spawn(command, args, opts));
}
// Node scripts must run on a real Node binary. Desktop and Electron can
// re-exec process.execPath (Electron needs ELECTRON_RUN_AS_NODE, already in
// CHILD_NODE_ENV). nodejs-mobile cannot: execPath is app_process64.
function spawnNodeChild(args, options = {}) {
  const launch = nodeChildLaunch();
  if (!launch) return null;
  return spawnTracked(launch.command, args, { ...options, env: options.env || launch.env });
}
function refuseNodeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  process.nextTick(() => child.emit('error', Object.assign(new Error('node child runtime unavailable'), { code: 'QSYY_NO_NODE_CHILD' })));
  return child;
}
function killAllChildren() {
  for (const child of spawnedChildren) {
    try {
      if (process.platform === 'win32') child.kill();
      else process.kill(-child.pid);
    } catch (_) {
      try { child.kill(); } catch (_) {}
    }
  }
  spawnedChildren.clear();
}

// ---------------------------------------------------------------- crash safety

// Process-level safety net: a stray exception (from a native callback, a
// malformed response, anywhere) must never take the server down — playback
// stops for every device on the LAN. Log, count, and keep serving; if errors
// storm (>60/min) restart is the honest option, so exit and let the
// supervisor / user relaunch.
let faultCount = 0;
let faultWindowAt = Date.now();
function recordFault(kind, error) {
  const now = Date.now();
  if (now - faultWindowAt > 60000) { faultWindowAt = now; faultCount = 0; }
  faultCount += 1;
  logger(`process-${kind}`, { message: error?.message || String(error), stack: error?.stack?.split('\n').slice(0, 4).join(' | ') || '' });
  if (faultCount > 60) {
    console.error(`[qsyy] ${kind} storm (${faultCount}/min) — exiting for clean restart`);
    process.exit(1);
  }
}
process.on('uncaughtException', error => recordFault('uncaught-exception', error));
process.on('unhandledRejection', error => recordFault('unhandled-rejection', error));

// ---------------------------------------------------------------- auth/session

const COMMON_QUERY = (() => {
  const configPath = path.join(root, 'device.json');
  let device = { deviceid: '2433637762995168', installid: '1167019340224857' };
  try { device = { ...device, ...JSON.parse(fs.readFileSync(configPath, 'utf8')) }; } catch (_) {}
  return new URLSearchParams({
    aid: '386088',
    app_version: '3.6.0',
    channel: 'official',
    device_platform: 'MacOS',
    os: 'Darwin',
    deviceid: device.deviceid,
    installid: device.installid,
  });
})();

let cookieCache = { value: '', at: 0 };
let webSession = null;
function sessionCookies(callback) {
  if (cookieCache.value && Date.now() - cookieCache.at < 120000) {
    callback(cookieCache.value);
    return;
  }
  const text = readClientCookies(resolveClientCookiesPath() || COOKIES_DB);
  if (text) cookieCache = { value: text, at: Date.now() };
  callback(text || webSession?.cookie || '');
}

// Keep-alive agents: a fresh TLS handshake used to precede every playlist
// page and image proxy call. Two pools so bulk CDN traffic can't evict the
// few API connections.
const apiAgent = new https.Agent({ keepAlive: true, maxSockets: 8 });
const cdnAgent = new https.Agent({ keepAlive: true, maxSockets: 32 });

// Short-TTL cache for idempotent GETs (playlists / playlist pages): paging
// around the UI and the 5-minute auto-sync then stop re-hitting the API.
// POSTs and `fresh=1` requests bypass it.
const apiGetCache = new Map(); // key → { status, json, at }
const API_GET_CACHE_MAX = 60;

function upstream(pathname, search = '', method = 'GET', body = null, ttlMs = 0) {
  return new Promise(resolveOuter => {
    const cacheKey = method === 'GET' && ttlMs > 0 ? `${pathname}?${search}` : null;
    if (cacheKey) {
      const hit = apiGetCache.get(cacheKey);
      if (hit && Date.now() - hit.at < ttlMs) { resolveOuter(hit); return; }
    }
    sessionCookies(cookie => {
      const url = new URL(pathname + (search ? `?${search}` : ''), API_BASE);
      for (const [key, value] of COMMON_QUERY) url.searchParams.set(key, value);
      if (search) for (const [key, value] of new URLSearchParams(search)) url.searchParams.set(key, value);
      const request = https.request(url, {
        method,
        agent: apiAgent,
        headers: {
          'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
          cookie,
          accept: 'application/json, text/plain, */*',
          ...(body ? {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(JSON.stringify(body)),
          } : {}),
        },
      }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            const result = { status: response.statusCode, json: JSON.parse(text) };
            // cache only payloads that actually carry data: an auth-expired
            // 200 with an error/empty body must not poison the TTL cache
            const hasData = result.json && Object.keys(result.json).length > 0
              && result.json.code === undefined && result.json.status_code === undefined;
            if (cacheKey && result.status === 200 && hasData) {
              apiGetCache.set(cacheKey, { ...result, at: Date.now() });
              if (apiGetCache.size > API_GET_CACHE_MAX) apiGetCache.delete(apiGetCache.keys().next().value);
            }
            resolveOuter(result);
          } catch (_) { resolveOuter({ status: response.statusCode, json: null, text }); }
        });
      });
      request.on('error', error => resolveOuter({ status: 0, json: null, error: error?.message || String(error) }));
      if (body) request.write(JSON.stringify(body));
      request.end();
    });
  });
}

// ---------------------------------------------------------------- cache access

// LMDB entries.db snapshot shared by concurrent scans: copying the DB is the
// expensive part, so we keep one open snapshot for up to 10s and let every
// scan in that window reuse it (LMDB readers may share a file read-only).
const SCAN_SNAPSHOT_TTL = 10000;
let scanSnapshot = null; // { path, at, refs }
let scanSeq = 0;

function acquireScanSnapshot() {
  return new Promise(resolve => {
    if (scanSnapshot && Date.now() - scanSnapshot.at < SCAN_SNAPSHOT_TTL) {
      scanSnapshot.refs += 1;
      resolve(scanSnapshot);
      return;
    }
    if (scanSnapshot) {
      // expired but children may still read it; replace only when unused
      if (scanSnapshot.refs > 0) { scanSnapshot.refs += 1; resolve(scanSnapshot); return; }
      try { fs.unlinkSync(scanSnapshot.path); } catch (_) {}
      try { fs.unlinkSync(`${scanSnapshot.path}-lock`); } catch (_) {}
      scanSnapshot = null;
    }
    const snapshotPath = path.join(os.tmpdir(), `qsyy-scan-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
    fs.copyFile(path.join(CACHE_DIR, 'entries.db'), snapshotPath, error => {
      if (error) { resolve(null); return; }
      scanSnapshot = { path: snapshotPath, at: Date.now(), refs: 1 };
      resolve(scanSnapshot);
    });
  });
}

function releaseScanSnapshot(snapshot) {
  snapshot.refs = Math.max(0, snapshot.refs - 1);
  // expired-and-unused snapshots (either replaced by a newer one or past TTL
  // with no successor) must not linger in tmpdir
  const expired = Date.now() - snapshot.at >= SCAN_SNAPSHOT_TTL;
  if (snapshot.refs === 0 && (scanSnapshot !== snapshot || expired)) {
    if (scanSnapshot === snapshot) scanSnapshot = null;
    try { fs.unlinkSync(snapshot.path); } catch (_) {}
    try { fs.unlinkSync(`${snapshot.path}-lock`); } catch (_) {}
  }
}

// A scan can only report what the client has written so far — the entries
// database doesn't change within seconds, so identical scans are collapsed
// into one shared child process (rapid play-switching used to spawn a copy +
// an LMDB reader per request and starve everything else).
// Scan results are cached well past the 5s dedupe window: a track's cached
// chunk basically never disappears mid-session (the client only adds), so
// 90s hits keep every replay/revisit at zero subprocess cost. Entries are
// invalidated implicitly by the janitor sweep.
const SCAN_CACHE_TTL = 90000;
const SCAN_DEDUPE_TTL = 5000;
const scanCache = new Map();   // key → { at, value }
const scanInflight = new Map(); // key → Promise

// Key MUST be derived from the raw argv array: extraArgs is an array, and
// indexing it by property name ('--track-ids') yields undefined — every scan
// used to share one cache slot, so one stale/empty result poisoned every
// track's cache-status (harmless at the old 5s TTL, severe at 90s).
function scanKey(extraArgs) {
  return extraArgs.join('|');
}

// A miss must not sit in the 90s cache. The client writes new chunks while
// qsyy is open; treating "not there yet" as a long-lived answer hides them.
function scanIsReusable(value) {
  if (!value) return false;
  if (value.batch && Object.values(value.batch).some(row => !row)) return false;
  if (Array.isArray(value.candidates) && value.candidates.length === 0 && !value.batch) return false;
  return true;
}

// Cache entries are stamped when their LMDB snapshot was taken; a single
// track probe may hit a stale batch (missing the newest chunk), so results
// from an older snapshot are re-scanned once when explicitly probed.
function runScan(extraArgs) {
  const key = scanKey(extraArgs);
  const cached = scanCache.get(key);
  if (cached && scanIsReusable(cached.value) && Date.now() - cached.at < SCAN_CACHE_TTL) return Promise.resolve(cached.value);
  if (scanCache.size > 400) {
    // hard cap: each entry is a batch result; unbounded growth on long
    // sessions of browsing many playlists is the only leak path
    for (const [k, v] of scanCache) {
      if (Date.now() - v.at >= SCAN_CACHE_TTL) scanCache.delete(k);
    }
    while (scanCache.size > 400) scanCache.delete(scanCache.keys().next().value);
  }
  const inflight = scanInflight.get(key);
  if (inflight) return inflight;
  // No desktop client cache, or no Node executable to scan it with. An empty
  // result is cached like a real scan so playlist polling does not retry.
  if (!nodeChildLaunch() || !CACHE_DIR) {
    const empty = { candidates: [], batch: {} };
    scanCache.set(key, { at: Date.now(), value: empty });
    return Promise.resolve(empty);
  }
  const promise = (async () => {
    // a snapshot copied while the client writes entries.db can be unreadable
    // (LMDB aborts the open) — retry with a fresh snapshot before giving up;
    // a bare null here used to surface as a bogus "not cached" 404
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const snapshot = await acquireScanSnapshot();
      if (!snapshot) { await new Promise(r => setTimeout(r, 300 * (attempt + 1))); continue; }
      const seq = ++scanSeq;
      try {
        const value = await new Promise(resolve => {
          const child = spawnNodeChild([
            RESTORE_SCRIPT, '--scan-child',
            '--snapshot', snapshot.path,
            '--lmdb-module', LMDB_MODULE,
            '--cache-dir', CACHE_DIR,
            '--quality', 'highest',
            ...extraArgs,
          ], { stdio: ['ignore', 'pipe', 'ignore'], env: CHILD_NODE_ENV });
          if (!child) { resolve(null); return; }
          let output = '';
          const done = value => {
            try { child.kill(); } catch (_) {}
            resolve(value);
          };
          const timer = setTimeout(() => done(null), 30000);
          child.stdout.on('data', d => { output += d.toString(); });
          child.on('error', () => { clearTimeout(timer); done(null); });
          child.on('close', () => {
            clearTimeout(timer);
            try {
              const lines = output.trim().split(/\r?\n/).filter(Boolean);
              done(lines.length ? JSON.parse(lines[lines.length - 1]) : null);
            } catch (_) { done(null); }
          });
          if (process.env.QSYY_DEBUG) console.error(`[qsyy] scan #${seq} → ${key.slice(0, 80)}`);
        });
        if (value !== null) return value;
        await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
      } catch (_) {
      } finally {
        // Always drop the ref. Leaving it held kept the first snapshot for
        // the whole process, so songs cached in the client afterwards stayed
        // invisible.
        releaseScanSnapshot(snapshot);
      }
    }
    return null;
  })();
  scanInflight.set(key, promise);
  promise.then(
    value => {
      scanInflight.delete(key);
      if (value !== null && scanIsReusable(value)) scanCache.set(key, { at: Date.now(), value });
    },
    () => scanInflight.delete(key),
  );
  return promise;
}

// janitors merged into one 5-min sweep: a 5s timer woke the loop ~17k/hour
// to delete entries that stay valid for 90s anyway; lazy TTL checks at read
// time make correctness independent of the sweep
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of scanCache) {
    if (now - entry.at >= SCAN_CACHE_TTL) scanCache.delete(key);
  }
  for (const [id, hit] of ttnetCache) {
    if (now - hit.at >= (hit.result.ok ? 20 : 1) * 60 * 1000) ttnetCache.delete(id);
  }
  for (const [id, hit] of onlineCache) {
    if (now - hit.at >= 25 * 60 * 1000) onlineCache.delete(id);
  }
}, 300000).unref();


const scanTrack = trackId => runScan(['--track-id', String(trackId)]);
const scanTracks = trackIds => runScan(['--track-ids', trackIds.join(',')]);

// Keep one warm scan child pre-forked? Not possible with the snapshot-copy
// model; instead, pre-warm the snapshot itself at boot so the first scan
// after launch pays only the child spawn, not the DB copy.
if (CACHE_DIR && nodeChildLaunch()) {
  acquireScanSnapshot().then(snapshot => { if (snapshot) releaseScanSnapshot(snapshot); }).catch(() => {});
}

// ---------------------------------------------------------------- downloads

const restoreService = new RestoreService({
  runtime: createRuntimeResolver(),
  events,
  logger,
  timeoutMs: 180000,
  // route its download children through the registry so they are killed on
  // server exit instead of orphaning. spawnNodeChild refuses on Android,
  // where process.execPath is not a Node binary.
  spawnProcess: (command, args, options) => spawnNodeChild(args, options) || refuseNodeChild(),
});

const downloadJobs = new Map();
const jobsHistoryPath = path.join(root, '..', 'debug', 'qsyy-jobs.json');
try {
  // one-time rename from the previous history file name
  const legacyJobs = path.join(root, '..', 'debug', 'standalone-jobs.json');
  if (!fs.existsSync(jobsHistoryPath) && fs.existsSync(legacyJobs)) fs.renameSync(legacyJobs, jobsHistoryPath);
} catch (_) {}
try {
  const saved = JSON.parse(fs.readFileSync(jobsHistoryPath, 'utf8'));
  for (const job of Array.isArray(saved) ? saved.slice(-100) : []) {
    if (job?.jobId) downloadJobs.set(job.jobId, { ...job, frozen: true });
  }
} catch (_) {}
let jobsSaveTimer = null;
function persistJobs() {
  clearTimeout(jobsSaveTimer);
  jobsSaveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(path.dirname(jobsHistoryPath), { recursive: true });
      fs.writeFileSync(jobsHistoryPath, JSON.stringify([...downloadJobs.values()].slice(-100), null, 1));
    } catch (_) {}
  }, 1500);
}

function writeLyricsCache(trackId, built) {
  const lyricsDir = path.join(DECRYPT_DIR, 'lyrics');
  try {
    // Single choke point for every lyric source (ttnet pre-write, route
    // builds, TTML fallback): mark chorus lines once before persisting.
    markChorus(built);
    fs.mkdirSync(lyricsDir, { recursive: true });
    fs.writeFileSync(path.join(lyricsDir, `${trackId}.json`), JSON.stringify(built));
    fs.writeFileSync(path.join(lyricsDir, `${trackId}.lrc`), `${built.lrc}\n`);
  } catch (_) {}
}

// Best-effort lyrics for a download job: reuse the on-disk lyrics cache,
// otherwise resolve via ttnet once. Returns '' when unavailable.
async function lyricsForDownload(trackId, setParam = '') {
  const local = readLocalLyrics(trackId, setParam);
  if (local?.lrc) return local.lrc;
  const lyricsDir = path.join(DECRYPT_DIR, 'lyrics');
  try {
    const cached = JSON.parse(fs.readFileSync(path.join(lyricsDir, `${trackId}.json`), 'utf8'));
    if (cached?.lrc) return cached.lrc;
  } catch (_) {}
  try {
    const resolved = await ttnetResolve(trackId);
    const built = buildLyrics(resolved);
    if (!built) return '';
    writeLyricsCache(trackId, built);
    return built.lrc;
  } catch (_) {
    return '';
  }
}

// 库里已经有完整 m4a 时直接导出。试听片段不算，仍走客户端缓存恢复。
function storedM4aIn(dir, trackId) {
  if (!dir || !/^\d+$/.test(String(trackId))) return '';
  const file = path.join(dir, `${trackId}.m4a`);
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size < 1024) return '';
  } catch (_) { return ''; }
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, `${trackId}.json`), 'utf8'));
    if (meta?.preview || meta?.complete === false) return '';
  } catch (_) {}
  return file;
}

function findStoredM4a(trackId, setName) {
  const dirs = [];
  const name = String(setName || '');
  if (setNameOk(name) && !name.startsWith('.')) dirs.push(storeDir(name));
  dirs.push(STORE_DIR);
  for (const storeName of listStoreDirs()) dirs.push(storeDir(storeName));
  const seen = new Set();
  for (const dir of dirs) {
    const key = path.resolve(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    const file = storedM4aIn(dir, trackId);
    if (file) return file;
  }
  return '';
}

async function runDownload(job, coverData) {
  const { trackId, set } = job;
  if (!/^\d+$/.test(trackId)) throw new Error('歌曲 ID 无效');
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
  const stored = findStoredM4a(trackId, set);
  const input = {
    ...job, outputDir: DOWNLOAD_DIR,
    coverData: await downloadCover(trackId, set, coverData),
  };
  if (stored) {
    Object.assign(job, { progress: 40, phase: '导出已缓存音频' });
    const normalized = normalizeRestoreInput(input);
    const output = await restoreService.finalizeOutput(stored, normalized);
    Object.assign(job, { status: 'completed', progress: 100, phase: '下载完成', output });
    persistJobs();
    const lyricsText = await lyricsForDownload(trackId, set);
    if (lyricsText) {
      try { restoreService.writeLyrics({ ...normalized, lyricsEnabled: true, lyricsText }, output); } catch {}
    }
    return;
  }
  const lyricsText = await lyricsForDownload(trackId, set);
  const result = await restoreService.restore({ ...input, lyricsEnabled: Boolean(lyricsText), lyricsText }, job.jobId);
  Object.assign(job, { status: 'completed', progress: 100, phase: '下载完成', output: result.output });
  persistJobs();
}

function startDownload({ trackId, title, artist, album, quality, outputFormat, coverData, set }) {
  const job = {
    jobId: `app-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    trackId: String(trackId), title: title || '', artist: artist || '', album: album || '',
    quality: quality || 'highest', outputFormat: outputFormat || 'source', set: typeof set === 'string' ? set : '',
    status: 'downloading', progress: 0, phase: '获取专辑封面', error: '', output: '', startedAt: Date.now(),
  };
  downloadJobs.set(job.jobId, job);
  persistJobs();
  runDownload(job, coverData).catch(error => {
    Object.assign(job, {
      status: error?.waiting ? 'waiting' : 'failed', progress: error?.waiting ? 0 : 100,
      phase: error?.waiting ? '等待缓存生成' : '下载失败', error: error?.message || String(error),
    });
    persistJobs();
  });
  return job;
}

// wire event bus into job records by jobId; download activity also flips the
// dirty flags that gate /api/progress-stream pushes
const progressWakers = new Set();
const originalPublish = events.publish.bind(events);
events.publish = (type, input, jobId, payload) => {
  const job = downloadJobs.get(jobId);
  if (job) Object.assign(job, payload, { jobId });
  originalPublish(type, input, jobId, payload);
  persistJobs();
  for (const wake of progressWakers) wake();
};

// ---------------------------------------------------------------- streaming

// ------------------------------------------------------------ decrypt concurrency

// Spawning a decrypt child per stream request used to stampede the machine
// (each one loads LMDB and decrypts the whole file). Cap it and deduplicate by
// trackId so switching songs quickly cancels nothing but never doubles work.
const DECRYPT_MAX_CONCURRENT = 2;
let decryptActive = 0;
const decryptWaiters = [];
const decryptInflight = new Map(); // trackId → Promise<path>

async function acquireDecryptSlot() {
  if (decryptActive < DECRYPT_MAX_CONCURRENT) {
    decryptActive += 1;
    return;
  }
  await new Promise(resolve => decryptWaiters.push(resolve));
  decryptActive += 1;
}

function releaseDecryptSlot() {
  decryptActive = Math.max(0, decryptActive - 1);
  const next = decryptWaiters.shift();
  if (next) next();
}

// Successful decrypts, by cache chunk id: the m4a already sits in DECRYPT_DIR
// keyed by chunkId, so a repeat stream of the same file skips the LMDB +
// decrypt child entirely.
const decryptedChunkCache = new Map(); // chunkId → m4a path

function decryptForStreaming(trackId) {
  const existing = decryptInflight.get(trackId);
  if (existing) return existing;
  const promise = (async () => {
    await acquireDecryptSlot();
    try {
      fs.mkdirSync(DECRYPT_DIR, { recursive: true });
      return await new Promise(resolve => {
        const child = spawnNodeChild([
          RESTORE_SCRIPT,
          '--cache-dir', CACHE_DIR,
          '--output-dir', DECRYPT_DIR,
          '--lmdb-module', LMDB_MODULE,
          '--quality', 'highest',
          '--wait-ms', '5000',
          '--track-id', String(trackId),
        ], { stdio: ['ignore', 'pipe', 'ignore'], env: CHILD_NODE_ENV });
        if (!child) { resolve(''); return; }
        let output = '';
        child.stdout.on('data', d => { output += d.toString(); });
        const timer = setTimeout(() => { try { child.kill(); } catch (_) {} resolve(''); }, 120000);
        child.on('close', () => {
          clearTimeout(timer);
          try {
            const lines = output.trim().split(/\r?\n/).filter(Boolean);
            const result = JSON.parse(lines[lines.length - 1]);
            const restored = result?.output || '';
            if (result?.ok && restored && fs.existsSync(restored)) {
              const target = path.join(DECRYPT_DIR, `${result.chunkId}.m4a`);
              if (restored !== target) fs.renameSync(restored, target);
              decryptedChunkCache.set(result.chunkId, target);
              resolve(target);
              return;
            }
          } catch (_) {}
          resolve('');
        });
        child.on('error', () => { clearTimeout(timer); resolve(''); });
      });
    } finally {
      releaseDecryptSlot();
      decryptInflight.delete(trackId);
    }
  })();
  decryptInflight.set(trackId, promise);
  return promise;
}

function serveStream(request, response, file) {
  let stat;
  try { stat = fs.statSync(file); } catch (_) { response.writeHead(404).end('not found'); return; }
  const range = request.headers.range;
  const headers = {
    'content-type': 'audio/mp4',
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
  };
  let start = 0;
  let end = stat.size - 1;
  if (range) {
    const match = range.match(/bytes=(\d*)-(\d*)/);
    start = match && match[1] ? Number(match[1]) : 0;
    end = match && match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
    if (start > end || start >= stat.size) {
      response.writeHead(416, { 'content-range': `bytes */${stat.size}` }).end();
      return;
    }
    response.writeHead(206, {
      ...headers,
      'content-range': `bytes ${start}-${end}/${stat.size}`,
      'content-length': end - start + 1,
    });
  } else {
    response.writeHead(200, { ...headers, 'content-length': stat.size });
  }
  // 256KB highWaterMark: audio streams ride in larger chunks → fewer syscalls
  // and fewer buffer allocations per second than the 64KB default
  const stream = fs.createReadStream(file, { start, end, highWaterMark: 262144 });
  stream.on('error', () => { try { response.destroy(); } catch (_) {} });
  response.on('close', () => stream.destroy()); // caller gone → stop reading
  stream.pipe(response);
}

function proxyImage(url, response) {
  const target = parseTrustedUrl(url);
  if (!target) {
    response.writeHead(403).end();
    return;
  }
  https.get(target, { headers: { 'user-agent': 'Mozilla/5.0' }, agent: cdnAgent }, upstreamResponse => {
    response.writeHead(upstreamResponse.statusCode || 502, {
      'content-type': upstreamResponse.headers['content-type'] || 'image/jpeg',
      'cache-control': 'public, max-age=86400',
    });
    upstreamResponse.pipe(response);
  }).on('error', () => response.writeHead(502).end());
}

// 下载白名单域名的图片到内存(歌曲封面落库/导出用),失败返回 null
function downloadImage(url, maxBytes = 3 * 1024 * 1024) {
  return new Promise(resolve => {
    const target = parseTrustedUrl(url);
    if (!target) { resolve(null); return; }
    const req = https.get(target, { headers: { 'user-agent': 'Mozilla/5.0' }, agent: cdnAgent }, res => {
      if (res.statusCode !== 200) { res.resume(); resolve(null); return; }
      const chunks = [];
      let size = 0;
      let done = false;
      const finish = v => { if (!done) { done = true; resolve(v); } };
      res.on('data', c => {
        size += c.length;
        if (size > maxBytes) { try { req.destroy(); } catch (_) {} finish(null); return; }
        chunks.push(c);
      });
      res.on('end', () => finish(Buffer.concat(chunks)));
      res.on('error', () => finish(null));
    });
    req.on('error', () => resolve(null));
    req.setTimeout(10000, () => { try { req.destroy(); } catch (_) {} resolve(null); });
  });
}

// ---------------------------------------------------------------- ttnet client-session playback (zero login)

// Resident ttnet-helper subprocess: resolves play URLs through the client's
// own signed network stack (mssdk), using the client's session. Crashes are
// contained (native CHECK failures kill only the helper; we respawn on demand).
let ttnetChild = null;
// resolve 与 feed 共用一个 helper 子进程，响应按 cmd 回投；按 cmd 分队列，
// 避免两类请求错配 waiter（helper 侧 pending 计数本身支持并发）。
const ttnetWaiters = { resolve: [], feed: [] };
const ttnetCache = new Map(); // trackId → { result, at }
const feedCache = new Map();  // feedType|feedMode → { result, at }

function ttnetHealthy() {
  return ttnetChild && !ttnetChild.killed && ttnetChild.exitCode === null;
}

// Cheap probe for the status endpoint: a healthy helper that said hello means
// the client-session path is available. Doesn't hit the API on every poll.
let ttnetProbeAt = 0;
let ttnetProbeOk = false;
async function ttnetResolveProbe() {
  if (Date.now() - ttnetProbeAt < 60000) return ttnetProbeOk;
  ttnetProbeAt = Date.now();
  if (!ttnetHealthy()) spawnTtnetHelper();
  for (let i = 0; i < 40; i += 1) {
    if (ttnetChild?.__ready) break;
    await new Promise(r => setTimeout(r, 100));
  }
  ttnetProbeOk = Boolean(ttnetChild?.__ready);
  return ttnetProbeOk;
}

function spawnTtnetHelper() {
  const child = spawnNodeChild([path.join(root, 'ttnet-helper.mjs')], { stdio: ['pipe', 'pipe', 'ignore'], env: CHILD_NODE_ENV });
  if (!child) return null;
  ttnetChild = child;
  child.stdout.setEncoding('utf8');
  let buffer = '';
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.cmd === 'hello') child.__ready = Boolean(msg.ok);
        if (msg.cmd === 'resolve' || msg.cmd === 'feed') {
          const waiter = ttnetWaiters[msg.cmd].shift();
          if (waiter) waiter(msg);
        }
      } catch (_) {}
    }
  });
  child.on('error', error => {
    // spawn/ENOENT etc: fail everyone waiting on this child, don't crash
    recordFault('ttnet-spawn-error', error);
    failAllTtnetWaiters('helper spawn failed');
    ttnetChild = null;
  });
  child.on('exit', () => {
    // a native CHECK failure or stdin close must not strand queued waiters —
    // they would each hang for their full 20s timeout otherwise
    if (ttnetChild === child) ttnetChild = null;
    failAllTtnetWaiters('helper exited');
  });
  return child;
}

// Reject every pending waiter (their promise resolves null → caller falls
// back to the web-session path or reports unavailable).
function failAllTtnetWaiters(reason) {
  for (const queue of Object.values(ttnetWaiters)) {
    while (queue.length) {
      const waiter = queue.shift();
      try { waiter({ ok: false, error: reason }); } catch (_) {}
    }
  }
}

// Tear down the whole registry, not just ttnet-helper: scan/decrypt/
// download children must not outlive the server as ghost processes.
// Deterministic teardown: close the listener, reap every tracked child, drop
// our instance record. SIGKILL can't run this — the next start reclaims the
// port through the takeover path, so nothing stays stuck.
function shutdown(code) {
  try { server.close(); } catch (_) {}
  killAllChildren();
  removeInstanceFile();
  process.exit(code);
}
process.on('exit', () => { killAllChildren(); removeInstanceFile(); });
process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));

// ttnetBusy is a lock around the single-flight resolve; the old polling wait
// (up to 25s) could livelock if an exception path ever skipped the reset.
// A proper FIFO queue can't deadlock: every settle path clears the flag.
let ttnetBusy = false;
const ttnetTurnQueue = [];
async function acquireTtnetTurn() {
  if (!ttnetBusy) { ttnetBusy = true; return; }
  await new Promise(resolve => ttnetTurnQueue.push(resolve));
  ttnetBusy = true;
}
function releaseTtnetTurn() {
  ttnetBusy = false;
  const next = ttnetTurnQueue.shift();
  if (next) next(); // the woken turn re-locks in acquireTtnetTurn
}

async function ttnetResolve(trackId, opts = {}) {
  const hit = ttnetCache.get(trackId);
  // A stored trial must not keep reusing a 20-minute preview resolve after
  // the account can already fetch the full track.
  if (!opts.fresh && hit && Date.now() - hit.at < (hit.result.ok ? 20 : 1) * 60 * 1000) return hit.result.ok ? hit.result : null;
  await acquireTtnetTurn();
  try {
    let child = ttnetChild;
    if (!ttnetHealthy()) child = spawnTtnetHelper();
    if (!child) return null;
    for (let i = 0; i < 40 && !child.__ready; i += 1) await new Promise(r => setTimeout(r, 100));
    if (!child.__ready) return null;
    const queue = ttnetWaiters.resolve;
    const result = await new Promise(resolve => {
      const waiter = msg => { clearTimeout(timer); resolve(msg); };
      const timer = setTimeout(() => {
        const idx = queue.indexOf(waiter);
        if (idx >= 0) queue.splice(idx, 1);
        console.error('[ttnet] resolve timeout', trackId, 'ready=', Boolean(child.__ready));
        resolve(null);
      }, 20000);
      queue.push(waiter);
      try {
        child.stdin.write(JSON.stringify({ cmd: 'resolve', trackId: String(trackId) }) + '\n');
      } catch (error) {
        // EPIPE: the helper died between the health check and the write
        clearTimeout(timer);
        const idx = queue.indexOf(waiter);
        if (idx >= 0) queue.splice(idx, 1);
        resolve(null);
      }
    });
    if (process.env.QSYY_DEBUG || process.env.SODA_DEBUG) console.error('[ttnet] resolve', trackId, JSON.stringify({ ok: result?.ok, error: result?.error }));
    const settled = result || { ok: false, error: 'no-response' };
    ttnetCache.set(trackId, { result: settled, at: Date.now() });
    // a successful resolve carries the lyrics payload — persist it right away
    // so opening the lyrics panel later is served from disk instantly instead
    // of serializing behind the per-track resolve busy-loop
    if (settled.ok && settled.lyric?.content) {
      try {
        const built = buildLyrics(settled);
        if (built) writeLyricsCache(trackId, built);
      } catch (_) {}
    }
    return settled;
  } finally {
    releaseTtnetTurn();
  }
}

// 首页推荐流：走 helper 的签名网络栈，5 分钟缓存，失败回退彩色占位由前端处理。
async function ttnetFeed(feedType = 1, opts = {}) {
  const feedMode = String(opts.feedMode || '').slice(0, 64);
  const cacheKey = `${feedType}|${feedMode}`;
  const cached = feedCache.get(cacheKey);
  if (!opts.fresh && cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.result;
  await acquireTtnetTurn();
  try {
    let child = ttnetChild;
    if (!ttnetHealthy()) child = spawnTtnetHelper();
    if (!child) return null;
    for (let i = 0; i < 40 && !child.__ready; i += 1) await new Promise(r => setTimeout(r, 100));
    if (!child.__ready) return null;
    const queue = ttnetWaiters.feed;
    const result = await new Promise(resolve => {
      const waiter = msg => { clearTimeout(timer); resolve(msg); };
      const timer = setTimeout(() => {
        const idx = queue.indexOf(waiter);
        if (idx >= 0) queue.splice(idx, 1);
        console.error('[ttnet] feed timeout', feedType, 'ready=', Boolean(child.__ready));
        resolve(null);
      }, 20000);
      queue.push(waiter);
      try {
        child.stdin.write(JSON.stringify({ cmd: 'feed', feedType, count: 30, feedMode }) + '\n');
      } catch (error) {
        clearTimeout(timer);
        const idx = queue.indexOf(waiter);
        if (idx >= 0) queue.splice(idx, 1);
        resolve(null);
      }
    });
    const settled = result || { ok: false, error: 'no-response' };
    if (settled.ok) feedCache.set(cacheKey, { result: settled, at: Date.now() });
    return settled;
  } finally {
    releaseTtnetTurn();
  }
}

// 听歌模式「探索更多新模式」：官方 DiscoverView / DiscoverMix / 电台曲目。
// 这些接口用客户端 Cookies 即可（实测匿名/客户端 cookie 都返回 200），走普通
// upstream POST，不必占用 helper 的签名队列。discover view 结果缓存 6 小时，
// mix 带曝光列表不缓存，电台曲目缓存 5 分钟。
const discoverViewCache = { value: null, at: 0 };
async function ttnetDiscover(which, opts = {}) {
  if (which === 'view') {
    if (discoverViewCache.value && Date.now() - discoverViewCache.at < 6 * 60 * 60 * 1000) {
      return { ok: true, ...discoverViewCache.value };
    }
    const result = await upstream('/luna/pc/discover', '', 'POST', { first_request: true, pc_new_discover_request: true });
    const json = result?.json;
    if (result?.status !== 200 || !json?.blocks) return { ok: false, error: `upstream ${result?.status || 'error'}` };
    const normalized = normalizeDiscoverItems(json);
    discoverViewCache.value = normalized;
    discoverViewCache.at = Date.now();
    return { ok: true, ...normalized };
  }
  const body = {
    block_type: 'discover_playlist_mix',
    sub_channel_id: -2,
    exposure_radio_list: Array.isArray(opts.exposure_radio_list) ? opts.exposure_radio_list : [],
  };
  const result = await upstream('/luna/pc/discover/mix', '', 'POST', body);
  const json = result?.json;
  if (result?.status !== 200 || !json?.inner_block) return { ok: false, error: `upstream ${result?.status || 'error'}` };
  return { ok: true, ...normalizeDiscoverItems(json) };
}

const radioCache = new Map();
async function ttnetRadio(id, opts = {}) {
  if (!id) return { ok: false, error: 'missing radio id' };
  const key = `${id}|${opts.flowType || 1}|${opts.cursor || ''}`;
  const hit = radioCache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return { ok: true, ...hit.value };
  const body = { radio_id: id, flow_type: opts.flowType || 1 };
  if (opts.cursor) body.cursor = opts.cursor;
  const result = await upstream('/luna/pc/feed/radio/tracks', '', 'POST', body);
  const json = result?.json;
  if (result?.status !== 200 || !Array.isArray(json?.items)) return { ok: false, error: `upstream ${result?.status || 'error'}` };
  const value = normalizeRadioTracks(json);
  radioCache.set(key, { value, at: Date.now() });
  if (radioCache.size > 120) radioCache.delete(radioCache.keys().next().value);
  return { ok: true, ...value };
}

// ---------------------------------------------------------------- web session (QR login → online playback)

// The desktop client's cookies are rejected by /luna/pc/track_v2 (play URLs);
// that endpoint only answers a *web* session, obtained via passport QR login.
// We create the QR, the user scans it once with the mobile app, and we keep
// the resulting cookies here. Fully standalone — the client is never touched.
// Persist next to incremental stores so Docker / Electron extraResources
// rebuilds do not wipe the session (legacy path was app/standalone/).
const WEB_SESSION_FILE = path.join(DECRYPT_DIR, 'web-session.json');
const LEGACY_WEB_SESSION_FILE = path.join(root, 'web-session.json');
const PASSPORT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) SodaMusic/3.1.0 Chrome/136.0.7103.59 Electron/36.4.0-rs.22.release.main.1 TTElectron/36.4.0-rs.22.release.main.1 Safari/537.36';

try { fs.mkdirSync(DECRYPT_DIR, { recursive: true }); } catch (_) {}
if (!fs.existsSync(WEB_SESSION_FILE) && fs.existsSync(LEGACY_WEB_SESSION_FILE)) {
  try { fs.renameSync(LEGACY_WEB_SESSION_FILE, WEB_SESSION_FILE); }
  catch (_) {
    try { fs.copyFileSync(LEGACY_WEB_SESSION_FILE, WEB_SESSION_FILE); } catch (_) {}
  }
}
try { webSession = JSON.parse(fs.readFileSync(WEB_SESSION_FILE, 'utf8')); } catch (_) {}
hardenPrivateFile(WEB_SESSION_FILE);

function saveWebSession(cookieMap) {
  const filtered = pickWebSessionCookies(cookieMap);
  if (!filtered) return false;
  webSession = { cookie: Object.entries(filtered).map(([k, v]) => `${k}=${v}`).join('; '), savedAt: Date.now() };
  writePrivateFile(WEB_SESSION_FILE, JSON.stringify(webSession, null, 2));
  onlineCache.clear();
  cookieCache = { value: '', at: 0 };
  return true;
}

function passportQuery(extra = {}) {
  const now = String(Date.now());
  const params = {
    passport_jssdk_version: '2.4.13', passport_jssdk_type: 'normal', is_from_ttaccountsdk: '1',
    aid: '386088', language: 'zh', account_sdk_source: 'web', account_sdk_source_info: '',
    p_js_v: '2.4.13', p_js_t: 'pro', p_zt: '3.3.5', p_ver: '1.0.29',
    request_host: 'app://resources', p_bd: '1.0.0.41',
    biz_trace_id: String(Date.now() + Math.floor(Math.random() * 1000)),
    is_new_login: '1', is_from_iesaccountsaas: '1',
    device_id: now, install_id: String(Date.now() + 1), did: now, iid: String(Date.now() + 1),
    device_platform: 'PC', version_code: '3.3.0',
    ...extra,
  };
  return Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
}

const PASSPORT_HEADERS = {
  'user-agent': PASSPORT_UA,
  'accept': 'application/json, text/javascript',
  'bd-ticket-guard-version': '2',
  'bd-ticket-guard-iteration-version': '2',
  'bd-ticket-guard-ree-public-key': 'BAnIxKL96Jby5x+Um9i7HZ2c8O6lfZJRxm6yk73Mqcr06l2qIw2iqu2Mtm3U/6OI98usukA9dqxUlsctVWK9rKA=',
  'bd-ticket-guard-server-cert-sn': '0',
};

const qrPending = new Map();
const driverLog = []; // token → { cookies, device_id, install_id, createdAt }
const QR_STATE_FILE = path.join(DECRYPT_DIR, 'qr-pending.json');

function persistQrState() {
  try {
    writePrivateFile(QR_STATE_FILE, JSON.stringify(serializeQrPending(qrPending), null, 2));
  } catch (_) {}
}

function loadQrState() {
  try {
    const dumped = JSON.parse(fs.readFileSync(QR_STATE_FILE, 'utf8'));
    for (const [token, value] of restoreQrPending(dumped)) qrPending.set(token, value);
  } catch (_) {}
}
loadQrState();
hardenPrivateFile(QR_STATE_FILE);

function randomDigits(length) {
  let out = String(1 + Math.floor(Math.random() * 8));
  while (out.length < length) out += String(Math.floor(Math.random() * 10));
  return out;
}

function passportDevice() {
  const device_id = randomDigits(16);
  const install_id = randomDigits(15);
  return { device_id, install_id, did: device_id, iid: install_id };
}

function passportHttp(method, target, { cookies, body } = {}) {
  return new Promise(resolve => {
    const headers = {
      ...PASSPORT_HEADERS,
      cookie: cookieHeader(cookies || {}),
      'x-tt-passport-csrf-token': cookies?.passport_csrf_token || '',
    };
    if (method === 'POST' && body != null) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      headers['content-length'] = Buffer.byteLength(body);
    }
    const req = https.request(target, { method, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const jar = collectCookies(res.headers['set-cookie']);
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString()); } catch (_) {}
        resolve({ status: res.statusCode, cookies: jar, json });
      });
    });
    req.on('error', () => resolve({ status: 0, cookies: {}, json: null }));
    req.setTimeout(15000, () => { try { req.destroy(); } catch (_) {} resolve({ status: 0, cookies: {}, json: null }); });
    if (method === 'POST' && body != null) req.end(body);
    else req.end();
  });
}

function qrPollSpec(token) {
  const pending = qrPending.get(token);
  if (!pending) return null;
  const search = passportQuery({
    device_id: pending.device_id, install_id: pending.install_id,
    did: pending.did, iid: pending.iid,
  });
  const body = new URLSearchParams({
    need_logo: 'false', need_short_url: 'false', is_frontier: 'false',
    token, is_new_login: '1', next: 'https://api.qishui.com',
  }).toString();
  return {
    token,
    postUrl: `${API_BASE}/passport/web/check_qrconnect/?${search}`,
    getUrl: checkQrconnectGetUrl(API_BASE, search, token),
    body,
    cookies: pending.cookies,
    headers: {
      ...PASSPORT_HEADERS,
      'content-type': 'application/x-www-form-urlencoded',
      'x-tt-passport-csrf-token': pending.cookies.passport_csrf_token || '',
    },
    origin: API_BASE,
    page: `${API_BASE}/qsyy-poll.html`,
  };
}

function parsePollJson(input) {
  if (input?.json && typeof input.json === 'object') return input.json;
  const raw = input?.text || input?.body;
  if (typeof raw === 'string' && raw) {
    try { return JSON.parse(raw); } catch (_) {}
  }
  return null;
}

async function applyQrPollPayload(token, result) {
  const pending = qrPending.get(token);
  if (!pending) return { status: 'expired', message: '二维码已过期,请重新生成' };
  Object.assign(pending.cookies, result.cookies || {});
  if (result.signed) {
    pending.preferSigner = true;
    pending.signedAt = Date.now();
  }
  const classified = classifyQrPoll(result.json);
  if (shouldCommitQrSession(classified, pending.cookies) && saveWebSession(pending.cookies)) {
    qrPending.delete(token);
    persistQrState();
    return { status: 'success', message: '登录成功' };
  }
  if (classified.status === 'rate_limited') {
    pending.cooldownUntil = Date.now() + QR_RATE_LIMIT_COOLDOWN_MS;
    const view = { ...nextQrPollView(classified, pending.lastResult), signer: true };
    view.detail = qrPollDetail(classified, result.json, result.status);
    pending.lastResult = view;
    persistQrState();
    return view;
  }
  if (classified.status === 'confirmed') {
    if (classified.redirect) {
      await followRedirects(classified.redirect, PASSPORT_HEADERS, pending.cookies);
    }
    if (shouldCommitQrSession(classified, pending.cookies) && saveWebSession(pending.cookies)) {
      qrPending.delete(token);
      persistQrState();
      return { status: 'success', message: '登录成功' };
    }
    const waiting = { status: 'scanned', message: '已确认,正在领取登录态…', signer: true };
    pending.lastResult = waiting;
    persistQrState();
    return { ...waiting, detail: qrPollDetail(classified, result.json, result.status) };
  }
  const view = nextQrPollView(classified, pending.lastResult);
  view.detail = qrPollDetail(classified, result.json, result.status);
  if (result.signed) view.signer = true;
  if (view.status === 'expired') qrPending.delete(token);
  else pending.lastResult = view;
  persistQrState();
  return view;
}

async function createQrLogin() {
  const device = passportDevice();
  const search = passportQuery({
    ...device, next: 'https://api.qishui.com',
    need_logo: 'false', need_short_url: 'false', is_frontier: 'false',
  });
  const result = await passportHttp('GET', `${API_BASE}/passport/web/get_qrcode/?${search}`, { cookies: {} });
  const data = result.json?.data || {};
  if (!data.token) throw new Error(result.json?.message || `get_qrcode failed (${result.status})`);
  qrPending.set(data.token, {
    cookies: result.cookies, ...device,
    lastCheck: 0, cooldownUntil: 0,
    lastResult: { status: 'waiting', message: '等待扫码' },
    createdAt: Date.now(),
  });
  setTimeout(() => {
    qrPending.delete(data.token);
    persistQrState();
  }, QR_PENDING_TTL_MS);
  persistQrState();
  const scanUrl = scanLoginUrl({
    token: data.token,
    passportUrl: data.qrcode_index_url || data.web_url || '',
    os: isMac ? 'Mac' : 'Windows',
    computerName: scanLoginComputerName(os.hostname()),
  });
  return {
    token: data.token,
    qrcode: qrSvgDataUrl(scanUrl),
    url: scanUrl,
    hint: qrScanHint(data),
  };
}

async function pollQrLogin(token, { peek = false } = {}) {
  const pending = qrPending.get(token);
  if (!pending) return { status: 'expired', message: '二维码已过期,请重新生成' };
  const now = Date.now();
  if (peek) return pending.lastResult || { status: 'waiting', message: '等待扫码' };
  if (pending.preferSigner && pending.signedAt && now - pending.signedAt < 15000) {
    return pending.lastResult || { status: 'waiting', message: '等待扫码' };
  }
  if (qrPollShouldWait(now, pending.lastCheck, pending.cooldownUntil)) {
    return pending.lastResult || { status: 'waiting', message: '等待扫码' };
  }
  pending.lastCheck = now;
  persistQrState();
  const spec = qrPollSpec(token);
  let result = await passportHttp('POST', spec.postUrl, { cookies: pending.cookies, body: spec.body });
  if (shouldFallbackToGet(result)) {
    result = await passportHttp('GET', spec.getUrl, { cookies: pending.cookies });
  }
  return applyQrPollPayload(token, result);
}

// Resolve an online play URL for a track via the web track_v2 endpoint.
// The CDN URL embeds signed params, so playback is proxied through us.
const onlineCache = new Map(); // trackId → { info, at }

async function resolveOnlineTrack(trackId, opts = {}) {
  const hit = onlineCache.get(trackId);
  if (!opts.fresh && hit && Date.now() - hit.at < 25 * 60 * 1000) return hit.info;
  if (!webSession?.cookie) return null;
  const result = await new Promise(resolve => {
    https.get(`${API_BASE}/luna/pc/track_v2?track_id=${trackId}&media_type=track&aid=386088&device_platform=web&channel=pc_web`, {
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
        'referer': 'https://luna-web.douyin.com/',
        cookie: webSession.cookie,
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        try { resolve({ status: res.statusCode, json: JSON.parse(text) }); }
        catch (_) { resolve({ status: res.statusCode, json: null, text }); }
      });
    }).on('error', () => resolve({ status: 0, json: null }));
  });
  if (result.status !== 200 || !result.json) return null;
  const track = result.json?.track_player?.track
    || result.json?.data?.track_player?.track
    || result.json?.track
    || result.json?.data?.track;
  const candidates = [];
  const push = (rawUrl, quality, format, bitrate, size) => {
    if (!rawUrl) return;
    let url = String(rawUrl).trim();
    if (!/^https?:\/\//.test(url)) {
      try { url = Buffer.from(url, 'base64').toString('utf8'); } catch (_) { return; }
      if (!/^https?:\/\//.test(url)) return;
    }
    candidates.push({ url, quality: quality || '', format: format || 'm4a', bitrate: bitrate || 0, size: size || 0 });
  };
  for (const item of track?.audio_info?.play_info_list || []) {
    push(item.main_play_url, item.quality, item.format, item.bitrate, item.size);
  }
  for (const item of track?.play_info_list || []) {
    push(item.main_play_url, item.quality, item.format, item.bitrate, item.size);
  }
  // video_model arrives as a JSON string (sometimes double-encoded);
  // walk it for any stream entries
  let model = result.json?.track_player?.video_model ?? result.json?.data?.track_player?.video_model;
  for (let depth = 0; depth < 3 && typeof model === 'string'; depth += 1) {
    try { model = JSON.parse(model); } catch (_) { model = null; break; }
  }
  const walk = node => {
    if (!node || typeof node !== 'object') return;
    if (node.main_url || node.main_play_url) {
      push(node.main_url || node.main_play_url, node.video_meta?.quality || node.quality, 'm4a', node.video_meta?.bitrate || node.bitrate, node.video_meta?.size || node.size);
    }
    for (const value of Object.values(node)) walk(value);
  };
  walk(model);
  if (!candidates.length) return null;
  candidates.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
  // 与 ttnet resolve 同构的返回:ok + 元数据 + audio_effects——同步建档的
  // 回落路径(扫码会话)靠它补全 name/artist/album/duration/cover/effects;
  // preview 判定与 ttnet 一致(码率×时长比对,识别 VIP 60s 试听)
  const trackSeconds = (Number(track?.duration) || 0) / 1000;
  const streamSeconds = candidates[0].bitrate ? (candidates[0].size * 8) / candidates[0].bitrate : 0;
  const info = {
    ...candidates[0], trackId, ok: true,
    name: track?.name || '',
    artist: (track?.artists || []).map(a => a.name).filter(Boolean).join(' / '),
    album: track?.album?.name || '',
    duration: Number(track?.duration) || 0,
    cover: track?.album?.url_cover || null,
    effects: result.json?.track_player?.audio_effects
      || result.json?.data?.track_player?.audio_effects || null,
    preview: trackSeconds > 30 && streamSeconds > 0 && streamSeconds < trackSeconds * 0.6,
  };
  onlineCache.set(trackId, { info, at: Date.now() });
  return info;
}

// ---------------------------------------------------------------- store set structure (playlists in a library)
// stores/<名>/set.json:{ v:1, playlists:[{ name, icon(dataURL|null), songs:[trackId…] }] }
// songs 顺序即歌单内排序;不存在 set.json 时库视图全为「未分组」。
const exportJobs = new Map();      // 导出任务(jobId → { status, phase, done, total, zipPath, size, … })
function readStoreSet(name) {
  try {
    const p = path.join(storeDir(name), 'set.json');
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (raw?.v === 1 && Array.isArray(raw.playlists)) return raw;
  } catch (_) {}
  return null;
}
function writeStoreSet(name, set) {
  try { fs.writeFileSync(path.join(storeDir(name), 'set.json'), JSON.stringify(set)); } catch (_) {}
}
// 从 set.json 的所有歌单里移除曲目 id(keep consistency on remove-track)
function removeFromStoreSet(name, trackId) {
  const set = readStoreSet(name);
  if (!set) return;
  let changed = false;
  for (const pl of set.playlists) {
    const before = pl.songs.length;
    pl.songs = pl.songs.filter(id => id !== trackId);
    if (pl.songs.length !== before) changed = true;
  }
  if (changed) writeStoreSet(name, set);
}

// Online playback cache: CDN streams are CENC-encrypted; downloads go into a
// Downloads go into a persistent, resumable store; once complete we decrypt to
// a plain M4A (moov first) and keep it — next session the track plays instantly and
// shows the same 缓存 badge as client-cached songs.
// Cache store, organized as switchable named sets under stores/:
//   stores/<name>/{<trackId>.m4a,.json,.part,.jpg}
// 库只来自用户主动操作(同步客户端缓存/导入 ZIP/新建);没有自动积累的库。
// stores/.transient 是隐藏暂存(不入列表):加密在线歌播放需要 下载→解密→
// m4a 的管道,产物落这里 —— 可丢弃的基础设施,不是库。
const STORES_ROOT = path.join(DECRYPT_DIR, 'stores');
const ACTIVE_STORE_FILE = path.join(DECRYPT_DIR, 'active-store.json');
const TRANSIENT_STORE = '.transient';
let STORE_DIR = path.join(STORES_ROOT, TRANSIENT_STORE);
const storeMeta = new Map();        // trackId → { size, downloaded, spade, complete }
const setNameOk = name => /^[\w\u4e00-\u9fa5][\w\u4e00-\u9fa5 -]{0,31}$/.test(name) && !/[\/]/.test(name);

// Custom store locations: stores.json maps a set name → absolute dir for
// libraries created outside STORES_ROOT. Every store path lookup MUST go
// through storeDir() — never path.join(STORES_ROOT, name) directly.
const STORES_INDEX_FILE = path.join(DECRYPT_DIR, 'stores.json');
let storesIndex = null; // name → { path }
function loadStoresIndex() {
  if (storesIndex) return storesIndex;
  storesIndex = new Map();
  try {
    const data = JSON.parse(fs.readFileSync(STORES_INDEX_FILE, 'utf8'));
    for (const [name, info] of Object.entries(data || {})) {
      if (setNameOk(name) && typeof info?.path === 'string' && info.path) storesIndex.set(name, { path: info.path });
    }
  } catch (_) {}
  return storesIndex;
}
function saveStoresIndex() {
  try {
    fs.mkdirSync(DECRYPT_DIR, { recursive: true });
    fs.writeFileSync(STORES_INDEX_FILE, JSON.stringify(Object.fromEntries(loadStoresIndex())));
  } catch (_) {}
}
function storeDir(name) {
  return loadStoresIndex().get(name)?.path || path.join(STORES_ROOT, name);
}
function storeExists(name) {
  return setNameOk(name) && fs.existsSync(storeDir(name));
}

// ---------------------------------------------------------------- local lyrics
// A cache library may carry lyric files next to its .m4a files. Accepted
// extensions mirror the parser, and both "<id>.lrc" and "lyrics/<id>.lrc"
// layouts work so imported packages do not need a converter.
const LOCAL_LYRIC_EXTS = ['lrc', 'vtt', 'ttml', 'qrc', 'yrc', 'krc', 'txt'];
const LOCAL_LYRIC_SUBDIRS = ['', 'lyrics', 'Lyrics', 'lrc', 'LRC'];

function localLyricDirs(setParam) {
  const dirs = [];
  if (setParam && setNameOk(setParam) && !setParam.startsWith('.')) dirs.push(storeDir(setParam));
  dirs.push(STORE_DIR);
  return [...new Set(dirs.map(dir => path.resolve(dir)))];
}

function readTextIfSmall(file, maxBytes = 2 * 1024 * 1024) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > maxBytes) return '';
    return fs.readFileSync(file, 'utf8');
  } catch (_) { return ''; }
}

function readLocalLyrics(trackId, setParam = '') {
  const id = String(trackId || '');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return null;
  for (const dir of localLyricDirs(setParam)) {
    for (const sub of LOCAL_LYRIC_SUBDIRS) {
      const base = sub ? path.join(dir, sub) : dir;
      for (const ext of LOCAL_LYRIC_EXTS) {
        for (const name of [`${id}.${ext}`, `${id}.lyrics.${ext}`]) {
          const file = path.join(base, name);
          const text = readTextIfSmall(file);
          if (!text.trim()) continue;
          // Optional translation sidecar: <id>.t.lrc / <id>.translation.lrc / <id>.zh.lrc
          let translation = '';
          for (const suffix of ['t', 'translation', 'zh', 'cn']) {
            translation ||= readTextIfSmall(path.join(base, `${id}.${suffix}.${ext}`));
          }
          let built = null;
          try { built = parseLyricFile(text, name, { translation }); } catch (_) { built = null; }
          if (built?.lines?.length) return { ...markChorus(built), source: 'local' };
        }
      }
    }
  }
  return null;
}

function readCachedLyrics(trackId) {
  try {
    const cached = JSON.parse(fs.readFileSync(path.join(DECRYPT_DIR, 'lyrics', `${trackId}.json`), 'utf8'));
    if (cached?.v === 2 && Array.isArray(cached.lines) && cached.lines.length) return cached;
  } catch (_) {}
  return null;
}

// ---------------------------------------------------------------- amll-ttml-db fallback
// When the official payload has no per-word timings (plain LRC), try the
// community TTML database (CC0). Static files on GitHub, no API: a ~6 MB
// JSONL index (cached on disk 24h, in memory 6h) plus one TTML per song.
// raw.githubusercontent.com times out on some networks, so every fetch walks
// a priority list of mirrors with short timeouts. Failures resolve null and
// are negatively cached per track for 30 min — never retried in a hot loop.
const TTML_DIR = path.join(DECRYPT_DIR, 'ttml-db');
const TTML_INDEX_FILE = path.join(TTML_DIR, 'ncm-index.jsonl');
const TTML_DISK_TTL = 24 * 60 * 60 * 1000;
const TTML_MEM_TTL = 6 * 60 * 60 * 1000;
const TTML_MISS_TTL = 30 * 60 * 1000;
let ttmlIndexMem = { index: null, at: 0 };
let ttmlIndexPending = null;
const ttmlMissCache = new Map();

function fetchTextFromUrls(urls, timeoutMs = 6000, maxBytes = 16 * 1024 * 1024) {
  const attempt = i => new Promise(resolve => {
    if (i >= urls.length) { resolve(''); return; }
    let settled = false;
    const done = value => { if (!settled) { settled = true; resolve(value); } };
    let req;
    try {
      req = https.get(urls[i], { headers: { 'user-agent': 'qsyy-ttml-db' } }, res => {
        if (res.statusCode !== 200) { res.resume(); done(null); return; }
        let size = 0;
        const chunks = [];
        res.on('data', chunk => {
          size += chunk.length;
          if (size > maxBytes) { try { req.destroy(); } catch (_) {} done(null); return; }
          chunks.push(chunk);
        });
        res.on('end', () => done(Buffer.concat(chunks).toString('utf8')));
        res.on('error', () => done(null));
      });
    } catch (_) { done(null); return; }
    req.on('error', () => done(null));
    req.setTimeout(timeoutMs, () => { try { req.destroy(); } catch (_) {} done(null); });
  }).then(text => (text ? text : attempt(i + 1)));
  return attempt(0);
}

async function loadTtmlIndex() {
  if (ttmlIndexMem.index && Date.now() - ttmlIndexMem.at < TTML_MEM_TTL) return ttmlIndexMem.index;
  if (ttmlIndexPending) return ttmlIndexPending;
  ttmlIndexPending = (async () => {
    let text = '';
    try {
      const stat = fs.statSync(TTML_INDEX_FILE);
      if (stat.isFile() && Date.now() - stat.mtimeMs < TTML_DISK_TTL) {
        text = fs.readFileSync(TTML_INDEX_FILE, 'utf8');
      }
    } catch (_) {}
    if (!text) {
      text = await fetchTextFromUrls(ttmlIndexUrls(), 10000);
      if (text) {
        try {
          fs.mkdirSync(TTML_DIR, { recursive: true });
          fs.writeFileSync(TTML_INDEX_FILE, text);
        } catch (_) {}
      }
    }
    if (!text) return null;
    const index = parseTtmlIndex(text);
    ttmlIndexMem = { index, at: Date.now() };
    return index;
  })().finally(() => { ttmlIndexPending = null; });
  return ttmlIndexPending;
}

// Track metadata for the lookup: the browser's now-playing snapshot first,
// then the now-playing POST body itself (same request carries title/artist).
function ttmlQueryMeta(trackId, input = {}) {
  if (nowPlayingState.trackId === String(trackId) && nowPlayingState.title) {
    return { title: nowPlayingState.title, artist: nowPlayingState.artist };
  }
  const title = cleanText(input.title);
  if (title) return { title, artist: cleanText(input.artist) };
  // Incremental-store metadata carries the track name for library songs that
  // are not the current now-playing snapshot.
  const stored = storeMeta.get(String(trackId));
  const storedTitle = cleanText(stored?.name || stored?.title);
  return storedTitle ? { title: storedTitle, artist: cleanText(stored?.artist) } : null;
}

async function fetchTtmlLyrics(trackId, meta, { file = '', fresh = false } = {}) {
  const explicit = isSafeTtmlFile(file) ? file : '';
  if (!explicit && !meta?.title) return null;
  // fresh=1 (user-forced refresh) retries even a negatively cached track.
  if (!fresh) {
    const miss = ttmlMissCache.get(trackId);
    if (miss && Date.now() - miss < TTML_MISS_TTL) return null;
  }
  let built = null;
  try {
    let target = explicit;
    let author = '';
    if (!target) {
      const index = await loadTtmlIndex();
      const entry = index && matchTtmlEntry(index, meta);
      if (entry) { target = entry.file; author = entry.author || ''; }
    }
    if (target) {
      const text = await fetchTextFromUrls(ttmlFileUrls(target));
      if (text) {
        const parsed = parseLyricFile(text, `${trackId}.ttml`);
        if (hasWordTimings(parsed)) built = { ...parsed, ttmlAuthor: author, ttmlFile: target };
      }
    }
  } catch (_) { built = null; }
  if (!built && !explicit) ttmlMissCache.set(trackId, Date.now());
  return built;
}

// Manual match: apply a user-picked community TTML file to a track. Wins over
// the auto matcher because it overwrites the same on-disk lyrics cache.
async function applyTtmlFile(trackId, file) {
  if (!isSafeTtmlFile(file)) return { ok: false, error: 'bad file' };
  const built = await fetchTtmlLyrics(trackId, null, { file, fresh: true });
  if (!built) return { ok: false, error: 'fetch-failed' };
  writeLyricsCache(trackId, built);
  ttmlMissCache.delete(trackId);
  return { ok: true, ...built, source: 'ttml-db' };
}

// ---------------------------------------------------------------- Folia-compatible lyric API
// Read-only loopback endpoint mirroring Folia's GET /v1/lyric contract so
// external lyric widgets / status-bar plugins can consume qsyy playback.
// 200 + JSON null when nothing is playing or no lyrics are loaded.
//
// Dirty-gated like the SSE streams: the (potentially large) lyric body is
// serialized once per state change, not per poll. `nowPlayingState.updatedAt`
// only advances on POSTs, so idle polling costs zero serialization. ETag lets
// well-behaved pollers short-circuit to 304.
let foliaLyricCache = { at: -1, body: 'null', etag: '"0"' };
function foliaLyricBody() {
  if (foliaLyricCache.at !== nowPlayingState.updatedAt) {
    const payload = nowPlayingPayload();
    const body = JSON.stringify(buildFoliaLyricPayload({ track: payload.track, lyrics: payload.lyrics }));
    foliaLyricCache = { at: nowPlayingState.updatedAt, body, etag: `"${nowPlayingState.updatedAt}-${body.length}"` };
  }
  return foliaLyricCache;
}
function foliaLyricResponse(request, response) {
  const cache = foliaLyricBody();
  if (request.headers['if-none-match'] === cache.etag) {
    response.writeHead(304, { etag: cache.etag, 'access-control-allow-origin': '*' }).end();
    return;
  }
  response.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-cache',
    etag: cache.etag,
    'access-control-allow-origin': '*',
  });
  response.end(cache.body);
}

// Same dirty gate for the OBS polling endpoints. Two variants (with/without
// lyrics) because obs-folia polls ?lyrics=0 at 320ms while other overlays
// want the full snapshot.
const nowPlayingJsonCache = new Map();
function nowPlayingJson(variant) {
  const hit = nowPlayingJsonCache.get(variant);
  if (hit && hit.at === nowPlayingState.updatedAt) return hit;
  let payload;
  if (variant === 'current') {
    // /api/lyrics/current keeps its historical slim shape.
    const full = nowPlayingPayload();
    payload = { ok: true, track: full.track, position: full.position, playing: full.playing, updatedAt: full.updatedAt, lyrics: full.lyrics };
  } else {
    payload = nowPlayingPayload(variant === 'full');
  }
  const body = JSON.stringify(payload);
  const entry = { at: nowPlayingState.updatedAt, body, etag: `"${nowPlayingState.updatedAt}-${variant}-${body.length}"` };
  nowPlayingJsonCache.set(variant, entry);
  return entry;
}
function sendCachedJson(request, response, entry) {
  if (request.headers['if-none-match'] === entry.etag) {
    response.writeHead(304, { etag: entry.etag, 'access-control-allow-origin': '*' }).end();
    return;
  }
  response.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-cache',
    etag: entry.etag,
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
  });
  response.end(entry.body);
}

// Sidecars that travel with a library package. Local lyrics win over the
// online cache; translations (`.t.lrc` etc.) ride along as separate entries.
const LYRIC_EXPORT_EXTS = LOCAL_LYRIC_EXTS;
const LYRIC_ENTRY_RE = new RegExp(`^\\d+(?:\\.(?:t|translation|zh|cn))?\\.(${LYRIC_EXPORT_EXTS.join('|')})$`, 'i');
const TAR_ENTRY_RE = new RegExp(`^(\\d+\\.(m4a|json|part|jpg|effect\\.json|(?:t\\.|translation\\.|zh\\.|cn\\.)?(?:${LYRIC_EXPORT_EXTS.join('|')}))|cover\\.(jpg|jpeg|png|webp))$`, 'i');
function collectLyricEntries(trackId, dir) {
  const id = String(trackId || '');
  if (!/^\d+$/.test(id)) return [];
  const out = [];
  const seen = new Set();
  const add = (file, name) => {
    if (seen.has(name)) return;
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return;
      seen.add(name);
      out.push({ name, data: fs.readFileSync(file), deflate: true });
    } catch (_) {}
  };
  for (const sub of LOCAL_LYRIC_SUBDIRS) {
    const base = sub ? path.join(dir, sub) : dir;
    for (const ext of LYRIC_EXPORT_EXTS) {
      add(path.join(base, `${id}.${ext}`), `${id}.${ext}`);
      for (const suffix of ['t', 'translation', 'zh', 'cn']) {
        add(path.join(base, `${id}.${suffix}.${ext}`), `${id}.${suffix}.${ext}`);
      }
    }
  }
  if (!out.length) {
    add(path.join(DECRYPT_DIR, 'lyrics', `${id}.lrc`), `${id}.lrc`);
  }
  return out;
}

// ---------------------------------------------------------------- now playing (external API / OBS)
// The browser owns playback, so it POSTs a small snapshot on track changes,
// play/pause, seeks and every few seconds. The server keeps the latest state
// in memory and exposes it read-only for OBS overlays and local integrations.
const nowPlayingState = {
  trackId: '', title: '', artist: '', album: '', cover: '',
  duration: 0, position: 0, playing: false, updatedAt: 0,
  shuffle: false, repeat: 'off', volume: 0.9, queueIndex: 0, queueLength: 0,
  spectrum: null, lyrics: null, lyricsTrackId: '',
};
const TEXT_LIMIT = 500;
const cleanText = value => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, TEXT_LIMIT);
const cleanNumber = value => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, n) : 0;
};
const cleanCover = value => {
  const text = cleanText(value);
  return text.startsWith('/') || /^https:\/\//i.test(text) ? text : '';
};
const validLyricsPayload = value => Boolean(
  value && typeof value === 'object' && Array.isArray(value.lines) && value.lines.length <= 5000
  && value.lines.every(line => line && typeof line === 'object' && Number.isFinite(Number(line.ms))),
);

function updateNowPlaying(input = {}) {
  const trackId = cleanText(input.trackId).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 128);
  const changed = trackId !== nowPlayingState.trackId;
  if (changed) {
    nowPlayingState.trackId = trackId;
    nowPlayingState.title = '';
    nowPlayingState.artist = '';
    nowPlayingState.album = '';
    nowPlayingState.cover = '';
    nowPlayingState.duration = 0;
    nowPlayingState.position = 0;
    nowPlayingState.spectrum = null;
    nowPlayingState.lyrics = null;
    nowPlayingState.lyricsTrackId = '';
  }
  if (input.title !== undefined) nowPlayingState.title = cleanText(input.title);
  if (input.artist !== undefined) nowPlayingState.artist = cleanText(input.artist);
  if (input.album !== undefined) nowPlayingState.album = cleanText(input.album);
  if (input.cover !== undefined) nowPlayingState.cover = cleanCover(input.cover);
  if (input.duration !== undefined) nowPlayingState.duration = cleanNumber(input.duration);
  if (input.position !== undefined) nowPlayingState.position = cleanNumber(input.position);
  if (input.playing !== undefined) nowPlayingState.playing = Boolean(input.playing);
  if (input.shuffle !== undefined) nowPlayingState.shuffle = Boolean(input.shuffle);
  if (input.repeat === 'off' || input.repeat === 'all' || input.repeat === 'one') nowPlayingState.repeat = input.repeat;
  if (input.volume !== undefined) nowPlayingState.volume = Math.max(0, Math.min(1, cleanNumber(input.volume)));
  if (input.queueIndex !== undefined) nowPlayingState.queueIndex = Math.round(cleanNumber(input.queueIndex));
  if (input.queueLength !== undefined) nowPlayingState.queueLength = Math.round(cleanNumber(input.queueLength));
  if (Array.isArray(input.spectrum)) {
    nowPlayingState.spectrum = input.spectrum.slice(0, 64).map(value => {
      const n = Number(value);
      return Number.isFinite(n) ? Math.max(0, Math.min(255, Math.round(n))) : 0;
    });
  } else if (input.spectrum === null) {
    nowPlayingState.spectrum = null;
  }
  nowPlayingState.updatedAt = Date.now();
  if (validLyricsPayload(input.lyrics)) {
    nowPlayingState.lyrics = markChorus(input.lyrics);
    nowPlayingState.lyricsTrackId = trackId;
  } else if (trackId && nowPlayingState.lyricsTrackId !== trackId) {
    const local = readLocalLyrics(trackId, cleanText(input.set));
    const cached = local || readCachedLyrics(trackId);
    if (cached) {
      nowPlayingState.lyrics = markChorus(cached);
      nowPlayingState.lyricsTrackId = trackId;
    }
  }
}

function nowPlayingPayload(includeLyrics = true) {
  return {
    ok: true,
    track: {
      id: nowPlayingState.trackId,
      title: nowPlayingState.title,
      artist: nowPlayingState.artist,
      album: nowPlayingState.album,
      cover: nowPlayingState.cover,
      duration: nowPlayingState.duration,
    },
    position: nowPlayingState.position,
    playing: nowPlayingState.playing,
    shuffle: nowPlayingState.shuffle,
    repeat: nowPlayingState.repeat,
    volume: nowPlayingState.volume,
    queueIndex: nowPlayingState.queueIndex,
    queueLength: nowPlayingState.queueLength,
    updatedAt: nowPlayingState.updatedAt,
    spectrum: nowPlayingState.spectrum,
    lyricsTrackId: nowPlayingState.lyricsTrackId,
    lyrics: includeLyrics ? nowPlayingState.lyrics : undefined,
  };
}

// ---------------------------------------------------------------- player control (OBS → main app)
// The browser page owns the audio element, so the OBS overlay cannot drive it
// directly. It POSTs an action here; the page polls a small, expiring log and
// executes it. Commands are intentionally ephemeral: an OBS scene left open
// overnight must not replay yesterday's pause press when the page reloads.
const playerControl = createPlayerControlHub({ ttl: 15000, limit: 64 });
const playerControlClients = new Set();

function broadcastPlayerCommand(command) {
  const payload = `data: ${JSON.stringify({ ok: true, seq: playerControl.seq, commands: [command] })}\n\n`;
  for (const client of playerControlClients) {
    try { client.write(payload); } catch (_) { playerControlClients.delete(client); }
  }
}

function sameOriginControl(request) {
  const origin = request.headers.origin;
  if (!origin) return true; // curl / native shells
  try {
    return new URL(origin).host === (request.headers.host || '');
  } catch (_) {
    return false;
  }
}

const playerQueueState = { index: 0, items: [], updatedAt: 0 };
const cleanQueueItem = item => ({
  id: cleanText(item?.id).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 128),
  title: cleanText(item?.title),
  artist: cleanText(item?.artist),
  cover: cleanCover(item?.cover),
  duration: cleanNumber(item?.duration),
});
const updatePlayerQueue = input => {
  const items = (Array.isArray(input?.items) ? input.items : [])
    .slice(0, 1000)
    .map(cleanQueueItem)
    .filter(item => item.title);
  playerQueueState.items = items;
  playerQueueState.index = Math.max(0, Math.min(items.length - 1, Math.round(cleanNumber(input?.index))));
  playerQueueState.updatedAt = Date.now();
  // Keep the read-only now-playing snapshot in step even if the page has not
  // sent its next progress tick yet.
  nowPlayingState.queueIndex = playerQueueState.index;
  nowPlayingState.queueLength = items.length;
};
// 自定义位置:用户选的是父目录,库按名在其下建子目录。校验:可创建可写、
// 不能落在已有库内部;指向默认 STORES_ROOT 时回落默认(不写注册表)。
function resolveStoreParent(rawDir) {
  const raw = String(rawDir || '').trim();
  if (!raw) return { parent: STORES_ROOT };
  let expanded = raw;
  if (expanded === '~') expanded = os.homedir();
  else if (expanded.startsWith('~/') || expanded.startsWith('~\\')) expanded = path.join(os.homedir(), expanded.slice(2));
  if (!path.isAbsolute(expanded)) return { error: '路径无效,需为绝对路径' };
  const parent = path.resolve(expanded);
  // 落在 STORES_ROOT 内部(而非它本身)会让父目录被误当成一个库
  if (parent.startsWith(path.resolve(STORES_ROOT) + path.sep)) return { error: '保存位置不能在默认库目录内部' };
  for (const name of listStoreDirs()) {
    const d = storeDir(name);
    if (parent === d || parent.startsWith(d + path.sep)) return { error: '不能选在已有缓存库内部' };
  }
  try {
    fs.mkdirSync(parent, { recursive: true });
    fs.accessSync(parent, fs.constants.W_OK);
  } catch (_) { return { error: '目录不存在或不可写' }; }
  if (parent === path.resolve(STORES_ROOT)) return { parent: STORES_ROOT };
  return { parent };
}
function registerStorePath(name, dir) {
  if (path.resolve(dir) === path.resolve(path.join(STORES_ROOT, name))) return;
  loadStoresIndex().set(name, { path: dir });
  saveStoresIndex();
}

(function initStores() {
  try {
    fs.mkdirSync(STORES_ROOT, { recursive: true });
    const legacy = path.join(DECRYPT_DIR, 'online');
    if (fs.existsSync(legacy) && !fs.existsSync(path.join(STORES_ROOT, TRANSIENT_STORE))) {
      try { fs.renameSync(legacy, path.join(STORES_ROOT, TRANSIENT_STORE)); } catch (_) {}
    }
    // 历史自动库(自动缓存/default)降级为隐藏暂存 —— 不再以库的面目存在
    for (const old of ['自动缓存', 'default']) {
      const dir = path.join(STORES_ROOT, old);
      if (!fs.existsSync(dir)) continue;
      const target = path.join(STORES_ROOT, TRANSIENT_STORE);
      if (!fs.existsSync(target)) {
        try { fs.renameSync(dir, target); } catch (_) {}
      } else {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
      }
    }
    let active = TRANSIENT_STORE;
    try { active = JSON.parse(fs.readFileSync(ACTIVE_STORE_FILE, 'utf8')).name || TRANSIENT_STORE; } catch (_) {}
    if (['default', '自动缓存'].includes(active)) active = TRANSIENT_STORE;
    if (setNameOk(active) && !active.startsWith('.') && fs.existsSync(storeDir(active))) {
      STORE_DIR = storeDir(active);
    } else {
      // 指向的库已被删:指向隐藏暂存(不建盘,在线播放按需建)—— 用户没
      // 显式「设为写入库」之前,显式保存会被 /api/store/cache 拒绝
      STORE_DIR = path.join(STORES_ROOT, TRANSIENT_STORE);
    }
    try { fs.writeFileSync(ACTIVE_STORE_FILE, JSON.stringify({ name: path.basename(STORE_DIR) })); } catch (_) {}
  } catch (_) {}
})();

// 现存缓存库名(排序稳定):默认目录下的库 + 注册表里的自定义位置库(并集)。
// 点前缀目录是基础设施(如 .transient),不是库。
function listStoreDirs() {
  const out = [];
  try {
    for (const d of fs.readdirSync(STORES_ROOT)) {
      if (d.startsWith('.')) continue;
      try { if (fs.statSync(path.join(STORES_ROOT, d)).isDirectory()) out.push(d); } catch (_) {}
    }
  } catch (_) {}
  for (const [name, info] of loadStoresIndex()) {
    if (out.includes(name)) continue;
    try { if (fs.statSync(info.path).isDirectory()) out.push(name); } catch (_) {}
  }
  out.sort();
  return out;
}

// 向指定库入档:合并元数据(只填空,不降级已有值),封面下载落为 <id>.jpg
const syncJobs = new Map();         // 同步客户端缓存为库的任务进度
async function recordStoreTrack(dir, item) {
  const id = String(item?.id || '');
  if (!/^\d+$/.test(id)) return false;
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  const metaPath = path.join(dir, `${id}.json`);
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) || {}; } catch (_) {}
  const before = JSON.stringify(meta);
  meta.trackId = id;
  if (item.complete === true) meta.complete = true;
  if (meta.complete !== true) meta.complete = false;   // 仅记录(在线态)条目显式置 false
  if (item.preview === true) meta.preview = true;
  if (!meta.size && Number(item.size)) meta.size = Number(item.size);
  if (!meta.quality && item.quality) meta.quality = String(item.quality);
  // 音效 configUrl 会被上游轮换:有新值即刷新(其余字段仍只填空不覆盖)
  if (item.effects?.intelligent) meta.effects = { intelligent: String(item.effects.intelligent) };
  if (!meta.name && item.name) meta.name = String(item.name);
  if (!meta.artist && item.artist) meta.artist = String(item.artist);
  if (!meta.album && item.album) meta.album = String(item.album);
  if (!meta.duration && Number(item.duration)) meta.duration = Number(item.duration);
  if (JSON.stringify(meta) !== before) {
    fs.writeFileSync(metaPath, JSON.stringify(meta));
    // storeMeta 只镜像活动库 —— 写入其他库目录时不能污染当前视图
    if (path.resolve(dir) === path.resolve(STORE_DIR)) storeMeta.set(id, { ...(storeMeta.get(id) || {}), ...meta });
  }
  const coverPath = path.join(dir, `${id}.jpg`);
  if (item.cover && !fs.existsSync(coverPath)) {
    const buf = await downloadImage(String(item.cover));
    if (buf) fs.writeFileSync(coverPath, buf);
  }
  return true;
}

function activeStoreName() { return path.basename(STORE_DIR); }

function switchStore(name) {
  STORE_DIR = storeDir(name);
  try { fs.mkdirSync(STORE_DIR, { recursive: true }); } catch (_) {}
  try { fs.writeFileSync(ACTIVE_STORE_FILE, JSON.stringify({ name })); } catch (_) {}
  downloadQueue.length = 0;
  cacheJobs.clear();
  storeMeta.clear();
  loadStoreMeta();
}
const downloadQueue = [];           // { trackId, lane, resolve }
// 在线缓存任务的显式状态。进度为 0 的失败任务以前不会出现在进度流里，
// 前端只能一直转圈。phase: queued | running | failed
const cacheJobs = new Map();
const cacheInflight = new Map();    // trackId → { promise, job }
const CACHE_IDLE_MS = 25000;

function touchCacheJob(trackId, patch) {
  const id = String(trackId);
  const prev = cacheJobs.get(id) || { phase: 'queued', progress: 0, error: '' };
  const next = { ...prev, ...patch };
  if (next.phase === 'done' && storeStatus(id)?.complete) cacheJobs.delete(id);
  else cacheJobs.set(id, next);
  for (const wake of progressWakers) wake();
}

function progressSnapshot() {
  const all = {};
  let activeCount = 0;
  for (const id of storeMeta.keys()) {
    const status = storeStatus(id);
    if (!status) continue;
    const job = cacheJobs.get(id);
    if (!(status.complete || status.progress > 0 || job)) continue;
    const phase = job?.phase || (status.complete ? 'done' : 'running');
    all[id] = { ...status, phase, error: job?.error || '' };
    if (!status.complete && (phase === 'queued' || phase === 'running')) activeCount += 1;
  }
  for (const [id, job] of cacheJobs) {
    if (all[id]) continue;
    all[id] = {
      complete: false,
      progress: job.progress || 0,
      preview: false,
      phase: job.phase,
      error: job.error || '',
    };
    if (job.phase === 'queued' || job.phase === 'running') activeCount += 1;
  }
  return { all, activeCount };
}
const effectConfigs = new Map();     // configUrl → parsed DSP chain (capped; each config is a few KB)
function cacheEffectConfig(url, config) {
  effectConfigs.set(url, config);
  if (effectConfigs.size > 24) effectConfigs.delete(effectConfigs.keys().next().value);
}

// 抓音效 DSP 配置 JSON(仅 *.qishui.com,内存去重)。effect-config 路由与
// 库内音效本体存档共用;任何失败返回 null。
function fetchEffectConfig(target) {
  return new Promise(resolve => {
    const raw = String(target || '');
    let parsed;
    try {
      parsed = new URL(raw);
      if (!/(^|\.)qishui\.com$/.test(parsed.hostname)) { resolve(null); return; }
    } catch (_) { resolve(null); return; }
    if (effectConfigs.has(raw)) { resolve(effectConfigs.get(raw)); return; }
    const req = https.get(parsed, { headers: { 'user-agent': 'Mozilla/5.0' }, agent: cdnAgent, timeout: 10000 }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        try {
          const config = JSON.parse(Buffer.concat(chunks).toString());
          if (!config || typeof config !== 'object') { resolve(null); return; }
          cacheEffectConfig(raw, config);
          resolve(config);
        } catch (_) { resolve(null); }
      });
    });
    req.on('timeout', () => { try { req.destroy(); } catch (_) {} resolve(null); });
    req.on('error', () => resolve(null));
  });
}

// 库内音效本体存档:<id>.effect.json = { url, config }。以 <id>.json 里存档的
// 最新 URL 为基准——URL 轮换则重抓;URL 已死但旧本体仍在,退回旧配置(过期调校
// 总好过没有音效)。返回可内联下发的 config,或 null。
async function ensureEffectConfigFile(dir, trackId) {
  try {
    let meta = null;
    try { meta = JSON.parse(await fs.promises.readFile(path.join(dir, `${trackId}.json`), 'utf8')); } catch (_) {}
    const configUrl = meta?.effects?.intelligent;
    if (!configUrl) return null;
    const fxPath = path.join(dir, `${trackId}.effect.json`);
    try {
      const saved = JSON.parse(await fs.promises.readFile(fxPath, 'utf8'));
      if (saved?.url === configUrl && saved?.config) return saved.config;
    } catch (_) {}
    const cfg = await fetchEffectConfig(configUrl);
    if (cfg) {
      try { await fs.promises.writeFile(fxPath, JSON.stringify({ url: configUrl, config: cfg })); } catch (_) {}
      return cfg;
    }
    try {
      const saved = JSON.parse(await fs.promises.readFile(fxPath, 'utf8'));
      if (saved?.config) return saved.config;
    } catch (_) {}
    return null;
  } catch (_) { return null; }
}

async function downloadCover(trackId, set, data) {
  if (decodeCover(data)) return data;
  const asImage = buf => {
    if (!buf?.length || buf.length > 6 * 1024 * 1024) return '';
    const value = 'data:image/jpeg;base64,' + buf.toString('base64');
    return decodeCover(value) ? value : '';
  };
  const dirs = new Set();
  if (setNameOk(set)) dirs.add(storeDir(set));
  dirs.add(STORE_DIR);
  for (const name of listStoreDirs()) dirs.add(storeDir(name));
  for (const dir of dirs) {
    try {
      const image = asImage(await fs.promises.readFile(path.join(dir, trackId + '.jpg')));
      if (image) return image;
    } catch {}
  }
  try {
    let resolved = await ttnetResolve(trackId);
    if (!resolved?.cover?.uri && webSession?.cookie) resolved = await resolveOnlineTrack(trackId);
    const cover = resolved?.cover;
    if (cover?.uri) {
      const template = cover.template_prefix ? cover.template_prefix + '-crop-center:600:600.jpg' : 'c5_600x600.jpg';
      for (const prefix of (cover.urls || []).slice(0, 2)) {
        const image = asImage(await downloadImage(prefix + cover.uri + '~' + template));
        if (image) return image;
      }
    }
  } catch {}
  return '';
}

// 官方音效目录(与客户端 lottieRegistry 的 effect 键一致);
// DSP 链与 track_v2 下发的智能音效配置同构,由前端 Web Audio 统一渲染
const EQ = (t, f, q, g) => `${t},${f},${q},${g}`;
const PRESET_EFFECTS = [
  { key: 'bass_enhance', name: '超重低音', config: { chains: [{ enable: true, modes: ['normal'], name: 'chain_normal', nodes: [
    { type: 'gain', enable: true, gain_db: -2.5 },
    { type: 'equalizer', enable: true, band_num: 5, use_preset: 'custom', presets: [{ name: 'custom', enable: true, band_params: [
      EQ('LowShelf', 45, 0.9, 8.5), EQ('Peaking', 90, 1.0, 5), EQ('Peaking', 200, 1.2, -2), EQ('Peaking', 3000, 1.4, 1.5), EQ('HighShelf', 10000, 1.2, 1) ] }] },
    { type: 'drc', enable: true, attack_time: 25, release_time: 180, compressor_threshold: -18, compressor_ratio: 2.5, compressor_knee_width: 4, make_up_gain: 1.5 },
    { type: 'limiter_lookahead_sig', enable: true, ceiling_dB: 0.4, attack_time_ms: 0.0001, release_time_ms: 20, knee_dB: 0.2 },
  ] }] } },
  { key: 'voice_clean', name: '清澈人声', config: { chains: [{ enable: true, modes: ['normal'], name: 'chain_normal', nodes: [
    { type: 'gain', enable: true, gain_db: -1 },
    { type: 'equalizer', enable: true, band_num: 7, use_preset: 'custom', presets: [{ name: 'custom', enable: true, band_params: [
      EQ('HighPass', 75, 0.9, 0), EQ('Peaking', 180, 1.2, -3), EQ('Peaking', 400, 1.4, 2.5), EQ('Peaking', 1600, 1.3, 2), EQ('Peaking', 3200, 1.4, 3), EQ('Peaking', 6500, 1.2, 1), EQ('HighShelf', 12000, 1.2, 1.5) ] }] },
    { type: 'limiter_lookahead_sig', enable: true, ceiling_dB: 0.4, attack_time_ms: 0.0001, release_time_ms: 20, knee_dB: 0.2 },
  ] }] } },
  { key: 'hifi_live', name: '现场', config: { chains: [{ enable: true, modes: ['normal'], name: 'chain_normal', nodes: [
    { type: 'equalizer', enable: true, band_num: 2, use_preset: 'custom', presets: [{ name: 'custom', enable: true, band_params: [
      EQ('Peaking', 150, 1.2, -1.5), EQ('Peaking', 2500, 1.3, 1.5) ] }] },
    { type: 'stereo_width', enable: true, ms_crossfeed_params: { enable: true, width: 1.35, mix_ratio: 0.3, dry_ratio: 0.7, gain: 0 } },
    { type: 'fdn_reverb', enable: true, rt60: 0.45, dry2wet_ratio: 0.22, gain: 0 },
    { type: 'drc', enable: true, attack_time: 30, release_time: 220, compressor_threshold: -20, compressor_ratio: 1.8, compressor_knee_width: 5, make_up_gain: 1 },
  ] }] } },
  { key: 'rock', name: '摇滚', config: { chains: [{ enable: true, modes: ['normal'], name: 'chain_normal', nodes: [
    { type: 'equalizer', enable: true, band_num: 4, use_preset: 'custom', presets: [{ name: 'custom', enable: true, band_params: [
      EQ('LowShelf', 70, 0.9, 4.5), EQ('Peaking', 500, 1.2, -2.5), EQ('Peaking', 1500, 1.2, 1), EQ('HighShelf', 8000, 1.1, 4) ] }] },
    { type: 'drc', enable: true, attack_time: 15, release_time: 120, compressor_threshold: -20, compressor_ratio: 2.8, compressor_knee_width: 4, make_up_gain: 2 },
    { type: 'limiter_lookahead_sig', enable: true, ceiling_dB: 0.4, attack_time_ms: 0.0001, release_time_ms: 20, knee_dB: 0.2 },
  ] }] } },
  { key: 'vinyl', name: '黑胶', config: { chains: [{ enable: true, modes: ['normal'], name: 'chain_normal', nodes: [
    { type: 'equalizer', enable: true, band_num: 5, use_preset: 'custom', presets: [{ name: 'custom', enable: true, band_params: [
      EQ('HighPass', 30, 0.9, 0), EQ('Peaking', 60, 1.0, 1.5), EQ('Peaking', 120, 1.2, 2), EQ('Peaking', 400, 1.3, -1.5), EQ('HighShelf', 11000, 1.2, -3.5) ] }] },
    { type: 'fdn_reverb', enable: true, rt60: 0.25, dry2wet_ratio: 0.06, gain: 0 },
  ] }] } },
  { key: 'vibrant_electronic', name: '动感电音', config: { chains: [{ enable: true, modes: ['normal'], name: 'chain_normal', nodes: [
    { type: 'equalizer', enable: true, band_num: 6, use_preset: 'custom', presets: [{ name: 'custom', enable: true, band_params: [
      EQ('LowShelf', 55, 0.9, 6.5), EQ('Peaking', 120, 1.1, 3), EQ('Peaking', 350, 1.2, -2), EQ('Peaking', 2500, 1.3, 2.5), EQ('Peaking', 6000, 1.2, 3), EQ('HighShelf', 10000, 1.1, 2.5) ] }] },
    { type: 'drc', enable: true, attack_time: 8, release_time: 100, compressor_threshold: -16, compressor_ratio: 3.5, compressor_knee_width: 3, make_up_gain: 2.5 },
    { type: 'limiter_lookahead_sig', enable: true, ceiling_dB: 0.4, attack_time_ms: 0.0001, release_time_ms: 20, knee_dB: 0.2 },
  ] }] } },
  { key: 'stereo_enhance', name: '360环绕', config: { chains: [{ enable: true, modes: ['normal'], name: 'chain_normal', nodes: [
    { type: 'gain', enable: true, gain_db: -1.5 },
    { type: 'stereo_width', enable: true, ms_crossfeed_params: { enable: true, width: 1.8, mix_ratio: 0.45, dry_ratio: 0.55, gain: 0 } },
    { type: 'fdn_reverb', enable: true, rt60: 0.3, dry2wet_ratio: 0.12, gain: 0 },
    { type: 'limiter_lookahead_sig', enable: true, ceiling_dB: 0.4, attack_time_ms: 0.0001, release_time_ms: 20, knee_dB: 0.2 },
  ] }] } },
];

function loadStoreMeta() {
  try {
    fs.mkdirSync(STORE_DIR, { recursive: true });
    for (const file of fs.readdirSync(STORE_DIR)) {
      if (!file.endsWith('.json')) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(STORE_DIR, file), 'utf8'));
        if (meta?.trackId) storeMeta.set(meta.trackId, meta);
      } catch (_) {}
    }
  } catch (_) {}
}
loadStoreMeta();

const partPath = id => path.join(STORE_DIR, `${id}.part`);
const m4aPath = id => path.join(STORE_DIR, `${id}.m4a`);
function saveStoreMeta(meta) {
  try { fs.writeFileSync(path.join(STORE_DIR, `${meta.trackId}.json`), JSON.stringify(meta)); } catch (_) {}
}
// progress-tick saver: at most one flush per 400ms per track (JSON writes
// were previously one per network chunk — hundreds per second per stream)
const metaSaveAt = new Map();
function saveStoreMetaThrottled(meta) {
  const now = Date.now();
  if (now - (metaSaveAt.get(meta.trackId) || 0) < 400) return;
  metaSaveAt.set(meta.trackId, now);
  saveStoreMeta(meta);
}
function storeStatus(id) {
  const meta = storeMeta.get(id);
  if (!meta) return null;
  const complete = Boolean(meta.complete && fs.existsSync(m4aPath(id)));
  return {
    complete,
    progress: complete ? 1 : (meta.size ? Math.max(0, Math.min(1, meta.downloaded / meta.size)) : 0),
    preview: Boolean(meta.preview),
  };
}

// In-process on every platform: nodejs-mobile (Android) cannot spawn a Node
// child, and the decrypt is pure JS (~15ms per track), so no child is needed.
async function decryptStoreFile(trackId, dest) {
  const meta = storeMeta.get(trackId) || {};
  const target = dest || m4aPath(trackId);
  try {
    decryptMp4(partPath(trackId), target, Buffer.from(decodeSpadeA(meta.spade), 'hex'));
    return target;
  } catch (error) {
    logger('decrypt-failed', { trackId: String(trackId), message: error?.message || String(error) });
    return '';
  }
}

// Fetch the encrypted CDN stream. A fresh download (no resumable .part) uses
// 4 parallel range segments — CDN throughput per connection is the bottleneck,
// and segmented fetch typically cuts wall time 3-4x. Resume keeps the plain
// single stream so existing .part bytes stay valid. All segments write into
// one preallocated file at their own offsets, so the layout is identical to a
// sequential download.
function fetchSegment(url, headers, range) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { ...headers, range }, agent: cdnAgent }, res => {
      if (res.statusCode !== 206) { res.resume(); reject(new Error(`segment status ${res.statusCode}`)); return; }
      resolve(res);
    });
    req.setTimeout(CACHE_IDLE_MS, () => {
      req.destroy();
      reject(new Error('下载超时'));
    });
    req.on('error', reject);
  });
}

async function downloadParallel(url, headers, filePath, totalSize, onProgress) {
  const fd = fs.openSync(filePath, 'w');
  const SEGMENTS = 4;
  const segSize = Math.ceil(totalSize / SEGMENTS);
  let received = 0;
  try {
    await Promise.all(Array.from({ length: SEGMENTS }, (_, i) => {
      const start = i * segSize;
      const end = i === SEGMENTS - 1 ? totalSize - 1 : start + segSize - 1;
      let offset = start;
      return fetchSegment(url, headers, `bytes=${start}-${end}`).then(res => new Promise((resolve, reject) => {
        res.on('data', chunk => {
          fs.writeSync(fd, chunk, 0, chunk.length, offset);
          offset += chunk.length;
          received += chunk.length;
          onProgress(received);
        });
        res.on('aborted', () => reject(new Error('segment aborted')));
        res.on('end', () => (offset === end + 1 ? resolve() : reject(new Error('segment short'))));
        res.on('error', reject);
      }));
    }));
  } finally {
    fs.closeSync(fd);
  }
}
// Download (resuming a .part if present) → decrypt when full.
async function resumeDownload(trackId) {
  const meta = storeMeta.get(trackId) || { trackId, size: 0, downloaded: 0, complete: false, spade: '', preview: false };
  const fresh = Boolean(meta.preview);
  const resolved = await ttnetResolve(trackId, { fresh });
  const info = resolved?.ok ? resolved : (webSession?.cookie ? await resolveOnlineTrack(trackId, { fresh }) : null);
  if (!info) return { error: '没有解析到在线地址' };
  const file = m4aPath(trackId);
  const hasFile = fs.existsSync(file);
  if (meta.complete && !meta.preview && hasFile) return { m4a: file };
  // Still a trial: the clip already on disk is the best this account can play.
  if (info.preview && meta.preview && meta.complete && hasFile) {
    meta.spade = info.spade || meta.spade;
    if (info.quality) meta.quality = info.quality;
    storeMeta.set(trackId, meta);
    saveStoreMeta(meta);
    return { m4a: file };
  }
  // The account can now fetch the full track. Keep the short m4a until the
  // full file has replaced it. A .part that already belongs to this full
  // target is resumed; a leftover trial part is discarded.
  const upgrading = Boolean(meta.preview) && !info.preview;
  const replacing = upgrading && hasFile;
  if (upgrading) {
    const part = partPath(trackId);
    const partSize = fs.existsSync(part) ? fs.statSync(part).size : 0;
    const sameTarget = Boolean(meta.size && info.size && meta.size === info.size && partSize > 0 && partSize <= info.size);
    if (!sameTarget) {
      try { fs.unlinkSync(part); } catch (_) {}
      meta.downloaded = 0;
      meta.size = info.size || 0;
    }
    meta.complete = false;
  }
  meta.spade = info.spade || meta.spade;
  meta.size = info.size || meta.size;
  if (info.preview) meta.preview = true;
  if (info.name) meta.name = info.name;
  if (info.quality) meta.quality = info.quality;
  storeMeta.set(trackId, meta);
  saveStoreMeta(meta);
  if (!info.encrypted) {
    if (!info.preview) {
      meta.preview = false;
      meta.complete = false;
      saveStoreMeta(meta);
    }
    return { plainUrl: info.url };
  }

  let start = fs.existsSync(partPath(trackId)) ? fs.statSync(partPath(trackId)).size : 0;
  // File length reaches the target as soon as the last segment writes, even
  // when an earlier segment never arrived. Only the received-byte count says
  // the part is complete.
  if (meta.size && (start > meta.size || (start >= meta.size && (meta.downloaded || 0) < meta.size))) {
    try { fs.unlinkSync(partPath(trackId)); } catch (_) {}
    meta.downloaded = 0;
    start = 0;
  }
  let failure = '';
  const ok = meta.size && start >= meta.size && (meta.downloaded || 0) >= meta.size
    ? true
    : await new Promise(resolve => {
    if (start === 0 && meta.size > 0) {
      // fresh download: 4 parallel segments into a preallocated file
      downloadParallel(info.url, {
        'user-agent': 'Mozilla/5.0',
        referer: 'https://api.qishui.com/',
      }, partPath(trackId), meta.size, received => {
        meta.downloaded = received;
        saveStoreMetaThrottled(meta);
        touchCacheJob(trackId, { phase: 'running', progress: meta.size ? meta.downloaded / meta.size : 0, error: '' });
      }).then(() => resolve(true)).catch(error => {
        failure = /超时/.test(error?.message || '') ? '下载超时' : '下载中断';
        // A failed segment leaves a full-length file with a hole. A later
        // resume would see the length and refuse to fill the hole.
        try { fs.unlinkSync(partPath(trackId)); } catch (_) {}
        meta.downloaded = 0;
        resolve(false);
      });
      return;
    }
    const go = (url, depth = 0) => {
      if (depth > 4) { failure = failure || '下载中断'; resolve(false); return; }
      const request = https.get(url, {
        headers: {
          'user-agent': 'Mozilla/5.0',
          referer: 'https://api.qishui.com/',
          ...(start > 0 ? { range: `bytes=${start}-` } : {}),
        },
      }, res => {
        if (res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 303 || res.statusCode === 307) {
          res.resume();
          go(res.headers.location, depth + 1);
          return;
        }
        if (res.statusCode !== (start > 0 ? 206 : 200)) { res.resume(); failure = '下载中断'; resolve(false); return; }
        if (start === 0 && res.headers['content-length']) meta.size = Number(res.headers['content-length']) || meta.size;
        meta.downloaded = start;
        const out = fs.createWriteStream(partPath(trackId), { flags: start > 0 ? 'a' : 'w' });
        res.on('data', chunk => {
          meta.downloaded += chunk.length;
          saveStoreMetaThrottled(meta);
          touchCacheJob(trackId, { phase: 'running', progress: meta.size ? meta.downloaded / meta.size : 0, error: '' });
        });
        res.on('aborted', () => resolve(false));
        res.on('error', () => resolve(false));
        out.on('finish', () => resolve(true));
        out.on('error', () => resolve(false));
        res.pipe(out);
      });
      request.setTimeout(CACHE_IDLE_MS, () => {
        failure = '下载超时';
        request.destroy();
        resolve(false);
      });
      request.on('error', () => resolve(false));
    };
    go(info.url);
  });
  saveStoreMeta(meta);
  if (!ok && meta.downloaded === 0) {
    if (replacing && fs.existsSync(file)) {
      meta.complete = true;
      meta.preview = true;
      saveStoreMeta(meta);
    }
    return { error: failure || '下载中断' };
  }
  if (meta.size && meta.downloaded >= meta.size) {
    const staging = replacing ? `${file}.next` : file;
    const out = await decryptStoreFile(trackId, staging);
    if (out) {
      if (replacing) {
        try { fs.renameSync(staging, file); } catch (_) {}
      }
      meta.complete = true;
      meta.preview = Boolean(info.preview);
      saveStoreMeta(meta);
      try { fs.unlinkSync(partPath(trackId)); } catch (_) {} // m4a replaces the encrypted part
      return { m4a: replacing ? file : out };
    }
    try { fs.unlinkSync(staging); } catch (_) {}
    if (replacing && hasFile) {
      meta.complete = true;
      meta.preview = true;
      saveStoreMeta(meta);
    }
    return { error: '解密失败' };
  }
  return { error: failure || '只下到一部分' };
}

// Two lanes: /api/stream (playback) gets a dedicated download lane so a batch
// of cache downloads can never starve the song the user just clicked. The
// download-lane pool only runs while the playback lane is idle-free.
const DOWNLOAD_MAX_CONCURRENT = 2;
let downloadActiveCount = 0;
let playbackDownloadActive = 0;

function finishCacheJob(trackId, result) {
  const id = String(trackId);
  if (result?.m4a || storeStatus(id)?.complete) {
    touchCacheJob(id, { phase: 'done', progress: 1, error: '' });
    return result?.m4a ? result : { m4a: m4aPath(id) };
  }
  if (result?.plainUrl) {
    touchCacheJob(id, { phase: 'done', error: '' });
    return result;
  }
  const progress = storeStatus(id)?.progress || 0;
  touchCacheJob(id, { phase: 'failed', progress, error: result?.error || '缓存没有完成' });
  return null;
}

function startDownloadJob(job) {
  downloadActiveCount += 1;
  touchCacheJob(job.trackId, { phase: 'running', error: '' });
  resumeDownload(job.trackId)
    .then(result => job.resolve(finishCacheJob(job.trackId, result)))
    .catch(error => job.resolve(finishCacheJob(job.trackId, { error: error?.message || '缓存没有完成' })))
    .finally(() => {
      cacheInflight.delete(String(job.trackId));
      downloadActiveCount -= 1;
      if (job.lane === 'playback') playbackDownloadActive -= 1;
      pumpDownloadQueue();
    });
}

function pumpDownloadQueue() {
  // 播放道空闲时留一个名额给刚点的歌。队首如果是另一条道、暂时排不上，
  // 不能挡住后面排得上的任务，否则那些圈会一直转。
  let guard = downloadQueue.length + 1;
  while (downloadQueue.length && downloadActiveCount < DOWNLOAD_MAX_CONCURRENT && guard-- > 0) {
    const playbackRoom = playbackDownloadActive ? 0 : 1;
    const backgroundActive = downloadActiveCount - playbackDownloadActive;
    const backgroundRoom = DOWNLOAD_MAX_CONCURRENT - playbackRoom - playbackDownloadActive - backgroundActive;
    const idx = downloadQueue.findIndex(job => (job.lane === 'playback' ? playbackRoom : backgroundRoom) > 0);
    if (idx < 0) break;
    const job = downloadQueue.splice(idx, 1)[0];
    if (job.lane === 'playback') playbackDownloadActive += 1;
    startDownloadJob(job);
  }
}

// Resolve with { m4a } / { plainUrl } / null once the track is stored.
// Concurrent callers for the same track share one queued job.
function ensureOnlineCached(trackId, priority = false) {
  const id = String(trackId);
  const stored = storeStatus(id);
  // A finished trial clip is not the song. Play and cache look it up again
  // and replace it once the account can fetch the full track.
  if (stored?.complete && !stored.preview) {
    cacheJobs.delete(id);
    return Promise.resolve({ m4a: m4aPath(id) });
  }
  // 允许删到零个库:在线播放时按需重建写入库(自动缓存)
  try { fs.mkdirSync(STORE_DIR, { recursive: true }); } catch (_) {}
  const inflight = cacheInflight.get(id);
  if (inflight) {
    if (priority && inflight.job.lane !== 'playback') {
      inflight.job.lane = 'playback';
      const idx = downloadQueue.indexOf(inflight.job);
      if (idx >= 0) {
        downloadQueue.splice(idx, 1);
        downloadQueue.unshift(inflight.job);
        pumpDownloadQueue();
      }
    }
    return inflight.promise;
  }
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  const job = { trackId: id, lane: priority ? 'playback' : 'background', resolve };
  cacheInflight.set(id, { promise, job });
  if (priority) downloadQueue.unshift(job); else downloadQueue.push(job);
  touchCacheJob(id, { phase: 'queued', progress: storeStatus(id)?.progress || 0, error: '' });
  pumpDownloadQueue();
  return promise;
}

// Proxy a signed/plaintext CDN stream with Range passthrough for <audio>.
function proxyOnlineStream(request, response, info) {
  const target = new URL(info.url);
  const headers = {
    'user-agent': PASSPORT_UA,
    'referer': 'https://luna-web.douyin.com/',
    ...(request.headers.range ? { range: request.headers.range } : {}),
  };
  https.get(target, { headers, agent: cdnAgent }, upstream => {
    if (upstream.statusCode === 301 || upstream.statusCode === 302 || upstream.statusCode === 303 || upstream.statusCode === 307) {
      info.url = upstream.headers.location;
      proxyOnlineStream(request, response, info);
      return;
    }
    response.writeHead(upstream.statusCode || 502, {
      'content-type': upstream.headers['content-type'] || 'audio/mp4',
      'accept-ranges': 'bytes',
      'cache-control': 'no-store',
      ...(upstream.headers['content-length'] ? { 'content-length': upstream.headers['content-length'] } : {}),
      ...(upstream.headers['content-range'] ? { 'content-range': upstream.headers['content-range'] } : {}),
    });
    upstream.pipe(response);
  }).on('error', () => response.writeHead(502).end());
}

// ---------------------------------------------------------------- http plumbing

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
  });
  response.end(body);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(e); } });
    request.on('error', reject);
  });
}

const serverHandler = async (request, response) => {
  const url = new URL(request.url, `http://${HOST}:${PORT}`);
  const route = `${request.method} ${url.pathname}`;

  try {
    if (request.method === 'OPTIONS') {
      response.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'content-type',
        'access-control-max-age': '86400',
      }).end();
      return;
    }
    if (route === 'GET /') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(staticFiles.index);
      return;
    }
    for (const file of ['style.css', 'manifest.webmanifest', 'qr-signer.html', 'qr-driver.html', 'desktop-lyrics.html', 'obs.html', 'obs-stage.html', 'obs-card.html']) {
      if (url.pathname === `/${file}`) {
        const types = {
          'style.css': 'text/css',
          'manifest.webmanifest': 'application/manifest+json',
          'qr-signer.html': 'text/html',
          'qr-driver.html': 'text/html',
          'desktop-lyrics.html': 'text/html',
          'obs.html': 'text/html',
          'obs-stage.html': 'text/html',
          'obs-card.html': 'text/html',
        };
        response.writeHead(200, { 'content-type': `${types[file]}; charset=utf-8`, 'cache-control': 'no-store' })
          .end(staticFiles[file]);
        return;
      }
    }
    if (url.pathname === '/security/sdk-glue.js') {
      response.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-store',
      }).end(staticFiles['sdk-glue.js']);
      return;
    }
    // 前端脚本:public/js 下按功能段拆分的经典脚本(index.html 按序加载)。
    // 文件名白名单(无斜杠/无点点,防路径穿越);no-store 保证改完刷新即生效。
    if (url.pathname.startsWith('/js/')) {
      const name = url.pathname.slice('/js/'.length);
      if (/^[a-z0-9-]+\.js$/i.test(name)) {
        const buf = staticFiles.js(name);
        if (buf.length) {
          response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
            .end(buf);
          return;
        }
      }
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found');
      return;
    }
    // 应用图标:public/icons 下的生成产物(见 scripts/make-icons.py)。
    // 文件名白名单(无斜杠/无点点,防路径穿越),命中则长缓存。
    if (url.pathname.startsWith('/icons/')) {
      const name = url.pathname.slice('/icons/'.length);
      const m = name.match(/^([a-z0-9-]+)\.(png|svg|ico)$/i);
      const types = { png: 'image/png', svg: 'image/svg+xml', ico: 'image/x-icon' };
      if (m) {
        const buf = staticFiles.icon(name);
        if (buf.length) {
          response.writeHead(200, { 'content-type': types[m[2].toLowerCase()], 'cache-control': 'public, max-age=86400' })
            .end(buf);
          return;
        }
      }
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found');
      return;
    }

    // Standalone Folia Tilt port (AGPL-3.0, see obs-folia/NOTICE.md).
    if (url.pathname === '/obs-folia' || url.pathname === '/obs-folia/') {
      try {
        const html = fs.readFileSync(path.join(publicDir, 'obs-folia', 'index.html'));
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(html);
      } catch (_) {
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('obs-folia build missing');
      }
      return;
    }
    if (url.pathname.startsWith('/obs-folia/')) {
      const base = path.resolve(publicDir, 'obs-folia');
      const rel = decodeURIComponent(url.pathname.slice('/obs-folia/'.length));
      const file = path.resolve(base, rel);
      const types = {
        html: 'text/html; charset=utf-8',
        js: 'text/javascript; charset=utf-8',
        css: 'text/css; charset=utf-8',
        json: 'application/json; charset=utf-8',
        png: 'image/png',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        svg: 'image/svg+xml',
        woff2: 'font/woff2',
      };
      const ext = path.extname(file).slice(1).toLowerCase();
      if (!file.startsWith(base + path.sep) || !types[ext]) {
        response.writeHead(403).end();
        return;
      }
      try {
        const data = fs.readFileSync(file);
        response.writeHead(200, {
          'content-type': types[ext],
          'cache-control': ext === 'html' ? 'no-store' : 'public, max-age=3600',
        }).end(data);
      } catch (_) {
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found');
      }
      return;
    }

    if (route === 'GET /api/me') {
      const result = await upstream('/luna/pc/me', '', 'GET', null, 30000);
      sendJson(response, 200, result.json);
      return;
    }
    if (route === 'GET /api/feed') {
      const ft = Math.max(1, Math.min(20, Number(url.searchParams.get('feedType')) || 1));
      const feedMode = String(url.searchParams.get('mode') || '').replace(/[^a-z0-9_]/gi, '').slice(0, 64);
      const result = await ttnetFeed(ft, { fresh: url.searchParams.has('fresh'), feedMode });
      if (!result?.ok) { sendJson(response, 502, { error: result?.error || 'feed unavailable', items: [] }); return; }
      sendJson(response, 200, result);
      return;
    }
    if (route === 'GET /api/feed-modes') {
      // 场景模式目录：来自 luna/pc/feed/mode（GET 匿名可访问，无签名要求）
      const result = await upstream('/luna/pc/feed/mode', '', 'GET', null, 21600000);
      const json = result?.json || {};
      const modes = [];
      for (const block of json.feed_mode_block || []) {
        for (const m of block.feed_mode || []) {
          const ent = m?.entity?.feed_scene_mode;
          if (!ent?.sub_queue_type) continue;
          const urls = m?.url_info?.urls || [];
          // 模板必须带处理指令才被 CDN 接受(裸 ~tplv-xxx 返回 400),且要保 PNG
          // 透明底: -crop-center:300:300.jpg 会转 JPEG 白底盖掉图标,-image.png 原样输出。
          const prefix = m?.url_info?.template_prefix ? `~${m.url_info.template_prefix}-image.png` : '';
          modes.push({ id: ent.scene_mode_id, queue: ent.sub_queue_type, name: m.text || '', icon: urls[0] ? `${urls[0]}${m.url_info.uri || ''}${prefix}` : null });
        }
      }
      sendJson(response, 200, { ok: true, modes });
      return;
    }
    // 听歌模式「探索更多新模式」：官方 DiscoverView / DiscoverMix 接口。
    // 都是 POST 签名接口，复用 helper 的签名栈（与 feed 同款），由 server 转发。
    if (route === 'GET /api/discover') {
      const result = await ttnetDiscover('view', {});
      if (!result?.ok) { sendJson(response, 502, { ok: false, error: result?.error || 'discover unavailable', items: [] }); return; }
      sendJson(response, 200, result);
      return;
    }
    if (route === 'POST /api/discover/mix') {
      const input = await readBody(request);
      const exposure = Array.isArray(input.exposure_radio_list)
        ? input.exposure_radio_list.map(String).filter(Boolean).slice(-60) : [];
      const result = await ttnetDiscover('mix', { exposure_radio_list: exposure });
      if (!result?.ok) { sendJson(response, 502, { ok: false, error: result?.error || 'discover unavailable', items: [] }); return; }
      sendJson(response, 200, result);
      return;
    }
    if (url.pathname.startsWith('/api/radio/') && request.method === 'GET') {
      const id = url.pathname.slice('/api/radio/'.length).replace(/[^0-9a-zA-Z_-]/g, '').slice(0, 64);
      const flowType = Number(url.searchParams.get('flow_type')) === 2 ? 2 : 1;
      const cursor = String(url.searchParams.get('cursor') || '').replace(/[^0-9a-zA-Z_-]/g, '').slice(0, 32);
      const result = await ttnetRadio(id, { flowType, cursor });
      if (!result?.ok) { sendJson(response, 502, { ok: false, error: result?.error || 'radio unavailable', items: [] }); return; }
      sendJson(response, 200, result);
      return;
    }
    if (route === 'GET /api/playlists') {
      // `fresh=1` (同步收藏按钮) forces a real fetch; plain loads serve the
      // 90s cache (auto-sync keeps it fresh on its own 5-min cadence)
      const fresh = url.searchParams.has('fresh');
      const result = await upstream('/luna/pc/me/playlist', url.search.replace(/^\?/, ''), 'GET', null, fresh ? 0 : 90000);
      sendJson(response, 200, result.json);
      return;
    }
    if (route === 'GET /api/collections') {
      const result = await upstream('/luna/pc/me/collection/mixed', url.search.replace(/^\?/, ''));
      sendJson(response, 200, result.json);
      return;
    }
    if (url.pathname.startsWith('/api/playlist/') && request.method === 'GET') {
      const id = url.pathname.split('/').pop();
      const search = new URLSearchParams({ playlist_id: id, ...Object.fromEntries(url.searchParams) });
      search.delete('fresh');
      const result = await upstream('/luna/pc/playlist/detail', search.toString(), 'GET', null, 60000);
      sendJson(response, 200, result.json);
      return;
    }
    if (route === 'GET /api/cache-status') {
      const ids = (url.searchParams.get('ids') || '').split(',').filter(Boolean).slice(0, 80);
      if (!ids.length) { sendJson(response, 200, { tracks: {} }); return; }
      // per-id hit: reuse cached per-track results and only scan the misses —
      // paging back over already-visited rows stays subprocess-free.
      // scanTracks batches in slices of 20 so hits stay granular on re-visit.
      const tracks = {};
      const misses = [];
      for (const id of ids) {
        const hit = scanCache.get(`--track-ids|${id}`);
        if (hit && Date.now() - hit.at < SCAN_CACHE_TTL && hit.value?.batch?.[id]) tracks[id] = hit.value.batch[id];
        else misses.push(id);
      }
      if (misses.length) {
        const results = await Promise.all(
          Array.from({ length: Math.ceil(misses.length / 20) }, (_, i) =>
            scanTracks(misses.slice(i * 20, (i + 1) * 20))),
        );
        for (const result of results) Object.assign(tracks, result?.batch || {});
      }
      const store = {};
      for (const id of ids) {
        const status = storeStatus(id);
        if (status && (status.complete || status.progress > 0)) store[id] = status;
      }
      sendJson(response, 200, { tracks, store });
      return;
    }
    if (url.pathname.startsWith('/api/stream/') && request.method === 'GET') {
      const trackId = url.pathname.split('/').pop();
      if (!/^\d+$/.test(trackId)) { sendJson(response, 400, { ok: false }); return; }
      // 指定库的播放不回退到客户端或在线来源。
      const setParam = url.searchParams.get('set');
      if (setParam !== null) {
        if (!setNameOk(setParam) || setParam.startsWith('.')) { sendJson(response, 400, { ok: false, error: '无效的缓存库名' }); return; }
        const file = path.join(storeDir(setParam), `${trackId}.m4a`);
        if (!fs.existsSync(file)) { sendJson(response, 404, { ok: false, error: '该库内没有这首歌曲的本地音频' }); return; }
        serveStream(request, response, file);
        return;
      }
      const scan = await scanTrack(trackId);
      const candidate = scan?.candidates?.[0];
      // client-cached previews are 30s; the online path returns 60s at top
      // quality — prefer online for those, keep the cache as fallback
      const clientPreview = candidate?.isPreview === true;
      // start the online cache/download race immediately in parallel: when the
      // local file is ready we drop the online work, when it isn't we've saved
      // a full serialized round-trip (scan → resolve → CDN download)
      const onlineRace = (clientPreview || !candidate)
        ? ensureOnlineCached(trackId, true).catch(() => null)
        : null;
      if (candidate && !clientPreview) {
        const file = candidate.encryption?.encrypted
          ? (decryptedChunkCache.get(candidate.chunkId) || await decryptForStreaming(trackId))
          : path.join(CACHE_DIR, `${candidate.chunkId}.bin`);
        if (file) { serveStream(request, response, file); return; }
      }
      if (candidate && clientPreview) {
        const online = await onlineRace;
        if (online?.m4a) { serveStream(request, response, online.m4a); return; }
        if (online?.plainUrl) { proxyOnlineStream(request, response, { url: online.plainUrl }); return; }
        // online unavailable → fall back to the shorter client preview
        const file = candidate.encryption?.encrypted
          ? (decryptedChunkCache.get(candidate.chunkId) || await decryptForStreaming(trackId))
          : path.join(CACHE_DIR, `${candidate.chunkId}.bin`);
        if (file) { serveStream(request, response, file); return; }
      }
      // not cached (or decrypt failed) → online: download (resumable) + decrypt + serve.
      // onlineRace is a PROMISE — `||` binds the promise object itself
      // (JSON.stringify(promise) === '{}', then serveStream 404s on it).
      // It must always be awaited.
      const online = await (onlineRace ?? ensureOnlineCached(trackId, true));
      if (online?.m4a) { serveStream(request, response, online.m4a); return; }
      if (online?.plainUrl) { proxyOnlineStream(request, response, { url: online.plainUrl }); return; }
      sendJson(response, 404, { ok: false, error: 'not cached and not resolvable online' });
      return;
    }
    if (route === 'GET /api/progress-stream') {
      // real-time push while downloads run (ring animation in the UI).
      // Pushes are dirty-gated: an idle listener used to cost a full
      // storeMeta sweep + JSON serialize every 250ms around the clock.
      response.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      let dirty = true;
      let lastPayload = '';
      const wake = () => { dirty = true; };
      progressWakers.add(wake);
      const send = () => {
        if (!dirty) return;
        dirty = false;
        const payload = `data: ${JSON.stringify({ all: progressSnapshot().all })}\n\n`;
        if (payload === lastPayload) return; // no visible change → skip write
        lastPayload = payload;
        try { response.write(payload); } catch (_) {}
      };
      const timer = setInterval(send, 250);
      request.on('close', () => { clearInterval(timer); progressWakers.delete(wake); });
      send();
      return;
    }
    if (route === 'GET /api/progress') {
      sendJson(response, 200, progressSnapshot());
      return;
    }
    if (route === 'GET /api/weblogin/status') {
      sendJson(response, 200, {
        loggedIn: Boolean(webSession?.cookie),
        clientSession: await ttnetResolveProbe(),
        savedAt: webSession?.savedAt || 0,
        soda: isAndroid ? probeAndroidSoda() : undefined,
      });
      return;
    }
    if (route === 'POST /api/weblogin/logout') {
      webSession = null;
      try { fs.unlinkSync(WEB_SESSION_FILE); } catch (_) {}
      onlineCache.clear();
      sendJson(response, 200, { ok: true });
      return;
    }
    if (route === 'GET /api/weblogin/qr') {
      try { sendJson(response, 200, { ok: true, ...(await createQrLogin()) }); }
      catch (error) { sendJson(response, 500, { ok: false, error: error.message }); }
      return;
    }
    if (route === 'GET /api/weblogin/qr-embed') {
      try {
        const qr = await createQrLogin();
        const b64 = Buffer.from(qr.qrcode.split(',')[1], 'base64').toString('base64');
        const html = [
          '<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="100">',
          '<title>扫码登录汽水</title>',
          '<style>body{background:#fff;margin:0;display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;font-family:sans-serif}',
          'img{width:400px;height:400px;image-rendering:pixelated}h2{color:#111;margin:12px}p{color:#555}</style></head>',
          '<body><h2>请用汽水音乐 App 扫码</h2>',
          '<img src="data:image/svg+xml;base64,' + b64 + '">',
          '<p>扫码后请在手机上点「确认登录」 · 每100秒自动刷新</p></body></html>',
        ].join('');
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(html);
      } catch (error) { sendJson(response, 500, { ok: false, error: error.message }); }
      return;
    }
    if (url.pathname.startsWith('/api/weblogin/poll-spec') && request.method === 'GET') {
      const spec = qrPollSpec(url.searchParams.get('token') || '');
      if (!spec) { sendJson(response, 404, { ok: false, error: '二维码已过期,请重新生成' }); return; }
      sendJson(response, 200, { ok: true, ...spec });
      return;
    }
    if (url.pathname.startsWith('/api/weblogin/poll') && request.method === 'GET') {
      const peek = url.searchParams.get('peek') === '1';
      sendJson(response, 200, { ok: true, ...(await pollQrLogin(url.searchParams.get('token') || '', { peek })) });
      return;
    }
    if (url.pathname === '/api/weblogin/passport-proxy' && (request.method === 'POST' || request.method === 'GET')) {
      const input = request.method === 'POST' ? await readBody(request) : {};
      const target = String(input.url || url.searchParams.get('url') || '');
      if (!/^https:\/\/([a-z0-9-]+\.)?qishui\.com\//.test(target)) { sendJson(response, 400, { ok: false, error: 'bad target' }); return; }
      const method = String(input.method || (request.method === 'GET' ? 'GET' : 'POST')).toUpperCase();
      const body = typeof input.body === 'string' ? input.body : null;
      const extraHeaders = input.headers && typeof input.headers === 'object' ? input.headers : {};
      try {
        const headers = { ...extraHeaders };
        for (const k of ['cookie', 'user-agent', 'host', 'content-length', 'origin', 'referer']) delete headers[k];
        if (method === 'POST' && body != null && !headers['content-type']) headers['content-type'] = 'application/x-www-form-urlencoded';
        const res2 = await fetch(target, { method, headers, body: method === 'POST' ? body : undefined, redirect: 'manual' });
        const text = await res2.text();
        sendJson(response, 200, { ok: true, status: res2.status, body: text, responseURL: res2.url || target, setCookie: res2.headers.getSetCookie ? res2.headers.getSetCookie() : [] });
      } catch (error) {
        sendJson(response, 200, { ok: false, error: error.message });
      }
      return;
    }
    if (route === 'POST /api/weblogin/driver-log') {
      const input = await readBody(request);
      driverLog.push({ at: Date.now(), msg: String(input.msg || '').slice(0, 500) });
      if (driverLog.length > 50) driverLog.shift();
      sendJson(response, 200, { ok: true });
      return;
    }
    if (route === 'GET /api/weblogin/driver-log') {
      sendJson(response, 200, { ok: true, log: driverLog });
      return;
    }
    if (route === 'POST /api/weblogin/poll-result') {
      const input = await readBody(request);
      const token = String(input.token || url.searchParams.get('token') || '');
      const pending = qrPending.get(token);
      if (!pending) { sendJson(response, 200, { ok: true, status: 'expired', message: '二维码已过期,请重新生成' }); return; }
      if (input.error && !input.json && !input.text && !input.body) {
        const view = {
          status: pending.lastResult?.status || 'waiting',
          message: String(input.error),
          signer: true,
        };
        pending.lastResult = view;
        persistQrState();
        sendJson(response, 200, { ok: true, ...view });
        return;
      }
      pending.cookies = mergeCookiePayload(pending.cookies, input);
      const result = {
        status: Number(input.httpStatus || input.status) || 0,
        cookies: pending.cookies,
        json: parsePollJson(input),
        signed: Boolean(input.signed) || isSignedPassportUrl(input.responseURL),
      };
      sendJson(response, 200, { ok: true, ...(await applyQrPollPayload(token, result)) });
      return;
    }
    if (route === 'POST /api/weblogin/adopt') {
      const input = await readBody(request);
      const jar = mergeCookiePayload({}, input);
      if (saveWebSession(jar)) sendJson(response, 200, { ok: true, status: 'success', message: '登录成功' });
      else sendJson(response, 400, { ok: false, error: '没有拿到 sessionid' });
      return;
    }
    if (route === 'GET /api/store/sets') {
      const sets = [];
      try {
        for (const name of listStoreDirs()) {
          const dir = storeDir(name);
          if (!fs.statSync(dir).isDirectory()) continue;
          let tracks = 0, size = 0, cover = null;
          for (const f of fs.readdirSync(dir)) {
            const st = fs.statSync(path.join(dir, f));
            const cm = f.match(/^cover\.(jpg|jpeg|png|webp)$/i);
            if (cm) { cover = cm[1].toLowerCase(); continue; } // 封面不计入缓存体积
            if (f === 'set.json') continue;                     // 结构文件不计入
            size += st.size;
            if (f.endsWith('.m4a')) tracks += 1;
          }
          sets.push({ name, tracks, size, cover, dir, active: name === activeStoreName() });
        }
      } catch (_) {}
      sets.sort((a, b) => (b.active - a.active) || a.name.localeCompare(b.name));
      sendJson(response, 200, { active: activeStoreName(), sets });
      return;
    }
    if (route === 'GET /api/store/cover') {
      // serve a set's cover image (stores/<name>/cover.*); 404 when absent
      const name = url.searchParams.get('set') || '';
      if (!setNameOk(name)) { sendJson(response, 400, { ok: false }); return; }
      const dir = storeDir(name);
      let file = null;
      try { file = fs.readdirSync(dir).find(f => /^cover\.(jpg|jpeg|png|webp)$/i.test(f)); } catch (_) {}
      if (!file) { sendJson(response, 404, { ok: false }); return; }
      const ext = file.split('.').pop().toLowerCase();
      const types = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
      try {
        const buf = fs.readFileSync(path.join(dir, file));
        response.writeHead(200, { 'content-type': types[ext] || 'image/jpeg', 'cache-control': 'public, max-age=3600' }).end(buf);
      } catch (_) { sendJson(response, 404, { ok: false }); }
      return;
    }
    if (route === 'POST /api/store/cover') {
      // set/remove a set's cover. data = base64 data URL; empty string removes.
      const input = await readBody(request);
      const name = String(input.name || '');
      if (!storeExists(name)) { sendJson(response, 400, { ok: false, error: '无效的缓存库名' }); return; }
      const dir = storeDir(name);
      const removeOld = () => { try { for (const f of fs.readdirSync(dir)) if (/^cover\./i.test(f)) fs.unlinkSync(path.join(dir, f)); } catch (_) {} };
      const data = String(input.data || '');
      if (!data) { removeOld(); sendJson(response, 200, { ok: true }); return; }
      const m = data.match(/^data:image\/(jpg|jpeg|png|webp);base64,(.+)$/is);
      if (!m) { sendJson(response, 400, { ok: false, error: '仅支持 jpg/png/webp 图片' }); return; }
      const buf = Buffer.from(m[2], 'base64');
      if (buf.length > 3 * 1024 * 1024) { sendJson(response, 400, { ok: false, error: '封面过大(上限 3MB)' }); return; }
      removeOld();
      const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
      try { fs.writeFileSync(path.join(dir, `cover.${ext}`), buf); sendJson(response, 200, { ok: true }); }
      catch (_) { sendJson(response, 500, { ok: false }); }
      return;
    }
    if (route === 'POST /api/store/switch') {
      const input = await readBody(request);
      const name = String(input.name || '');
      if (!storeExists(name)) { sendJson(response, 400, { ok: false, error: '无效的缓存库名' }); return; }
      switchStore(name);
      sendJson(response, 200, { ok: true, active: name });
      return;
    }
    if (route === 'POST /api/store/create') {
      const input = await readBody(request);
      const name = String(input.name || '').trim();
      if (!setNameOk(name)) { sendJson(response, 400, { ok: false, error: '名称需为 1-32 位中文/字母/数字/短横线' }); return; }
      const parent = resolveStoreParent(input.dir);
      if (parent.error) { sendJson(response, 400, { ok: false, error: parent.error }); return; }
      const dir = path.join(parent.parent, name);
      if (storeExists(name) || fs.existsSync(dir)) { sendJson(response, 400, { ok: false, error: '已存在同名缓存库' }); return; }
      fs.mkdirSync(dir, { recursive: true });
      registerStorePath(name, dir);
      sendJson(response, 200, { ok: true });
      return;
    }
    if (route === 'POST /api/store/delete') {
      const input = await readBody(request);
      const name = String(input.name || '');
      if (!setNameOk(name)) { sendJson(response, 400, { ok: false, error: '无效的缓存库名' }); return; }
      // 所有库可删,允许删到零个:删的是写入库时切到剩余第一个库;一个不剩
      // 则指向「自动缓存」但不落盘 —— 在线播放时按需重建,平时列表干净
      const wasActive = name === activeStoreName();
      fs.rmSync(storeDir(name), { recursive: true, force: true });
      if (loadStoresIndex().delete(name)) saveStoresIndex();
      if (wasActive) {
        downloadQueue.length = 0;
        const next = listStoreDirs()[0];
        if (next) switchStore(next);
        else {
          // 删到零个库:写目标回落隐藏暂存(不创建,在线播放按需建)
          STORE_DIR = path.join(STORES_ROOT, TRANSIENT_STORE);
          try { fs.writeFileSync(ACTIVE_STORE_FILE, JSON.stringify({ name: TRANSIENT_STORE })); } catch (_) {}
          storeMeta.clear();
        }
      }
      sendJson(response, 200, { ok: true });
      return;
    }
    if (route === 'GET /api/store/tracks') {
      const wantSet = url.searchParams.get('set') || activeStoreName();
      const tracks = [];
      if (wantSet === activeStoreName()) {
        for (const [id, meta] of storeMeta) {
          const complete = Boolean(meta.complete) && fs.existsSync(m4aPath(id));
          let size = 0;
          try { size = complete ? fs.statSync(m4aPath(id)).size : (meta.downloaded || meta.size || 0); } catch (_) {}
          tracks.push({ id, name: meta.name || '', artist: meta.artist || '', album: meta.album || '', duration: Number(meta.duration) || 0, hasCover: fs.existsSync(path.join(STORE_DIR, `${id}.jpg`)), complete, preview: Boolean(meta.preview), size, quality: meta.quality || '' });
        }
      } else {
        // browsing a non-active set: read its dir directly (storeMeta is active-only)
        const dir = storeDir(wantSet);
        try {
          for (const f of fs.readdirSync(dir)) {
            if (!f.endsWith('.json')) continue;
            try {
              const meta = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
              if (!meta?.trackId) continue;
              const id = String(meta.trackId);
              const complete = Boolean(meta.complete) && fs.existsSync(path.join(dir, `${id}.m4a`));
              let size = 0;
              try { size = complete ? fs.statSync(path.join(dir, `${id}.m4a`)).size : (meta.downloaded || meta.size || 0); } catch (_) {}
              tracks.push({ id, name: meta.name || '', artist: meta.artist || '', album: meta.album || '', duration: Number(meta.duration) || 0, hasCover: fs.existsSync(path.join(dir, `${id}.jpg`)), complete, preview: Boolean(meta.preview), size, quality: meta.quality || '' });
            } catch (_) {}
          }
        } catch (_) {}
      }
      tracks.sort((a, b) => Number(b.complete) - Number(a.complete) || (b.size - a.size));
      sendJson(response, 200, { set: wantSet, tracks });
      return;
    }
    if (route === 'POST /api/store/cache') {
      // 行尾缓存环的「重加载缓存」:用户主动把曲目下载进"写入库"。
      // 写入库必须由用户显式设定(设为写入库)—— 没设定时不允许隐式落盘。
      const input = await readBody(request);
      const id = String(input.id || '');
      if (!/^\d+$/.test(id)) { sendJson(response, 400, { ok: false }); return; }
      if (activeStoreName() === TRANSIENT_STORE) {
        sendJson(response, 400, { ok: false, error: '先在某个缓存库里点「设为写入库」,再保存歌曲' });
        return;
      }
      ensureOnlineCached(id, true).catch(() => {});
      sendJson(response, 200, { ok: true });
      return;
    }
    if (route === 'POST /api/store/sync') {
      // 同步汽水音乐缓存为库(一键):--restore-all 子进程在一份 LMDB 快照上
      // 把客户端缓存的音频本体落成 <id>.m4a(明文直拷,CENC 走纯 JS 解密,
      // 试听条目只建档),随后后台经 track_v2 补齐歌名/歌手/封面(有进度可查)。
      // 库完全来自用户主动操作,无自动积累。
      const input = await readBody(request);
      const name = String(input.name || '').trim();
      if (!setNameOk(name)) { sendJson(response, 400, { ok: false, error: '库名称需为 1-32 位中文/字母/数字/短横线' }); return; }
      const parent = resolveStoreParent(input.dir);
      if (parent.error) { sendJson(response, 400, { ok: false, error: parent.error }); return; }
      const targetDir = path.join(parent.parent, name);
      if (storeExists(name) || fs.existsSync(targetDir)) { sendJson(response, 400, { ok: false, error: '已存在同名缓存库' }); return; }
      const jobId = `sync-${Date.now().toString(36)}`;
      const job = { jobId, name, status: 'importing', phase: '扫描客户端缓存', done: 0, total: 0, error: '' };
      syncJobs.set(jobId, job);
      (async () => {
        const ids = [];
        try {
          fs.mkdirSync(targetDir, { recursive: true });
          registerStorePath(name, targetDir);
          if (input.icon) {
            const m = String(input.icon).match(/^data:image\/(jpg|jpeg|png|webp);base64,(.+)$/is);
            if (m) fs.writeFileSync(path.join(targetDir, `cover.${m[1] === 'jpeg' ? 'jpg' : m[1]}`), Buffer.from(m[2], 'base64'));
          }
          if (!fs.existsSync(path.join(CACHE_DIR, 'entries.db'))) {
            job.status = 'done'; job.phase = '未找到客户端缓存'; return;
          }
          // 任务级快照:导入可能跑几分钟,不能借用 10s TTL 的共享扫描快照
          const snapshotPath = path.join(os.tmpdir(), `qsyy-sync-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
          try {
            fs.copyFileSync(path.join(CACHE_DIR, 'entries.db'), snapshotPath);
            await new Promise(resolve => {
              const child = spawnNodeChild([
                RESTORE_SCRIPT, '--restore-all',
                '--snapshot', snapshotPath,
                '--lmdb-module', LMDB_MODULE,
                '--cache-dir', CACHE_DIR,
                '--output-dir', targetDir,
              ], { stdio: ['ignore', 'pipe', 'ignore'], env: CHILD_NODE_ENV });
              if (!child) { resolve(); return; }
              let buf = '';
              let lastLine = Date.now();
              let finished = false;
              const finish = () => {
                if (finished) return;
                finished = true;
                clearInterval(watchdog);
                try { child.kill(); } catch (_) {}
                resolve();
              };
              // 单条曲目解密再慢也有界;全程无输出 3 分钟视为卡死,转档案阶段
              const watchdog = setInterval(() => { if (Date.now() - lastLine > 180000) finish(); }, 5000);
              child.stdout.on('data', d => {
                buf += d.toString();
                let idx;
                while ((idx = buf.indexOf('\n')) >= 0) {
                  const line = buf.slice(0, idx).trim();
                  buf = buf.slice(idx + 1);
                  if (!line) continue;
                  lastLine = Date.now();
                  let msg = null;
                  try { msg = JSON.parse(line); } catch (_) {}
                  if (!msg) continue;
                  if (msg.type === 'summary') {
                    job.total = msg.total || 0;
                    job.phase = `导入音频 ${job.done}/${job.total}`;
                  } else if (msg.type === 'track') {
                    ids.push(msg.trackId);
                    job.done += 1;
                    job.phase = `导入音频 ${job.done}/${job.total}`;
                    recordStoreTrack(targetDir, {
                      id: msg.trackId, complete: msg.ok === true, preview: msg.preview === true,
                      size: msg.size || 0, quality: msg.quality || '',
                    });
                  } else if (msg.type === 'done') finish();
                }
              });
              child.on('error', finish);
              child.on('close', finish);
            });
          } finally {
            try { fs.unlinkSync(snapshotPath); } catch (_) {}
            try { fs.unlinkSync(`${snapshotPath}-lock`); } catch (_) {}
          }
          if (!ids.length) { job.status = 'done'; job.phase = '客户端缓存为空'; return; }
          job.status = 'enriching';
          job.done = 0;
          job.total = ids.length;
          for (const id of ids) {
            // 音频已落盘的条目只补文本档案;失败/试听条目建档后留在在线态
            const entry = { id };
            try {
              const resolved = await ttnetResolve(id);
              const r = resolved?.ok ? resolved : (webSession?.cookie ? await resolveOnlineTrack(id) : null);
              if (r?.ok) {
                entry.name = r.name || '';
                entry.artist = r.artist || '';
                entry.album = r.album || '';
                entry.duration = r.duration || 0;
                const coverInfo = r.cover;
                if (coverInfo?.uri) {
                  const tmpl = coverInfo.template_prefix
                    ? `${coverInfo.template_prefix}-crop-center:300:300.jpg` : 'c5_300x300.jpg';
                  entry.cover = (coverInfo.urls?.[0] || '') + coverInfo.uri + '~' + tmpl;
                }
                // 智能音效的 configUrl 随 resolve 下发,存进档案 —— 之后
                // /api/effects/:id 在会话失效时仍能回落到这份存档
                if (r.effects?.intelligent) entry.effects = { intelligent: String(r.effects.intelligent) };
              }
            } catch (_) {}
            await recordStoreTrack(targetDir, entry);
            // 顺手把音效配置本体存成 <id>.effect.json —— 上游 URL 回收后仍能离线还原
            if (entry.effects?.intelligent) await ensureEffectConfigFile(targetDir, id);
            job.done += 1;
            job.phase = `补全档案 ${job.done}/${job.total}`;
          }
          job.status = 'done';
          job.phase = '完成';
        } catch (error) {
          job.status = 'error';
          job.error = error?.message || String(error);
          recordFault('store-sync', error);
        }
      })();
      setTimeout(() => syncJobs.delete(jobId), 3600 * 1000).unref?.();
      sendJson(response, 200, { ok: true, jobId });
      return;
    }
    if (route === 'POST /api/pick-directory') {
      // 系统目录选择器只在桌面壳里可用(服务端与 Electron 主进程同进程);
      // standalone/浏览器下前端退化为文本输入。
      if (!process.versions.electron) { sendJson(response, 400, { ok: false, error: '仅桌面客户端支持系统目录选择' }); return; }
      try {
        const { dialog, BrowserWindow } = await import('electron');
        const win = BrowserWindow.getAllWindows()[0];
        const opts = { title: '选择缓存库保存位置', properties: ['openDirectory', 'createDirectory'] };
        const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
        if (r.canceled || !r.filePaths?.[0]) { sendJson(response, 200, { ok: false, canceled: true }); return; }
        sendJson(response, 200, { ok: true, path: r.filePaths[0] });
      } catch (error) { sendJson(response, 500, { ok: false, error: error?.message || '目录选择失败' }); }
      return;
    }
    if (route === 'GET /api/store/sync-status') {
      const job = syncJobs.get(url.searchParams.get('job') || '');
      if (!job) { sendJson(response, 404, { ok: false }); return; }
      sendJson(response, 200, { ok: true, ...job });
      return;
    }
    if (route === 'GET /api/store/track-cover') {
      // 库内单曲封面(stores/<set>/<id>.jpg,播放建档/导入包时落盘)
      const name = url.searchParams.get('set') || '';
      const id = url.searchParams.get('id') || '';
      if (!setNameOk(name) || !/^\d+$/.test(id)) { sendJson(response, 400, { ok: false }); return; }
      try {
        response.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=86400' }).end(fs.readFileSync(path.join(storeDir(name), `${id}.jpg`)));
      } catch (_) { sendJson(response, 404, { ok: false }); }
      return;
    }
    if (route === 'POST /api/store/remove-track') {
      const input = await readBody(request);
      const id = String(input.id || '');
      if (!/^\d+$/.test(id)) { sendJson(response, 400, { ok: false }); return; }
      const setName = String(input.set || '');
      const otherSet = setName && setName !== activeStoreName() ? setName : null;
      if (otherSet && !storeExists(otherSet)) { sendJson(response, 400, { ok: false, error: '无效的缓存库名' }); return; }
      const dir = otherSet ? storeDir(otherSet) : STORE_DIR;
      for (const suffix of ['m4a', 'json', 'part', 'jpg', 'effect.json']) {
        try { fs.unlinkSync(path.join(dir, `${id}.${suffix}`)); } catch (_) {}
      }
      removeFromStoreSet(otherSet || activeStoreName(), id);
      if (!otherSet) {
        storeMeta.delete(id);
        cacheJobs.delete(id);
      }
      sendJson(response, 200, { ok: true });
      return;
    }
    if (route === 'POST /api/store/clear') {
      downloadQueue.length = 0;
      cacheJobs.clear();
      fs.rmSync(STORE_DIR, { recursive: true, force: true });
      switchStore(activeStoreName());
      sendJson(response, 200, { ok: true });
      return;
    }
    if (route === 'GET /api/store/set') {
      // 库内歌单结构(set.json);无结构时 playlists 为空,视图全部未分组
      const name = url.searchParams.get('set') || activeStoreName();
      if (!setNameOk(name)) { sendJson(response, 400, { ok: false }); return; }
      const set = readStoreSet(name);
      sendJson(response, 200, { ok: true, set: name, playlists: set?.playlists || [] });
      return;
    }
    if (route === 'POST /api/export') {
      // 歌单包导出第一步:接收选择(库名/库图标/歌单与歌曲),后台构建 zip
      const input = await readBody(request);
      const libName = String(input.name || '').trim();
      if (!setNameOk(libName)) { sendJson(response, 400, { ok: false, error: '库名称需为 1-32 位中文/字母/数字/短横线' }); return; }
      const playlists = Array.isArray(input.playlists) ? input.playlists : [];
      if (!playlists.length) { sendJson(response, 400, { ok: false, error: '至少选择一个歌单' }); return; }
      const jobId = `exp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const job = { jobId, name: libName, status: 'building', phase: '准备打包', done: 0, total: 0, zipPath: '', size: 0, error: '', createdAt: Date.now() };
      exportJobs.set(jobId, job);
      // 后台构建,不阻塞响应
      (async () => {
        try {
          const iconToBuf = dataUrl => {
            const m = String(dataUrl || '').match(/^data:image\/(jpg|jpeg|png|webp);base64,(.+)$/is);
            if (!m) return null;
            return { buf: Buffer.from(m[2], 'base64'), ext: m[1] === 'jpeg' ? 'jpg' : m[1] };
          };
          const entries = [];
          const structure = { playlists: [] };
          let audioCount = 0;
          const audioTodos = [];
          const coverTodos = [];   // { id, url } — 歌曲封面(优先本地已落盘的 <id>.jpg)
          playlists.forEach((pl, i) => {
            const songs = (Array.isArray(pl.songs) ? pl.songs : []).map(s => {
              const song = {
                id: String(s.id || ''), name: String(s.name || ''), artist: String(s.artist || ''),
                album: String(s.album || ''), duration: Number(s.duration) || 0,
                cover: String(s.cover || ''),
              };
              // 智能音效存档随包走:URL 记进清单,导入侧落回 meta(本体由
              // ensureEffectConfigFile 在首次需要时按 URL 补抓)
              if (/^\d+$/.test(song.id)) {
                try {
                  const m = JSON.parse(fs.readFileSync(path.join(STORE_DIR, `${song.id}.json`), 'utf8'));
                  if (m?.effects?.intelligent) song.effects = { intelligent: String(m.effects.intelligent) };
                } catch (_) {}
              }
              return song;
            }).filter(s => /^\d+$/.test(s.id));
            const plEntry = { name: String(pl.name || `歌单 ${i + 1}`), icon: null, songs };
            if (pl.icon) {
              const icon = iconToBuf(pl.icon);
              if (icon) {
                const fname = `pl-${i}.${icon.ext}`;
                entries.push({ name: fname, data: icon.buf });
                plEntry.icon = fname;
              }
            }
            for (const s of songs) {
              audioTodos.push(s.id);
              if (s.cover) coverTodos.push({ id: s.id, url: s.cover });
            }
            structure.playlists.push(plEntry);
          });
          if (input.libraryIcon) {
            const icon = iconToBuf(input.libraryIcon);
            if (icon) entries.push({ name: `cover.${icon.ext}`, data: icon.buf });
          }
          // 音频:仅 active store 已缓存曲目;未缓存的歌只进结构(导入后在线播放)
          const uniqIds = [...new Set(audioTodos)];
          job.total = uniqIds.length;
          const packed = new Set();
          for (const id of uniqIds) {
            const m4a = path.join(STORE_DIR, `${id}.m4a`);
            try {
              if (fs.existsSync(m4a)) {
                entries.push({ name: `${id}.m4a`, data: fs.readFileSync(m4a) });
                audioCount += 1;
                packed.add(id);
              }
            } catch (_) {}
            // Lyrics are tiny and useful even for tracks whose audio was not
            // cached; carry local sidecars (or the online cache) in the package.
            for (const lyric of collectLyricEntries(id, STORE_DIR)) entries.push(lyric);
            job.done += 1;
            job.phase = `打包音频 ${job.done}/${job.total}`;
          }
          // 歌曲封面:本地已落盘的直接用(离线可靠),否则按 URL 下载
          const covered = new Set();
          for (const todo of coverTodos) {
            if (covered.has(todo.id)) continue;
            const local = path.join(STORE_DIR, `${todo.id}.jpg`);
            let buf = null;
            try { if (fs.existsSync(local)) buf = fs.readFileSync(local); } catch (_) {}
            if (!buf) buf = await downloadImage(todo.url);
            if (buf) { entries.push({ name: `${todo.id}.jpg`, data: buf }); covered.add(todo.id); }
          }
          for (const pl of structure.playlists) {
            for (const s of pl.songs) {
              delete s.cover;
              s.hasAudio = packed.has(s.id);
              s.hasCover = covered.has(s.id);
            }
          }
          entries.unshift({ name: 'qsyy.json', data: Buffer.from(JSON.stringify({ v: 1, app: 'qsyy', name: libName, createdAt: Date.now(), ...structure }, null, 1)), deflate: true });
          job.phase = '压缩打包';
          job.zipPath = path.join(os.tmpdir(), `qsyy-export-${jobId}.zip`);
          await zipBuildStream(entries, job.zipPath);
          job.size = fs.statSync(job.zipPath).size;
          job.status = 'done';
          job.phase = '完成';
        } catch (error) {
          job.status = 'error';
          job.error = error?.message || String(error);
          recordFault('export-build', error);
        }
      })();
      // 兜底清理:1 小时后删 job 与临时 zip
      setTimeout(() => {
        const j = exportJobs.get(jobId);
        if (!j) return;
        exportJobs.delete(jobId);
        if (j.zipPath) { try { fs.unlinkSync(j.zipPath); } catch (_) {} }
      }, 3600 * 1000).unref?.();
      sendJson(response, 200, { ok: true, jobId });
      return;
    }
    if (route === 'GET /api/export/status') {
      const job = exportJobs.get(url.searchParams.get('job') || '');
      if (!job) { sendJson(response, 404, { ok: false }); return; }
      sendJson(response, 200, { ok: true, status: job.status, phase: job.phase, done: job.done, total: job.total, size: job.size, name: job.name, error: job.error });
      return;
    }
    if (route === 'GET /api/export/file') {
      const job = exportJobs.get(url.searchParams.get('job') || '');
      if (!job || job.status !== 'done' || !job.zipPath) { sendJson(response, 404, { ok: false, error: '导出包不存在或未完成' }); return; }
      try {
        const buf = fs.readFileSync(job.zipPath);
        response.writeHead(200, {
          'content-type': 'application/zip',
          'content-disposition': `attachment; filename="qsyy.zip"; filename*=UTF-8''${encodeURIComponent(`${job.name}-qsyy.zip`)}`,
          'cache-control': 'no-store',
        }).end(buf);
      } catch (error) { sendJson(response, 500, { ok: false, error: error.message }); }
      return;
    }
    if (route === 'POST /api/export/save') {
      // 导出到下载目录:把 zip 移到 DOWNLOAD_DIR/<库名>-qsyy.zip
      const input = await readBody(request);
      const job = exportJobs.get(String(input.jobId || ''));
      if (!job || job.status !== 'done' || !job.zipPath) { sendJson(response, 404, { ok: false, error: '导出包不存在或未完成' }); return; }
      try {
        fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
        const target = path.join(DOWNLOAD_DIR, `${job.name}-qsyy.zip`);
        fs.copyFileSync(job.zipPath, target);
        sendJson(response, 200, { ok: true, path: target });
      } catch (error) { sendJson(response, 500, { ok: false, error: error.message }); }
      return;
    }
    if (route === 'GET /api/backup') {
      // stream a whole cache set as a tar (audio is already compressed, so no
      // gzip pass) — backup.json rides along as manifest. ?set= picks the set
      // (default: active); the set's cover.* rides along automatically.
      const setName = url.searchParams.get('set') || activeStoreName();
      const backupDir = setName === activeStoreName() ? STORE_DIR : storeDir(setName);
      const manifestTracks = setName === activeStoreName()
        ? [...storeMeta.values()].map(m => ({ id: m.trackId, complete: Boolean(m.complete && fs.existsSync(m4aPath(m.trackId))), preview: Boolean(m.preview) }))
        : (() => {
          const out = [];
          try {
            for (const f of fs.readdirSync(backupDir)) {
              if (!f.endsWith('.json')) continue;
              try {
                const meta = JSON.parse(fs.readFileSync(path.join(backupDir, f), 'utf8'));
                if (meta?.trackId) out.push({ id: meta.trackId, complete: Boolean(meta.complete), preview: Boolean(meta.preview) });
              } catch (_) {}
            }
          } catch (_) {}
          return out;
        })();
      const manifest = { version: 1, app: 'qsyy', createdAt: Date.now(), set: setName, tracks: manifestTracks };
      const manifestPath = path.join(backupDir, 'backup.json');
      try { fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 1)); } catch (_) {}
      const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      // header must stay latin1: raw CJK set name is invalid — use RFC5987 filename*
      response.writeHead(200, {
        'content-type': 'application/x-tar',
        'content-disposition': `attachment; filename="qsyy-cache-${stamp}.tar"; filename*=UTF-8''${encodeURIComponent(`qsyy-cache-${setName}-${stamp}.tar`)}`,
      });
      const child = spawnTracked('tar', ['-cf', '-', '-C', backupDir, '.']);
      child.stdout.pipe(response);
      child.stderr.resume();
      child.on('close', () => {
        try { fs.unlinkSync(manifestPath); } catch (_) {}
        try { response.end(); } catch (_) {}
      });
      response.on('close', () => { try { child.kill(); } catch (_) {} });
      return;
    }
    if (route === 'POST /api/restore') {
      // import into a set (explicitly named via ?set=, or auto-named from the
      // package). Accepts two package formats — auto-detected by magic bytes:
      //   tar  (qsyy backup): <trackId>.<m4a|json|part> + cover.*
      //   zip  (qsyy 歌单包): qsyy.json 结构 + cover.* + pl-<i>.jpg + <trackId>.m4a
      // Without an explicit ?set=, a zip's library name is taken from qsyy.json
      // (auto -2/-3 suffix on collision) — the sidebar ＋ import flow relies on
      // this to create a library named after the package. mode=merge keeps
      // existing tracks; mode=replace (default) wipes the target first.
      // activate=1 switches to it afterwards (default: replace→activate,
      // merge→stay). Entry names are whitelisted (traversal-safe).
      const explicitSet = (url.searchParams.get('set') || '').replace(/\.(tar|zip)$/i, '').trim();
      const importMode = url.searchParams.get('mode') === 'merge' ? 'merge' : 'replace';
      const activateParam = url.searchParams.get('activate');
      const shouldActivate = activateParam != null ? activateParam === '1' : importMode === 'replace';
      let imported = 0;
      let skipped = 0;
      let format = 'tar';
      try {
        // 现有 tar 解析本就整包驻内存,统一先缓冲再按 magic 分流
        const chunks = [];
        for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const body = Buffer.concat(chunks);
        const isZip = body.length > 4 && body[0] === 0x50 && body[1] === 0x4B && body[2] === 0x03 && body[3] === 0x04;
        format = isZip ? 'zip' : 'tar';
        let entries = null;
        let manifest = null;
        if (isZip) {
          entries = zipParse(body);
          for (const e of entries) {
            if (path.basename(e.name) === 'qsyy.json') {
              try { manifest = JSON.parse(e.data.toString('utf8')); } catch (_) { skipped += 1; }
            }
          }
        }
        // 目标库名:显式 ?set= 用之(替换语义,允许覆盖);否则从包取名(不覆盖已有库,自动加后缀)
        let setName = explicitSet;
        if (!setNameOk(setName)) {
          const want = (manifest?.name && setNameOk(String(manifest.name).trim()) ? String(manifest.name).trim() : '')
            || `导入-${new Date().toISOString().slice(5, 10).replace('-', '')}`;
          setName = want;
          let n = 2;
          while (storeExists(setName)) setName = `${want}-${n++}`;
        }
        const targetDir = path.join(STORES_ROOT, setName);
        if (importMode !== 'merge') fs.rmSync(targetDir, { recursive: true, force: true });
        fs.mkdirSync(targetDir, { recursive: true });
        if (isZip) {
          const plIcons = new Map();          // 'pl-0.jpg' → Buffer
          const audioIds = new Set();
          const removeOldCovers = () => { try { for (const f of fs.readdirSync(targetDir)) if (/^cover\./i.test(f)) fs.unlinkSync(path.join(targetDir, f)); } catch (_) {} };
          for (const e of entries) {
            const base = path.basename(e.name);
            if (base === 'qsyy.json') {
              continue; // 已在命名阶段解析
            } else if (/^pl-\d+\.(jpg|jpeg|png|webp)$/i.test(base)) {
              plIcons.set(base.toLowerCase(), e.data);
            } else if (/^cover\.(jpg|jpeg|png|webp)$/i.test(base)) {
              removeOldCovers();
              fs.writeFileSync(path.join(targetDir, base.toLowerCase()), e.data);
              imported += 1;
            } else if (/^\d+\.m4a$/.test(base)) {
              fs.writeFileSync(path.join(targetDir, base), e.data);
              audioIds.add(base.replace(/\.m4a$/, ''));
              imported += 1;
            } else if (/^\d+\.jpg$/.test(base)) {
              // 歌曲封面(播放建档/导出包携带)
              fs.writeFileSync(path.join(targetDir, base), e.data);
              imported += 1;
            } else if (LYRIC_ENTRY_RE.test(base)) {
              // 歌词 sidecar: <trackId>.lrc / <trackId>.t.lrc / lyrics 格式
              fs.writeFileSync(path.join(targetDir, base.toLowerCase()), e.data);
              imported += 1;
            } else {
              skipped += 1;
            }
          }
          if (manifest?.playlists?.length) {
            // 歌单结构:名称/图标/顺序落 set.json;merge 时追加到现有歌单
            const iconMime = ext => ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
            const pls = manifest.playlists.map(pl => {
              const ref = String(pl.icon || '').toLowerCase();
              const iconEntry = ref && plIcons.has(ref)
                ? `data:${iconMime(ref.split('.').pop())};base64,${plIcons.get(ref).toString('base64')}` : null;
              return {
                name: String(pl.name || '未命名歌单').slice(0, 64),
                icon: iconEntry,
                songs: (Array.isArray(pl.songs) ? pl.songs : []).map(s => String(s?.id || '')).filter(id => /^\d+$/.test(id)),
              };
            });
            const existing = importMode === 'merge' ? readStoreSet(setName) : null;
            writeStoreSet(setName, { v: 1, playlists: existing ? [...existing.playlists, ...pls] : pls });
            // 每首歌写 meta json(名/歌手等);带音频的 complete=true
            for (const pl of manifest.playlists) {
              for (const s of (pl.songs || [])) {
                const id = String(s?.id || '');
                if (!/^\d+$/.test(id)) continue;
                const metaPath = path.join(targetDir, `${id}.json`);
                const hasAudio = audioIds.has(id);
                let keep = false;
                try { keep = JSON.parse(fs.readFileSync(metaPath, 'utf8'))?.complete && !hasAudio; } catch (_) {}
                if (keep) continue; // merge:已有更完整的 meta 不降级
                fs.writeFileSync(metaPath, JSON.stringify({
                  trackId: id, name: String(s?.name || ''),
                  artist: String(s?.artist || ''), album: String(s?.album || ''),
                  duration: Number(s?.duration) || 0,
                  complete: hasAudio,
                  size: hasAudio ? fs.statSync(path.join(targetDir, `${id}.m4a`)).size : 0,
                  downloaded: 0, preview: false, quality: '',
                  // 导出包携带的音效存档 URL 落回 meta;配置本体首次用到时懒补
                  ...(s?.effects?.intelligent ? { effects: { intelligent: String(s.effects.intelligent).slice(0, 2048) } } : {}),
                }));
              }
            }
          }
        } else {
          // tar 分支:沿用原流式解析(喂入已缓冲的 body)
          const validEntry = name => TAR_ENTRY_RE.test(name);
          let buffer = body;
          let mode = 'header';
          let current = null; // { size, taken, out?, need? }
          const padNeeded = size => (512 - (size % 512)) % 512;
          while (buffer.length > 0) {
            if (mode === 'header') {
              if (buffer.length < 512) break;
              const header = buffer.subarray(0, 512);
              buffer = buffer.subarray(512);
              const name = header.toString('utf8', 0, 100).replace(/\0[\s\S]*$/, '');
              const sizeField = header.toString('utf8', 124, 136).replace(/[\0 ]/g, '');
              const size = parseInt(sizeField, 8) || 0;
              const type = header[156];
              const base = path.basename(name);
              const regular = type === 48 || type === 0;
              if (regular && base !== 'backup.json' && validEntry(base)) {
                imported += 1;
                mode = 'data';
                current = { size, taken: 0, out: fs.createWriteStream(path.join(targetDir, base)) };
              } else {
                if (regular && name) skipped += 1;
                const pad = padNeeded(size);
                if (size > 0) { mode = 'skip'; current = { size, taken: 0, need: pad }; }
                else current = null;
              }
            } else if (mode === 'data') {
              const want = Math.min(buffer.length, current.size - current.taken);
              current.out.write(buffer.subarray(0, want));
              current.taken += want;
              buffer = buffer.subarray(want);
              if (current.taken >= current.size) {
                current.out.end();
                const pad = padNeeded(current.size);
                if (pad > 0) { mode = 'pad'; current = { need: pad, taken: 0 }; }
                else current = null, mode = 'header';
              }
            } else if (mode === 'skip') {
              const want = Math.min(buffer.length, current.size - current.taken);
              current.taken += want;
              buffer = buffer.subarray(want);
              if (current.taken >= current.size) {
                if (current.need > 0) { mode = 'pad'; current = { need: current.need, taken: 0 }; }
                else { current = null; mode = 'header'; }
              }
            } else { // pad
              const want = Math.min(buffer.length, current.need - current.taken);
              current.taken += want;
              buffer = buffer.subarray(want);
              if (current.taken >= current.need) { current = null; mode = 'header'; }
            }
          }
          if (current?.out) current.out.end();
        }
        if (setName === activeStoreName()) { storeMeta.clear(); loadStoreMeta(); }   // 合并进活动库:刷新内存 meta
        else if (shouldActivate) switchStore(setName);                                // 替换导入默认切到该库
        sendJson(response, 200, { ok: true, imported, skipped, set: setName, mode: importMode, format });
      } catch (error) {
        sendJson(response, 500, { ok: false, error: error.message });
      }
      return;
    }
    if (route === 'GET /api/effects' || url.pathname === '/api/effects/') {
      sendJson(response, 200, { ok: true, effects: PRESET_EFFECTS.map(p => ({ key: p.key, name: p.name })) });
      return;
    }
    if (url.pathname.startsWith('/api/effects/') && request.method === 'GET') {
      // per-track availability: 智能音效 comes from track_v2 audio_effects (API
      // aligned, tuned per song); the preset catalog mirrors the client's own
      // effect registry (bass_enhance/voice_clean/... ) with equivalent Web
      // Audio chains in the same config format. Availability is derived from
      // the resolve result which is already cached — no extra wait here.
      const trackId = url.pathname.split('/').pop();
      if (!/^\d+$/.test(trackId)) { sendJson(response, 400, { ok: false }); return; }
      const resolved = await ttnetResolve(trackId);
      let map = resolved?.ok ? resolved.effects : null;
      let inlineConfig = null;
      if (map?.intelligent) {
        // 在线拿到最新配置时顺手刷新各库存档(URL 会被上游轮换)。不阻塞响应。
        for (const name of listStoreDirs()) {
          const dir = storeDir(name);
          if (!fs.existsSync(path.join(dir, `${trackId}.json`))) continue;
          recordStoreTrack(dir, { id: trackId, effects: { intelligent: String(map.intelligent) } })
            .then(() => ensureEffectConfigFile(dir, trackId))
            .catch(() => {});
        }
      } else {
        // 会话失效/纯离线播放库曲目:回落到 <id>.json 存档的 URL;配置本体在
        // <id>.effect.json,存在即内联下发(config 优先于 configUrl,前端不发起请求)
        for (const name of listStoreDirs()) {
          const dir = storeDir(name);
          let meta = null;
          try { meta = JSON.parse(await fs.promises.readFile(path.join(dir, `${trackId}.json`), 'utf8')); } catch (_) {}
          if (!meta?.effects?.intelligent) continue;
          map = meta.effects;
          inlineConfig = await ensureEffectConfigFile(dir, trackId);
          break;
        }
      }
      const effects = [];
      if (map?.intelligent) effects.push({ key: 'intelligent', name: '智能音效', configUrl: map.intelligent, ...(inlineConfig ? { config: inlineConfig } : {}), perTrack: true });
      for (const preset of PRESET_EFFECTS) effects.push({ ...preset });
      sendJson(response, 200, { ok: effects.length > 0, effects });
      return;
    }
    if (route === 'GET /api/effect-config') {
      // fetch the DSP chain JSON for an effect (cached; qishui CDN only)
      const target = url.searchParams.get('url') || '';
      try {
        const parsed = new URL(target);
        if (!/(^|\.)qishui\.com$/.test(parsed.hostname)) throw new Error('bad host');
      } catch (_) { sendJson(response, 400, { ok: false }); return; }
      const config = await fetchEffectConfig(target);
      sendJson(response, config ? 200 : 502, config || { ok: false });
      return;
    }
    if (url.pathname.startsWith('/api/online/') && request.method === 'GET') {
      const trackId = url.pathname.split('/').pop();
      const resolved = await ttnetResolve(trackId);
      const info = resolved?.ok ? resolved : (webSession?.cookie ? await resolveOnlineTrack(trackId) : null);
      sendJson(response, 200, {
        ok: Boolean(info),
        error: info ? '' : (resolved?.error === 'restricted' || resolved?.error === 'upstream 200' ? 'unavailable' : (resolved?.error || 'unavailable')),
        info: info ? { quality: info.quality, bitrate: info.bitrate, size: info.size } : null,
      });
      return;
    }
    if (route === 'GET /api/now-playing') {
      sendCachedJson(request, response, nowPlayingJson(url.searchParams.get('lyrics') !== '0' ? 'full' : 'lean'));
      return;
    }
    if (route === 'POST /api/now-playing') {
      try {
        updateNowPlaying(await readBody(request));
        sendJson(response, 200, { ok: true });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: error.message });
      }
      return;
    }
    if (route === 'GET /api/player/control/stream') {
      response.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'access-control-allow-origin': '*',
      });
      response.write(`data: ${JSON.stringify({ ok: true, seq: playerControl.seq, commands: [] })}\n\n`);
      playerControlClients.add(response);
      const keepAlive = setInterval(() => {
        try { response.write(':ping\n\n'); } catch (_) { clearInterval(keepAlive); playerControlClients.delete(response); }
      }, 25000);
      request.on('close', () => { clearInterval(keepAlive); playerControlClients.delete(response); });
      return;
    }
    if (route === 'GET /api/player/control') {
      const sinceParam = url.searchParams.get('since');
      const since = Number(sinceParam);
      sendJson(response, 200, {
        ok: true,
        seq: playerControl.seq,
        commands: sinceParam === null || !Number.isFinite(since) ? [] : playerControl.pending(since),
      });
      return;
    }
    if (route === 'POST /api/player/control') {
      if (!sameOriginControl(request)) {
        sendJson(response, 403, { ok: false, error: 'forbidden' });
        return;
      }
      try {
        const input = await readBody(request);
        const command = playerControl.push(input.action, input.value);
        if (!command) {
          sendJson(response, 400, { ok: false, error: 'unknown action' });
          return;
        }
        broadcastPlayerCommand(command);
        sendJson(response, 200, { ok: true, command });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: error.message });
      }
      return;
    }
    if (route === 'GET /api/player/queue') {
      sendJson(response, 200, { ok: true, ...playerQueueState });
      return;
    }
    if (route === 'POST /api/player/queue') {
      if (!sameOriginControl(request)) {
        sendJson(response, 403, { ok: false, error: 'forbidden' });
        return;
      }
      try {
        updatePlayerQueue(await readBody(request));
        sendJson(response, 200, { ok: true });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: error.message });
      }
      return;
    }
    if (route === 'GET /api/lyrics/current') {
      sendCachedJson(request, response, nowPlayingJson('current'));
      return;
    }
    if (url.pathname.startsWith('/api/lyrics/') && request.method === 'GET') {
      // Lyrics ride along in the signed track_v2 payload (ttnet path). v2 keeps
      // the per-word timings so the front end can render karaoke highlight; the
      // flat LRC is still produced for file tagging. Cached on disk per track,
      // and a v1 (lrc-only) cache is transparently upgraded on next request.
      //
      // A cache library can override the online lyrics with sidecar files
      // (<id>.lrc / lyrics/<id>.ttml / ...). `?source=local|qishui|auto`
      // controls precedence; `?fresh=1` forces the network path.
      const trackId = url.pathname.split('/').pop();
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(trackId)) { sendJson(response, 400, { ok: false, error: 'bad track id' }); return; }
      const setParam = url.searchParams.get('set') || '';
      // Optional title/artist so the TTML fallback can match songs that are
      // not the current now-playing snapshot (panel opened before playback).
      const queryMeta = { title: url.searchParams.get('title') || '', artist: url.searchParams.get('artist') || '' };
      const source = url.searchParams.get('source') || 'auto';
      const fresh = url.searchParams.get('fresh') === '1';
      const forceNetwork = source === 'qishui' || fresh;
      const localOnly = source === 'local';
      // Explicit community-file pick (from the search UI): fetch + persist,
      // bypassing the auto matcher and the negative cache.
      const ttmlFile = url.searchParams.get('ttmlFile') || '';
      if (ttmlFile) {
        const applied = await applyTtmlFile(trackId, ttmlFile);
        sendJson(response, 200, applied.ok ? { ...applied, cached: false } : applied);
        return;
      }
      const local = readLocalLyrics(trackId, setParam);
      if (local && !forceNetwork) {
        sendJson(response, 200, { ok: true, ...local, cached: false, source: 'local' });
        return;
      }
      const cached = readCachedLyrics(trackId);
      if (cached && !forceNetwork) {
        // A cached plain-LRC payload gets one community-TTML upgrade attempt
        // (negative results cached 30 min), then keeps serving from disk.
        if (!hasWordTimings(cached)) {
          const upgraded = await fetchTtmlLyrics(trackId, ttmlQueryMeta(trackId, queryMeta), { fresh });
          if (upgraded) {
            writeLyricsCache(trackId, upgraded);
            sendJson(response, 200, { ok: true, ...upgraded, cached: false, source: 'ttml-db' });
            return;
          }
        }
        sendJson(response, 200, { ok: true, ...cached, cached: true, source: 'qishui' });
        return;
      }
      if (localOnly) {
        sendJson(response, 200, { ok: false, error: 'no-lyric', source: 'local' });
        return;
      }
      const resolved = await ttnetResolve(trackId);
      const built = buildLyrics(resolved);
      if (built && !hasWordTimings(built)) {
        const upgraded = await fetchTtmlLyrics(trackId, ttmlQueryMeta(trackId, queryMeta), { fresh });
        if (upgraded) {
          writeLyricsCache(trackId, upgraded);
          sendJson(response, 200, { ok: true, ...upgraded, cached: false, source: 'ttml-db' });
          return;
        }
      }
      if (built) {
        writeLyricsCache(trackId, built);
        sendJson(response, 200, { ok: true, ...built, cached: false, source: 'qishui' });
        return;
      }
      const fallback = await fetchTtmlLyrics(trackId, ttmlQueryMeta(trackId, queryMeta), { fresh });
      if (fallback) {
        writeLyricsCache(trackId, fallback);
        sendJson(response, 200, { ok: true, ...fallback, cached: false, source: 'ttml-db' });
        return;
      }
      if (cached?.lrc) {
        sendJson(response, 200, { ok: true, v: 1, lrc: cached.lrc, name: cached.name || '', cached: true, source: 'qishui' });
        return;
      }
      sendJson(response, 200, { ok: false, error: resolved?.ok === false && resolved?.error === 'restricted' ? 'unavailable' : 'no-lyric' });
      return;
    }
    if (url.pathname === '/v1/lyric') {
      if (request.method === 'GET') { foliaLyricResponse(request, response); return; }
      sendJson(response, 405, { error: 'Method not allowed.' });
      return;
    }
    if (route === 'GET /api/ttml/search') {
      // Manual-match candidates from the community TTML index. Read-only;
      // applying a pick goes through /api/lyrics/:id?ttmlFile=…
      const title = url.searchParams.get('title') || '';
      if (!title.trim()) { sendJson(response, 400, { ok: false, error: 'title required' }); return; }
      const index = await loadTtmlIndex();
      if (!index) { sendJson(response, 200, { ok: false, error: 'index-unavailable', entries: [] }); return; }
      const entries = searchTtmlEntries(index, {
        title,
        artist: url.searchParams.get('artist') || '',
        limit: Number(url.searchParams.get('limit')) || 12,
      });
      sendJson(response, 200, { ok: true, entries });
      return;
    }
    if (route === 'GET /api/cover') {
      proxyImage(url.searchParams.get('url') || '', response);
      return;
    }
    if (route === 'POST /api/download') {
      const input = await readBody(request);
      const job = startDownload(input);
      sendJson(response, 200, { ok: true, job });
      return;
    }
    if (route === 'GET /api/downloads') {
      sendJson(response, 200, { jobs: [...downloadJobs.values()].slice(-100).reverse(), dir: DOWNLOAD_DIR });
      return;
    }
    if (route === 'POST /api/open-downloads') {
      try {
        const { cmd, args } = openFolder(DOWNLOAD_DIR);
        execFileSync(cmd, args, { stdio: 'ignore' });
        sendJson(response, 200, { ok: true });
      }
      catch (error) { sendJson(response, 500, { ok: false, error: error.message }); }
      return;
    }
    if (route === 'POST /api/open-client') {
      try {
        const { cmd, args } = openClient();
        execFileSync(cmd, args, { stdio: 'ignore' });
        sendJson(response, 200, { ok: true });
      }
      catch (error) { sendJson(response, 500, { ok: false, error: error.message }); }
      return;
    }
    if (url.pathname.startsWith('/api/monitor/') && request.method === 'GET') {
      // long-poll: wait until the track has a ready cache chunk (user plays it
      // in the official client meanwhile), up to 120s
      const trackId = url.pathname.split('/').pop();
      const deadline = Date.now() + 120000;
      const check = async () => {
        const scan = await scanTrack(trackId);
        if (scan?.candidates?.[0]) { sendJson(response, 200, { ok: true, ready: true }); return; }
        if (Date.now() > deadline || response.writableEnded) { sendJson(response, 200, { ok: true, ready: false }); return; }
        setTimeout(check, 3000);
      };
      check();
      return;
    }
    if (route === 'GET /api/version') {
      sendJson(response, 200, { ok: true, version: APP_VERSION, repo: APP_REPO, pid: process.pid, shell: process.versions.electron ? 'electron' : 'standalone' });
      return;
    }
    if (route === 'GET /api/latest-release') {
      const tag = await resolveLatestRelease();
      sendJson(response, 200, tag ? { ok: true, tag } : { ok: false, error: 'resolve failed' });
      return;
    }
    if (route === 'GET /api/release/latest') {
      sendJson(response, 200, await resolveReleaseInfo());
      return;
    }
    if (route === 'GET /api/stats') {
      try {
        const snapshot = path.join(os.tmpdir(), `qsyy-info-${Date.now()}.db`);
        fs.copyFileSync(path.join(CACHE_DIR, 'info.db'), snapshot);
        const lmdb = require(LMDB_MODULE);
        const env = lmdb.open({ path: snapshot, readOnly: true, useVersions: false });
        const totalCachedSize = Number(env.get('totalCachedSize')) || 0;
        env.close();
        fs.unlinkSync(snapshot);
        sendJson(response, 200, { ok: true, totalCachedSize });
      } catch (_) {
        sendJson(response, 200, { ok: true, totalCachedSize: 0 });
      }
      return;
    }
    if (route === 'GET /api/events') {
      response.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        'access-control-allow-origin': '*',
      });
      response.write(':ok\n\n');
      // push-on-change: the 1s serialize-everything timer only existed to
      // catch job updates; the bus knows when they happen
      let lastPayload = '';
      const send = () => {
        const snapshot = [...downloadJobs.values()].slice(-20).map(j => ({ jobId: j.jobId, status: j.status, progress: j.progress, phase: j.phase }));
        const payload = `data: ${JSON.stringify({ jobs: snapshot })}\n\n`;
        if (payload === lastPayload) return;
        lastPayload = payload;
        try { response.write(payload); } catch (_) {}
      };
      const wake = () => send();
      progressWakers.add(wake);
      request.on('close', () => progressWakers.delete(wake));
      send();
      return;
    }
    sendJson(response, 404, { ok: false, error: 'not found' });
  } catch (error) {
    logger('standalone-request-failed', { route, message: error?.message || String(error) });
    try { sendJson(response, 500, { ok: false, error: error?.message || String(error) }); }
    catch (_) { try { response.destroy(); } catch (_) {} }
  }
};

const server = http.createServer((request, response) => {
  // a rejected handler promise must never escape as an unhandledRejection
  Promise.resolve(serverHandler(request, response)).catch(error => recordFault('handler-rejection', error));
});

// Abrupt socket teardowns (phone locking mid-stream, Wi-Fi drops) emit
// 'clientError'; without a listener Node would answer with a raw 400 and in
// some paths surface the exception. Reply politely and move on.
server.on('clientError', (error, socket) => {
  try {
    if (socket.writable && !socket.destroyed) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    else socket.destroy();
  } catch (_) { try { socket.destroy(); } catch (_) {} }
});

// Static assets are tiny and read on every page load — keep them in memory
// instead of hitting disk per request, BUT re-read when the file changes on
// disk (mtime): a stale in-memory copy once served an old app.js for the
// whole session, since frontend edits don't restart the server.
const staticFiles = (() => {
  const cache = new Map(); // name → { buf, mtimeMs }
  const load = name => {
    const file = path.join(publicDir, name);
    try {
      const mtimeMs = fs.statSync(file).mtimeMs;
      let entry = cache.get(name);
      if (!entry || entry.mtimeMs !== mtimeMs) {
        entry = { buf: fs.readFileSync(file), mtimeMs };
        cache.set(name, entry);
      }
      return entry.buf;
    } catch (_) { return Buffer.alloc(0); }
  };
  return {
    get index() { return load('index.html'); },
    get 'style.css'() { return load('style.css'); },
    get 'manifest.webmanifest'() { return load('manifest.webmanifest'); },
    get 'qr-signer.html'() { return load('qr-signer.html'); },
    get 'qr-driver.html'() { return load('qr-driver.html'); },
    get 'desktop-lyrics.html'() { return load('desktop-lyrics.html'); },
    get 'obs.html'() { return load('obs.html'); },
    get 'obs-stage.html'() { return load('obs-stage.html'); },
    get 'obs-card.html'() { return load('obs-card.html'); },
    get 'sdk-glue.js'() { return load('security/sdk-glue.js'); },
    icon: name => load(`icons/${name}`),
    js: name => load(`js/${name}`),
  };
})();

// (resolve/online cache sweeping merged into the 5-min janitor above)

// EADDRINUSE is recoverable: a qsyy sibling holding the port is always
// replaced by the newest starter (the desktop shell reclaims stale dev
// servers; repeat launches take over crashed predecessors), while a foreign
// holder is never killed — standalone exits with a clear message and the
// Electron shell falls back to an ephemeral port published via
// QSYY_SERVER_URL. Without an 'error' listener here the failure surfaced as
// an uncaughtException that the crash-safety net swallowed, leaving a zombie
// process serving nothing — and the shell happily loading whatever answered
// on :18790.
let takeoverAttempted = false;
function fallbackListen() {
  if (process.versions.electron) {
    server.listen(0, HOST);
    return;
  }
  console.error(`[qsyy] port ${PORT} is held by a non-qsyy process — set QSYY_PORT to pick another`);
  process.exit(1);
}
server.on('error', error => {
  if (error?.code !== 'EADDRINUSE') { recordFault('server-error', error); return; }
  if (takeoverAttempted) { fallbackListen(); return; }
  takeoverAttempted = true;
  evictPortHolder(PORT)
    .then(evicted => (evicted ? setTimeout(() => server.listen(PORT, HOST), 150) : fallbackListen()))
    .catch(() => fallbackListen());
});

server.on('listening', () => {
  const address = server.address();
  const boundPort = typeof address === 'object' && address ? address.port : PORT;
  process.env.QSYY_SERVER_URL = `http://127.0.0.1:${boundPort}`;
  writeInstanceFile(boundPort);
  console.log(`[qsyy] standalone app: http://${HOST}:${boundPort}`);
  if (HOST === '0.0.0.0' || HOST === '::') {
    for (const [name, infos] of Object.entries(os.networkInterfaces())) {
      for (const info of infos || []) {
        if (info.family === 'IPv4' && !info.internal) console.log(`[qsyy] LAN: http://${info.address}:${boundPort}  (${name})`);
      }
    }
  }
  console.log(`[qsyy] cache: ${CACHE_DIR}`);
  console.log(`[qsyy] downloads: ${DOWNLOAD_DIR}`);
});

server.listen(PORT, HOST);





