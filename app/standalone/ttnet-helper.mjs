// TTNet helper: a resident subprocess that runs the QiShui client's own
// network stack (libsscronet + mssdk signing) so the standalone app can call
// signed endpoints (track_v2 play URLs) with the client's session — zero login.
//
// Protocol: JSON lines on stdin/stdout.
//   → {"cmd":"resolve","trackId":"123"}
//   ← {"ok":true,"url":"https://...","quality":"highest","bitrate":260000}
//   ← {"ok":false,"error":"..."}
//   → {"cmd":"feed","feedType":1,"count":30,"feedMode":""}
//   ← {"ok":true,"items":[{id,name,artists,album,duration,cover,colors,vip,qualities,lyric}]}
//
// Native modules can hard-crash (CHECK-failed FATAL); running them in this
// dedicated process keeps the main server alive — it just respawns on demand.
//
// Cross-platform notes:
//   macOS    — dylibs under Contents/Frameworks, loaded with RTLD_GLOBAL so
//              mssdk is resident before sscronet looks it up by name.
//   Windows  — DLLs under resources\app.asar.unpacked; the signing DLL is
//              preloaded so load-time imports resolve to the resident copy.
//   Linux    — same preload order via RTLD_GLOBAL; SONAME resolution finds it.
// If the client or its libraries are missing, the helper starts with
// ok:false and the server transparently falls back to the QR web-session path.
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { PLATFORM, CLIENT_DATA, CLIENT_PACKAGES, CLIENT_ROOTS, NATIVE_LIBS, OS_CACHE_ROOT } from './platform.mjs';
import { readClientCookies } from './cookies.mjs';

const helperDir = path.dirname(fileURLToPath(import.meta.url));
const WEB_SESSION_FILE = path.join(OS_CACHE_ROOT, 'qsyy', 'web-session.json');

// Windows Electron can hold an exclusive lock on Network/Cookies while the
// player is running. The web (QR) session lives in our own cache dir and is
// readable at all times; use it whenever the client cookie file is locked or
// contains no usable cookies.
function readWebSessionCookies() {
  try {
    const session = JSON.parse(fs.readFileSync(WEB_SESSION_FILE, 'utf8'));
    return typeof session.cookie === 'string' && session.cookie ? session.cookie : '';
  } catch (_) { return ''; }
}

function latestPackageDir() {
  // 新版客户端把原生模块放在安装版本目录的 resources/app.asar.unpacked 下，
  // 老版在 Roaming/SodaMusic/Packages/<version>/app.asar.unpacked。两处都找。
  const roots = [];
  if (CLIENT_ROOTS.app) roots.push(path.join(CLIENT_ROOTS.app, 'resources'));
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(CLIENT_PACKAGES, 'config.json'), 'utf8'));
    if (cfg.latestVersion) roots.push(path.join(CLIENT_PACKAGES, cfg.latestVersion));
    const versions = fs.readdirSync(CLIENT_PACKAGES, { withFileTypes: true })
      .filter(d => d.isDirectory() && /^\d+\.\d+\.\d+$/.test(d.name))
      .map(d => path.join(CLIENT_PACKAGES, d.name))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    roots.push(...versions);
  } catch (_) {}
  for (const root of roots) {
    const dirs = [path.join(root, 'app.asar.unpacked'), root];
    for (const dir of dirs) {
      if (fs.existsSync(path.join(dir, 'ttnet.node'))) return dir;
    }
  }
  return '';
}

const require2 = createRequire(import.meta.url);
const dlopen = file => {
  if (!file || !fs.existsSync(file)) return false;
  try {
    process.dlopen({ exports: {} }, file, os.constants.dlopen.RTLD_GLOBAL | os.constants.dlopen.RTLD_NOW);
    return true;
  } catch (e) {
    // "did not self-register" still leaves the lib loaded in the process
    if (!/self-register/.test(e.message)) return false;
    return true;
  }
};

