// ------------------------------------------------------------------ data

async function api(path, options) {
  const response = await fetch(path, options);
  if (!response.ok) throw new Error(`${response.status}`);
  return response.json();
}

function bindUserActions() {
  if ($('web-login')) $('web-login').onclick = e => { e.preventDefault(); openQrModal(); };
  if ($('soda-folder')) $('soda-folder').onclick = e => { e.preventDefault(); pickSodaFolder(); };
  if ($('web-logout')) $('web-logout').onclick = async e => {
    e.preventDefault();
    try { await fetch('/api/weblogin/logout', { method: 'POST' }); } catch (_) {}
    state.onlineAvailable = false;
    toast('已退出网页登录');
    await loadMe();
  };
}

async function loadMe() {
  let info = null;
  try {
    const me = await api('/api/me');
    state.me = me;
    info = me?.my_info || null;
  } catch (_) {
    state.me = null;
  }
  await refreshWebLogin();
  const box = $('user');
  if (!box) return;
  if (info) {
    box.innerHTML = `
      <img src="${coverUrl(info.larger_avatar_url || info.avatar_url, 80)}" alt="">
      <div class="user-copy"><div class="name">${esc(info.nickname || '')}</div>
      <div class="hint">${state.playlists.length ? state.playlists.length + ' 个歌单' : '已登录'}</div></div>`;
    armImgs(box);
  } else if (state.onlineAvailable) {
    box.innerHTML = `
      <div class="user-copy"><div class="name">已登录</div>
      <div class="hint">网页会话 · 可在线播放</div></div>
      <button id="web-logout" class="user-btn" type="button">退出</button>`;
  } else {
    box.innerHTML = `
      <div class="user-copy"><div class="name">未登录汽水</div>
      <div class="hint">${androidLoginHint()}</div></div>
      <button id="web-login" class="user-btn" type="button">扫码登录</button>
      ${window.QsyyAndroid?.pickSodaFolder ? '<button id="soda-folder" class="user-btn" type="button">授权目录</button>' : ''}`;
  }
  bindUserActions();
}

async function loadPlaylists(openSaved = true, fresh = false, autoOpen = true) {
  if (!$('playlists')) return;
  const initial = state.current;
  const data = await api(`/api/playlists?count=500${fresh ? '&fresh=1' : ''}`);
  if (!Array.isArray(data?.playlists) || Number(data.code) || Number(data.status_code)) throw new Error('无法读取歌单，请检查登录状态');
  const playlists = data.playlists.map(p => ({
    id: String(p.id), title: p.title || '未命名',
    count: p.count_tracks ?? p.stats?.track_count ?? 0,
    cover: p.url_cover,
  }));
  const saved = initial?.id || ls.get('lastPlaylist', null);
  const liked = playlists.find(p => p.title.includes('我喜欢')) || playlists[0];
  const target = openSaved ? (playlists.find(p => p.id === saved) || liked) : liked;
  const shouldOpen = autoOpen && !state.storeView;
  if (fresh && shouldOpen && initial && target?.id !== initial.id) throw new Error('当前歌单已不可用');
  const tracks = fresh && shouldOpen && target ? await fetchPlaylistTracksFull(target.id, true) : null;
  if (state.current !== initial) return false;
  state.playlists = playlists;
  $('playlists').innerHTML = state.playlists.map((p, i) => `
    <button type="button" class="pl-item${shouldOpen && p === target ? ' active' : ''}" data-i="${i}">
      <img loading="lazy" src="${esc(coverUrl(p.cover, 96) || recordIcon)}" alt="">
      <div><div class="t">${esc(p.title)}</div><div class="c">${p.count} 首</div></div>
    </button>`).join('');
  document.querySelectorAll('#playlists .pl-item').forEach(el => {
    el.onclick = () => openPlaylist(state.playlists[Number(el.dataset.i)]);
  });
  armImgs($('playlists'));
  loadMe();
  if (target && shouldOpen) await openPlaylist(target, tracks);
  return true;
}

