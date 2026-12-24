let originalQueue = null;
let previousRound = null;
let nextRound = null;

function shuffledQueue(list, first = -1, avoid = null) {
  const order = list.slice();
  const start = first >= 0 ? 1 : 0;
  if (start) [order[0], order[first]] = [order[first], order[0]];
  for (let i = order.length - 1; i > start; i--) {
    const j = start + Math.floor(Math.random() * (i - start + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  if (avoid && order.length > 1 && order[0].id === avoid.id) {
    const index = 1 + Math.floor(Math.random() * (order.length - 1));
    [order[0], order[index]] = [order[index], order[0]];
  }
  return order;
}

function resetRounds() {
  previousRound = null;
  nextRound = null;
}

function setQueue(list, index, context, feedMode = state.feedMode || '') {
  resetRounds();
  originalQueue = state.shuffle ? list : null;
  state.queue = state.shuffle ? shuffledQueue(list, index) : list;
  state.queueIndex = state.shuffle ? 0 : index;
  state.queueContext = context || (state.storeView ? `store:${state.storeView.name}` : 'playlist');
  state.queueFeedMode = state.queueContext === 'recommend' ? feedMode : '';
  state.queueSourceId = state.queueContext === 'recommend' ? `recommend:${feedMode}` : state.current?.id;
  startCurrent(true);
}

function queueTarget(step) {
  const { queue, queueIndex, repeat, shuffle } = state;
  if (!queue.length) return null;
  const index = queueIndex + step;
  if (index >= 0 && index < queue.length) return { queue, index };
  if (index < 0) {
    if (repeat !== 'all') return { queue, index: 0 };
    return { queue: previousRound || queue, index: queue.length - 1 };
  }
  if (repeat !== 'all') return null;
  if (shuffle) nextRound ??= shuffledQueue(queue, -1, queue.at(-1));
  return { queue: nextRound || queue, index: 0 };
}

function advanceQueue(step) {
  const target = queueTarget(step);
  if (!target) return false;
  if (target.queue !== state.queue) {
    previousRound = step > 0 ? state.queue : null;
    nextRound = step < 0 ? state.queue : null;
    state.queue = target.queue;
  }
  state.queueIndex = target.index;
  return true;
}

function toggleShuffle(enabled) {
  if (enabled === state.shuffle) return;
  const current = state.queue[state.queueIndex];
  state.shuffle = enabled;
  ls.set('shuffle', enabled);
  updateModeButtons();
  resetRounds();
  if (!current) return;
  if (enabled) {
    originalQueue = state.queue;
    state.queue = shuffledQueue(originalQueue, state.queueIndex);
    state.queueIndex = 0;
  } else if (originalQueue) {
    state.queue = originalQueue;
    state.queueIndex = state.queue.indexOf(current);
    originalQueue = null;
  }
  queueChanged(true);
}

function editQueue(index, action) {
  const current = state.queue[state.queueIndex];
  const track = state.queue[index];
  if (!current || !track || index === state.queueIndex) return;
  if (action !== 'remove' && action !== 'next') return;
  const reorder = list => {
    const result = list.slice();
    result.splice(list === state.queue ? index : list.indexOf(track), 1);
    if (action === 'next') result.splice(result.indexOf(current) + 1, 0, track);
    return result;
  };
  if (originalQueue) originalQueue = reorder(originalQueue);
  state.queue = reorder(state.queue);
  state.queueIndex = state.queue.indexOf(current);
  resetRounds();
  queueChanged(false);
  toast(action === 'next' ? `下一首播放「${track.name}」` : `已从队列移除「${track.name}」`);
}

function pruneLibraryQueue(removed) {
  const ids = new Set(removed);
  const current = state.queue[state.queueIndex];
  const keep = track => track === current || !ids.has(track.id);
  if (originalQueue) originalQueue = originalQueue.filter(keep);
  state.queue = state.queue.filter(keep);
  state.queueIndex = state.queue.indexOf(current);
  resetRounds();
  queueChanged(false);
}

function queueChanged(focus) {
  persistQueue();
  updateQueueView(focus);
  pushNowPlaying(true);
  prefetchNext();
}

function persistQueue() {
  try {
    ls.set('queue', {
      playlistId: state.queueSourceId,
      trackId: state.queue[state.queueIndex]?.id,
      context: state.queueContext || 'playlist',
      feedMode: state.queueFeedMode,
      tracks: state.queueContext === 'recommend' ? state.queue : undefined,
      ids: state.queue.map(t => t.id),
      originalIds: originalQueue?.map(t => t.id),
      index: state.queueIndex,
    });
  } catch (_) {}
  pushPlayerQueue();
}

function pushPlayerQueue() {
  const items = state.queue.slice(0, 1000).map(t => ({
    id: t.id,
    title: t.name,
    artist: (t.artists || []).join(' / '),
    cover: trackCoverUrl(t, 140),
    duration: (Number(t.duration) || 0) / 1000,
  }));
  fetch('/api/player/queue', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ index: state.queueIndex, items }),
  }).catch(() => {});
}

async function restoreQueue() {
  const saved = ls.get('queue', null);
  const last = ls.get('lastTrack', null);
  if (state.queue.length || !Array.isArray(saved?.ids) || !saved.ids.length) return;
  const store = saved.context?.startsWith('store:');
  const source = store ? saved.context : saved.playlistId;
  if (!source) return;
  let tracks;
  if (saved.context === 'recommend') {
    tracks = Array.isArray(saved.tracks) ? saved.tracks : [];
  } else if (state.current?.id === source) {
    const cur = state.current;
    const loaded = new Set(cur.tracks.map(t => t.id));
    if (saved.ids.some(id => !loaded.has(String(id))) && !await loadAllTracks(cur)) return;
    tracks = cur.tracks;
  } else if (store) {
    const name = source.slice(6);
    const data = await api(`/api/store/tracks?set=${encodeURIComponent(name)}`);
    tracks = (data.tracks || []).map(t => storeTrackAsPlaylist(t, name));
  } else {
    tracks = await fetchPlaylistTracksFull(source);
  }
  if (state.queue.length) return;
  const byId = new Map(tracks.map(t => [t.id, t]));
  const queue = saved.ids.map(id => byId.get(String(id))).filter(Boolean);
  const trackId = String(saved.trackId ?? saved.ids[saved.index]);
  const index = queue.findIndex(t => t.id === trackId);
  if (index < 0) return;
  resetRounds();
  originalQueue = null;
  if (state.shuffle) {
    const originalIds = Array.isArray(saved.originalIds) ? saved.originalIds : saved.ids;
    const order = new Map(originalIds.map((id, i) => [String(id), i]));
    originalQueue = queue.slice().sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity));
  }
  state.queue = queue;
  state.queueIndex = index;
  state.queueSourceId = source;
  state.queueContext = saved.context === 'recommend' ? 'recommend' : store ? source : 'playlist';
  state.queueFeedMode = saved.feedMode || '';
  const resume = last?.playlistId === source && String(last.trackId) === trackId;
  const position = Number(last?.position);
  startCurrent(false, resume && Number.isFinite(position) && position > 0 ? position : 0);
}

function savePosition(position) {
  const track = state.queue[state.queueIndex];
  if (!track || !Number.isFinite(position)) return;
  ls.set('lastTrack', {
    playlistId: state.queueSourceId, trackId: track.id, position,
    context: state.queueContext,
  });
}
