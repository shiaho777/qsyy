import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { createLyricPicks } from './lyric-picks.mjs';

const script = fs.readFileSync(new URL('./public/js/lyric-sync.js', import.meta.url), 'utf8');
const sync = vm.runInNewContext(script + '\nlyricSync');

test('word seeking inverts the display clock for both signs of lyric offset', () => {
  const lines = [{ ms: 2000 }, { ms: 2040 }, { ms: 2070 }];
  for (const offset of [-750, 0, 100, 250, 350, 10000]) {
    const position = sync.seek(2050, offset, 90);
    const ms = sync.time(position, offset);
    assert.equal(ms, 2050);
    assert.equal(sync.indexAt(lines, ms), 1);
  }
  assert.equal(sync.indexAt(lines, 1999), -1);
  assert.equal(sync.indexAt(lines, 2070), 2);
  assert.equal(sync.indexAt([], 5000), -1);
  assert.equal(sync.seek(0, -10000, 90), 0);
  assert.equal(sync.seek(90000, 10000, 90), 90);
});

test('karaoke progress clamps at both ends, reverses and handles instantaneous words', () => {
  const word = { t: 1000, d: 250 };
  assert.deepEqual([999, 1000, 1125, 1250, 1300, 1001].map(ms => sync.progress(word, ms)), [0, 0, .5, 1, 1, .004]);
  assert.equal(sync.progress({ t: 1000, d: 0 }, 1000), 1);
  assert.equal(sync.progress({ t: 1000, d: 0 }, 999), 0);
});

test('LRC fallback orders multiple tags and aligns non-adjacent translations', () => {
  const lines = sync.parseLrc('[00:02.5][00:01.0509]blue\n[00:03]sky\n[00:01.05]蓝\n[00:02:500]蓝');
  assert.deepEqual(Array.from(lines, l => [l.ms, l.text, l.cn]), [[1050, 'blue', '蓝'], [2500, 'blue', '蓝'], [3000, 'sky', undefined]]);
});

test('desktop secondary line respects each hidden layer including backing translations', () => {
  const line = { cn: '天空', bg: { text: 'la', cn: '啦' }, roman: 'skai' };
  const next = { text: 'next' };
  assert.equal(sync.secondary(line, next), '天空');
  assert.equal(sync.secondary(line, next, { cn: false }), 'la');
  assert.equal(sync.secondary(line, next, { cn: false, bg: false }), 'skai');
  assert.equal(sync.secondary(line, next, { cn: false, bg: false, roman: false }), 'next');
  assert.equal(sync.secondary({}, null), '');
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qsyy-picks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fetchLyrics = async (id, meta, { file }) => file === 'missing' ? null : {
    v: 2, lrc: '[00:01]' + file, lines: [{ ms: 1000, text: file, words: [{ w: file, t: 1000, d: 500 }] }],
  };
  return { dir, picks: createLyricPicks(dir, fetchLyrics) };
}

test('preview is read-only, selection survives restart and reset affects one store only', async t => {
  const { dir, picks } = fixture(t);
  await picks.preview('1', '甲', 'a.ttml');
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(picks.select('1', '乙', 'a.ttml').ok, false);
  assert.equal(picks.select('2', '甲', 'a.ttml').ok, false);
  assert.equal(picks.select('1', '甲', 'a.ttml', 'author').manual, true);
  await picks.preview('1', '乙', 'b.ttml');
  picks.select('1', '乙', 'b.ttml');
  await picks.preview('1', '甲', 'c.ttml');
  const reloaded = createLyricPicks(dir);
  assert.equal(reloaded.read('1', '甲').ttmlAuthor, 'author');
  assert.equal(reloaded.read('1', '甲').lrc, '[00:01]a.ttml');
  assert.equal(reloaded.read('1', ''), null);
  reloaded.select('1', '甲', '');
  assert.equal(reloaded.read('1', '甲'), null);
  assert.equal(reloaded.read('1', '乙').ttmlFile, 'b.ttml');
});

test('invalid, missing and evicted previews cannot overwrite a saved pick', async t => {
  const { picks } = fixture(t);
  await picks.preview('1', '', 'original');
  picks.select('1', '', 'original');
  assert.equal((await picks.preview('1', '', '../bad')).ok, false);
  assert.equal((await picks.preview('1', '', 'missing')).ok, false);
  for (let i = 0; i < 13; i++) await picks.preview('1', '', String(i));
  assert.equal(picks.select('1', '', '0').error, 'preview-expired');
  assert.equal(picks.read('1', '').ttmlFile, 'original');
});
