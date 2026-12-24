import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { downloadRecords, downloadKey, saveJson } from './download-records.mjs';

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qsyy-records-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'out');
  fs.mkdirSync(out);
  const job = { trackId: '2', set: '本地', requestedQuality: 'auto', outputFormat: 'mp3', output: path.join(out, '测试.mp3') };
  fs.writeFileSync(job.output, 'testaudio');
  return { dir, job, records: downloadRecords(path.join(dir, 'checks'), out) };
}

test('only matching, intact files count as duplicates after restart', async t => {
  const { dir, job, records } = setup(t);
  assert.equal(await records.find(job), null);
  await records.record(job);
  assert.equal(job.size, 9);
  assert.match(job.sha256, /^[0-9a-f]{64}$/);
  const next = downloadRecords(path.join(dir, 'checks'), path.dirname(job.output));
  assert.equal((await next.find(job)).output, job.output);
  for (const patch of [{ trackId: '1' }, { set: '其他' }, { requestedQuality: 'medium' }, { outputFormat: 'flac' }]) {
    assert.notEqual(downloadKey(job), downloadKey({ ...job, ...patch }));
    assert.equal(await next.find({ ...job, ...patch }), null);
  }
  fs.writeFileSync(job.output, 'testaudiX');
  assert.match(await next.verify(job), /内容/);
  assert.equal(await next.find(job), null);
  fs.truncateSync(job.output, 1);
  assert.match(await next.verify(job), /大小/);
  fs.unlinkSync(job.output);
  assert.match(await next.verify(job), /移动或删除/);
  assert.equal(await next.find(job), null);
});

test('verification stays in the configured output folder and rejects symlinks', async t => {
  const { dir, job, records } = setup(t);
  await records.record(job);
  const other = path.join(dir, 'other.mp3');
  fs.renameSync(job.output, other);
  assert.match(await records.verify({ ...job, output: other }), /目录/);
  fs.symlinkSync(other, job.output);
  assert.equal(await records.find(job), null);
});

test('queue snapshots replace the previous file without leaving a partial JSON file', t => {
  const { dir } = setup(t);
  const file = path.join(dir, 'queue', 'jobs.json');
  saveJson(file, [{ jobId: '1' }]);
  saveJson(file, [{ jobId: '2' }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), [{ jobId: '2' }]);
  assert.equal(fs.existsSync(file + '.tmp'), false);
});

test('a fresh lyric selection or missing sidecar does not suppress a new download', async t => {
  const { job, records } = setup(t);
  const lyrics = path.join(path.dirname(job.output), '歌词');
  fs.mkdirSync(lyrics);
  const file = path.join(lyrics, '测试.lrc');
  fs.writeFileSync(file, 'test');
  job.lyricFile = 'pick.ttml';
  await records.record(job, true);
  assert.ok(await records.find(job));
  assert.equal(await records.find({ ...job, lyricFile: 'other.ttml' }), null);
  fs.unlinkSync(file);
  assert.equal(await records.find(job), null);
});
