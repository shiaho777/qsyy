'use strict';

const fs = require('fs');
const path = require('path');
const { Worker } = require('node:worker_threads');
const { spawn } = require('child_process');
const { decodeCover, friendlyRestoreError, normalizeRestoreInput } = require('./restore-input');

const QUALITY_LABELS = {
  medium: '\u6807\u51c6\u97f3\u8d28',
  higher: '\u9ad8\u97f3\u8d28',
  highest: '\u6781\u9ad8\u97f3\u8d28',
  hi_res: 'Hi-Res\u97f3\u8d28',
  lossless: '\u65e0\u635f\u97f3\u8d28',
  spatial: '\u7a7a\u95f4\u97f3\u9891',
};

const FORMAT_SETTINGS = {
  source: { extension: '', codec: '' },
  m4a: { extension: 'm4a', codec: 'AAC', encoder: 'aac', bitrate: '256k' },
  mp3: { extension: 'mp3', codec: 'MP3', encoder: 'libmp3lame', bitrate: '320k' },
  flac: { extension: 'flac', codec: 'FLAC', encoder: 'flac' },
  wav: { extension: 'wav', codec: 'PCM', encoder: 'pcm_s16le' },
  ogg: { extension: 'ogg', codec: 'Vorbis', encoder: 'libvorbis', quality: '5' },
};

class RestoreService {
  constructor({ runtime, events, logger, filesystem = fs, pathModule = path, spawnProcess = spawn, processExecPath = process.execPath, timeoutMs = 180000 } = {}) {
    this.runtime = runtime;
    this.events = events;
    this.logger = logger || (() => {});
    this.filesystem = filesystem;
    this.path = pathModule;
    this.spawn = spawnProcess;
    this.activeExports = 0;
    this.exportQueue = [];
    this.processExecPath = processExecPath;
    this.timeoutMs = timeoutMs;
  }

