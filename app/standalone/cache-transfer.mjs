import fs from 'node:fs';
import https from 'node:https';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export function cacheTarget(info) {
  return createHash('sha256').update(JSON.stringify([info.spade, info.quality, info.size, !!info.preview])).digest('hex');
}

export function streamRequest(url, agent, timeout) {
  function open(target, range, signal, depth = 0) {
    return new Promise((resolve, reject) => {
      const headers = { 'user-agent': 'Mozilla/5.0', referer: 'https://api.qishui.com/' };
      if (range) headers.range = range;
      const req = https.get(target, { headers, agent, signal }, res => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
          res.destroy();
          try {
            if (!res.headers.location || depth >= 4) throw new Error('下载重定向失败');
            resolve(open(new URL(res.headers.location, target), range, signal, depth + 1));
          } catch (error) { reject(error); }
          return;
        }
        resolve(res);
      });
      req.setTimeout(timeout, () => req.destroy(new Error('下载超时')));
      req.on('error', reject);
    });
  }
  return (range, signal) => open(url, range, signal);
}

export async function transferFile({ file, size, offset = 0, request, progress, signal, retryDelay = 400 }) {
  let total = Number(size) || 0;
  if (!Number.isSafeInteger(total) || total < 0) throw new Error('音频大小无效');
  const fd = fs.openSync(file, fs.existsSync(file) ? 'r+' : 'w+');
  try {
    let prefix = Number.isSafeInteger(offset) && offset > 0 && offset <= total && offset <= fs.fstatSync(fd).size ? offset : 0;
    fs.ftruncateSync(fd, prefix);
    let received = prefix;
    let sampled = prefix;
    let last = Date.now();
    let speed = 0;
    let attempt = 0;
    const update = () => {
      const now = Date.now();
      if (now - last >= 250) {
        speed = Math.round((received - sampled) * 1000 / (now - last));
        sampled = received;
        last = now;
      }
      progress({ total, prefix, received, speed, attempt });
    };
    update();
    if (prefix && prefix === total) return total;
    for (;;) {
      signal?.throwIfAborted();
      const controller = new AbortController();
      const stop = () => controller.abort();
      signal?.addEventListener('abort', stop, { once: true });
      const count = !attempt && !prefix && total >= 4 ? 4 : 1;
      const spans = Array.from({ length: count }, (_, i) => ({
        start: count === 1 ? prefix : Math.floor(i * total / count),
        end: Math.floor((i + 1) * total / count),
        written: 0,
      }));
      let error;
      const read = async span => {
        const range = count > 1 ? `bytes=${span.start}-${span.end - 1}` : prefix ? `bytes=${prefix}-` : '';
        const res = await request(range, controller.signal);
        try {
          const length = Number(res.headers['content-length']);
          if (res.statusCode === 206 && range) {
            const expected = `bytes ${span.start}-${span.end - 1}/${total}`;
            if (res.headers['content-range'] !== expected) throw new Error('下载分段范围不匹配');
          } else if (res.statusCode === 200 && count === 1) {
            if (!total && Number.isSafeInteger(length) && length > 0) total = span.end = length;
            if (span.start) {
              fs.ftruncateSync(fd, 0);
              sampled = received = prefix = span.start = 0;
              update();
            }
          } else {
            const problem = new Error(`下载请求失败 (${res.statusCode})`);
            problem.permanent = [400, 401, 403, 404, 410].includes(res.statusCode);
            throw problem;
          }
          if (total && Number.isFinite(length) && length !== span.end - span.start) throw new Error('下载长度不匹配');
          for await (const chunk of res) {
            controller.signal.throwIfAborted();
            if (total && span.start + span.written + chunk.length > span.end) throw new Error('下载超出分段范围');
            const n = fs.writeSync(fd, chunk, 0, chunk.length, span.start + span.written);
            if (n !== chunk.length) throw new Error('写入不完整');
            span.written += n;
            received += n;
            prefix = spans[0].start;
            for (const part of spans) {
              if (part.start !== prefix) break;
              prefix += part.written;
            }
            update();
          }
          if (res.complete === false || !span.written || (total && span.start + span.written !== span.end)) throw new Error('下载中断');
        } finally { res.destroy(); }
      };
      try {
        await Promise.all(spans.map(span => read(span).catch(e => {
          error ??= e;
          stop();
        })));
      } finally { signal?.removeEventListener('abort', stop); }
      if (!error) {
        if (!prefix || (total && total !== prefix) || fs.fstatSync(fd).size !== prefix) throw new Error('缓存文件长度校验失败');
        return prefix;
      }
      if (prefix >= total) prefix = 0;
      fs.ftruncateSync(fd, prefix);
      sampled = received = prefix;
      speed = 0;
      update();
      if (signal?.aborted || error.permanent || ['ENOSPC', 'EACCES', 'EROFS'].includes(error.code) || attempt >= 2) throw error;
      attempt++;
      update();
      await delay(retryDelay * attempt, undefined, { signal });
    }
  } finally { fs.closeSync(fd); }
}
