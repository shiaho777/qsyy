const preferences = $('preferences');
const displayMotion = matchMedia('(prefers-reduced-motion: reduce)');
const preferenceFields = [
  ['quality-select', 'quality', 'auto'],
  ['format-select', 'fmt', 'source'],
  ['list-density', 'density', 'normal'],
  ['motion', 'motion', 'system'],
  ['preload-next', 'preload', 'on'],
  ['level-mode', 'level', 'off'],
];

function applyMotion() {
  const reduce = $('motion').value === 'reduce' || displayMotion.matches;
  document.documentElement.classList.toggle('reduce-motion', reduce);
  if (reduce) stopEqLoop();
  else if (!audio.paused) startEqLoop();
}

function applyPreferences() {
  state.quality = $('quality-select').value;
  state.fmt = $('format-select').value;
  const format = $('format-select').selectedOptions[0].textContent;
  $('format-label').textContent = format;
  $('download-options').title = '下载音乐 · ' + $('quality-select').selectedOptions[0].textContent + ' · ' + format;
  $('download-hint').textContent = (state.quality === 'auto' ? '优先使用匹配的完整缓存。' : '需要所选音质的完整缓存。') +
    (state.fmt === 'source' ? '保留源音频格式。' : '转为 ' + format + '，转码不会提升源音质。');
  const compact = $('list-density').value === 'compact';
  if (compact !== document.documentElement.classList.contains('compact')) {
    document.documentElement.classList.toggle('compact', compact);
    trackWindow?.resize();
  }
  const preload = $('preload-next').value === 'on';
  if (preload !== state.preload) {
    state.preload = preload;
    prefetchNext();
  }
  const level = $('level-mode').value === 'on';
  if (level !== state.level) {
    state.level = level;
    updateLeveling();
  }
  applyMotion();
}

function updateDownloadSong() {
  const current = state.queue[state.queueIndex];
  $('download-song').textContent = current ? [current.name, current.artists.join(' / ')].filter(Boolean).join(' · ') : '请先播放一首歌';
  $('download-current').disabled = !current;
}

function updateDownloadScope() {
  const cur = state.current;
  const query = $('search').value.trim();
  const group = cur?.search?.group;
  const scope = query || group || state.selection?.only;
  $('download-all-label').textContent = state.batchActive ? '正在提交…' : scope ? '下载筛选结果' : '下载全部';
  $('download-scope').textContent = cur ? ([group?.name, query ? '搜索「' + query + '」' : ''].filter(Boolean).join(' · ') || cur.title) + ' · 仅完整缓存' : '请先打开歌单或缓存库';
  $('download-all').disabled = state.batchActive || !cur || (!cur.hasMore && !filteredTracks(query).length);
}

function showPreferences(download = false) {
  preferences.dataset.mode = download ? 'download' : 'settings';
  $('preferences-title').textContent = download ? '下载音乐' : '设置';
  $('pref-status').textContent = '更改自动保存到本机';
  if (download) {
    updateDownloadSong();
    updateDownloadScope();
  }
  preferences.showModal();
  $('preferences-close').focus();
  preferences.querySelector('.pref-body').scrollTop = 0;
}

for (const [id, key, fallback] of preferenceFields) {
  const field = $(id);
  field.value = ls.get(key, fallback);
  if (!field.value) field.value = fallback;
  field.onchange = () => {
    applyPreferences();
    $('pref-status').textContent = ls.set(key, field.value) ? '已保存到本机' : '无法保存，仅本次生效';
  };
}
displayMotion.addEventListener('change', applyMotion);
applyPreferences();

$('pref-reset').onclick = () => {
  if (!confirm('恢复默认下载、播放、显示及自动更新设置？歌单、播放队列和文件不会改变。')) return;
  let saved = true;
  for (const [id, key, fallback] of preferenceFields) {
    $(id).value = fallback;
    if (!ls.set(key, fallback)) saved = false;
  }
  $('update-auto').checked = true;
  if (!ls.set('update-auto', true)) saved = false;
  applyPreferences();
  $('pref-status').textContent = saved ? '已恢复默认设置' : '无法保存，仅本次生效';
};

for (const button of document.querySelectorAll('[data-settings]')) button.onclick = () => showPreferences();
$('download-options').onclick = () => showPreferences(true);
$('preferences-close').onclick = () => preferences.close();
$('open-history').onclick = () => openDownloads();
preferences.addEventListener('click', event => {
  if (event.target === preferences) {
    const rect = preferences.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) preferences.close();
  }
  if (event.target.closest('button:enabled:is(#download-current, #download-all, #check-update, #ob-replay, #open-history)')) preferences.close();
}, true);