  restore(input, jobId) {
    const normalized = normalizeRestoreInput(input);
    this.logger('restore-start', { jobId, trackId: normalized.trackId, format: normalized.outputFormat });
    this.events.publish('download-started', input, jobId, {
      status: 'downloading',
      progress: 0,
      phase: '\u51c6\u5907\u6062\u590d\u7f13\u5b58',
    });

    const runtime = this.runtime();
    if (!runtime.script || !runtime.lmdb) {
      this.logger('restore-dependencies-missing', {
        jobId,
        script: Boolean(runtime.script),
        lmdb: Boolean(runtime.lmdb),
      });
      throw new Error(runtime.reason || 'local restore dependencies are missing');
    }

    this.filesystem.mkdirSync(normalized.outputDir, { recursive: true });
    this.events.publish('download-progress', input, jobId, {
      status: 'downloading',
      progress: 12,
      phase: '\u7b49\u5f85\u7f13\u5b58\u6587\u4ef6',
    });
    const args = [
      runtime.script,
      '--cache-dir', runtime.cacheDir,
      '--output-dir', normalized.outputDir,
      '--lmdb-module', runtime.lmdb,
      '--quality', normalized.quality,
      '--fuzzy',
      '--wait-ms', '120000',
    ];
    if (normalized.trackId) args.push('--track-id', normalized.trackId);
    for (const url of normalized.audioUrls) args.push('--audio-url', url);
    for (const [name, value] of [['title', normalized.title], ['artist', normalized.artist], ['album', normalized.album]]) {
      if (value) args.push(`--${name}`, value);
    }

    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      const startedAt = Date.now();
      const child = this.spawn(this.processExecPath, args, {
        cwd: this.path.dirname(runtime.script),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        // inside the Electron desktop shell processExecPath is the Electron
        // binary; without this it swallows the script (exit 0, no output)
        env: { ...process.env, ELECTRON_RUN_AS_NODE: process.versions.electron ? '1' : process.env.ELECTRON_RUN_AS_NODE },
      });
      const progressTimer = setInterval(() => {
        if (settled) return;
        const elapsed = Date.now() - startedAt;
        const progress = Math.min(55, 18 + Math.floor(Math.min(1, elapsed / 120000) * 37));
        this.events.publish('download-progress', input, jobId, {
          status: 'downloading',
          progress,
          phase: '\u7b49\u5f85\u6c7d\u6c34\u751f\u6210\u7f13\u5b58\u5e76\u6062\u590d\u97f3\u9891',
        });
      }, 500);
      const stopProgress = () => clearInterval(progressTimer);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        stopProgress();
        child.kill();
        this.events.publish('download-failed', input, jobId, {
          status: 'failed',
          progress: 100,
          phase: '\u6062\u590d\u8d85\u65f6',
          error: '\u672c\u5730\u6062\u590d\u8d85\u65f6',
        });
        this.logger('restore-timeout', { jobId, outputDir: normalized.outputDir });
        reject(new Error('local restore timed out'));
      }, this.timeoutMs);
      child.stdout.on('data', data => { stdout += data.toString(); });
      child.stderr.on('data', data => { stderr += data.toString(); });
      child.once('error', error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stopProgress();
        this.events.publish('download-failed', input, jobId, {
          status: 'failed',
          progress: 100,
          phase: '\u542f\u52a8\u6062\u590d\u8fdb\u7a0b\u5931\u8d25',
          error: error?.message || String(error),
        });
        this.logger('restore-process-error', { jobId, message: error?.message || String(error) });
        reject(error);
      });
      child.once('close', async code => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stopProgress();
        const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
        let result;
        try { result = lines.length ? JSON.parse(lines[lines.length - 1]) : undefined; } catch (_) {}
        if (code === 0 && result?.ok && result.output) {
          this.events.publish('download-progress', input, jobId, {
            status: 'downloading',
            progress: 75,
            phase: '\u5199\u5165\u97f3\u9891\u6807\u7b7e',
            chunkId: result?.chunkId || '',
          });
          let output;
          try {
            output = await this.finalizeOutput(result.output, normalized);
            result.size = this.filesystem.statSync(output).size;
          } catch (error) {
            this.events.publish('download-failed', input, jobId, {
              status: 'failed', progress: 100, phase: '音频导出失败', error: error.message,
            });
            reject(error);
            return;
          } finally {
            try { this.filesystem.unlinkSync(result.output); } catch {}
          }
          this.events.publish('download-completed', input, jobId, {
            status: 'completed',
            progress: 100,
            phase: '\u4e0b\u8f7d\u5b8c\u6210',
            chunkId: result?.chunkId || '',
            output,
            validated: result?.validated === true,
            size: result?.size || 0,
          });
          this.logger('restore-finished', {
            jobId,
            chunkId: result?.chunkId || '',
            output,
            validated: result?.validated === true,
            size: result?.size || 0,
          });
          let lyrics = '';
          try {
            if (normalized.lyricsEnabled && normalized.lyricsText) lyrics = this.writeLyrics(normalized, output);
          } catch (error) { this.logger('lyrics-write-failed', { jobId, error: error.message }); }
          if (lyrics) this.logger('lyrics-written', { jobId, output: lyrics });
          resolve({ ...(result || { ok: true }), output, lyrics });
          return;
        }
        const error = result?.error || stderr.trim() || `restore exited with code ${code}`;
        const friendlyError = friendlyRestoreError(error, normalized.quality);
        const waiting = /No matching resourceId or chunkId/i.test(error);
        if (waiting) {
          this.events.publish('download-waiting', input, jobId, {
            status: 'waiting',
            progress: 0,
            phase: '\u7b49\u5f85\u6c7d\u6c34\u751f\u6210\u7f13\u5b58',
            error: friendlyError,
          });
          this.logger('restore-waiting-cache', { jobId, quality: normalized.quality });
          const waitingError = new Error(friendlyError);
          waitingError.waiting = true;
          reject(waitingError);
          return;
        }
        this.events.publish('download-failed', input, jobId, {
          status: 'failed',
          progress: 100,
          phase: '\u6062\u590d\u5931\u8d25',
          error: friendlyError,
        });
        this.logger('restore-failed', { jobId, error, friendlyError, outputDir: normalized.outputDir });
        reject(new Error(friendlyError));
      });
    });
  }

  async finalizeOutput(input, normalized) {
    if (!input || !this.filesystem.existsSync(input)) throw new Error('找不到待导出的音频文件');
    const { outputDir, title, artist, album, outputFormat, coverData } = normalized;
    const sourceExtension = this.path.extname(input).toLowerCase().slice(1);
    const format = FORMAT_SETTINGS[outputFormat];
    if (!format || !['mp4', 'm4a'].includes(sourceExtension)) throw new Error('不支持的音频格式');
    const extension = format.extension || sourceExtension;
    const quality = QUALITY_LABELS[normalized.quality] || normalized.quality || '未知音质';
    const codec = format.codec || sourceExtension.toUpperCase();
    const base = [title, quality, codec].map(cleanFilePart).join('_');
    const output = 'audio.' + extension;
    if (this.activeExports >= 2) await new Promise(resolve => this.exportQueue.push(resolve));
    else this.activeExports++;
    let dir;
    try {
      dir = this.filesystem.mkdtempSync(this.path.join(outputDir, '.qsyy-export-'));
      const workerData = {
        ffmpeg: this.runtime().ffmpeg, input: this.path.resolve(input), dir, output, format,
        metadata: { title, artist, album }, cover: decodeCover(coverData) || Buffer.alloc(0),
      };
      await new Promise((resolve, reject) => {
        const worker = new Worker(require.resolve('./audio-export-worker'), { workerData });
        worker.once('message', message => message.ok ? resolve() : reject(new Error(message.error)));
        worker.once('error', reject);
        worker.once('exit', code => reject(new Error(`转码进程异常退出 (${code})`)));
      });
      let target = this.path.join(outputDir, base + '.' + extension);
      for (let n = 2; this.filesystem.existsSync(target); n++) {
        target = this.path.join(outputDir, `${base} (${n}).${extension}`);
      }
      this.filesystem.renameSync(this.path.join(dir, output), target);
      return target;
    } finally {
      const next = this.exportQueue.shift();
      if (next) next();
      else this.activeExports--;
      if (dir) {
        try { this.filesystem.rmSync(dir, { recursive: true, force: true }); }
        catch (error) { this.logger('export-cleanup-failed', { dir, error: error.message }); }
      }
    }
  }

  writeLyrics(normalized, output) {
    const root = this.path.join(normalized.outputDir, '\u6b4c\u8bcd');
    const sourceName = normalized.title || output.split(/[\\/]/).pop() || 'unknown';
    const name = sourceName.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 120);
    const target = this.path.join(root, `${name}.lrc`);
    this.filesystem.mkdirSync(root, { recursive: true });
    this.filesystem.writeFileSync(target, `${normalized.lyricsText}\n`, 'utf8');
    return target;
  }
}

function cleanFilePart(value) {
  return String(value || 'unknown').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 120);
}

module.exports = { RestoreService };
