// ---------------------------------------------------------------- online availability (client session)

function sodaBridgeStatus() {
  try {
    const raw = window.QsyyAndroid?.sodaStatus?.();
    return raw ? JSON.parse(raw) : null;
  } catch (_) { return null; }
}

function androidLoginHint() {
  const soda = sodaBridgeStatus() || state.sodaProbe;
  if (!window.QsyyAndroid && !soda) return '本地库仍可播放';
  if (soda?.imported) return '已导入汽水登录文件，正在读取';
  if (soda?.readable) return '已找到汽水共享目录。登录文件若在里面会自动读；否则请扫码';
  if (soda?.installed || soda?.found) {
    return '汽水已安装。安卓里每个 App 是独立用户，qsyy 读不了汽水的私有目录；Mac 能免扫码是因为桌面程序共用同一个用户目录。请扫码，或授权汽水数据目录';
  }
  if (soda?.installed === false) return '未检测到汽水音乐。安装后可扫码同步歌单，或授权它的数据目录';
  return '用汽水音乐扫码后可同步歌单、在线播放';
}

async function refreshWebLogin() {
  try {
    const r = await (await fetch('/api/weblogin/status')).json();
    state.onlineAvailable = Boolean(r.clientSession) || Boolean(r.loggedIn);
    if (r.soda) state.sodaProbe = r.soda;
  } catch (_) { state.onlineAvailable = false; }
  updateFootHint();
}

function qrImageSrc(qrcode, url) {
  const raw = String(qrcode || '').trim();
  if (raw.startsWith('data:')) return raw;
  if (/^https?:\/\//.test(raw)) return raw;
  if (raw) return `data:image/png;base64,${raw.replace(/\s/g, '')}`;
  return String(url || '');
}

let qrPoll = null;
let qrToken = '';
function stopQrPoll() {
  if (qrPoll) { clearInterval(qrPoll); qrPoll = null; }
  try { window.QsyyAndroid?.stopPassportPoll?.(); } catch (_) {}
  try { window.QsyyDesktop?.stopPassportPoll?.(); } catch (_) {}
}
function hasSignedPoller() {
  return Boolean(window.QsyyAndroid?.pollPassport || window.QsyyDesktop?.pollPassport);
}
function closeQrModal() {
  stopQrPoll();
  const m = $('qr-modal');
  if (!m) return;
  m.classList.remove('open');
  setTimeout(() => m.classList.add('hidden'), 220);
}
function pickSodaFolder() {
  try { window.QsyyAndroid?.pickSodaFolder?.(); }
  catch (err) { toast('无法打开目录选择:' + (err.message || err), 'err'); }
}
async function onQrSuccess() {
  stopQrPoll();
  toast('登录成功', 'ok');
  closeQrModal();
  await loadMe();
  await loadPlaylists(true, true).catch(() => {});
}
function applyQrPollView(r) {
  if (!r) return;
  if (r.message && $('qr-status')) $('qr-status').textContent = r.message;
  if (r.status === 'success') {
    onQrSuccess();
    return;
  }
  if (r.status === 'expired') stopQrPoll();
  if ((r.limited || r.signer) && window.QsyyAndroid?.pollPassport && qrToken) {
    try { window.QsyyAndroid.pollPassport(qrToken); } catch (_) {}
  }
}
async function pollQr() {
  if (!qrToken) return;
  try {
    if (window.QsyyAndroid?.pollPassport) {
      try { window.QsyyAndroid.pollPassport(qrToken); } catch (_) {}
      const r = await (await fetch(`/api/weblogin/poll?token=${encodeURIComponent(qrToken)}&peek=1`)).json();
      applyQrPollView(r);
      return;
    }
    if (window.QsyyDesktop?.pollPassport) {
      const signed = await window.QsyyDesktop.pollPassport(qrToken);
      applyQrPollView(signed);
      return;
    }
    const r = await (await fetch(`/api/weblogin/poll?token=${encodeURIComponent(qrToken)}`)).json();
    applyQrPollView(r);
  } catch (err) {
    if ($('qr-status')) $('qr-status').textContent = '轮询失败: ' + (err.message || err);
  }
}
async function startQr() {
  stopQrPoll();
  qrToken = '';
  if ($('qr-status')) $('qr-status').textContent = '正在获取二维码…';
  if ($('qr-image')) { $('qr-image').hidden = true; $('qr-image').removeAttribute('src'); }
  const folderBtn = $('qr-soda-folder');
  if (folderBtn) folderBtn.hidden = !window.QsyyAndroid?.pickSodaFolder;
  try {
    const r = await (await fetch('/api/weblogin/qr')).json();
    if (!r?.ok) { if ($('qr-status')) $('qr-status').textContent = r?.error || '二维码获取失败'; return; }
    qrToken = r.token || '';
    const src = qrImageSrc(r.qrcode, r.url);
    if (src && $('qr-image')) { $('qr-image').src = src; $('qr-image').hidden = false; }
    if ($('qr-hint') && r.hint) $('qr-hint').textContent = r.hint;
    if ($('qr-status')) {
      $('qr-status').textContent = hasSignedPoller() ? '正在接通汽水登录通道…' : '等待扫码';
    }
    if (qrToken) {
      qrPoll = setInterval(pollQr, 2800);
      pollQr();
    }
  } catch (err) {
    if ($('qr-status')) $('qr-status').textContent = err.message || '二维码获取失败';
  }
}
function openQrModal() {
  const m = $('qr-modal');
  if (!m) return;
  m.classList.remove('hidden');
  requestAnimationFrame(() => m.classList.add('open'));
  startQr();
}
window.__qsyyOnQrSuccess = onQrSuccess;
window.__qsyyOnQrPoll = function (payload) {
  try { applyQrPollView(typeof payload === 'string' ? JSON.parse(payload) : payload); }
  catch (_) {}
};
window.__qsyySodaImported = async function (ok) {
  toast(ok ? '已导入汽水登录文件，正在读取' : '这个目录里没有找到 Cookies 文件。可改选汽水数据目录，或继续扫码', ok ? 'ok' : 'err');
  await loadMe();
};

function decoratePlayingRow() {
  const current = state.queue[state.queueIndex];
  const sameCtx = state.queueSourceId === state.current?.id;
  document.querySelectorAll('.track').forEach(el => {
    el.classList.toggle('playing', Boolean(current) && sameCtx && el.dataset.id === current.id);
  });
  const eq = document.querySelector('.track.playing .eq');
  if (eq) eq.classList.toggle('paused', audio.paused);
}

function decorateCacheBadges(updateCount = true, changed) {
  for (const el of document.querySelectorAll('.track')) {
    const id = el.dataset.id;
    if (changed && !changed.has(id)) continue;
    const info = state.cacheStatus.get(id);
    const store = state.storeProgress.get(id);
    const storeComplete = Boolean(store?.complete);
    const local = el.dataset.local;
    // 完整缓存只由行尾的缓存环表示;标题旁只保留「试听」,因为缓存环表达不了它
    const preview = el.querySelector('.badge.preview');
    if (preview) {
      const storeFull = (storeComplete && !store?.preview) || local === 'full';
      const clientFull = Boolean(info?.ready && !info.isPreview);
      const isPreview = !storeFull && !clientFull && ((info?.ready && info.isPreview) || (storeComplete && store?.preview) || local === 'preview');
      preview.style.display = isPreview ? '' : 'none';
    }
    const ringDone = local === 'full' || (storeComplete && !store?.preview) || (info?.ready && !info.isPreview);
    const failed = !ringDone && failedCacheRings.has(id);
    setCacheRing(el, ringDone ? 1 : (store?.progress || 0), ringDone, !ringDone && !failed && busyCacheRings.has(id), failed);
    const cell = el.querySelector('.cell-cache');
    if (cell) cell.title = failed && store?.error ? store.error : store?.phase === 'running' ? transferLabel(store) : '缓存操作:清理 / 重加载';
  }
  if (updateCount) updateHeroSub();
}

// 进度圈:p∈[0,1]。done 满圈+对勾;busy 流动扫描(解析中);其余按真实比例
function setCacheRing(el, p, done, busy, failed) {
  const ring = el.querySelector('.ring');
  if (!ring) return;
  const C = 2 * Math.PI * 8.5;
  const isDone = Boolean(done);
  const isFailed = Boolean(failed) && !isDone;
  const isBusy = Boolean(busy) && !isDone && !isFailed;
  const pp = isDone ? 1 : Math.max(0, Math.min(1, p || 0));
  const fill = ring.querySelector('.ring-fill');
  ring.classList.toggle('busy', isBusy);
  ring.classList.toggle('failed', isFailed);
  ring.classList.toggle('done', isDone);
  if (!isBusy) {
    fill.style.strokeDasharray = String(C);
    fill.style.strokeDashoffset = String(C * (1 - (isFailed && pp === 0 ? 0.18 : pp)));
  } else {
    fill.style.strokeDasharray = '';
    fill.style.strokeDashoffset = '';
  }
}

// 自有缓存的实时进度:SSE 推流(250ms)+ 轮询兜底
// busy 只表示「还在排队或下载」。完成、失败、超时都必须离开这个集合，否则圈会一直转。
const busyCacheRings = new Set();
const failedCacheRings = new Set();
const busySince = new Map();
const CACHE_BUSY_GRACE_MS = 8000;

function markCacheBusy(id) {
  const key = String(id);
  if (!busyCacheRings.has(key)) busySince.set(key, Date.now());
  busyCacheRings.add(key);
  failedCacheRings.delete(key);
}

// ---------------------------------------------------------------- 行尾缓存环操作菜单(清理/重加载)
// position:fixed 贴 viewport 定位 + 高 z-index:避免早前 absolute 浮层被
// 同级行遮挡的层叠问题;点击外部/Esc 关闭。
let cacheMenuEl = null;
function closeCacheMenu() {
  cacheMenuEl?.remove();
  cacheMenuEl = null;
  document.removeEventListener('pointerdown', onCacheMenuOutside, true);
}
function onCacheMenuOutside(e) {
  if (cacheMenuEl && !cacheMenuEl.contains(e.target)) closeCacheMenu();
}
function openCacheMenu(track, anchor) {
  closeCacheMenu();
  const m = document.createElement('div');
  m.className = 'cache-menu';
  m.innerHTML = '<button class="cm-item">清理缓存</button><button class="cm-item">重加载缓存</button>';
  document.body.appendChild(m);
  const rect = anchor.getBoundingClientRect();
  const mw = m.offsetWidth, mh = m.offsetHeight;
  m.style.left = `${Math.max(8, Math.min(rect.right - mw, window.innerWidth - mw - 8))}px`;
  m.style.top = `${rect.bottom + 6 + mh > window.innerHeight ? rect.top - mh - 6 : rect.bottom + 6}px`;
  cacheMenuEl = m;
  const [clearBtn, reloadBtn] = m.querySelectorAll('.cm-item');
  clearBtn.onclick = () => { closeCacheMenu(); doClearTrackCache(track); };
  reloadBtn.onclick = () => { closeCacheMenu(); doReloadTrackCache(track); };
  setTimeout(() => document.addEventListener('pointerdown', onCacheMenuOutside, true), 0);
}

async function doClearTrackCache(track) {
  // 只清理 qsyy 自己的增量缓存;汽水客户端的缓存只读不动。
  // 正在看某个缓存库时,清的是这一库里的文件,并把它从同一张列表里拿掉。
  const viewing = state.current?.kind === 'store' ? state.current.storeName : '';
  const inLibrary = Boolean(viewing) && state.current.tracks.some(t => t.id === String(track.id));
  const store = state.storeProgress.get(track.id);
  // 未完成的在线下载也在 qsyy 自己的库里(.part)。以前只认 complete,
  // 失败的半截文件清不掉,下次播放还是用它。
  if (!store && !inLibrary) {
    toast(state.cacheStatus.get(track.id)?.ready
      ? '这首歌的缓存在汽水音乐客户端内,qsyy 对客户端文件只读,无法清理'
      : '这首歌还没有缓存', 'err');
    return;
  }
  const set = viewing || state.storeActive;
  if (!set) { toast('请先刷新缓存库', 'err'); return; }
  const label = set === '.transient' ? '临时缓存' : '缓存库「' + set + '」';
  if (!confirm(`从${label}移除「${track.name}」？下载目录中的文件会保留。`)) return;
  const result = await storeJson('/api/store/remove-track', { id: track.id, set }).catch(() => null);
  if (!result?.ok) { toast(result?.error || '清理失败', 'err'); return; }
  if (set === state.storeActive) {
    state.storeProgress.delete(track.id);
    state.cacheStatus.delete(track.id);
    busyCacheRings.delete(String(track.id));
    failedCacheRings.delete(String(track.id));
    busySince.delete(String(track.id));
  }
  if (state.queueContext === 'store:' + set) pruneLibraryQueue(result.removed);
  if (viewing && state.current?.storeName === viewing) {
    const id = String(track.id);
    state.current.tracks = state.current.tracks.filter(t => t.id !== id);
    state.current.count = state.current.tracks.length;
    state.storeTracks = state.current.tracks;
    if (state.current.order?.ids) state.current.order.ids = state.current.order.ids.filter(x => String(x) !== id);
    if (!state.current.tracks.length) {
      clearTrackRows();
      showEmptyStore();
      $('sentinel').textContent = '';
    } else rerenderRows();
    updateHeroSub();
    loadStores();
  } else requestCacheStatus([track.id]);
  decorateCacheBadges();
  toast(`已清理「${track.name}」的缓存`, 'ok');
}

async function doReloadTrackCache(track) {
  const set = state.storeActive;
  if (!set || set === '.transient' || (state.current?.storeName && state.current.storeName !== set)) {
    toast('请先将目标缓存库设为写入库', 'err');
    return;
  }
  if (state.storeProgress.get(track.id)?.complete || track.storeSrc) {
    if (!confirm(`先移除「${set}」中的「${track.name}」，再从网络重新缓存？如果下载失败，原副本将无法恢复。`)) return;
    // 重加载 = 先清旧副本再走在线通路拉新
    const result = await storeJson('/api/store/remove-track', { id: track.id, set, requireActive: true }).catch(() => null);
    if (!result?.ok) { toast(result?.error || '清理失败', 'err'); return; }
    state.storeProgress.delete(track.id);
  }
  const r = await storeJson('/api/store/cache', { id: track.id, set }).catch(() => null);
  if (r?.ok) {
    markCacheBusy(track.id);
    decorateCacheBadges();
    pollProgress();                 // SSE 断线时的轮询兜底;进度本身走 progress-stream
    toast(`正在重新缓存「${track.name}」…`);
  } else toast(r?.error || '缓存任务提交失败', 'err');
}
let progressTimer = null;

function applyProgress(all) {
  const seen = new Set();
  let changed = false;
  const running = [];
  for (const [id, st] of Object.entries(all || {})) {
    if (st.phase === 'running') running.push([id, st]);
    seen.add(id);
    const prev = state.storeProgress.get(id);
    const phase = st.phase || (st.complete ? 'done' : '');
    const next = { ...st, phase };
    if (next.complete || phase === 'done' || phase === 'failed' || next.progress > 0) {
      busyCacheRings.delete(id);
      busySince.delete(id);
    }
    if (phase === 'failed') failedCacheRings.add(id);
    else if (phase === 'done' || next.complete || phase === 'queued' || phase === 'running') failedCacheRings.delete(id);
    if ((phase === 'queued' || phase === 'running') && !(next.progress > 0) && !next.complete) {
      if (!busyCacheRings.has(id)) busySince.set(id, Date.now());
      busyCacheRings.add(id);
    }
    if (!prev || prev.speed !== next.speed || prev.attempt !== next.attempt || prev.complete !== next.complete || prev.preview !== next.preview || prev.phase !== next.phase || prev.error !== next.error
      || Math.abs((prev.progress || 0) - (next.progress || 0)) > 0.002) {
      state.storeProgress.set(id, next);
      changed = true;
    }
  }
  const now = Date.now();
  for (const [id, prev] of state.storeProgress) {
    if (prev.complete && !seen.has(id)) {
      state.storeProgress.delete(id);
      changed = true;
    }
  }
  for (const id of [...busyCacheRings]) {
    if (seen.has(id)) continue;
    if (state.storeProgress.get(id)?.complete || state.cacheStatus.get(id)?.ready) {
      busyCacheRings.delete(id);
      busySince.delete(id);
      failedCacheRings.delete(id);
      changed = true;
      continue;
    }
    if (now - (busySince.get(id) || now) < CACHE_BUSY_GRACE_MS) continue;
    busyCacheRings.delete(id);
    busySince.delete(id);
    failedCacheRings.add(id);
    const prev = state.storeProgress.get(id) || {};
    state.storeProgress.set(id, { ...prev, phase: 'failed', error: prev.error || '缓存没有完成' });
    changed = true;
  }
  const box = $('transfer-progress');
  box.classList.toggle('hidden', !running.length);
  box.innerHTML = running.map(([id, st]) => `<div class="transfer-line"><strong>缓存 · ${esc(st.name || id)}</strong><span>${esc(transferLabel(st))}</span></div>`).join('');
  if (changed) decorateCacheBadges();
}

function transferLabel(st) {
  return [st.attempt ? `重试 ${st.attempt}/2` : '', st.speed ? audioSize(st.speed) + '/s' : '',
    st.total ? `${Math.round(st.progress * 100)}%` : st.received ? audioSize(st.received) : '连接中'].filter(Boolean).join(' · ');
}

function startProgressStream() {
  try {
    const source = new EventSource('/api/progress-stream');
    source.onmessage = ev => {
      try { applyProgress(JSON.parse(ev.data).all); } catch (_) {}
      if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }
    };
    source.onerror = () => {
      source.close();
      setTimeout(() => { if (!progressTimer) pollProgress(); }, 2000);
    };
  } catch (_) { pollProgress(); }
}

