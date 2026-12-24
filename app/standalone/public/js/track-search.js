const trackSearch = (() => {
  const index = new WeakMap();
  const clean = s => String(s ?? '').normalize('NFKC').trim().toLowerCase();
  const fold = s => clean(s).normalize('NFD').replace(/(\p{Script=Latin})\p{M}+/gu, '$1').normalize('NFC')
    .replace(/[\s\p{P}\p{S}]+/gu, ' ').trim();

  function field(value) {
    const words = fold(value);
    return { text: words.replaceAll(' ', '') || clean(value), words: words.split(' ') };
  }

  function describe(track) {
    let info = index.get(track);
    if (!info) {
      info = {
        title: field(track.name),
        artist: field((track.artists || []).join(' ')),
        album: field(track.album),
      };
      index.set(track, info);
    }
    return info;
  }

  function oneEdit(a, b) {
    if (Math.abs(a.length - b.length) > 1) return false;
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    if (a.length !== b.length) return a.length > b.length
      ? a.slice(i + 1) === b.slice(i) : b.slice(i + 1) === a.slice(i);
    return a.slice(i + 1) === b.slice(i + 1)
      || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
  }

  function partial(part, term, typo) {
    const { text, words } = part;
    if (text === term) return 90;
    if (text.startsWith(term)) return 70;
    if (text.includes(term)) return 55;
    if (typo && oneEdit(term, text)) return 24;
    if (typo && words.some(word => oneEdit(term, word))) return 18;
    if (term.length < 3 || (term.length < 4 && /^[a-z]+$/.test(term)) || term.length > 32 || /\d/.test(term)) return 0;
    const start = text.indexOf(term[0]);
    if (start < 0) return 0;
    let at = start;
    for (let i = 1; i < term.length; i++) {
      at = text.indexOf(term[i], at + 1);
      if (at < 0 || at - start > i + 2) return 0;
    }
    return 12;
  }

  function matcher(query, scope) {
    const terms = (fold(query) || clean(query)).split(' ');
    const compact = terms.join('');
    const fuzzy = terms.map(term => /^[a-z]{5,32}$/.test(term));
    const fields = scope && scope !== 'all' ? [scope] : ['title', 'artist', 'album'];
    return track => {
      const info = describe(track);
      let total = 0;
      for (let i = 0; i < terms.length; i++) {
        let best = 0;
        for (const key of fields) {
          const value = partial(info[key], terms[i], fuzzy[i]);
          const weight = key === 'title' ? 45 : key === 'artist' ? 18 : 0;
          if (value) best = Math.max(best, value + (value >= 55 ? weight : weight / 5));
        }
        if (!best) return 0;
        total += best;
      }
      if (terms.length > 1 && fields[0] === 'title' && info.title.text === compact) total += 50 * terms.length;
      return total;
    };
  }

  function groupKey(track, kind, name) {
    if (kind === 'artist') return clean(name);
    if (track.albumId) return 'id:' + track.albumId;
    return JSON.stringify([clean(track.album), clean(track.artists?.[0])]);
  }

  function belongs(track, group) {
    if (!group) return true;
    return group.kind === 'artist' ? track.artists?.some(name => clean(name) === group.key)
      : groupKey(track, 'album') === group.key;
  }

  function directory(tracks, kind) {
    const groups = new Map();
    for (const track of tracks) {
      const names = kind === 'artist' ? track.artists || [] : [track.album];
      const seen = new Set();
      for (const name of names) {
        if (!name?.trim()) continue;
        const key = groupKey(track, kind, name);
        if (seen.has(key)) continue;
        seen.add(key);
        let group = groups.get(key);
        if (!group) {
          group = { kind, key, name: name.trim(), count: 0, track, artists: kind === 'album' ? track.artists : [] };
          groups.set(key, group);
        }
        group.count++;
      }
    }
    const collator = new Intl.Collator('zh-Hans-CN', { sensitivity: 'base', numeric: true });
    return [...groups.values()].sort((a, b) => b.count - a.count || collator.compare(a.name, b.name));
  }

  function find(list, query, { field = 'all', group, ranked = true } = {}) {
    if (!query?.trim()) return group ? list.filter(t => belongs(t, group)) : list;
    const score = matcher(query, field);
    const matches = [];
    for (const track of list) {
      if (!belongs(track, group)) continue;
      const rank = score(track);
      if (rank) matches.push({ track, rank });
    }
    if (ranked) matches.sort((a, b) => b.rank - a.rank);
    return matches.map(m => m.track);
  }

  function history(items, query, scope) {
    const text = query.trim();
    if (!text || text.length > 120) return items;
    return [{ text, scope }, ...items.filter(item => item.scope !== scope || clean(item.text) !== clean(text))].slice(0, 12);
  }

  return { find, directory, groupKey, history };
})();
