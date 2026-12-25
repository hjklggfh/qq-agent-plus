import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { imageType } from '../core/image-type.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_LIVE_PHOTO_MAX_DURATION_MS = 10_000;
export const DEFAULT_LIVE_PHOTO_MAX_VIDEO_BYTES = 8 * 1024 * 1024;
export const DEFAULT_LIVE_PHOTO_MAX_GIF_BYTES = Math.round(5.5 * 1024 * 1024);
export const DEFAULT_FFMPEG_TIMEOUT_MS = 25_000;

export const DEFAULT_GIF_PRESETS = Object.freeze([
  Object.freeze({ name: 'smooth', maxDim: 400, fps: 25, maxColors: 256, bayerScale: 5 }),
  Object.freeze({ name: 'balanced', maxDim: 360, fps: 20, maxColors: 256, bayerScale: 5 }),
  Object.freeze({ name: 'compact', maxDim: 300, fps: 16, maxColors: 128, bayerScale: 4 })
]);

export function isLikelyGifUrl(rawUrl) {
  const lower = String(rawUrl || '').toLowerCase();
  return /\.gif(?:[?#]|$)/.test(lower) || /format=gif(?:&|$)/.test(lower);
}

/**
 * 解析 RIFF/WEBP 容器块，准确判断是否为动态 WebP（VP8X 动画标志位或 ANIM 块）。
 */
export function isAnimatedWebp(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (
    buf.length < 16
    || buf.subarray(0, 4).toString('ascii') !== 'RIFF'
    || buf.subarray(8, 12).toString('ascii') !== 'WEBP'
  ) {
    return false;
  }
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const fourcc = buf.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    if (fourcc === 'ANIM') return true;
    if (fourcc === 'VP8X' && dataStart < buf.length) {
      const flags = buf[dataStart];
      if ((flags & 0x02) !== 0) return true;
    }
    const paddedSize = chunkSize + (chunkSize % 2);
    const nextOffset = dataStart + paddedSize;
    if (nextOffset <= offset) break;
    offset = nextOffset;
  }
  return false;
}

export function isAnimatedImageBuffer(buffer, contentType = '') {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  const detected = imageType(buf);
  if (detected === 'image/gif') return true;
  if (detected === 'image/webp') return isAnimatedWebp(buf);
  if (!detected && /^image\/gif(?:;|$)/i.test(String(contentType || ''))) return true;
  return false;
}

function buildGifFilter(preset) {
  const fps = Math.max(4, Math.min(30, Math.round(Number(preset?.fps) || 25)));
  const maxDim = Math.max(120, Math.min(720, Math.round(Number(preset?.maxDim) || 400)));
  const maxColors = Math.max(32, Math.min(256, Math.round(Number(preset?.maxColors) || 256)));
  const bayerScale = Math.max(0, Math.min(5, Math.round(Number(preset?.bayerScale ?? 5))));
  return (
    `fps=${fps},`
    + `scale=${maxDim}:${maxDim}:force_original_aspect_ratio=decrease:flags=lanczos,`
    + `split[s0][s1];`
    + `[s0]palettegen=max_colors=${maxColors}:stats_mode=diff[p];`
    + `[s1][p]paletteuse=dither=bayer:bayer_scale=${bayerScale}:diff_mode=rectangle`
  );
}

/**
 * 将短时长实况 MP4 转为循环 GIF，按预设档位自适应控制体积。
 * 绝不通过 shell 执行，避免文件路径注入。
 */
export async function convertVideoToGif(inputPath, outputPath, options = {}) {
  const ffmpegPath = String(options.ffmpegPath || 'ffmpeg').trim() || 'ffmpeg';
  const maxGifBytes = Math.max(64 * 1024, Number(options.maxGifBytes) || DEFAULT_LIVE_PHOTO_MAX_GIF_BYTES);
  const maxSeconds = Math.max(1, Math.min(30, Number(options.maxSeconds) || (DEFAULT_LIVE_PHOTO_MAX_DURATION_MS / 1000)));
  const timeoutMs = Math.max(3000, Number(options.timeoutMs) || DEFAULT_FFMPEG_TIMEOUT_MS);
  const presets = Array.isArray(options.presets) && options.presets.length ? options.presets : DEFAULT_GIF_PRESETS;
  const runExecFile = typeof options.execFileImpl === 'function' ? options.execFileImpl : execFileAsync;

  let lastTooLargeBytes = 0;
  let lastError = 'GIF 转码失败';

  for (const preset of presets) {
    const args = [
      '-y',
      '-hide_banner',
      '-loglevel', 'error',
      '-threads', '2',
      '-t', String(maxSeconds),
      '-i', inputPath,
      '-an',
      '-vf', buildGifFilter(preset),
      '-loop', '0',
      outputPath
    ];

    try {
      await runExecFile(ffmpegPath, args, {
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true
      });
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { ok: false, missingFfmpeg: true, error: '系统未安装 ffmpeg' };
      }
      const stderr = String(error?.stderr || '').trim();
      lastError = stderr ? `ffmpeg 转码失败：${stderr.slice(0, 160)}` : `ffmpeg 转码失败：${error?.message ?? error}`;
      await fs.promises.rm(outputPath, { force: true }).catch(() => {});
      continue;
    }

    let buf;
    try {
      buf = await fs.promises.readFile(outputPath);
    } catch (error) {
      lastError = `读取转码结果失败：${error?.message ?? error}`;
      continue;
    }

    if (!buf.length || imageType(buf) !== 'image/gif') {
      lastError = '转码输出不是有效 GIF';
      await fs.promises.rm(outputPath, { force: true }).catch(() => {});
      continue;
    }

    if (buf.length <= maxGifBytes) {
      return {
        ok: true,
        buffer: buf,
        bytes: buf.length,
        preset: preset?.name || 'custom'
      };
    }

    lastTooLargeBytes = buf.length;
    lastError = `GIF 体积超过上限（${(buf.length / 1048576).toFixed(2)} MiB > ${(maxGifBytes / 1048576).toFixed(2)} MiB）`;
    await fs.promises.rm(outputPath, { force: true }).catch(() => {});
  }

  return {
    ok: false,
    tooLarge: lastTooLargeBytes > 0,
    bytes: lastTooLargeBytes,
    error: lastError
  };
}
