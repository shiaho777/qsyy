const preloadLimit = 16 * 1024 * 1024;

function streamUrl(track) {
  return track.storeSrc || '/api/stream/' + track.id;
}

async function readPreloadedAudio(response, limit) {
  const size = Number(response.headers.get('content-length'));
  const type = response.headers.get('content-type') || '';
  const whole = response.status === 200 || (response.status === 206 &&
    response.headers.get('content-range') === `bytes 0-${size - 1}/${size}`);
  if (!whole || !type.startsWith('audio/') || !Number.isSafeInteger(size) || size <= 0 || size > limit) {
    await response.body?.cancel();
    return null;
  }
  const blob = await response.blob();
  return blob.size === size ? blob : null;
}

function createPreloader(load) {
  let pending = null;
  let activeUrl = '';
  function cancel() {
    pending?.controller.abort();
    pending = null;
  }
  async function prepare(track) {
    const url = streamUrl(track);
    if (pending?.url === url) return;
    cancel();
    const task = { url, controller: new AbortController() };
    pending = task;
    try {
      const blob = await load(track, url, task.controller.signal);
      if (task === pending) task.blob = blob;
    } catch {
      if (task === pending) pending = null;
    }
  }
  function release() {
    if (activeUrl) URL.revokeObjectURL(activeUrl);
    activeUrl = '';
  }
  function take(track) {
    const url = streamUrl(track);
    const blob = pending?.url === url ? pending.blob : null;
    cancel();
    release();
    if (blob) activeUrl = URL.createObjectURL(blob);
    return activeUrl || url;
  }
  return { cancel, prepare, take, release };
}

const nextAudio = createPreloader(async (track, url, signal) => {
  api(lyricsUrl(track), { signal }).catch(() => {});
  const response = await fetch(url, {
    headers: { range: `bytes=0-${preloadLimit - 1}`, 'x-qsyy-prefetch': '1' },
    signal, priority: 'low',
  });
  return readPreloadedAudio(response, preloadLimit);
});

function prefetchNext() {
  audio.loop = state.repeat === 'one';
  const next = audio.loop || !state.preload ? null : queueTarget(1);
  const track = next?.queue[next.index];
  if (!track || track === state.queue[state.queueIndex] || navigator.connection?.saveData) {
    nextAudio.cancel();
    return;
  }
  if (!audio.paused) nextAudio.prepare(track);
}
