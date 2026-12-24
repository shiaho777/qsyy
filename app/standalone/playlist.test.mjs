import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';

function harness(fetch) {
  const elements = new Map();
  const storage = new Map();
  const state = {
    current: { id: '1', tracks: [], cursor: '', hasMore: true },
    cacheStatus: new Map(), storeProgress: new Map(), queue: [],
  };
  const ctx = vm.createContext({
    state, fetch, URLSearchParams, toast() {}, decoratePlayingRow() {},
    ls: { get: k => storage.get(k), set: (k, v) => storage.set(k, v) },
    $: id => {
      if (!elements.has(id)) elements.set(id, { value: '' });
      return elements.get(id);
    },
  });
  for (const file of ['track-search', 'data', 'ordering', 'queue']) {
    vm.runInContext(fs.readFileSync(new URL('./public/js/' + file + '.js', import.meta.url), 'utf8'), ctx);
  }
  ctx.rerenderRows = () => { state.current.rendered = ctx.visibleTracks().length; };
  return ctx;
}

function page(start, count, next) {
  const media_resources = Array.from({ length: count }, (_, i) => {
    const id = String(start + i);
    return { type: 'track', entity: { track_wrapper: { track: { id, name: '电台' + id } } } };
  });
  return { ok: true, json: () => ({ media_resources, has_more: !!next, next_cursor: next }) };
}

test('full playlist operations share in-flight pages and search beyond the first 100 tracks', async () => {
  let calls = 0;
  const ctx = harness(() => ++calls === 1 ? page(1, 100, '100') : page(101, 50));
  const results = await Promise.all([ctx.loadMore(), ctx.loadAllTracks(), ctx.loadAllTracks()]);
  assert.deepEqual(results, [true, true, true]);
  assert.equal(calls, 2);
  assert.equal(ctx.state.current.tracks.length, 150);
  ctx.$('search').value = '电台145';
  await ctx.searchPlaylist();
  assert.equal(ctx.visibleTracks()[0].id, '145');
  ctx.$('search').value = '';
  await ctx.searchPlaylist();
  assert.equal(ctx.state.current.rendered, 150);
});

test('pagination stops on error or repeated cursor and can retry without duplicates', async () => {
  let calls = 0;
  const ctx = harness(() => [page(1, 1, 'next'), { ok: false, status: 503 }, page(2, 1, 'next'), page(2, 1)][calls++]);
  assert.equal(await ctx.loadAllTracks(), false);
  assert.equal(calls, 2);
  assert.equal(await ctx.loadAllTracks(), false);
  assert.equal(ctx.state.current.tracks.length, 1);
  assert.equal(await ctx.loadAllTracks(), true);
  assert.equal(ctx.state.current.tracks.length, 2);
});

test('leaving the playlist discards late page and sort results', async () => {
  const ctx = harness(() => page(1, 1));
  ctx.ls.set('order-1', { mode: 'az' });
  const pending = ctx.restorePlaylistOrder();
  ctx.state.current = { id: '2', tracks: [] };
  await pending;
  assert.deepEqual(ctx.state.current, { id: '2', tracks: [] });
});

test('sync failure keeps the active list and local order', async () => {
  const ctx = harness(url => url.startsWith('/api/playlists')
    ? { ok: true, json: () => ({ playlists: [{ id: '1', title: 'A' }] }) }
    : { ok: false, status: 503 });
  ctx.state.playlists = [{ id: '1', title: 'old' }];
  ctx.ls.set('order-1', { mode: 'az' });
  const before = ctx.state.current;
  await assert.rejects(ctx.loadPlaylists(true, true), /503/);
  assert.equal(ctx.state.current, before);
  assert.equal(ctx.state.playlists[0].title, 'old');
  assert.equal(ctx.ls.get('order-1').mode, 'az');
});

test('batch eligibility requires a complete non-preview source', () => {
  const { state, isFullCache } = harness();
  const t = { id: '10' };
  state.cacheStatus.set(t.id, { ready: true, isPreview: true });
  assert.equal(isFullCache(t), false);
  state.storeProgress.set(t.id, { complete: true, preview: false });
  assert.equal(isFullCache(t), true);
  state.storeProgress.set(t.id, { complete: true, preview: true });
  state.cacheStatus.set(t.id, { ready: true });
  assert.equal(isFullCache(t), true);
  assert.equal(isFullCache({ id: '11', storeSrc: '/local', preview: true }), false);
  assert.equal(isFullCache({ id: '12', storeSrc: '/local' }), true);
});

