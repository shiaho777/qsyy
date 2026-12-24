import { execFileSync } from 'node:child_process';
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
  fs.writeFileSync(script, 'console.log(JSON.stringify({ok:true,quality:"highest",output:' + JSON.stringify(staged) + '}))');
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

test('lyrics follow the final audio filename and never overwrite earlier lyrics', async () => {
  const opts = options('mp3', { title: '同名歌', lyricsEnabled: true, lyricsText: 'first' });
  const first = await service.finalizeOutput(input, opts);
  const one = service.writeLyrics(opts, first);
  const second = await service.finalizeOutput(input, opts);
  const two = service.writeLyrics({ ...opts, lyricsText: 'second' }, second);
  assert.equal(path.basename(two), '同名歌 (2).lrc');
  assert.equal(fs.readFileSync(one, 'utf8'), 'first\n');
  assert.equal(fs.readFileSync(two, 'utf8'), 'second\n');
  assert.throws(() => service.writeLyrics(opts, second), { code: 'EEXIST' });
  const third = await service.finalizeOutput(input, { ...opts, outputFormat: 'm4a' });
  assert.equal(path.basename(third), '同名歌 (3).m4a');
});

test('client restore rejects previews and mismatched quality before conversion', async () => {
  for (const isPreview of [false, true]) {
    const staged = path.join(dir, 'preview.m4a');
    const script = path.join(dir, 'quality.cjs');
    const result = { ok: true, output: staged, quality: 'medium', isPreview };
    fs.copyFileSync(input, staged);
    fs.writeFileSync(script, 'console.log(JSON.stringify(' + JSON.stringify(result) + '))');
    const restore = new RestoreService({
      runtime: () => ({ script, lmdb: 'unused', cacheDir: dir, ffmpeg: missing }),
      events: { publish() {} },
    });
    await assert.rejects(restore.restore(options('mp3', { quality: isPreview ? 'auto' : 'lossless' }), 'job'), isPreview ? /试听/ : /音质/);
    assert.equal(fs.existsSync(staged), false);
  }
});

test('single and batch scans prefer the complete Hi-Res track to a preview or a missing chunk', () => {
  const size = fs.statSync(input).size;
  const entries = {
    a_F_lossless: { chunkId: 'preview', size, info: { trackId: '7', isPreview: true } },
    b_F_hi_res: { chunkId: 'full', size, info: { trackId: '7' } },
    c_F_lossless: { chunkId: 'missing', size, info: { trackId: '7' } },
    d_F_medium: { chunkId: 'medium', size, info: { trackId: '7' } },
  };
  for (const chunk of ['preview', 'full', 'medium']) fs.copyFileSync(input, path.join(dir, chunk + '.bin'));
  const mock = path.join(dir, 'cache.cjs');
  fs.writeFileSync(mock, `const entries = ${JSON.stringify(entries)};
    exports.open = () => ({ getKeys: () => Object.keys(entries), get: key => entries[key] });`);
  const scan = (...args) => JSON.parse(execFileSync(process.execPath, [
    require.resolve('./restore_cache.js'), '--scan-child', '--snapshot', dir,
    '--lmdb-module', mock, '--cache-dir', dir, ...args,
  ], { encoding: 'utf8' }));
  const single = scan('--track-id', '7', '--quality', 'auto').candidates[0];
  const batch = scan('--track-ids', '7').batch['7'];
  for (const candidate of [single, batch]) {
    assert.equal(candidate.kind, 'F');
    assert.equal(candidate.chunkId, 'full');
    assert.equal(candidate.entryQuality, 'hi_res');
  }
  assert.equal(scan('--track-id', '7', '--quality', 'medium').candidates[0].chunkId, 'medium');
});
