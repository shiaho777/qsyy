function rowRange(count, offset, height, stride) {
  if (count <= 160) return [0, count];
  const first = Math.min(count - 1, Math.max(0, Math.floor(offset / stride)));
  const end = Math.ceil((Math.max(offset, 0) + height) / stride);
  return [Math.max(0, first - 8), Math.min(count, Math.max(end, first + 1) + 8)];
}

function windowedList(host, viewport, makeRow, onRender) {
  let items = [];
  let frame = 0;
  let start = 0;
  let end = 0;
  let stride = 0;
  const mounted = new Map();

  function paint(reset = false) {
    if (!items.length || !viewport.clientHeight) return;
    if (!stride) {
      const css = getComputedStyle(host);
      stride = parseFloat(css.getPropertyValue('--row-height')) + (parseFloat(css.rowGap) || 0);
    }
    const offset = viewport.scrollTop - host.offsetTop;
    const [from, to] = rowRange(items.length, offset, viewport.clientHeight, stride);
    if (!reset && from === start && to === end) return;
    start = from;
    end = to;
    host.style.paddingTop = from * stride + 'px';
    host.style.paddingBottom = (items.length - to) * stride + 'px';
    for (const [index, row] of mounted) {
      if (index >= from && index < to && row.item === items[index]) continue;
      if (!reset && row.el.classList.contains('dragging')) {
        row.el.style.position = 'absolute';
        row.el.style.top = index * stride + 'px';
        continue;
      }
      row.el.remove();
      mounted.delete(index);
    }
    let anchor = null;
    for (let i = to - 1; i >= from; i--) {
      let row = mounted.get(i);
      if (!row) {
        const el = makeRow(items[i], i);
        row = { el, item: items[i] };
        mounted.set(i, row);
        host.insertBefore(el, anchor);
      } else if (row.el.style.position) {
        row.el.style.position = '';
        row.el.style.top = '';
        host.insertBefore(row.el, anchor);
      }
      anchor = row.el;
    }
    onRender?.(items, from, to);
  }

  function schedule() {
    if (frame || !items.length) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      paint();
    });
  }

  viewport.addEventListener('scroll', schedule, { passive: true });
  new ResizeObserver(() => {
    stride = 0;
    if (items.length) paint(true);
  }).observe(viewport);

  function clear() {
    items = [];
    mounted.clear();
    host.replaceChildren();
    host.style.paddingTop = host.style.paddingBottom = '';
    start = end = stride = 0;
  }

  function show(list, focus = -1) {
    if (!list.length) { clear(); return; }
    if (!items.length) host.replaceChildren();
    items = list;
    host.classList.toggle('windowed', items.length > 160);
    paint(true);
    if (focus >= 0 && stride) {
      const target = focus * stride;
      const top = viewport.scrollTop;
      if (target < top || target + stride > top + viewport.clientHeight) {
        viewport.scrollTop = Math.max(0, target - (viewport.clientHeight - stride) / 2);
        paint();
      }
    }
  }

  function resize() {
    if (!items.length) return;
    const offset = viewport.scrollTop - host.offsetTop;
    const index = stride && offset > 0 ? offset / stride : 0;
    stride = 0;
    paint(true);
    if (index && stride) {
      viewport.scrollTop = host.offsetTop + index * stride;
      paint();
    }
  }

  return { show, clear, resize };
}
