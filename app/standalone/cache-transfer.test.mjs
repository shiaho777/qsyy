import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { transferFile, cacheTarget } from './cache-transfer.mjs';

const bytes = Buffer.from('abcdefghijklmnop');
function response(start, end, body = [bytes.subarray(start, end)], statusCode = 206) {
  const headers = { 'content-range': `bytes ${start}-${end - 1}/16`, 'content-length': String(end - start) };
  return Object.assign(Readable.from(body), { statusCode, headers });
}

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qsyy-transfer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'song.part');
  const events = [];
  return { file, size: 16, retryDelay: 1, events, progress: event => events.push(event) };
}

test('four ranges assemble out of order and only contiguous bytes can resume', async t => {
  const opts = setup(t);
  const calls = [];
  const request = async range => {
    calls.push(range);
    const [a, b] = range.slice(6).split('-').map(Number);
    if (a === 0) await delay(10);
    return response(a, b + 1);
  };
  assert.equal(await transferFile({ ...opts, request }), 16);
  assert.deepEqual(calls, ['bytes=0-3', 'bytes=4-7', 'bytes=8-11', 'bytes=12-15']);
  assert.ok(opts.events.some(e => e.received === 12 && e.prefix === 0));
  assert.deepEqual(fs.readFileSync(opts.file), bytes);
});

test('short segment aborts other writers before retrying from the verified prefix', async t => {
  const opts = setup(t);
  const calls = [];
  const request = async range => {
    calls.push(range);
    if (range === 'bytes=6-') {
      assert.equal(fs.statSync(opts.file).size, 6);
      return response(6, 16);
    }
    if (range === 'bytes=4-7') {
      await delay(8);
      return response(4, 8, [bytes.subarray(4, 6)]);
    }
    if (range === 'bytes=8-11') await delay(15);
    const [a, b] = range.slice(6).split('-').map(Number);
    return response(a, b + 1);
  };
  await transferFile({ ...opts, request });
  assert.equal(calls.length, 5);
  assert.equal(calls.at(-1), 'bytes=6-');
  assert.deepEqual(fs.readFileSync(opts.file), bytes);
});

test('restart truncates sparse tail and rejects mismatched Content-Range without appending', async t => {
  const opts = setup(t);
  fs.writeFileSync(opts.file, 'abcd--------mnop');
  const calls = [];
  const request = async range => {
    calls.push(range);
    return response(0, 12);
  };
  await assert.rejects(transferFile({ ...opts, offset: 4, request }), /范围/);
  assert.deepEqual(calls, ['bytes=4-', 'bytes=4-', 'bytes=4-']);
  assert.equal(fs.readFileSync(opts.file, 'utf8'), 'abcd');
  await transferFile({ ...opts, offset: 4, request: async () => response(4, 16) });
  assert.deepEqual(fs.readFileSync(opts.file), bytes);
});

test('a server ignoring a range replaces the old prefix and verifies the full length', async t => {
  const opts = setup(t);
  fs.writeFileSync(opts.file, 'junk');
  await transferFile({ ...opts, offset: 4, request: async () => response(0, 16, [bytes], 200) });
  assert.deepEqual(fs.readFileSync(opts.file), bytes);
  await assert.rejects(transferFile({ ...opts, size: 0, request: async () => response(0, 16, [bytes.subarray(0, 3)], 200) }), /中断|范围/);
});

test('permanent errors stop early, while transient requests retry twice at most', async t => {
  const opts = setup(t);
  fs.writeFileSync(opts.file, 'abcd');
  let calls = 0;
  const request = async () => { calls++; return response(4, 16, [], 403); };
  await assert.rejects(transferFile({ ...opts, request, offset: 4 }), /403/);
  assert.equal(calls, 1);
  const unavailable = async () => { calls++; throw new Error('offline'); };
  await assert.rejects(transferFile({ ...opts, request: unavailable, offset: 4 }), /offline/);
  assert.equal(calls, 4);
  assert.equal(fs.readFileSync(opts.file, 'utf8'), 'abcd');
});

test('cancelled transfers cannot write after switching stores', async t => {
  const opts = setup(t);
  const controller = new AbortController();
  const request = async () => {
    controller.abort();
    return response(0, 16, [bytes], 200);
  };
  await assert.rejects(transferFile({ ...opts, size: 0, request, signal: controller.signal }));
  assert.equal(fs.statSync(opts.file).size, 0);
});

test('resume identity ignores expiring URLs but changes with source, quality or preview', () => {
  const info = { spade: 'a', size: 123, preview: false, quality: 'medium' };
  assert.equal(cacheTarget(info), cacheTarget({ ...info, url: 'changed' }));
  for (const patch of [{ spade: 'b' }, { size: 999 }, { preview: true }, { quality: 'higher' }]) {
    assert.notEqual(cacheTarget(info), cacheTarget({ ...info, ...patch }));
  }
});
