import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCacheStatsReader } from './cache-stats.mjs';

function fixture(t, timeout) {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qsyy stats '));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  const db = path.join(cacheDir, 'info.db');
  const lmdbModule = path.join(cacheDir, 'fake.cjs');
  fs.writeFileSync(lmdbModule, `
    const fs = require('node:fs');
    exports.open = ({ path, readOnly }) => {
      if (!readOnly) throw new Error('expected read-only access');
      fs.writeFileSync(path + '-lock', '');
      const value = fs.readFileSync(path, 'utf8');
      if (value === 'crash') process.kill(process.pid, 'SIGKILL');
      if (value === 'hang') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      return {
        get: key => key === 'totalCachedSize' ? value : -1,
        close: async () => fs.writeFileSync(path + '.closed', ''),
      };
    };
  `);
  const snapshots = [];
  const errors = [];
  const read = createCacheStatsReader({
    cacheDir, lmdbModule, timeout,
    script: fileURLToPath(new URL('../bridge/restore_cache.js', import.meta.url)),
    spawnChild(args, options) {
      snapshots.push(args[args.indexOf('--snapshot') + 1]);
      return spawn(process.execPath, args, options);
    },
    logger: (_, detail) => errors.push(detail.reason),
  });
  t.after(() => {
    for (const file of snapshots) assert.equal(fs.existsSync(path.dirname(file)), false);
  });
  return { db, read, snapshots, errors };
}

test('cache stats share one isolated snapshot and never modify info.db', async t => {
  const { db, read, snapshots, errors } = fixture(t);
  assert.equal(await read(), 0);
  assert.equal(snapshots.length, 0);
  fs.writeFileSync(db, '8589934592');
  assert.deepEqual(await Promise.all([read(), read()]), [8589934592, 8589934592]);
  assert.equal(snapshots.length, 1);
  assert.notEqual(snapshots[0], db);
  assert.equal(fs.readFileSync(db, 'utf8'), '8589934592');
  assert.deepEqual(errors, []);
});

test('cache stats recover after child death and invalid data', async t => {
  const { db, read, errors } = fixture(t);
  for (const value of ['crash', '-1', 'invalid']) {
    fs.writeFileSync(db, value);
    assert.equal(await read(), 0);
  }
  assert.equal(errors.length, 3);
  fs.writeFileSync(db, '123');
  assert.equal(await read(), 123);
});

test('cache stats kill a stuck child and remove the snapshot', { timeout: 5000 }, async t => {
  const { db, read, errors } = fixture(t, 500);
  fs.writeFileSync(db, 'hang');
  assert.equal(await read(), 0);
  assert.deepEqual(errors, ['timeout']);
});
