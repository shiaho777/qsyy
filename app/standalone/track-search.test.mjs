import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('./public/js/track-search.js', import.meta.url), 'utf8');
const search = vm.runInNewContext(source + '\ntrackSearch');
const songs = [
  { id: '1', name: 'Payphone (Live)', artists: ['The Echoes'], album: 'Tonight' },
  { id: '2', name: 'Highway', artists: ['Ava'], album: 'Payphone' },
  { id: '3', name: 'Blue Sky', artists: ['Ava', 'Ben'], album: 'Dawn' },
  { id: '4', name: 'Sunset', artists: ['Ben'], album: 'Dawn' },
  { id: '5', name: 'À Paris', artists: ['Ava'], album: 'Outside' },
  { id: '6', name: '最后一场雨', artists: ['小雨'], album: '四季' },
  { id: '7', name: 'Payphone', artists: ['The Echoes', '小雨'], album: 'Tonight' },
  { id: '8', name: 'One Last Kiss', artists: ['Ava'], album: 'Dawn' },
  { id: '9', name: 'My Payphone', artists: ['The Echoes'], album: 'Best Hits' },
];
const ids = (query, opts) => Array.from(search.find(songs, query, opts), track => track.id);

test('title priority and stable list order do not change the original list', () => {
  assert.deepEqual(ids('payphone'), ['7', '1', '9', '2']);
  assert.deepEqual(ids('payphone', { ranked: false }), ['1', '2', '7', '9']);
  assert.deepEqual(ids('payphone', { field: 'album' }), ['2']);
  assert.deepEqual(ids('payphone', { field: 'title' }), ['7', '1', '9']);
  assert.deepEqual(ids('小雨', { field: 'artist', ranked: false }), ['6', '7']);
  assert.equal(search.find(songs, '   '), songs);
});

test('search combines fields, normalizes accents, punctuation and width, and limits fuzzy matches', () => {
  assert.deepEqual(ids('小雨 ＰＡＹＰＨＯＮＥ'), ['7']);
  assert.deepEqual(ids('Tonight live'), ['1']);
  assert.deepEqual(ids('a-paris'), ['5']);
  assert.deepEqual(ids('最后雨'), ['6']);
  assert.deepEqual(ids('onelastkiss'), ['8']);
  assert.deepEqual(ids('ohne last kiss'), []);
  assert.deepEqual(ids('Ben Outside'), []);
  for (const word of ['payphnoe', 'payphne', 'payphonne', 'payphxne']) {
    assert.deepEqual(ids(word, { field: 'title' }), ['7', '1', '9']);
  }
  assert.deepEqual(ids('payxhxne'), []);
  assert.equal(search.find([{ name: '歌曲1283' }], '歌曲123').length, 0);
  assert.equal(search.find([{ name: 'はな' }], 'ばな').length, 0);
});

test('artist browsing includes collaborations and supports a nested search', () => {
  const artists = search.directory(songs, 'artist');
  assert.equal(artists[0].name, 'Ava');
  assert.equal(artists[0].count, 4);
  const group = artists.find(g => g.name === 'Ben');
  assert.deepEqual(ids('', { group }), ['3', '4']);
  assert.deepEqual(ids('blue', { group }), ['3']);
  assert.deepEqual(ids('Highway', { group }), []);
  assert.equal(search.directory([{ artists: ['Ben', 'BEN', ''] }, {}], 'artist')[0].count, 1);
});

test('album IDs group compilation tracks and missing IDs distinguish unrelated artists', () => {
  const albums = search.directory(songs, 'album');
  const groups = albums.filter(g => g.name === 'Dawn');
  assert.equal(groups.length, 2);
  assert.deepEqual(ids('', { group: groups[0] }), ['3', '8']);
  assert.deepEqual(ids('', { group: groups[1] }), ['4']);
  const compilation = [songs[2], songs[3]].map(t => ({ ...t, albumId: '42' }));
  assert.equal(search.directory(compilation, 'album')[0].count, 2);
  assert.equal(search.directory([{}, { album: ' ' }], 'album').length, 0);
});

test('local search history retains scopes, removes repeats and has a fixed bound', () => {
  let recent = [];
  for (let i = 0; i < 20; i++) recent = search.history(recent, 'A' + i, 'title');
  recent = search.history(recent, ' a18 ', 'title');
  assert.equal(recent.length, 12);
  assert.equal(recent[0].text, 'a18');
  assert.equal(recent[1].text, 'A19');
  assert.equal(recent.at(-1).text, 'A8');
  recent = search.history(recent, 'A18', 'all');
  assert.equal(recent[1].scope, 'title');
  assert.equal(search.history(recent, ' ', 'title'), recent);
});

test('large lists reuse normalized fields and preserve all matches in list order', () => {
  let reads = 0;
  const list = Array.from({ length: 10000 }, (_, i) => ({
    get name() { reads++; return 'Song ' + i; }, artists: ['Ava'], album: 'Test',
  }));
  assert.equal(search.find(list, 'song').length, 10000);
  assert.equal(search.find(list, 'ava 9876')[0], list[9876]);
  assert.equal(search.find(list, 'Test', { field: 'album' }).length, 10000);
  assert.equal(reads, 10000);
});
