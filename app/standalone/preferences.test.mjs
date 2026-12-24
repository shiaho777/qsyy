import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';

const read = file => fs.readFileSync(new URL('./public/' + file, import.meta.url), 'utf8');
const markup = read('index.html');

function setup(initial = {}) {
  const storage = new Map(Object.entries(initial));
  const classes = new Set();
  const elements = new Map();
  const $ = id => {
    if (!elements.has(id)) elements.set(id, { value: '', addEventListener() {} });
    return elements.get(id);
  };
  for (const [, id, body] of markup.matchAll(/<select [^>]*id="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    const labels = new Map([...body.matchAll(/<option value="([^"]+)"[^>]*>([^<]*)/g)].map(m => [m[1], m[2]]));
    let value;
    elements.set(id, {
      get value() { return value; },
      set value(v) { value = labels.has(v) ? v : ''; },
      get selectedOptions() { return [{ textContent: labels.get(value) }]; },
    });
  }
  const ctx = vm.createContext({
    $, storage, classes, confirm: () => true, audio: { paused: true },
    state: { current: { title: '歌单' }, queue: [], queueIndex: 0 },
    filteredTracks: query => query === '不存在' ? [] : ['1'],
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    trackWindow: { resize() {} }, stopEqLoop() {}, prefetchNext() {}, updateLeveling() {},
    ls: { get: (k, d) => storage.get(k) ?? d, set: (k, v) => storage.set(k, v) },
    document: {
      querySelectorAll: () => [],
      documentElement: { classList: {
        contains: key => classes.has(key),
        toggle: (key, enabled) => enabled ? classes.add(key) : classes.delete(key),
      } },
    },
  });
  vm.runInContext(read('js/preferences.js'), ctx);
  return ctx;
}

test('stored quality and format remain selected and unsupported preferences fall back', () => {
  const ctx = setup({ fmt: 'mp3', quality: 'medium', density: 'compact', motion: 'reduce' });
  assert.equal(ctx.state.fmt, 'mp3');
  assert.equal(ctx.$('format-label').textContent, 'MP3');
  assert.equal(ctx.state.quality, 'medium');
  assert.equal(ctx.state.preload, true);
  assert.equal(ctx.state.level, false);
  ctx.$('level-mode').value = 'on';
  ctx.$('level-mode').onchange();
  assert.equal(ctx.storage.get('level'), 'on');
  assert.equal(ctx.state.level, true);
  assert.ok(ctx.classes.has('compact'));
  assert.ok(ctx.classes.has('reduce-motion'));
  ctx.$('format-select').value = 'flac';
  ctx.$('format-select').onchange();
  assert.equal(ctx.storage.get('fmt'), 'flac');
  assert.equal(ctx.state.fmt, 'flac');
  const old = setup({ fmt: 'bad', quality: 'invalid', motion: 'unrecognized' });
  assert.equal(old.state.fmt, 'source');
  assert.equal(old.state.quality, 'auto');
  assert.equal(old.$('motion').value, 'system');
});

test('reset only changes the visible preferences and respects cancellation', () => {
  const ctx = setup({ fmt: 'ogg', quality: 'lossless', density: 'compact', motion: 'reduce', preload: 'off', level: 'on', 'update-auto': false, queue: ['2'], 'order-1': ['2', '1'] });
  ctx.confirm = () => false;
  ctx.$('pref-reset').onclick();
  assert.equal(ctx.state.fmt, 'ogg');
  ctx.confirm = () => true;
  ctx.$('pref-reset').onclick();
  assert.equal(ctx.state.fmt, 'source');
  assert.equal(ctx.state.quality, 'auto');
  assert.equal(ctx.storage.get('update-auto'), true);
  assert.equal(ctx.state.preload, true);
  assert.equal(ctx.state.level, false);
  assert.equal(ctx.classes.size, 0);
  assert.deepEqual(ctx.storage.get('queue'), ['2']);
  assert.deepEqual(ctx.storage.get('order-1'), ['2', '1']);
});

test('download actions follow the current track and filtered scope, including pending pages', () => {
  const ctx = setup();
  ctx.updateDownloadSong();
  assert.equal(ctx.$('download-current').disabled, true);
  ctx.state.queue.push({ name: '夜曲', artists: ['A'] });
  ctx.updateDownloadSong();
  assert.equal(ctx.$('download-song').textContent, '夜曲 · A');
  assert.equal(ctx.$('download-current').disabled, false);
  ctx.$('search').value = '不存在';
  ctx.updateDownloadScope();
  assert.equal(ctx.$('download-all').disabled, true);
  assert.equal(ctx.$('download-all-label').textContent, '下载筛选结果');
  ctx.state.current.hasMore = true;
  ctx.updateDownloadScope();
  assert.equal(ctx.$('download-all').disabled, false);
  ctx.state.batchActive = true;
  ctx.updateDownloadScope();
  assert.equal(ctx.$('download-all').disabled, true);
});

test('preference controls are unique and their handlers load after playback', () => {
  const ids = Array.from(markup.matchAll(/\sid="([^"]+)"/g), m => m[1]);
  assert.equal(ids.length, new Set(ids).size);
  for (const id of ['preferences', 'quality-select', 'format-select', 'list-density', 'motion', 'download-all', 'download-current', 'batch-progress']) {
    assert.ok(ids.includes(id));
  }
  assert.ok(markup.indexOf('/js/preferences.js') > markup.indexOf('/js/player.js'));
});