async function openPlaylist(pl, tracks = null) {
  document.querySelectorAll('#playlists .pl-item').forEach(el =>
    el.classList.toggle('active', state.playlists[Number(el.dataset.i)]?.id === pl.id));
  // leaving the cache-library view: back to playlist mode
  state.storeView = null;
  ls.set('storeView', '');
  setMainMode('playlist');
  loadStores();
  ls.set('lastPlaylist', pl.id);
  state.current = {
    id: pl.id, title: pl.title, cover: pl.cover, count: pl.count,
    tracks: tracks || [], cursor: '', hasMore: !tracks, loading: null, rendered: 0,
  };
  setSearchPlaceholder();
  renderHero();
  showSkeleton();
  // Chrome restores the previous scrollTop of inner scrollers on reload,
  // which lands the view mid-list with the hero off-screen; start clean.
  document.querySelector('.main').scrollTop = 0;
  history.scrollRestoration = 'manual';
  $('sentinel').onclick = null;
  if (tracks) {
    rerenderRows();
    updateHeroSub();
    $('sentinel').textContent = '· 没有更多了 ·';
  } else if (!await loadMore()) return;
  await restorePlaylistOrder();
}

async function playAllTracks(shuffle = false) {
  ensureGraph();
  const cur = state.current;
  const queue = state.queue;
  const query = $('search').value;
  const valid = currentSearch();
  if (!await loadAllTracks(cur, valid) || queue !== state.queue || !valid()) return;
  const list = filteredTracks(query).slice();
  if (!list.length) { toast('还没有歌曲', 'err'); return; }
  rememberSearch(query);
  state.shuffle = shuffle;
  ls.set('shuffle', shuffle);
  updateModeButtons();
  setQueue(list, shuffle ? -1 : 0);
}

function heroArtwork(cur, track) {
  return trackCoverUrl(track, 300) || coverUrl(cur.cover, 300) || cur.coverUrl || recordIcon;
}

function renderHero() {
  const cur = state.current;
  if (!cur) return;
  const playing = state.queue[state.queueIndex];
  const sameCtx = state.queueSourceId === state.current?.id;
  const heroCover = heroArtwork(cur, sameCtx ? playing : null);
  const kicker = playing && sameCtx && !audio.paused ? '<span class="live-dot"></span>正在播放' : (cur.kind === 'store' ? '缓存库' : '歌单');
  $('mobile-title').textContent = cur.title;
  $('hero').innerHTML = `
    <div class="hero-cover-wrap"><img id="hero-cover" class="hero-cover" src="${esc(heroCover)}" alt="" data-url="${esc(heroCover)}"></div>
    <div class="hero-info">
      <div class="hero-kicker" id="hero-kicker">${kicker}</div>
      <div class="hero-title" title="${esc(cur.title)}">${esc(cur.title)}</div>
      <div class="hero-sub" id="hero-sub">${cur.count} 首 · 加载中…</div>
      <div class="hero-actions">
        <button id="play-all" class="btn primary">▶ 播放全部</button>
        <button id="shuffle-play" class="btn ghost">⤨ 随机播放</button>
        <button id="select-start" class="btn ghost">多选</button>
        ${cur.kind === 'store' ? '<button id="lib-menu" class="btn ghost">管理</button>' : ''}
      </div>
    </div>`;
  armImg($('hero-cover'));
  $('select-start').onclick = () => startSelection();
  $('play-all').onclick = () => playAllTracks();
  $('shuffle-play').onclick = () => playAllTracks(true);
  if ($('lib-menu')) $('lib-menu').onclick = e => openLibraryMenu(e.currentTarget);
}

// The hero artwork follows the currently playing track (crossfade on change),
// falling back to the playlist cover when idle.
function updateHeroPlayback() {
  const t = state.queue[state.queueIndex];
  const cur = state.current;
  const sameCtx = state.queueSourceId === state.current?.id;
  const kicker = $('hero-kicker');
  if (kicker) kicker.innerHTML = t && sameCtx && !audio.paused ? '<span class="live-dot"></span>正在播放' : (cur?.kind === 'store' ? '缓存库' : '歌单');
  const img = $('hero-cover');
  if (!img || !cur) return;
  const url = heroArtwork(cur, sameCtx ? t : null);
  if (img.dataset.url === url) return;
  img.dataset.url = url;
  img.classList.remove('loaded');
  img.src = url;
  armImg(img);
}

