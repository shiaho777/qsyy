const listSearch = $('search');
const recentQueries = $('search-history');
const musicDirectory = $('music-directory');
let searchTimer;
let directoryKind = 'artist';
let directoryGroups = [];
let directoryResults = [];
let directoryPage = 0;

function searchHistory() {
  const items = ls.get('search-history', []);
  return Array.isArray(items) ? items.filter(item => typeof item?.text === 'string' && item.text.trim()
    && ['all', 'artist', 'title', 'album'].includes(item.scope)).slice(0, 12) : [];
}

function rememberSearch(query = state.filtered, scope = $('search-field').value) {
  if (query?.trim()) ls.set('search-history', trackSearch.history(searchHistory(), query, scope));
}

function hideSearchHistory() {
  recentQueries.classList.add('hidden');
  listSearch.setAttribute('aria-expanded', 'false');
}

function showSearchHistory() {
  const items = searchHistory();
  if (listSearch.value || !items.length || !state.current) { hideSearchHistory(); return; }
  const labels = { all: '全部', artist: '歌手', album: '专辑', title: '歌名' };
  recentQueries.innerHTML = `<div class="recent-heading">最近搜索<button type="button" data-clear>清空记录</button></div>` +
    items.map(({ text, scope }, i) => `<div class="recent-query">
      <button type="button" data-reuse="${i}"><span>${esc(text)}</span><small>${labels[scope]}</small></button>
      <button type="button" data-forget="${i}" aria-label="删除搜索记录 ${esc(text)}">×</button>
    </div>`).join('');
  recentQueries.classList.remove('hidden');
  listSearch.setAttribute('aria-expanded', 'true');
}

function resetSearch() {
  clearTimeout(searchTimer);
  state.filtered = null;
  if (state.current) state.current.search = {};
  listSearch.value = '';
  $('search-field').value = 'all';
  $('search-order').value = 'rank';
  $('search-clear').classList.add('hidden');
  $('search-summary').classList.add('hidden');
  hideSearchHistory();
  if (musicDirectory.open) musicDirectory.close();
}

function setSearchOrder(ranked) {
  if (!state.current) return;
  state.current.search = { ...state.current.search, ranked };
  $('search-order').value = ranked ? 'rank' : 'list';
}

function submitListSearch(save = false) {
  clearTimeout(searchTimer);
  hideSearchHistory();
  if (!state.current) return;
  $('search-clear').classList.toggle('hidden', !listSearch.value);
  const field = $('search-field').value;
  if ((state.current.search?.field || 'all') !== field) state.current.search = { ...state.current.search, field };
  if (save) rememberSearch(listSearch.value);
  searchPlaylist();
}

listSearch.onfocus = listSearch.onclick = showSearchHistory;
listSearch.oninput = event => {
  clearTimeout(searchTimer);
  hideSearchHistory();
  $('search-clear').classList.toggle('hidden', !listSearch.value);
  if (!event.isComposing) searchTimer = setTimeout(submitListSearch, 90);
};
listSearch.oncompositionend = () => listSearch.oninput({ isComposing: false });
listSearch.onkeydown = event => {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Enter') {
    event.preventDefault();
    submitListSearch(true);
    listSearch.blur();
  } else if (event.key === 'ArrowDown' && !recentQueries.classList.contains('hidden')) {
    event.preventDefault();
    recentQueries.querySelector('[data-reuse]')?.focus();
  } else if (event.key === 'Escape' && !listSearch.value) {
    event.preventDefault();
    listSearch.blur();
    hideSearchHistory();
  }
};
recentQueries.onkeydown = event => {
  if (event.key === 'Escape') {
    event.preventDefault();
    listSearch.focus();
    hideSearchHistory();
  } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    event.preventDefault();
    const items = [...recentQueries.querySelectorAll('[data-reuse]')];
    const i = items.indexOf(event.target) + (event.key === 'ArrowDown' ? 1 : -1);
    (items[i] || listSearch).focus();
  }
};
recentQueries.onmousedown = event => event.preventDefault();
recentQueries.onclick = event => {
  const btn = event.target.closest('button');
  if (!btn) return;
  const items = searchHistory();
  if (btn.hasAttribute('data-reuse')) {
    const item = items[Number(btn.dataset.reuse)];
    if (!item) return;
    $('search-field').value = item.scope;
    listSearch.value = item.text;
    submitListSearch(true);
    listSearch.focus();
    return;
  }
  if (btn.hasAttribute('data-clear')) items.length = 0;
  else items.splice(Number(btn.dataset.forget), 1);
  ls.set('search-history', items);
  listSearch.focus();
  showSearchHistory();
};
const searchWrap = listSearch.closest('.search-wrap');
searchWrap.onfocusout = event => {
  if (!searchWrap.contains(event.relatedTarget)) hideSearchHistory();
};
document.addEventListener('pointerdown', e => {
  if (!searchWrap.contains(e.target)) hideSearchHistory();
});
$('search-clear').onclick = () => {
  listSearch.value = '';
  listSearch.focus();
  submitListSearch();
};
$('search-field').onchange = () => {
  submitListSearch();
  listSearch.focus();
};
$('search-order').onchange = () => {
  setSearchOrder($('search-order').value === 'rank');
  submitListSearch();
};

