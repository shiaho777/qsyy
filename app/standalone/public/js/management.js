function filterHistory(jobs, query, status) {
  const q = query.trim().toLowerCase();
  return jobs.filter(job => {
    if (status === 'active' ? !['queued', 'downloading'].includes(job.status) : status && job.status !== status) return false;
    return !q || [job.title, job.artist, job.album].join(' ').toLowerCase().includes(q);
  });
}

function audioSize(bytes) {
  if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(2) + ' GB';
  if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
  return Math.ceil(bytes / 1024) + ' KB';
}

function startSelection(only = null) {
  if (!state.current || state.selection) return;
  const sizes = state.current.kind === 'store' ? new Map(state.current.tracks.map(t => [t.id, t.size])) : null;
  state.selection = { ids: new Set(), only, sizes };
  $('selection-bar').classList.remove('hidden');
  $('tracks').classList.add('selecting');
  $('select-remove').classList.toggle('hidden', state.current.kind !== 'store');
  $('select-start').disabled = true;
  if (only) rerenderRows();
  updateSelection();
}

function endSelection(render = true) {
  const filtered = state.selection?.only;
  state.selection = null;
  $('selection-bar').classList.add('hidden');
  $('tracks').classList.remove('selecting');
  if ($('select-start')) $('select-start').disabled = false;
  if (render && filtered) rerenderRows();
  syncSelectionRows();
}

function syncSelectionRows() {
  for (const row of $('tracks').querySelectorAll('.track')) {
    const checked = !!state.selection?.ids.has(row.dataset.id);
    const copies = state.selection?.only?.get(row.dataset.id);
    const location = row.querySelector('.copy-location');
    if (copies && !location) {
      const label = document.createElement('span');
      label.className = 'copy-location';
      label.textContent = '另存于 ' + copies.join('、');
      label.title = label.textContent;
      row.querySelector('.artist').prepend(label);
    } else if (!copies) location?.remove();
    row.draggable = !state.selection;
    row.classList.toggle('selected', checked);
    row.querySelector('.row-select').checked = checked;
  }
}

function updateSelection() {
  const { ids, only, sizes } = state.selection;
  let bytes = 0;
  if (sizes) for (const id of ids) bytes += sizes.get(id) || 0;
  $('selection-count').textContent = (only ? `重复 ${only.size} 首 · ` : '') + `已选 ${ids.size} 首` + (bytes ? ` · ${audioSize(bytes)}` : '');
  for (const id of ['select-none', 'select-download', 'select-top', 'select-remove']) $(id).disabled = !ids.size;
  syncSelectionRows();
}

function toggleSelection(id) {
  const { ids } = state.selection;
  if (!ids.delete(id)) ids.add(id);
  updateSelection();
}

function selectedTracks() {
  return displayTracks().filter(t => state.selection.ids.has(t.id));
}

function moveSelectedFirst(tracks, ids) {
  const first = [], rest = [];
  for (const t of tracks) (ids.has(t.id) ? first : rest).push(t.id);
  return first.concat(rest);
}

$('select-exit').onclick = () => endSelection();
$('select-none').onclick = () => {
  state.selection.ids.clear();
  updateSelection();
};
$('select-results').onclick = async () => {
  const selection = state.selection;
  const query = $('search').value;
  const valid = currentSearch();
  if (!await loadAllTracks(state.current, valid) || selection !== state.selection || !valid()) return;
  for (const t of filteredTracks(query)) selection.ids.add(t.id);
  updateSelection();
};
$('select-top').onclick = async () => {
  const selection = state.selection;
  if (!await loadAllTracks() || selection !== state.selection || !selection.ids.size) return;
  const order = moveSelectedFirst(displayTracks(), selection.ids);
  endSelection(false);
  resetSearch();
  applySortMode('custom', order);
  document.querySelector('.main').scrollTop = 0;
  toast('已移到顶部，仅在本机生效', 'ok');
};
$('select-download').onclick = () => downloadTracks(selectedTracks());
$('select-remove').onclick = () => removeFromLibrary(state.current.storeName, selectedTracks());