function collectionTime(cur) {
  if (cur.hasMore || !cur.tracks.length) return '';
  let ms = 0;
  for (const track of cur.tracks) {
    if (!Number.isFinite(track.duration) || track.duration <= 0) return '';
    ms += track.duration;
  }
  const minutes = Math.floor(ms / 60000);
  if (!minutes) return `${Math.floor(ms / 1000)} 秒`;
  if (minutes < 60) return `${minutes} 分钟`;
  return [`${Math.floor(minutes / 60)} 小时`, minutes % 60 ? `${minutes % 60} 分钟` : ''].filter(Boolean).join(' ');
}

function updateHeroSub() {
  const cur = state.current;
  const el = $('hero-sub');
  if (!el || !cur) return;
  const duration = collectionTime(cur);
  el.title = duration ? '总时长 ' + duration : '';
  if (cur.kind === 'store') {
    const mb = Number(cur.storeMeta?.size) || cur.tracks.reduce((n, t) => n + (Number(t.size) || 0), 0);
    el.textContent = `${cur.tracks.length} 首${mb ? ` · ${audioSize(mb)}` : ''}${cur.storeMeta?.active ? ' · 写入' : ''}`;
    return;
  }
  // 歌单元数据里的 count 可能滞后于实际曲目数，取两者较大值，避免出现「75 首 · 已加载 91」
  const total = cur.hasMore ? Math.max(Number(cur.count) || 0, cur.tracks.length) : cur.tracks.length;
  // 与行尾缓存环口径一致:试听片段不算已缓存
  const cachedCount = cur.tracks.reduce((sum, track) => sum + Number(isFullCache(track)), 0);
  const parts = [`${total} 首`];
  if (cur.hasMore) parts.push(`已载入 ${cur.tracks.length}`);
  if (cachedCount) parts.push(!cur.hasMore && cachedCount >= cur.tracks.length ? '全部已缓存' : `${cachedCount} 首已缓存`);
  el.textContent = parts.join(' · ');
}

function isFullCache(t) {
  const client = state.cacheStatus.get(t.id);
  const store = state.storeProgress.get(t.id);
  return Boolean((t.storeSrc && !t.preview) || (client?.ready && !client.isPreview) || (store?.complete && !store.preview));
}

// ------------------------------------------------------------------ 推荐（官方 song-tab feed）

function feedCard(t, i) {
  const colors = (t.colors?.length ? t.colors : ['3b4245', '171b1c']).slice(0, 2)
    .map(color => /^[0-9a-f]{6}$/i.test(color) ? `#${color}` : '#171b1c');
  const el = document.createElement('div');
  el.className = 'feed-card' + (i === 0 ? ' featured' : '');
  el.style.setProperty('--c1', colors[0]);
  el.style.setProperty('--c2', colors[1] || colors[0]);
  el.dataset.id = t.id;
  const cover = trackCoverUrl(t, 300);
  el.innerHTML = `
    <div class="feed-art">${cover
      ? `<img loading="lazy" src="${esc(cover)}" alt="">`
      : `<span class="feed-art-fallback">${esc([...String(t.name || '歌')][0])}</span>`}
      <button class="feed-play" title="播放">${ICONS.playRow}</button>
    </div>
    <div class="feed-name">${esc(t.name)}</div>
    <div class="feed-sub">${esc((t.artists || []).join(' / '))}</div>`;
  el.querySelector('.feed-play').onclick = e => { e.stopPropagation(); playFeedTrack(t); };
  el.onclick = () => playFeedTrack(t);
  armImgs(el);
  return el;
}