// Order matters on every platform: the signing lib (mssdk) must be resident
// before the cronet engine resolves it by name.
const metasecOk = dlopen(NATIVE_LIBS.metasec);
const engineOk = dlopen(NATIVE_LIBS.cronet);

// The client's ttnet native module (same module name on all platforms).
const ttnetModule = (() => {
  const dir = latestPackageDir();
  if (!dir) return '';
  const file = path.join(dir, 'ttnet.node');
  return fs.existsSync(file) ? file : '';
})();

let ttnet = null;
if (metasecOk && engineOk && ttnetModule) {
  try {
    // Windows: ttnet.node is a C++ addon linked against the client's
    // sscronet.dll. Windows DLL search only consults PATH (not RTLD_GLOBAL),
    // so put both the install root and the unpacked dir ahead of PATH before
    // loading. Without this, require() fails with "specified module not found"
    // even though sscronet.dll has already been dlopen'd.
    if (PLATFORM === 'win32') {
      const dirs = new Set([path.dirname(ttnetModule)]);
      if (CLIENT_ROOTS.app) dirs.add(CLIENT_ROOTS.app);
      for (const [k, v] of Object.entries(NATIVE_LIBS)) { if (v) dirs.add(path.dirname(v)); }
      process.env.PATH = [...dirs, process.env.PATH || ''].join(path.delimiter);
    }
    ttnet = require2(ttnetModule);
  } catch (e) {
    if (process.env.QSYY_DEBUG) console.error('[helper] ttnet load failed:', e.message);
  }
}

function readCookies() {
  const fromClient = readClientCookies(CLIENT_DATA.cookies);
  return fromClient || readWebSessionCookies();
}

function deviceParams() {
  // Same identity the client itself uses (from its API query strings).
  return { deviceid: '2433637762995168', installid: '1167019340224857' };
}

// Plain dylib: Node reports "did not self-register" after the constructor
// has already run. That constructor is the whole point.
function armQuietExit() {
  if (PLATFORM !== 'darwin' || process.env.QSYY_DEBUG || process.env.SODA_DEBUG) return;
  const bundled = path.join(helperDir, 'native', 'quiet-trap.dylib');
  let file = fs.existsSync(bundled) ? bundled : '';
  if (!file) {
    const source = path.join(helperDir, 'native', 'quiet-trap.c');
    const built = path.join(os.tmpdir(), `qsyy-quiet-trap-${process.arch}.dylib`);
    if (fs.existsSync(source)) {
      try {
        const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
        execFileSync('cc', ['-shared', '-fPIC', '-O2', '-arch', arch, '-o', built, source], { timeout: 20000, stdio: 'ignore' });
        if (fs.existsSync(built)) file = built;
      } catch (_) {}
    }
  }
  if (file) dlopen(file);
}

let ready = false;
if (ttnet) {
  try {
    const store = path.join(os.tmpdir(), 'qsyy-ttnet');
    fs.rmSync(store, { recursive: true, force: true });
    fs.mkdirSync(store, { recursive: true });
    const dev = deviceParams();
    ttnet.initTTNet({
      appName: 'SodaMusic', appID: 386088, channel: 'official',
      versionCode: '30060000', deviceID: dev.deviceid,
      devicePlatform: PLATFORM === 'darwin' ? 'MacOS' : 'PC',
      deviceType: PLATFORM === 'darwin' ? 'Mac' : 'PC',
      isMainProcess: true, storagePath: store,
      useInjectMode: false,               // own global context instead of waiting for the client's network service
      domainHttpDns: 'httpdns.volcengine.com',
      domainBOE: 'boe.bytedance.com',
      domainNetlog: 'log.qishui.com',
    });
    ready = true;
  } catch (_) {}
}
// After initTTNet, so this replaces handlers the signing library just installed.
armQuietExit();

// ttnet.request() returns an External whose finalizer calls
// Cronet_UrlRequest_Destroy. Dropping that object while the request is still
// marked started trips CHECK(!started_) on TTNet-AN-IO and kills this
// process. Hold every handle until a terminal event, and drop it on a later
// turn so Destroy runs after the completion callback has returned.
const liveRequests = new Set();

