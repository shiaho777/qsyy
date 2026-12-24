import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { createDownloadQueue, createStatusReader } from './work-queues.mjs';

test('overlapping cache checks share work and reuse only ready IDs, including previews', async () => {
  let clock = 0;
  const calls = [];
  const read = createStatusReader(ids => {
    calls.push(ids);
    return { batch: Object.fromEntries(ids.map(id => [id, id === '2' ? null : { ready: true, isPreview: id === '1' }])) };
  }, { now: () => clock, ttl: 100 });
  const [a, b] = await Promise.all([read(['1', '2', '2']), read(['1', '3'])]);
  assert.deepEqual(Object.keys(a), ['1', '2']);
  assert.deepEqual(Object.keys(b), ['1', '3']);
  assert.equal(b['1'].isPreview, true);
  await read(['1', '2', '3']);
  clock = 100;
  await read(['1']);
  assert.deepEqual(calls, [['1', '2'], ['3'], ['2'], ['1']]);
});

test('failed scans are retryable and the status cache evicts old entries', async () => {
  const calls = [];
  const read = createStatusReader(ids => {
    calls.push(ids);
    if (calls.length === 1) throw new Error('busy');
    return { batch: Object.fromEntries(ids.map(id => [id, { ready: true }])) };
  }, { limit: 2 });
  await assert.rejects(read(['1']), /busy/);
  await read(['1', '2', '3']);
  await read(['1', '3']);
  assert.deepEqual(calls, [['1'], ['1', '2', '3'], ['1']]);
});

test('two downloads run at once, the backlog is bounded and failures release capacity', async () => {
  const starts = [];
  const release = [];
  const queue = createDownloadQueue(async (job, cover) => {
    starts.push(cover);
    await new Promise(resolve => release.push(resolve));
    if (job.jobId === '0') throw new Error('bad file');
    job.status = 'completed';
  });
  const jobs = Array.from({ length: 7 }, (_, i) => ({ jobId: String(i) }));
  const started = jobs.map(job => queue.submit(job, job.jobId));
  assert.equal(started[6], null);
  assert.equal(queue.jobs.size, 6);
  await tick();
  assert.deepEqual(starts, ['0', '1']);
  assert.equal(jobs[2].status, 'queued');
  release.shift()();
  await started[2];
  await tick();
  assert.equal(jobs[0].status, 'failed');
  assert.equal(jobs[0].error, 'bad file');
  assert.deepEqual(starts, ['0', '1', '2']);
  assert.ok(queue.submit(jobs[6], '6'));
  while (release.length) {
    release.shift()();
    await tick();
  }
  assert.deepEqual(starts, jobs.map(job => job.jobId));
  assert.ok(jobs.slice(1).every(job => job.status === 'completed'));
});

test('history stays bounded without dropping a long running download', async () => {
  let release;
  const queue = createDownloadQueue(async job => {
    if (job.jobId === 'slow') await new Promise(resolve => { release = resolve; });
    job.status = 'completed';
  });
  queue.submit({ jobId: 'slow' });
  for (let i = 0; i < 150; i++) {
    await queue.submit({ jobId: String(i) });
    await tick();
  }
  assert.equal(queue.jobs.size, 100);
  assert.equal(queue.jobs.has('0'), false);
  assert.equal(queue.jobs.get('slow').status, 'downloading');
  release();
  await tick();
  assert.equal(queue.jobs.get('slow').status, 'completed');
});

test('clearing completed history only touches requested finished jobs and signals changes once', () => {
  let changes = 0;
  const queue = createDownloadQueue(() => {}, { onChange: () => changes++ });
  for (const status of ['failed', 'waiting', 'queued', 'downloading', 'completed']) {
    queue.jobs.set(status, { status });
  }
  queue.jobs.set('other', { status: 'completed', frozen: true });
  assert.equal(queue.clearCompleted(['completed', 'queued', 'downloading', 'failed', 'waiting', 'completed']), 1);
  assert.equal(queue.clearCompleted(['completed']), 0);
  assert.deepEqual([...queue.jobs.keys()], ['failed', 'waiting', 'queued', 'downloading', 'other']);
  assert.equal(changes, 1);
});

test('pause drains running jobs without starting more and resume preserves admission order', async () => {
  const starts = [], finish = [];
  const queue = createDownloadQueue(async job => {
    starts.push(job.jobId);
    await new Promise(resolve => finish.push(resolve));
    job.status = 'completed';
  });
  const batch = Array.from({ length: 5 }, (_, i) => ({ jobId: String(i), key: 'track-' + i }));
  assert.equal(queue.submitBatch(batch), 5);
  assert.equal(queue.submitBatch(batch), 0);
  queue.setPaused(true);
  await tick();
  assert.equal(queue.pending, 3);
  assert.equal(queue.existing('track-2').status, 'paused');
  finish.splice(0).forEach(done => done());
  await tick();
  assert.deepEqual(starts, ['0', '1']);
  assert.equal(queue.existing('track-1'), undefined);
  queue.setPaused(false);
  await tick();
  assert.equal(queue.pending, 1);
  while (finish.length) {
    finish.shift()();
    await tick();
  }
  assert.deepEqual(starts, ['0', '1', '2', '3', '4']);
  assert.ok(batch.every(job => job.status === 'completed'));
});

test('restart restores unfinished tasks as paused without dropping a batch larger than history', async () => {
  const starts = [];
  const queue = createDownloadQueue(async job => {
    starts.push(job.jobId);
    job.status = 'completed';
  }, { history: 4 });
  const batch = Array.from({ length: 12 }, (_, i) => ({ jobId: String(i), key: 't' + i, status: i < 2 ? 'downloading' : 'queued' }));
  queue.restore([{ jobId: 'old', status: 'completed' }, ...batch, { jobId: 'copy', key: 't0', status: 'paused' }]);
  assert.equal(queue.paused, true);
  assert.equal(queue.pending, 12);
  assert.equal(queue.existing('t0').recovering, true);
  assert.equal(queue.clearCompleted(['old', '1']), 1);
  await tick();
  assert.equal(starts.length, 0);
  queue.setPaused(false);
  await tick();
  assert.deepEqual(starts, batch.map(j => j.jobId));
  assert.equal(queue.jobs.size, 4);
  assert.equal(queue.pending, 0);
});

test('a large paused queue pages waiting jobs without losing history or search results', () => {
  const queue = createDownloadQueue(async () => {});
  queue.setPaused(true);
  queue.jobs.set('done', { jobId: 'done', status: 'completed' });
  queue.submitBatch(Array.from({ length: 500 }, (_, i) => ({ jobId: String(i), title: 'song-' + i })));
  assert.equal(queue.view(60).jobs.length, 61);
  assert.equal(queue.view(60).remaining, 440);
  assert.equal(queue.view(120).remaining, 380);
  assert.deepEqual(queue.view(60, 'Song-497').jobs.map(j => j.jobId), ['497', 'done']);
});
