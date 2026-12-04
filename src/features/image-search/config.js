export const IMAGE_SEARCH_RELAY_PLATFORMS = Object.freeze(['serpapi', 'yandex', 'trace']);
export const IMAGE_SEARCH_PLATFORMS = Object.freeze(['serpapi', 'yandex', 'trace', 'animetrace']);
// 每个平台单次最多返回的候选条数上限（控制台 / 中转 x-search-limit 共用）。
export const IMAGE_SEARCH_LIMIT_MAX = 10;
// 合并转发卡片单次最多附图张数上限；另受 MAX_IMAGE_BYTES 总量与附图阶段超时约束。
export const IMAGE_SEARCH_ATTACH_MAX = 9;
export const DEFAULT_IMAGE_SEARCH_CONFIG = Object.freeze({
  enabled: false, relayUrl: '', relayToken: '', defaultPlatform: 'serpapi',
  platforms: Object.freeze({ serpapi: false, yandex: true, trace: true, animetrace: true }),
  fallback: true, sendImages: false, allowPrivate: false, allowedGroups: Object.freeze([]),
  timeoutSeconds: 45, limit: 3, maxAttachedImages: 6, cooldownSeconds: 15, traceMinSimilarity: 0.9
});

function normalizeLegacyImageSearch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const out = { ...raw };
  if (out.defaultPlatform === 'google') out.defaultPlatform = 'serpapi';
  if (out.platforms && typeof out.platforms === 'object' && !Array.isArray(out.platforms) && Object.hasOwn(out.platforms, 'google') && typeof out.platforms.google === 'boolean') {
    const platforms = { ...out.platforms };
    delete platforms.google;
    out.platforms = platforms;
  }
  return out;
}

export function validateRelayUrl(value) {
  if (value === '') return;
  let url;
  try { url = new URL(value); } catch { throw new Error('搜图中转地址无效'); }
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
    || url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname)) {
    throw new Error('搜图中转地址须为 HTTPS 根地址，或 SSH 隧道的本机 HTTP 地址；不能包含凭据和参数');
  }
}

export function validateImageSearchPatch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('搜图配置必须为对象');
  const normalized = normalizeLegacyImageSearch(raw);
  for (const key of Object.keys(normalized)) {
    if (!Object.hasOwn(DEFAULT_IMAGE_SEARCH_CONFIG, key) && !key.startsWith('has')) throw new Error(`未知搜图设置：${key}`);
  }
  for (const key of ['enabled', 'fallback', 'sendImages', 'allowPrivate']) {
    if (Object.hasOwn(normalized, key) && typeof normalized[key] !== 'boolean') throw new Error('搜图开关必须为布尔值');
  }
  if (Object.hasOwn(normalized, 'relayUrl')) {
    if (typeof normalized.relayUrl !== 'string' || normalized.relayUrl.length > 500) throw new Error('搜图地址必须为文本');
    validateRelayUrl(normalized.relayUrl);
  }
  if (Object.hasOwn(normalized, 'relayToken') && (typeof normalized.relayToken !== 'string' || normalized.relayToken.length > 512 || normalized.relayToken.length > 0 && normalized.relayToken.length < 32 || /[\r\n]/.test(normalized.relayToken))) throw new Error('搜图令牌须为32—512字符（留空可清除）');
  if (Object.hasOwn(normalized, 'defaultPlatform') && !IMAGE_SEARCH_PLATFORMS.includes(normalized.defaultPlatform)) throw new Error('未知搜图平台');
  if (Object.hasOwn(normalized, 'platforms') && (!normalized.platforms || Array.isArray(normalized.platforms) || typeof normalized.platforms !== 'object'
    || Object.entries(normalized.platforms).some(([key, value]) => !IMAGE_SEARCH_PLATFORMS.includes(key) || typeof value !== 'boolean'))) throw new Error('搜图平台开关无效');
  if (Object.hasOwn(normalized, 'allowedGroups') && (!Array.isArray(normalized.allowedGroups) || normalized.allowedGroups.length > 500
    || normalized.allowedGroups.some((id) => typeof id !== 'string' || !/^\d{5,15}$/.test(id)))) throw new Error('搜图群白名单须为最多500项群号文本数组');
  for (const [key, min, max] of [['timeoutSeconds', 10, 90], ['limit', 1, IMAGE_SEARCH_LIMIT_MAX], ['maxAttachedImages', 1, IMAGE_SEARCH_ATTACH_MAX], ['cooldownSeconds', 0, 3600], ['traceMinSimilarity', 0.8, 1]]) {
    if (Object.hasOwn(normalized, key) && (!Number.isFinite(normalized[key]) || normalized[key] < min || normalized[key] > max || (key !== 'traceMinSimilarity' && !Number.isInteger(normalized[key])))) throw new Error(`搜图设置 ${key} 必须在 ${min}—${max} 之间`);
  }
}

export function imageSearchConfig(raw = {}) {
  const normalized = normalizeLegacyImageSearch(raw) || {};
  const config = {
    ...structuredClone(DEFAULT_IMAGE_SEARCH_CONFIG),
    ...normalized,
    platforms: { ...DEFAULT_IMAGE_SEARCH_CONFIG.platforms, ...(normalized.platforms && typeof normalized.platforms === 'object' && !Array.isArray(normalized.platforms) ? normalized.platforms : {}) }
  };
  validateImageSearchPatch(config);
  return config;
}
