import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';

function setup(api) {
  const paths = [];
  function node() {
    return {
      gain: {}, links: new Set(),
      connect(target) { this.links.add(target); },
      disconnect() { this.links.clear(); },
    };
  }
  class Context {
    destination = node();
    createGain = node;
    createAnalyser() { return { ...node(), frequencyBinCount: 64 }; }
    createMediaElementSource() { paths.push(node()); return paths.at(-1); }
    createDynamicsCompressor() {
      return { ...node(), threshold: {}, knee: {}, ratio: {}, attack: {}, release: {} };
    }
  }
  const ctx = vm.createContext({
    state: { queue: [{ id: '1' }, { id: '2' }], queueIndex: 0, trackEffects: [] },
    api, requestAnimationFrame: () => 1, window: { AudioContext: Context }, $: () => null, toast() {}, ls: { set() {} },
    document: { documentElement: { classList: { contains: () => false } } },
    audio: { paused: true, volume: 0.42 }, trackController: new AbortController(),
  });
  for (const script of ['effects', 'equalizer']) {
    vm.runInContext(fs.readFileSync(new URL('./public/js/' + script + '.js', import.meta.url), 'utf8'), ctx);
  }
  ctx.ensureGraph();
  return { ctx, paths, read: source => vm.runInContext(source, ctx) };
}

const effect = gain_db => ({ key: 'intelligent', config: { chains: [{ nodes: [{ type: 'gain', gain_db }] }] } });

test('intelligent parameters refresh per track and a missing profile preserves the preference', async () => {
  const { ctx, paths, read } = setup(async path => ({ effects: [effect(path.endsWith('1') ? -6 : -12)] }));
  ctx.state.effect = 'intelligent';
  const refresh = () => ctx.refreshTrackEffects(ctx.trackController.signal);
  await refresh();
  assert.ok(Math.abs(read('effectChain.input.gain.value') - 0.5012) < 0.001);
  ctx.state.queueIndex = 1;
  await refresh();
  assert.ok(Math.abs(read('effectChain.input.gain.value') - 0.2512) < 0.001);
  ctx.api = async () => { throw new Error('offline'); };
  await refresh();
  assert.equal(ctx.state.effect, 'intelligent');
  assert.equal(ctx.state.effectOn, false);
  assert.ok(paths[0].links.has(read('outputTap')));
  assert.equal(paths.length, 1);
});

test('late configuration cannot replace a new selection and broken chains restore the direct path', async () => {
  let finish;
  const { ctx, paths, read } = setup(() => new Promise(resolve => { finish = resolve; }));
  ctx.state.trackEffects = [
    { key: 'intelligent', configUrl: 'test' },
    { ...effect(-3), key: 'preset' },
    { key: 'broken', config: { chains: [{ nodes: [{ type: 'equalizer', presets: [{ band_params: [null] }] }] }] } },
  ];
  const old = ctx.applyEffect('intelligent');
  await ctx.applyEffect('preset');
  const active = read('effectChain.input');
  finish(effect(-9).config);
  await old;
  assert.equal(read('effectChain.input'), active);
  assert.equal(ctx.state.effect, 'preset');
  await ctx.applyEffect('broken');
  assert.equal(ctx.state.effectOn, false);
  assert.deepEqual([...paths[0].links], [read('outputTap')]);
  assert.equal(active.links.size, 0);
  assert.equal(paths.length, 1);
});

test('leveling uses a single output path independent of user volume and effects', async () => {
  const { ctx, paths, read } = setup();
  const tap = read('outputTap');
  assert.deepEqual([...tap.links], [read('analyser')]);
  ctx.state.level = true;
  ctx.updateLeveling();
  ctx.state.trackEffects = [effect(-6)];
  await ctx.applyEffect('intelligent');
  ctx.updateLeveling();
  assert.deepEqual([...tap.links], [read('levelCompressor')]);
  assert.deepEqual([...read('levelTrim').links], [read('analyser')]);
  assert.ok(read('levelTrim.gain.value') < 1);
  assert.equal(ctx.audio.volume, 0.42);
  ctx.state.level = false;
  ctx.updateLeveling();
  assert.deepEqual([...tap.links], [read('analyser')]);
  assert.equal(read('levelTrim.links.size'), 0);
  assert.equal(ctx.state.effectOn, true);
  assert.equal(paths.length, 1);
});