async function pollProgress() {
  try {
    const r = await (await fetch('/api/progress')).json();
    applyProgress(r.all);
  } catch (_) {}
  clearInterval(progressTimer);
  progressTimer = setInterval(pollProgress, 4000);
}

let trackController;
let retryController;
let bufferingTimer;
let recoveredStream = false;
let streamPlaying = false;

function startCurrent(autoplay = true, position = 0) {
  const t = state.queue[state.queueIndex];
  if (!t) return;
  closeCoverExpander();
  seekControls.reset();
  trackController?.abort();
  retryController?.abort();
  stopBuffering();
  recoveredStream = false;
  streamPlaying = false;
  trackController = new AbortController();
  const { signal } = trackController;
  refreshTrackEffects(signal);
  resetTrackLyrics(t);
  for (const id of ['p-buffer', 'np-buffer']) if ($(id)) $(id).style.width = '0%';
  persistQueue();
  decoratePlayingRow();
  $('p-title').textContent = t.name;
  if ($('preferences').open) updateDownloadSong();
  $('p-artist').textContent = t.artists.join(' / ');
  const pCover = $('p-cover');
  pCover.classList.remove('loaded');
  pCover.src = trackCoverUrl(t, 140) || recordIcon;
  applyCoverGlow(trackCoverUrl(t, 96));
  updateQueueView(true);
  updateMediaSession(t);
  if (!$('lyrics-panel').classList.contains('hidden') || ls.get('lyrics-open', false) || deskLyricsOn) loadLyrics(t);
  savePosition(position);
  nowPlayingLyricsTrack = '';
  // 库限定流(?set=):本地 m4a 直取,免登录免在线解析
  audio.loop = state.repeat === 'one';
  audio.src = nextAudio.take(t);
  audio.currentTime = position;
  if (npOpen) syncNowPlaying();
  else paintPlaybackTime(position, t.duration / 1000);
  pushNowPlaying(true, position);
  updateHeroPlayback();
  if (autoplay) playCurrent();
}

function reloadAudio(track, position) {
  streamPlaying = false;
  nextAudio.release();
  audio.src = streamUrl(track);
  if (Number.isFinite(position) && position > 0) audio.currentTime = position;
}

async function playCurrent() {
  const t = state.queue[state.queueIndex];
  if (!t) return;
  retryController?.abort();
  retryController = new AbortController();
  const { signal } = retryController;
  if (audio.error) reloadAudio(t, audio.currentTime);
  try {
    await audio.play();
    return;
  } catch (err) {
    if (signal.aborted || err.name === 'AbortError') return;
    if (err.name === 'NotAllowedError') {
      $('p-title').textContent = `${t.name} — 点 ▶ 开始`;
      return;
    }
  }
  if (audio.src.startsWith('blob:')) {
    reloadAudio(t, audio.currentTime);
    try { await audio.play(); return; }
    catch (error) { if (signal.aborted || error.name === 'AbortError') return; }
  }
  if (t.storeSrc) {
    toast('本地音频无法播放，请检查文件是否完整或重新导入', 'err');
    return;
  }
  try {
    await new Promise(resolve => setTimeout(resolve, 800));
    if (signal.aborted) return;
    const response = await fetch(`/api/stream/${t.id}`, { headers: { range: 'bytes=0-1' }, signal });
    response.body?.cancel().catch(() => {});
    if (signal.aborted) return;
    if (response.ok) {
      reloadAudio(t, audio.currentTime);
      await audio.play();
      return;
    }
  } catch (err) {
    if (signal.aborted || err.name === 'AbortError') return;
  }
  if (state.onlineAvailable) {
    const probe = await api(`/api/online/${t.id}`, { signal }).catch(() => null);
    if (signal.aborted) return;
    if (probe?.ok === false && probe.error === 'unavailable') {
      $('p-title').textContent = `${t.name}（暂无在线资源）`;
      toast(`「${t.name}」暂时无法在线播放`, 'err');
      return;
    }
    $('p-title').textContent = `${t.name}（在线播放失败）`;
    toast(`「${t.name}」在线播放失败，尝试读取客户端缓存`, 'err');
    primeInClient(t, signal);
  } else {
    $('p-title').textContent = `${t.name}（未缓存）`;
    toast('这首歌还没有本地缓存，请先在汽水音乐里播放一次', 'err');
  }
}

function pauseCurrent() {
  streamPlaying = false;
  retryController?.abort();
  stopBuffering();
  audio.pause();
}

function playNextIndex(step) {
  if (!state.queue.length) return;
  if (!advanceQueue(step)) {
    if (step > 0 && state.queueContext === 'recommend') {
      const queue = state.queue;
      const mode = state.queueFeedMode || '';
      const signal = retryController?.signal;
      const search = new URLSearchParams({ feedType: 1, mode, fresh: '1' });
      api(`/api/feed?${search}`).then(data => {
        if (state.queue !== queue || signal?.aborted) return;
        if (!data.items?.length) { pauseCurrent(); return; }
        setQueue(data.items, 0, 'recommend', mode);
      }).catch(() => {
        if (state.queue === queue && !signal?.aborted) {
          pauseCurrent();
          toast('推荐暂时无法续播，请稍后重试', 'err');
        }
      });
    } else pauseCurrent();
    return;
  }
  startCurrent();
}

audio.onended = () => {
  if (!audio.ended) return;
  pushNowPlaying(true);
  if (state.repeat === 'one') { audio.currentTime = 0; playCurrent(); return; }
  playNextIndex(1);
};

audio.onerror = () => {
  stopBuffering();
  const current = state.queue[state.queueIndex];
  if (!streamPlaying || !current || !audio.error || retryController?.signal.aborted) return;
  streamPlaying = false;
  if (!recoveredStream && (audio.error.code === 2 || audio.src.startsWith('blob:'))) {
    recoveredStream = true;
    const position = audio.currentTime;
    $('p-title').textContent = current.name + ' · 重新连接…';
    reloadAudio(current, position);
    playCurrent();
    return;
  }
  $('p-title').textContent = current.name + ' · 播放中断';
  toast(audio.error.code === 3 ? '音频解码失败，请检查文件或切换来源' : '播放中断，点击播放可重试', 'err');
};

function stopBuffering() {
  clearTimeout(bufferingTimer);
  $('p-play').removeAttribute('aria-busy');
  $('np-play').removeAttribute('aria-busy');
}

