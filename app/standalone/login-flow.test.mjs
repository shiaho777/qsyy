import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

for (const platform of ['linux', 'android']) test(platform + ' QR flows share throttling, cancellation and account validation', { timeout: 20000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qsyy-login-'));
  const cache = path.join(home, '.cache', 'qsyy', 'qsyy');
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, 'web-session.json'), '{}');
  const mock = `
    import https from 'node:https';
    import { EventEmitter } from 'node:events';
    let next = 0;
    let temporaryFailure = !process.env.RESTART;
    let attempts = 0;
    let time = Date.now();
    Date.now = () => time;
    process.on('message', () => { time += 6000; process.send('advanced'); });
    https.request = (url, options, respond) => {
      const req = new EventEmitter();
      req.setTimeout = () => {};
      req.end = () => {
        const route = new URL(url).pathname;
        const valid = options.headers.cookie === 'sessionid=fixture';
        const res = new EventEmitter();
        res.headers = {};
        res.statusCode = 200;
        let json;
        if (route.endsWith('/get_qrcode/') && next === 0) {
          next++;
          res.statusCode = 429;
          res.headers['retry-after'] = '6';
          json = {};
        }
        else if (route.endsWith('/get_qrcode/')) json = { data: { token: 'mock' + ++next } };
        else if (route.endsWith('/check_qrconnect/')) {
          attempts++;
          if (attempts === 1) json = { data: { error_code: 2046 } };
          else if (attempts === 2) {
            res.headers['set-cookie'] = ['handoff=initial; Path=/'];
            json = null;
          }
          else if (attempts === 3 && options.method === 'GET' && options.headers.cookie === 'handoff=initial') {
            json = { data: { status: '1' } };
          }
          else {
            res.headers['set-cookie'] = ['sessionid=fixture; Path=/; HttpOnly'];
            json = { data: { status: '3' } };
          }
        }
        else if (route.endsWith('/me') && valid && temporaryFailure) {
          temporaryFailure = false;
          res.statusCode = 503;
          json = {};
        }
        else if (route.endsWith('/me')) json = valid ? { my_info: { nickname: 'test' } } : { code: 401 };
        else if (route.endsWith('/playlist')) json = { playlists: valid ? ['selected'] : [] };
        else throw Error('unexpected request');
        respond(res);
        res.emit('data', Buffer.from(JSON.stringify(json)));
        res.emit('end');
      };
      return req;
    };
    await import('./app/standalone/server.mjs');
  `;
  let child, base;
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode) return;
    const exit = once(child, 'exit');
    child.kill();
    await exit;
  }
  t.after(async () => {
    await stop();
    fs.rmSync(home, { recursive: true, force: true });
  });
  async function start() {
    const restart = child ? '1' : '';
    base = '';
    child = spawn(process.execPath, ['--input-type=module', '-e', mock], {
      env: {
        ...process.env, HOME: home, USERPROFILE: home, QSYY_PORT: '0', QSYY_HOST: '127.0.0.1',
        QSYY_COOKIES_DB: path.join(home, 'empty'), QSYY_LOG_DIR: home, XDG_CACHE_HOME: path.join(home, '.cache'),
        QSYY_HOME: home, QSYY_PLATFORM: platform, RESTART: restart,
      },
      stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
    });
    for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
      base = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (base) break;
    }
    assert.ok(base);
  }
  await start();
  const request = async (route, payload) => {
    const response = await fetch(base + '/api/' + route, payload && { method: 'POST', body: JSON.stringify(payload) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const qr = () => request('weblogin/qr');
  const advance = async () => {
    child.send('advance');
    await once(child, 'message');
  };
  const spec = token => request('weblogin/poll-spec?token=' + token);
  const send = (poll, sessionid, status = '3') => request('weblogin/poll-result', {
    token: poll.token, pollId: poll.pollId, httpStatus: 200, json: { data: { status } }, cookies: { sessionid },
  });
  assert.deepEqual((await request('playlists')).playlists, []);
  if (platform === 'android') {
    for (const [method, route] of [['POST', 'store/sync'], ['POST', 'open-client'], ['GET', 'monitor/1']]) {
      const response = await fetch(base + '/api/' + route, { method });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).ok, false);
    }
  }
  for (let i = 0; i < 2; i++) {
    const limited = await fetch(base + '/api/weblogin/qr');
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '6');
    assert.equal((await limited.json()).retryAfterMs, 6000);
  }
  await advance();
  const web = await qr();
  if (platform === 'android') {
    const url = new URL(web.url);
    assert.equal(url.origin + url.pathname, 'https://bff-pc.qishui.com/light/invoke/scan_login');
    assert.equal(url.searchParams.get('computer_name'), 'qsyy Android');
    assert.equal(url.searchParams.get('token'), web.token);
  }
  assert.equal((await request('weblogin/poll?token=' + web.token)).status, 'need_verify');
  assert.ok((await spec(web.token)).skip.retryAfterMs > 0);
  const old = await spec((await qr()).token);
  assert.ok((await spec(old.token)).skip);
  await request('weblogin/cancel', { token: old.token });
  assert.equal((await send(old, 'fixture')).status, 'expired');
  const rejected = await spec((await qr()).token);
  assert.equal((await send(rejected, 'invalid')).status, 'error');
  assert.equal((await send(rejected, 'fixture')).status, 'error');
  assert.equal((await request('weblogin/status')).loggedIn, false);
  const current = await spec((await qr()).token);
  assert.equal((await send(current, 'fixture')).status, 'error');
  assert.equal((await request('weblogin/status')).loggedIn, false);
  await advance();
  assert.equal((await spec(current.token)).skip.status, 'success');
  assert.equal((await request('weblogin/status')).loggedIn, true);
  assert.equal((await request('me')).my_info.nickname, 'test');
  assert.deepEqual((await request('playlists')).playlists, ['selected']);
  const pollWeb = () => request('weblogin/poll?token=' + web.token);
  assert.equal((await spec(current.token)).skip.status, 'success');
  if (platform === 'linux') {
    assert.equal((await pollWeb()).status, 'scanned');
    await advance();
    assert.equal((await pollWeb()).status, 'success');
    assert.equal((await pollWeb()).status, 'success');
    await request('weblogin/logout', {});
    assert.equal((await spec(current.token)).skip.status, 'expired');
    assert.equal((await pollWeb()).status, 'expired');
    const fresh = await qr();
    const poll = () => request('weblogin/poll?token=' + fresh.token);
    assert.equal((await poll()).status, 'success');
  }
  await stop();
  await start();
  assert.equal((await request('weblogin/status')).loggedIn, true);
  assert.equal((await request('me')).my_info.nickname, 'test');
  assert.deepEqual((await request('playlists')).playlists, ['selected']);
  await request('weblogin/logout', {});
  assert.deepEqual((await request('playlists')).playlists, []);
  assert.doesNotMatch(fs.readFileSync(path.join(home, 'qsyy.log'), 'utf8'), /fixture|sessionid|mock\d/);
});
