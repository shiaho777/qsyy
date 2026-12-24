import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { audioType, byteWindow, serveStream } from './audio-stream.mjs';

test('audio headers identify cached containers independently of file extension', () => {
  for (const [head, mime] of [
    ['....ftypM4A ', 'audio/mp4'], ['ID3', 'audio/mpeg'], ['\xff\xfb', 'audio/mpeg'],
    ['OggS', 'audio/ogg'], ['RIFF....WAVE', 'audio/wav'], ['RF64....WAVE', 'audio/wav'],
    ['fLaC', 'audio/flac'], ['\xff\xf1', 'audio/aac'], ['\xff\xf8', 'audio/aac'],
    ['\x1a\x45\xdf\xa3', 'audio/webm'], ['RIFF....WEBP', 'audio/mp4'],
  ]) assert.equal(audioType(Buffer.from(head, 'latin1')), mime);
});

test('range parser supports suffix and open ranges, rejects invalid or empty ranges', () => {
  assert.deepEqual(byteWindow(undefined, 8), { start: 0, end: 7 });
  assert.deepEqual(byteWindow('bytes=-3', 8), { start: 5, end: 7 });
  assert.deepEqual(byteWindow('bytes=-12', 8), { start: 0, end: 7 });
  assert.deepEqual(byteWindow('bytes=7-', 8), { start: 7, end: 7 });
  assert.deepEqual(byteWindow('bytes=1-88', 8), { start: 1, end: 7 });
  for (const range of ['bytes=0-5,7-8', 'items=1-2', 'bytes=2-1', 'bytes=8-', 'bytes=-', 'bytes=-0']) {
    assert.equal(byteWindow(range, 8), null);
  }
  assert.equal(byteWindow(undefined, 0), null);
});

test('local playback serves correct bytes and MIME even when a seek skips the header', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'qsyy-audio-'));
  const file = path.join(dir, '1.m4a');
  await writeFile(file, 'fLaC12345678');
  const server = createServer((req, res) => serveStream(req, res, file));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  const full = await fetch(url);
  assert.equal(full.status, 200);
  assert.equal(await full.text(), 'fLaC12345678');
  const suffix = await fetch(url, { headers: { range: 'bytes=-4' } });
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers.get('content-type'), 'audio/flac');
  assert.equal(suffix.headers.get('content-range'), 'bytes 8-11/12');
  assert.equal(await suffix.text(), '5678');
  const bad = await fetch(url, { headers: { range: 'bytes=20-' } });
  assert.equal(bad.status, 416);
  assert.equal(bad.headers.get('content-range'), 'bytes */12');
  await rm(file);
  assert.equal((await fetch(url)).status, 404);
});