audio.onwaiting = () => {
  stopBuffering();
  const current = state.queue[state.queueIndex];
  bufferingTimer = setTimeout(() => {
    if (!current || audio.paused || audio.readyState >= 3 || current !== state.queue[state.queueIndex]) return;
    $('p-play').setAttribute('aria-busy', 'true');
    $('np-play').setAttribute('aria-busy', 'true');
    $('p-title').textContent = current.name + ' · 缓冲中…';
  }, 1500);
};

audio.onplaying = () => {
  if (audio.paused) return;
  streamPlaying = true;
  stopBuffering();
  const current = state.queue[state.queueIndex];
  if (current) $('p-title').textContent = current.name;
  syncPlayButtons();
  decoratePlayingRow();
  updateHeroPlayback();
  const t = state.queue[state.queueIndex];
  document.title = t ? `▶ ${t.name} · qsyy` : 'qsyy';
  prefetchNext();
  startEqLoop();
  startLyricsLoop();
  pushNowPlaying(true);
};
function savePlaybackPosition() {
  if (audio.readyState >= 1) savePosition(audio.ended ? 0 : audio.currentTime);
}
window.addEventListener('pagehide', savePlaybackPosition);
audio.addEventListener('seeked', savePlaybackPosition);
audio.onpause = () => {
  stopBuffering();
  savePlaybackPosition();
  $('p-title').textContent = $('p-title').textContent.replace(/( — 点 ▶ 开始| · 缓冲中…)$/, '');
  syncPlayButtons();
  decoratePlayingRow();
  updateHeroPlayback();
  stopEqLoop();
  pushNowPlaying(true);
};
audio.ontimeupdate = () => {
  highlightLyric();
  if (!Number.isFinite(audio.duration) || seekControls.position !== null) return;
  paintPlaybackTime(audio.currentTime, audio.duration);
  const track = state.queue[state.queueIndex];
  if (track && Math.floor(audio.currentTime) % 5 === 0) {
    savePlaybackPosition();
  }
  if (track) pushNowPlaying();
};
audio.onprogress = () => {
  try {
    if (audio.buffered.length && audio.duration) {
      const width = `${(audio.buffered.end(audio.buffered.length - 1) / audio.duration * 100).toFixed(1)}%`;
      if ($('p-buffer')) $('p-buffer').style.width = width;
      if ($('np-buffer')) $('np-buffer').style.width = width;
    }
  } catch (_) {}
};
audio.addEventListener('seeked', () => { highlightLyric(true); pushNowPlaying(true); });
// ------------------------------------------------------------------ seekbar (custom, draggable)
// 播放栏与全屏页各有一条进度条，共用同一套拖拽逻辑；seeking 在拖动期间
// 抑制 ontimeupdate 回写，避免手指和播放进度打架。
const seekControls = createSeekControls(audio, time => {
  paintPlaybackTime(time, audio.duration);
  highlightLyric(true);
  pushDeskClock();
});
const setSeekUI = seekControls.bind($('p-seekbar'), $('p-fill'), $('p-thumb'));
const setNpSeekUI = seekControls.bind($('np-seek'), $('np-fill'), $('np-thumb'));
audio.addEventListener('durationchange', () => {
  if (seekControls.position === null) paintPlaybackTime(audio.currentTime, audio.duration || state.queue[state.queueIndex]?.duration / 1000);
});
$('p-vol').value = String(Math.round(state.volume * 100));
audio.volume = state.volume;
$('p-vol').style.setProperty('--fill', `${Math.round(state.volume * 100)}%`);
setVolIcon();
$('p-vol').oninput = e => setPlayerVolume(e.target.value / 100);
$('p-vol-icon').onclick = () => setPlayerVolume(state.volume > 0 ? 0 : ls.get('unmuted-volume', 0.9));

if ($('p-play')) $('p-play').onclick = () => { ensureGraph(); if (!audio.src) { playAllTracks(state.shuffle); return; } audio.paused ? playCurrent() : pauseCurrent(); };
if ($('p-prev')) $('p-prev').onclick = () => { ensureGraph(); playNextIndex(-1); };
if ($('p-next')) $('p-next').onclick = () => { ensureGraph(); playNextIndex(1); };

// 播放栏封面:常驻淡入(src 每次切歌都换,once 不够)。点封面打开全屏播放页
if ($('p-cover')) {
  armImg($('p-cover'));
  $('p-cover').addEventListener('load', () => $('p-cover').classList.add('loaded'));
}
$('open-player').onclick = openNowPlaying;
const coverExpander = $('cover-expander');
function openCoverExpander() {
  const t = state.queue[state.queueIndex];
  const src = trackCoverUrl(t, 900);
  if (!src) return;
  $('ce-art').src = src;
  $('ce-title').textContent = t.name;
  $('ce-artist').textContent = t.artists.join(' / ');
  coverExpander.inert = false;
  coverExpander.setAttribute('aria-hidden', 'false');
  coverExpander.classList.add('open');
  $('ce-close').focus();
  npEl.inert = true;
}
function closeCoverExpander() {
  if (!coverExpander.classList.contains('open')) return;
  npEl.inert = false;
  $('np-open-cover').focus();
  coverExpander.classList.remove('open');
  coverExpander.inert = true;
  coverExpander.setAttribute('aria-hidden', 'true');
}
if ($('ce-close')) $('ce-close').onclick = closeCoverExpander;
if (coverExpander) coverExpander.addEventListener('click', e => { if (e.target === coverExpander) closeCoverExpander(); });

const REPEAT_SVG = '<svg class="ic" viewBox="0 0 24 24"><path d="M4 12V9a3 3 0 0 1 3-3h13m0 0l-3-3m3 3l-3 3M20 12v3a3 3 0 0 1-3 3H4m0 0l3 3m-3-3l3-3"/></svg>';
function updateModeButtons() {
  for (const id of ['p-shuffle', 'np-shuffle']) {
    const button = $(id);
    button?.classList.toggle('active', state.shuffle);
    button?.setAttribute('aria-pressed', String(state.shuffle));
  }
  for (const id of ['p-repeat', 'np-repeat']) {
    const el = $(id);
    if (!el) continue;
    el.classList.toggle('active', state.repeat !== 'off');
    el.title = ({ off: '循环关闭', one: '单曲循环', all: '列表循环' })[state.repeat] + '（R）';
    el.innerHTML = state.repeat === 'one' ? ICONS.repeatOne : REPEAT_SVG;
  }
}
if ($('p-shuffle')) $('p-shuffle').onclick = () => { toggleShuffle(!state.shuffle); toast(state.shuffle ? '随机播放开' : '随机播放关'); };
if ($('p-repeat')) $('p-repeat').onclick = () => {
  state.repeat = state.repeat === 'off' ? 'all' : state.repeat === 'all' ? 'one' : 'off';
  ls.set('repeat', state.repeat); updateModeButtons(); prefetchNext(); pushNowPlaying(true);
  toast(state.repeat === 'off' ? '循环关' : state.repeat === 'all' ? '列表循环' : '单曲循环');
};

// ------------------------------------------------------------------ remote control (OBS overlay)
// The overlay page is a separate browser context, so its transport buttons
// write POST /api/player/control and this page executes them. Polling is
// enough (sub-second latency, no extra SSE connection); commands expire after
// 15 s server-side so a reloaded tab never replays stale presses.
function setPlayerVolume(value) {
  cancelSleepFade();
  const next = Math.max(0, Math.min(1, Number(value) || 0));
  if (!next && state.volume > 0) ls.set('unmuted-volume', state.volume);
  state.volume = next;
  audio.volume = state.volume;
  ls.set('volume', state.volume);
  if ($('p-vol')) {
    $('p-vol').value = String(Math.round(state.volume * 100));
    $('p-vol').style.setProperty('--fill', `${Math.round(state.volume * 100)}%`);
  }
  setVolIcon();
  pushNowPlaying(true);
}

function applyPlayerCommand(command) {
  const action = command?.action;
  const value = command?.value;
  if (action === 'toggle' || action === 'play' || action === 'pause') {
    ensureGraph();
    if (!audio.src) {
      if (action !== 'pause') playAllTracks(state.shuffle);
      return;
    }
    if (action === 'play' || (action === 'toggle' && audio.paused)) playCurrent();
    else pauseCurrent();
    return;
  }
  if (action === 'next') { ensureGraph(); playNextIndex(1); return; }
  if (action === 'prev') { ensureGraph(); playNextIndex(-1); return; }
  if (action === 'seek') {
    const seconds = Number(value);
    if (Number.isFinite(seconds) && Number.isFinite(audio.duration) && audio.duration > 0) {
      audio.currentTime = Math.max(0, Math.min(audio.duration, seconds));
      pushNowPlaying(true);
    }
    return;
  }
  if (action === 'volume') { setPlayerVolume(value); return; }
  if (action === 'shuffle') {
    toggleShuffle(Boolean(value));
    return;
  }
  if (action === 'repeat') {
    if (value !== 'off' && value !== 'all' && value !== 'one') return;
    state.repeat = value;
    ls.set('repeat', state.repeat);
    updateModeButtons();
    prefetchNext();
    pushNowPlaying(true);
    return;
  }
  if (action === 'jump') {
    const index = Number(value);
    if (Number.isInteger(index) && index >= 0 && index < state.queue.length) {
      state.queueIndex = index;
      startCurrent();
    }
  }
}

let playerCommandSeq = null;
let playerCommandApplied = 0;
let playerControlStream = null;
let playerCommandBusy = false;

function applyPlayerCommands(commands) {
  for (const command of Array.isArray(commands) ? commands : []) {
    const seq = Number(command?.seq);
    if (!Number.isFinite(seq) || seq <= playerCommandApplied) continue;
    playerCommandApplied = seq;
    applyPlayerCommand(command);
  }
}

// SSE keeps controls responsive while the player tab is in the background
// (background tabs throttle setInterval). The plain poll below is the
// fallback and also covers commands sent while the stream is reconnecting;
// both share playerCommandApplied so a command is never executed twice.
function startPlayerControlStream() {
  if (typeof EventSource !== 'function' || playerControlStream) return;
  try {
    playerControlStream = new EventSource('/api/player/control/stream');
    playerControlStream.onmessage = event => {
      try {
        const data = JSON.parse(event.data);
        const seq = Number(data.seq) || 0;
        if (playerCommandSeq === null) playerCommandSeq = seq;
        else playerCommandSeq = Math.max(playerCommandSeq, seq);
        applyPlayerCommands(data.commands);
      } catch (_) {}
    };
    playerControlStream.onerror = () => {
      // EventSource reconnects on its own; polling continues meanwhile. If it
      // gives up entirely, retry on a slow timer so background tabs recover.
      if (playerControlStream?.readyState === EventSource.CLOSED) {
        playerControlStream = null;
        setTimeout(startPlayerControlStream, 5000);
      }
    };
  } catch (_) { playerControlStream = null; }
}

async function pollPlayerCommands() {
  if (playerCommandBusy) return;
  playerCommandBusy = true;
  try {
    const query = playerCommandSeq === null ? '' : `?since=${playerCommandSeq}`;
    const response = await fetch(`/api/player/control${query}`, { cache: 'no-store' });
    if (!response.ok) return;
    const data = await response.json();
    const seq = Number(data.seq) || 0;
    if (playerCommandSeq === null) { playerCommandSeq = seq; return; }
    playerCommandSeq = Math.max(playerCommandSeq, seq);
    applyPlayerCommands(data.commands);
  } catch (_) {}
  finally { playerCommandBusy = false; }
}
startPlayerControlStream();
setInterval(pollPlayerCommands, 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { startPlayerControlStream(); pollPlayerCommands(); } });
pollPlayerCommands();

// ------------------------------------------------------------------ MediaSession (system media keys / Now Playing)

