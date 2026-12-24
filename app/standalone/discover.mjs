// 听歌模式「探索更多新模式」卡墙的纯映射逻辑。
// 上游接口：POST /luna/pc/discover 与 /luna/pc/discover/mix，返回结构相同
// （blocks[].inner_block[] / inner_block[]），每条 inner_block 是一个卡片：
//   { type, title, inner_block_id, resources: [{ resource_id, type, style }] }
// 本模块只做「上游 JSON → 前端可消费的扁平卡片/曲目」转换，不出网、不读文件。

function pickUrlInfo(style) {
  const info = style?.cover_url_list?.[0];
  if (!info?.uri) return null;
  return {
    uri: info.uri,
    urls: Array.isArray(info.urls) ? info.urls : [],
    template_prefix: info.template_prefix || '',
  };
}

// luna://...?queue_id=ID&queue_type=radio&...&flow_type=2
// flow_type 决定电台曲目接口拉哪一版列表，必须逐卡保留。
export function parseFlowType(link) {
  if (!link || typeof link !== 'string') return 1;
  const q = link.includes('?') ? link.slice(link.indexOf('?') + 1) : '';
  const value = new URLSearchParams(q).get('flow_type');
  const n = Number(value);
  return n === 2 ? 2 : 1;
}

const SCENE_NAME = {
  discover_playlist: 'discovery_playlist',
  discover_radio: 'discovery_radio',
  discover_track_top_list: 'discovery_chart',
};

export function sceneNameOf(type) {
  return SCENE_NAME[type] || 'unknown';
}

// 把一个 inner_block 转成一张卡；无效条目返回 null。
export function normalizeDiscoverItem(block, reqId = '') {
  const res = Array.isArray(block?.resources) ? block.resources[0] : null;
  if (!res) return null;
  const style = res.style || {};
  const id = String(res.resource_id || block.inner_block_id || '');
  if (!id) return null;
  const type = String(block.type || '');
  const link = style.link || '';
  return {
    id,
    type: String(res.type || 'radio'),
    sceneType: type,
    sceneName: sceneNameOf(type),
    title: String(style.title || block.title || ''),
    desc: String(style.desc || ''),
    flowType: parseFlowType(link),
    cover: pickUrlInfo(style),
    color: String(style.cover_color?.base_five_color?.rgb || style.cover_color?.dominant_color?.rgb || '2a3140'),
    reqId: String(reqId || ''),
  };
}

// 平铺 discover / discover/mix 的卡墙，保持官方顺序。
export function normalizeDiscoverItems(json) {
  const reqId = String(json?.status_info?.log_id || '');
  const blocks = Array.isArray(json?.blocks) ? json.blocks : [];
  const raw = blocks.flatMap(block => Array.isArray(block?.inner_block) ? block.inner_block : []);
  const list = Array.isArray(json?.inner_block) ? json.inner_block : [];
  const items = raw.concat(list)
    .map(block => normalizeDiscoverItem(block, reqId))
    .filter(Boolean);
  return { items, hasMore: Boolean(json?.has_more) };
}

// 电台曲目：items[].entity.track_wrapper.track，与推荐流同款映射。
export function normalizeRadioTracks(json) {
  const items = [];
  for (const item of json?.items || []) {
    const t = item?.entity?.track_wrapper?.track || item?.track_wrapper?.track || item?.track;
    if (!t?.id) continue;
    items.push({
      id: String(t.id),
      name: t.name || '',
      artists: (t.artists || []).map(a => a.name).filter(Boolean),
      album: t.album?.name || '',
      duration: Number(t.duration) || 0,
      cover: t.album?.url_cover || null,
      colors: (t.album?.cover_gradient_effect_color || []).map(c => c.rgb).filter(Boolean),
      vip: t.is_vip === true || t.audition_info?.is_audition === true,
      qualities: Array.isArray(t.bit_rates) ? t.bit_rates.map(b => b.quality || b).filter(Boolean) : [],
      lyric: Boolean(t.song_maker_team?.lyricists?.length) || Boolean(t.karaoke?.supported),
    });
  }
  const next = json?.next_cursor;
  return {
    items,
    hasMore: Boolean(json?.has_more) && next !== undefined && next !== null && next !== '',
    nextCursor: next === undefined || next === null ? '' : String(next),
  };
}

// 把卡片 id 收进曝光列表，供下一次 discover/mix 带上（官方 exposure_radio_list）。
export function exposureIds(items) {
  return (items || [])
    .map(item => String(item?.id ?? ''))
    .filter(id => id && id !== 'undefined' && id !== 'null')
    .slice(-60);
}