function browseGroup(group) {
  const cur = state.current;
  if (!cur) return;
  const main = document.querySelector('.main');
  const previous = cur.search?.previous || { search: cur.search, query: listSearch.value, top: main.scrollTop };
  resetSearch();
  cur.search = { group, previous };
  main.scrollTop = 0;
  submitListSearch();
}

$('browse-back').onclick = () => {
  const cur = state.current;
  const previous = cur?.search?.previous;
  if (!previous) return;
  cur.search = previous.search;
  listSearch.value = previous.query;
  $('search-field').value = cur.search?.field || 'all';
  $('search-order').value = cur.search?.ranked === false ? 'list' : 'rank';
  submitListSearch();
  document.querySelector('.main').scrollTop = previous.top;
};

function appendDirectoryPage() {
  const host = $('directory-items');
  $('directory-more')?.remove();
  const start = directoryPage;
  directoryPage = Math.min(start + 48, directoryResults.length);
  const rows = directoryResults.slice(start, directoryPage).map((group, i) => {
    const cover = trackCoverUrl(group.track, 96) || recordIcon;
    const subtitle = group.kind === 'album' ? group.track.artists?.[0] : group.track.name;
    return `<button type="button" class="directory-item" data-index="${start + i}">
      <img loading="lazy" alt="" src="${esc(cover)}">
      <span><strong>${esc(group.name)}</strong><small>${esc(subtitle || '')}</small></span>
      <small>${group.count} 首</small>
    </button>`;
  });
  if (directoryPage < directoryResults.length) rows.push('<button type="button" id="directory-more">显示更多</button>');
  host.insertAdjacentHTML('beforeend', rows.join(''));
}

function filterDirectory() {
  directoryResults = trackSearch.find(directoryGroups, $('directory-query').value);
  const label = directoryKind === 'artist' ? '位歌手' : '张专辑';
  $('directory-status').textContent = directoryResults.length ? `${directoryResults.length} ${label}${$('directory-query').value.trim() ? '' : ' · 按歌曲数量排列'}` : '没有匹配的条目';
  const host = $('directory-items');
  host.replaceChildren();
  host.scrollTop = 0;
  directoryPage = 0;
  appendDirectoryPage();
}

async function renderDirectory(kind) {
  const cur = state.current;
  if (!cur) return;
  directoryKind = kind;
  for (const btn of musicDirectory.querySelectorAll('[data-kind]')) btn.setAttribute('aria-pressed', String(btn.dataset.kind === kind));
  $('directory-title').textContent = cur.title;
  $('directory-query').placeholder = kind === 'album' ? '搜索专辑或歌手' : '搜索歌手';
  $('directory-query').value = '';
  $('directory-items').replaceChildren();
  $('directory-status').textContent = '正在读取完整列表…';
  directoryGroups = [];
  const valid = () => state.current === cur && musicDirectory.open && directoryKind === kind;
  const loaded = await loadAllTracks(cur, valid);
  if (!valid()) return;
  if (!loaded) {
    $('directory-status').textContent = '读取失败，请点击上方分类重试';
    return;
  }
  const only = state.selection?.only;
  const list = only ? cur.tracks.filter(t => only.has(t.id)) : cur.tracks;
  directoryGroups = trackSearch.directory(list, kind);
  filterDirectory();
}

$('browse-music').onclick = () => {
  if (!state.current) return;
  hideSearchHistory();
  musicDirectory.showModal();
  renderDirectory(directoryKind);
};
$('directory-close').onclick = () => musicDirectory.close();
$('directory-query').oninput = filterDirectory;
musicDirectory.onclick = event => {
  const btn = event.target.closest('button');
  if (event.target === musicDirectory) {
    const rect = musicDirectory.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) musicDirectory.close();
  }
  if (btn?.dataset.kind) renderDirectory(btn.dataset.kind);
  if (btn?.id === 'directory-more') {
    const index = directoryPage;
    appendDirectoryPage();
    $('directory-items').children[index]?.focus();
  }
  if (btn?.dataset.index) {
    const { kind, key, name } = directoryResults[Number(btn.dataset.index)];
    browseGroup({ kind, key, name });
  }
};
musicDirectory.onclose = () => {
  directoryGroups = [];
  directoryResults = [];
  $('directory-items').replaceChildren();
};