function updateMediaSession(t) {
  if (!('mediaSession' in navigator)) return;
  try {
    const art = trackCoverUrl(t, 512);
    const artwork = art ? [{ src: location.origin + art, sizes: '512x512', type: 'image/jpeg' }] : [];
    navigator.mediaSession.metadata = new MediaMetadata({
      title: t.name, artist: t.artists.join(' / '), album: t.album || '', artwork,
    });
    navigator.mediaSession.setActionHandler('play', () => { ensureGraph(); playCurrent(); });
    navigator.mediaSession.setActionHandler('pause', pauseCurrent);
    navigator.mediaSession.setActionHandler('previoustrack', () => playNextIndex(-1));
    navigator.mediaSession.setActionHandler('nexttrack', () => playNextIndex(1));
    navigator.mediaSession.setActionHandler('seekto', d => { if (d.seekTime != null && audio.duration) audio.currentTime = d.seekTime; });
  } catch (_) {}
}

// ------------------------------------------------------------------ now playing (full screen)
// 全屏播放页复用播放栏的状态与歌词面板：打开时把 #lyrics-panel 移进来，
// 关闭时放回原位，避免维护第二套歌词 DOM 和高亮循环。
const npEl = $('np');
const npHost = $('np-lyrics-host');
let npOpen = false;
let npLyricsWasOpen = false;

function syncPlayButtons() {
  for (const id of ['p-play', 'np-play']) {
    $(id).innerHTML = audio.paused ? ICONS.play : ICONS.pause;
    $(id).title = (audio.paused ? '播放' : '暂停') + '（空格）';
  }
  document.querySelector('.np-kicker').textContent = audio.paused ? '已暂停' : '正在播放';
}

function paintPlaybackTime(position, duration) {
  if (!Number.isFinite(duration)) duration = 0;
  setSeekUI(position, duration);
  $('p-cur').textContent = fmtTime(position * 1000);
  $('p-dur').textContent = fmtTime(duration * 1000);
  if (npOpen) {
    setNpSeekUI(position, duration);
    $('np-cur').textContent = $('p-cur').textContent;
    $('np-dur').textContent = $('p-dur').textContent;
  }
}

function syncNowPlaying() {
  const t = state.queue[state.queueIndex];
  if (!t) return;
  const cover = trackCoverUrl(t, 640);
  $('np-open-cover').disabled = !cover;
  const art = $('np-cover');
  if (art && art.dataset.src !== cover) { art.dataset.src = cover; art.src = cover || recordIcon; }
  const bg = $('np-bg');
  if (bg && bg.dataset.src !== cover) {
    bg.dataset.src = cover;
    bg.classList.remove('loaded');
    bg.style.backgroundImage = cover ? `url("${cover}")` : '';
    requestAnimationFrame(() => bg.classList.add('loaded'));
  }
  $('np-title').textContent = t.name;
  $('np-artist').textContent = t.artists.join(' / ');
  syncPlayButtons();
  updateModeButtons();
  paintPlaybackTime(audio.currentTime, audio.duration || t.duration / 1000);
}

function setPlayerOverlay(open) {
  npOpen = open;
  npEl.inert = !open;
  npEl.classList.toggle('open', open);
  for (const el of document.querySelectorAll('.main, .mobile-nav, .player')) el.inert = open;
  $('sidebar').inert = open || matchMedia('(max-width: 720px)').matches;
  npEl.setAttribute('aria-hidden', String(!open));
  $(open ? 'np-close' : 'open-player').focus({ preventScroll: true });
}

function openNowPlaying() {
  if (!npEl || npOpen) return;
  if (!state.queue[state.queueIndex]) { toast('先播放一首歌', 'err'); return; }
  const panel = $('lyrics-panel');
  npLyricsWasOpen = !panel.classList.contains('hidden');
  closePanel($('queue-panel'));
  closePanel($('downloads-panel'));
  // 歌词面板移入全屏页；高亮循环与测量都基于面板自身，无需改动
  panel.classList.remove('hidden', 'closing');
  panel.classList.add('np-embedded');
  npHost.appendChild(panel);
  setPlayerOverlay(true);
  syncNowPlaying();
  const t = state.queue[state.queueIndex];
  if (lyricsState.trackId !== t.id || !lyricsState.lines.length) loadLyrics(t);
  else { lyricsState.measured = false; highlightLyric(true); startLyricsLoop(); }
}

function closeNowPlaying() {
  if (!npOpen) return;
  closeCoverExpander();
  setPlayerOverlay(false);
  const panel = $('lyrics-panel');
  panel.classList.remove('np-embedded');
  $('app').insertBefore(panel, $('export-modal'));
  if (npLyricsWasOpen) {
    panel.classList.remove('hidden');
    lyricsState.measured = false;
    highlightLyric(true);
    startLyricsLoop();
  } else {
    closeLyricMatch();
    stopLyricsLoop();
    panel.classList.add('hidden');
  }
  syncSideButtons();
}

if (npEl) {
  $('np-close').onclick = closeNowPlaying;
  $('np-open-cover').onclick = openCoverExpander;
  $('np-cover').onclick = openCoverExpander;
  $('np-play').onclick = () => $('p-play').click();
  $('np-prev').onclick = () => $('p-prev').click();
  $('np-next').onclick = () => $('p-next').click();
  $('np-shuffle').onclick = () => $('p-shuffle').click();
  $('np-repeat').onclick = () => $('p-repeat').click();
}

// ------------------------------------------------------------------ queue panel

let queueWindow;
function queueRow(t, i) {
  const el = document.createElement('div');
  el.className = 'q-item';
  el.dataset.i = i;
  const cover = trackCoverUrl(t, 72);
  el.innerHTML = `
    <div class="q-idx">${i + 1}</div>
    <span class="q-cover">${ICONS.note}${cover ? `<img loading="lazy" src="${esc(cover)}" alt="">` : ''}</span>
    <button class="q-play" type="button" title="播放「${esc(t.name)}」">
      <span class="q-name">${esc(t.name)}${t.vip ? '<span class="badge vip">VIP</span>' : ''}${qualityBadges(t.qualities)}</span>
      <span class="q-artist">${esc(t.artists.join(' / '))}</span>
    </button>
    <div class="q-actions">
      <button type="button" data-edit="next" title="下一首播放" aria-label="下一首播放「${esc(t.name)}」"><svg class="ic" viewBox="0 0 24 24"><path d="M3 5h15M3 10h10M3 15h6m5-1 6 3-6 3z"/></svg></button>
      <button type="button" data-edit="remove" title="从队列移除" aria-label="从队列移除「${esc(t.name)}」"><svg class="ic" viewBox="0 0 24 24"><path d="m6 6 12 12M6 18 18 6"/></svg></button>
    </div>`;
  el.onclick = event => {
    const action = event.target.closest('[data-edit]');
    if (action) { editQueue(i, action.dataset.edit); return; }
    ensureGraph();
    if (state.queueIndex === i) {
      if (audio.paused) playCurrent();
      return;
    }
    state.queueIndex = i;
    startCurrent();
  };
  const img = el.querySelector('img');
  if (img) {
    img.onerror = () => img.remove();
    armImg(img);
  }
  return el;
}

function updateQueueView(focus) {
  const size = state.queue.length;
  const count = size ? `${state.queueIndex + 1}/${size}` : '';
  $('p-queue-count').textContent = count;
  $('p-queue-btn').title = count ? `播放队列 ${count}（Q）` : '播放队列（Q）';
  $('p-queue-btn').setAttribute('aria-label', $('p-queue-btn').title);
  renderQueuePanel(focus);
}

function renderQueuePanel(focus = true) {
  if ($('queue-panel').classList.contains('hidden')) return;
  const host = $('queue-rows');
  $('queue-total').textContent = `${state.queue.length} 首`;
  $('queue-locate').disabled = !state.queue.length;
  queueWindow ??= windowedList(host, $('queue-list'), queueRow, () => {
    for (const row of host.children) {
      const i = Number(row.dataset.i);
      row.classList.toggle('current', i === state.queueIndex);
      row.querySelector('.q-play').setAttribute('aria-current', String(i === state.queueIndex));
      row.querySelector('[data-edit="next"]').disabled = i === state.queueIndex + 1;
    }
  });
  queueWindow.show(state.queue, focus ? state.queueIndex : -1);
  if (!state.queue.length) host.innerHTML = '<div class="empty">播放一首歌后，队列会显示在这里</div>';
}

$('queue-locate').onclick = () => renderQueuePanel(true);
// 面板开关与侧栏按钮高亮同步(closing 视为已关)
function syncSideButtons() {
  const open = id => { const el = $(id); return Boolean(el) && !el.classList.contains('hidden') && !el.classList.contains('closing'); };
  for (const name of ['queue', 'downloads', 'lyrics']) {
    const button = $('p-' + name + '-btn');
    const expanded = open(name + '-panel');
    button.classList.toggle('on', expanded);
    button.setAttribute('aria-expanded', String(expanded));
  }
}
// panel helpers: fade out before hiding so closing isn't abrupt
function closePanel(el) {
  if (!el || el.classList.contains('hidden')) return;
  if (el.id === 'lyrics-panel') closeLyricMatch();
  el.classList.add('closing');
  // 只有仍在 closing 状态才落 hidden:若期间被重新打开(remove closing),不抢关
  setTimeout(() => {
    if (!el.classList.contains('closing')) return;
    el.classList.add('hidden');
    el.classList.remove('closing');
    if (el.id === 'queue-panel') queueWindow?.clear();
  }, 190);
  syncSideButtons();
}

if ($('p-queue-btn')) $('p-queue-btn').onclick = () => {
  if (npOpen) closeNowPlaying();
  const panel = $('queue-panel');
  // 再点一次同一按钮 = 关闭(toggle)
  if (!panel.classList.contains('hidden') && !panel.classList.contains('closing')) { closePanel(panel); return; }
  panel.classList.remove('hidden', 'closing');
  closePanel($('downloads-panel'));
  closePanel($('lyrics-panel'));
  renderQueuePanel();
  syncSideButtons();
};
if ($('close-queue')) $('close-queue').onclick = () => closePanel($('queue-panel'));

// ------------------------------------------------------------------ lyrics

// v2 payload: { lines: [{ ms, dur, text, cn?, words?: [{ t, d, w }] }] } — the
// per-word timings drive the karaoke highlight. v1 (lrc string only) still
// renders, just without word-level progress.
const LYRIC_HOLD_MS = 2400;     // pause auto-follow after the user scrolls
const LYRIC_OFFSET_KEY = 'lyricOffsets';
const LYRIC_OFFSET_STEP = 100;
const LYRIC_OFFSET_MAX = 10000;
const lyricsState = {
  trackId: '', lines: [], activeIdx: -1, requestSeq: 0,
  visible: { ...ls.get('lyric-layers', {}) },
  rows: [], wordSpans: [], centers: [], measured: false,
  raf: 0, lastScroll: -1, holdUntil: 0,
  offset: 0,                 // ms; positive delays the lyric clock
};

function readLyricOffset(trackId) {
  const stored = ls.get(LYRIC_OFFSET_KEY, {});
  const map = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  const value = Number(map[String(trackId)]);
  return Number.isFinite(value) ? value : 0;
}

function writeLyricOffset(trackId, value) {
  const id = String(trackId || '');
  if (!id) return;
  const stored = ls.get(LYRIC_OFFSET_KEY, {});
  const map = stored && typeof stored === 'object' && !Array.isArray(stored) ? { ...stored } : {};
  if (value) map[id] = value;
  else delete map[id];
  const keys = Object.keys(map);
  if (keys.length > 1000) for (const key of keys.slice(0, keys.length - 1000)) delete map[key];
  ls.set(LYRIC_OFFSET_KEY, map);
}

function updateLyricOffsetUI() {
  const label = $('lyric-offset-label');
  if (!label) return;
  const ms = lyricsState.offset;
  label.textContent = `${ms > 0 ? '+' : ''}${(ms / 1000).toFixed(2)}s`;
  label.title = ms ? `歌词${ms > 0 ? '延后' : '提前'} ${Math.abs(ms / 1000).toFixed(2)} 秒` : '歌词与音频同步';
}

