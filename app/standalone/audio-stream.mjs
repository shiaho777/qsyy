import { open } from 'node:fs/promises';

export function audioType(bytes) {
  const tag = bytes.toString('latin1', 0, 4);
  if (tag === 'fLaC') return 'audio/flac';
  if (tag === 'OggS') return 'audio/ogg';
  if ((tag === 'RIFF' || tag === 'RF64') && bytes.toString('latin1', 8, 12) === 'WAVE') return 'audio/wav';
  if (tag.startsWith('ID3')) return 'audio/mpeg';
  if (bytes[0] === 255 && (bytes[1] & 0xf6) === 0xf0) return 'audio/aac';
  if (bytes[0] === 255 && (bytes[1] & 0xe0) === 0xe0) return 'audio/mpeg';
  if (bytes.length >= 4 && bytes.readUInt32BE(0) === 0x1a45dfa3) return 'audio/webm';
  return 'audio/mp4';
}

export function byteWindow(range, size) {
  if (!Number.isSafeInteger(size) || size <= 0) return null;
  if (range == null) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end ? { start, end } : null;
}

export async function serveStream(request, response, file) {
  let handle;
  try {
    handle = await open(file, 'r');
    const stat = await handle.stat();
    if (response.destroyed) return;
    if (!stat.isFile()) { response.writeHead(404).end(); return; }
    const range = request.headers.range;
    const window = byteWindow(range, stat.size);
    if (!window) {
      response.writeHead(416, { 'content-range': `bytes */${stat.size}` }).end();
      return;
    }
    const { start, end } = window;
    const head = Buffer.alloc(12);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    if (response.destroyed) return;
    const stream = handle.createReadStream({ start, end, highWaterMark: 262144 });
    handle = null;
    stream.on('error', () => response.destroy());
    response.on('close', () => stream.destroy());
    response.writeHead(range ? 206 : 200, {
      'content-type': audioType(head.subarray(0, bytesRead)),
      'accept-ranges': 'bytes',
      'cache-control': 'no-store',
      'content-length': end - start + 1,
      ...(range ? { 'content-range': `bytes ${start}-${end}/${stat.size}` } : {}),
    });
    stream.pipe(response);
  } catch (error) {
    if (response.headersSent) response.destroy();
    else if (!response.destroyed) response.writeHead(error.code === 'ENOENT' ? 404 : 500).end();
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}
