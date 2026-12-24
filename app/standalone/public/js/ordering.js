// ------------------------------------------------------------------ ordering (sort / drag)

// 显示顺序 = order.ids 映射出曲目,不在 ids 里的(后加载的新歌)按官方顺序追加在尾部。
// state.current.tracks 始终保持官方顺序(分页追加的真相源),order 只是视图层排序。
function displayTracks() {
  const cur = state.current;
  if (!cur?.tracks) return [];
  if (!cur.order?.ids?.length) return cur.tracks;
  const byId = new Map(cur.tracks.map(t => [t.id, t]));
  const seen = new Set();
  const list = [];
  for (const id of cur.order.ids) {
    const t = byId.get(id);
    if (t && !seen.has(id)) { seen.add(id); list.push(t); }
  }
  for (const t of cur.tracks) if (!seen.has(t.id)) list.push(t);
  return list;
}

let trackWindow;

function clearTrackRows() {
  trackWindow?.clear();
  resetCacheRequests();
}

function rerenderRows(extraIds) {
  const cur = state.current;
  if (!cur) return;
  const list = visibleTracks();
  trackWindow ??= windowedList($('tracks'), document.querySelector('.main'), rowEl, (tracks, from, to) => {
    requestCacheStatus(tracks.slice(from, to).map(t => t.id), true);
    decorateCacheBadges(false);
    decoratePlayingRow();
    if (state.selection) syncSelectionRows();
  });
  trackWindow.show(list);
  updateSearchResults(cur, list.length);
  cur.rendered = list.length;
  requestCacheStatus(extraIds ?? list.map(t => t.id));
}

// 顺序持久化:自定义/随机记 ids(必须),其余只记模式(新歌加入后重排自动纳入)
function persistOrder() {
  const cur = state.current;
  if (!cur) return;
  const o = cur.order;
  if (!o) { ls.set('order-' + cur.id, null); return; }
  ls.set('order-' + cur.id, (o.mode === 'custom' || o.mode === 'random') ? { mode: o.mode, ids: o.ids } : { mode: o.mode });
}

