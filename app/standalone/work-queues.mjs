export function createStatusReader(scan, { ttl = 90000, limit = 4096, now = Date.now } = {}) {
  const hits = new Map();
  const pending = new Map();

  return async ids => {
    const result = {};
    const wait = new Set();
    const missing = [];
    for (const id of new Set(ids)) {
      const hit = hits.get(id);
      if (hit && now() - hit.at < ttl) {
        result[id] = hit.value;
      } else if (pending.has(id)) {
        wait.add(pending.get(id));
      } else {
        hits.delete(id);
        missing.push(id);
      }
    }
    if (missing.length) {
      const task = Promise.resolve().then(() => scan(missing)).then(data => {
        const batch = data?.batch || {};
        const at = now();
        for (const id of missing) {
          if (!batch[id]?.ready) continue;
          hits.set(id, { at, value: batch[id] });
          if (hits.size > limit) hits.delete(hits.keys().next().value);
        }
        return batch;
      }).finally(() => {
        for (const id of missing) pending.delete(id);
      });
      for (const id of missing) pending.set(id, task);
      wait.add(task);
    }
    const batches = await Promise.all(wait);
    for (const id of ids) {
      if (result[id]) continue;
      for (const batch of batches) {
        if (!Object.hasOwn(batch, id)) continue;
        result[id] = batch[id];
        break;
      }
    }
    return result;
  };
}

export function createDownloadQueue(run, { concurrency = 2, backlog = 4, history = 100, onChange = () => {} } = {}) {
  const jobs = new Map();
  const pending = [];
  const active = new Set();
  const keys = new Map();
  let paused = false;

  function trim() {
    let excess = jobs.size - history - pending.length;
    if (excess <= 0) return;
    for (const [id, job] of jobs) {
      if (active.has(id) || ['queued', 'paused'].includes(job.status)) continue;
      jobs.delete(id);
      if (--excess <= 0) break;
    }
  }

  function pump() {
    while (!paused && active.size < concurrency && pending.length) {
      const { job, cover, notify } = pending.shift();
      active.add(job.jobId);
      Object.assign(job, { status: 'downloading', phase: '检查下载文件', startedAt: Date.now() });
      notify?.();
      onChange();
      Promise.resolve().then(() => run(job, cover)).catch(error => {
        Object.assign(job, {
          status: error?.waiting ? 'waiting' : 'failed', progress: 0,
          phase: error?.waiting ? '等待缓存生成' : '下载失败', error: error?.message || String(error),
        });
      }).finally(() => {
        active.delete(job.jobId);
        if (job.key) keys.delete(job.key);
        job.finishedAt = Date.now();
        trim();
        onChange();
        pump();
      });
    }
  }

  function enqueue(job, cover, notify) {
    job.status = paused ? 'paused' : 'queued';
    job.phase = paused ? '已暂停' : '排队中';
    jobs.set(job.jobId, job);
    if (job.key) keys.set(job.key, job);
    pending.push({ job, cover, notify });
  }

  function submit(job, cover) {
    if ((pending.length >= backlog && (paused || active.size >= concurrency)) || (job.key && keys.has(job.key))) return null;
    const started = new Promise(notify => enqueue(job, cover, notify));
    trim();
    pump();
    if (paused) pending.at(-1).notify();
    if (job.status !== 'downloading') onChange();
    return started;
  }

  function submitBatch(batch) {
    let added = 0;
    for (const job of batch) {
      if (job.key && keys.has(job.key)) continue;
      enqueue(job);
      added++;
    }
    if (added) {
      trim();
      onChange();
      pump();
    }
    return added;
  }

  function setPaused(value) {
    paused = value;
    for (const entry of pending) {
      entry.job.status = paused ? 'paused' : 'queued';
      entry.job.phase = paused ? '已暂停' : '排队中';
      if (paused) entry.notify?.();
    }
    onChange();
    pump();
  }

  function restore(saved) {
    for (const job of saved) {
      if (!job?.jobId) continue;
      if (['queued', 'downloading', 'paused'].includes(job.status)) {
        paused = true;
        if (!job.key || !keys.has(job.key)) enqueue({ ...job, progress: 0, recovering: true });
      } else jobs.set(job.jobId, job);
    }
    trim();
  }

  function view(limit, query = '') {
    const current = [], waiting = [], recent = [];
    const q = query.trim().toLowerCase();
    let remaining = 0;
    for (const job of jobs.values()) {
      if (active.has(job.jobId)) current.push(job);
      else if (job.status === 'queued' || job.status === 'paused') {
        if (q && ![job.title, job.artist, job.album].join(' ').toLowerCase().includes(q)) continue;
        if (waiting.length < limit) waiting.push(job);
        else remaining++;
      } else recent.push(job);
    }
    return { jobs: [...current, ...waiting, ...recent.reverse()], remaining };
  }

  function clearCompleted(ids) {
    let count = 0;
    for (const id of ids) {
      if (!active.has(id) && jobs.get(id)?.status === 'completed' && jobs.delete(id)) count++;
    }
    if (count) onChange();
    return count;
  }

  return {
    jobs, submit, submitBatch, restore, clearCompleted, setPaused, view,
    existing: key => keys.get(key),
    get paused() { return paused; },
    get pending() { return pending.length; },
  };
}
