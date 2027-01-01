import { parseCookieHeader, pickWebSessionCookies } from './qr-login.mjs';

export function hasProfile(result) {
  const info = result?.json?.my_info;
  return result?.status === 200 && Number(result.json?.status_code ?? 0) === 0 && Number(result.json?.code ?? 0) === 0
    && !!info && typeof info === 'object' && !Array.isArray(info) && Object.keys(info).length > 0;
}

export function createSessionResolver({ client, web, profile, changed, now = Date.now }) {
  let current;
  let pending;
  let revision = 0;

  function reset() {
    current = pending = null;
    revision++;
    changed();
  }

  function select(source, cookie, result, stamp) {
    if (current?.cookie !== cookie || current?.source !== source) changed();
    current = { source, cookie, result, stamp, until: now() + (source ? 30000 : 5000) };
    return current;
  }

  async function lookup(local, saved, version) {
    const candidates = [['client', local.cookie], ['web', saved?.cookie]];
    if (saved?.preferred) candidates.reverse();
    let failure;
    for (const [source, cookie] of candidates) {
      if (!cookie || !pickWebSessionCookies(parseCookieHeader(cookie))) continue;
      const result = await profile(cookie);
      if (version !== revision) return resolve();
      if (hasProfile(result)) return select(source, cookie, result, local.stamp);
      if (!result.status || result.status >= 500 || result.status === 429) failure = result;
    }
    return select('', '', failure, local.stamp);
  }

  function resolve() {
    if (pending) return pending;
    const local = client();
    if (current && current.stamp === local.stamp && now() < current.until) return Promise.resolve(current);
    const version = revision;
    pending = lookup(local, web(), version).finally(() => {
      if (version === revision) pending = null;
    });
    return pending;
  }

  function acceptWeb(cookie, result) {
    pending = null;
    revision++;
    return select('web', cookie, result, client().stamp);
  }

  return { resolve, reset, acceptWeb };
}