function applySortMode(mode, savedIds) {
  const cur = state.current;
  if (!cur) return;
  if (mode === 'default') cur.order = null;
  else if ((mode === 'custom' || mode === 'random') && savedIds?.length) cur.order = { mode, ids: savedIds };
  else {
    const list = cur.tracks.slice(); // 从官方顺序起算,排序结果与显示顺序解耦
    if (mode === 'artist' || mode === 'album') {
      const key = t => mode === 'artist' ? t.artists.join(' / ') : t.album;
      const collator = new Intl.Collator('zh-Hans-CN', { sensitivity: 'base', numeric: true });
      list.sort((a, b) => Number(!key(a)) - Number(!key(b)) || collator.compare(key(a), key(b)));
    } else if (mode === 'az') {
      list.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hans-CN', { sensitivity: 'base', numeric: true }));
    } else if (mode === 'duration') {
      list.sort((a, b) => (a.duration || 0) - (b.duration || 0));
    } else if (mode === 'lyric') {
      list.sort((a, b) => (b.lyric ? 1 : 0) - (a.lyric ? 1 : 0)); // 有词在前,组内保持原相对顺序(稳定排序)
    } else if (mode === 'random') {
      for (let i = list.length - 1; i > 0; i -= 1) { const j = Math.floor(Math.random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
    } else if (mode === 'custom') {
      list.length = 0; list.push(...displayTracks()); // 无保存顺序时:固化当前显示顺序
    }
    cur.order = { mode, ids: list.map(t => t.id) };
  }
  persistOrder();
  rerenderRows();
  if ($('sort-select')) $('sort-select').value = mode;
}

async function restorePlaylistOrder() {
  const cur = state.current;
  if (!cur) return;
  const saved = ls.get('order-' + cur.id, null);
  if (!saved?.mode || saved.mode === 'default') { cur.order = null; if ($('sort-select')) $('sort-select').value = 'default'; return; }
  if (cur.hasMore && !await loadAllTracks(cur)) return;
  applySortMode(saved.mode, saved.ids);
}

function showSkeleton() {
  if (state.selection) endSelection(false);
  clearTrackRows();
  $('tracks').innerHTML = Array.from({ length: 8 }, () =>
    `<div class="skel"><i style="width:16px"></i><i style="width:44px;height:44px"></i><i></i><i style="width:60%"></i><i style="width:55%"></i><i style="width:30px"></i><i style="width:80px"></i></div>`).join('');
}

function rowEl(t, i) {
  const el = document.createElement('div');
  el.className = 'track';
  el.dataset.id = t.id;
  el.style.setProperty('--i', String(i));
  el.draggable = true;   // 拖动排序(搜索过滤时 dragstart 会拦下)
  const qualityTags = qualityBadges(t.qualities);
  el.innerHTML = `
    <div class="cell-idx"><input class="row-select" type="checkbox" aria-label="选择 ${esc(t.name)}"><span class="num">${i + 1}</span><button class="hovp" title="播放「${esc(t.name)}」">${ICONS.playRow}</button><div class="eq"><i></i><i></i><i></i></div></div>
    <img class="cover" loading="lazy" src="${esc(trackCoverUrl(t, 96) || recordIcon)}" alt="">
    <div class="name"><span class="t-name">${esc(t.name)}</span>${t.vip ? '<span class="badge vip">VIP</span>' : ''}${qualityTags}<span class="badge preview" style="display:none">试听</span></div>
    <div class="artist">${t.artists.map((name, i) => `<button type="button" data-artist="${i}" title="浏览歌手 ${esc(name)}">${esc(name)}</button>`).join(' / ')}</div>
    <div class="album">${t.album ? `<button type="button" data-album title="浏览专辑 ${esc(t.album)}">${esc(t.album)}</button>` : ''}</div>
    <div class="dur">${fmtTime(t.duration)}</div>
    <div class="cell-cache"><svg class="ring" viewBox="0 0 24 24"><g transform="rotate(-90 12 12)"><circle class="ring-bg" cx="12" cy="12" r="8.5"/><circle class="ring-fill" cx="12" cy="12" r="8.5"/></g><path class="ring-check" d="M7.9 12.3l3 3 5.2-5.6"/></svg></div>`;
  el.querySelector('.hovp').onclick = e => { e.stopPropagation(); playOrPrime(t); };
  el.onclick = event => {
    if (state.selection) { toggleSelection(t.id); return; }
    const button = event.target.closest('[data-artist], [data-album]');
    if (!button) { playOrPrime(t); return; }
    const kind = button.hasAttribute('data-artist') ? 'artist' : 'album';
    const name = kind === 'artist' ? t.artists[Number(button.dataset.artist)] : t.album;
    browseGroup({ kind, name, key: trackSearch.groupKey(t, kind, name) });
  };
  el.onmouseenter = () => requestCacheStatus([t.id]);
  // 行尾缓存环:点击弹 清理/重加载 菜单
  const cacheCell = el.querySelector('.cell-cache');
  if (cacheCell) {
    cacheCell.title = '缓存操作:清理 / 重加载';
    cacheCell.onclick = e => { e.stopPropagation(); openCacheMenu(t, cacheCell); };
  }
  if (t.preview) el.dataset.local = 'preview';
  else if (t.storeSrc) el.dataset.local = 'full';
  el.querySelectorAll('img').forEach(img => { img.draggable = false; }); // 别劫持行拖拽
  armImgs(el);
  return el;
}

function qualityBadges(qualities) {
  if (!qualities?.length) return '';
  const marks = [];
  if (qualities.includes('hi_res')) marks.push(['hr', 'Hi-Res']);
  else if (qualities.includes('lossless')) marks.push(['hr', '无损']);
  if (qualities.includes('spatial')) marks.push(['sp', '空间音频']);
  return marks.map(([cls, label]) => `<span class="badge ${cls}">${label}</span>`).join('');
}

// Play if cached; if a web session exists the server streams online instead.
// Only when both are unavailable do we fall back to "play it once in the
// official client so it gets cached" flow.
function playOrPrime(t, query, field) {
  ensureGraph();   // 用户手势内建图,AudioContext 才能恢复;否则静音
  const info = state.cacheStatus.get(t.id);
  const list = visibleTracks().slice();
  const idx = list.findIndex(x => x.id === t.id);
  if (idx < 0) return;
  rememberSearch(query, field);
  if (t.storeSrc || info?.ready || isFullCache(t) || state.onlineAvailable) {
    if (!t.storeSrc && !info?.ready && !isFullCache(t)) {
      toast(`「${t.name}」在线播放准备中(约几秒)…`);
      markCacheBusy(t.id);
      decorateCacheBadges();
      pollProgress();
    }
    setQueue(list, idx);
    return;
  }
  primeInClient(t);
}

function primeInClient(t, signal) {
  toast(`「${t.name}」还没有本地缓存,正在打开汽水音乐…`);
  fetch('/api/open-client', { method: 'POST' }).catch(() => {});
  toast(`请在汽水音乐里播放「${t.name}」,这里会自动检测到缓存`, 'ok');
  fetch(`/api/monitor/${t.id}`, { signal }).then(r => r.json()).then(res => {
    if (signal?.aborted || !res?.ready) return;
    state.cacheStatus.delete(t.id);
    requestCacheStatus([t.id]);
    toast(`「${t.name}」已缓存,可以播放了 ✓`, 'ok');
  }).catch(() => {});
}


function updateSearchResults(cur, count) {
  const status = $('search-status');
  const group = cur.search?.group;
  const active = !!(state.filtered || group);
  $('search-summary').classList.toggle('hidden', !active);
  $('browse-back').classList.toggle('hidden', !group);
  if (group) {
    $('browse-back').textContent = `‹ 返回 · ${group.kind === 'artist' ? '歌手' : '专辑'}「${group.name}」`;
    $('browse-back').title = `返回上一级 · ${group.name}`;
  }
  $('search-order').classList.toggle('hidden', !state.filtered);
  status.textContent = active ? (cur.hasMore ? `已找到 ${count} 首 · 继续搜索中…` : `找到 ${count} 首`) : '';
  if ($('play-all')) $('play-all').textContent = active ? '▶ 播放结果' : '▶ 播放全部';
  for (const id of ['play-all', 'shuffle-play', 'select-start']) {
    if ($(id)) $(id).disabled = (!count && !cur.hasMore) || (id === 'select-start' && !!state.selection);
  }
  if (count || cur.hasMore) return;
  if (state.filtered || group) {
    $('tracks').innerHTML = `<div class="empty">${ICONS.note}<strong>没有匹配的歌曲</strong><button class="btn ghost" id="reset-query">${state.filtered ? '清空搜索' : '返回列表'}</button></div>`;
    $('reset-query').onclick = () => $(state.filtered ? 'search-clear' : 'browse-back').click();
  } else if (cur.kind === 'store') showEmptyStore();
  else $('tracks').innerHTML = '<div class="empty">这个歌单还没有歌曲</div>';
}

function showEmptyStore() {
  $('tracks').innerHTML = `<div class="empty">${ICONS.note}<strong>这个缓存库还没有歌曲</strong><button class="btn ghost" id="empty-import">导入歌单包</button></div>`;
  $('empty-import').onclick = () => {
    libraryActionName = state.current.storeName;
    pendingImportTarget = null;
    $('restore-file').click();
  };
}

function showWelcome() {
  document.querySelector('.toolbar').classList.add('hidden');
  $('list-head').classList.add('hidden');
  $('sentinel').classList.add('hidden');
  $('hero').innerHTML = `<div class="hero-cover-wrap"><img class="hero-cover loaded" src="${recordIcon}" alt=""></div>
    <div class="hero-info"><div class="hero-kicker">qsyy</div><div class="hero-title">开始听歌</div>
    <div class="hero-sub">登录汽水音乐同步歌单，或从本地导入歌单包。</div>
    <div class="hero-actions"><button class="btn primary" id="welcome-login">扫码登录</button>
    <button class="btn ghost" id="welcome-import">导入歌单包</button></div></div>`;
  $('welcome-login').onclick = openQrModal;
  $('welcome-import').onclick = () => $('store-import-btn').click();
  loadStores();
}