function renderFeed() {
  const hero = $('hero');
  if (!hero) return;
  const modeName = state.feedMode
    ? (state.sceneModes.find(m => m.queue === state.feedMode)?.name
      || LISTENING_TOP2.find(m => m.queue === state.feedMode)?.name
      || '听歌模式')
    : '';
  hero.innerHTML = `
    <div class="feed-hero-info">
      <div class="hero-kicker">${state.feedMode ? `SCENE · 官方场景` : 'FOR YOU · 官方推荐'}</div>
      <div class="hero-title">${esc(modeName || '推荐')}</div>
      <div class="hero-sub">${esc(state.feedMode ? `${modeName} · 为你匹配的专属歌单` : '每日为你精选 · 汽水音乐')}</div>
      <div class="hero-actions">
        <button id="feed-play-all" class="btn primary">▶ 播放全部</button>
        <button id="feed-refresh" class="btn ghost">↻ 换一批</button>
        ${state.feedMode ? '<button id="feed-back" class="btn ghost">← 返回听歌模式</button>' : ''}
      </div>
    </div>`;
  const grid = $('feed-grid');
  if (!grid) return;
  grid.innerHTML = '';
  if (!state.feed.length) {
    grid.innerHTML = `<div class="empty">${ICONS.warn}<br>暂时没有推荐内容</div>`;
  }
  const frag = document.createDocumentFragment();
  state.feed.forEach((t, i) => frag.appendChild(feedCard(t, i)));
  grid.appendChild(frag);
  if ($('feed-play-all')) $('feed-play-all').onclick = () => {
    if (!state.feed.length) return;
    setQueue(state.feed.slice(), 0, 'recommend');
  };
  if ($('feed-refresh')) $('feed-refresh').onclick = () => loadFeed(true);
  if ($('feed-back')) $('feed-back').onclick = () => openListeningMode();
}

function playFeedTrack(t) {
  const list = state.feed.slice();
  const idx = list.findIndex(x => x.id === t.id);
  if (idx < 0) return;
  setQueue(list, idx, 'recommend');
}

let feedPending = null;
let feedPendingMode = '';
async function loadFeed(fresh = false) {
  const mode = state.feedMode;
  const valid = () => state.mainMode === 'recommend' && state.feedMode === mode;
  while (feedPending) {
    const shared = feedPendingMode === mode;
    await feedPending;
    if (shared || !valid()) return;
  }
  feedPendingMode = mode;
  const pending = (async () => {
    state.feedLoading = true;
    const grid = $('feed-grid');
    if (grid && !state.feed.length) grid.innerHTML = '<div class="feed-loading">正在加载推荐…</div>';
    try {
      const search = new URLSearchParams({ feedType: state.feedType, mode });
      if (fresh) search.set('fresh', '1');
      const data = await api(`/api/feed?${search}`);
      if (!valid()) return;
      state.feed = (data?.items || []).map(t => ({
        id: String(t.id), name: t.name || '', artists: t.artists || [], album: t.album || '',
        duration: Number(t.duration) || 0, cover: t.cover, colors: t.colors || [],
        vip: Boolean(t.vip), qualities: t.qualities || [], lyric: Boolean(t.lyric),
      }));
      renderFeed();
    } catch (e) {
      if (!valid()) return;
      state.feed = [];
      if (grid) grid.innerHTML = `<div class="empty">${ICONS.warn}<br>推荐加载失败:${esc(e.message)}<br><button id="feed-retry" class="btn ghost">重试</button></div>`;
      if ($('feed-retry')) $('feed-retry').onclick = () => loadFeed(true);
    } finally {
      state.feedLoading = false;
      feedPending = null;
    }
  })();
  feedPending = pending;
  await pending;
}

async function openRecommend() {
  setMainMode('recommend');
  document.querySelectorAll('#playlists .pl-item, #stores .pl-item').forEach(el => el.classList.remove('active'));
  const main = document.querySelector('.main');
  if (main) main.scrollTop = 0;
  if (state.feedMode) state.feed = [];
  state.feedMode = '';
  if (!state.feed.length) await loadFeed();
  else renderFeed();
}

// ------------------------------------------------------------------ 听歌模式（对齐官方 SceneMode 页）

