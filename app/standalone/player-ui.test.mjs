import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';

function setup() {
  const images = [];
  const props = new Map();
  const pixels = new Uint8ClampedArray(50 * 50 * 4);
  for (let i = 0; i < pixels.length; i += 4) pixels.set([240, 50, 80, 255], i);
  const ctx = vm.createContext({
    Image: class { constructor() { images.push(this); } },
    document: {
      body: { classList: { add() {} } },
      getElementById() {}, addEventListener() {},
      documentElement: { style: {
        setProperty: (k, v) => props.set(k, v),
        removeProperty: k => props.delete(k),
      } },
      createElement: () => ({
        getContext: () => ({ drawImage() {}, getImageData: () => ({ data: pixels }) }),
      }),
    },
  });
  for (const name of ['core', 'cover-theme', 'data', 'seekbar']) {
    vm.runInContext(fs.readFileSync(new URL('./public/js/' + name + '.js', import.meta.url), 'utf8'), ctx);
  }
  return { ctx, props, images };
}

test('missing artwork falls back to the original disc without changing media URLs', () => {
  const { ctx } = setup();
  const track = { id: '1', album: 'Dawn' };
  assert.equal(ctx.trackCoverUrl(track, 600), '');
  assert.equal(ctx.heroArtwork({}, track), '/icons/record.svg');
  assert.equal(ctx.heroArtwork({ coverUrl: 'library' }, track), 'library');
  assert.equal(ctx.heroArtwork({ coverUrl: 'library' }, { coverLocal: 'real' }), 'real');
});

test('a stale image cannot overwrite the current palette and failed covers reset it', () => {
  const { ctx, images, props } = setup();
  ctx.applyCoverGlow('first');
  ctx.applyCoverGlow('second');
  images[1].onload();
  assert.ok(props.get('--accent').startsWith('rgb('));
  images[0].onerror();
  assert.equal(props.size, 5);
  ctx.applyCoverGlow('');
  images[0].onload();
  assert.equal(props.size, 0);
  ctx.applyCoverGlow('third');
  images[2].onload();
  ctx.applyCoverGlow('broken');
  images[3].onerror();
  assert.equal(props.size, 0);
});

test('total duration is withheld while tracks are missing or durations are unknown', () => {
  const { ctx } = setup();
  const tracks = [{ duration: 3600000 }, { duration: 125000 }];
  assert.equal(ctx.collectionTime({ tracks }), '1 小时 2 分钟');
  assert.equal(ctx.collectionTime({ tracks, hasMore: true }), '');
  assert.equal(ctx.collectionTime({ tracks: [...tracks, { duration: 0 }] }), '');
});

function seekFixture() {
  const { ctx } = setup();
  const media = { duration: 90, currentTime: 9 };
  const controls = ctx.createSeekControls(media, t => paint(t, media.duration));
  const listeners = {};
  const root = {
    style: { setProperty() {} }, dataset: {}, classList: { add() {}, remove() {} },
    setPointerCapture() {}, getBoundingClientRect: () => ({ left: 5, width: 100 }),
    addEventListener: (type, callback) => { listeners[type] = callback; },
    setAttribute: (key, value) => { root[key] = value; },
  };
  const paint = controls.bind(root, { style: {} }, { style: {} });
  const send = (type, event = {}) => listeners[type]({
    type, pointerType: 'mouse', button: 0, pointerId: 1, clientX: 55, preventDefault() {}, ...event,
  });
  return { controls, media, root, send, paint };
}

test('hover only previews, cancelled or obsolete drags never commit a seek', () => {
  const { controls, media, root, send } = seekFixture();
  send('pointermove');
  assert.equal(root.dataset.preview, '0:45');
  assert.equal(media.currentTime, 9);
  assert.equal(controls.position, null);
  send('pointerleave');
  assert.equal(root.dataset.preview, undefined);
  send('pointerdown');
  send('pointerup', { pointerId: 2 });
  assert.equal(controls.position, 45);
  assert.equal(root['aria-valuenow'], '45');
  send('pointercancel');
  assert.equal(root['aria-valuenow'], '9');
  send('pointerdown');
  controls.reset();
  send('pointerup');
  assert.equal(media.currentTime, 9);
  assert.equal(root.dataset.preview, undefined);
  send('pointerdown');
  send('pointerup', { clientX: 200 });
  assert.equal(media.currentTime, 90);
});

test('keyboard seek clamps at both ends, preserves track shortcuts and disables invalid durations', () => {
  const { media, root, send, paint } = seekFixture();
  send('keydown', { key: 'ArrowRight', ctrlKey: true });
  assert.equal(media.currentTime, 9);
  send('keydown', { key: 'ArrowLeft' });
  assert.equal(media.currentTime, 4);
  send('keydown', { key: 'PageDown' });
  assert.equal(media.currentTime, 0);
  send('keydown', { key: 'End' });
  assert.equal(root['aria-valuetext'], '1:30 / 1:30');
  send('keydown', { key: 'Home' });
  assert.equal(media.currentTime, 0);
  for (const duration of [NaN, Infinity, 0]) {
    media.duration = duration;
    paint(0, duration);
    send('pointerdown');
    send('keydown', { key: 'ArrowRight' });
    assert.equal(root.tabIndex, -1);
    assert.equal(media.currentTime, 0);
    assert.equal(root.dataset.preview, undefined);
  }
});
