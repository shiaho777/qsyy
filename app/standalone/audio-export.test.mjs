import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { RestoreService } from '../bridge/lib/restore-service.js';
import { normalizeRestoreInput } from '../bridge/lib/restore-input.js';

const require = createRequire(new URL('../bridge/package.json', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qsyy-audio-'));
const input = path.join(dir, 'source.m4a');
const missing = path.join(dir, 'no-ffmpeg');
const service = new RestoreService({ runtime: () => ({ ffmpeg: missing }) });
let core;
let coverData;

before(async () => {
  globalThis.self = { location: { href: 'file:///' } };
  core = await require('@ffmpeg/core')({ wasmBinary: fs.readFileSync(require.resolve('@ffmpeg/core/wasm')) });
  assert.equal(core.exec('-f', 'lavfi', '-i', 'sine=duration=0.3', 'input.m4a'), 0);
  fs.writeFileSync(input, core.FS.readFile('input.m4a'));
  core.reset();
  assert.equal(core.exec('-f', 'lavfi', '-i', 'color=blue:s=64x64', '-frames:v', '1', 'art.png'), 0);
  coverData = 'data:image/png;base64,' + Buffer.from(core.FS.readFile('art.png')).toString('base64');
});

after(() => {
  delete globalThis.self;
  fs.rmSync(dir, { recursive: true, force: true });
});

function options(outputFormat, fields = {}) {
  return normalizeRestoreInput({
    trackId: '1', title: '歌曲', artist: '歌手', album: '专辑', outputDir: dir,
    quality: 'highest', outputFormat, coverData, ...fields,
  });
}

function probe(file) {
  core.reset();
  const name = path.basename(file);
  core.FS.writeFile(name, fs.readFileSync(file));
  core.ffprobe('-v', 'error', '-show_entries',
    'stream=codec_name:stream_disposition=attached_pic:format_tags=title,artist,album:stream_tags=title,artist,album',
    '-of', 'json', '-o', 'result.json', name);
  const result = JSON.parse(core.FS.readFile('result.json', { encoding: 'utf8' }));
  core.FS.unlink('result.json');
  return result;
}

for (const [format, codec] of Object.entries({
  source: 'aac', m4a: 'aac', mp3: 'mp3', flac: 'flac', wav: 'pcm_s16le', ogg: 'vorbis',
})) {
  test(`${format} has the requested codec, metadata and embedded cover without system FFmpeg`, async () => {
    const title = format === 'source' ? '原曲' : '歌曲';
    const file = await service.finalizeOutput(input, options(format, { title }));
    assert.equal(path.basename(file), title + (format === 'source' ? '.m4a' : '.' + format));
    const { streams: [audio, picture], format: container } = probe(file);
    assert.equal(audio.codec_name, codec);
    assert.equal(picture.codec_name, 'png');
    assert.equal(picture.disposition.attached_pic, 1);
    const tags = container.tags || audio.tags;
    assert.equal(tags.title, title);
    assert.equal(tags.artist, '歌手');
    assert.equal(tags.album, '专辑');
    assert.deepEqual(fs.readFileSync(input), Buffer.from(core.FS.readFile('input.m4a')));
  });
}

test('same-title downloads add a number only on collision and preserve the original', async () => {
  const download = quality => service.finalizeOutput(input, options('mp3', { title: 'Payphone', quality }));
  const first = await download('lossless');
  assert.equal(path.basename(first), 'Payphone.mp3');
  const original = fs.readFileSync(first);
  const files = await Promise.all(['highest', 'higher', 'medium'].map(download));
  assert.deepEqual(files.map(file => path.basename(file)).sort(), [
    'Payphone (2).mp3', 'Payphone (3).mp3', 'Payphone (4).mp3',
  ]);
  assert.deepEqual(fs.readFileSync(first), original);
});

test('title punctuation is preserved except for invalid filename characters', async () => {
  const file = await service.finalizeOutput(input, options('mp3', { title: 'A/B: Live (MP3)' }));
  assert.equal(path.basename(file), 'A_B_ Live (MP3).mp3');
  assert.equal(probe(file).format.tags.title, 'A/B: Live (MP3)');
});

test('source export can reuse embedded artwork', async () => {
  const tagged = await service.finalizeOutput(input, options('source'));
  const output = await service.finalizeOutput(tagged, options('mp3', { coverData: '' }));
  assert.equal(probe(output).streams[1].disposition.attached_pic, 1);
});

test('missing artwork and invalid audio never publish a renamed source', async () => {
  const bad = path.join(dir, 'broken.m4a');
  fs.writeFileSync(bad, 'not audio');
  const before = fs.readdirSync(dir);
  await assert.rejects(service.finalizeOutput(input, options('mp3', { coverData: '' })), /封面/);
  await assert.rejects(service.finalizeOutput(bad, options('mp3')), /损坏|导出失败/);
  assert.throws(() => options('bad-format'), /格式/);
  assert.deepEqual(fs.readdirSync(dir), before);
});

test('a failed native conversion rejects the restore job and cleans its staging file', async () => {
  const events = [];
  const staged = path.join(dir, '.qsyy-restore-test.m4a');
  const script = path.join(dir, 'simulate.cjs');
  fs.copyFileSync(input, staged);
  fs.writeFileSync(script, 'console.log(JSON.stringify({ok:true,output:' + JSON.stringify(staged) + '}))');
  const restore = new RestoreService({
    runtime: () => ({ script, lmdb: 'unused', cacheDir: dir, ffmpeg: process.execPath }),
    events: { publish: name => events.push(name) },
  });
  await assert.rejects(restore.restore(options('mp3'), 'job'), /FFmpeg|导出失败/);
  assert.equal(events.at(-1), 'download-failed');
  assert.equal(events.includes('download-completed'), false);
  assert.equal(fs.existsSync(staged), false);
  assert.equal(fs.readdirSync(dir).some(file => file.startsWith('.qsyy-export-')), false);
});