function setLyricOffset(value, { save = true, announce = false } = {}) {
  const next = Math.max(-LYRIC_OFFSET_MAX, Math.min(LYRIC_OFFSET_MAX, Math.round(Number(value) || 0)));
  if (next === lyricsState.offset) return;
  lyricsState.offset = next;
  if (save) writeLyricOffset(lyricsState.trackId, next);
  updateLyricOffsetUI();
  highlightLyric(true);
  pushDeskClock();
  // Force the next snapshot to carry the new offset, not just the progress.
  nowPlayingLyricsTrack = '';
  pushNowPlaying(true);
  if (announce) toast(next ? `歌词偏移 ${next > 0 ? '+' : ''}${(next / 1000).toFixed(2)} 秒` : '歌词偏移已重置', 'ok');
}

function refreshLyricLayers() {
  const lines = lyricsState.lines;
  document.querySelector('.lyrics-tools').classList.toggle('hidden', !lines.length);
  for (const btn of document.querySelectorAll('.lyric-layers button')) {
    const key = btn.dataset.layer;
    const on = lyricsState.visible[key] !== false;
    btn.classList.toggle('hidden', !lines.some(line => key === 'bg' ? line.bg?.text : line[key]));
    btn.setAttribute('aria-pressed', String(on));
    $('lyrics-lines').classList.toggle('no-' + key, !on);
  }
}

for (const btn of document.querySelectorAll('.lyric-layers button')) {
  btn.onclick = () => {
    const key = btn.dataset.layer;
    lyricsState.visible[key] = lyricsState.visible[key] === false;
    ls.set('lyric-layers', lyricsState.visible);
    refreshLyricLayers();
    lyricsState.measured = false;
    highlightLyric(true);
    pushDeskLyrics('ready');
  };
}

function lyricTime() {
  return lyricSync.time(seekControls.position ?? audio.currentTime, lyricsState.offset);
}

function renderLyrics(message = '这首歌暂时没有歌词', retry = false) {
  $('lyric-retry').classList.toggle('hidden', !retry);
  refreshLyricLayers();
  const wrap = $('lyrics-lines');
  const empty = $('lyrics-empty');
  stopLyricsLoop();
  lyricsState.rows = [];
  lyricsState.wordSpans = [];
  lyricsState.centers = [];
  lyricsState.measured = false;
  lyricsState.activeIdx = -1;
  $('lyric-follow').classList.add('hidden');
  lyricsState.holdUntil = 0;
  if (!lyricsState.lines.length) {
    wrap.innerHTML = '';
    empty.textContent = message;
    empty.classList.remove('hidden');
    return;
  }
  empty.classList.add('hidden');
  // no spacer elements: the flex `gap` would offset them, so the half-viewport
  // headroom is applied as padding once the row heights are known
  wrap.style.paddingTop = '0px';
  wrap.style.paddingBottom = '0px';
  wrap.innerHTML = lyricsState.lines.map((l, i) => {
    const words = l.words?.length
      ? l.words.map(w => `<span class="lw">${esc(w.w)}</span>`).join('')
      : '';
    const main = words
      ? `<div class="lyric-line">${words}</div>`
      : `<div class="lyric-line plain">${esc(l.text)}</div>`;
    const tn = l.cn ? `<div class="lyric-line tn plain">${esc(l.cn)}</div>` : '';
    // TTML 罗马音(x-roman):主行下方小字,不参与逐字高亮
    const roman = l.roman ? `<div class="lyric-line roman plain">${esc(l.roman)}</div>` : '';
    // TTML 背景人声(x-bg):小字弱化显示,不参与逐字高亮
    const bg = l.bg?.text ? `<div class="lyric-line bg plain">${esc(l.bg.text)}</div>` : '';
    const chorus = l.chorus ? ' chorus' : '';
    return `<div class="lyric-row${chorus}" data-i="${i}" data-ms="${l.ms}">${main}${roman}${bg}${tn}</div>`;
  }).join('');
  lyricsState.rows = [...wrap.querySelectorAll('.lyric-row')];
  lyricsState.wordSpans = lyricsState.rows.map(r => [...r.querySelectorAll('.lw')]);
  const body = $('lyrics-body');
  body.scrollTop = 0;
  lyricsState.lastScroll = 0;
  lyricsState.holdUntil = 0;
  lyricsState.rows.forEach((el, index) => {
    el.onclick = event => {
      if (!audio.duration) return;
      const line = lyricsState.lines[index];
      const word = line.words?.[lyricsState.wordSpans[index].indexOf(event.target)];
      audio.currentTime = lyricSync.seek(word?.t ?? line.ms, lyricsState.offset, audio.duration);
      if (audio.paused) playCurrent();
      highlightLyric(true);
    };
  });
  highlightLyric(true);
  startLyricsLoop();
}

// Two passes: size the half-viewport padding from the row heights (padding, not
// spacer elements — the flex `gap` would shove spacers off-centre), then read
// back each row's centre within the scroll content.
function measureLyrics() {
  const body = $('lyrics-body');
  const wrap = $('lyrics-lines');
  lyricsState.measured = false;
  if (!body?.clientHeight || !lyricsState.rows.length) return false;
  const half = body.clientHeight / 2;
  const first = lyricsState.rows[0];
  const last = lyricsState.rows[lyricsState.rows.length - 1];
  wrap.style.paddingTop = `${Math.max(0, half - first.offsetHeight / 2)}px`;
  wrap.style.paddingBottom = `${Math.max(0, half - last.offsetHeight / 2)}px`;
  const base = wrap.offsetTop;
  lyricsState.centers = lyricsState.rows.map(r => r.offsetTop - base + r.offsetHeight / 2);
  lyricsState.measured = true;
  return true;
}

function paintWord(span, value) {
  if (span.progress === value) return;
  span.progress = value;
  span.style.setProperty('--p', `${value * 100}%`);
}

function activateRow(idx) {
  const prev = lyricsState.activeIdx;
  if (prev >= 0) {
    const spans = lyricsState.wordSpans[prev];
    if (spans) for (const s of spans) paintWord(s, 0);
  }
  for (let i = prev - 1; i <= prev + 1; i++) lyricsState.rows[i]?.classList.remove('active', 'near');
  lyricsState.activeIdx = idx;
  // 前奏/未开播时没有当前行：把第一行作为「即将唱到」清晰显示，避免整屏都是虚化的
  if (idx < 0) { lyricsState.rows[0]?.classList.add('near'); return; }
  if (lyricsState.rows[idx]) lyricsState.rows[idx].classList.add('active');
  if (lyricsState.rows[idx - 1]) lyricsState.rows[idx - 1].classList.add('near');
  if (lyricsState.rows[idx + 1]) lyricsState.rows[idx + 1].classList.add('near');
}

function paintWords(idx, nowMs) {
  const words = lyricsState.lines[idx]?.words;
  const spans = lyricsState.wordSpans[idx];
  if (!words || !spans) return;
  for (let i = 0; i < spans.length; i += 1) {
    const w = words[i];
    if (!w) break;
    paintWord(spans[i], lyricSync.progress(w, nowMs));
  }
}

function jumpToLyrics() {
  const body = $('lyrics-body');
  if (!lyricsState.measured) return;
  $('lyric-follow').classList.add('hidden');
  const center = lyricsState.centers[lyricsState.activeIdx] || 0;
  body.scrollTop = Math.max(0, center - body.clientHeight / 2);
  lyricsState.lastScroll = body.scrollTop;
  lyricsState.holdUntil = 0;
}

$('lyric-follow').onclick = () => highlightLyric(true);

function followLyrics(idx) {
  const body = $('lyrics-body');
  if (!lyricsState.measured) return;
  const target = Math.max(0, (lyricsState.centers[idx] || 0) - body.clientHeight / 2);
  // Any scroll we did not cause hands control back to the user for a moment.
  const drift = Math.abs(body.scrollTop - lyricsState.lastScroll);
  if (drift > 3) {
    lyricsState.lastScroll = body.scrollTop;
    lyricsState.holdUntil = Date.now() + LYRIC_HOLD_MS;
    $('lyric-follow').classList.remove('hidden');
    return;
  }
  if (lyricsState.holdUntil > Date.now()) return;
  if (lyricsState.holdUntil) {
    lyricsState.holdUntil = 0;
    $('lyric-follow').classList.add('hidden');
  }
  const cur = body.scrollTop;
  if (Math.abs(target - cur) > 600 || document.documentElement.classList.contains('reduce-motion')) { jumpToLyrics(); return; }
  if (Math.abs(target - cur) < 0.6) { lyricsState.lastScroll = target; return; }
  body.scrollTop = cur + (target - cur) * 0.16;
  lyricsState.lastScroll = body.scrollTop;
}

function highlightLyric(force = false) {
  const panel = $('lyrics-panel');
  if (!panel || panel.classList.contains('hidden')) return;
  if (!lyricsState.lines.length) return;
  if (!lyricsState.measured && !measureLyrics()) return;
  const nowMs = lyricTime();
  const idx = lyricSync.indexAt(lyricsState.lines, nowMs);
  if (idx !== lyricsState.activeIdx || (idx < 0 && force)) activateRow(idx);
  if (force) jumpToLyrics();
  if (idx >= 0) paintWords(idx, nowMs);
  followLyrics(idx);
}

function startLyricsLoop() {
  if (lyricsState.raf || !lyricsState.lines.length) return;
  lyricsState.raf = requestAnimationFrame(() => {
    lyricsState.raf = 0;
    if ($('lyrics-panel').classList.contains('hidden')) return;
    highlightLyric();
    if ((!audio.paused && !audio.ended && seekControls.position === null) || lyricsState.holdUntil) startLyricsLoop();
  });
}

$('lyrics-body').addEventListener('scroll', startLyricsLoop, { passive: true });
new ResizeObserver(() => {
  lyricsState.measured = false;
  highlightLyric(true);
}).observe($('lyrics-body'));

function stopLyricsLoop() {
  if (lyricsState.raf) cancelAnimationFrame(lyricsState.raf);
  lyricsState.raf = 0;
}

// ------------------------------------------------------------------ now playing bridge
// Publish a small snapshot for /obs.html and local integrations. Lyrics are
// sent once per track (and again after they load); progress follows every ~2s.
let nowPlayingPushAt = 0;
let nowPlayingLyricsTrack = '';
let nowPlayingTrackId = '';
const NOW_PLAYING_SPECTRUM_BINS = 32;
let npSpectrum = new Uint8Array(0);

// 32 log-ish bins for the OBS visualizer. The main equalizer keeps its own
// three bands; this is a lightweight second read of the same analyser.
function sampleSpectrum() {
  if (typeof analyser === 'undefined' || !analyser || typeof eqFreq === 'undefined' || !eqFreq?.length) return null;
  if (typeof audioCtx === 'undefined' || !audioCtx || audioCtx.state !== 'running' || audio.paused) return null;
  try {
    analyser.getByteFrequencyData(eqFreq);
    if (npSpectrum.length !== NOW_PLAYING_SPECTRUM_BINS) npSpectrum = new Uint8Array(NOW_PLAYING_SPECTRUM_BINS);
    const n = eqFreq.length;
    for (let i = 0; i < NOW_PLAYING_SPECTRUM_BINS; i += 1) {
      const a = Math.floor((i / NOW_PLAYING_SPECTRUM_BINS) * n);
      const b = Math.max(a + 1, Math.floor(((i + 1) / NOW_PLAYING_SPECTRUM_BINS) * n));
      let sum = 0;
      for (let k = a; k < b; k += 1) sum += eqFreq[k] || 0;
      npSpectrum[i] = Math.round(sum / (b - a));
    }
    return Array.from(npSpectrum);
  } catch (_) { return null; }
}

