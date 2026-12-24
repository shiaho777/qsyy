function createCacheRequests(read, apply, fresh) {
  const pending = new Set();
  const urgent = new Set();
  const controller = new AbortController();
  const { signal } = controller;
  let running;

  async function drain() {
    try {
      while (!signal.aborted && pending.size) {
        const batch = [];
        for (const id of urgent) {
          batch.push(id);
          if (batch.length === 80) break;
        }
        if (batch.length < 80) {
          for (const id of pending) {
            if (!urgent.has(id)) batch.push(id);
            if (batch.length === 80) break;
          }
        }
        let data;
        try { data = await read(batch, signal); } catch (_) {}
        if (signal.aborted) return;
        for (const id of batch) {
          pending.delete(id);
          urgent.delete(id);
        }
        apply(batch, data);
      }
    } finally {
      running = null;
    }
  }

  function request(ids, priority = false) {
    const now = Date.now();
    for (const id of ids) {
      if (!id || fresh(id, now)) continue;
      pending.add(id);
      if (priority) urgent.add(id);
    }
    if (!running && pending.size) running = Promise.resolve().then(drain);
    return running;
  }

  return { request, cancel: () => controller.abort() };
}

let cacheRequests;

function resetCacheRequests() {
  cacheRequests?.cancel();
  cacheRequests = null;
  while (state.cacheStatus.size > 4096) state.cacheStatus.delete(state.cacheStatus.keys().next().value);
}

function requestCacheStatus(ids, priority) {
  cacheRequests ??= createCacheRequests(
    (batch, signal) => api(`/api/cache-status?ids=${batch.join(',')}`, { signal }),
    applyCacheStatus,
    (id, now) => state.cacheStatus.get(id)?.expires > now,
  );
  return cacheRequests.request(ids, priority);
}

function applyCacheStatus(batch, data) {
  const now = Date.now();
  for (const id of batch) {
    const info = data?.tracks?.[id];
    const store = data?.store?.[id];
    if (info === undefined && !store) {
      state.cacheStatus.delete(id);
      continue;
    }
    state.cacheStatus.set(id, {
      ready: Boolean(info?.ready), isPreview: Boolean(info?.isPreview),
      expires: now + (info?.ready && !info.isPreview ? 90000 : 10000),
    });
    if (store) state.storeProgress.set(id, store);
    else if (state.storeProgress.get(id)?.complete) state.storeProgress.delete(id);
    if ((info?.ready && !info.isPreview) || store?.complete) {
      busyCacheRings.delete(id);
      busySince.delete(id);
      failedCacheRings.delete(id);
    }
  }
  decorateCacheBadges(true, new Set(batch));
}