async function removeFromLibrary(name, tracks) {
  if (state.batchActive) { toast('请等批量下载提交完再清理', 'err'); return; }
  const playing = state.queue[state.queueIndex];
  if (playing && !audio.paused && (trackStoreName(playing) === name || state.storeActive === name) &&
      (!tracks || tracks.some(t => t.id === playing.id))) {
    toast('请先暂停播放或取消选择正在播放的歌曲', 'err');
    return;
  }
  const prompt = tracks
    ? `从「${name}」移除所选的 ${tracks.length} 首歌曲？\n${tracks.slice(0, 3).map(t => t.name).join('、')}${tracks.length > 3 ? '…' : ''}`
    : `清空「${name}」的全部缓存歌曲？`;
  if (!confirm(prompt + '\n将删除本库对应的音频与缓存信息，保留下载目录和其他库的文件。此操作无法撤销。')) return;
  const result = await storeJson(tracks ? '/api/store/remove-track' : '/api/store/clear',
    { set: name, ids: tracks?.map(t => t.id), duplicatesOnly: !!tracks && !!state.selection?.only }).catch(() => null);
  if (!result?.ok) { toast(result?.error || '清理失败，请刷新缓存库', 'err'); return; }
  if (state.queueContext === 'store:' + name && result.removed.length) pruneLibraryQueue(result.removed);
  if (name === state.storeActive) {
    for (const id of result.removed) state.storeProgress.delete(id);
  }
  if (state.current?.storeName === name) await openStoreView(name);
  else await loadStores();
  const skipped = result.skipped.length;
  toast(`已移除 ${result.removed.length} 首${skipped ? '，跳过 ' + skipped + ' 首，请刷新检查' : ''}`, skipped ? 'err' : 'ok');
}

let spaceRequest;
function closeSpace() {
  spaceRequest?.abort();
  $('space-modal').classList.add('hidden');
  $('space-modal').classList.remove('open');
  $('space-open').focus();
}
$('space-close').onclick = closeSpace;
$('space-modal').onclick = e => { if (e.target === e.currentTarget) closeSpace(); };
$('space-open').onclick = async () => {
  const content = $('space-content');
  $('space-modal').classList.remove('hidden');
  $('space-modal').classList.add('open');
  $('space-close').focus();
  content.textContent = '正在统计音频文件…';
  spaceRequest?.abort();
  spaceRequest = new AbortController();
  const { signal } = spaceRequest;
  try {
    const { sets, duplicates } = await api('/api/store/overview', { signal, cache: 'no-store' });
    if (signal.aborted) return;
    if (!sets.length) { content.textContent = '还没有缓存库'; return; }
    const total = sets.reduce((n, s) => n + s.size, 0);
    content.innerHTML = `<strong>${audioSize(total)}</strong> 音频占用 · ${duplicates} 首跨库重复
      <div class="modal-sub">按曲目 ID 匹配完整缓存，音质可能不同。点「查看重复」可逐首选择。</div>` +
      sets.map((s, i) => `<div class="space-item">
        <div><strong>${esc(s.name)}</strong><span>${audioSize(s.size)}</span></div>
        <div class="space-meter"><i style="width:${100 * s.size / (total || 1)}%"></i></div>
        <div>${s.full} 首完整 · ${s.preview} 首试听 · ${s.partial} 首未完成</div>
        ${s.unreadable ? '<div>部分文件无法读取，统计可能不完整</div>' : ''}
        <button class="btn ghost" data-open="${i}">打开缓存库</button>
        ${s.repeated.length ? `<button class="btn ghost" data-repeat="${i}">查看重复 · ${s.repeated.length}</button>` : ''}
      </div>`).join('');
    for (const button of content.querySelectorAll('button')) {
      button.onclick = async () => {
        const s = sets[button.dataset.open ?? button.dataset.repeat];
        closeSpace();
        $('sidebar-backdrop').click();
        await openStoreView(s.name);
        if (button.dataset.repeat === undefined || state.current?.storeName !== s.name) return;
        const copies = new Map(s.repeated.map(id => [id, []]));
        for (const other of sets) {
          if (s === other) continue;
          for (const id of other.repeated) copies.get(id)?.push(other.name);
        }
        startSelection(copies);
      };
    }
  } catch {
    if (!signal.aborted) content.textContent = '无法读取缓存空间，请稍后重试';
  }
};
