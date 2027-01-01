import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createSessionResolver, hasProfile } from './session.mjs';
import { findClientDatabase } from './platform.mjs';

const valid = { status: 200, json: { my_info: { nickname: 'fixture' } } };
const invalid = { status: 200, json: { code: 1 } };

function fixture(profile) {
  const state = { cookie: 'sessionid=local', stamp: 'first', saved: { cookie: 'sessionid=web' }, time: 1, changes: 0 };
  const manager = createSessionResolver({
    client: () => state, web: () => state.saved, profile,
    changed: () => state.changes++, now: () => state.time,
  });
  return { state, ...manager };
}

test('only a successful profile response proves login', () => {
  assert.ok(hasProfile(valid));
  for (const result of [invalid, { status: 200, json: { my_info: {} } }, { ...valid, status: 401 },
    { status: 200, json: { ...valid.json, status_code: 401 } }, { status: 0 }]) {
    assert.equal(hasProfile(result), false);
  }
});

test('non-login or expired local data does not mask a working web session', async () => {
  const requests = [];
  const { state, resolve } = fixture(async cookie => {
    requests.push(cookie);
    return cookie === state.saved.cookie ? valid : invalid;
  });
  state.cookie = 'ttwid=fixture';
  assert.equal((await resolve()).source, 'web');
  assert.deepEqual(requests, [state.saved.cookie]);
  state.cookie = 'sessionid=expired';
  state.stamp = 'changed';
  assert.equal((await resolve()).source, 'web');
  assert.deepEqual(requests.slice(1), [state.cookie, state.saved.cookie]);
});

test('startup shares a profile request and rechecks on file change and expiry', async () => {
  let calls = 0;
  const { resolve, state } = fixture(async () => { calls++; return valid; });
  const result = await Promise.all([resolve(), resolve(), resolve()]);
  assert.ok(result.every(item => item.source === 'client'));
  await resolve();
  assert.equal(calls, 1);
  state.stamp = 'updated';
  state.cookie = 'sessionid=second';
  assert.equal((await resolve()).cookie, state.cookie);
  assert.equal(state.changes, 2);
  state.time += 30001;
  await resolve();
  assert.equal(calls, 3);
});

test('explicit QR login replaces in-flight local lookup and logout restores local account', async () => {
  let done;
  const { state, resolve, acceptWeb, reset } = fixture(() => new Promise(resolve => { done = resolve; }));
  const first = resolve();
  acceptWeb(state.saved.cookie, valid);
  done(valid);
  assert.equal((await first).source, 'web');
  state.saved = null;
  reset();
  const next = resolve();
  done(valid);
  assert.equal((await next).source, 'client');
});

test('saved web preference survives restart and failed checks do not authenticate', async () => {
  const { state, resolve, reset } = fixture(async () => valid);
  state.saved.preferred = true;
  assert.equal((await resolve()).source, 'web');
  state.saved = null;
  state.cookie = '';
  reset();
  assert.equal((await resolve()).source, '');
  const offline = fixture(async () => ({ status: 0 }));
  assert.equal((await offline.resolve()).source, '');
});

test('desktop database selection checks the actual file and WAL timestamps', () => {
  const files = new Map([
    ['old/Cookies', 1], ['new/Network/Cookies', 2], ['old/Cookies-wal', 3],
  ]);
  const stat = name => {
    const mtimeMs = files.get(name.split(path.sep).join('/'));
    if (!mtimeMs) throw Error('missing');
    return { mtimeMs, size: 200, isFile: () => true };
  };
  assert.equal(findClientDatabase(['old', 'new'], stat), path.join('old', 'Cookies'));
  files.delete('old/Cookies-wal');
  assert.equal(findClientDatabase(['old', 'new'], stat), path.join('new', 'Network', 'Cookies'));
});
