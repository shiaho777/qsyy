import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('Android runs with no client directories and keeps previous private imports usable', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qsyy-android-'));
  const before = { ...process.env };
  t.after(() => {
    for (const key of ['QSYY_PLATFORM', 'QSYY_HOME', 'QSYY_COOKIES_DB']) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  process.env.QSYY_PLATFORM = 'android';
  process.env.QSYY_HOME = home;
  delete process.env.QSYY_COOKIES_DB;
  const mobile = await import('./platform.mjs?android');
  assert.deepEqual(mobile.CLIENT_DATA, { data: '', cache: '', cookies: '', cookiesKind: 'none' });
  assert.equal(mobile.resolveClientCookiesPath(), '');
  assert.equal(mobile.openClient(), null);
  assert.equal(mobile.nodeChildLaunch(), null);
  const file = path.join(home, 'soda-import', 'Cookies');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, '');
  assert.equal(mobile.resolveClientCookiesPath(), file);
  fs.unlinkSync(file);
  assert.equal(mobile.resolveClientCookiesPath(), '');
});

test('Android does not request broad storage access', () => {
  const manifest = fs.readFileSync(new URL('../../android/app/src/main/AndroidManifest.xml', import.meta.url), 'utf8');
  assert.doesNotMatch(manifest, /MANAGE_EXTERNAL_STORAGE|READ_EXTERNAL_STORAGE|READ_MEDIA_AUDIO|requestLegacyExternalStorage/);
});