function pushNowPlaying(force = false, initialPosition) {
  const t = state.queue[state.queueIndex];
  if (!t) return;
  const now = Date.now();
  if (!force && now - nowPlayingPushAt < 450) return;
  nowPlayingPushAt = now;
  const trackChanged = nowPlayingTrackId !== t.id;
  nowPlayingTrackId = t.id;
  const sendLyrics = lyricsState.trackId === t.id && (lyricsState.lines.length || lyricsState.empty) && nowPlayingLyricsTrack !== t.id;
  if (sendLyrics) nowPlayingLyricsTrack = t.id;
  const store = trackStoreName(t);
  const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (Number(t.duration) || 0) / 1000;
  const payload = {
    trackId: t.id,
    title: t.name,
    artist: (t.artists || []).join(' / '),
    album: t.album || '',
    cover: trackCoverUrl(t, 360),
    duration,
    position: initialPosition ?? (trackChanged ? 0 : (Number.isFinite(audio.currentTime) ? audio.currentTime : 0)),
    playing: !audio.paused && !audio.ended,
    shuffle: state.shuffle,
    repeat: state.repeat,
    volume: state.volume,
    queueIndex: state.queueIndex,
    queueLength: state.queue.length,
    spectrum: sampleSpectrum(),
    set: store,
  };
  if (sendLyrics) payload.lyrics = { v: 2, name: t.name, offset: lyricsState.offset, lines: lyricsState.lines };
  // A lyrics payload can exceed the 64 KB keepalive limit, so this is a
  // normal fetch; losing a progress tick on unload is harmless.
  fetch('/api/now-playing', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }).catch(() => {});
}

function lyricsUrl(track, extra = {}) {
  const params = new URLSearchParams(extra);
  const set = trackStoreName(track);
  if (set) params.set('set', set);
  if (track.name) params.set('title', track.name);
  if (track.artists?.length) params.set('artist', track.artists.join(' / '));
  const qs = params.toString();
  return `/api/lyrics/${track.id}${qs ? `?${qs}` : ''}`;
}

function resetTrackLyrics(track) {
  closeLyricMatch();
  lyricsState.requestSeq++;
  lyricsState.loading = false;
  lyricsState.trackId = track.id;
  lyricsState.empty = false;
  lyricsState.lines = [];
  lyricsState.offset = readLyricOffset(track.id);
  $('lyrics-title').textContent = `${track.name} · 歌词`;
  $('lyric-source').textContent = '';
  $('lyric-auto').classList.add('hidden');
  updateLyricOffsetUI();
  renderLyrics('正在加载歌词…');
}

function displayLyrics(data) {
  const lines = data.ok && data.lines?.length ? data.lines : lyricSync.parseLrc(data.ok && data.lrc);
  lyricsState.lines = lines;
  lyricsState.empty = !lines.length && data.error !== 'network';
  const source = data.manual ? '手动匹配' : ({ local: '本地', qishui: '汽水音乐', 'ttml-db': 'TTML 社区库' })[data.source];
  const timing = lines.some(line => line.words?.length) ? '逐字' : '逐行';
  const label = lines.length ? [source, timing, data.ttmlAuthor].filter(Boolean).join(' · ') : '';
  $('lyric-source').textContent = label;
  $('lyric-source').title = label;
  $('lyric-auto').classList.toggle('hidden', !data.manual);
  const unavailable = data.error === 'unavailable';
  const failed = data.error === 'network';
  renderLyrics(failed ? '歌词加载失败' : unavailable ? '这首歌暂无歌词资源' : '这首歌暂时没有歌词', !lines.length);
  pushDeskLyrics(lines.length ? 'ready' : failed ? 'error' : unavailable ? 'unavailable' : 'empty');
  nowPlayingLyricsTrack = '';
  pushNowPlaying(true);
}

async function loadLyrics(track) {
  if (lyricsState.trackId !== track.id) resetTrackLyrics(track);
  if (lyricsState.loading) return;
  const seq = ++lyricsState.requestSeq;
  lyricsState.loading = true;
  $('lyric-retry').classList.add('hidden');
  $('lyrics-empty').textContent = '正在加载歌词…';
  pushDeskLyrics('loading');
  try {
    const data = await api(lyricsUrl(track), { signal: trackController?.signal });
    if (seq === lyricsState.requestSeq) displayLyrics(data);
  } catch (_) {
    if (seq === lyricsState.requestSeq) displayLyrics({ error: 'network' });
  } finally {
    if (seq === lyricsState.requestSeq) lyricsState.loading = false;
  }
}

$('lyric-retry').onclick = () => {
  const track = state.queue[state.queueIndex];
  if (track) loadLyrics(track);
};

if ($('p-lyrics-btn')) $('p-lyrics-btn').onclick = () => {
  const panel = $('lyrics-panel');
  // 再点一次同一按钮 = 关闭(toggle)
  if (npOpen) { highlightLyric(true); return; }
  if (!panel.classList.contains('hidden') && !panel.classList.contains('closing')) {
    stopLyricsLoop(); closePanel(panel); ls.set('lyrics-open', false); return;
  }
  panel.classList.remove('hidden', 'closing');
  closePanel($('queue-panel'));
  closePanel($('downloads-panel'));
  ls.set('lyrics-open', true);
  syncSideButtons();
  const t = state.queue[state.queueIndex];
  if (!t) { renderLyrics('播放一首歌来查看歌词'); return; }
  if (lyricsState.trackId !== t.id || !lyricsState.lines.length) {
    loadLyrics(t);
    return;
  }
  // re-measure: the panel was display:none, so the first pass had no height
  lyricsState.measured = false;
  highlightLyric(true);
  startLyricsLoop();
};
if ($('lyrics-close')) $('lyrics-close').onclick = () => { stopLyricsLoop(); closePanel($('lyrics-panel')); ls.set('lyrics-open', false); syncSideButtons(); };

const adjustLyricOffset = delta => {
  if (!lyricsState.trackId) { toast('播放一首歌后再调整歌词偏移', 'err'); return; }
  setLyricOffset(lyricsState.offset + delta, { announce: true });
};
if ($('lyric-offset-down')) $('lyric-offset-down').onclick = () => adjustLyricOffset(-LYRIC_OFFSET_STEP);
if ($('lyric-offset-up')) $('lyric-offset-up').onclick = () => adjustLyricOffset(LYRIC_OFFSET_STEP);
if ($('lyric-offset-reset')) $('lyric-offset-reset').onclick = () => {
  if (!lyricsState.trackId) { toast('播放一首歌后再调整歌词偏移', 'err'); return; }
  setLyricOffset(0, { announce: true });
};

// ------------------------------------------------------------------ manual TTML match
// 自动匹配宁缺毋滥,选错/没选时在这里手动搜社区库并指定文件覆盖。
let lyricMatchSeq = 0;
async function searchTtmlCandidates() {
  const input = $('lyric-match-input');
  const list = $('lyric-match-list');
  const q = input.value.trim();
  const seq = ++lyricMatchSeq;
  if (!q) { list.innerHTML = '<div class="lyric-match-empty">输入歌名后搜索</div>'; return; }
  const t = state.queue[state.queueIndex];
  list.innerHTML = '<div class="lyric-match-empty">正在搜索社区库…</div>';
  try {
    const params = new URLSearchParams({ title: q });
    if (t?.artists?.length) params.set('artist', t.artists.join(' / '));
    const data = await api(`/api/ttml/search?${params}`, { signal: trackController?.signal });
    if (seq !== lyricMatchSeq) return;
    if (!data.ok || !data.entries?.length) {
      list.innerHTML = `<div class="lyric-match-empty">${data.error === 'index-unavailable' ? '社区库索引暂不可用（网络）' : '没有候选，换个关键词试试'}</div>`;
      return;
    }
    list.innerHTML = data.entries.map((e, i) =>
      `<button class="lyric-match-item" data-i="${i}" type="button">
        <span class="lm-name">${esc(e.musicName)}</span>
        <span class="lm-meta">${esc(e.artists.join(' / '))}${e.album ? ` · ${esc(e.album)}` : ''}${e.author ? ` · by ${esc(e.author)}` : ''}</span>
      </button>`).join('');
    [...list.querySelectorAll('.lyric-match-item')].forEach(btn => {
      btn.onclick = () => previewTtmlCandidate(data.entries[Number(btn.dataset.i)]);
    });
  } catch (_) {
    if (seq === lyricMatchSeq) list.innerHTML = '<div class="lyric-match-empty">搜索失败，稍后重试</div>';
  }
}
function closeLyricMatch() {
  lyricMatchSeq++;
  $('lyric-match-pop').classList.add('hidden');
  $('lyric-match-btn').setAttribute('aria-expanded', 'false');
  $('lyric-match-list').replaceChildren();
}

async function previewTtmlCandidate(entry) {
  const track = state.queue[state.queueIndex];
  if (!track) return;
  const list = $('lyric-match-list');
  const seq = ++lyricMatchSeq;
  const previous = [...list.children];
  const scroll = list.scrollTop;
  list.innerHTML = '<div class="lyric-match-empty">正在加载预览…</div>';
  let data;
  try {
    data = await api(lyricsUrl(track, { ttmlFile: entry.file, preview: 1 }), { signal: trackController?.signal });
  } catch {}
  if (seq !== lyricMatchSeq) return;
  const valid = data?.ok && data.lines?.length && data.ttmlFile === entry.file;
  const sample = valid ? data.lines.slice(0, 4).map(line =>
    `<div><small>${fmtTime(line.ms)}</small>　${esc(line.text)}</div>`).join('') : '预览失败，请重新选择';
  list.innerHTML = `<div class="lyric-preview"><strong>${esc(entry.musicName)}</strong>
    <small>${esc([...entry.artists, entry.album, entry.author].filter(Boolean).join(' · '))}</small>
    ${sample}
    <div class="lyric-preview-actions">
      <button class="lyric-offset-reset" type="button">返回列表</button>
      ${valid ? '<button class="lyric-offset-reset apply" type="button">使用这版歌词</button>' : ''}
    </div></div>`;
  list.querySelector('button').onclick = () => {
    list.replaceChildren(...previous);
    list.scrollTop = scroll;
  };
  if (valid) list.querySelector('.apply').onclick = () => selectLyrics(entry);
}

async function selectLyrics(entry) {
  const track = state.queue[state.queueIndex];
  if (!track || lyricsState.saving) return;
  const signal = trackController?.signal;
  lyricsState.saving = true;
  try {
    const data = await api(lyricsUrl(track), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ file: entry?.file || '', author: entry?.author || '' }),
      signal,
    });
    if (signal?.aborted || track !== state.queue[state.queueIndex]) return;
    if (!data.ok) { toast('预览已过期，请重新选择', 'err'); return; }
    closeLyricMatch();
    lyricsState.requestSeq++;
    lyricsState.loading = false;
    if (entry) displayLyrics(data);
    else {
      resetTrackLyrics(track);
      await loadLyrics(track);
    }
  } catch {
    if (!signal?.aborted) toast('保存失败，请重试', 'err');
  } finally {
    lyricsState.saving = false;
  }
}

$('lyric-auto').onclick = () => selectLyrics(null);
$('lyric-match-btn').onclick = () => {
  const track = state.queue[state.queueIndex];
  if (!track) { toast('播放一首歌后再匹配歌词', 'err'); return; }
  const pop = $('lyric-match-pop');
  if (!pop.classList.contains('hidden')) { closeLyricMatch(); return; }
  pop.classList.remove('hidden');
  $('lyric-match-btn').setAttribute('aria-expanded', 'true');
  const input = $('lyric-match-input');
  input.value = track.name || '';
  input.focus();
  searchTtmlCandidates();
};
$('lyric-match-go').onclick = searchTtmlCandidates;
$('lyric-match-input').oninput = () => {
  lyricMatchSeq++;
  $('lyric-match-list').replaceChildren();
};
$('lyric-match-input').onkeydown = e => {
  if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); searchTtmlCandidates(); }
};

// ------------------------------------------------------------------ desktop lyrics
// Electron only: a floating always-on-top window (desktop-lyrics.html). This
// window owns playback, so it pushes the parsed lines once per track and a
// clock on every play/pause/seek; the floating window interpolates between.
const deskLyricsBridge = window.QsyyDesktop?.desktopLyrics || null;
let deskLyricsOn = false;

function pushDeskLyrics(status) {
  if (!deskLyricsBridge || !deskLyricsOn) return;
  const t = state.queue[state.queueIndex];
  const sameTrack = t && lyricsState.trackId === t.id;
  deskLyricsBridge.pushState({
    trackId: t?.id || '',
    title: t?.name || '',
    artist: t ? t.artists.join(' / ') : '',
    status: sameTrack ? status : (t ? 'loading' : 'idle'),
    lines: sameTrack ? lyricsState.lines : [],
    visible: { ...lyricsState.visible },
  });
  pushDeskClock();
}

