const ALIASES = Object.freeze({
  google: 'serpapi',
  '谷歌': 'serpapi',
  lens: 'serpapi',
  serpapi: 'serpapi',
  '谷歌api': 'serpapi',
  yandex: 'yandex',
  trace: 'anime',
  '动画': 'anime',
  '番剧': 'anime',
  '找番剧': 'anime',
  gal: 'anime',
  galgame: 'anime',
  '角色': 'anime',
  'trace.moe': 'trace',
  animetrace: 'animetrace',
  all: 'all',
  '全部': 'all'
});

// OneBot 字符串模式仅解析已知 CQ 段；图片 URL 仍须经过宿主安全下载层。
export function searchSegments(message) {
  if (Array.isArray(message)) return message;
  const segments = [];
  let offset = 0;
  const decode = (s) => s.replace(/&#44;/g, ',').replace(/&#91;/g, '[').replace(/&#93;/g, ']').replace(/&amp;/g, '&');
  for (const match of String(message || '').matchAll(/\[CQ:(image|reply|at),([^\]]*)\]/g)) {
    segments.push({ type: 'text', data: { text: String(message).slice(offset, match.index) } });
    const data = Object.fromEntries(match[2].split(',').map((part) => { const i = part.indexOf('='); return [part.slice(0, i), decode(part.slice(i + 1))]; }));
    segments.push({ type: match[1], data });
    offset = match.index + match[0].length;
  }
  segments.push({ type: 'text', data: { text: String(message).slice(offset) } });
  return segments;
}

export function imageSearchCommand(message) {
  const segments = searchSegments(message);
  const text = segments.filter((s) => s?.type === 'text').map((s) => s.data?.text || '').join('').trim();
  if (/^\/?找鸡$/.test(text)) return { platform: 'serpapi', mode: 'find', segments };
  if (/^\/?找番剧$/.test(text)) return { platform: 'anime', mode: 'anime', segments };
  const match = text.match(/^\/?搜图(?:\s+(\S+))?\s*$/i);
  if (!match) return null;
  const platform = match[1] ? ALIASES[match[1].toLowerCase()] || 'invalid' : 'serpapi';
  return { platform, mode: platform === 'anime' ? 'anime' : 'search', segments };
}
