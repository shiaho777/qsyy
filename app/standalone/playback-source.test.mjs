import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';

function playerContext(extra = {}) {
  const revoked = [];
  const ctx = vm.createContext({
    AbortController, revoked,
    URL: { createObjectURL: blob => 'blob:' + blob, revokeObjectURL: url => revoked.push(url) },
    ...extra,
  });
  vm.runInContext(fs.readFileSync(new URL('./public/js/playback-source.js', import.meta.url), 'utf8'), ctx);
  return ctx;
}

test('only complete bounded audio payloads are reused', async () => {
  const { readPreloadedAudio } = playerContext();
  const payload = (range, length = 4, type = 'audio/mp4') => new Response('tone', {
    status: range ? 206 : 200, headers: { 'content-length': String(length), 'content-type': type, 'content-range': range },
  });
  assert.equal(await (await readPreloadedAudio(payload('bytes 0-3/4'), 4)).text(), 'tone');
  assert.equal((await readPreloadedAudio(payload(''), 4)).size, 4);
  for (const r of [payload('bytes 0-3/6'), payload('bytes 1-4/5'), payload('', 20), payload('', 3), payload('', 4, 'text/html')]) {
    assert.equal(await readPreloadedAudio(r, 4), null);
  }
});

test('prefetch deduplicates one track and ignores cancelled results after queue changes', async () => {
  const ctx = playerContext();
  const requests = [];
  const next = ctx.createPreloader((track, url, signal) => new Promise(resolve => requests.push({ url, signal, resolve })));
  const first = { id: '1', storeSrc: '/api/stream/1?set=a' };
  const other = { id: '1', storeSrc: '/api/stream/1?set=b' };
  const loading = next.prepare(first);
  await next.prepare(first);
  assert.equal(requests.length, 1);
  const replacement = next.prepare(other);
  assert.equal(requests[0].signal.aborted, true);
  requests[1].resolve('new');
  await replacement;
  requests[0].resolve('old');
  await loading;
  assert.equal(next.take(other), 'blob:new');
  assert.equal(next.take(first), first.storeSrc);
  assert.deepEqual(ctx.revoked, ['blob:new']);
  assert.equal(next.take({ id: '2' }), '/api/stream/2');
});

test('prefetch cancels on single-track looping, disabled preference, or data saver', async () => {
  const queue = [{ id: '1' }, { id: '2' }];
  const calls = [];
  const ctx = playerContext({
    state: { queue, queueIndex: 0, repeat: 'off', preload: true },
    audio: { paused: false }, navigator: { connection: {} }, queueTarget: () => ({ queue, index: 1 }),
    api: async () => {}, lyricsUrl: () => '/lyrics',
    fetch: async (url, opts) => { calls.push(opts); return new Response(null, { status: 204 }); },
  });
  ctx.prefetchNext();
  ctx.prefetchNext();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers['x-qsyy-prefetch'], '1');
  ctx.state.repeat = 'one';
  ctx.prefetchNext();
  assert.ok(ctx.audio.loop);
  assert.ok(calls[0].signal.aborted);
  ctx.state.repeat = 'off';
  ctx.state.preload = false;
  ctx.prefetchNext();
  assert.equal(ctx.audio.loop, false);
  ctx.state.preload = true;
  ctx.navigator.connection.saveData = true;
  ctx.prefetchNext();
  assert.equal(calls.length, 1);
});