function pushDeskClock() {
  if (!deskLyricsBridge || !deskLyricsOn) return;
  const t = state.queue[state.queueIndex];
  deskLyricsBridge.pushClock({
    trackId: t?.id || '',
    pos: lyricTime(),
    at: Date.now(),
    rate: audio.playbackRate || 1,
    playing: !audio.paused && !audio.ended && seekControls.position === null && !audio.seeking && audio.readyState >= 3,
    glow: document.documentElement.style.getPropertyValue('--glow'),
  });
}

function setDeskLyricsOn(on) {
  deskLyricsOn = Boolean(on);
  $('p-desklyrics-btn')?.classList.toggle('on', deskLyricsOn);
  if (!deskLyricsOn) return;
  const t = state.queue[state.queueIndex];
  if (t && (lyricsState.trackId !== t.id || !lyricsState.lines.length)) loadLyrics(t);
  else pushDeskLyrics(lyricsState.lines.length ? 'ready' : 'empty');
}

if (deskLyricsBridge) {
  $('p-desklyrics-btn')?.classList.remove('hidden');
  if ($('p-desklyrics-btn')) $('p-desklyrics-btn').onclick = () => {
    deskLyricsBridge.toggle().then(s => setDeskLyricsOn(s?.visible)).catch(() => {});
  };
  deskLyricsBridge.onVisible(setDeskLyricsOn);
  deskLyricsBridge.onCommand(cmd => {
    if (cmd === 'prev') $('p-prev')?.click();
    else if (cmd === 'next') $('p-next')?.click();
    else if (cmd === 'toggle') $('p-play')?.click();
  });
  ['playing', 'pause', 'seeking', 'seeked', 'ratechange', 'loadedmetadata', 'ended', 'waiting'].forEach(evt =>
    audio.addEventListener(evt, pushDeskClock));
  // timeupdate drifts little; a resync every ~2s keeps long tracks honest
  let lastSync = 0;
  audio.addEventListener('timeupdate', () => {
    const now = Date.now();
    if (now - lastSync > 2000) { lastSync = now; pushDeskClock(); }
  });
  deskLyricsBridge.status().then(s => setDeskLyricsOn(s?.visible)).catch(() => {});
}

window.addEventListener('resize', () => {
  if ($('lyrics-panel').classList.contains('hidden')) return;
  lyricsState.measured = false;
  highlightLyric(true);
});

// ------------------------------------------------------------------ downloads

function trackStoreName(t) {
  const src = String(t?.storeSrc || '');
  const at = src.indexOf('set=');
  if (at >= 0) {
    const raw = src.slice(at + 4).split('&')[0];
    try { return decodeURIComponent(raw); } catch (_) { return raw; }
  }
  return '';
}

function downloadRequest(t, outputFormat, quality, set) {
  return {
    trackId: t.id, title: t.name, artist: (t.artists || []).join(' / '), album: t.album,
    quality, outputFormat, coverUrl: coverCdnUrl(t.cover, 600), set,
  };
}

async function download(t, retry) {
  try {
    const input = downloadRequest(t, retry?.outputFormat || state.fmt, retry?.requestedQuality || retry?.quality || state.quality, retry?.set ?? trackStoreName(t));
    if (!input.coverUrl && retry?.coverUrl) input.coverUrl = retry.coverUrl;
    input.coverData = await fetchCover(t);
    let result = await storeJson('/api/download', { ...input, checkDuplicate: true });
    if (result.duplicate) {
      if (!confirm(`「${result.output}」已下载且校验通过。要另存一份吗？`)) return;
      result = await storeJson('/api/download', { ...input, force: true });
    }
    if (!result.ok || !result.job) throw new Error(result.error || '无法创建下载任务');
    if (result.existing) toast('这首歌已在队列中');
    else if (result.paused) toast('已加入暂停的队列');
    openDownloads(true);
  } catch (e) {
    toast(`下载请求失败:${e.message}`, 'err');
  }
}

async function fetchCover(t) {
  const src = trackCoverUrl(t, 600);
  if (!src) return '';
  try {
    const response = await fetch(src);
    if (!response.ok) return '';
    const blob = await response.blob();
    return await new Promise(resolve => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reader.onabort = () => resolve('');
      reader.readAsDataURL(blob);
    });
  } catch (_) { return ''; }
}

function openDownloads(newTask = false) {
  if (newTask && ($('history-status').value || $('history-query').value)) {
    $('history-status').value = '';
    $('history-query').value = '';
    renderDownloadHistory();
  }
  if (newTask) {
    historyLimit = 60;
    $('download-list').scrollTop = 0;
  }
  closePanel($('queue-panel'));
  closePanel($('lyrics-panel'));
  const panel = $('downloads-panel');
  if (!panel) return;
  panel.classList.remove('hidden', 'closing');
  syncSideButtons();
  pollDownloads();
}
if ($('p-downloads-btn')) $('p-downloads-btn').onclick = () => {
  const panel = $('downloads-panel');
  // 再点一次同一按钮 = 关闭(toggle);openDownloads 供下载流程强制打开,不做 toggle
  if (!panel.classList.contains('hidden')) { closePanel(panel); return; }
  openDownloads();
};
if ($('close-downloads')) $('close-downloads').onclick = () => closePanel($('downloads-panel'));

function downloadDetails(job) {
  const format = job.outputFormat === 'source' ? '源文件' : job.outputFormat?.toUpperCase();
  const labels = { auto: '自动匹配缓存', highest: '极高音质', higher: '高音质', medium: '标准音质', lossless: '无损音质', hi_res: 'Hi-Res', spatial: '空间音频', default: '默认音质' };
  const quality = job.quality || (job.status === 'completed' ? '' : job.requestedQuality);
  const label = job.requestedQuality && (job.quality || job.status === 'completed') ? '源音质' : '选择';
  return [format, label + ' ' + (labels[quality] || quality || '未知')].filter(Boolean).join(' · ');
}

let downloadsEtag = '';
let pollingDownloads = false;
let downloadPage = '';
let remainingJobs = 0;
function downloadPageKey() {
  return new URLSearchParams({ pendingLimit: historyLimit, q: $('history-query').value }).toString();
}
async function pollDownloads(startup = false) {
  if (pollingDownloads || (!startup && $('downloads-panel').classList.contains('hidden'))) return;
  pollingDownloads = true;
  try {
    const page = downloadPageKey();
    const headers = downloadsEtag && downloadPage === page ? { 'if-none-match': downloadsEtag } : {};
    const response = await fetch('/api/downloads?' + page, { headers, cache: 'no-store' });
    if (response.status === 304 || !response.ok) return;
    const data = await response.json();
    if (page !== downloadPageKey()) return;
    downloadPage = page;
    remainingJobs = data.remaining || 0;
    downloadHistory = data.jobs;
    queuePaused = !!data.paused;
    if (startup && queuePaused && data.pending) toast(`有 ${data.pending} 首待处理，请在下载任务中继续队列`);
    $('p-downloads-btn').classList.toggle('pending', queuePaused && data.pending > 0);
    const count = downloadHistory.filter(j => j.status === 'downloading').length;
    $('downloads-summary').textContent = [
      queuePaused ? '已暂停' : '', count ? `${count} 首导出中` : '', data.pending ? `${data.pending} 首待处理` : '',
    ].filter(Boolean).join(' · ') || '暂无排队任务';
    $('downloads-toggle').textContent = queuePaused ? '继续队列' : '暂停队列';
    $('downloads-toggle').classList.toggle('resume', queuePaused);
    downloadsEtag = response.headers.get('etag') || '';
    renderDownloadHistory();
  } catch (_) {}
  finally { pollingDownloads = false; }
}

let downloadHistory = [];
let queuePaused = false;
let historyLimit = 60;
$('downloads-toggle').onclick = async () => {
  const button = $('downloads-toggle');
  button.disabled = true;
  try {
    const result = await storeJson('/api/downloads/control', { action: queuePaused ? 'resume' : 'pause' });
    if (!result.ok) throw new Error(result.error);
    queuePaused = result.paused;
    if (!result.saved) toast('无法保存队列，重启后可能丢失进度', 'err');
    else toast(queuePaused ? '已暂停排队，正在导出的歌曲会先完成' : '已继续下载队列', 'ok');
    await pollDownloads();
  } catch { toast('操作失败，请重试', 'err'); }
  finally { button.disabled = false; }
};

function renderDownloadHistory() {
  const jobs = filterHistory(downloadHistory, $('history-query').value, $('history-status').value);
  const status = $('history-status').value;
  const includesPending = !status || status === (queuePaused ? 'paused' : 'active');
  const more = jobs.length > historyLimit || (includesPending && remainingJobs > 0);
  const labels = { completed: '已完成', failed: '失败', queued: '排队中', paused: '已暂停', waiting: '等待缓存' };
  $('history-clear').disabled = !jobs.some(j => j.status === 'completed');
  $('download-list').innerHTML = jobs.slice(0, historyLimit).map(j => `
    <div class="dl-item ${j.verificationError ? 'failed' : esc(j.status)}" data-job="${esc(j.jobId)}">
      <div class="dl-row1"><span class="dl-name">${esc(j.title || j.trackId)}</span>
      <span class="dl-state">${esc(j.verificationError ? '校验异常' : j.skipped ? '已跳过重复' : labels[j.status] || j.phase || '导出中')}</span></div>
      <div class="dl-bar"><i style="width:${j.status === 'completed' ? 100 : Number(j.progress) || 0}%"></i></div>
      <div class="dl-err">${esc([j.artist, j.album, downloadDetails(j), j.size && audioSize(j.size)].filter(Boolean).join(' · '))}</div>
      ${j.warning ? `<div class="dl-err">${esc(j.warning)}</div>` : ''}
      ${j.error ? `<div class="dl-err dl-message">${esc(j.error)}</div>` : ''}
      ${j.verificationError ? `<div class="dl-err dl-check">${esc(j.verificationError)}</div>` : ''}
      <div class="dl-actions">
        ${j.status === 'failed' || j.status === 'waiting' || j.verificationError ? '<button type="button" class="dl-retry" data-action="retry">重新下载</button>' : ''}
        ${j.status === 'completed' && j.sha256 ? '<button type="button" class="dl-retry" data-action="verify">校验文件</button>' : ''}
      </div>
    </div>`).join('') + (jobs.length ? '' :
    `<div class="empty" style="padding:30px 0">${downloadHistory.length ? '没有符合条件的记录' : '还没有下载任务'}</div>`) +
    (more ? '<button id="download-more" type="button">显示更多</button>' : '') +
    `<div class="dl-open-folder">${ICONS.folder} 打开下载文件夹</div>`;
  if ($('download-more')) $('download-more').onclick = () => { historyLimit += 60; renderDownloadHistory(); pollDownloads(); };
  $('download-list').querySelectorAll('[data-action]').forEach(el => {
    el.onclick = async () => {
      const job = jobs.find(j => j.jobId === el.closest('.dl-item').dataset.job);
      if (!job) return;
      el.disabled = true;
      try {
        if (el.dataset.action === 'verify') {
          el.textContent = '校验中…';
          const result = await storeJson('/api/downloads/verify', { jobId: job.jobId });
          if (result.error) toast(result.error, 'err');
          else toast('SHA-256 校验通过', 'ok');
          await pollDownloads();
          return;
        }
        const track = [...(state.current?.tracks || []), ...state.queue].find(t => t.id === job.trackId && trackStoreName(t) === job.set);
        await download(track || { id: job.trackId, name: job.title, artists: [job.artist], album: job.album }, job);
      } catch { toast('任务操作失败，请重试', 'err'); }
      finally {
        el.disabled = false;
        if (el.dataset.action === 'verify') el.textContent = '校验文件';
      }
    };
  });
  const openBtn = document.querySelector('.dl-open-folder');
  if (openBtn && !openBtn.dataset.bound) {
    openBtn.dataset.bound = '1';
    openBtn.onclick = () => {
      if (window.QsyyAndroid?.openDownloads) { window.QsyyAndroid.openDownloads(); return; }
      fetch('/api/open-downloads', { method: 'POST' }).catch(() => {});
    };
  }
}
$('history-status').onchange = $('history-query').oninput = () => { historyLimit = 60; renderDownloadHistory(); pollDownloads(); };
$('history-clear').onclick = async () => {
  const ids = filterHistory(downloadHistory, $('history-query').value, $('history-status').value)
    .filter(j => j.status === 'completed').map(j => j.jobId);
  if (!ids.length || !confirm(`清除当前结果中的 ${ids.length} 条已完成记录？下载文件将保留。`)) return;
  const result = await storeJson('/api/downloads/clear-completed', { ids }).catch(() => null);
  if (!result?.ok) { toast('清除记录失败', 'err'); return; }
  if (result.saved) toast(`已清除 ${result.count} 条记录`, 'ok');
  else toast('已从列表移除，但无法保存到磁盘', 'err');
  pollDownloads();
};
pollDownloads(true);
setInterval(pollDownloads, 1000);