const SCENE_FALLBACK = [
  { id: 4, queue: 'scene_mode_emo', name: '深夜 EMO' },
  { id: 8, queue: 'scene_mode_bedtime', name: '助眠模式' },
  { id: 7, queue: 'scene_mode_dj', name: 'DJ模式' },
  { id: 2, queue: 'scene_mode_sport', name: '动感健身' },
  { id: 3, queue: 'scene_mode_chill', name: 'Chill 放松' },
  { id: 5, queue: 'scene_mode_happy', name: '快乐时光' },
  { id: 6, queue: 'scene_mode_focus', name: '专注模式' },
  { id: 12, queue: 'scene_mode_chinese_style', name: '国风' },
];

async function loadSceneModes() {
  if (state.sceneModes.length) return;
  try {
    const r = await api('/api/feed-modes');
    state.sceneModes = Array.isArray(r?.modes) && r.modes.length ? r.modes : SCENE_FALLBACK;
  } catch (_) {
    state.sceneModes = SCENE_FALLBACK;
  }
}

// 官方 FeedModeTop2：两张大横卡，固定在前。
const LISTENING_TOP2 = [
  { queue: 'familiar', name: '熟悉模式', desc: '越听越懂你' },
  { queue: 'fresh', name: '新鲜模式', desc: '探索新歌新风格' },
];

// 常用模式大卡（官方 FeedModeTop2）：名称 + 副标题，点击进入对应推荐流。
function topModeCard(m) {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = 'top-mode-card';
  el.innerHTML = `
    <div class="top-mode-title">${esc(m.name || '')}</div>
    <div class="top-mode-desc">${esc(m.desc || '')}</div>`;
  el.onclick = () => openSceneFeed(m.queue);
  return el;
}

// 场景模式图标卡（官方 SceneModeItem）：白色剪影图标 + 名称。
function sceneIconCard(m) {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = 'scene-icon-card';
  const icon = m.icon ? `/api/cover?url=${encodeURIComponent(m.icon)}` : '';
  el.innerHTML = `
    ${icon ? `<img class="scene-icon" loading="lazy" src="${esc(icon)}" alt="">` : '<span class="scene-icon-fallback"></span>'}
    <span class="scene-icon-name">${esc(m.name || '')}</span>`;
  el.onclick = () => openSceneFeed(m.queue);
  armImgs(el);
  return el;
}

function renderListeningGrid() {
  setMainMode('listening');
  document.querySelectorAll('#playlists .pl-item, #stores .pl-item').forEach(el => el.classList.remove('active'));
  const main = document.querySelector('.main');
  if (main) main.scrollTop = 0;
  const hero = $('hero');
  if (hero) hero.innerHTML = `
    <div class="feed-hero-info">
      <div class="hero-kicker">LISTENING · 听歌模式</div>
      <div class="hero-title">听歌模式</div>
      <div class="hero-sub">常用模式直达 · 下方探索更多玩法</div>
    </div>`;
  const grid = $('listening-grid');
  if (!grid) return;
  grid.innerHTML = '';
  const cap1 = document.createElement('div');
  cap1.className = 'grid-caption';
  cap1.textContent = '常用模式';
  grid.appendChild(cap1);
  const tops = document.createElement('div');
  tops.className = 'top-mode-grid';
  LISTENING_TOP2.forEach(m => tops.appendChild(topModeCard(m)));
  grid.appendChild(tops);
  const cap2 = document.createElement('div');
  cap2.className = 'grid-caption';
  cap2.textContent = '探索更多新模式';
  grid.appendChild(cap2);
  const sceneGrid = document.createElement('div');
  sceneGrid.className = 'scene-icon-grid';
  (state.sceneModes || []).forEach(m => sceneGrid.appendChild(sceneIconCard(m)));
  grid.appendChild(sceneGrid);
  const feedGrid = $('feed-grid');
  if (feedGrid) feedGrid.innerHTML = '';
}

async function openListeningMode() {
  setMainMode('listening');
  await loadSceneModes();
  if (state.mainMode === 'listening') renderListeningGrid();
}

async function openSceneFeed(queue) {
  if (!queue) return;
  setMainMode('recommend');
  state.feedMode = queue;
  state.feed = [];
  renderFeed();
  await loadFeed(true);
}

// ------------------------------------------------------------------ rendering (incremental)

