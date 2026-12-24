function createSeekControls(media, refresh) {
  let active = null;
  const bars = [];
  const ready = () => Number.isFinite(media.duration) && media.duration > 0;
  const clamp = value => Math.min(media.duration, Math.max(0, value));

  function reset() {
    active = null;
    for (const bar of bars) {
      bar.classList.remove('dragging');
      delete bar.dataset.preview;
    }
  }

  function bind(root, fill, thumb) {
    bars.push(root);
    function paint(position, duration) {
      const total = Number.isFinite(duration) && duration > 0 ? duration : 0;
      const current = Math.min(total, Math.max(0, position || 0));
      const width = total ? (current / total * 100).toFixed(2) + '%' : '0%';
      fill.style.width = width;
      thumb.style.left = width;
      const enabled = ready();
      root.tabIndex = enabled ? 0 : -1;
      root.setAttribute('aria-disabled', String(!enabled));
      root.setAttribute('aria-valuemax', String(Math.floor(total)));
      root.setAttribute('aria-valuenow', String(Math.floor(current)));
      root.setAttribute('aria-valuetext', fmtTime(current * 1000) + ' / ' + fmtTime(total * 1000));
      if (!enabled) delete root.dataset.preview;
    }
    function pointerTime(event) {
      const rect = root.getBoundingClientRect();
      const ratio = rect.width ? (event.clientX - rect.left) / rect.width : 0;
      return clamp(ratio * media.duration);
    }
    function preview(event) {
      const time = pointerTime(event);
      root.style.setProperty('--preview-x', time / media.duration * 100 + '%');
      root.dataset.preview = fmtTime(time * 1000);
      if (active) {
        active.time = time;
        refresh(time);
      }
    }
    const owns = event => active?.root === root && active.id === event.pointerId;
    root.addEventListener('pointerdown', event => {
      if (active || event.button !== 0 || !ready()) return;
      root.setPointerCapture(event.pointerId);
      active = { root, id: event.pointerId };
      root.classList.add('dragging');
      preview(event);
    });
    root.addEventListener('pointermove', event => {
      if (!ready()) return;
      if (active ? owns(event) : event.pointerType === 'mouse') preview(event);
    });
    root.addEventListener('pointerleave', () => {
      if (active?.root !== root) delete root.dataset.preview;
    });
    function finish(event) {
      if (!owns(event)) return;
      reset();
      if (event.type === 'pointerup' && ready()) media.currentTime = pointerTime(event);
      refresh(media.currentTime);
    }
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) root.addEventListener(type, finish);
    root.addEventListener('keydown', event => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      const steps = { ArrowLeft: -5, ArrowRight: 5, ArrowUp: 5, ArrowDown: -5, PageUp: 30, PageDown: -30 };
      const key = event.key;
      if (!Object.hasOwn(steps, key) && key !== 'Home' && key !== 'End') return;
      event.preventDefault();
      if (active || !ready()) return;
      delete root.dataset.preview;
      media.currentTime = key === 'Home' ? 0 : key === 'End' ? media.duration : clamp(media.currentTime + steps[key]);
      refresh(media.currentTime);
    });
    paint(0, 0);
    return paint;
  }

  return { bind, reset, get position() { return active?.time ?? null; } };
}
