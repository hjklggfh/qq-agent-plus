export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const PLATFORM_LABELS = Object.freeze({
  serpapi: 'Google Lens（SerpApi）',
  yandex: 'Yandex',
  trace: 'trace.moe（动画原片）',
  animetrace: 'AnimeTrace（番剧/Galgame 角色）'
});

export function publicLink(raw) {
  try {
    const url = new URL(raw);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.href.length > 2000 || /\[CQ:/i.test(url.href)) return '';
    return url.href;
  } catch { return ''; }
}

export function cleanTitle(value, max = 180) {
  return String(value || '').replace(/\[CQ:[^\]]*\]/gi, '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

export async function boundedBody(response, maxBytes, signal) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body || []) {
    signal?.throwIfAborted();
    size += chunk.length;
    if (size > maxBytes) throw new Error('响应超过大小限制');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function formatCandidatePair(item) {
  const character = cleanTitle(item?.character, 80);
  const work = cleanTitle(item?.work, 100);
  if (character && work) return `${character}《${work}》`;
  return character || work || '';
}

export function formatSearchReply(reports, limit = 3, options = {}) {
  const header = options.mode === 'anime'
    ? '🎬 找番剧 / 角色识别结果'
    : '以图搜图结果（匹配网页不代表原创出处）';
  const lines = [header];
  for (const report of reports) {
    const label = PLATFORM_LABELS[report.platform] || '搜图';
    if (report.status !== 'ok') {
      lines.push(`\n${label}：${cleanTitle(report.message || '未找到可靠结果')}`);
      continue;
    }
    lines.push(`\n${label}`);
    if (report.platform === 'animetrace') {
      if (report.isAi === true) lines.push('AI 绘图检测：疑似 AI 生成图片');
      const offset = Number.isInteger(options.startIndex) && options.startIndex >= 0 ? options.startIndex : 0;
      for (const [i, row] of (report.results || []).slice(0, limit).entries()) {
        const character = cleanTitle(row.character, 80);
        const work = cleanTitle(row.work, 100);
        const primary = character && work
          ? `${character} — 《${work}》`
          : cleanTitle(row.title) || character || work || '未知角色';
        lines.push(`${offset + i + 1}. ${primary}${row.notConfident ? '（置信度较低）' : ''}`);
        const backups = Array.isArray(row.candidates)
          ? row.candidates.slice(1, 3).map(formatCandidatePair).filter(Boolean)
          : [];
        if (backups.length) lines.push(`其他候选：${backups.join(' / ')}`);
      }
      continue;
    }
    for (const [i, row] of (report.results || []).slice(0, limit).entries()) {
      const url = publicLink(row.url);
      if (!url) continue;
      lines.push(`${i + 1}. ${cleanTitle(row.title) || '匹配网页'}`);
      if (report.platform === 'serpapi') {
        const kind = { post: '帖子', profile: '资料页', search: '搜索页', page: '网页' }[row.kind] || '网页';
        const match = row.match === 'exact' ? 'Lens 完全匹配分区' : row.match === 'cropped_visual' ? 'Lens 自动裁剪相似图片分区' : 'Lens 相似图片分区';
        lines.push(`来源：${cleanTitle(row.source, 80) || new URL(url).hostname} · ${kind} · ${match}${row.account ? ` · 链接账号 ${cleanTitle(row.account, 40)}` : ''}（请核对是否原创）`);
      } else if (report.platform !== 'trace') {
        lines.push(`来源网站：${new URL(url).hostname}（请核对是否原创）`);
      }
      if (report.platform === 'trace' && Number.isFinite(row.similarity)) {
        if (row.isAdult === true) lines.push('分类：NSFW（成人条目）');
        const stamp = (n) => `${Math.floor(n / 60)}:${String(Math.floor(n % 60)).padStart(2, '0')}`;
        lines.push(`第${cleanTitle(row.episode ?? '未知')}集 · 相似度 ${(row.similarity * 100).toFixed(1)}%${Number.isFinite(row.from) && Number.isFinite(row.to) ? ` · ${stamp(row.from)}—${stamp(row.to)}（对应片源）` : ''}`);
      }
      lines.push(url);
    }
  }
  return lines.join('\n');
}

export function formatFindReply(report) {
  const lines = ['🎯 搜索结果'];
  if (report?.status !== 'ok' || !report.results?.length) {
    lines.push(`\n🔎 匹配：${cleanTitle(report?.message || '没有找到可核对的公开线索')}`);
    return lines.join('\n');
  }
  const candidates = report.results.filter((item) => publicLink(item.url));
  const score = (row) => (row.kind === 'post' ? 100 : row.kind === 'profile' ? 70 : row.kind === 'search' ? 30 : 0)
    + (row.match === 'exact' ? 25 : 0)
    + (row.account ? 10 : 0);
  const row = candidates.sort((a, b) => score(b) - score(a))[0];
  if (!row) return `${lines[0]}\n\n🔎 匹配：没有找到可核对的公开线索`;
  const site = cleanTitle(row.source, 80) || new URL(row.url).hostname;
  const platform = site.startsWith('X (') ? 'X (Twitter)' : site.replace(/ \([^)]*\)$/, '');
  const kind = { post: '帖子', profile: '资料页', search: '搜索页', page: '网页' }[row.kind] || '网页';
  const match = row.match === 'exact' ? '完全匹配线索' : row.match === 'cropped_visual' ? '自动裁剪后的相似图片线索' : '视觉匹配线索';
  const title = cleanTitle(row.title, 100) || '未确认';
  const account = row.match === 'cropped_visual' ? '未确认' : cleanTitle(row.account, 40) || '未确认';
  const name = account !== '未确认' && ['post', 'profile'].includes(row.kind) ? account.replace(/^@/, '') : '未确认';
  lines.push(`\n🌐 平台：${platform}`);
  lines.push(`🔎 匹配：${match} · ${kind}`);
  lines.push(`👤 名字：${name}`);
  lines.push(`🆔 账号：${account}`);
  lines.push(`📄 页面标题：${title}`);
  lines.push(`🔗 来源：${publicLink(row.url)}`);
  lines.push(row.kind === 'search'
    ? '\n⚠️ 这只是搜索／发现页，尚未确认具体账号或原帖，请自行核对。'
    : row.match === 'cropped_visual'
      ? '\n⚠️ 原图无结果，仅找到裁剪后的相似图片；账号可能与原图无关，请自行核对。'
      : '\n⚠️ 名字默认取链接账号名，不代表真实姓名或原创作者；识图可能有误，请自行核对。');
  return lines.join('\n');
}