// download the currently selected (playing) single track
async function downloadPlaying() {
  const t = state.queue[state.queueIndex];
  if (!t) {
    toast('请先播放一首歌', 'err');
    return;
  }
  await download(t);
}
$('download-current').onclick = downloadPlaying;

if ($('download-all')) $('download-all').onclick = () => downloadTracks();
async function downloadTracks(selected) {
  if (state.batchActive) { toast('批量下载进行中…'); return; }
  state.batchActive = true;
  const cur = state.current;
  const query = $('search').value;
  const valid = currentSearch();
  const quality = state.quality;
  const fmt = state.fmt;
  try {
    if (!selected && (!await loadAllTracks(cur, valid) || !valid())) return;
    const tracks = selected || filteredTracks(query).slice();
    await requestCacheStatus(tracks.map(t => t.id));
    if (!valid()) return;
    const list = tracks.filter(t => cur.kind === 'store' ? t.storeSrc && !t.preview : isFullCache(t));
    if (!list.length) { toast('没有确认已完整缓存的歌曲，请检查缓存后重试', 'err'); return; }
    const skipped = tracks.length - list.length;
    toast(`批量下载 ${list.length} 首(${fmt === 'source' ? '源文件' : fmt.toUpperCase()})`, 'ok');
    openDownloads(true);
    const label = $('batch-progress');
    let added = 0;
    let saved = true;
    try {
      for (let i = 0; i < list.length; i += 500) {
        label.textContent = `提交 ${i}/${list.length}`;
        const tracks = list.slice(i, i + 500).map(t => downloadRequest(t, fmt, quality, trackStoreName(t)));
        const result = await storeJson('/api/downloads/batch', { tracks });
        if (!result.ok) throw new Error(result.error);
        saved &&= result.saved;
        added += result.added;
      }
      const repeated = list.length - added;
      toast([`已加入 ${added} 首`, repeated && `${repeated} 首已在队列`, skipped && `跳过 ${skipped} 首不完整缓存`].filter(Boolean).join(' · '), 'ok');
      if (!saved) toast('队列未能保存到磁盘', 'err');
    } catch (error) {
      toast(`已加入 ${added} 首，提交中断：${error.message}`, 'err');
    } finally {
      label.textContent = '';
      pollDownloads();
    }
  } finally {
    state.batchActive = false;
    if ($('preferences').open) updateDownloadScope();
  }
}

let pointerFocused = false;
document.addEventListener('pointerdown', () => { pointerFocused = true; }, true);
document.addEventListener('keydown', e => {
  if (e.code === 'Tab') pointerFocused = false;
  if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
  if (document.querySelector('dialog[open], #cmdk:not(.hidden), #onboarding:not(.hidden), #sleep-pop:not(.hidden)')) return;
  if (coverExpander?.classList.contains('open')) {
    if (e.code === 'Escape') closeCoverExpander();
    return;
  }
  if (e.code === 'Escape' && !$('lyric-match-pop').classList.contains('hidden')) {
    closeLyricMatch();
    $('lyric-match-btn').focus();
    return;
  }
  if (e.code === 'Escape' && !$('space-modal').classList.contains('hidden')) { closeSpace(); return; }
  if (e.code === 'Escape' && cacheMenuEl) { closeCacheMenu(); return; }
  if (e.code === 'Escape' && $('sync-modal') && !$('sync-modal').classList.contains('hidden')) { closeSyncModal(); return; }
  if (e.code === 'Escape' && $('export-modal') && !$('export-modal').classList.contains('hidden')) { expCloseModal(); return; }
  if (e.code === 'Escape' && $('import-modal') && !$('import-modal').classList.contains('hidden')) { closeImportModal(); return; }
  if (e.code === 'Escape' && $('qr-modal') && !$('qr-modal').classList.contains('hidden')) { closeQrModal(); return; }
  if (document.querySelector('.modal:not(.hidden)')) return;
  if ((e.metaKey || e.ctrlKey) && e.code === 'Comma') {
    e.preventDefault();
    if (!e.repeat) showPreferences();
    return;
  }
  if (e.code === 'Escape') {
    if (e.target === $('search') && e.target.value) { $('search-clear').click(); return; }
    if (npOpen) closeNowPlaying();
    else if (!$('queue-panel').classList.contains('hidden')) closePanel($('queue-panel'));
    else if (!$('downloads-panel').classList.contains('hidden')) closePanel($('downloads-panel'));
    else if (!$('lyrics-panel').classList.contains('hidden')) $('lyrics-close').click();
    else if (state.selection) endSelection();
    return;
  }
  if (e.target.isContentEditable || e.target.closest?.('input, select, textarea, [role="textbox"]')) return;
  if (e.key === '/' && !e.altKey && !e.metaKey && !e.ctrlKey && !npOpen && state.current) {
    e.preventDefault();
    $('search').focus();
    $('search').select();
    return;
  }
  if (e.altKey || e.shiftKey) return;
  if (e.metaKey || e.ctrlKey) {
    if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') {
      e.preventDefault();
      if (!e.repeat) $(e.code === 'ArrowLeft' ? 'p-prev' : 'p-next').click();
    }
    return;
  }
  const shortcut = { KeyQ: 'p-queue-btn', KeyL: 'p-lyrics-btn', KeyS: 'p-shuffle', KeyR: 'p-repeat' }[e.code];
  if (shortcut) {
    e.preventDefault();
    if (!e.repeat) $(shortcut).click();
    return;
  }
  if (e.key === '[' && !e.metaKey && !e.ctrlKey && !e.altKey) { e.preventDefault(); adjustLyricOffset(-250); }
  else if (e.key === ']' && !e.metaKey && !e.ctrlKey && !e.altKey) { e.preventDefault(); adjustLyricOffset(250); }
  else if (e.code === 'Space') {
    if (!pointerFocused && e.target.closest?.('button, [role="button"]')) return;
    e.preventDefault();
    if (!e.repeat) $('p-play').click();
  }
  else if ((e.code === 'ArrowRight' || e.code === 'ArrowLeft') && audio.duration) {
    e.preventDefault();
    const delta = e.code === 'ArrowRight' ? 5 : -5;
    audio.currentTime = Math.max(0, Math.min(audio.duration, audio.currentTime + delta));
  }
  else if (e.code === 'ArrowUp') { e.preventDefault(); $('p-vol').value = String(Math.min(100, Number($('p-vol').value) + 5)); $('p-vol').dispatchEvent(new Event('input')); }
  else if (e.code === 'ArrowDown') { e.preventDefault(); $('p-vol').value = String(Math.max(0, Number($('p-vol').value) - 5)); $('p-vol').dispatchEvent(new Event('input')); }
});

if ($('refresh')) $('refresh').onclick = async () => {
  $('refresh').disabled = true;
  toast('正在同步收藏…');
  try {
    if (await loadPlaylists(true, true)) toast('已同步，保留本地排序', 'ok');
  } catch (e) { toast(`同步失败，${e.message}`, 'err'); }
  finally { $('refresh').disabled = false; }
};

// ------------------------------------------------------------------ sort-select + drag-to-reorder

if ($('sort-select')) {
  $('sort-select').value = state.current?.order?.mode || 'default';
  $('sort-select').onchange = async e => {
    const mode = e.target.value;
    if (mode === 'custom') return; // 占位项,由拖拽触发进入
    const cur = state.current;
    if (!await loadAllTracks(cur)) {
      if (state.current === cur) $('sort-select').value = cur?.order?.mode || 'default';
      return;
    }
    if (state.filtered) setSearchOrder(false);
    applySortMode(mode);
    const labels = { artist: '歌手', album: '专辑', az: '字母 A→Z', duration: '时长 短→长', lyric: '有歌词在前', random: '随机' };
    if (labels[mode]) toast(`已按${labels[mode]}排序`, 'ok');
  };
}

// 拖动排序:委托在 #tracks 上;搜索过滤中禁用;拖完固化当前顺序为 custom
(() => {
  const tracksEl = $('tracks');
  if (!tracksEl) return;
  let dragId = null;
  let dragOverEl = null;
  tracksEl.addEventListener('dragstart', e => {
    const row = e.target.closest('.track');
    if (!row || state.filtered || state.current?.search?.group || state.selection || state.mainMode === 'recommend') { e.preventDefault(); return; }
    dragId = row.dataset.id;
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData('text/plain', dragId); } catch (_) {}
    row.classList.add('dragging');
  });
  tracksEl.addEventListener('dragend', () => {
    dragId = null;
    const dragged = tracksEl.querySelector('.track.dragging');
    dragged?.classList.remove('dragging');
    if (dragged?.style.position === 'absolute') rerenderRows();
    tracksEl.querySelectorAll('.track.drop-above, .track.drop-below').forEach(el => el.classList.remove('drop-above', 'drop-below'));
    dragOverEl = null;
  });
  tracksEl.addEventListener('dragover', e => {
    if (!dragId || state.filtered || state.mainMode === 'recommend') return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const row = e.target.closest('.track');
    if (!row || row.dataset.id === dragId) return;
    if (dragOverEl && dragOverEl !== row) dragOverEl.classList.remove('drop-above', 'drop-below');
    dragOverEl = row;
    const rect = row.getBoundingClientRect();
    row.classList.add(e.clientY < rect.top + rect.height / 2 ? 'drop-above' : 'drop-below');
  });
  tracksEl.addEventListener('drop', e => {
    if (!dragId || state.filtered || state.mainMode === 'recommend') return;
    e.preventDefault();
    const row = e.target.closest('.track');
    if (!row || row.dataset.id === dragId) return;
    const rect = row.getBoundingClientRect();
    const before = e.clientY < rect.top + rect.height / 2;
    // 移动源,显示顺序固化为新顺序 → custom
    const list = displayTracks().slice();
    const from = list.findIndex(t => t.id === dragId);
    if (from < 0) return;
    const [moved] = list.splice(from, 1);
    let to = list.findIndex(t => t.id === row.dataset.id);
    if (to < 0) return;
    if (!before) to += 1;
    list.splice(to, 0, moved);
    state.current.order = { mode: 'custom', ids: list.map(t => t.id) };
    persistOrder();
    rerenderRows();
    if ($('sort-select')) $('sort-select').value = 'custom';
  });
})();

const sentinelObserver = new IntersectionObserver(entries => {
  if (entries.some(en => en.isIntersecting) && !state.filtered && state.mainMode !== 'recommend') loadMore();
}, { rootMargin: '500px' });
sentinelObserver.observe($('sentinel'));

// ------------------------------------------------------------------ boot

let footCacheText = '';
function updateFootHint() {
  // 缓存量小字已并入 GitHub 行(Issue #23),这里只更新它的悬停提示
  const meta = $('foot-meta');
  if (!meta) return;
  const mode = state.onlineAvailable ? '未缓存直接在线播放' : '未缓存需在汽水播放或扫码解锁';
  meta.title = footCacheText ? `${mode} · ${footCacheText}` : mode;
}