test('resume the saved track by ID in another view even if earlier tracks disappeared', async () => {
  const ctx = harness(url => {
    assert.match(url, /^\/api\/playlist\/2\?/);
    return url.includes('cursor=next') ? page(145, 1) : page(2, 1, 'next');
  });
  ctx.ls.set('queue', { playlistId: '2', context: 'playlist', ids: ['1', '145', '2'], index: 1 });
  ctx.ls.set('lastTrack', { playlistId: '2', trackId: '145', position: 37 });
  const starts = [];
  ctx.startCurrent = (...args) => starts.push(args);
  ctx.pushPlayerQueue = () => {};
  await ctx.restoreQueue();
  assert.deepEqual(starts, [[false, 37]]);
  assert.equal(ctx.state.current.id, '1');
  assert.equal(ctx.state.queue[ctx.state.queueIndex].id, '145');
  ctx.persistQueue();
  ctx.savePosition(42);
  assert.equal(ctx.ls.get('queue').playlistId, '2');
  assert.equal(ctx.ls.get('lastTrack').playlistId, '2');
  assert.equal(ctx.ls.get('lastTrack').position, 42);
});

test('a slow restore never replaces a newly selected track', async () => {
  const ctx = harness(() => page(1, 2));
  ctx.ls.set('queue', { playlistId: '2', ids: ['1'], index: 0 });
  const pending = ctx.restoreQueue();
  ctx.state.queue = [{ id: 'manual' }];
  await pending;
  assert.equal(ctx.state.queue[0].id, 'manual');
});

test('recommendation queues restore their original tracks without playlist requests', async () => {
  const ctx = harness(() => { throw new Error('unexpected playlist request'); });
  ctx.ls.set('queue', { playlistId: 'recommend:fresh', context: 'recommend', ids: ['5'], trackId: '5', tracks: [{ id: '5', name: '推荐曲目' }] });
  ctx.ls.set('lastTrack', { playlistId: 'recommend:fresh', trackId: '5', position: 12 });
  const starts = [];
  ctx.startCurrent = (...args) => starts.push(args);
  await ctx.restoreQueue();
  assert.deepEqual(starts, [[false, 12]]);
  assert.equal(ctx.state.queueContext, 'recommend');
  assert.equal(ctx.state.queue[0].name, '推荐曲目');
});

test('boot restoration cannot restart the same track selected during loading', async () => {
  let finish;
  const ctx = harness(() => new Promise(resolve => { finish = resolve; }));
  ctx.ls.set('queue', { playlistId: '2', context: 'playlist', ids: ['1'], trackId: '1' });
  let starts = 0;
  ctx.startCurrent = () => { starts++; };
  const pending = ctx.restoreQueue();
  ctx.state.queue = [{ id: '1' }];
  finish(page(1, 1));
  await pending;
  assert.equal(starts, 0);
  assert.equal(ctx.state.queue[0].id, '1');
});

test('a removed current track cannot transfer its time to a different song', async () => {
  const ctx = harness(() => page(2, 2));
  ctx.ls.set('queue', { playlistId: '2', ids: ['1', '2'], index: 0 });
  ctx.ls.set('lastTrack', { playlistId: '2', trackId: '1', position: 37 });
  await ctx.restoreQueue();
  assert.equal(ctx.state.queue.length, 0);
});

function playerHarness(count = 10) {
  const ctx = harness();
  const list = Array.from({ length: count }, (_, i) => ({ id: String(i + 1), name: '歌曲' + (i + 1) }));
  Object.assign(ctx.state, { repeat: 'off', shuffle: false, current: { id: '1', tracks: list } });
  const started = [];
  Object.assign(ctx, {
    startCurrent: (...args) => started.push(args), pushPlayerQueue() {}, updateQueueView() {},
    updateModeButtons() {}, prefetchNext() {}, pushNowPlaying() {},
  });
  return { ctx, state: ctx.state, list, started };
}

test('shuffle follows the displayed order once, goes back in history and restores original order', () => {
  const { ctx, state, list, started } = playerHarness(2000);
  ctx.setQueue(list, 432);
  ctx.toggleShuffle(true);
  assert.equal(state.queue[0], list[432]);
  const heard = new Set([state.queue[0]]);
  while (ctx.queueTarget(1)) {
    const next = ctx.queueTarget(1);
    assert.ok(ctx.advanceQueue(1));
    assert.equal(state.queue[state.queueIndex], next.queue[next.index]);
    heard.add(state.queue[state.queueIndex]);
  }
  assert.equal(heard.size, 2000);
  assert.equal(ctx.advanceQueue(1), false);
  const previous = state.queue[1998];
  ctx.advanceQueue(-1);
  assert.equal(state.queue[state.queueIndex], previous);
  ctx.toggleShuffle(false);
  assert.deepEqual(state.queue, list);
  assert.equal(state.queue[state.queueIndex], previous);
  assert.deepEqual(started, [[true]]);
});

