import { execFile } from 'node:child_process';
import { access, constants, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const MAX_ATTACHMENT_BYTES = 120 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;

const MIME_MAP = new Map([
  ['image/png', { kind: 'image', ext: 'png', mime: 'image/png' }],
  ['image/jpeg', { kind: 'image', ext: 'jpg', mime: 'image/jpeg' }],
  ['image/jpg', { kind: 'image', ext: 'jpg', mime: 'image/jpeg' }],
  ['image/webp', { kind: 'image', ext: 'webp', mime: 'image/webp' }],
  ['image/gif', { kind: 'image', ext: 'gif', mime: 'image/gif' }],
  ['video/mp4', { kind: 'video', ext: 'mp4', mime: 'video/mp4' }],
  ['video/quicktime', { kind: 'video', ext: 'mov', mime: 'video/quicktime' }],
  ['video/webm', { kind: 'video', ext: 'webm', mime: 'video/webm' }],
  ['audio/mpeg', { kind: 'audio', ext: 'mp3', mime: 'audio/mpeg' }],
  ['audio/mp3', { kind: 'audio', ext: 'mp3', mime: 'audio/mpeg' }],
  ['audio/wav', { kind: 'audio', ext: 'wav', mime: 'audio/wav' }],
  ['audio/x-wav', { kind: 'audio', ext: 'wav', mime: 'audio/wav' }],
  ['audio/wave', { kind: 'audio', ext: 'wav', mime: 'audio/wav' }],
  ['audio/mp4', { kind: 'audio', ext: 'm4a', mime: 'audio/mp4' }],
  ['audio/x-m4a', { kind: 'audio', ext: 'm4a', mime: 'audio/mp4' }],
  ['audio/aac', { kind: 'audio', ext: 'm4a', mime: 'audio/mp4' }],
  ['audio/ogg', { kind: 'audio', ext: 'ogg', mime: 'audio/ogg' }],
  ['audio/webm', { kind: 'audio', ext: 'webm', mime: 'audio/webm' }]
]);

export function mediaSpec(contentType = '') {
  const base = String(contentType).split(';')[0].trim().toLowerCase();
  return MIME_MAP.get(base) ?? null;
}

export function sanitizeName(raw, fallbackExt) {
  let decoded = '';
  try { decoded = decodeURIComponent(String(raw ?? '')); }
  catch { decoded = String(raw ?? ''); }
  const cleaned = decoded
    .replace(/[\x00-\x1f\x7f/\\]+/g, '_')
    .replace(/^\.+/, '')
    .trim();
  const base = [...cleaned].slice(0, 80).join('').trim();
  if (base) return base;
  return 'attachment.' + fallbackExt;
}

async function resolveTool(name, envKey) {
  const pathDirs = (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':').filter(Boolean);
  const candidates = [
    process.env[envKey],
    ...pathDirs.map(dir => join(dir, name)),
    '/usr/local/bin/' + name,
    '/usr/bin/' + name
  ].filter(Boolean);
  for (const bin of candidates) {
    try {
      await access(bin, constants.X_OK);
      return bin;
    } catch { /* skip */ }
  }
  return name;
}

async function probe(ffprobe, filePath) {
  const { stdout } = await execFileAsync(ffprobe, [
    '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath
  ], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
  const info = JSON.parse(stdout);
  const streams = Array.isArray(info.streams) ? info.streams : [];
  const video = streams.find(s => s.codec_type === 'video');
  const audio = streams.find(s => s.codec_type === 'audio');
  const rawDur = Number(info.format?.duration ?? video?.duration ?? audio?.duration);
  const durationSec = Number.isFinite(rawDur) && rawDur > 0 ? Math.round(rawDur * 10) / 10 : null;
  const width = Number.isInteger(video?.width) ? video.width : null;
  const height = Number.isInteger(video?.height) ? video.height : null;
  return { durationSec, width, height, hasAudio: !!audio };
}

async function existsNonEmpty(filePath) {
  try { return (await stat(filePath)).size > 0; }
  catch { return false; }
}

export async function enrichMedia(filePath, spec, { mock = false } = {}) {
  const result = {
    durationSec: null, width: null, height: null, hasAudio: null,
    posterPath: null, sheetPath: null, wavPath: null
  };
  if (mock) return result;
  const ffprobe = await resolveTool('ffprobe', 'FFPROBE_BIN');

  try {
    const meta = await probe(ffprobe, filePath);
    Object.assign(result, meta);
  } catch { /* gracefully degrade if ffprobe not installed */ }

  if (spec.kind === 'audio' && spec.ext !== 'wav') {
    const ffmpeg = await resolveTool('ffmpeg', 'FFMPEG_BIN');
    const dir = dirname(filePath);
    const stem = filePath.slice(dir.length + 1).replace(/\.[^.]+$/, '');
    const wavPath = join(dir, stem + '.wav');
    try {
      await execFileAsync(ffmpeg, [
        '-y', '-v', 'error', '-i', filePath,
        '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', wavPath
      ], { timeout: 15_000 });
      if (await existsNonEmpty(wavPath)) result.wavPath = wavPath;
    } catch { /* gracefully degrade */ }
  }

  return result;
}
