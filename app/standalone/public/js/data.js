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
  const data = await api(`/api/playlists?count=500${fresh ? '&fresh=1' : ''}`);
  state.playlists = (data?.playlists || []).map(p => ({
    id: String(p.id), title: p.title || '未命名',
    count: p.count_tracks ?? p.stats?.track_count ?? 0,
    cover: p.url_cover,
  }));
  const saved = ls.get('lastPlaylist', null);
  const liked = state.playlists.find(p => p.title.includes('我喜欢')) || state.playlists[0];
  const target = openSaved ? (state.playlists.find(p => p.id === saved) || liked) : liked;
  $('playlists').innerHTML = state.playlists.map((p, i) => `
    <div class="pl-item${p === target ? ' active' : ''}" data-i="${i}">
      ${p.cover ? `<img loading="lazy" src="${coverUrl(p.cover, 96)}" alt="">` : ''}
      <div><div class="t">${esc(p.title)}</div><div class="c">${p.count} 首</div></div>
    </div>`).join('');
  document.querySelectorAll('#playlists .pl-item').forEach(el => {
    el.onclick = () => openPlaylist(state.playlists[Number(el.dataset.i)]);
  });
  armImgs($('playlists'));
  loadMe();
  if (target && autoOpen && (fresh || !state.storeView)) await openPlaylist(target, openSaved);
}

async function openPlaylist(pl, resume = false) {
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
    tracks: [], cursor: '', hasMore: true, loading: false, rendered: 0,
  };
  setSearchPlaceholder();
  state.filtered = null;
  $('search').value = '';
  renderHero();
  showSkeleton();
  // Chrome restores the previous scrollTop of inner scrollers on reload,
  // which lands the view mid-list with the hero off-screen; start clean.
  document.querySelector('.main').scrollTop = 0;
  history.scrollRestoration = 'manual';
  await loadMore();
  await restorePlaylistOrder();
  if (resume) {
    const last = ls.get('lastTrack', null);
    if (last && last.playlistId === pl.id && (!last.context || last.context === 'playlist')) {
      const list = displayTracks();
      const idx = list.findIndex(t => t.id === last.trackId);
      if (idx >= 0) {
        state.queue = list.slice();
        state.queueIndex = idx;
        state.queueContext = 'playlist';
        startCurrent(false);
        const pos = Number(last.position) || 0;
        if (pos > 5 && audio.duration) { audio.currentTime = Math.min(pos, audio.duration - 2); pushNowPlaying(true); }
        else audio.addEventListener('loadedmetadata', () => { if (pos > 5) { audio.currentTime = pos; pushNowPlaying(true); } }, { once: true });
      }
    }
  }
}