function releaseRequest(handle) {
  if (!handle) return;
  setImmediate(() => liveRequests.delete(handle));
}

function engineRequest(url, method, headers, body) {
  return new Promise(resolve => {
    let acc = '';
    let status = 0;
    let settled = false;
    let handle = null;
    const finish = (result) => {
      const current = handle;
      if (settled) {
        releaseRequest(current);
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(result);
      releaseRequest(current);
    };
    const timer = setTimeout(() => {
      try {
        if (handle && typeof ttnet.cancel === 'function') ttnet.cancel(handle);
      } catch (_) {}
      if (!settled) {
        settled = true;
        resolve({ status: 0, body: '' });
      }
    }, 15000);
    try {
      handle = ttnet.request({ url, method, headers, body: body || undefined }, {
        onEvent: ev => {
          if (ev.type === 'response') status = ev.statusCode;
          else if (ev.type === 'data') acc += typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8');
          else if (ev.type === 'end') finish({ status, body: acc });
          else if (ev.type === 'error') finish({ status: 0, body: '' });
        },
      });
      if (handle) liveRequests.add(handle);
      if (settled) releaseRequest(handle);
    } catch (e) {
      finish({ status: 0, body: '' });
    }
  });
}

function pickBestUrl(payload) {
  let model = payload?.track_player?.video_model;
  for (let depth = 0; depth < 3 && typeof model === 'string'; depth += 1) {
    try { model = JSON.parse(model); } catch (_) { model = null; }
  }
  let best = null;
  const walk = node => {
    if (!node || typeof node !== 'object') return;
    if (node.main_url) {
      const bitrate = node.video_meta?.bitrate || 0;
      if (!best || bitrate > best.bitrate) {
        let url = String(node.main_url);
        if (!/^https?:\/\//.test(url)) { try { url = Buffer.from(url, 'base64').toString('utf8'); } catch (_) { return; } }
        if (/^https?:\/\//.test(url)) {
          // streams from the CDN are CENC-encrypted; the key material rides along
          const info = node.encrypt_info || {};
          best = {
            url, bitrate, quality: node.video_meta?.quality || '', size: node.video_meta?.size || 0,
            encrypted: Boolean(info.encrypt),
            method: info.encryption_method || '',
            spade: info.spade_a || '',
          };
        }
      }
    }
    for (const value of Object.values(node)) walk(value);
  };
  walk(model);
  if (!best) {
    // some responses keep play info on the track object instead
    const list = payload?.track?.audio_info?.play_info_list || payload?.track?.play_info_list || [];
    for (const item of list) {
      if (item.main_play_url && /^https?:\/\//.test(item.main_play_url) && (!best || (item.bitrate || 0) > best.bitrate)) {
        best = { url: item.main_play_url, bitrate: item.bitrate || 0, quality: item.quality || '', size: item.size || 0, encrypted: false, method: '', spade: '' };
      }
    }
  }
  return best;
}

const isMac = PLATFORM === 'darwin';
const platformQuery = isMac ? 'device_platform=MacOS&os=Darwin' : 'device_platform=PC&os=Windows';
const commonIdentityQuery = (dev) =>
  `aid=386088&app_version=3.6.0&channel=official&${platformQuery}&deviceid=${dev.deviceid}&installid=${dev.installid}`;

// 推荐流：复用 helper 已加载的客户端签名网络栈（mssdk + cronet），不引入额外原生依赖。
// feed/song-tab 是 POST 签名接口，签名覆盖 URL + 所有请求头，x-ss-stub 是 body 的 MD5 大写。
async function fetchFeed(feedType = 1, count = 30, feedMode = '') {
  if (!ready) return { ok: false, error: 'ttnet unavailable' };
  const cookie = readCookies();
  // feed/song-tab 允许匿名访问（实测无 cookie 也返回 200 + 完整 items）。
  // 客户端 Cookies 文件常被播放器独占锁定，读不到不该让推荐流整体失效。
  const needEngine = Boolean(cookie);
  const dev = deviceParams();
  const body = JSON.stringify({
    is_first_request: true, feed_type: feedType, feed_mode: feedMode,
    count, full_media: true, with_client_cache: false,
  });
  const q = new URLSearchParams({
    aid: '386088', app_name: 'luna_pc', region: 'cn', geo_region: 'cn',
    os_region: 'cn', sim_region: '', device_id: dev.deviceid, cdid: '', iid: '',
    version_name: '3.9.0', version_code: '30090000', channel: 'official',
    build_mode: 'master', network_carrier: '', ac: 'wifi',
    tz_name: 'Asia/Shanghai', resolution: '',
    device_platform: isMac ? 'macos' : 'windows',
    device_type: isMac ? 'Mac' : 'Windows',
    os_version: isMac ? 'macOS' : 'Windows 11',
    fp: dev.deviceid,
  });
  const url = `https://api.qishui.com/luna/pc/feed/song-tab?${q.toString()}`;
  const headers = {
    cookie,
    'content-type': 'application/json; charset=utf-8',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    accept: 'application/json, text/plain, */*',
    'x-luna-background-type': 'foreground',
    'x-luna-is-background-req': '0',
    'x-luna-is-local-user': '0',
    'x-tt-trace-id': `00-${randomBytes(8).toString('hex')}-${randomBytes(8).toString('hex')}-01`,
    'x-ss-stub': createHash('md5').update(body).digest('hex').toUpperCase(),
    'accept-encoding': 'gzip, deflate',
  };
  let r;
  if (needEngine) {
    r = await engineRequest(url, 'POST', headers, body);
  } else {
    const resp = await fetch(url, { method: 'POST', headers, body });
    r = { status: resp.status, body: await resp.text() };
  }
  if (process.env.TTNET_DEBUG) console.error('DEBUG feed/song-tab:', r.status, r.body.length, 'B,', r.body.slice(0, 150));
  if (r.status !== 200 || !r.body) return { ok: false, error: `upstream ${r.status || 'error'}` };
  let payload = null;
  try { payload = JSON.parse(r.body); } catch (_) {}
  const items = [];
  for (const item of payload?.items || payload?.data?.items || []) {
    const t = item?.entity?.track_wrapper?.track || item?.track_wrapper?.track || item?.track;
    if (!t?.id) continue;
    items.push({
      id: String(t.id),
      name: t.name || '',
      artists: (t.artists || []).map(a => a.name).filter(Boolean),
      album: t.album?.name || '',
      duration: Number(t.duration) || 0,
      cover: t.album?.url_cover || null,
      colors: (t.album?.cover_gradient_effect_color || []).map(c => c.rgb).filter(Boolean),
      vip: t.is_vip === true || t.audition_info?.is_audition === true,
      qualities: Array.isArray(t.bit_rates) ? t.bit_rates.map(b => b.quality || b).filter(Boolean) : [],
      lyric: Boolean(t.song_maker_team?.lyricists?.length) || Boolean(t.karaoke?.supported),
    });
  }
  return { ok: true, items };
}

async function resolveTrack(trackId) {
  if (!ready) return { ok: false, error: 'ttnet unavailable' };
  const cookie = readCookies();
  if (!cookie) return { ok: false, error: 'client not logged in' };
  const dev = deviceParams();
  // 客户端 3.9.0 起 /luna/pc/track_v2 返回 HTTP 200 + 0 bytes(接口下线/风控),
  // 换用 GetTrack 的 /luna/track(GET):一次返回 track_player.video_model
  // (video_list + encrypt_info)与 lyric.content,正是下面 pickBestUrl/歌词解析的结构。
  // 参数与 feed/song-tab 同款全量身份,版本跟客户端对齐(3.9.0/30090000)。
  const q = new URLSearchParams({
    aid: '386088', app_name: 'luna_pc', region: 'cn', geo_region: 'cn',
    os_region: 'cn', sim_region: '', device_id: dev.deviceid, cdid: '', iid: '',
    version_name: '3.9.0', version_code: '30090000', channel: 'official',
    build_mode: 'master', network_carrier: '', ac: 'wifi',
    tz_name: 'Asia/Shanghai', resolution: '',
    device_platform: isMac ? 'macos' : 'windows',
    device_type: isMac ? 'Mac' : 'Windows',
    os_version: isMac ? 'macOS' : 'Windows 11',
    fp: dev.deviceid,
  });
  const r = await engineRequest(
    `https://api.qishui.com/luna/track?${q.toString()}&track_id=${trackId}&type=full&media_type=track`,
    'GET',
    { cookie, 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36' },
  );
  if (process.env.TTNET_DEBUG) console.error('DEBUG track:', r.status, r.body.length, 'B,', r.body.slice(0, 150));
  if (r.status !== 200 || !r.body) return { ok: false, error: `upstream ${r.status || 'error'}` };
  let payload = null;
  try { payload = JSON.parse(r.body); } catch (_) {}
  if (!payload?.track_player) {
    // risk-gated / restricted track (short payload without player data)
    return { ok: false, error: 'restricted' };
  }
  const best = pickBestUrl(payload);
  if (!best) return { ok: false, error: 'no stream url' };
  const effects = payload.track_player?.audio_effects || null;
  // entitlement gate: non-VIP accounts get ~60s streams for VIP tracks
  const trackSeconds = (payload.track?.duration || 0) / 1000;
  const streamSeconds = best.bitrate ? (best.size * 8) / best.bitrate : 0;
  const preview = trackSeconds > 30 && streamSeconds > 0 && streamSeconds < trackSeconds * 0.6;
  // LRC lyrics ride along in the same payload (content = "[mm:ss.xx] line" text)
  const lyric = payload.lyric?.content
    ? { content: payload.lyric.content, cn: payload.lyric?.translations?.cn || '' }
    : null;
  return {
    ok: true, ...best, effects, preview, lyric,
    name: payload.track?.name || '',
    // 同步客户端缓存为库时用于补全档案(歌名/歌手/专辑/时长/封面)
    artist: (payload.track?.artists || []).map(a => a.name).filter(Boolean).join(' / '),
    album: payload.track?.album?.name || '',
    duration: Number(payload.track?.duration) || 0,
    cover: payload.track?.album?.url_cover || null,
  };
}

// ---- line protocol ----
process.stdout.write(JSON.stringify({ ok: ready, cmd: 'hello', platform: PLATFORM }) + '\n');
let buffer = '';
let pending = 0;
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg = null;
    try { msg = JSON.parse(line); } catch (_) {}
    if (msg?.cmd === 'resolve' && msg.trackId) {
      pending += 1;
      resolveTrack(String(msg.trackId))
        .then(result => process.stdout.write(JSON.stringify({ cmd: 'resolve', trackId: msg.trackId, ...result }) + '\n'))
        .catch(error => process.stdout.write(JSON.stringify({ cmd: 'resolve', trackId: msg.trackId, ok: false, error: String(error?.message || error) }) + '\n'))
        .finally(() => { pending -= 1; });
    }
    if (msg?.cmd === 'feed') {
      pending += 1;
      fetchFeed(Number(msg.feedType) || 1, Math.max(1, Math.min(100, Number(msg.count) || 30)), String(msg.feedMode || '').slice(0, 64))
        .then(result => process.stdout.write(JSON.stringify({ cmd: 'feed', ...result }) + '\n'))
        .catch(error => process.stdout.write(JSON.stringify({ cmd: 'feed', ok: false, error: String(error?.message || error) }) + '\n'))
        .finally(() => { pending -= 1; });
    }
  }
});
process.stdin.on('end', () => {
  const exitWhenIdle = () => (pending === 0 ? process.exit(0) : setTimeout(exitWhenIdle, 100));
  exitWhenIdle();
});
