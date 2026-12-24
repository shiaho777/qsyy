import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isSafeTtmlFile, hasWordTimings } from './ttml-db.mjs';
import { markChorus } from './chorus.mjs';

export function createLyricPicks(dir, fetchLyrics) {
  const previews = new Map();
  function filename(id, set) {
    const key = createHash('sha256').update(JSON.stringify([String(id), set || ''])).digest('hex');
    return path.join(dir, `${key}.json`);
  }

  function read(id, set) {
    try {
      const saved = JSON.parse(fs.readFileSync(filename(id, set), 'utf8'));
      if (isSafeTtmlFile(saved?.ttmlFile) && hasWordTimings(saved)) return saved;
    } catch {}
    return null;
  }

  async function preview(id, set, file) {
    if (!isSafeTtmlFile(file)) return { ok: false, error: 'bad-file' };
    const built = await fetchLyrics(id, null, { file, fresh: true });
    if (!hasWordTimings(built)) return { ok: false, error: 'fetch-failed' };
    const data = { ...markChorus(built), source: 'ttml-db', ttmlFile: file };
    const key = JSON.stringify([id, set, file]);
    previews.delete(key);
    previews.set(key, data);
    if (previews.size > 12) previews.delete(previews.keys().next().value);
    return { ...data, ok: true };
  }

  function select(id, set, file, author) {
    const target = filename(id, set);
    if (file === '') {
      fs.rmSync(target, { force: true });
      return { ok: true, manual: false };
    }
    const data = previews.get(JSON.stringify([id, set, file]));
    if (!data) return { ok: false, error: 'preview-expired' };
    const saved = { ...data, manual: true, ttmlAuthor: String(author || data.ttmlAuthor || '').slice(0, 128) };
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(target + '.tmp', JSON.stringify(saved));
    fs.renameSync(target + '.tmp', target);
    return { ...saved, ok: true };
  }

  return { read, preview, select };
}
