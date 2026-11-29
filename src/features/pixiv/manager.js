import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pixivConfig, validRatings } from './config.js';
import { createPixivEngine } from './engine.js';
import { registerBuiltinFeature } from '../feature-registry.js';
import { imageType } from '../../core/image-type.js';
import { buildPixivPdf, sweepPdfJobs } from './pdf.js';
import { PixivFileCache, cacheKey } from './file-cache.js';

function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
const titleText = (s) => String(s || '').replace(/\[CQ:[^\]]*\]/gi, '').replace(/[\x00-\x1f]/g, ' ').slice(0, 180);
const fileSize = (bytes) => bytes < 1048576 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
function downloadFailure(error) {
  const status = Number(error?.status);
  if (status >= 500 && status <= 599) return `图片接口暂时异常（HTTP ${status}），请稍后再试。`;
  if (status === 429) return '图片接口限流（HTTP 429），请稍后再试。';
  if (status === 403) return '图片接口拒绝访问（HTTP 403）。';
  if ([404, 410].includes(status)) return `暂无法获取图片（图片接口返回 HTTP ${status}，可能接口异常或作品受限，不能据此确认作品已删除）。`;
  if (error?.tooBig) return '图片超过单张下载上限，可在 PID 设置调整下载大小或图片尺寸。';
  const message = String(error?.message || '');
  if (/超时|timeout|timed out|abort/i.test(message)) return '图片下载超时，请稍后再试。';
  if (error?.code === 'ENOSPC') return '服务器磁盘空间不足，无法保存图片。';
  if (['EACCES', 'EPERM'].includes(error?.code)) return '服务器无法写入图片临时目录。';
  if (error?.netError) return '暂时无法连接图片接口，请稍后再试；若持续失败请联系管理员检查线路。';
  if (/不是图片/.test(message)) return '图片接口返回的内容不是支持的图片。';
  return '图片下载失败，请稍后再试。';
}
function metadataImageUrl(raw) {
  try {
    const url = new URL(raw);
    // 此接口的 /image/ 反代需要另行申请 Key；仅取公开详情，图片仍走现有完整路径反代。
    if (url.hostname === 'pixiv.yuki.sh' && url.pathname.startsWith('/image/')) {
      url.hostname = 'i.pixiv.re';
      url.pathname = url.pathname.slice('/image'.length);
      url.search = ''; url.hash = '';
    }
    return url.href;
  } catch { return raw; }
}
function formatMeituCaption(item) {
  const title = titleText(item?.title) || '（无题）';
  const author = titleText(item?.author) || '（未知作者）';
  const tags = (Array.isArray(item?.tags) ? item.tags : [])
    .map((t) => titleText(typeof t === 'string' ? t : (t?.tag ?? t?.name ?? t?.translated_name ?? '')).trim())
    .filter(Boolean)
    .slice(0, 15);
  const tagLine = tags.join('、').slice(0, 240);
  const lines = [`标题: ${title}`, `作者: ${author}`];
  if (tagLine) lines.push(`标签: ${tagLine}`);
  lines.push(`PID: ${item.pid}`);
  return lines.join('\n');
}
function meituCandidateUrls(item, useOfficialHost) {
  const raw = Array.isArray(item?.imageUrls) && item.imageUrls.length
    ? item.imageUrls
    : (item?.imageUrl ? [item.imageUrl] : []);
  const normalized = [];
  for (const u of raw) {
    try {
      const parsed = new URL(u);
      if (parsed.hostname === 'i.pximg.net' && !useOfficialHost) parsed.hostname = 'i.pixiv.re';
      else if (parsed.hostname === 'i.pixiv.re' && useOfficialHost) parsed.hostname = 'i.pximg.net';
      if (!normalized.includes(parsed.href)) normalized.push(parsed.href);
    } catch { /* 忽略无效地址 */ }
  }
  // 方案 A：仅保留原图(original)与官方高清(regular/master1200)，避免回落为小缩略图。
  const preferred = normalized.filter((u) => /\/img-original\/|\/img-master\//.test(u) && !/\/c\/\d+x\d+/.test(u));
  const list = preferred.length ? preferred : normalized.filter((u) => !/\/c\/\d+x\d+/.test(u));
  return list.slice(0, 2);
}

export class PixivManager {
  constructor(options) {
    this.options = options;
    this.dir = path.join(options.dataDir, 'pixiv');
    this.stateDir = path.join(this.dir, 'state');
    this.metadata = readJson(path.join(this.dir, 'metadata.json'), {});
    this.overrides = readJson(path.join(this.dir, 'ratings.json'), {});
    if (!this.metadata || typeof this.metadata !== 'object' || Array.isArray(this.metadata)) this.metadata = {};
    if (!this.overrides || typeof this.overrides !== 'object' || Array.isArray(this.overrides)) this.overrides = {};
    const history = readJson(path.join(this.dir, 'history.json'), []);
    this.history = (Array.isArray(history) ? history : []).filter((r) => r && typeof r === 'object').slice(-50).map((r) => ({ ...r, status: r.status === 'running' ? 'interrupted' : r.status }));
    this.active = null;
    this.task = null;
    this.cooldowns = new Map();
    this.meituActive = new Map();
    this.meituCooldowns = new Map();
    this.engine = options.engine || createPixivEngine({ stateDir: this.stateDir, getSettings: () => this.settings(), log: options.log, fetchImpl: options.fetchImpl });
    this.files = new PixivFileCache(path.join(this.dir, 'file-cache'), () => this.settings());
    this.files.sweep();
    this.cacheTimer = setInterval(() => this.files.sweep(), 30 * 60 * 1000);
    this.cacheTimer.unref?.();
    registerBuiltinFeature({ id: 'pixiv', toolDefs: this.toolDefs() });
  }
  settings() { return pixivConfig(this.options.getConfig().pixiv); }
  allowed(chatKey) {
    const s = this.settings();
    if (!s.enabled || !this.options.canRun(chatKey)) return false;
    const [kind, id] = String(chatKey || '').split(':');
    if (kind === 'private') return s.allowPrivate !== false;
    if (kind === 'group') {
      if (!id) return false;
      if (s.deniedGroups.includes(id)) return false;
      if (s.groupScope === 'allowlist') return s.allowedGroups.includes(id);
      return true;
    }
    return false;
  }
  meituAllowed(chatKey) {
    if (!this.options.canRun(chatKey)) return false;
    const s = this.settings();
    const [kind, id] = String(chatKey || '').split(':');
    if (kind === 'group') return s.meituGroups.includes(id);
    if (kind === 'private') return s.meituAllowPrivate === true;
    return false;
  }
  isSafeForMeitu(item) {
    if (!item || !item.pid) return false;
    const marked = this.overrides[item.pid];
    if (marked) return marked.rating === 'safe';
    return this.engine.ratingKnown(item) && this.engine.ratingOf(item) === 0;
  }
  migrateState() {
    if (!this.settings().enabled) return;
    const old = path.join(this.options.dataDir, 'plugin-state', 'pixiv-illust');
    for (const file of ['state.json', 'chat-ratings.json']) {
      const target = path.join(this.stateDir, file);
      if (!fs.existsSync(target) && fs.existsSync(path.join(old, file))) {
        const data = JSON.parse(fs.readFileSync(path.join(old, file), 'utf8'));
        writeJson(target, data); // 只复制，原件留作回滚；不覆盖已迁移的数据。
      }
    }
    this.engine.loadState();
  }
  ratings(chatKey) {
    const s = this.settings();
    const migrated = readJson(path.join(this.stateDir, 'chat-ratings.json'), {});
    return s.chatRatings?.[chatKey] || (!s.chatRatingsMigrated && migrated[chatKey]) || s.ratings;
  }
  snapshot() {
    const { cookie, proxyUrl, ...settings } = this.settings();
    const legacy = readJson(path.join(this.stateDir, 'chat-ratings.json'), readJson(path.join(this.options.dataDir, 'plugin-state', 'pixiv-illust', 'chat-ratings.json'), {}));
    return { settings: { ...settings, chatRatings: { ...(!settings.chatRatingsMigrated ? legacy : {}), ...settings.chatRatings }, hasCookie: Boolean(cookie), hasProxyUrl: Boolean(proxyUrl) },
      running: Boolean(this.active), history: this.history.slice().reverse(), overrides: this.overrides };
  }
  setRating(pid, rating) {
    if (!/^\d{5,12}$/.test(String(pid)) || !['safe', 'r18', 'r18g', 'clear'].includes(rating)) throw new Error('作品号或分级无效');
    if (rating === 'clear') delete this.overrides[pid];
    else this.overrides[pid] = { rating, updatedAt: new Date().toISOString() };
    writeJson(path.join(this.dir, 'ratings.json'), this.overrides);
    this.active?.controller.abort();
  }
  enforce() {
    if (this.active && (!this.allowed(this.active.chatKey) || JSON.stringify(this.settings()) !== this.active.settings)) this.active.controller.abort();
    for (const [chatKey, entry] of this.meituActive.entries()) {
      if (!this.meituAllowed(chatKey)) entry.controller.abort();
    }
  }
  async stop() {
    clearInterval(this.cacheTimer);
    this.active?.controller.abort();
    const pending = [this.task];
    for (const entry of this.meituActive.values()) {
      entry.controller.abort();
      if (entry.task) pending.push(entry.task);
    }
    await Promise.allSettled(pending.filter(Boolean));
    await this.engine.dispose?.();
    registerBuiltinFeature({ id: 'pixiv' });
  }
  cache(item) {
    if (!item || !this.engine.ratingKnown(item)) return;
    this.metadata[item.pid] = { ...item, xRestrict: this.engine.ratingOf(item), ratingKnown: true, cachedAt: Date.now() };
    const entries = Object.entries(this.metadata).sort((a, b) => b[1].cachedAt - a[1].cachedAt).slice(0, 200);
    this.metadata = Object.fromEntries(entries);
    writeJson(path.join(this.dir, 'metadata.json'), this.metadata);
  }
  async detail(pid, signal, { imageSize = null } = {}) {
    const s = this.settings();
    const targetSize = imageSize || s.imageSize;
    const cached = this.metadata[pid];
    const cacheHasOriginal = targetSize !== 'original'
      || (Array.isArray(cached?.imageUrls) && cached.imageUrls.some((u) => /\/img-original\//.test(u)));
    if (cached && cacheHasOriginal && Date.now() - cached.cachedAt < 86400000) return cached;
    const template = s.metadataUrlTemplate || 'https://www.pixiv.net/ajax/illust/{pid}';
    // 默认图片链路是国内可用的 Lolicon + pixiv.re，不把官方直连当必需依赖。
    if (!s.metadataUrlTemplate && !s.proxyUrl) return { pid };
    try {
      const raw = await this.engine.requestJson(template.replaceAll('{pid}', pid), { signal });
      const body = raw?.illust || raw?.body?.illust || raw?.body || (raw?.success === true ? raw.data : raw);
      if (raw.error || String(body?.id ?? body?.illust_id) !== pid) throw new Error('作品详情无效');
      const item = this.engine.normalizeItem(body);
      if (!item) throw new Error('作品详情无效');
      const count = Number(body.pageCount ?? body.page_count);
      if (Number.isInteger(count) && count > 0) item.pageCount = Math.min(10000, count);
      item.imageUrls = this.engine.pickSizeUrls(body.urls || body.image_urls || {}, targetSize).map(metadataImageUrl);
      const appPages = body.meta_pages || body.pages;
      if (Array.isArray(appPages)) item.pages = appPages.slice(0, 1000).map((p) => this.engine.pickSizeUrls(p.image_urls || p.urls || {}, targetSize).map(metadataImageUrl));
      if (!item.pageCount && item.pages?.length) item.pageCount = item.pages.length;
      if (!item.pages?.length && item.pageCount > 1 && (!s.metadataUrlTemplate || template.startsWith('https://www.pixiv.net/ajax/illust/'))) {
        try {
          const list = await this.engine.requestJson(`https://www.pixiv.net/ajax/illust/${pid}/pages`, { signal });
          if (Array.isArray(list.body)) item.pages = list.body.slice(0, 1000).map((p) => this.engine.pickSizeUrls(p.urls || {}, targetSize));
        } catch { signal.throwIfAborted(); /* 用详情地址推导页码，仍保留准确页数。 */ }
      }
      this.cache(item);
      return item;
    } catch {
      signal.throwIfAborted();
      return { pid };
    }
  }
  checkRating(item, chatKey) {
    const allowed = this.ratings(chatKey);
    if (!validRatings(allowed)) throw new Error('会话分级设置无效，请在 PID 搜索设置中检查');
    const marked = this.overrides[item.pid];
    const known = Boolean(marked) || this.engine.ratingKnown(item);
    const rating = marked?.rating || ['safe', 'r18', 'r18g'][this.engine.ratingOf(item)];
    if (!known) {
      if (this.settings().unknownRatingPolicy !== 'adult-only' || !allowed.includes('r18') || !allowed.includes('r18g')) {
        throw new Error(`无法确认 PID ${item.pid} 的分级。请在“设置 → PID 搜索”核实并标记该作品，或配置可用的作品详情接口；当前未发送图片。`);
      }
      return '未知分级（当前会话明确允许成人全部档位）';
    }
    if (!allowed.includes(rating)) throw new Error(`PID ${item.pid} 的分级为 ${rating}，当前会话不允许，未发送图片。`);
    return `${rating}${marked ? '（管理员标记）' : ''}`;
  }
  start(args, chatKey, messageId, signal) {
    if (this.active) return Promise.resolve({ content: 'PID 搜索正忙，请稍后再试。', isError: true, immediate: true });
    if (!this.allowed(chatKey)) return Promise.resolve({ content: 'PID 搜索未启用或当前会话不可用。', isError: true, immediate: true });
    if (Date.now() - (this.cooldowns.get(chatKey) || 0) < this.settings().cooldownSeconds * 1000) return Promise.resolve({ content: 'PID 请求过于频繁，请稍后再试。', isError: true, immediate: true });
    const controller = new AbortController();
    this.active = { chatKey, controller, settings: JSON.stringify(this.settings()) };
    this.cooldowns.set(chatKey, Date.now());
    if (this.cooldowns.size > 1000) this.cooldowns.delete(this.cooldowns.keys().next().value);
    this.task = this.run(args, chatKey, `pixiv-${messageId}`, controller, signal).finally(() => { this.active = null; this.task = null; });
    return this.task;
  }
  startMeitu(args, chatKey, messageId, replyMessageId = null, signal = null) {
    if (!this.meituAllowed(chatKey)) return Promise.resolve({ ignored: true });
    if (this.meituActive.has(chatKey)) return Promise.resolve({ content: '上一张美图还在获取中，请稍候。', isError: true, immediate: true });
    const s = this.settings();
    if (Date.now() - (this.meituCooldowns.get(chatKey) || 0) < s.meituCooldownSeconds * 1000) {
      return Promise.resolve({ content: '美图请求过于频繁，请稍后再试。', isError: true, immediate: true });
    }
    const controller = new AbortController();
    this.meituCooldowns.set(chatKey, Date.now());
    if (this.meituCooldowns.size > 1000) this.meituCooldowns.delete(this.meituCooldowns.keys().next().value);
    const entry = { controller, task: null };
    this.meituActive.set(chatKey, entry);
    const task = this.runMeitu(args, chatKey, `pixiv-meitu-${messageId}`, replyMessageId, controller, signal)
      .finally(() => { if (this.meituActive.get(chatKey) === entry) this.meituActive.delete(chatKey); });
    entry.task = task;
    return task;
  }
  async runMeitu(args, chatKey, runId, replyMessageId, controller, parentSignal) {
    const s = this.settings();
    const startedMs = Date.now();
    const timeoutMs = Math.min(Math.max(Number(s.timeoutMs) || 15000, 15000) * 3, 90000);
    const signal = AbortSignal.any([controller.signal, ...(parentSignal ? [parentSignal] : []), AbortSignal.timeout(timeoutMs)]);
    const keyword = String(args?.keyword || '').trim().slice(0, 100);
    const record = { id: randomUUID(), chatKey, format: 'meitu', ...(keyword ? { keyword } : {}), startedAt: new Date().toISOString(), status: 'running', pages: [], failedPages: [], cacheImageHits: 0, cachePdfHits: 0 };
    this.history.push(record); this.history = this.history.slice(-50);
    const save = () => writeJson(path.join(this.dir, 'history.json'), this.history);
    const guard = setInterval(() => this.enforce(), 500);
    let sending = false;
    try {
      if (!this.options.image) throw new Error('当前宿主不支持单图发送');
      this.engine.loadState(); this.engine.sweepTemp?.(); save();
      const meituSettings = {
        ...this.engine.settings(),
        imageSize: 'original',
        maxImageBytes: s.meituMaxImageBytes,
        downsampleOverBytes: s.downsampleOverBytes > 0 ? s.downsampleOverBytes : 800 * 1024,
        downsampleMaxEdge: s.meituMaxEdge
      };
      // 强制仅检索全年龄（0 = safe），永不请求 R18。
      const found = await this.engine.searchIllusts(meituSettings, keyword, 1, new Set([0]), { signal });
      const safeItems = (found.items || []).filter((item) => this.isSafeForMeitu(item));
      const poolLimit = Math.max(s.poolSize, 10);
      const exclude = new Set([...this.engine.seenSet(), ...this.engine.deadSet()]);
      let works = this.engine.buildTryList(safeItems, exclude, poolLimit, 1, Math.max(s.retryCandidates, 3));
      // 若同关键词下的候选恰好都已发过，允许在安全结果内重新抽卡避免空手返回。
      if (!works.length && safeItems.length) {
        works = this.engine.buildTryList(safeItems, this.engine.deadSet(), poolLimit, 1, Math.max(s.retryCandidates, 3));
      }
      this.options.log?.info?.(`[meitu] ${chatKey} 检索完成（${found.backend}，候选 ${works.length}/${safeItems.length}，耗时 ${Date.now() - startedMs}ms）`);
      if (!works.length) throw new Error(keyword ? `没有找到“${keyword}”相关的全年龄作品，请换个关键词试试。` : '暂时没有获取到可用美图，请稍后再试。');

      let lastError = null;
      const useOfficialHost = Boolean(this.engine.resolveProxyUrl(meituSettings) || meituSettings.imageRelayUrl);
      for (const candidate of works) {
        signal.throwIfAborted();
        if (!this.meituAllowed(chatKey)) throw new Error('当前会话已关闭美图功能。');
        let work = candidate;
        let urls = meituCandidateUrls(work, useOfficialHost);
        if (!urls.length) {
          const detailed = await this.detail(work.pid, signal, { imageSize: 'original' });
          if (!this.isSafeForMeitu(detailed)) continue;
          work = { ...work, ...detailed, tags: detailed.tags?.length ? detailed.tags : work.tags };
          urls = meituCandidateUrls(work, useOfficialHost);
        }
        if (!urls.length) continue;

        let got = null;
        try {
          // 优先拉取原图并走中转或本地压缩（最长边 meituMaxEdge），超限或不可用时按方案 A 回退官方 regular。
          got = await this.engine.fetchImage(
            { ...work, imageUrl: '', imageUrls: urls, thumbnail: '' },
            meituSettings,
            { allowTemplate: false, skipRelay: false, skipDownsample: false, signal }
          );
          const gotRelayed = Boolean(got.relayed);
          const gotDownsized = Boolean(got.downsized);
          const buffer = fs.readFileSync(got.file);
          if (!imageType(buffer)) throw new Error('返回内容不是支持的图片');
          try { fs.unlinkSync(got.file); } catch { /* 临时目录后续清理 */ }
          got = null;

          if (!this.meituAllowed(chatKey)) throw new Error('当前会话已关闭美图功能。');
          signal.throwIfAborted();
          const caption = formatMeituCaption(work);
          sending = true;
          await this.options.image(chatKey, {
            url: `base64://${buffer.toString('base64')}`,
            bytes: buffer.length,
            label: titleText(work.title) || `Pixiv ${work.pid}`,
            text: caption
          }, {
            runId,
            ...(replyMessageId !== null && replyMessageId !== undefined && String(replyMessageId).trim() !== ''
              ? { replyToMessageId: replyMessageId }
              : {}),
            signal
          });
          sending = false;
          record.pages.push({ pid: work.pid, page: 1 });
          record.status = 'done';
          this.cache(work);
          this.engine.markSeen(work.pid);
          this.options.log?.info?.(`[meitu] ${chatKey} 发送成功 PID ${work.pid}（${Math.round(buffer.length / 1024)}KB，${gotRelayed ? '中转压缩' : (gotDownsized ? '本地压缩' : '原图')}，总耗时 ${Date.now() - startedMs}ms）`);
          return { content: `已发送美图 PID ${work.pid}` };
        } catch (error) {
          if (got?.file) { try { fs.rmSync(got.file, { force: true }); } catch { /* 保留主流程 */ } }
          if (sending) throw error;
          signal.throwIfAborted();
          lastError = error;
          this.options.log?.warn?.(`[meitu] ${chatKey} 候选 PID ${work.pid} 下载失败：${String(error?.message || error).slice(0, 200)}`);
          record.failedPages.push({
            pid: work.pid,
            page: 1,
            reason: downloadFailure(error),
            ...(Number.isInteger(Number(error?.status)) ? { status: Number(error.status) } : {})
          });
          if ([404, 410].includes(Number(error?.status))) this.engine.markDead(work.pid);
        }
      }
      throw new Error(lastError ? downloadFailure(lastError) : '暂时没有获取到可发送的美图，请稍后再试。');
    } catch (error) {
      record.status = sending ? 'send-unknown' : signal.aborted ? 'cancelled' : 'failed';
      const content = sending
        ? '美图发送结果未确认，请先检查聊天记录。'
        : signal.aborted
          ? '美图获取已取消或超时，请稍后再试。'
          : String(error?.message || '获取美图失败').slice(0, 300);
      record.error = content;
      this.options.log?.warn?.(`[meitu] ${chatKey} 结束（${record.status}，耗时 ${Date.now() - startedMs}ms）：${content}；raw=${String(error?.message || error).slice(0, 200)}`);
      return { content, isError: true, sendUnknown: sending };
    } finally {
      record.finishedAt = new Date().toISOString();
      try { save(); } catch { /* 落盘失败不触发重复发送 */ }
      clearInterval(guard);
    }
  }
  async run(args, chatKey, runId, controller, parentSignal) {
    const s = this.settings();
    const format = args.outputFormat || s.outputFormat;
    const pdf = format === 'pdf';
    const pageLimit = pdf ? s.maxPdfPages : s.maxPages;
    const signal = AbortSignal.any([controller.signal, ...(parentSignal ? [parentSignal] : []), AbortSignal.timeout(s.taskTimeoutSeconds * 1000)]);
    const record = { id: randomUUID(), chatKey, format, startedAt: new Date().toISOString(), status: 'running', pages: [], failedPages: [], cacheImageHits: 0, cachePdfHits: 0 };
    this.history.push(record); this.history = this.history.slice(-50);
    const save = () => writeJson(path.join(this.dir, 'history.json'), this.history);
    const guard = setInterval(() => this.enforce(), 500);
    this.engine.setSignal(signal);
    let sending = false;
    let jobDir;
    const summaries = [];
    const notify = async (text) => {
      this.enforce(); signal.throwIfAborted();
      sending = true;
      await this.options.send(chatKey, [text], { runId, signal, preserveCode: false });
      sending = false;
    };
    try {
      if (!['images', 'pdf'].includes(format)) throw new Error('发送方式无效');
      if (pdf) {
        if (!this.options.file) throw new Error('当前宿主不支持文件发送');
        const root = path.join(this.dir, 'pdf');
        sweepPdfJobs(root);
        jobDir = fs.mkdtempSync(path.join(root, 'job-'));
        fs.chmodSync(jobDir, 0o700);
      }
      this.migrateState(); this.engine.sweepTemp?.(); save();
      this.files.sweep();
      const pid = this.engine.extractPid(args.pid) || this.engine.extractPid(args.url);
      await notify(pid ? `🔍 开始处理 PID ${pid}…` : '🔍 开始搜索 Pixiv 作品…');
      let works;
      if (pid) works = [await this.detail(pid, signal)];
      else {
        if (!String(args.keyword || '').trim()) throw new Error('请提供 PID、作品链接或关键词');
        const allowed = new Set(this.ratings(chatKey).map((v) => ['safe', 'r18', 'r18g'].indexOf(v)));
        const found = await this.engine.searchIllusts(this.engine.settings(), String(args.keyword).slice(0, 100), Math.min(s.maxCount, Number(args.count) || 1), allowed);
        works = this.engine.buildTryList(found.items, new Set([...this.engine.seenSet(), ...this.engine.deadSet()]), s.poolSize, Math.min(s.maxCount, Number(args.count) || 1), s.retryCandidates);
        if (!works.length) throw new Error('没有找到当前会话允许分级的作品，请换个关键词。');
        for (const item of works) this.cache(item);
      }
      for (const item of works) {
        if (!pid && new Set(record.pages.map((p) => p.pid)).size >= Math.min(s.maxCount, Number(args.count) || 1)) break;
        const rating = this.checkRating(item, chatKey);
        const from = Number(args.startPage || 1);
        const to = args.endPage === undefined ? Math.min(10000, from + pageLimit - 1) : Number(args.endPage);
        if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from || to > 10000 || to - from + 1 > pageLimit) throw new Error(`页码无效；每次最多 ${pageLimit} 页，可用“PID ${item.pid} 21-40${pdf ? ' PDF' : ''}”指定范围。`);
        const last = item.pageCount ? Math.min(item.pageCount, to) : to;
        if (from > last) throw new Error(`作品只有 ${item.pageCount} 页，请检查起始页。`);
        // Hash the full rendering identity (including credentials) without persisting secrets.
        const variant = cacheKey(Object.fromEntries(['imageSize', 'maxImageBytes', 'downsampleMaxEdge', 'downsampleQuality',
          'downsampleOverBytes', 'imageUrlTemplate', 'metadataUrlTemplate', 'proxyUrl', 'imageRelayUrl', 'cookie'].map((key) => [key, s[key]])));
        const imageKey = (page) => cacheKey({ kind: 'image-v1', variant, pid: item.pid, page });
        const pdfKey = cacheKey({ kind: 'pdf-v1', variant, pid: item.pid, from, last });
        let cachedPdf = pdf && from === 1 && last === item.pageCount
          ? this.files.get(pdfKey, path.join(jobDir, 'cached.pdf'), s.pdfMaxBytes) : null;
        if (cachedPdf && (!Array.isArray(cachedPdf.pages) || cachedPdf.pages.length !== last
          || cachedPdf.pages.some((p, i) => p !== i + 1))) {
          fs.rmSync(cachedPdf.file, { force: true }); this.files.drop(pdfKey); cachedPdf = null;
        }
        if (cachedPdf) record.cachePdfHits++;
        let batch = [], bytes = 0, seed = item, stopped = '', missingWork = false;
        const pdfFiles = [];
        const flush = async () => {
          if (!batch.length) return;
          signal.throwIfAborted(); this.enforce(); signal.throwIfAborted();
          const note = `Pixiv ${item.pid} · ${titleText(item.title)} · ${titleText(item.author)}\n分级：${rating}\n第 ${batch.map((p) => p.page).join('、')} 页${item.pageCount ? `／共 ${item.pageCount} 页` : '（总页数未知）'}\nhttps://www.pixiv.net/artworks/${item.pid}`;
          const nodes = [{ type: 'node', data: { uin: String(this.options.onebot.selfId || ''), name: 'PID 搜索', content: [{ type: 'text', data: { text: note } }] } },
            ...batch.map((p) => ({ type: 'node', data: { uin: String(this.options.onebot.selfId || ''), name: `第 ${p.page} 页`, content: [{ type: 'image', data: { file: `base64://${p.buffer.toString('base64')}` } }] } }))];
          sending = true;
          await this.options.forward(chatKey, { nodes, label: `Pixiv ${item.pid}` }, { runId, signal });
          sending = false;
          record.pages.push(...batch.map((p) => ({ pid: item.pid, page: p.page })));
          batch = []; bytes = 0;
          try { save(); } catch (error) { error.checkpoint = true; throw error; }
        };
        const pending = new Map();
        const fetchPage = async (page) => {
          signal.throwIfAborted();
          const destination = path.join(jobDir || path.join(this.stateDir, 'tmp'), `cached-${randomUUID()}.img`);
          const hit = this.files.get(imageKey(page), destination, s.maxImageBytes);
          if (hit) { record.cacheImageHits++; return { ...hit, fromCache: true }; }
          let urls = item.pages?.[page - 1] || (page === 1 ? item.imageUrls : this.engine.pageUrlsOf(seed, page - 1, s.imageSize));
          urls = (urls || []).map((raw) => {
            try { const u = new URL(raw); if (u.hostname === 'i.pximg.net' && !s.proxyUrl) u.hostname = 'i.pixiv.re'; return u.href; } catch { return ''; }
          }).filter(Boolean);
          if (page > 1 && !urls.length) {
            // PID 简写页码从1起；不能退回不带页码的模板，否则会重复首页。
            const base = s.imageUrlTemplate.replaceAll('{pid}', item.pid);
            const suffix = this.engine.parseSuffixPath(base);
            if (suffix) urls = [`${suffix.origin}/${item.pid}-${page}.${suffix.ext}`];
          }
          return this.engine.fetchImage({ ...item, imageUrl: '', imageUrls: urls, thumbnail: '' }, this.engine.settings(), { allowTemplate: page === 1 && !urls.length });
        };
        let front = from, cursor = from, activeDownloads = 0, closing = false;
        const pump = () => {
          const width = s.imageRelayUrl && item.pageCount && (item.pages?.length || this.engine.parseOriginalPath(seed.imageUrl)) ? s.downloadConcurrency : 1;
          const ahead = width > 1 ? width * 2 : 1;
          while (!closing && activeDownloads < width && cursor <= Math.min(last, front + ahead - 1)) {
            const page = cursor++; activeDownloads++;
            pending.set(page, Promise.resolve().then(() => fetchPage(page)).then((got) => ({ got }), (error) => ({ error }))
              .then((entry) => { activeDownloads--; pump(); return entry; }));
          }
        };
        try {
            for (let page = from; !cachedPdf && page <= last; page++) {
              signal.throwIfAborted();
              front = page; pump();
              try {
                const entry = await pending.get(page); pending.delete(page);
                if (entry.error) throw entry.error;
                const got = entry.got;
                seed = { ...item, imageUrl: got.usedUrl || got.url || seed.imageUrl, imageUrls: [got.usedUrl || got.url || seed.imageUrl].filter(Boolean) };
                if (page === 1 && this.engine.ratingKnown(item) && this.engine.parseOriginalPath(seed.imageUrl)) {
                  item.imageUrls = this.engine.sizeUrlsFromOriginal(seed.imageUrl, s.imageSize);
                  this.cache(item); // 已核实分级的作品记住真实路径，后续请求无需重复查询PID短链。
                }
                const buffer = fs.readFileSync(got.file);
                if (!imageType(buffer)) { fs.rmSync(got.file, { force: true }); throw new Error('返回内容不是图片'); }
                if (!got.fromCache) this.files.put(imageKey(page), got.file, { url: got.usedUrl || got.url || seed.imageUrl });
                if (pdf) {
                  try {
                    if (bytes + buffer.length > s.pdfMaxBytes) {
                      stopped = '已到 PDF 图片总大小上限，后续页面未下载；请指定后续页码继续';
                      break;
                    }
                    const file = path.join(jobDir, `${item.pid}-${page}.img`);
                    fs.renameSync(got.file, file);
                    pdfFiles.push({ page, file }); bytes += buffer.length;
                  } finally {
                    try { fs.unlinkSync(got.file); } catch { /* 已移动或已删除。 */ }
                  }
                  continue;
                }
                try { fs.unlinkSync(got.file); } catch { /* 下次清理临时目录。 */ }
                if (batch.length && (batch.length >= s.pagesPerBatch || bytes + buffer.length > s.forwardBudgetBytes)) await flush();
                if (buffer.length > s.forwardBudgetBytes) { record.failedPages.push({ pid: item.pid, page, reason: '图片超过单批大小限制' }); continue; }
                batch.push({ page, buffer }); bytes += buffer.length;
              } catch (error) {
                if (sending || error.checkpoint) throw error;
                signal.throwIfAborted();
                if (!item.pageCount && [404, 410].includes(Number(error.status))) {
                  missingWork = page === 1;
                  if (missingWork) record.failedPages.push({ pid: item.pid, page, reason: downloadFailure(error), status: Number(error.status) });
                  stopped = '未知总页数，遇到不存在的页面后停止探测'; break;
                }
                record.failedPages.push({ pid: item.pid, page, reason: downloadFailure(error),
                  ...(Number.isInteger(Number(error.status)) ? { status: Number(error.status) } : {}) });
                if (!item.pageCount) { stopped = `第 ${page} 页暂时取不到，后续页数未确认`; break; }
              }
            }
        } finally {
          closing = true;
          // 取消、总量上限或异常退出后也收回已预取文件，不留下孤立下载。
          for (const result of await Promise.all(pending.values())) {
            if (result.got?.file) { try { fs.rmSync(result.got.file, { force: true }); } catch { /* 后续临时目录清理兜底。 */ } }
          }
        }
        const incomplete = stopped || from > 1 || (item.pageCount ? last < item.pageCount : true) || record.failedPages.some((p) => p.pid === item.pid);
        if (pdf && incomplete) record.partial = true;
        if (pdf && (pdfFiles.length || cachedPdf)) {
          signal.throwIfAborted();
          const name = `Pixiv-${item.pid}-${cachedPdf ? from : pdfFiles[0].page}-${cachedPdf ? last : pdfFiles.at(-1).page}${incomplete ? '-部分' : ''}.pdf`;
          let result = cachedPdf;
          if (!result) {
            try {
              result = await (this.options.buildPdf || buildPixivPdf)({ files: pdfFiles,
                output: path.join(jobDir, name), signal, maxBytes: s.pdfMaxBytes,
                pythonPath: this.options.getConfig().jm?.pythonPath });
            } catch (error) {
              if (error.invalidImages) for (const page of pdfFiles) this.files.drop(imageKey(page.page));
              throw error;
            }
          }
          this.enforce(); signal.throwIfAborted();
          if (!cachedPdf && !incomplete) this.files.put(pdfKey, result.file, { pages: result.pages });
          sending = true;
          await this.options.file(chatKey, { file: result.file, name, bytes: result.bytes }, { runId, signal });
          sending = false;
          record.pages.push(...result.pages.map((page) => ({ pid: item.pid, page })));
          summaries.push(`✅ ${titleText(item.title) ? `${titleText(item.title)}（PID ${item.pid}）` : `PID ${item.pid}`} 处理完成\n📎 ${chatKey.startsWith('group:') ? '已上传到本群群文件' : '已发送私聊文件'}（${result.pages.length} 张，${fileSize(result.bytes)}）\n分级：${rating.startsWith('未知') ? '未知分级' : rating}\nhttps://www.pixiv.net/artworks/${item.pid}`);
          try { save(); } catch (error) { error.checkpoint = true; throw error; }
          try {
            for (const page of pdfFiles) fs.rmSync(page.file, { force: true });
            fs.rmSync(result.file, { force: true });
          } catch { /* 文件已发送；清理失败不改变发送结果。 */ }
        } else {
          await flush();
          const count = record.pages.filter((p) => p.pid === item.pid).length;
          if (count) summaries.push(`✅ PID ${item.pid} 已发送 ${count} 张图片\nhttps://www.pixiv.net/artworks/${item.pid}`);
        }
        if (record.pages.some((p) => p.pid === item.pid)) this.engine.markSeen(item.pid);
        else if (missingWork) this.engine.markDead(item.pid);
        record.note = stopped || (item.pageCount && last < item.pageCount ? `作品还有后续页，可发送“PID ${item.pid} ${last + 1}-${Math.min(item.pageCount, last + pageLimit)}${pdf ? ' PDF' : ''}”继续` : !item.pageCount ? '总页数未知，已到本次页数上限，可指定下一页继续' : '');
        if (pdf) {
          const failed = record.failedPages.filter((p) => p.pid === item.pid).length;
          record.note = [failed ? `${failed} 张未取到。` : '',
            !item.pageCount ? '总页数未知，完整性未确认。' : '',
            stopped.includes('总大小上限') ? '已到文件大小上限，可指定范围继续。' : '',
            item.pageCount && last < item.pageCount ? '还有后续图片，可指定范围继续。' : '',
            from > 1 ? '仅处理本次指定范围。' : ''].filter(Boolean).join('');
          if (record.note && summaries.length) summaries[summaries.length - 1] += `\n⚠️ ${record.note}`;
        } else if (record.failedPages.some((p) => p.pid === item.pid) || record.note) {
          const failed = record.failedPages.filter((p) => p.pid === item.pid).length;
          if (summaries.length) summaries[summaries.length - 1] += `\n⚠️ ${failed ? `${failed} 张未取到。` : ''}${record.note || ''}`;
        }
      }
      record.status = record.failedPages.length || (pdf ? record.partial : record.note) ? 'partial' : record.pages.length ? 'done' : 'failed';
      signal.throwIfAborted();
      if (!record.pages.length) {
        const failure = record.failedPages[0];
        throw new Error(failure ? `PID ${failure.pid} 取图失败：${failure.reason}` : '本次没有取得可发送的图片，请稍后再试或确认页码范围。');
      }
      await notify(summaries.join('\n\n'));
      return { content: `已发送 ${record.pages.length} 张图片${pdf ? '（PDF）' : ''}，完成提示已发到会话，不要重复发送。` };
    } catch (error) {
      record.status = sending ? 'send-unknown' : signal.aborted ? 'cancelled' : record.pages.length ? 'partial' : 'failed';
      const content = sending ? '发送结果未确认，已停止后续发送，请先核对聊天记录。' : signal.aborted ? 'PID 任务已取消或超时，已发送页面保留，不自动重试。' : String(error.message).slice(0, 350);
      record.error = content;
      return { content, isError: true, sendUnknown: sending };
    } finally {
      record.finishedAt = new Date().toISOString();
      try { save(); } catch { /* 落盘失败不能触发重复外发。 */ }
      this.engine.setSignal(undefined); clearInterval(guard);
      if (jobDir && !sending) { try { fs.rmSync(jobDir, { recursive: true, force: true }); } catch { /* 下次任务清理。 */ } }
    }
  }
  toolDefs() {
    return [{ name: 'pixiv_image', feature: 'pixiv', description: 'PID 搜索：按作品号、Pixiv链接或关键词发送插画；支持指定起止页、多页分批图片或打包 PDF 文件（outputFormat:pdf）。遵守本会话分级；失败后不要重复调用或编造已发送。',
      parameters: { type: 'object', properties: { pid: { type: 'string' }, url: { type: 'string' }, keyword: { type: 'string' }, count: { type: 'integer' }, startPage: { type: 'integer' }, endPage: { type: 'integer' }, outputFormat: { type: 'string', enum: ['images', 'pdf'], description: 'pdf 将作品各页打包为文件，避免合并卡片限制' } } },
      execute: (ctx, args) => this.start(args, ctx.chatKey, ctx.session?.leaseId || randomUUID(), ctx.signal) },
    { name: 'pixiv_set_rating', feature: 'pixiv', description: '查看当前会话的 Pixiv 分级；仅全局管理员可修改本会话允许的 safe/r18/r18g 分级。不得修改其他会话。',
      parameters: { type: 'object', properties: { action: { type: 'string', enum: ['get', 'set', 'clear'] }, ratings: { type: 'array', items: { type: 'string', enum: ['safe', 'r18', 'r18g'] } } } },
      execute: async (ctx, args) => {
        if (!this.allowed(ctx.chatKey)) return { content: 'PID 搜索未启用或会话不可用', isError: true };
        if (!args.action || args.action === 'get') return { content: JSON.stringify({ ratings: this.ratings(ctx.chatKey) }) };
        const caller = (ctx.triggerEntries || []).filter((r) => !r.self).at(-1)?.senderId;
        const owner = this.options.getConfig().admin?.ownerUin;
        if (!owner || String(caller) !== String(owner)) return { content: '只有全局管理员能修改本会话分级。', isError: true };
        if (!['set', 'clear'].includes(args.action) || args.action === 'set' && !validRatings(args.ratings)) return { content: '分级设置无效', isError: true };
        const chats = this.snapshot().settings.chatRatings;
        if (args.action === 'clear') delete chats[ctx.chatKey]; else chats[ctx.chatKey] = args.ratings;
        this.options.updateConfig({ pixiv: { chatRatings: { __replace__: chats }, chatRatingsMigrated: true } });
        this.enforce();
        return { content: JSON.stringify({ ratings: this.ratings(ctx.chatKey), saved: true }) };
      } }];
  }
}
