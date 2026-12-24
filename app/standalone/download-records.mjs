import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export function downloadKey(job) {
  return createHash('sha256').update(JSON.stringify([
    job.trackId, job.set || '', job.outputFormat, job.requestedQuality || 'auto',
  ])).digest('hex');
}

export function saveJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
}

export function downloadRecords(dir, outputDir) {
  const receipt = job => path.join(dir, downloadKey(job) + '.json');

  async function inspect(output, size) {
    if (!output || path.dirname(path.resolve(output)) !== path.resolve(outputDir)) throw new Error('下载目录已变更');
    const before = await fs.promises.lstat(output);
    if (!before.isFile() || !before.size || (size && before.size !== size)) throw new Error('文件大小不匹配');
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(output)) hash.update(chunk);
    const after = await fs.promises.lstat(output);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) throw new Error('校验期间文件发生变化');
    return { size: before.size, sha256: hash.digest('hex') };
  }

  async function record(job, lyrics = false) {
    Object.assign(job, await inspect(job.output), { verifiedAt: Date.now() });
    const { output, size, sha256, quality, verifiedAt } = job;
    saveJson(receipt(job), { output, size, sha256, quality, verifiedAt, lyrics, lyricFile: job.lyricFile || '' });
  }

  async function verify(job) {
    if (!job.sha256) return '没有原始校验记录';
    try {
      const actual = await inspect(job.output, job.size);
      return job.sha256 === actual.sha256 ? '' : '文件内容已改变';
    } catch (error) {
      return error.code === 'ENOENT' ? '文件已移动或删除' : error.code ? '文件读取失败' : error.message;
    }
  }

  async function find(job) {
    try {
      const saved = JSON.parse(await fs.promises.readFile(receipt(job), 'utf8'));
      if (saved.lyricFile !== (job.lyricFile || '')) return null;
      if (saved.lyrics) {
        const lrc = path.join(outputDir, '歌词', path.parse(saved.output).name + '.lrc');
        if (!(await fs.promises.lstat(lrc)).isFile()) return null;
      }
      return await verify(saved) ? null : saved;
    } catch { return null; }
  }

  return { record, verify, find };
}
