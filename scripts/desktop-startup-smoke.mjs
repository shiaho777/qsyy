import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const electron = createRequire(import.meta.url)('../desktop/node_modules/electron');
const lmdb = createRequire(import.meta.url)('../app/bridge/node_modules/lmdb');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qsyy desktop '));
const profile = path.join(home, 'profile');
const cache = path.join(home, 'LunaCacheV2');
const info = path.join(cache, 'info.db');
const log = path.join(profile, 'logs', 'startup.log');
const windows = process.platform === 'win32';
let child;

try {
  fs.mkdirSync(cache);
  fs.mkdirSync(profile);
  fs.writeFileSync(info, 'invalid cache');
  child = spawn(electron, [`--user-data-dir=${profile}`, path.join(root, 'desktop')], {
    env: {
      ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
      QSYY_CACHE_DIR: cache, QSYY_PORT: '0', QSYY_HOST: '127.0.0.1',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  let url;
  for (let i = 0; i < 150; i++) {
    assert.equal(child.exitCode, null, 'Electron exited during startup');
    if (windows && fs.existsSync(log)) {
      const events = fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
      if (events.some(e => e.event === 'window-loaded')) {
        assert.ok(events.some(e => e.event === 'crash-reporter'));
        url = events.find(e => e.event === 'server-verified')?.url;
      }
    } else if (!windows) {
      url = output.match(/standalone app: (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    }
    if (url) break;
    await sleep(200);
  }
  assert.ok(url, 'Electron did not finish starting');
  const get = async route => {
    const response = await fetch(url + route, { signal: AbortSignal.timeout(10000) });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal((await get('/api/version')).pid, child.pid);
  assert.deepEqual(await get('/api/stats'), { ok: true, totalCachedSize: 0 });
  fs.unlinkSync(info);
  const db = lmdb.open({ path: info });
  db.putSync('totalCachedSize', 123456789);
  await db.close();
  assert.deepEqual(await get('/api/stats'), { ok: true, totalCachedSize: 123456789 });
  assert.equal((await get('/api/version')).pid, child.pid);
  console.log('Electron stayed up and recovered after invalid cache data');
} catch (error) {
  if (fs.existsSync(log)) console.error(fs.readFileSync(log, 'utf8'));
  throw error;
} finally {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 8 });
}
