import fs from 'node:fs';
import path from 'node:path';

function completeAudio(meta, size) {
  return meta.complete === true && size > 0 && size >= (Number(meta.size) || 0);
}

export async function libraryOverview(libraries) {
  const copies = new Map();
  const sets = [];
  for (const { name, dir } of libraries) {
    const info = { name, size: 0, full: 0, preview: 0, partial: 0, repeated: [], unreadable: 0 };
    sets.push(info);
    let files;
    try {
      files = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      info.unreadable++;
      continue;
    }
    const sizes = new Map();
    const ids = [];
    const pending = files.values();
    async function scan() {
      for (const file of pending) {
        if (!file.isFile() || !/^\d+\.(?:m4a|part)$/.test(file.name)) continue;
        try {
          const { size } = await fs.promises.stat(path.join(dir, file.name));
          info.size += size;
          if (file.name.endsWith('.m4a')) sizes.set(file.name.slice(0, -4), size);
        } catch { info.unreadable++; }
      }
    }
    await Promise.all(Array.from({ length: 8 }, scan));
    for (const file of files) {
      if (file.isFile() && /^\d+\.json$/.test(file.name)) ids.push(file.name.slice(0, -5));
    }
    const tracks = ids.values();
    async function classify() {
      for (const id of tracks) {
        try {
          const meta = JSON.parse(await fs.promises.readFile(path.join(dir, id + '.json'), 'utf8'));
          if (String(meta.trackId) !== id) { info.unreadable++; continue; }
          if (!completeAudio(meta, sizes.get(id))) info.partial++;
          else if (meta.preview) info.preview++;
          else {
            info.full++;
            if (!copies.has(id)) copies.set(id, []);
            copies.get(id).push(info);
          }
        } catch { info.unreadable++; }
      }
    }
    await Promise.all(Array.from({ length: 8 }, classify));
  }
  let duplicates = 0;
  for (const [id, libraries] of copies) {
    if (libraries.length < 2) continue;
    duplicates++;
    for (const info of libraries) info.repeated.push(id);
  }
  return { sets: sets.sort((a, b) => b.size - a.size), duplicates };
}

export function hasOtherCopy(dirs, id) {
  return dirs.some(dir => {
    try {
      const audio = fs.lstatSync(path.join(dir, id + '.m4a'));
      if (!audio.isFile() || !audio.size) return false;
      const meta = JSON.parse(fs.readFileSync(path.join(dir, id + '.json'), 'utf8'));
      return String(meta.trackId) === id && completeAudio(meta, audio.size) && !meta.preview;
    } catch { return false; }
  });
}

export function removeLibraryTracks(dir, ids, busy) {
  const removed = new Set();
  const skipped = [];
  for (const id of new Set(ids)) {
    try {
      if (!/^\d+$/.test(id) || busy(id)) { skipped.push(id); continue; }
      const file = path.join(dir, id + '.json');
      const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (String(meta.trackId) !== id) { skipped.push(id); continue; }
      for (const suffix of ['m4a', 'part', 'jpg', 'effect.json', 'json']) {
        fs.rmSync(path.join(dir, id + '.' + suffix), { force: true });
      }
      removed.add(id);
    } catch { skipped.push(id); }
  }
  return { removed: [...removed], skipped };
}

export function prunePlaylists(set, removed) {
  const ids = new Set(removed);
  let changed = false;
  for (const pl of set.playlists) {
    if (!Array.isArray(pl?.songs)) continue;
    const before = pl.songs.length;
    pl.songs = pl.songs.filter(song => !ids.has(String(song?.id ?? song)));
    if (pl.songs.length !== before) changed = true;
  }
  return changed;
}
