import sharp from 'sharp';
import { boundedBody, cleanTitle } from './common.js';

export const ANIMETRACE_ORIGIN = 'https://api.animetrace.com';
export const DEFAULT_ANIMETRACE_MODEL = 'animetrace-yuri-4.2';

const MAX_UPLOAD_BYTES = 3_900_000;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MODEL_CACHE_TTL_MS = 30 * 60 * 1000;
const USER_AGENT = 'Mozilla/5.0';

let cachedModel = null;

export function resetAnimeTraceModelCache() {
  cachedModel = null;
}

export async function prepareAnimeTraceImage(image) {
  if (!image?.buffer?.length) throw new Error('图片内容为空');
  const type = image.type || 'image/jpeg';
  if (['image/jpeg', 'image/png', 'image/webp'].includes(type) && image.buffer.length <= MAX_UPLOAD_BYTES) {
    return { buffer: image.buffer, type };
  }
  for (const [size, quality] of [[2048, 86], [1600, 80], [1280, 74], [960, 68]]) {
    const buffer = await sharp(image.buffer, { pages: 1, limitInputPixels: 40_000_000 })
      .rotate()
      .resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality })
      .toBuffer();
    if (buffer.length <= MAX_UPLOAD_BYTES) return { buffer, type: 'image/jpeg' };
  }
  throw new Error('图片无法压缩到 AnimeTrace 的 4MB 限制内');
}

async function animeTraceFetch(url, options, fetchImpl = globalThis.fetch) {
  let target = new URL(url);
  const origin = target.origin;
  let reqOptions = options;
  for (let i = 0; i < 3; i++) {
    const response = await fetchImpl(target.href, {
      ...reqOptions,
      redirect: 'manual',
      headers: { 'user-agent': USER_AGENT, ...reqOptions.headers }
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location) throw new Error('AnimeTrace 重定向无效');
      const next = new URL(location, target);
      if (next.origin !== origin || next.username || next.password) {
        throw new Error('AnimeTrace 要求跳转其他站点，已停止');
      }
      target = next;
      if (response.status === 303 || ([301, 302].includes(response.status) && reqOptions.method === 'POST')) {
        reqOptions = { ...reqOptions, method: 'GET', body: undefined };
      }
      continue;
    }
    return response;
  }
  throw new Error('AnimeTrace 重定向过多');
}

export async function resolveAnimeTraceModel(options = {}) {
  const explicit = typeof options.model === 'string' ? options.model.trim() : '';
  if (explicit) return explicit;
  const useCache = options.useModelCache ?? !options.fetchImpl;
  const now = Date.now();
  if (useCache && cachedModel && cachedModel.expiresAt > now) {
    return cachedModel.id;
  }
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutSignal = AbortSignal.any([
    ...(options.signal ? [options.signal] : []),
    AbortSignal.timeout(6000)
  ]);
  try {
    const response = await animeTraceFetch(`${ANIMETRACE_ORIGIN}/v1/model/list`, {
      method: 'GET',
      signal: timeoutSignal,
      headers: { accept: 'application/json' }
    }, fetchImpl);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return DEFAULT_ANIMETRACE_MODEL;
    }
    const raw = (await boundedBody(response, 256 * 1024, timeoutSignal)).toString('utf8');
    const json = JSON.parse(raw);
    const list = Array.isArray(json?.data) ? json.data : [];
    const picked = list.find((m) => m && m.enabled === true && m.default === true && typeof m.id === 'string' && m.id.trim())
      || list.find((m) => m && m.enabled === true && typeof m.id === 'string' && m.id.trim());
    const id = picked ? picked.id.trim() : DEFAULT_ANIMETRACE_MODEL;
    if (useCache) cachedModel = { id, expiresAt: now + MODEL_CACHE_TTL_MS };
    return id;
  } catch {
    options.signal?.throwIfAborted();
    return DEFAULT_ANIMETRACE_MODEL;
  }
}

function normalizeBox(raw) {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const coords = raw.map(Number);
  if (coords.some((n) => !Number.isFinite(n))) return null;
  const x1 = Math.max(0, Math.min(1, Math.min(coords[0], coords[2])));
  const y1 = Math.max(0, Math.min(1, Math.min(coords[1], coords[3])));
  const x2 = Math.max(0, Math.min(1, Math.max(coords[0], coords[2])));
  const y2 = Math.max(0, Math.min(1, Math.max(coords[1], coords[3])));
  if (x2 - x1 < 0.01 || y2 - y1 < 0.01) return null;
  return [x1, y1, x2, y2];
}