async function playlistPage(cur, fresh = false) {
  const search = new URLSearchParams({ playlist_id: cur.id, cursor: cur.cursor, count: 100 });
  if (fresh) search.set('fresh', '1');
  const data = await api(`/api/playlist/${cur.id}?${search}`);
  if (!Array.isArray(data?.media_resources) || Number(data.code) || Number(data.status_code)) throw new Error('歌单数据异常');
  const next = String(data.next_cursor ?? '');
  const seen = (cur.seenCursors ??= new Set());
  if (data.has_more && (!next || next === cur.cursor || seen.has(next))) throw new Error('歌单分页异常');
  const items = data.media_resources
    .filter(m => m?.type === 'track' && m?.entity?.track_wrapper?.track)
    .map(m => {
      const t = m.entity.track_wrapper.track;
      return {
        id: String(t.id), name: t.name,
        artists: (t.artists || []).map(a => a.name).filter(Boolean),
        album: t.album?.name || '', albumId: t.album?.id ? String(t.album.id) : '', duration: Number(t.duration) || 0,
        cover: t.album?.url_cover, vip: (t.is_vip === true) || (t.audition_info?.is_audition === true),
        qualities: Array.isArray(t.bit_rates) ? t.bit_rates.map(b => b.quality || b).filter(Boolean) : [],
        lyric: Boolean(t.song_maker_team?.lyricists?.length) || Boolean(t.karaoke?.supported),
      };
    });
  seen.add(cur.cursor);
  cur.cursor = next;
  cur.hasMore = Boolean(data.has_more);
  return items;
}

async function fetchPlaylistTracksFull(id, fresh = false) {
  const cur = { id, cursor: '', hasMore: true };
  const tracks = [];
  while (cur.hasMore) tracks.push(...await playlistPage(cur, fresh));
  return tracks;
}

function loadMore() {
  const cur = state.current;
  if (!cur || !cur.hasMore) return Boolean(cur);
  if (cur.loading) return cur.loading;
  const sentinel = $('sentinel');
  sentinel.textContent = '加载中…';
  sentinel.onclick = null;
  sentinel.disabled = true;
  cur.loading = playlistPage(cur).then(items => {
    if (state.current !== cur) return false;
    cur.tracks.push(...items);
    rerenderRows(items.map(t => t.id));
    updateHeroSub();
    sentinel.textContent = cur.hasMore ? '继续下拉加载更多…' : '· 没有更多了 ·';
    return true;
  }).catch(e => {
    if (state.current === cur) {
      toast(`歌单加载失败，${e.message}`, 'err');
      if (!cur.tracks.length) $('tracks').innerHTML = '';
      if (state.filtered || cur.search?.group) $('search-status').textContent = '搜索未完成，请重试';
      sentinel.disabled = false;
      sentinel.textContent = '加载失败，点击重试';
      sentinel.onclick = async () => {
        if (!await loadMore() || state.current !== cur) return;
        await restorePlaylistOrder();
        if (state.current === cur && (state.filtered || cur.search?.group)) await searchPlaylist();
      };
    }
    return false;
  }).finally(() => { cur.loading = null; });
  return cur.loading;
}

async function loadAllTracks(cur = state.current, valid = () => true) {
  if (!cur) return false;
  while (cur === state.current && cur.hasMore) {
    if (!valid() || !await loadMore()) return false;
  }
  return state.current === cur;
}

function visibleTracks() {
  return filteredTracks(state.filtered);
}

function filteredTracks(query) {
  const only = state.selection?.only;
  const list = only ? displayTracks().filter(t => only.has(t.id)) : displayTracks();
  return trackSearch.find(list, query, state.current?.search);
}

function currentSearch() {
  const cur = state.current;
  const query = $('search').value;
  const search = cur?.search;
  const only = state.selection?.only;
  return () => cur === state.current && search === cur?.search && query === $('search').value && only === state.selection?.only;
}

async function searchPlaylist() {
  const cur = state.current;
  if (!cur) return;
  const query = $('search').value.trim();
  state.filtered = query || null;
  rerenderRows([]);
  if (query || cur.search?.group) await loadAllTracks(cur, currentSearch());
}
