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
    let temporaryFailure = true;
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
        if (route.endsWith('/get_qrcode/')) json = { data: { token: 'mock' + ++next } };
        else if (route.endsWith('/check_qrconnect/')) json = { data: { error_code: 2046 } };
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
  const child = spawn(process.execPath, ['--input-type=module', '-e', mock], {
    env: {
      ...process.env, HOME: home, USERPROFILE: home, QSYY_PORT: '0', QSYY_HOST: '127.0.0.1',
      QSYY_COOKIES_DB: path.join(home, 'empty'), QSYY_LOG_DIR: home, XDG_CACHE_HOME: path.join(home, '.cache'), QSYY_HOME: home, QSYY_PLATFORM: platform,
    },
    stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) {
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  let base;
  for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
    base = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (base) break;
  }
  assert.ok(base);
  const request = async (route, payload) => {
    const response = await fetch(base + '/api/' + route, payload && { method: 'POST', body: JSON.stringify(payload) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const qr = () => request('weblogin/qr');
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
  child.send('advance');
  await once(child, 'message');
  assert.equal((await spec(current.token)).skip.status, 'success');
  assert.equal((await request('weblogin/status')).loggedIn, true);
  assert.equal((await request('me')).my_info.nickname, 'test');
  assert.deepEqual((await request('playlists')).playlists, ['selected']);
  await request('weblogin/logout', {});
  assert.deepEqual((await request('playlists')).playlists, []);
  assert.doesNotMatch(fs.readFileSync(path.join(home, 'qsyy.log'), 'utf8'), /fixture|sessionid|mock\d/);
});