function renderHero() {
  const cur = state.current;
  if (!cur) return;
  const playing = state.queue[state.queueIndex];
  const sameCtx = !playing || !state.queueContext || state.queueContext === (cur.kind === 'store' ? `store:${cur.storeName}` : 'playlist');
  const heroCover = (sameCtx ? trackCoverUrl(playing, 300) : '') || (cur.cover ? coverUrl(cur.cover, 300) : '') || cur.coverUrl || '';
  const kicker = playing && sameCtx && !audio.paused ? '<span class="live-dot"></span>正在播放' : (cur.kind === 'store' ? '缓存库' : 'PLAYLIST');
  $('hero').innerHTML = `
    <div class="hero-cover-wrap"><img id="hero-cover" class="hero-cover" src="${heroCover}" alt="" data-url="${heroCover}"></div>
    <div class="hero-info">
      <div class="hero-kicker" id="hero-kicker">${kicker}</div>
      <div class="hero-title">${esc(cur.title)}</div>
      <div class="hero-sub" id="hero-sub">${cur.count} 首 · 加载中…</div>
      <div class="hero-actions">
        <button id="play-all" class="btn primary">▶ 播放全部</button>
        <button id="shuffle-play" class="btn ghost">⤨ 随机播放</button>
        ${cur.kind === 'store' ? '<button id="lib-menu" class="btn ghost">管理</button>' : ''}
      </div>
    </div>`;
  armImg($('hero-cover'));
  const playList = () => {
    const list = visibleTracks().slice();
    if (!list.length) { toast('还没有歌曲', 'err'); return null; }
    return list;
  };
  if ($('play-all')) $('play-all').onclick = () => { const list = playList(); if (list) setQueue(list, 0); };
  if ($('shuffle-play')) $('shuffle-play').onclick = () => {
    const list = playList();
    if (!list) return;
    for (let i = list.length - 1; i > 0; i -= 1) { const j = Math.floor(Math.random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
    setQueue(list, 0);
    state.shuffle = true; ls.set('shuffle', true); updateModeButtons();
  };
  if ($('lib-menu')) $('lib-menu').onclick = e => openLibraryMenu(e.currentTarget);
}

// The hero artwork follows the currently playing track (crossfade on change),
// falling back to the playlist cover when idle.
function updateHeroPlayback() {
  const t = state.queue[state.queueIndex];
  const cur = state.current;
  const sameCtx = !t || !state.queueContext || state.queueContext === (cur?.kind === 'store' ? `store:${cur.storeName}` : 'playlist');
  const kicker = $('hero-kicker');
  if (kicker) kicker.innerHTML = t && sameCtx && !audio.paused ? '<span class="live-dot"></span>正在播放' : (cur?.kind === 'store' ? '缓存库' : 'PLAYLIST');
  const url = sameCtx ? trackCoverUrl(t, 300) : '';
  if (!url) return;
  let img = $('hero-cover');
  if (!img) return;
  if (img.dataset.url === url) return;
  // 库视图里 hero-cover 可能是占位字符块(库没设封面时)——换成 img 才能显示曲目封面
  if (img.tagName !== 'IMG') {
    const el = document.createElement('img');
    el.id = 'hero-cover';
    el.className = 'hero-cover';
    el.alt = '';
    img.replaceWith(el);
    img = el;
  }
  img.dataset.url = url;
  applyCoverGlow(url);
  img.classList.remove('loaded');
  const reveal = () => requestAnimationFrame(() => { img.classList.add('loaded'); });
  img.onload = reveal;
  img.src = url;
  if (img.complete) reveal();
}

function updateHeroSub() {
  const cur = state.current;
  const el = $('hero-sub');
  if (!el || !cur) return;
  if (cur.kind === 'store') {
    const mb = Number(cur.storeMeta?.size) || cur.tracks.reduce((n, t) => n + (Number(t.size) || 0), 0);
    el.textContent = `${cur.tracks.length} 首${mb ? ` · ${(mb / 1048576).toFixed(1)}MB` : ''}${cur.storeMeta?.active ? ' · 写入' : ''}`;
    return;
  }
  // 歌单元数据里的 count 可能滞后于实际曲目数，取两者较大值，避免出现「75 首 · 已加载 91」
  const total = Math.max(Number(cur.count) || 0, cur.tracks.length);
  // 与行尾缓存环口径一致:试听片段不算已缓存
  const cachedCount = cur.tracks.filter(t => { const i = state.cacheStatus.get(t.id); return i?.ready && !i.isPreview; }).length;
  const parts = [`${total} 首`];
  if (cur.hasMore) parts.push(`已载入 ${cur.tracks.length}`);
  if (cachedCount) parts.push(!cur.hasMore && cachedCount >= cur.tracks.length ? '全部已缓存' : `${cachedCount} 首已缓存`);
  el.textContent = parts.join(' · ');
}

async function loadMore() {
  const cur = state.current;
  if (!cur || cur.loading || !cur.hasMore) return;
  cur.loading = true;
  $('sentinel').textContent = '加载中…';
  try {
    const search = new URLSearchParams({ playlist_id: cur.id, cursor: cur.cursor, count: 100 });
    const data = await api(`/api/playlist/${cur.id}?${search}`);
    const startIdx = cur.tracks.length;
      const items = (data?.media_resources || [])
      .filter(m => m?.type === 'track' && m?.entity?.track_wrapper?.track)
      .map(m => {
        const t = m.entity.track_wrapper.track;
        return {
          id: String(t.id), name: t.name,
          artists: (t.artists || []).map(a => a.name).filter(Boolean),
          album: t.album?.name || '', duration: Number(t.duration) || 0,
          cover: t.album?.url_cover, vip: (t.is_vip === true) || (t.audition_info?.is_audition === true),
          qualities: Array.isArray(t.bit_rates) ? t.bit_rates.map(b => b.quality || b).filter(Boolean) : [],
          // 有无歌词的近似信号:接口无显式字段,词作者/卡拉OK支持任一即视为有词
          lyric: Boolean(t.song_maker_team?.lyricists?.length) || Boolean(t.karaoke?.supported),
        };
      });
    cur.tracks.push(...items);
    cur.hasMore = Boolean(data?.has_more) && Boolean(data?.next_cursor);
    cur.cursor = data?.next_cursor || '';
    if (cur.order) rerenderRows(items.map(t => t.id));
    else appendRows(items, startIdx);
    updateHeroSub();
  } catch (e) {
    toast(`歌单加载失败:${e.message}`, 'err');
  }
  cur.loading = false;
  $('sentinel').textContent = cur.hasMore ? '继续下拉加载更多…' : '· 没有更多了 ·';
}

// ------------------------------------------------------------------ 推荐（官方 song-tab feed）

function feedCard(t, i) {
  const colors = (t.colors?.length ? t.colors : ['3b4245', '171b1c']).slice(0, 2);
  const el = document.createElement('div');
  el.className = 'feed-card' + (i === 0 ? ' featured' : '');
  el.style.setProperty('--c1', colors[0]);
  el.style.setProperty('--c2', colors[1] || colors[0]);
  el.dataset.id = t.id;
  const cover = trackCoverUrl(t, 300);
  el.innerHTML = `
    <div class="feed-art">${cover
      ? `<img loading="lazy" src="${cover}" alt="">`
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
    return;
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

// 同一时刻只跑一轮推荐加载：并发调用等上一轮结束后按当前场景重试，
// 而不是直接早退把空网格留在屏幕上（快速点场景卡时上一轮还在飞）。
let feedPending = null;
async function loadFeed(fresh = false) {
  const mode = state.feedMode;
  if (feedPending) {
    try { await feedPending; } catch (_) {}
    if (!fresh && state.feed.length && state.feedMode === mode) return;
  }
  feedPending = (async () => {
    state.feedLoading = true;
    const grid = $('feed-grid');
    if (grid && !state.feed.length) grid.innerHTML = '<div class="feed-loading">正在加载推荐…</div>';
    try {
      const data = await api(`/api/feed?feedType=${state.feedType}${state.feedMode ? `&mode=${state.feedMode}` : ''}${fresh ? '&fresh=1' : ''}`);
      if (state.feedMode !== mode) return; // 场景已切换：丢弃过期结果
      state.feed = (data?.items || []).map(t => ({
        id: String(t.id), name: t.name || '', artists: t.artists || [], album: t.album || '',
        duration: Number(t.duration) || 0, cover: t.cover, colors: t.colors || [],
        vip: Boolean(t.vip), qualities: t.qualities || [], lyric: Boolean(t.lyric),
      }));
      renderFeed();
    } catch (e) {
      if (state.feedMode !== mode) return;
      state.feed = [];
      if (grid) grid.innerHTML = `<div class="empty">${ICONS.warn}<br>推荐加载失败:${esc(e.message)}<br><button id="feed-retry" class="btn ghost">重试</button></div>`;
      if ($('feed-retry')) $('feed-retry').onclick = () => loadFeed(true);
    } finally {
      state.feedLoading = false;
    }
  })();
  try { await feedPending; } finally { feedPending = null; }
}

async function openRecommend() {
  setMainMode('recommend');
  document.querySelectorAll('#playlists .pl-item, #stores .pl-item').forEach(el => el.classList.remove('active'));
  const main = document.querySelector('.main');
  if (main) main.scrollTop = 0;
  if (!state.feed.length) await loadFeed();
  else renderFeed();
  // 官方“推荐”入口就是沉浸播放页：进入即把推荐流作为队列从头播放。
  // 已经在播同一批推荐时保留当前进度，只把播放页重新打开。
  if (state.feed.length) {
    const sameFeed = state.queueContext === 'recommend'
      && state.queue.length === state.feed.length
      && String(state.queue[0]?.id) === String(state.feed[0]?.id);
    if (!sameFeed) setQueue(state.feed.slice(), 0, 'recommend');
    openNowPlaying();
    ensureGraph();
    audio.play().catch(() => {});
  }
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

// 官方 FeedModeTop2 固定在前：熟悉 familiar / 新鲜 fresh，再接 feed_mode 前 6 项。
const LISTENING_TOP2 = [
  { queue: 'familiar', name: '熟悉模式' },
  { queue: 'fresh', name: '新鲜模式' },
];
function listeningModeItems() {
  return LISTENING_TOP2.concat((state.sceneModes || []).slice(0, 6));
}

function feedModeChip(m) {
  const el = document.createElement('div');
  el.className = 'feed-mode-chip' + (state.feedMode === m.queue ? ' active' : '');
  el.innerHTML = `
    ${m.icon ? `<img loading="lazy" src="${esc(m.icon)}" alt="">` : ''}
    <span class="feed-mode-chip-name">${esc(m.name || '')}</span>
    <span class="feed-mode-chip-arrow">›</span>`;
  el.onclick = () => openSceneFeed(m.queue);
  armImgs(el);
  return el;
}

// 「探索更多新模式」的卡片墙（官方 DiscoverMixItem），封面按官方做法用
// cover_url_list[0] 的 uri + urls + template_prefix，通过 /api/cover 代理取图。
const discoverState = { items: [], hasMore: true, loading: false, loadedView: false };

function discoverCard(c) {
  const el = document.createElement('div');
  el.className = 'discover-mix-item';
  const cover = c.cover ? coverUrl(c.cover, 300) : '';
  const tint = String(c.color || '2a3140').replace(/[^0-9a-fA-F]/g, '').slice(0, 6) || '2a3140';
  el.innerHTML = `
    <div class="cover_wrapper" style="background:linear-gradient(135deg,#${esc(tint)},#141821)">
      ${cover ? `<img class="cover" loading="lazy" src="${esc(cover)}" alt="">` : ''}
      <div class="status_wrapper"><span class="discover-play">▶</span></div>
    </div>
    <div class="text_wrapper">
      <div class="title">${esc(c.title || '')}</div>
      ${c.desc ? `<div class="sub_title">${esc(c.desc)}</div>` : ''}
    </div>`;
  el.onclick = () => openDiscoverCard(c);
  armImgs(el);
  return el;
}

async function openDiscoverCard(c) {
  if (!c || !c.id) return;
  if (c.type === 'playlist') {
    await openPlaylist({ id: c.id, title: c.title || '歌单', cover: c.cover, count: 0 });
    return;
  }
  toast('加载电台…');
  try {
    // 官方点 radio 卡直接进电台播放页：用该卡的 flow_type 拉首批曲目入队即播，
    // 与 openSceneFeed 同款（后续页由播放器现有续播机制接管）。
    const data = await api(`/api/radio/${encodeURIComponent(c.id)}?flow_type=${c.flowType || 1}`);
    const tracks = Array.isArray(data?.items) ? data.items : [];
    if (!tracks.length) { toast('这个电台暂时没有曲目', 'err'); return; }
    state.feedMode = '';
    state.feed = tracks;
    renderFeed();
    setQueue(tracks.slice(), 0, 'radio');
    openNowPlaying();
    ensureGraph();
    audio.play().catch(() => {});
  } catch (e) { toast(`电台加载失败:${e.message}`, 'err'); }
}

function renderDiscoverGrid() {
  const grid = $('discover-grid');
  if (!grid) return;
  grid.innerHTML = '';
  const frag = document.createDocumentFragment();
  discoverState.items.forEach(c => frag.appendChild(discoverCard(c)));
  grid.appendChild(frag);
  const more = $('discover-more');
  if (more) {
    more.style.display = discoverState.hasMore ? '' : 'none';
    more.disabled = discoverState.loading;
    more.textContent = discoverState.loading ? '加载中…' : '加载更多';
  }
}

async function loadDiscoverView() {
  if (discoverState.loadedView) return;
  discoverState.loading = true;
  try {
    const data = await api('/api/discover');
    discoverState.items = Array.isArray(data?.items) ? data.items : [];
    // 官方 DiscoverView 只给首屏卡墙（不带顶层 has_more），滚动到底部再走
    // DiscoverMix 分页；所以 view 之后始终允许点一次「加载更多」进 mix。
    discoverState.hasMore = true;
  } catch (_) {
    discoverState.items = [];
    discoverState.hasMore = false;
  } finally {
    discoverState.loading = false;
    discoverState.loadedView = true;
  }
}

async function loadMoreDiscover() {
  if (discoverState.loading || !discoverState.hasMore) return;
  discoverState.loading = true;
  renderDiscoverGrid();
  try {
    const exposure = discoverState.items.map(c => c.id).filter(Boolean).slice(-60);
    const data = await api('/api/discover/mix', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ exposure_radio_list: exposure }),
    });
    const items = Array.isArray(data?.items) ? data.items : [];
    const seen = new Set(discoverState.items.map(c => c.id));
    discoverState.items.push(...items.filter(c => !seen.has(c.id)));
    discoverState.hasMore = Boolean(data?.hasMore) && items.length > 0;
  } catch (_) {
    discoverState.hasMore = false;
  } finally {
    discoverState.loading = false;
    renderDiscoverGrid();
  }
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
  const chips = document.createElement('div');
  chips.className = 'feed-mode-chips';
  listeningModeItems().forEach(m => chips.appendChild(feedModeChip(m)));
  grid.appendChild(chips);
  const cap2 = document.createElement('div');
  cap2.className = 'grid-caption';
  cap2.textContent = '探索更多新模式';
  grid.appendChild(cap2);
  const mixWrap = document.createElement('div');
  mixWrap.className = 'discover-wrap';
  mixWrap.innerHTML = '<div id="discover-grid" class="discover-grid"></div><button id="discover-more" class="btn ghost discover-more">加载更多</button>';
  grid.appendChild(mixWrap);
  const more = $('discover-more');
  if (more) more.onclick = loadMoreDiscover;
  const feedGrid = $('feed-grid');
  if (feedGrid) feedGrid.innerHTML = '';
  renderDiscoverGrid();
  loadDiscoverView().then(renderDiscoverGrid);
}

async function openListeningMode() {
  await loadSceneModes();
  renderListeningGrid();
}

async function openSceneFeed(queue) {
  if (!queue) return;
  state.feedMode = queue;
  state.feed = [];   // 换场景必须清掉旧缓存,否则 renderFeed 还显示上一场景
  renderFeed();
  await loadFeed(true);
  if (state.feed.length) {
    setQueue(state.feed.slice(), 0, 'recommend');
    openNowPlaying();
    ensureGraph();
    audio.play().catch(() => {});
  }
}

// ------------------------------------------------------------------ rendering (incremental)

function visibleTracks() {
  return state.filtered ?? displayTracks();
}
