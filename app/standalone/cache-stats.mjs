import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export function createCacheStatsReader({ cacheDir, script, lmdbModule, spawnChild, logger, timeout = 5000 }) {
  let pending;

  async function read() {
    if (!cacheDir) return 0;
    let dir;
    try {
      await fs.access(path.join(cacheDir, 'info.db'));
      dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qsyy-info-'));
      const child = spawnChild([
        script, '--stats-child', '--cache-dir', cacheDir,
        '--snapshot', path.join(dir, 'info.db'), '--lmdb-module', lmdbModule,
      ], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout, killSignal: 'SIGKILL' });
      if (!child) return 0;
      const result = await new Promise((resolve, reject) => {
        let output = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', chunk => { output += chunk; });
        child.stdout.on('error', reject);
        child.once('error', reject);
        child.once('close', (code, signal) => {
          if (code === 0 && !signal && !child.killed) resolve(output);
          else reject(new Error(child.killed ? 'timeout' : `exit ${signal || code}`));
        });
      });
      const { totalCachedSize } = JSON.parse(result);
      if (!Number.isSafeInteger(totalCachedSize) || totalCachedSize < 0) throw new Error('invalid size');
      return totalCachedSize;
    } catch (error) {
      if (dir || error.code !== 'ENOENT') logger('cache-stats-failed', { reason: error.code || error.message });
      return 0;
    } finally {
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
          .catch(error => logger('cache-stats-cleanup-failed', { reason: error.code }));
      }
    }
  }

  return () => pending ??= read().finally(() => { pending = null; });
}
