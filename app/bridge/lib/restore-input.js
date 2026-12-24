'use strict';

function requiredText(value, name, maxLength = 32768) {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) {
    throw new Error(`${name} is invalid`);
  }
  return value.trim();
}

function normalizeCacheQuality(value) {
  const key = String(value || '').trim().toLowerCase();
  return ({ standard: 'medium', 'hi-res': 'hi_res', hires: 'hi_res', flac: 'lossless' })[key] || key;
}

function validateDownloadSource(requested, source) {
  if (source.isPreview) throw new Error('只有试听片段，无法下载完整歌曲');
  const actual = normalizeCacheQuality(source.quality);
  if (requested !== 'auto' && actual !== requested) {
    throw new Error('没有指定音质的完整缓存，请改选「自动匹配缓存」或先缓存对应音质');
  }
  return actual;
}

function normalizeOutputFormat(value) {
  const key = String(value || '').trim().toLowerCase();
  if (!key) return 'source';
  if (!['source', 'm4a', 'mp3', 'flac', 'wav', 'ogg'].includes(key)) throw new Error('不支持的音频格式');
  return key;
}

function decodeCover(data) {
  if (typeof data !== 'string' || data.length > 8 * 1024 * 1024) return null;
  const match = /^data:image\/[a-z0-9.+-]+;base64,([a-z0-9+/]+={0,2})$/i.exec(data);
  if (!match) return null;
  const image = Buffer.from(match[1], 'base64');
  if (image.length < 12) return null;
  if (image.readUInt16BE(0) === 0xffd8 && image.readUInt16BE(image.length - 2) === 0xffd9) return image;
  if (image.readUInt32BE(0) === 0x89504e47 && image.toString('ascii', 12, 16) === 'IHDR') return image;
  if (image.toString('ascii', 0, 4) === 'RIFF' && image.toString('ascii', 8, 12) === 'WEBP') return image;
  return null;
}

function normalizeMetadataText(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .replace(/\s+(?:SVIP|VIP)$/i, '')
    .trim();
}

function normalizeCacheArtist(value) {
  const normalized = normalizeMetadataText(value);
  const primary = normalized.split(/\s*[,\uFF0C\u3001|&]\s*/).filter(Boolean)[0];
  return primary || normalized;
}

function normalizeRestoreInput(input) {
  const requestedQuality = requiredText(input.quality, 'quality', 64);
  const quality = normalizeCacheQuality(requestedQuality);
  const outputDir = requiredText(input.outputDir, 'outputDir');
  const trackId = typeof input.trackId === 'string' ? input.trackId.trim() : '';
  const requestedTitle = typeof input.title === 'string' ? input.title.trim() : '';
  const requestedArtist = typeof input.artist === 'string' ? input.artist.trim() : '';
  const requestedAlbum = typeof input.album === 'string' ? input.album.trim() : '';
  const title = normalizeMetadataText(requestedTitle);
  const artist = normalizeCacheArtist(requestedArtist);
  const album = normalizeMetadataText(requestedAlbum);
  const lyricsEnabled = input.lyricsEnabled === true;
  const lyricsText = lyricsEnabled && typeof input.lyricsText === 'string'
    ? input.lyricsText.slice(0, 1024 * 1024).trim()
    : '';
  const outputFormat = normalizeOutputFormat(input.outputFormat);
  const coverData = typeof input.coverData === 'string' && input.coverData.startsWith('data:image/')
    ? input.coverData.slice(0, 8 * 1024 * 1024)
    : '';
  const audioUrls = Array.isArray(input.audioUrls)
    ? input.audioUrls
      .filter(item => typeof item === 'string' && /^https?:\/\//.test(item))
      .slice(0, 24)
    : [];
  if (!trackId && !title && !artist && !album && !audioUrls.length) {
    throw new Error('trackId or metadata is required');
  }
  return {
    requestedQuality,
    quality,
    outputDir,
    trackId,
    requestedTitle,
    requestedArtist,
    requestedAlbum,
    title,
    artist,
    album,
    lyricsEnabled,
    lyricsText,
    outputFormat,
    coverData,
    audioUrls,
  };
}

function friendlyRestoreError(message, quality = '') {
  if (String(message).includes('No matching resourceId or chunkId')) {
    const label = quality === 'lossless' ? '\u65e0\u635f\u97f3\u8d28' : quality;
    return label
      ? `\u6c7d\u6c34\u5c1a\u672a\u751f\u6210\u5f53\u524d\u6b4c\u66f2\u7684${label}\u7f13\u5b58\uff0c\u672a\u627e\u5230\u5bf9\u5e94\u7684 chunkId`
      : '\u6c7d\u6c34\u5c1a\u672a\u751f\u6210\u5f53\u524d\u6b4c\u66f2\u7f13\u5b58\uff0c\u672a\u627e\u5230\u5bf9\u5e94\u7684 chunkId';
  }
  return message;
}

module.exports = {
  decodeCover,
  friendlyRestoreError,
  normalizeCacheQuality,
  validateDownloadSource,
  normalizeOutputFormat,
  normalizeRestoreInput,
  requiredText,
};
