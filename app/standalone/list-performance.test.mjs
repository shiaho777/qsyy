import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const ctx = vm.createContext({ AbortController });
for (const file of ['windowed-list', 'cache-status']) {
  vm.runInContext(fs.readFileSync(new URL('./public/js/' + file + '.js', import.meta.url), 'utf8'), ctx);
}

test('list window covers every visible row through the end with bounded DOM', () => {
  for (const stride of [56, 62, 70]) {
    for (const count of [0, 1, 160, 161, 2000, 10000]) {
      for (const top of [-300, 0, 57, 4900, count * stride - 720, count * stride]) {
        const [a, b] = ctx.rowRange(count, top, 720, stride);
        assert.ok(0 <= a && a <= b && b <= count);
        if (count <= 160) assert.equal(b - a, count);
        else assert.ok(b - a <= 30);
        assert.ok(a <= Math.max(0, Math.floor(top / stride)));
        assert.ok(b >= Math.min(count, Math.ceil((top + 720) / stride)));
      }
    }
  }
});

test('cache queue prioritizes visible tracks, coalesces callers and retries failed batches', async () => {
  const calls = [];
  const known = new Set();
  const queue = ctx.createCacheRequests(async ids => {
    calls.push([...ids]);
    if (calls.length === 1) throw new Error('offline');
    return true;
  }, (ids, data) => { if (data) ids.forEach(id => known.add(id)); }, id => known.has(id));
  const ids = Array.from({ length: 200 }, (_, i) => String(i));
  const drain = queue.request(ids);
  assert.equal(drain, queue.request(['199', '199'], true));
  await drain;
  assert.equal(calls[0][0], '199');
  assert.deepEqual(calls.map(list => list.length), [80, 80, 40]);
  assert.equal(new Set(calls.flat()).size, 200);
  await queue.request(ids);
  assert.equal(known.size, 200);
  assert.equal(calls.length, 4);
});

test('switching views cancels pending cache checks and discards late replies', async () => {
  let finish;
  let calls = 0;
  let updates = 0;
  const queue = ctx.createCacheRequests(async (ids, signal) => {
    calls++;
    await new Promise(resolve => { finish = resolve; });
    assert.equal(signal.aborted, true);
  }, () => updates++, () => false);
  const drain = queue.request(Array.from({ length: 500 }, (_, i) => String(i)));
  await Promise.resolve();
  queue.cancel();
  finish();
  await drain;
  assert.equal(calls, 1);
  assert.equal(updates, 0);
});

test('changing row height preserves the visible position in a long playlist', () => {
  let height = 60;
  const scope = vm.createContext({
    ResizeObserver: class { observe() {} },
    getComputedStyle: () => ({ getPropertyValue: () => String(height), rowGap: '2px' }),
  });
  vm.runInContext(fs.readFileSync(new URL('./public/js/windowed-list.js', import.meta.url), 'utf8'), scope);
  const host = { offsetTop: 200, style: {}, classList: { toggle() {} }, replaceChildren() {}, insertBefore() {} };
  const viewport = { clientHeight: 700, scrollTop: 200 + 62 * 1345, addEventListener() {} };
  const ranges = [];
  const list = scope.windowedList(host, viewport, () => ({ style: {}, classList: { contains: () => false }, remove() {} }), (_, from, to) => ranges.push([from, to]));
  list.show(Array.from({ length: 2000 }, (_, i) => i));
  height = 48;
  list.resize();
  assert.equal(viewport.scrollTop, 200 + 50 * 1345);
  const [from, to] = ranges.at(-1);
  assert.ok(from <= 1345 && to >= 1359 && to - from <= 31);
});