test('shuffled repeat plans a stable next round and supports reversing across the boundary', () => {
  const { ctx, state, list } = playerHarness();
  state.repeat = 'all';
  state.shuffle = true;
  ctx.setQueue(list, -1);
  state.queueIndex = list.length - 1;
  const old = state.queue;
  const plan = ctx.queueTarget(1);
  assert.equal(ctx.queueTarget(1).queue, plan.queue);
  assert.notEqual(plan.queue[0], old.at(-1));
  ctx.advanceQueue(1);
  assert.equal(state.queue, plan.queue);
  assert.equal(state.queueIndex, 0);
  ctx.advanceQueue(-1);
  assert.equal(state.queue, old);
  assert.equal(state.queueIndex, list.length - 1);
  ctx.advanceQueue(1);
  assert.equal(state.queue, plan.queue);
});

test('queue edits do not restart playback or alter the playlist and persist across reload', async () => {
  const { ctx, state, list, started } = playerHarness();
  ctx.setQueue(list, 3);
  ctx.savePosition(37);
  ctx.editQueue(3, 'remove');
  ctx.editQueue(0, 'next');
  ctx.editQueue(0, 'remove');
  assert.equal(state.queue.length, 9);
  assert.equal(list.length, 10);
  assert.equal(state.queue[state.queueIndex], list[3]);
  assert.equal(state.queue[state.queueIndex + 1], list[0]);
  assert.deepEqual(started, [[true]]);
  state.queue = [];
  await ctx.restoreQueue();
  assert.equal(state.queue[state.queueIndex], list[3]);
  assert.equal(state.queue[state.queueIndex + 1], list[0]);
  assert.equal(state.queue.length, 9);
  assert.deepEqual(started, [[true], [false, 37]]);
});

test('turning shuffle off after reload preserves explicit queue edits', async () => {
  const { ctx, state, list } = playerHarness();
  ctx.setQueue(list, 3);
  ctx.toggleShuffle(true);
  ctx.editQueue(state.queue.indexOf(list[8]), 'next');
  ctx.editQueue(state.queue.indexOf(list[0]), 'remove');
  state.queue = [];
  await ctx.restoreQueue();
  ctx.toggleShuffle(false);
  assert.deepEqual(Array.from(state.queue, t => t.id), ['2', '3', '4', '9', '5', '6', '7', '8', '10']);
  assert.equal(state.queue[state.queueIndex], list[3]);
});

test('empty and single track shuffle never loop while choosing the next song', () => {
  const { ctx, state, list } = playerHarness(1);
  ctx.toggleShuffle(true);
  assert.equal(ctx.queueTarget(1), null);
  ctx.setQueue(list, 0);
  assert.equal(ctx.advanceQueue(1), false);
  state.repeat = 'all';
  assert.equal(ctx.advanceQueue(1), true);
  assert.equal(state.queue[0], list[0]);
});

test('removing library tracks prunes upcoming songs from both shuffled and original queues', () => {
  const { ctx, state, list } = playerHarness();
  ctx.setQueue(list, 3);
  ctx.toggleShuffle(true);
  ctx.pruneLibraryQueue(['1', '2', '4', '9']);
  assert.equal(state.queue[state.queueIndex], list[3]);
  assert.equal(state.queue.length, 7);
  ctx.toggleShuffle(false);
  assert.deepEqual(Array.from(state.queue, t => t.id), ['3', '4', '5', '6', '7', '8', '10']);
  assert.equal(state.queue[state.queueIndex], list[3]);
});

test('replacing a search while loading stops the stale scan and reuses the pending page', async () => {
  let release;
  let calls = 0;
  const ctx = harness(() => ++calls === 1 ? new Promise(resolve => { release = resolve; }) : page(101, 50));
  ctx.$('search').value = '电台23';
  const pending = ctx.searchPlaylist();
  ctx.$('search').value = '';
  await ctx.searchPlaylist();
  release(page(1, 100, '100'));
  await pending;
  assert.equal(calls, 1);
  assert.equal(ctx.visibleTracks().length, 100);
  ctx.$('search').value = '电台145';
  await ctx.searchPlaylist();
  assert.equal(calls, 2);
  assert.deepEqual(Array.from(ctx.visibleTracks(), t => t.id), ['145']);
});

test('changing group or field cancels an in-flight action even if the input is unchanged', () => {
  const ctx = harness(() => page(1, 1));
  const first = ctx.currentSearch();
  ctx.state.current.search = { field: 'artist' };
  assert.equal(first(), false);
  const second = ctx.currentSearch();
  ctx.state.current.search = { group: { kind: 'artist', key: 'ava' } };
  assert.equal(second(), false);
  const third = ctx.currentSearch();
  ctx.state.selection = { only: new Map() };
  assert.equal(third(), false);
});
