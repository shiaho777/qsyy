import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { libraryOverview, hasOtherCopy, removeLibraryTracks, prunePlaylists } from './library-tools.mjs';

function library(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qsyy-library-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (file, data) => fs.writeFileSync(path.join(dir, file), data);
  function add(id, props = {}, bytes = 10) {
    write(id + '.json', JSON.stringify({ trackId: id, name: '晴天', complete: true, ...props }));
    write(id + '.m4a', Buffer.alloc(bytes));
  }
  return { dir, name, add, write };
}

test('overview counts full copies by ID across libraries and actual audio bytes', async t => {
  const a = library(t, 'A'), b = library(t, 'B'), c = library(t, 'C');
  for (const id of ['1', '2', '3', '4', '5', '6']) a.add(id);
  b.add('1', { preview: true });
  b.add('2', { complete: false });
  b.add('3', {}, 0);
  b.add('4', { trackId: '8' });
  b.add('5', { name: '另一个标题' });
  b.add('7');
  b.write('7.part', '123');
  b.write('6.json', '{');
  c.add('5');
  c.add('1', { size: 1000 });
  assert.equal(hasOtherCopy([c.dir], '1'), false);
  c.write('6.json', JSON.stringify({ trackId: '6', complete: true }));
  c.write('notes.m4a', 'ignore');
  const { sets, duplicates } = await libraryOverview([b, c, a]);
  assert.equal(duplicates, 1);
  assert.deepEqual(sets.map(s => s.repeated), [['5'], ['5'], ['5']]);
  assert.deepEqual(sets.map(s => s.size), [60, 53, 20]);
  assert.deepEqual(sets.map(s => s.full), [6, 2, 1]);
  assert.deepEqual(sets.map(s => s.partial), [0, 2, 2]);
  assert.equal(sets[1].unreadable, 2);
  assert.equal(sets[1].preview, 1);
});

test('removing duplicates rechecks the last copy and leaves other libraries and custom files intact', t => {
  const a = library(t, 'A'), b = library(t, 'B');
  for (const id of ['1', '2', '3', '4']) { a.add(id); b.add(id); }
  a.write('cover.jpg', 'cover');
  a.write('1.jpg', 'cover');
  a.write('1.effect.json', '{}');
  a.write('1.part', 'abc');
  a.write('1.lrc', 'lyrics');
  a.write('5.json', '{}');
  removeLibraryTracks(b.dir, ['2'], () => false);
  b.add('3', { preview: true });
  const result = removeLibraryTracks(a.dir, ['1', '1', '2', '3', '4', '5', '../6'], id =>
    id === '4' || !hasOtherCopy([b.dir], id));
  assert.deepEqual(result, { removed: ['1'], skipped: ['2', '3', '4', '5', '../6'] });
  assert.deepEqual(fs.readdirSync(a.dir).sort(), ['1.lrc', '2.json', '2.m4a', '3.json', '3.m4a', '4.json', '4.m4a', '5.json', 'cover.jpg']);
  assert.ok(fs.existsSync(path.join(b.dir, '1.m4a')));
  assert.deepEqual(removeLibraryTracks(a.dir, ['5'], () => false).skipped, ['5']);
});

test('library removal updates every playlist, including imported song objects', () => {
  const set = { playlists: [{ songs: ['2', 1, '3'] }, { songs: [{ id: '1' }, { id: 3 }] }] };
  assert.equal(prunePlaylists(set, ['1']), true);
  assert.deepEqual(set.playlists.map(p => p.songs), [['2', '3'], [{ id: 3 }]]);
  assert.equal(prunePlaylists(set, ['1']), false);
});

function management() {
  const elements = new Map();
  const ctx = vm.createContext({
    state: {}, ls: { set() {} },
    $: id => {
      if (!elements.has(id)) elements.set(id, { value: '', querySelectorAll: () => [], classList: { add() {}, remove() {}, toggle() {} } });
      return elements.get(id);
    },
  });
  for (const name of ['track-search', 'data', 'ordering', 'management']) {
    vm.runInContext(fs.readFileSync(new URL('./public/js/' + name + '.js', import.meta.url), 'utf8'), ctx);
  }
  ctx.rerenderRows = () => {};
  return ctx;
}

test('selection spans filtered results, preserves display order and resets on view change', async () => {
  const ctx = management();
  const tracks = Array.from({ length: 2000 }, (_, i) => ({ id: String(i), name: '歌曲' + i, artists: [] }));
  ctx.state.current = { tracks };
  ctx.startSelection();
  ctx.toggleSelection('1532');
  ctx.$('search').value = '歌曲199';
  await ctx.$('select-results').onclick();
  assert.equal(ctx.selectedTracks().length, 12);
  const ids = ctx.moveSelectedFirst(tracks, ctx.state.selection.ids);
  assert.deepEqual(Array.from(ids.slice(0, 3)), ['199', '1532', '1990']);
  assert.equal(ids[12], '0');
  ctx.endSelection();
  ctx.startSelection(new Map([['199', ['A']], ['1532', ['B']]]));
  await ctx.$('select-results').onclick();
  assert.deepEqual([...ctx.state.selection.ids], ['199']);
  ctx.clearTrackRows = () => {};
  ctx.showSkeleton();
  assert.equal(ctx.state.selection, null);
});

test('artist and album grouping keep ties stable, missing values last', () => {
  const ctx = management();
  ctx.state.current = { tracks: [
    { id: '1', artists: [], album: 'B' }, { id: '2', artists: ['B'], album: 'A' },
    { id: '3', artists: ['A'], album: '' }, { id: '4', artists: ['A'], album: 'A' },
  ] };
  ctx.applySortMode('artist');
  assert.deepEqual([...ctx.state.current.order.ids], ['3', '4', '2', '1']);
  ctx.applySortMode('album');
  assert.deepEqual([...ctx.state.current.order.ids], ['2', '4', '1', '3']);
});

test('download history combines text and status filters', () => {
  const ctx = management();
  const jobs = [{ artist: 'ABC', status: 'completed' }, { title: 'abc', status: 'queued' }, { album: 'Abc', status: 'downloading' }, { title: 'xyz', status: 'waiting' }];
  assert.deepEqual(ctx.filterHistory(jobs, ' abc ', 'completed'), jobs.slice(0, 1));
  assert.deepEqual(ctx.filterHistory(jobs, '', 'active'), jobs.slice(1, 3));
  assert.deepEqual(ctx.filterHistory(jobs, 'BC', ''), jobs.slice(0, 3));
});
