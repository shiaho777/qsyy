'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parentPort, workerData } = require('node:worker_threads');

const { ffmpeg, dir, input, output, format, metadata } = workerData;

function conversionError(message, detail) {
  const reason = String(detail || '').replace(/Aborted\(\)/g, '').trim();
  if (/Unknown encoder|Encoder .* not found/i.test(reason)) return new Error('系统 FFmpeg 缺少所选格式的编码器，请检查 FFMPEG_PATH');
  if (/Invalid data|moov atom not found/i.test(reason)) return new Error('音频或专辑封面已损坏，请重新缓存歌曲后重试');
  return new Error(message);
}

function nativeEngine() {
  if (!ffmpeg) return null;
  const probe = spawnSync(ffmpeg, ['-version'], { windowsHide: true, timeout: 5000 });
  if (probe.error?.code === 'ENOENT') return null;
  if (probe.status !== 0) throw new Error('无法启动 FFmpeg，请检查 FFMPEG_PATH');
  return {
    source: input,
    read: name => fs.readFileSync(path.join(dir, name)),
    write: (name, data) => fs.writeFileSync(path.join(dir, name), data),
    run(args, message) {
      const result = spawnSync(ffmpeg, ['-nostdin', '-y', '-loglevel', 'error', ...args], {
        cwd: dir, windowsHide: true, encoding: 'utf8', timeout: 180000,
      });
      if (result.status !== 0) throw conversionError(message, result.error?.message || result.stderr);
    },
  };
}

async function wasmEngine() {
  globalThis.self = { location: { href: 'file:///' } };
  let core;
  try {
    const create = require('@ffmpeg/core');
    core = await create({ wasmBinary: fs.readFileSync(require.resolve('@ffmpeg/core/wasm')) });
  } catch {
    throw new Error('无法加载内置转码器，请安装 FFmpeg 或重新安装应用依赖');
  }
  const source = 'input' + path.extname(input);
  const write = (name, data) => core.FS.writeFile(name, data);
  const read = name => Buffer.from(core.FS.readFile(name).buffer);
  write(source, fs.readFileSync(input));
  return {
    source, write, read,
    run(args, message) {
      let detail = '';
      core.reset();
      core.setTimeout(180000);
      core.setLogger(({ message }) => { detail = (detail + message).slice(-300); });
      if (core.exec('-loglevel', 'error', ...args) !== 0) throw conversionError(message, detail);
    },
    save() { fs.writeFileSync(path.join(dir, output), read(output)); },
  };
}

function vorbisPicture(image, type) {
  const mime = Buffer.from(type);
  const header = Buffer.alloc(32 + mime.length);
  header.writeUInt32BE(3, 0);
  header.writeUInt32BE(mime.length, 4);
  mime.copy(header, 8);
  header.writeUInt32BE(image.length, header.length - 4);
  const picture = Buffer.concat([header, image]).toString('base64');
  return Buffer.from(`;FFMETADATA1\nMETADATA_BLOCK_PICTURE=${picture}\n`);
}

function wavWithPicture(wav, image, type) {
  const payload = Buffer.concat([Buffer.from(`\0${type}\0\x03\0`), image]);
  const frame = Buffer.alloc(10);
  frame.write('APIC');
  frame.writeUInt32BE(payload.length, 4);
  const size = frame.length + payload.length;
  const header = Buffer.from('ID3\x03\0\0\0\0\0\0');
  for (let i = 0; i < 4; i++) header[9 - i] = (size >>> (7 * i)) & 127;
  const chunk = Buffer.alloc(8);
  chunk.write('id3 ');
  chunk.writeUInt32LE(header.length + size, 4);
  const result = Buffer.concat([wav, chunk, header, frame, payload, Buffer.alloc(size % 2)]);
  result.writeUInt32LE(result.length - 8, 4);
  return result;
}

async function convert() {
  const engine = nativeEngine() || await wasmEngine();
  const { run, read, write, source } = engine;
  let image = Buffer.from(workerData.cover);
  if (!image.length || image.toString('ascii', 8, 12) === 'WEBP') {
    if (image.length) write('art.webp', image);
    run(['-i', image.length ? 'art.webp' : source, '-map', '0:v:0', '-frames:v', '1', '-f', 'image2', '-update', '1', 'art.png'], '无法获取专辑封面，请刷新歌单后重试');
    image = read('art.png');
  }
  const png = image[0] === 0x89;
  const type = png ? 'image/png' : 'image/jpeg';
  const artwork = png ? 'cover.png' : 'cover.jpg';
  const args = ['-xerror', '-i', source];
  if (format.extension === 'ogg') {
    write('picture.txt', vorbisPicture(image, type));
    args.push('-f', 'ffmetadata', '-i', 'picture.txt', '-map', '0:a:0', '-map_metadata', '1');
  } else if (format.extension === 'wav') {
    args.push('-map', '0:a:0');
  } else {
    write(artwork, image);
    args.push('-i', artwork, '-map', '0:a:0', '-map', '1:v:0', '-c:v', 'copy', '-disposition:v:0', 'attached_pic',
      '-metadata:s:v:0', 'title=Album cover', '-metadata:s:v:0', 'comment=Cover (front)');
    if (format.extension === 'mp3') args.push('-id3v2_version', '3');
    if (/\.(m4a|mp4)$/.test(output)) args.push('-movflags', '+faststart');
  }
  args.push('-c:a', format.encoder || 'copy');
  if (format.bitrate) args.push('-b:a', format.bitrate);
  if (format.quality) args.push('-q:a', format.quality);
  for (const [key, value] of Object.entries(metadata)) {
    if (value) args.push('-metadata', `${key}=${value}`);
  }
  run([...args, output], '音频导出失败');
  if (format.extension === 'wav') write(output, wavWithPicture(read(output), image, type));
  const check = 'check-' + artwork;
  run(['-xerror', '-i', output, '-map', '0:a:0', '-map', '0:v:0', '-t', '0.1', '-f', 'null', '-',
    '-map', '0:v:0', '-c:v', 'copy', '-frames:v', '1', '-f', 'image2', '-update', '1', check], '无法验证音频或内嵌封面');
  if (!image.equals(read(check))) throw new Error('文件中的专辑封面校验失败');
  engine.save?.();
}

convert().then(() => parentPort.postMessage({ ok: true }), error => parentPort.postMessage({ error: error.message }));