export async function cropAnimeTraceBox(image, box, maxBytes = 1024 * 1024) {
  const norm = normalizeBox(box);
  if (!image?.buffer?.length || !norm || !Number.isFinite(maxBytes) || maxBytes < 1024) return null;
  try {
    let sourceBuffer = image.buffer;
    const meta = await sharp(sourceBuffer, { pages: 1, limitInputPixels: 40_000_000 }).metadata();
    let width = meta.width;
    let height = meta.height;
    if (meta.orientation && meta.orientation >= 2) {
      const rotated = await sharp(sourceBuffer, { pages: 1, limitInputPixels: 40_000_000 })
        .rotate()
        .toBuffer({ resolveWithObject: true });
      sourceBuffer = rotated.data;
      width = rotated.info.width;
      height = rotated.info.height;
    }
    if (!width || !height || width < 4 || height < 4) return null;
    const [x1, y1, x2, y2] = norm;
    const padX = (x2 - x1) * 0.08;
    const padY = (y2 - y1) * 0.08;
    const left = Math.max(0, Math.min(width - 1, Math.floor((x1 - padX) * width)));
    const top = Math.max(0, Math.min(height - 1, Math.floor((y1 - padY) * height)));
    const right = Math.max(left + 1, Math.min(width, Math.ceil((x2 + padX) * width)));
    const bottom = Math.max(top + 1, Math.min(height, Math.ceil((y2 + padY) * height)));
    const buffer = await sharp(sourceBuffer, { pages: 1, limitInputPixels: 40_000_000 })
      .extract({ left, top, width: right - left, height: bottom - top })
      .resize({ width: 640, height: 640, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 85 })
      .toBuffer();
    return buffer.length <= maxBytes ? buffer : null;
  } catch {
    return null;
  }
}

export function parseAnimeTrace(data, limit = 3) {
  const isAi = data?.ai === true;
  const boxes = Array.isArray(data?.data) ? data.data : [];
  const results = [];
  for (const box of boxes) {
    const rawCandidates = Array.isArray(box?.character) ? box.character : [];
    const candidates = [];
    const seen = new Set();
    for (const item of rawCandidates) {
      const work = cleanTitle(item?.work, 100);
      const character = cleanTitle(item?.character, 80);
      if (!work && !character) continue;
      const key = `${character}\0${work}`;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({ character, work });
      if (candidates.length >= 4) break;
    }
    if (!candidates.length) continue;
    const primary = candidates[0];
    const title = primary.character && primary.work
      ? `${primary.character}（${primary.work}）`
      : primary.character || primary.work;
    results.push({
      title,
      character: primary.character,
      work: primary.work,
      candidates: candidates.slice(0, 3),
      box: normalizeBox(box?.box),
      notConfident: box?.not_confident === true,
      isAi,
      url: ''
    });
    if (results.length >= limit) break;
  }
  return { isAi, results };
}

function mapAnimeTraceError(httpStatus, code) {
  if (httpStatus === 429 || code === 17728 || code === 17731) {
    return { status: 'blocked', message: 'AnimeTrace 公共额度已达上限或并发过高，请稍后再试' };
  }
  if (httpStatus === 403 || code === 17704) {
    return { status: 'blocked', message: 'AnimeTrace 接口维护中或限制访问，请稍后再试' };
  }
  if (httpStatus === 413 || code === 17701) {
    return { status: 'error', message: '图片超过 AnimeTrace 大小限制（4MB）' };
  }
  if (httpStatus === 503 || code === 17702) {
    return { status: 'error', message: 'AnimeTrace 服务繁忙，请稍后再试' };
  }
  if (code === 17705) {
    return { status: 'error', message: 'AnimeTrace 不支持当前图片格式' };
  }
  if (code === 17708) {
    return { status: 'error', message: '图片中检测到的人物过多，超出识别上限' };
  }
  return { status: 'error', message: 'AnimeTrace 查询失败，请稍后再试' };
}

export async function animeTraceSearch(image, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const signal = options.signal;
  const limit = Math.max(1, Math.min(10, Math.floor(Number(options.limit) || 3)));
  try {
    const prepared = await prepareAnimeTraceImage(image);
    const model = await resolveAnimeTraceModel({
      model: options.model,
      fetchImpl,
      signal,
      useModelCache: options.useModelCache
    });
    const form = new FormData();
    form.set('model', model);
    form.set('is_multi', '1');
    form.set('ai_detect', '1');
    form.set('file', new Blob([prepared.buffer], { type: prepared.type }), 'search-image.jpg');

    const response = await animeTraceFetch(`${ANIMETRACE_ORIGIN}/v1/search`, {
      method: 'POST',
      body: form,
      signal,
      headers: { accept: 'application/json' }
    }, fetchImpl);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const mapped = mapAnimeTraceError(response.status, undefined);
      return { platform: 'animetrace', ...mapped, model, isAi: false, results: [] };
    }
    const raw = (await boundedBody(response, MAX_JSON_BYTES, signal)).toString('utf8');
    const data = JSON.parse(raw);
    const code = data?.code;
    if (code !== undefined && ![0, 200, 17720, 17721].includes(code)) {
      const mapped = mapAnimeTraceError(response.status, code);
      return { platform: 'animetrace', ...mapped, model, isAi: false, results: [] };
    }
    const { isAi, results } = parseAnimeTrace(data, limit);
    return {
      platform: 'animetrace',
      status: results.length ? 'ok' : 'empty',
      message: results.length ? '' : '未识别到清晰的正脸二次元角色（支持番剧与 Galgame 角色）',
      model,
      isAi,
      results
    };
  } catch (error) {
    signal?.throwIfAborted();
    if (/4MB/.test(error?.message || '')) {
      return { platform: 'animetrace', status: 'error', message: error.message, isAi: false, results: [] };
    }
    return { platform: 'animetrace', status: 'error', message: 'AnimeTrace 查询失败或超时，请稍后再试', isAi: false, results: [] };
  }
}
