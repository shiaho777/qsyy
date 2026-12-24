import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {
  parseFlowType, sceneNameOf, normalizeDiscoverItem, normalizeDiscoverItems,
  normalizeRadioTracks, exposureIds,
} from './discover.mjs';

test('parseFlowType 从 luna link 读出 flow_type，缺省为 1', () => {
  assert.equal(parseFlowType('luna://luna.com/play_source?queue_id=1&flow_type=2'), 2);
  assert.equal(parseFlowType('luna://luna.com/play_source?queue_id=1&flow_type=1'), 1);
  assert.equal(parseFlowType('luna://luna.com/play_source?queue_id=1'), 1);
  assert.equal(parseFlowType(''), 1);
  assert.equal(parseFlowType(null), 1);
});

test('sceneNameOf 映射官方场景名，未知回落 unknown', () => {
  assert.equal(sceneNameOf('discover_playlist'), 'discovery_playlist');
  assert.equal(sceneNameOf('discover_radio'), 'discovery_radio');
  assert.equal(sceneNameOf('discover_track_top_list'), 'discovery_chart');
  assert.equal(sceneNameOf('nonsense'), 'unknown');
});

test('normalizeDiscoverItem 把 radio 卡拍平，保留封面色/文案/flow_type', () => {
  const block = {
    type: 'discover_radio',
    title: '抖音爆火emo曲',
    inner_block_id: '7408841207268343818',
    resources: [{
      resource_id: '7408841207268343818',
      type: 'radio',
      style: {
        title: '抖音爆火emo曲',
        desc: 'emo天花板歌曲',
        link: 'luna://luna.com/play_source?queue_id=7408841207268343818&flow_type=2',
        cover_color: { base_five_color: { rgb: 'c86c53' } },
        cover_url_list: [{ uri: 'tos-cn-v-2774c002/x', urls: ['https://p3-luna.douyinpic.com/img/'], template_prefix: 'tplv-b829550vbb' }],
      },
    }],
  };
  const card = normalizeDiscoverItem(block, 'log-1');
  assert.equal(card.id, '7408841207268343818');
  assert.equal(card.type, 'radio');
  assert.equal(card.title, '抖音爆火emo曲');
  assert.equal(card.desc, 'emo天花板歌曲');
  assert.equal(card.flowType, 2);
  assert.equal(card.color, 'c86c53');
  assert.equal(card.cover.uri, 'tos-cn-v-2774c002/x');
  assert.equal(card.reqId, 'log-1');
  assert.equal(normalizeDiscoverItem({}), null);
});

test('normalizeDiscoverItems 同时吃 discover view 与 mix 两种结构并保序', () => {
  const mk = id => ({ type: 'discover_radio', inner_block_id: id, resources: [{ resource_id: id, type: 'radio', style: { title: id } }] });
  const view = normalizeDiscoverItems({
    status_info: { log_id: 'r1' },
    blocks: [{ type: 'discover_playlist_mix', inner_block: [mk('a'), mk('b')] }],
  });
  assert.deepEqual(view.items.map(c => c.id), ['a', 'b']);
  assert.equal(view.items[0].reqId, 'r1');
  const mix = normalizeDiscoverItems({ has_more: true, inner_block: [mk('c')] });
  assert.deepEqual(mix.items.map(c => c.id), ['c']);
  assert.equal(mix.hasMore, true);
});

test('normalizeRadioTracks 映射曲目，游标正确', () => {
  const json = {
    has_more: true,
    next_cursor: '1',
    items: [
      { entity: { track_wrapper: { track: {
        id: '123', name: '歌', artists: [{ name: '甲' }], album: { name: '专', url_cover: { uri: 'u' } },
        duration: 100, is_vip: true, bit_rates: [{ quality: 'highest' }], song_maker_team: { lyricists: ['x'] },
      } } } },
      { entity: {} },
    ],
  };
  const out = normalizeRadioTracks(json);
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0].name, '歌');
  assert.deepEqual(out.items[0].artists, ['甲']);
  assert.equal(out.items[0].vip, true);
  assert.equal(out.items[0].lyric, true);
  assert.equal(out.hasMore, true);
  assert.equal(out.nextCursor, '1');
});

test('exposureIds 只留 id 且截到最近 60', () => {
  const items = Array.from({ length: 70 }, (_, i) => ({ id: String(i) })).concat([{}]);
  const ids = exposureIds(items);
  assert.equal(ids.length, 60);
  assert.equal(ids[0], '10');
  assert.equal(ids[59], '69');
});

function feedHarness(api) {
  const state = { mainMode: 'recommend', feed: [], feedMode: '', feedType: 1, sceneModes: [], queue: [] };
  const ctx = vm.createContext({
    state, api, URLSearchParams,
    document: { querySelectorAll: () => [], querySelector: () => null },
    $: () => null,
    setMainMode: mode => { state.mainMode = mode; },
    audio: { play: () => { throw new Error('unexpected autoplay'); } },
    ensureGraph() {}, openNowPlaying() {},
    setQueue: () => { throw new Error('unexpected queue replacement'); },
  });
  vm.runInContext(fs.readFileSync(new URL('./public/js/data.js', import.meta.url), 'utf8'), ctx);
  ctx.api = api;
  ctx.renderFeed = () => { ctx.renders = (ctx.renders || 0) + 1; };
  return ctx;
}

test('a late recommendation cannot redraw another view', async () => {
  let finish;
  const ctx = feedHarness(() => new Promise(resolve => { finish = resolve; }));
  const pending = ctx.loadFeed();
  ctx.state.mainMode = 'playlist';
  finish({ items: [{ id: 'old' }] });
  await pending;
  assert.equal(ctx.renders || 0, 0);
});

test('same-scene requests share one feed load', async () => {
  let calls = 0, finish;
  const ctx = feedHarness(() => { calls++; return new Promise(resolve => { finish = resolve; }); });
  const a = ctx.loadFeed(true);
  const b = ctx.loadFeed(true);
  finish({ items: [{ id: 'one' }] });
  await a;
  assert.equal(calls, 1);
  await b;
  assert.equal(ctx.state.feed[0].id, 'one');
});

test('opening recommendations preserves playback and resets a scene filter', async () => {
  const ctx = feedHarness(async () => ({ items: [{ id: 'new' }] }));
  ctx.state.feedMode = 'familiar';
  ctx.state.feed = [{ id: 'scene' }];
  const queue = [{ id: 'playing' }];
  ctx.state.queue = queue;
  await ctx.openRecommend();
  assert.equal(ctx.state.feedMode, '');
  assert.equal(ctx.state.feed[0].id, 'new');
  assert.equal(ctx.state.queue, queue);
});

test('opening a scene displays recommendations without starting playback', async () => {
  const ctx = feedHarness(async () => ({ items: [{ id: 'scene' }] }));
  ctx.state.mainMode = 'listening';
  await ctx.openSceneFeed('fresh');
  assert.equal(ctx.state.mainMode, 'recommend');
  assert.equal(ctx.state.feedMode, 'fresh');
  assert.equal(ctx.state.feed[0].id, 'scene');
});
