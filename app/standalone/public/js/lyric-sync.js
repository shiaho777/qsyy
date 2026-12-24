const lyricSync = (() => {
  const lead = 160;

  function indexAt(lines, ms) {
    let left = 0, right = lines.length;
    while (left < right) {
      const mid = (left + right) >> 1;
      if (lines[mid].ms <= ms) left = mid + 1;
      else right = mid;
    }
    return left - 1;
  }

  function progress(word, ms) {
    if (word.d <= 0) return ms >= word.t ? 1 : 0;
    return Math.max(0, Math.min(1, (ms - word.t) / word.d));
  }

  function parseLrc(text) {
    const lines = new Map();
    for (const raw of String(text || '').split('\n')) {
      const tags = raw.trim().match(/^(?:\[\d+:\d+(?:[.:]\d+)?\])+/)?.[0];
      if (!tags) continue;
      const body = raw.trim().slice(tags.length).trim();
      if (!body) continue;
      for (const [, min, sec, fraction = ''] of tags.matchAll(/\[(\d+):(\d+)(?:[.:](\d+))?\]/g)) {
        const ms = min * 60000 + sec * 1000 + Number(fraction.slice(0, 3).padEnd(3, '0'));
        const line = lines.get(ms);
        if (!line) lines.set(ms, { ms, text: body, dur: 0, words: null });
        else if (line.text !== body && !line.cn) line.cn = body;
      }
    }
    return [...lines.values()].sort((a, b) => a.ms - b.ms);
  }

  function secondary(line, next, visible = {}) {
    if (visible.cn !== false && line.cn) return line.cn;
    if (visible.bg !== false && line.bg?.text) {
      return [line.bg.text, visible.cn !== false && line.bg.cn].filter(Boolean).join(' · ');
    }
    if (visible.roman !== false && line.roman) return line.roman;
    return next?.text || '';
  }

  return {
    indexAt, progress, parseLrc, secondary,
    time: (seconds, offset) => Math.round(seconds * 1000) + lead - offset,
    seek: (ms, offset, duration) => Math.max(0, Math.min((ms + offset - lead) / 1000, duration)),
  };
})();
