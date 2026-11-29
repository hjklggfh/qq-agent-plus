// 编排器：事件驱动的"无状态运行"核心。
//
// 流程（对应需求）：
//   机器人空闲 → 用户发言 → 防抖聚批(wakeDelayMs) → 新开会话（一次独立的 agent 处理）
//   → 领取未读批次租约 → agent 用工具发言/决定不发言 → 成功后确认该批次
//   → 会话弃置（不留 LLM 历史）→ 发现 JSON 里有未读 → drainDelayMs 后再新开会话 → …
//   → 直到没有未读 → 回到空闲。
//
// 同一会话（群/私聊）同时最多一个运行；运行期间新消息只写 JSON（未读），不叠加触发。
// 不同会话之间并行，受 maxConcurrentRuns 全局限流。
import crypto from 'node:crypto';
import { observeTask, scheduleTaskObservation } from './task-observation.js';
import fs from 'node:fs';
import path from 'node:path';
import {
  DATA_DIR,
  asrAvailable,
  conversationConfigForChat,
  friendProposalEnabled,
  getConfig,
  identityPilotEnabled,
  imageGenAvailable,
  promptFriendProposalEnabled,
  slangPilotEnabled,
  storeConfigForChat,
  updateConfig
} from './config.js';
import { cappedByTokenSaver, effectiveRunLimits, tokenSaverCapsOf } from './token-saver.js';
import { redactText } from './redact.js';
// ── 主动开话题的时间段：窗口外不主动开口（聊天回复不受影响）──

// 主动开话题的"上次判定时间"要落盘：否则服务一重启，15 秒后的第一个 tick 就又能开一次话题，
// 表现就是"重启一下群里就多一次开话题"，跟"约 5 小时概率一次"的设定不符。
const PROACTIVE_STATE_FILE = path.join(DATA_DIR, 'proactive-state.json');
// 一次 tick 里合并多条到点提醒时，note 正文的总长度上限。note 进提示词时会被
// safeSlice(…, 600) 截一次，超过它的条目内容会被整段切掉、却已经在下面标记 fired。
// 400 给"【定时提醒】"前缀、迟到提示与尾句留足余量；放不下的条目继续留在 pending，
// 下一个 30 秒 tick 再派发（2026-09-29 审查 P1）。
const REMINDER_NOTE_BODY_MAX = 400;
// 主动唤醒被"接不了"（会话在跑 / 并发满 / 没配模型）时的重试间隔：
// 不设这个的话模型自安排的唤醒会在那些时刻被静默丢掉（2026-09-29 审查 P2）。
const WAKE_RETRY_MS = 60 * 1000;
function readProactiveLastAttempt() {
  try {
    return Number(JSON.parse(fs.readFileSync(PROACTIVE_STATE_FILE, 'utf8')).lastAttemptAt) || 0;
  } catch { return 0; }
}
/**
 * "我说了话但没人接" 的补话判定（纯函数，便于单测）。
 * 只给一次机会：20 分钟内不重复安排；有人刚说话/已有安排/不在发言时段都不安排。
 * followUpEnabled 是控制台里的独立开关（proactive.followUpEnabled）：关了就不安排，
 * 它跟"冷场开话题"(proactive.enabled) 互不影响。
 */
export function followUpPlan({
  sentCount = 0, unread = 0, lastFollowUpAt = 0, hasScheduledWake = false,
  windowActive = true, followUpEnabled = true, now = Date.now(), random = Math.random
} = {}) {
  if (!followUpEnabled) return { schedule: false, reason: '补话开关已关闭' };
  if (!sentCount) return { schedule: false, reason: '本轮没发言' };
  if (unread > 0) return { schedule: false, reason: '有人刚说话，走正常回复' };
  if (hasScheduledWake) return { schedule: false, reason: '已有唤醒安排' };
  if (!windowActive) return { schedule: false, reason: '不在可主动发言的时段' };
  if (now - Number(lastFollowUpAt || 0) < 20 * 60 * 1000) return { schedule: false, reason: '20 分钟内已经给过机会' };
  return { schedule: true, minutes: 10 + Math.floor(random() * 3), reason: '发言后没人接话' };
}

function writeProactiveLastAttempt(ts) {
  try {
    fs.writeFileSync(PROACTIVE_STATE_FILE, JSON.stringify({ lastAttemptAt: Number(ts) || Date.now() }));
  } catch { /* 写不进去也不影响正常发言 */ }
}

function activeHoursMinuteOf(value, end = false) {
  if (end && String(value) === '24:00') return 1440;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value ?? ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** 解析时间段：支持 {start,end} 或 {windows:[{start,end},…]}；未配置 = 全天。 */
function proactiveWindows(raw) {
  const list = [];
  const push = (w) => {
    const start = activeHoursMinuteOf(w?.start);
    const end = activeHoursMinuteOf(w?.end, true);
    if (start != null && end != null && start !== end) list.push({ start, end });
  };
  if (Array.isArray(raw?.windows)) raw.windows.forEach(push);
  else push(raw);
  return list;
}

/** 现在是否在某个窗口内；不在时给出最近的窗口开始时间。 */
function proactiveWindowState(raw, now) {
  const windows = proactiveWindows(raw);
  if (!windows.length) return { active: true, nextActiveAt: now };
  const minute = minuteOfDayInZone(now);
  let best = null;
  for (const w of windows) {
    const wrap = w.start > w.end;
    const active = wrap ? (minute >= w.start || minute < w.end) : (minute >= w.start && minute < w.end);
    if (active) return { active: true, nextActiveAt: now };
    const delta = minute < w.start ? w.start - minute : 1440 - minute + w.start;
    if (best == null || delta < best) best = delta;
  }
  return { active: false, nextActiveAt: now + best * 60000 };
}


import { safeSlice } from './util.js';
import { PrivateProactive } from './private-proactive.js';
import { canRun } from './access.js';
import { recallAvailable, recallConversationsAsync } from '../memory/cross-chat-recall.js';
import { recallPolicyKey } from '../memory/cross-chat-policy.js';
import { knowledgeSettings } from '../llm/knowledge-search.js';
import { assertTimeAllowed, isTimeActive, TimeControlError, watchTimeWindow, withTimeScope } from './time-gate.js';
import { vendorOfConfig, vendorOfBaseUrl } from '../pricing/model-prices.js';
import { budgetStatus } from './budget.js';
import { readOwnerUin } from './notify-owner.js';
import { ZONE_OFFSET_MS, minuteOfDayInZone, randInt, createEventBus, todayKey } from './util.js';
import { buildSystemPrompt, buildUserPrompt, isAtMe, resolveContextTier } from '../llm/prompt.js';
import { personaSwitchConfig, resolveChatProfile, activateChatProfile, matchSwitchRequest, touchAltProfile, stripSwitchTags, chatCardState, planGroupCard, rememberChatCard, forgetChatCard, markChatCardFailed, activeAltChats, avatarState, planAvatar, markAvatarApplied, markAvatarFailed } from './persona-switch.js';
import { memoryStoreForChat } from '../memory/memory-routing.js';
import { probeModel, classifyUnavailable, markProbeResult } from './persona-availability.js';
import { chatCompletion, chatCompletionWithRetry, addUsage, isRetryableError, stripVendorToolCallExtras } from '../llm/llm.js';
import { looksLikeReminderRequest, resolveReminderModelOverride } from './reminders.js';
import { buildToolDefs, toOpenAiTools, executeTool } from '../tools/tools.js';
import { trpgToolDefs } from '../features/trpg/tools.js';
import { normalizeMid } from '../tools/tools-core.js';
import { visionEnabled } from '../llm/vision-scan.js';
import { currentProviders } from './providers.js';
import { buildSlangContextForChat } from '../console/asset-observer.js';
import { parseInlineToolCalls } from '../tools/inline-tools.js';
import { createLogger, newTraceId, withTrace } from './logger.js';
import { isBillingOrAuthFailure } from './error-explain.js';
import { ttsConfigured } from '../llm/tts-openai.js';

const log = createLogger('orchestrator');

/**
 * 召唤第二人设失败时，给"当前这个人设"的一句提示：告诉他那位来不了，让他顶一下。
 * 刻意放在 user 侧（拼在提示词末尾）而不是 system 侧：system 变了会让上下文前缀
 * 失效、线程得重开，而这里只需要影响这一轮。
 */
function personaUnavailableNote(switchCfg, info) {
  const name = String(switchCfg?.altName || '').trim() || '第二人设';
  const why = info?.reason === 'quota' ? '那边额度用完了'
    : info?.reason === 'auth' ? '那边配置出了点问题'
    : info?.reason === 'model' ? '那边模型现在调不通'
    : '那边暂时用不了';
  return `\n\n【提示】刚才有群友点名找「${name}」，但他${why}，这次没能出来。
你就用你自己的身份说一句他暂时有事、你先顶着，然后把刚才的话题接住。
不要冒充他说话，也不要解释额度/报错这类技术细节。`;
}

function handoffParticipantIds(triggerEntries) {
  return [...new Set((triggerEntries || [])
    .filter((m) => !m?.self && m?.senderId !== null && m?.senderId !== undefined)
    .map((m) => String(m.senderId).trim())
    .filter(Boolean))];
}

function continuationParticipantIds(session, triggerEntries, store, chatKey) {
  const ids = [];
  for (const item of session?.messages || []) {
    const call = item?.toolCall;
    if (!call || !['send_message', 'send_sticker', 'send_poke'].includes(call.name)) continue;
    // 与 tools 层的校验/发送同口径归一化：模型会把 '#42' 这种形态传进来，
    // 直接存进 participantIds 的话后续 `participants.has(senderId)` 永远不命中
    // （该人再发言就不会触发确定性续接；2026-09-29 审查）。
    const atUserId = normalizeMid(call.args?.atUserId ?? call.args?.targetUserId ?? '');
    if (atUserId) ids.push(atUserId);
    const replyId = call.args?.replyToMessageId;
    if (replyId !== undefined && replyId !== null && String(replyId).trim()) {
      const replied = store.findByMid?.(chatKey, replyId);
      if (replied?.senderId && !replied.self) ids.push(String(replied.senderId));
    }
  }
  if (!ids.length) {
    const last = [...(triggerEntries || [])].reverse()
      .find((m) => !m?.self && String(m?.senderId || '').trim());
    if (last) ids.push(String(last.senderId));
  }
  return [...new Set(ids)].slice(0, 8);
}

function lastSentText(session) {
  return (session?.sent || [])
    .map((entry) => String(entry?.text || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('；')
    .slice(0, 600);
}

function containsStandaloneName(text, name) {
  const isNameChar = (char) => Boolean(char) && /[\w\u3400-\u9fff]/u.test(char);
  let index = text.indexOf(name);
  while (index !== -1) {
    const before = text[index - 1];
    if (before !== '@' && !isNameChar(before)) {
      const after = text[index + name.length];
      if (!isNameChar(after) || name.length >= 3) return true;
    }
    index = text.indexOf(name, index + 1);
  }
  return false;
}

/** 仅用于漏回复兜底：判断这批消息是否明确在叫机器人。 */
export function isDirectedAtBot({ kind, triggerEntries = [], persona = {}, selfId = '', accountNickname = '' } = {}) {
  if (kind === 'private') return true;
  const names = [persona.selfNickname, persona.botName, accountNickname]
    .map((name) => String(name || '').trim()).filter(Boolean);
  const lowered = names.map((name) => name.toLowerCase());
  const nameSet = new Set(lowered);
  return (Array.isArray(triggerEntries) ? triggerEntries : []).some((message) => {
    if (message?.mentionsSelf === true) return true;
    if (message?.reply) {
      if (selfId && String(message.reply.senderId || '') === String(selfId)) return true;
      const sender = String(message.reply.sender || '').trim().toLowerCase();
      if (sender && nameSet.has(sender)) return true;
    }
    const raw = String(message?.text || '');
    if (/^\[(?:合并转发|卡片聊天记录)/.test(raw)) return false;
    const body = raw.replace(/^\[引用[^\]]*\]/, '');
    if (isAtMe(body, { selfNickname: persona.selfNickname, botName: persona.botName, selfId })) return true;
    const lowerBody = body.toLowerCase();
    return lowered.some((name) => containsStandaloneName(lowerBody, name));
  });
}

function hasInlineImage(messages) {
  return (messages || []).some((message) => Array.isArray(message?.content)
    && message.content.some((part) => part?.type === 'image_url'
      && String(part?.image_url?.url || '').startsWith('data:')));
}

function imagePartCount(messages) {
  return (messages || []).reduce((total, message) => total + (
    Array.isArray(message?.content)
      ? message.content.filter((part) => part?.type === 'image_url').length
      : 0
  ), 0);
}

function modelMessagesForAudit(messages) {
  return structuredClone(messages || []).map((message) => {
    if (!Array.isArray(message?.content)) return message;
    message.content = message.content.map((part) => {
      const url = String(part?.image_url?.url || '');
      if (part?.type !== 'image_url' || !url.startsWith('data:')) return part;
      const mime = /^data:([^;,]+)/.exec(url)?.[1] || 'application/octet-stream';
      return {
        ...part,
        image_url: {
          ...part.image_url,
          url: `[inline ${mime} omitted from audit snapshot; ${url.length} chars]`
        }
      };
    });
    return message;
  });
}

export function estimateNextPromptTokens({
  messages,
  tools,
  previousPromptTokens = 0,
  previousEstimateChars = 0,
  previousImageCount = 0
}) {
  const auditMessages = modelMessagesForAudit(messages);
  const estimateChars = JSON.stringify({ messages: auditMessages, tools }).length;
  const imageCount = imagePartCount(messages);
  const textTokens = previousPromptTokens > 0 && previousEstimateChars > 0
    ? Math.ceil(estimateChars * previousPromptTokens / previousEstimateChars * 1.08)
    : Math.ceil(estimateChars * 0.55);
  // 图片的 base64 字节不是文本 Token。只为本轮新加入的图片预留视觉编码预算；
  // 已存在图片的成本已经包含在上一轮真实 prompt_tokens 比例里。
  const newImages = Math.max(0, imageCount - Math.max(0, Number(previousImageCount) || 0));
  return {
    estimatedPromptTokens: textTokens + newImages * 4096,
    estimateChars,
    imageCount,
    auditMessages
  };
}

export function randomWakeDelay(config = getConfig(), random = Math.random) {
  const legacy = Math.max(0, Number(config?.wakeDelayMs) || 0);
  let min = Number.isFinite(Number(config?.wakeDelayMinMs))
    ? Math.max(0, Number(config.wakeDelayMinMs))
    : legacy;
  let max = Number.isFinite(Number(config?.wakeDelayMaxMs))
    ? Math.max(0, Number(config.wakeDelayMaxMs))
    : legacy;
  if (min > max) [min, max] = [max, min];
  const ratio = Math.min(1, Math.max(0, Number(random()) || 0));
  return Math.round(min + (max - min) * ratio);
}

/**
 * 「冷场开话题」每轮真的发言的概率：0 是合法取值（= 不再随机开话题），别用 `|| 默认值` 把它吞掉；
 * 越界值夹到 [0,1]，非数字才回落到默认 0.25（2026-10-01 审查）。
 */
export function proactiveProbability(raw) {
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.25;
}

export function triggerKindForTier(result = {}, {
  manual = false,
  proactive = false,
  chatKey = ''
} = {}) {
  const tier = Number(result?.tier);
  const reason = String(result?.reason || '');
  if (manual) return 'manual';
  if (proactive) return 'proactive';
  if (reason === '私聊' || String(chatKey).startsWith('private:')) return 'private';
  if (tier === 1 || reason === '被艾特') return 'mention';
  if (tier === 2 || reason === '关键词命中') return 'keyword';
  if (tier === 3 || reason.startsWith('随机命中')) return 'probability';
  if (tier === 4 || reason === '全部响应') return 'all';
  if (tier === 5 || /引用机器人/.test(reason)) return 'reply';
  if (tier === 6 || /生命周期：(?:活跃|监听)状态/.test(reason)) return 'lifecycle';
  if (tier === 7 || /硬上限后的任意消息续接/.test(reason)) return 'rollover';
  if (tier === 8 || reason === '失败批次重试') return 'retry';
  return 'unknown';
}

/**
 * 是否该跑一次自动记忆整理（纯函数，便于单测）。
 *
 * 触发规则：
 *   - 一条印象都没有时：**允许跑一次**。整理里的"发现新人"那条路
 *     （发言够多但零印象的人 → 新建印象）正是给这种情况准备的；如果这里也按
 *     "印象数 > 阈值"卡住，新装实例的自动整理就永远不会触发 ——
 *     印象数从 0 开始，永远够不到阈值，于是谁都没有人物记忆。
 *   - 已经有印象时：按阈值来（全群总数超过 minImpressions，或某人超过 maxPerMember）。
 */
export function shouldAutoConsolidate({
  impressionCount = 0,
  memberCounts = [],
  minImpressions = 4,
  maxPerMember = 5
} = {}) {
  const total = Number(impressionCount) || 0;
  if (total <= 0) return true;
  if (total > Math.max(1, Number(minImpressions) || 4)) return true;
  return memberCounts.some((count) => Number(count) > Math.max(2, Number(maxPerMember) || 5));
}

/**
 * 同一份记忆的两条记录合成一条时用（遗留条目反查出的 QQ 与本人记录指向同一个人）：
 * 按正文去重，保留先出现那条的时间戳与来源。
 */
function mergeImpressionLists(base = [], extra = []) {
  const out = [...(Array.isArray(base) ? base : [])];
  const seen = new Set(out.map((e) => String(e?.content ?? '')));
  for (const entry of Array.isArray(extra) ? extra : []) {
    const content = String(entry?.content ?? '');
    if (!content || seen.has(content)) continue;
    seen.add(content);
    out.push(entry);
  }
  return out;
}

/**
 * 记忆整理的结果能不能采纳（纯函数，便于单测）。
 *
 * 规则（整理模式只在"合并/删减/按事实改写"的范围内可信）：
 *   - 新建模式：条数不受限（本来就是从零提炼）；
 *   - 条数减少或持平：采纳；
 *   - 比原来多 1 条、且总字数没有明显变多（≤20% 或 80 字内）：采纳 —— 这是"把一条混着两件事的印象拆开"
 *     的正常改写。以前一律按"条数变多 = 疑似幻觉"拒绝，好改写会被旧文本顶回去
 *     （实测：模型想把"扬言改人设"那条改干净，拆成 4 条就被拦下）；
 *   - 条数多出 2 条以上、或总字数明显膨胀：拒绝（那才像在编内容）。
 *
 * @returns {string} 拒绝原因；可以采纳时返回空串。
 */
export function consolidationRejectionReason({ isNew = false, existing = [], next = [] } = {}) {
  if (isNew) return '';
  // 结果必须是数组：`{"result":[…]}` 这类坏结构以前会被就地当成 [] 处理，
  // 于是"模型答歪了"和"模型明说没有可保留的"长得一模一样 —— 前者会把印象全清空。
  if (!Array.isArray(next)) return '结果不是 impressions 数组（疑似坏结构）';
  // 非字符串条目（弱模型偶尔返回对象/数字）会把无意义的 `[object Object]` 写进记忆，
  // 而按 String() 计数的字数护栏又看不见它（对象只算 15 个字符），直接拒绝。
  if (next.some((item) => typeof item !== 'string')) return '结果里有非字符串条目（疑似坏结构）';
  const prev = Array.isArray(existing) ? existing : [];
  const list = next;
  const prevChars = prev.reduce((n, e) => n + String(e?.content ?? '').length, 0);
  const nextChars = list.reduce((n, e) => n + String(e ?? '').length, 0);
  const grew = nextChars - prevChars;
  if (list.length <= prev.length) {
    // 条数没变多，但字数翻倍地涨 = 在往里塞新内容（每条上限 120 字、最多 5 条，
    // 正常改写不会涨这么多），也拒绝
    if (prevChars > 0 && nextChars > prevChars * 2 + 80) {
      return `结果字数暴涨（${prevChars}→${nextChars} 字），疑似幻觉`;
    }
    return '';
  }
  if (list.length === prev.length + 1 && grew <= Math.max(80, Math.round(prevChars * 0.2))) {
    return '';
  }
  return `结果变多（${prev.length}→${list.length} 条、${prevChars}→${nextChars} 字），疑似幻觉`;
}

export class Orchestrator {
  constructor({
    store,
    memory,
    memoryAlt = null,
    stickers,
    sender,
    sessions,
    onebot,
    reminders = null,
    getGames = null,
    getTrpg = null,
    emit = null,
    random = Math.random,
    getIdentityPilot = null,
    getIncidentPilot = null
  }) {
    this.store = store;
    this.memory = memory;
    // 第二人设的独立记忆库；没开双人设时保持 null，所有记忆操作都退回 this.memory。
    this.memoryAlt = memoryAlt || null;
    this.stickers = stickers;
    this.sender = sender;
    this.sessions = sessions;
    this.onebot = onebot;
    this.reminders = reminders;
    this.getGames = typeof getGames === 'function' ? getGames : null;
    this.getTrpg = typeof getTrpg === 'function' ? getTrpg : (() => null);
    this.trpgRuns = new Map();
    this.random = random;
    this.getIdentityPilot = typeof getIdentityPilot === 'function' ? getIdentityPilot : (() => null);
    this.getIncidentPilot = typeof getIncidentPilot === 'function'
      ? getIncidentPilot
      : (() => null);
    this.emit = typeof emit === 'function' ? emit : ((b) => b.emit.bind(b))(createEventBus());
    this.toolDefs = buildToolDefs();

    this.chatNameCache = new Map();    // groupId -> name
    this.wakeTimers = new Map();       // chatKey -> timer
    this.pendingWake = new Set();      // 防抖中等待聚批的 chatKey
    this.pendingSessions = new Map();  // chatKey -> waiting sessionId（防抖期可见的“等待中”会话）
    this.firstPendingAt = new Map();
    this.controllers = new Map();
    this.runTasks = new Set();
    this.retryTimer = null;
    this.consolidating = new Set();    // 正在整理记忆的 chatKey
    this.runningChats = new Set();     // 正在运行的 chatKey
    this.activeRuns = new Map();       // chatKey -> sessionId
    this.runSeq = new Map();           // chatKey -> 第几次处理（跨重启清零即可）
    // 预判时掷出的随机骰子：{ chatKey -> { roll, at } }。
    // 概率档下"要不要回"是随机的，预判（建等待会话）与实跑（真跑）必须用同一次，
    // 否则界面会自相矛盾（2026-09-22 审查发现）。
    this.pendingRolls = new Map();
    this.paused = getConfig().runtime?.paused === true;
    this.pauseReason = null;
    this.proactiveTimer = null;
    this.proactiveSuppressions = new Set();
    this.privateProactive = new PrivateProactive({
      store: this.store,
      wake: (chatKey, options) => this.wake(chatKey, options),
      canWake: (chatKey) => this.#wakeBlockedNow(chatKey) || this.proactiveSuppressions.size > 0
        || this.#budgetWouldDrop(chatKey),
      log,
      random: this.random
    });
    // 模型自己安排的「稍后主动发言」：chatKey -> { at, note, timer }
    this.scheduledWakes = new Map();
    this.scheduledWakeTicker = null;
    this.aborted = false;
  }

  setProactiveSuppressed(reason, suppressed) {
    const key = String(reason || 'background-task');
    if (suppressed) this.proactiveSuppressions.add(key);
    else this.proactiveSuppressions.delete(key);
  }

  #chatRuntimeDecision(chatKey) {
    const meta = this.store.getChatMeta(chatKey);
    const pilot = this.getIncidentPilot();
    if (pilot?.active) return pilot.chatDecision(chatKey, meta);
    return {
      allowed: Number(meta.held) === 0,
      mode: 'legacy',
      effectiveState: Number(meta.held) > 0 ? 'blocked' : 'normal',
      reason: Number(meta.held) > 0 ? '该会话存在发送结果待确认' : ''
    };
  }

  enforceChatControl(chatKey) {
    const decision = this.#chatRuntimeDecision(chatKey);
    if (decision.allowed) return decision;
    clearTimeout(this.wakeTimers.get(chatKey));
    this.wakeTimers.delete(chatKey);
    this.pendingWake.delete(chatKey);
    this.firstPendingAt.delete(chatKey);
    const waiting = this.pendingSessions.get(chatKey);
    if (waiting) this.#discardWaiting(waiting);
    this.pendingSessions.delete(chatKey);
    this.controllers.get(chatKey)?.abort(Object.assign(
      new Error(decision.reason || '会话已被管理员阻塞'),
      { code: 'CHAT_BLOCKED' }
    ));
    return decision;
  }

  enforceTrpgState() {
    const manager = this.getTrpg();
    for (const [chatKey, id] of this.trpgRuns) {
      const c = manager?.current(chatKey);
      if (!manager?.narratorActive(chatKey) || c?.id !== id || c.status !== 'playing') {
        this.controllers.get(chatKey)?.abort(new Error('跑团已暂停、结束、关闭或移出白名单'));
      }
    }
  }

  enforceTimeControl() {
    if (getConfig().timeControl?.enabled !== true) return;
    for (const chatKey of this.store.listChats()) {
      if (isTimeActive(chatKey)) continue;
      clearTimeout(this.wakeTimers.get(chatKey));
      this.wakeTimers.delete(chatKey);
      this.pendingWake.delete(chatKey);
      this.firstPendingAt.delete(chatKey);
      const waiting = this.pendingSessions.get(chatKey);
      if (waiting) this.#discardWaiting(waiting);
      this.pendingSessions.delete(chatKey);
      this.controllers.get(chatKey)?.abort(new TimeControlError(chatKey));
      // Only pending inputs are retired; held/leased deliveries retain their audit state.
      if (this.store.markAllRead(chatKey)) this.emit('chat-update', chatKey);
    }
  }

  /**
   * 恢复后处理：所有当前有未读消息的会话都安排一次唤醒，把积压消息补处理掉。
   * 如果模型未配置，wake 会自然跳过（消息保留未读，不丢失）。
   */
  drainBacklogAfterResume() {
    for (const chatKey of this.store.listChats()) {
      if (this.store.unreadCount(chatKey) <= 0) continue;
      if (this.#budgetWouldDrop(chatKey)) continue;   // 同兜底回收：会丢的唤醒就不排
      this.scheduleWake(chatKey, 0);
    }
  }

  /**
   * 这次唤醒会不会被 #wake 里的预算闸门**直接丢掉**（而不是"稍后再来"）。
   * 给"派发前预检"用：提醒这类派发完就 markFired 的路径，必须先在这里挡住 ——
   * #wake 闸门只管"这轮不跑"，管不了"派发侧已经把提醒记成已触发"（那等于把
   * 到点的提醒内容吞掉，2026-10-04 复审 P2）。
   * block：一律会丢。degrade：群里当前未读里没有 @ 的会丢（闸门判的就是这个）。
   */
  #budgetWouldDrop(chatKey) {
    const b = budgetStatus(getConfig(), this.sessions?.todayUsage?.(todayKey()) || {});
    if (!b.enabled || !b.exceeded) return false;
    if (b.onExceed === 'block') return true;
    if (!String(chatKey).startsWith('group:')) return false;   // 私聊不受 degrade 影响
    // ⚠️ 窗口必须与 #wake 的 degrade 闸门一致（#unreadScanLimit ≥ claimUnread 的 batchLimit）：
    // 闸门看的是「这次要处理的那批未读里有没有 @」。窗口偏小时，落在窗口之后的 @ 会被这里
    // 判成"会丢"，提醒被无谓顺延 24 小时（#wake 其实照常派发）—— 2026-10-05 复审实测。
    const pending = this.store.peekUnread(chatKey, this.#unreadScanLimit()) || [];
    return !pending.some((m) => m?.mentionsSelf === true);
  }

  stopRecoveryLoop() {
    clearInterval(this.retryTimer);
    this.retryTimer = null;
  }

  startRecoveryLoop() {
    clearInterval(this.retryTimer);
    observeTask(this, 'message-recovery', () => {
      this.store.recoverExpired();
      this.store.expireConversationThreads?.();
    });
    scheduleTaskObservation(this, 'message-recovery', Date.now() + 5000);
    this.retryTimer = setInterval(() => {
      scheduleTaskObservation(this, 'message-recovery', Date.now() + 5000);
      // 兜底回收不能把进程带走：SQLITE_BUSY、磁盘满、库损坏都可能在恢复期间抛出，
      // 而 server.js 的 uncaughtException 会直接 process.exit(1)。下一个 tick 再试即可。
      try {
        observeTask(this, 'message-recovery', () => {
          this.store.recoverExpired();
          this.store.expireConversationThreads?.();
          if (this.paused || this.aborted) return;
        // ⚠️ 「今天别再花钱」（onExceed=block）时**不能**继续给有未读的会话排唤醒：
        // wake 会在预算闸门处直接 return，未读原地不动 → 下一个 tick 又排一次 ——
        // 每 tick 新建并中止一个会话、当日 runs 计一次，永不停止（2026-10-04 全面复审 P2
        // 实测：5 tick → 5 个会话文件、runs=5、模型调用 0；配合会话保留策略会挤掉真实历史）。
        // ⚠️ degrade 同样会空转（只是没有模型调用与 runs 计数）：wake 走到 degrade 闸门 →
        // 建好的等待会话被立刻丢弃 → 未读原地不动 → 下个 tick 再来。所以这里**逐会话**判
        // 「这个唤醒会不会被预算闸门丢掉」，会丢的就不排（2026-10-04 复审 P2）。
          for (const key of this.store.listChats()) {
            if (!canRun(key) || this.runningChats.has(key) || this.pendingWake.has(key)
              || !this.#chatRuntimeDecision(key).allowed
              || this.store.unreadCount(key) <= 0) continue;
            if (this.#budgetWouldDrop(key)) continue;
            this.scheduleWake(key);
          }
        });
      } catch (error) {
        log.error('[recovery] 兜底回收这一轮出错（不影响下一轮）:', error?.message ?? error);
      }
    }, 5000);
    this.retryTimer.unref?.();
  }

  // ── 入站接口 ───────────────────────────────────────────────────────────

  /**
   * 说了话但没人接 —— 安排一次短唤醒，让自己决定要不要补一句。
   * 真人在群里说完没动静时，偶尔会补一句短的（"？""人呢""算了"），也会就此打住；
   * 这里只给一次机会，避免变成刷屏。
   */
  #maybeScheduleFollowUp(chatKey, session) {
    try {
      const cfgNow = getConfig();
      // 这次若是主动私信，不再为同一句安排通用补话；普通私聊仍沿用原行为。
      if (session?.triggerSummary === '主动私信' || session?.trpgCampaignId || session?.trpgNarrator) return;
      const window = proactiveWindowState(cfgNow.proactive?.activeHours, Date.now());
      const plan = followUpPlan({
        sentCount: Array.isArray(session?.sent) ? session.sent.length : 0,
        unread: this.store.unreadCount(chatKey),
        lastFollowUpAt: this.followUpAt?.get(chatKey) || 0,
        hasScheduledWake: this.scheduledWakes?.has(chatKey) === true,
        windowActive: window.active === true,
        // 独立开关：关掉后不再安排（已经排上的那份会在派发时被作废）
        followUpEnabled: cfgNow.proactive?.followUpEnabled !== false
      });
      if (!plan.schedule) {
        if (plan.reason === '补话开关已关闭') log.info(`[follow-up] ${chatKey} 跳过：补话开关已关闭`);
        return;
      }
      if (!this.followUpAt) this.followUpAt = new Map();
      this.followUpAt.set(chatKey, Date.now());
      this.scheduleInitiativeWake(chatKey, plan.minutes * 60 * 1000,
        '【系统提醒】你刚才发过言，到现在没人接话。想补就补一句很短的（“？”/“人呢”/“算了”）——只有这一次机会，不补就到此为止；也可以判断没必要，直接安静结束。',
        { kind: 'followUp' });
      log.info(`[follow-up] ${chatKey} 发言后没人接话，${plan.minutes} 分钟后给它一次补话机会`);
    } catch { /* 安排不上也不影响正常回复 */ }
  }

  /** 收到新消息（已通过白名单校验并写入 store）。 */
  onIncoming(chatKey) {
    if (this.paused || this.aborted || !canRun(chatKey)) return;
    if (!this.#chatRuntimeDecision(chatKey).allowed) return;
    if (this.runningChats.has(chatKey)) return;   // 运行结束后 drain 会接管
    // 自主节奏：不即时唤醒，攒着等"自己安排的醒来"统一处理；被 @ 时例外
    if (this.#pacingApplies(chatKey)) {
      // 窗口与 #wake / #budgetWouldDrop 同口径（#unreadScanLimit）：@ 落在窗口后半段时同样
      // 算"被 @ 了"，不该因为看少了而被丢进自主节奏排队。
      const pending = this.store.peekUnread(chatKey, this.#unreadScanLimit()) || [];
      const mentioned = pending.some((m) => m.mentionsSelf === true);
      if (!(mentioned && getConfig().pacing?.instantOnMention !== false)) {
        this.#ensurePacedWake(chatKey);
        return;
      }
    }
    this.scheduleWake(chatKey);
  }

  /** 自主节奏是否作用于该会话（按 pacing.scope 判定）。 */
  #pacingApplies(chatKey) {
    if (this.getTrpg()?.narratorActive(chatKey)) return false;
    const p = getConfig().pacing || {};
    if (p.enabled !== true) return false;
    // 硬规则：私聊里每句话都是直接对它说的 —— 永远即时回复，不排队
    if (chatKey.startsWith('private:')) return false;
    const scope = String(p.scope || 'group');
    if (scope === 'all') return true;
    return chatKey.startsWith('group:');
  }

  // 未读扫描窗口：必须 ≥ 实际领取的批次大小（#wake 的 claimUnread 用 store.batchLimit）。
  // 全部判定口（degrade 闸门 / #budgetWouldDrop / 即时@例外 / #predictTier）共用同一窗口 ——
  // batchLimit 被调到 100 以上时，落在固定 100 窗口之后的 @ 会被判据漏看（2026-10-06 复审）。
  #unreadScanLimit() {
    return Math.max(100, Number(getConfig().store?.batchLimit) || 100);
  }

  /** 确保该会话有一次自主节奏唤醒安排；已有且在合理范围内则不动。 */
  #ensurePacedWake(chatKey) {
    const p = getConfig().pacing || {};
    const minMs = Math.max(60000, (Number(p.minWakeMinutes) || 5) * 60000);
    const maxMs = Math.max(minMs, (Number(p.maxSilenceMinutes) || 45) * 60000);
    const defMs = Math.max(minMs, Math.min(maxMs, (Number(p.defaultWakeMinutes) || 20) * 60000));
    const existing = this.scheduledWakes.get(chatKey);
    // 已有安排是模型自安排的唤醒（selfWake）或任何带留言的安排时不要顶掉：
    // scheduleInitiativeWake 是单槽覆盖，会把留言一起清掉 —— fireDueScheduledWakes 专门
    // 为 selfWake 绕开重排以保留言，这里却会先把槽覆写掉（2026-10-06 复审 P3：pacing 开启时
    // 群里来一条普通消息，模型 2 小时后带留言的唤醒就被换成 20 分钟后的无留言 paced）。
    if (existing && (existing.kind === 'selfWake' || String(existing.note || '').trim())) return;
    if (existing && existing.at - Date.now() <= maxMs) return;
    this.scheduleInitiativeWake(chatKey, defMs, '', { paced: true });
  }

  /** 防抖聚批：等待 wakeDelayMs，期间每来一条消息重置计时。 */
  /**
   * 对"当前这批未读"做档位预判：这批消息值不值得机器人响应？
   *
   * scheduleWake（建等待会话前）与 wake（真正运行前）共用这一个函数，
   * 避免两处各写一份判定、日后逻辑漂移。
   *
   * 注意：这里**不消费**未读（用 peekUnread 只看不取），
   * 所以防抖窗口期间每次来新消息都可以重新预判 ——
   * 先来一句闲聊（不命中、不显示），接着有人 @ 机器人（命中、立刻显示）。
   *
   * @returns {{shouldRespond:boolean, tier:number, count:number, reason:string}}
   */
  #predictTier(chatKey, { roll } = {}) {
    const cfg = getConfig();
    const conversation = conversationConfigForChat(chatKey);
    const entries = this.store.peekUnread(chatKey, this.#unreadScanLimit()) || [];
    if (chatKey.startsWith('private:')) {
      const caps = tokenSaverCapsOf(cfg);
      return {
        shouldRespond: entries.length > 0,
        tier: 4,
        // 私聊与群聊同口径：省 Token 模式下也要夹（以前这里直接取 atCount，模式对它不生效）
        // 0 是合法值（= 不读历史）：不能写成 `|| 300`，否则 off 档下与升级前不一致、
        // 界面显示"生效 0"而私聊实际读 300（审查抓出来的"表与实际不符"）。
        count: cappedByTokenSaver(cfg.store?.atCount, caps?.atCount),
        reason: '私聊',
        conversationMode: conversation.mode
      };
    }
    const result = resolveContextTier({
      triggerEntries: entries,
      selfNickname: cfg.persona?.selfNickname || this.onebot.selfNickname || '',
      botName: cfg.persona?.botName || '',
      selfId: cfg.onebot?.selfId || this.onebot.selfId || '',
      cfg: storeConfigForChat(chatKey),  // 按会话取档位：统一开关关闭时各群可以有独立滑条
      roll                                // 传入已固定的骰子：预判与实跑必须用同一次
    });
    // 没有未读就不算"需要响应"（防抖窗口刚建立时的空转）
    if (entries.length === 0) {
      return { ...result, shouldRespond: false, reason: '无未读', conversationMode: conversation.mode };
    }
    if (entries.some((entry) => Number(entry.attempts) > 0)) {
      return {
        tier: 8,
        count: cappedByTokenSaver(Math.min(
          500,
          Math.max(1, Number(conversation.lifecycleContextCount) || result.count || 100)
        ), tokenSaverCapsOf(getConfig())?.allCount),
        reason: '失败批次重试',
        shouldRespond: true,
        conversationMode: conversation.mode
      };
    }
    if (result.shouldRespond) return { ...result, conversationMode: conversation.mode };
    if (conversation.mode === 'lifecycle') {
      return this.#lifecycleTier(chatKey, entries, result, conversation);
    }
    if (conversation.mode === 'threaded') {
      return this.#continuationTier(chatKey, entries, result, conversation);
    }
    return { ...result, conversationMode: 'legacy' };
  }

  #isReplyToSelf(entries) {
    const cfg = getConfig();
    const selfId = String(cfg.onebot?.selfId || this.onebot.selfId || '');
    const names = new Set([
      cfg.persona?.selfNickname,
      this.onebot.selfNickname,
      cfg.persona?.botName
    ].map((v) => String(v || '').trim()).filter(Boolean));
    return entries.some((m) => {
      if (selfId && String(m.reply?.senderId || '') === selfId) return true;
      return names.has(String(m.reply?.sender || '').trim());
    });
  }

  #continuationTier(chatKey, entries, fallback, conversation) {
    // 与手动/主动唤醒同口径：省 Token 模式夹上限（关闭时上限为 null，原样取会话配置）
    const count = cappedByTokenSaver(
      Math.min(500, Math.max(1, Number(conversation?.continuationContextCount) || 100)),
      tokenSaverCapsOf(getConfig())?.allCount
    );
    if (this.#isReplyToSelf(entries)) {
      return {
        tier: 5, count, reason: '续接：引用机器人',
        shouldRespond: true, conversationMode: 'threaded'
      };
    }

    const thread = this.store.getConversationThread?.(chatKey);
    if (!thread || thread.mode !== 'threaded' || thread.engagedUntil <= Date.now()) {
      return { ...fallback, conversationMode: 'threaded' };
    }
    const participants = new Set((thread.participantIds || []).map(String));
    const sameParticipant = entries.some((m) => participants.has(String(m.senderId || '')));
    if (!sameParticipant) return { ...fallback, conversationMode: 'threaded' };
    return {
      tier: 5,
      count,
      reason: '续接：参与者在活跃窗口内继续发言',
      shouldRespond: true,
      threadId: thread.threadId,
      conversationMode: 'threaded'
    };
  }

  #lifecycleTier(chatKey, entries, fallback, conversation) {
    // 同上：生命周期续接读多少条也吃上限
    const count = cappedByTokenSaver(
      Math.min(500, Math.max(1, Number(conversation?.lifecycleContextCount) || 100)),
      tokenSaverCapsOf(getConfig())?.allCount
    );
    const thread = this.store.getConversationThread?.(chatKey);
    if (thread?.mode === 'lifecycle') {
      if (thread.state === 'rollover_armed') {
        return {
          tier: 7, count, reason: '生命周期：硬上限后的任意消息续接',
          shouldRespond: true, threadId: thread.threadId,
          conversationMode: 'lifecycle', lifecycleState: thread.state
        };
      }
      if (thread.state === 'active' || thread.state === 'listening') {
        return {
          tier: 6, count, reason: `生命周期：${thread.state === 'active' ? '活跃' : '监听'}状态`,
          shouldRespond: true, threadId: thread.threadId,
          conversationMode: 'lifecycle', lifecycleState: thread.state
        };
      }
    }
    if (this.#isReplyToSelf(entries)) {
      return {
        tier: 5, count, reason: '生命周期：引用机器人',
        shouldRespond: true, conversationMode: 'lifecycle'
      };
    }
    return { ...fallback, conversationMode: 'lifecycle' };
  }

  #applySessionTrigger(session, result, options = {}) {
    if (!session) return;
    session.triggerKind = triggerKindForTier(result, options);
    session.triggerReason = String(result?.reason || '').slice(0, 160);
    session.contextTier = Number.isFinite(Number(result?.tier))
      ? Number(result.tier)
      : null;
  }

  #applyThreadSnapshot(session, thread, fallbackState = null) {
    if (!session) return;
    session.threadState = thread?.state || fallbackState || session.threadState || null;
    session.threadOpenedAt = Number(thread?.openedAt) || Number(session.threadOpenedAt) || 0;
    session.threadIdleDeadline = Number(thread?.idleDeadline) || 0;
    session.threadHardDeadline = Number(thread?.hardDeadline) || 0;
    session.threadResumeArmedUntil = Number(thread?.resumeArmedUntil) || 0;
    session.threadExpiresAt = Number(thread?.expiresAt) || 0;
    session.threadCloseReason = String(thread?.closeReason || '');
  }

  #applyWaitingConversation(session, predicted, chatKey) {
    if (!session) return;
    const mode = ['legacy', 'threaded', 'lifecycle'].includes(predicted?.conversationMode)
      ? predicted.conversationMode
      : conversationConfigForChat(chatKey).mode;
    const currentThread = mode !== 'legacy'
      ? this.store.getConversationThread?.(chatKey)
      : null;
    const thread = currentThread?.mode === mode ? currentThread : null;
    session.conversationMode = mode;
    session.threadId = predicted?.threadId || thread?.threadId || null;
    this.#applyThreadSnapshot(
      session,
      thread,
      predicted?.lifecycleState || (mode === 'lifecycle' && !session.threadId ? 'starting' : null)
    );
    session.lifecycleContinuation = mode === 'lifecycle' && Boolean(session.threadId);
    this.#applySessionTrigger(session, predicted, { chatKey });
  }

  scheduleWake(chatKey, delay = null) {
    if (this.paused || this.aborted || !canRun(chatKey)) return;
    if (!this.#chatRuntimeDecision(chatKey).allowed) return;
    const now = Date.now();
    if (!this.firstPendingAt.has(chatKey)) this.firstPendingAt.set(chatKey, now);
    const hardLimit = Math.min(20000, Math.max(100, Number(getConfig().maxBatchWaitMs) || 20000));
    const desired = delay ?? randomWakeDelay(getConfig(), this.random);
    const ms = Math.max(0, Math.min(desired, this.firstPendingAt.get(chatKey) + hardLimit - now));
    if (this.pendingWake.has(chatKey)) clearTimeout(this.wakeTimers.get(chatKey));
    this.pendingWake.add(chatKey);

    // 等待窗口 > 0：在会话页立刻创建“等待中”会话，并随新消息重置倒计时
    //
    // ⚠️ 先预判再创建：档位非 4 时，若这批消息确定不会响应，
    //    就**不创建**"等待中"会话 —— 否则用户会在会话页看到一堆
    //    等半天最后变成"中止"的条目，既干扰又让人以为出了错。
    //    窗口结束前若来了新消息且命中，届时再创建（见下面 pendingSessions 分支）。
    if (ms > 0 && !this.runningChats.has(chatKey)) {
      // 概率档下"要不要回"是随机的：预判与实跑必须是同一次掷骰，
      // 否则会出现"会话页显示等待中、随后又干净消失"或者反过来的自相矛盾
      // （2026-09-22 审查发现）。这里掷一次存起来，wake 时取走。
      const roll = this.random() * 100;
      this.pendingRolls.set(chatKey, { roll, at: Date.now() });
      const predicted = this.#predictTier(chatKey, { roll });
      if (predicted.shouldRespond === false) {
        // 不响应：把已存在的等待会话撤掉（例如刚被艾特、随后判定又不成立的情况）
        const stale = this.pendingSessions.get(chatKey);
        if (stale) {
          this.#discardWaiting(stale);   // 干净消失，不留"中止"
          this.pendingSessions.delete(chatKey);
        }
        this.emit('chat-update', chatKey);
        // 定时器仍然保留：窗口内可能来新消息，届时重新预判
      } else {
      const unread = this.store.peekUnread(chatKey, 3);
      const first = unread[0];
      const summary = first ? `${first.senderName || first.senderId}：${String(first.text || '').slice(0, 40)}` : '等待新消息聚批';
      const waitUntil = Date.now() + ms;
      const existing = this.pendingSessions.get(chatKey);
      if (existing) {
        const s = this.sessions.current.get(existing);
        if (s && s.status === 'waiting') {
          s.waitUntil = waitUntil;
          s.triggerSummary = summary;
          s.trigger = unread;
          s.triggerText = unread.map((m) => `${m.senderName || m.senderId}: ${String(m.text || '').slice(0, 80)}`).join(' | ').slice(0, 500);
          this.#applyWaitingConversation(s, predicted, chatKey);
          this.sessions.update(s.id);
          this.emit('session-update', s.id);
        } else {
          this.pendingSessions.delete(chatKey);
        }
      }
      if (!this.pendingSessions.has(chatKey)) {
        const session = this.sessions.create({
          chatKey,
          trigger: unread,
          triggerSummary: summary,
          status: 'waiting',
          waitUntil
        });
        this.#applyWaitingConversation(session, predicted, chatKey);
        this.sessions.update(session.id);
        this.pendingSessions.set(chatKey, session.id);
        this.emit('session-start', { sessionId: session.id, chatKey, status: 'waiting', triggerSummary: summary });
      }
      this.emit('chat-update', chatKey);
      }
    }

    const timer = setTimeout(() => {
      this.pendingWake.delete(chatKey);
      this.wakeTimers.delete(chatKey);
      this.firstPendingAt.delete(chatKey);
      const waitingId = this.pendingSessions.get(chatKey);
      this.pendingSessions.delete(chatKey);
      if (this.paused || this.aborted || this.runningChats.has(chatKey)) {
        if (waitingId) this.#finishWaiting(waitingId, 'aborted');
        return;
      }
      const task = this.wake(chatKey, { waitingSessionId: waitingId ?? null })
        .catch((error) => log.error(`[orchestrator] wake ${chatKey} 出错:`, error))
        .finally(() => this.runTasks.delete(task));
      this.runTasks.add(task);
    }, ms);
    this.wakeTimers.set(chatKey, timer);
  }

  /**
   * 丢弃一个"等待中"会话：让它从会话页**干净消失**，而不是变成"中止"。
   *
   * 用于档位判定"这次不响应"的场景 —— 用户看到的应该是"什么都没发生"，
   * 而不是一条等了半天最后标着"中止"的条目（那会让人以为机器人坏了）。
   * 只有真正运行过（消耗了 token）的会话才走 #finishWaiting 留痕。
   */
  #budgetNotifiedDay = '';

  /** 「今天的额度用完了」这句按 chatKey × 天去重：没有它，兜底回收每 5~25s 重排一次就会在群里刷屏。 */
  #budgetSaid = new Map();

  /**
   * 额度用完的固定文案：同一天同一会话只发一次（2026-10-03 全量审查：原来无条件发，
   * 而该分支又不消费未读 → 兜底回收无限重排 → 同一天同一个群能刷出几十条）。
   * 跨天自动重来；条目按天淘汰（只保留当天的，内存不涨）。
   */
  async #maybeSayBudgetExhausted(chatKey) {
    const day = todayKey();
    if (this.#budgetSaid.get(chatKey) === day) return;
    this.#budgetSaid.set(chatKey, day);
    if (this.#budgetSaid.size > 500) {
      for (const [key, seenDay] of this.#budgetSaid) if (seenDay !== day) this.#budgetSaid.delete(key);
    }
    try { await this.sender.sendTextBatch(chatKey, ['今天的额度用完了，明天再聊'], {}); }
    catch { /* 发送失败不阻断 */ }
  }

  /**
   * 超限当天私聊管理员一次（改进方案 #8/J.3：去重键 = dayKey，内存态即可 —— 重启最多重发一条，
   * 不值得为此落盘）。发送走主进程 sender（WS 通道）；失败静默，不影响拦截逻辑。
   */
  #maybeNotifyBudgetExceeded(budget) {
    const day = todayKey();
    if (this.#budgetNotifiedDay === day) return;
    this.#budgetNotifiedDay = day;
    const owner = readOwnerUin(getConfig());
    if (!/^\d{5,15}$/.test(owner)) return;
    const unpriced = budget.unpricedRuns > 0 ? `（另有 ${budget.unpricedRuns} 次运行未计价，未计入金额）` : '';
    const text = `每日花费已达上限：估算已用 ¥${budget.spentYuan.toFixed(2)} / ¥${budget.limitYuan}${unpriced}。`
      + (budget.onExceed === 'block'
        ? '超限策略＝停止：新消息将不处理，明天自动恢复。'
        : '超限策略＝降级：群里只回应 @，私聊不受限，明天自动恢复。');
    Promise.resolve(this.sender?.sendTextBatch?.(`private:${owner}`, [text], {})).catch(() => { /* 通知失败静默 */ });
  }

  #discardWaiting(sessionId) {
    if (!sessionId) return;
    const s = this.sessions.current.get(sessionId);
    this.sessions.discard(sessionId);
    this.emit('session-end', {
      sessionId,
      chatKey: s?.chatKey || '',
      status: 'discarded',
      discarded: true
    });
  }

  #finishWaiting(sessionId, status, error = '') {
    if (!sessionId) return;
    const s = this.sessions.current.get(sessionId);
    if (!s || s.status !== 'waiting') return;
    if (error) s.error = error;
    this.sessions.finish(sessionId, status);
    this.emit('session-end', { sessionId, chatKey: s.chatKey, status, error: s.error || null });
  }

  /** 兼容旧调用方的布尔接口。 */
  forceWake(chatKey) {
    return this.requestManualWake(chatKey).ok;
  }

  /** 手动触发一次处理，并返回供控制台展示的明确结果。 */
  requestManualWake(chatKey) {
    if (this.aborted) return { ok: false, reason: 'Agent 正在停止' };
    if (this.paused) return { ok: false, reason: 'Agent 已暂停' };
    if (!canRun(chatKey)) {
      return { ok: false, reason: '当前运行模式、白名单或时间控制不允许唤醒' };
    }
    const chatDecision = this.#chatRuntimeDecision(chatKey);
    if (!chatDecision.allowed) {
      return { ok: false, reason: chatDecision.reason || '该会话当前被阻塞' };
    }
    if (this.runningChats.has(chatKey)) {
      return { ok: false, reason: '该会话正在处理中' };
    }
    if (this.runningChats.size >= Math.max(1, Number(getConfig().maxConcurrentRuns) || 2)) {
      return { ok: false, reason: '当前并发已满，请稍后重试' };
    }
    if (!String(getConfig().api.model || '').trim()) {
      return { ok: false, reason: '模型未设置' };
    }

    // 如果自动防抖已经建了 waiting Session，手动唤醒应复用它并立刻开始，
    // 否则旧定时器稍后还会再跑一次，造成重复 Session。
    clearTimeout(this.wakeTimers.get(chatKey));
    this.wakeTimers.delete(chatKey);
    this.pendingWake.delete(chatKey);
    this.firstPendingAt.delete(chatKey);
    const waitingSessionId = this.pendingSessions.get(chatKey) || null;
    this.pendingSessions.delete(chatKey);
    const mode = this.store.unreadCount(chatKey) > 0 ? 'unread' : 'context';
    this.wake(chatKey, { manual: true, waitingSessionId }).catch((error) =>
      log.error(`[orchestrator] manual wake ${chatKey} 出错:`, error));
    return { ok: true, mode };
  }

  // ── 核心循环 ───────────────────────────────────────────────────────────

  wake(chatKey, options = {}) {
    // #6：每次运行一个 trace id —— 运行期日志自动带 [id] 前缀，/api/status 的 lastTraceId
    // 记录"最近一次运行"（拿它去 journalctl / 日志文件捞整条链路）
    const task = withTrace(newTraceId(), () => withTimeScope(chatKey, () => this.#wake(chatKey, options)));
    this.runTasks.add(task);
    task.then(() => this.runTasks.delete(task), () => this.runTasks.delete(task));
    return task;
  }

  async #wake(chatKey, { proactive = false, privateProactive = false, manual = false, reminder = false, waitingSessionId = null, wakeNote = '', paced = false } = {}) {
    if (proactive && this.getTrpg()?.narratorActive(chatKey)) { if (waitingSessionId) this.#discardWaiting(waitingSessionId); return; }
    if (!canRun(chatKey)) { if (waitingSessionId) this.#discardWaiting(waitingSessionId); return; }
    if (!this.#chatRuntimeDecision(chatKey).allowed) {
      if (waitingSessionId) this.#discardWaiting(waitingSessionId);
      return;
    }
    if (this.aborted) { if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted'); return; }
    if (this.paused) { if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted'); return; }
    if (this.runningChats.has(chatKey)) return;

    // 模型未设置：不产生报错会话，消息保留为未读；设置模型后（下一条消息或手动唤醒）自动补处理
    if (!String(getConfig().api.model || '').trim()) {
      if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted', '模型未设置');
      return;
    }

    // 全局并发限制：满了就稍后重试
    if (this.runningChats.size >= Math.max(1, Number(getConfig().maxConcurrentRuns) || 2)) {
      if (waitingSessionId) this.#discardWaiting(waitingSessionId);
      this.scheduleWake(chatKey, 3000);
      return;
    }

    // 未命中时只确认本次判定的快照；运行批次在模型处理成功后确认。
    const cfgNow = getConfig();
    const conversation = conversationConfigForChat(chatKey);
    let pendingEntries = [];
    let tierResult = null;
    // ── 每日预算拦截（改进方案 #8/J.3）──
    // block：本次运行不进行（active 模式下同一天同一会话只回一句固定文案）；degrade：只回应 @ ——
    // 群聊里非 @ 触发直接跳过、消息保留未读（等被 @ 或明天）。两者都只影响**新**运行，
    // 不打断进行中的会话；私聊、手动唤醒与主动唤醒不受 degrade 限制。
    // ⚠️ 这一段必须在 `if (!proactive)` **之外**：原来整段被塞在里面，于是"停止"策略下
    // 冷场开话题、模型自安排唤醒这些 proactive 唤醒照常整轮跑模型、照常花钱 ——
    // 管理员设 block 的意思就是"今天别再花钱"（2026-10-03 全量审查）。
    const budget = budgetStatus(getConfig(), this.sessions?.todayUsage?.(todayKey()) || {});
    // ⚠️ **自主节奏唤醒（paced）不是人工**：#ensurePacedWake 用 manual:true 派发它，是为了绕开
    // 唤醒侧的闸门（wakeBlockedNow / proactive 判定），但它**照样要花钱**。预算闸门若也按
    // `!manual` 判，开了 pacing 的实例在 onExceed=block 之后照样每轮整跑模型，管理员设的
    // 「今天别再花钱」形同虚设（2026-10-04 全面复审 P2 实测：block 与 degrade 下均有 12 次
    // 模型调用）。真正人工触发的（控制台点一下）才豁免。
    const budgetExempt = manual && !paced;
    if (budget.enabled && budget.exceeded) {
      if (budget.notify) this.#maybeNotifyBudgetExceeded(budget);
      if (budget.onExceed === 'block' && !budgetExempt) {
        const activeMode = String(getConfig().runtime?.mode || 'active') !== 'observe';
        // 只在"有新消息"这一路回话：主动唤醒没有人在等，插一句只会变成刷屏
        if (activeMode && !proactive) await this.#maybeSayBudgetExhausted(chatKey);
        if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted', '本轮额度已用完');
        return;
      }
    }
    if (!proactive) {
      // peekUnread 只看不取，limit 给足以免漏判（判定用的是这批的文本；与 claimUnread 的
      // batchLimit 同窗口，见 #unreadScanLimit）
      pendingEntries = this.store.peekUnread(chatKey, this.#unreadScanLimit()) || [];
      // 取用预判时那颗骰子（超过 2 分钟就当过期，避免串到后面的批次）
      const pendingRoll = this.pendingRolls.get(chatKey);
      this.pendingRolls.delete(chatKey);
      const roll = pendingRoll && Date.now() - pendingRoll.at < 120000 ? pendingRoll.roll : undefined;
      // degrade 只拦"新消息触发"的这一路（主动唤醒不在这个分支里，上面的 block 已经先判过了）
      if (budget.enabled && budget.exceeded && budget.onExceed === 'degrade' && !budgetExempt
        && String(chatKey).startsWith('group:')) {
        const mentioned = pendingEntries.some((entry) => entry?.mentionsSelf === true);
        if (!mentioned) {
          if (waitingSessionId) this.#discardWaiting(waitingSessionId);
          return;   // 保留未读：被 @ 时（或跨日重置后）自然会再进这里
        }
      }

      const predicted = this.#predictTier(chatKey, roll === undefined ? {} : { roll });
      const manualContextCount = cappedByTokenSaver(Math.min(500, Math.max(
        1,
        Number(conversation.mode === 'lifecycle'
          ? conversation.lifecycleContextCount
          : conversation.mode === 'threaded'
            ? conversation.continuationContextCount
            : storeConfigForChat(chatKey).allCount) || 100
      )), tokenSaverCapsOf(getConfig())?.allCount);
      if (pendingEntries.length === 0) {
        if (!manual) {
          if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted');
          return; // 自动唤醒没有未读时不空跑
        }
        // 控制台主动唤醒即使没有未读，也应基于最近存档运行一次。
        proactive = true;
        tierResult = {
          ...predicted,
          tier: 4,
          count: manualContextCount,
          shouldRespond: true,
          reason: reminder ? '定时提醒到期' : (paced ? '自主节奏唤醒' : '控制台主动唤醒')
        };
      }

      // 复用 scheduleWake 那一份判定逻辑，避免两处各写一套、日后漂移
      const tierResult0 = predicted;
      tierResult ||= manual
        ? {
            ...tierResult0,
            tier: 4,
            count: manualContextCount,
            shouldRespond: true,
            reason: reminder ? '定时提醒到期' : (paced ? '自主节奏唤醒' : '控制台主动唤醒')
          }
        : tierResult0;

      if (!manual && tierResult0.shouldRespond === false) {
        // 不响应：沉入历史（已读），不产生会话、不消耗 token。
        // 防抖窗口内后续到达的消息同样是"未读"状态，会在下一次唤醒时
        // 被一起判定 —— 若期间有人艾特机器人，它们会作为已读上下文带上。
        const marked = this.store.markRead(chatKey, pendingEntries.map((m) => m.id));
        // 关键：让等待会话**干净消失**，而不是标成"中止"留在列表里
        if (waitingSessionId) this.#discardWaiting(waitingSessionId);
        this.emit('chat-update', chatKey);
        if (marked) {
          log.info(`[orchestrator] ${chatKey} ${marked} 条未命中触发条件（概率 ${storeConfigForChat(chatKey).randomPercent}%，${tierResult0.reason || '未触发'}），已标记已读、不响应`);
        }
        if (this.store.unreadCount(chatKey) > 0) this.scheduleWake(chatKey);
        return;
      }
    }

    const runTimeoutMs = Math.min(240000, Math.max(1000, Number(cfgNow.api.runTimeoutMs) || 180000));
    const lease = proactive ? null : this.store.claimUnread(chatKey, {
      limit: cfgNow.store.batchLimit, maxChars: cfgNow.store.batchMaxChars, leaseMs: runTimeoutMs + 60000
    });
    const triggerEntries = lease?.messages || [];
    if (!proactive && triggerEntries.length === 0) {
      if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted');
      return; // 没有未读就不空跑
    }
    if (proactive && !tierResult) {
      // 主动开口（冷场开话题 / 自我安排的唤醒）没有触发消息，**不能**走随机档：
      // 概率 0 时 resolveContextTier 会给 count=0，提示词就变成"暂无历史记录，这是你第一次
      // 参与这个会话"（2026-09-22 审查发现）。主动开口一律带全量上下文。
      tierResult = {
        tier: 4,
        count: cappedByTokenSaver(Math.min(500, Math.max(
          1,
          Number(conversation.mode === 'lifecycle'
            ? conversation.lifecycleContextCount
            : conversation.mode === 'threaded'
              ? conversation.continuationContextCount
              : storeConfigForChat(chatKey).allCount) || 100
        )), tokenSaverCapsOf(getConfig())?.allCount),
        shouldRespond: true,
        reason: '主动机会'
      };
    }

    // ── 档位：响应时带多少条已读历史 ──
    // 在唤醒时算一次并固定下来（尤其是随机档的骰子结果），
    // 否则后续每次渲染提示词都会重新掷，会话记录与提示词会对不上。
    tierResult ||= resolveContextTier({
      triggerEntries,
      selfNickname: cfgNow.persona?.selfNickname || this.onebot.selfNickname || '',
      botName: cfgNow.persona?.botName || '',
      selfId: cfgNow.onebot?.selfId || this.onebot.selfId || '',
      cfg: storeConfigForChat(chatKey)   // 与 #predictTier 同一来源，保证预判/实跑一致
    });

    this.runningChats.add(chatKey);
    // 2026-10-06 复审 P2：add 与主 try 之间原本是一大段无保护的同步准备 —— sqlite 读线程
    // （#applyWaitingConversation → getConversationThread 里还有 BEGIN IMMEDIATE）、会话落盘、
    // emit 监听器都可能抛（磁盘满/库损坏/监听器异常）。一旦抛出，主 try 的 finally 不会执行，
    // runningChats 就永远不清：该会话此后被 onIncoming、恢复循环、手动唤醒、主动候选全部绕开，
    // 静默卡死到重启。准备段单独兜底：清掉已挂上的控制器/定时器/租约，会话落终态后原样上抛。
    const [kind, chatId] = String(chatKey).split(':');
    let controller = null;
    let runTimer = null;
    let deadlineAt = 0;
    let releaseTimeGuard = null;
    let seq = 0;
    let session = waitingSessionId ? this.sessions.get(waitingSessionId) : null;
    let createdSession = false;
    try {
      seq = (this.runSeq.get(chatKey) || 0) + 1;
      this.runSeq.set(chatKey, seq);

      // 触发摘要
      const first = triggerEntries[0];
      const triggerSummary = reminder
        ? '定时提醒到期'
        : manual
        ? '控制台主动唤醒'
        : privateProactive
        ? '主动私信'
        : proactive
        ? '主动机会（冷场开话题）'
        : (first ? `${first.senderName || first.senderId}：${String(first.text || '').slice(0, 40)}` : '');

      // 把“等待中”会话原地转成运行中；没有等待会话（主动/手动唤醒）才新建
      if (session && session.status === 'waiting') {
        this.sessions.current.get(waitingSessionId).status = 'running';
        this.sessions.current.get(waitingSessionId).waitUntil = null;
        this.sessions.current.get(waitingSessionId).trigger = triggerEntries;
        this.sessions.current.get(waitingSessionId).triggerSummary = triggerSummary;
        this.sessions.current.get(waitingSessionId).triggerText = triggerEntries.map((m) => `${m.senderName || m.senderId}: ${String(m.text || '').slice(0, 80)}`).join(' | ').slice(0, 500);
        session = this.sessions.current.get(waitingSessionId);
      } else {
        session = this.sessions.create({ chatKey, trigger: triggerEntries, triggerSummary });
        createdSession = true;
      }
      this.#applyWaitingConversation(session, tierResult, chatKey);
      this.#applySessionTrigger(session, tierResult, { manual, proactive, chatKey });
      this.sessions.update(session.id);
      if (createdSession) {
        this.emit('session-start', {
          sessionId: session.id,
          chatKey,
          triggerSummary,
          triggerKind: session.triggerKind,
          triggerReason: session.triggerReason
        });
      } else {
        this.emit('session-update', session.id);
      }
      this.activeRuns.set(chatKey, session.id);
      session.leaseId = lease?.id || session.id;
      controller = new AbortController();
      this.controllers.set(chatKey, controller);
      deadlineAt = Date.now() + runTimeoutMs;
      runTimer = setTimeout(() => controller.abort(new Error('Run deadline exceeded')), runTimeoutMs);
      releaseTimeGuard = watchTimeWindow((error) => controller.abort(error), chatKey);
      this.emit('chat-update', chatKey);
    } catch (setupError) {
      if (runTimer !== null) clearTimeout(runTimer);
      releaseTimeGuard?.();
      if (controller) this.controllers.delete(chatKey);
      this.activeRuns.delete(chatKey);
      this.runningChats.delete(chatKey);
      try {
        if (session && session.status === 'running') this.sessions.finish(session.id, 'error');
        if (lease) {
          const setupTimeClosed = setupError?.code === 'TIME_CONTROL_INACTIVE' || !isTimeActive(chatKey);
          if (setupTimeClosed && !this.store.hasEffects(lease.id)) this.store.ackLease(lease.id);
          else this.store.failLease(lease.id, setupError, { retryable: !setupTimeClosed && isRetryableError(setupError) });
        }
      } catch (cleanupError) {
        log.warn(`[orchestrator] ${chatKey} 唤醒准备段中断后的清理失败：${cleanupError?.message ?? cleanupError}`);
      }
      throw setupError;
    }

    try {
      const runResult = await this.#runAgent(session, { kind, chatId, chatKey, triggerEntries, proactive, privateProactive, wakeNote, paced, reminder, seq,
        manual, contextLimit: tierResult.count, tierInfo: tierResult, conversation, signal: controller.signal, deadlineAt });
      controller.signal.throwIfAborted();
      if (conversation.mode === 'lifecycle') {
        const handoff = this.#commitSessionHandoff(session, { chatKey, triggerEntries });
        this.#commitConversationThread(session, {
          chatKey, triggerEntries, handoff, conversation, runResult,
          leaseId: lease?.id || '', runId: session.leaseId
        });
      } else {
        if (lease) this.store.ackLease(lease.id);
        else this.store.completeRun(session.leaseId);
        const handoff = this.#commitSessionHandoff(session, { chatKey, triggerEntries });
        this.#commitConversationThread(session, {
          chatKey, triggerEntries, handoff, conversation, runResult
        });
      }
      const status = session.sent.length > 0 ? 'done' : 'noreply';
      this.sessions.finish(session.id, status);
      this.emit('session-end', { sessionId: session.id, chatKey, status,
        sent: session.sent.length, finishReason: session.finishReason, usage: session.usage });
      // 主动好友候选已整体退役（Issue #10，见 docs/KNOWN-ISSUES.md）：
      // 不再把成功回合喂给身份试点的提案管线，否则每个回合都会白烧一次模型评估、
      // 建出永远不会被派发的提案、还给管理员发一条"回复同意好友"的死信。
      if (!manual && !proactive && triggerEntries.length > 0 && friendProposalEnabled()) {
        const identityPilot = this.getIdentityPilot();
        identityPilot?.handleSuccessfulTurn?.({
          chatKey,
          triggerEntries,
          parentSessionId: session.id,
          triggerReason: tierResult?.reason || '',
          repliedThisRun: session.sent.length > 0
        }).catch((error) => {
          log.warn(`[identity-pilot] ${chatKey} 消息触发评估失败：${error?.message ?? error}`);
        });
      }
    } catch (error) {
      session.error = String(error?.message ?? error);
      const timeClosed = error?.code === 'TIME_CONTROL_INACTIVE' || !isTimeActive(chatKey);
      if (!/Delivery uncertain; batch held/.test(session.error)) {
        this.getIncidentPilot()?.capture(error, {
          source: 'orchestrator',
          category: 'session',
          severity: timeClosed ? 'info' : 'error',
          chatKey,
          sessionId: session.id,
          details: { rounds: session.rounds, sentCount: session.sent.length }
        });
      }
      if (lease) {
        // 时间窗口关闭打断在途批次：无效果（模型没说话、无发送）时直接归档（ack）——
        // 这是文档化的刻意设计（README："非活跃期消息仅归档，不积压自动补回复"，
        // test/time-control-integration.test.mjs "prevents retry" 钉住了该语义），
        // 管理员可见性由上面的 info 级 incident 记录兜底。有发送效果时走 failLease
        // 进 held/failed 人工核对，不自动重试。
        if (timeClosed && !this.store.hasEffects(lease.id)) this.store.ackLease(lease.id);
        else this.store.failLease(lease.id, session.error, {
          retryable: !timeClosed && (isRetryableError(error) || controller.signal.aborted)
        });
      }
      const status = timeClosed ? 'aborted' : 'error';
      this.sessions.finish(session.id, status);
      this.emit('session-end', { sessionId: session.id, chatKey, status, error: session.error });
    } finally {
      releaseTimeGuard();
      clearTimeout(runTimer);
      this.controllers.delete(chatKey);
      this.activeRuns.delete(chatKey);
      this.trpgRuns.delete(chatKey);
      this.runningChats.delete(chatKey);
      this.emit('chat-update', chatKey);
    }

    // drain：运行期间来的新消息 → 再次新开会话处理（这是"确保看到所有发言"的关键）
    if (!this.aborted && !this.paused) {
      const pacedNow = this.#pacingApplies(chatKey);
      const unread = this.store.unreadCount(chatKey);
      if (!pacedNow && unread > 0) {
        const drainDelay = Math.max(200, Number(getConfig().drainDelayMs) || 1200);
        this.scheduleWake(chatKey, drainDelay);
      }
      // 自主节奏：本次处理完，确保还留着下一次"自己醒来"的安排
      if (pacedNow) this.#ensurePacedWake(chatKey);
      // 说了话但没人接：给一次"要不要补一句"的机会（真人也常补一句"？""人呢"）
      if (!pacedNow && unread === 0) this.#maybeScheduleFollowUp(chatKey, session);
    }

    // 记忆自动整理（后台静默，绝不阻塞/影响聊天主流程）
    this.#maybeConsolidateMemory(chatKey);
  }

  // ── 双人设记忆路由 ──
  // 记忆不再是一份：第二人设有自己的库（空白起步）。
  // 提示词注入、memory_* 工具、会话交接、自动整理、控制台记忆页都必须从这里取实例，
  // 漏一处就会出现"读的是这个、写的是那个"。
  #memoryStores() {
    return { main: this.memory, alt: this.memoryAlt };
  }

  /**
   * 取某个会话该用的记忆实例。
   * profile 已知（每轮已经算过）时直接传，避免重复读状态文件；
   * 功能关闭 / 会话在默认人设 / 没有第二实例 → 主实例，与升级前逐字一致。
   */
  #memoryFor(chatKey, profile = null) {
    return memoryStoreForChat(this.#memoryStores(), chatKey, { profile }) || this.memory;
  }

  /**
   * 换人设时改群名片（Claude ⇄ Gemi本咪）。
   * 判定是纯函数（planGroupCard），这里只做 I/O 与记账：
   *   - 切到第二人设：先捕获它本来的名片，再改成第二人设的名字；
   *   - 切回默认人设 / 闲置过期 / 人为叫回：把捕获到的原名改回去（捕获失败就用机器人名字）。
   * 失败只记 warn，不阻断对话；下一轮会再试（没改过名片的会话永远不会被碰）。
   */
  async #syncPersonaGroupCard(chatKey, { altActive, switchCfg, cfg }) {
    try {
      if (switchCfg?.renameGroupCard === false) return;
      if (!String(chatKey || '').startsWith('group:')) return;      // 私聊没有群名片
      const groupId = String(chatKey).split(':')[1];
      if (!groupId || typeof this.sender?.setCard !== 'function') return;
      const current = chatCardState(chatKey);
      const plan = planGroupCard({
        altActive,
        card: current.card,
        homeCard: current.homeCard,
        // 第二人设的名字：群内展示名优先，其次人设名
        altName: cfg.altPersona?.botName || cfg.altPersona?.selfNickname || switchCfg.altName,
        // 不知道原名时的兜底：机器人名字（"Gemi本咪"这种），不是"群内展示名"
        homeName: cfg.persona?.botName || cfg.persona?.selfNickname,
        // 上次失败过就先等十分钟（多半是没群名片权限），别每轮都重试
        failedAt: current.failedAt,
        now: Date.now()
      });
      if (!plan) return;
      if (!plan.card) { forgetChatCard(chatKey); return; }
      let homeCard = current.homeCard;
      if (plan.remember && !homeCard) {
        // 只在第一次切走时捕获原名；读不到就退回配置里的名字
        try {
          const me = await this.onebot?.getGroupMemberInfo?.(groupId, this.onebot?.selfId);
          const captured = String(me?.card || '').trim();
          if (captured && captured !== plan.card) homeCard = captured;
        } catch { /* 拿不到原名不影响改名片 */ }
      }
      await this.sender.setCard(chatKey, plan.card);
      if (plan.remember) rememberChatCard(chatKey, plan.card, homeCard);
      else forgetChatCard(chatKey);
      log.info(`[persona] ${chatKey} 群名片 → ${plan.card}`);
    } catch (error) {
      markChatCardFailed(chatKey);
      log.warn(`[persona] ${chatKey} 改群名片失败:`, error?.message ?? error);
    }
  }

  /**
   * 换人设时改账号头像。
   * 头像是**账号级**的（所有群 + 私聊共用一张），所以规则只能是"有任意会话在值班就用第二人设的脸，
   * 全部交还就换回默认那张" —— 做不到按群各一张。没配图片时整条路直接返回，零额外开销。
   */
  async #syncPersonaAvatar(switchCfg) {
    try {
      if (switchCfg?.switchAvatar === false) return;
      if (!switchCfg?.altAvatar && !switchCfg?.homeAvatar) return;
      const plan = planAvatar({
        anyDuty: activeAltChats().length > 0,
        state: avatarState(),
        altAvatar: switchCfg.altAvatar,
        homeAvatar: switchCfg.homeAvatar
      });
      if (!plan) return;
      await this.onebot.setSelfAvatar(plan.file);
      markAvatarApplied(plan.mode);
      log.info(`[persona] 头像 → ${plan.mode === 'alt' ? switchCfg.altName || '第二人设' : '默认人设'}`);
    } catch (error) {
      markAvatarFailed();
      log.warn('[persona] 改头像失败:', error?.message ?? error);
    }
  }

  /**
   * 第二人设站岗中途不可用（额度/鉴权/模型被下架）时：**临时交还默认人设**。
   *
   * 三件事：把名片与头像改回默认、把这次失败记进探针缓存（5 分钟内再召唤不会白试）、
   * 用可重试的 PERSONA_HANDED_BACK 结束这一轮 —— 消息会重新入队，由默认人设（哈基米）
   * 把这一轮答掉，而不是让兜底模型顶着 Claude 的壳说话。
   *
   * @returns {boolean} 是否真的交了还（限流/网络抖动这类软失败返回 false，交给正常重试）
   */
  #handBackUnavailablePersona({ chatKey, switchCfg, cfg, reason }) {
    if (!reason) return false;
    markProbeResult(switchCfg.altModel, { ok: false, reason });
    const result = activateChatProfile(chatKey, 'home', Date.now(), switchCfg, { force: true });
    log.warn(`[persona] ${chatKey} 第二人设不可用（${reason}），临时交还默认人设`
      + `${result.changed ? '' : `（状态已复位：${result.reason || 'n/a'}）`}`);
    void this.#syncPersonaGroupCard(chatKey, { altActive: false, switchCfg, cfg });
    void this.#syncPersonaAvatar(switchCfg);
    return true;
  }

  /**
   * 给控制台用：把某个会话叫回默认人设之后，立刻把群名片也改回去。
   * 不这么做的话名片会停在「Claude」，直到这个群下一条消息进来才恢复。
   */
  syncPersonaCardAfterClear(chatKey) {
    try {
      const cfg = getConfig();
      void this.#syncPersonaGroupCard(chatKey, {
        altActive: false,
        switchCfg: personaSwitchConfig(cfg.personaSwitch),
        cfg
      });
    } catch (error) {
      log.warn(`[persona] ${chatKey} 恢复群名片失败:`, error?.message ?? error);
    }
  }

  #commitSessionHandoff(session, { chatKey, triggerEntries }) {
    const cfg = getConfig();
    if (cfg.memory?.handoffEnabled === false || typeof this.memory?.setHandoff !== 'function') return null;
    // 交接也属于记忆：第二人设读写的必须是它自己那份，否则它一上来就"记得"默认人设做过什么。
    const memory = this.#memoryFor(chatKey, session?.chatProfile || null);

    let draft = session.handoffDraft;
    if (!draft && session.sent.length > 0) {
      const previous = typeof memory.getHandoff === 'function'
        ? memory.getHandoff(chatKey)
        : null;
      const incoming = (triggerEntries || [])
        .slice(-4)
        .map((m) => `${m.senderName || m.senderId || '群友'}：${String(m.text || '').replace(/\s+/g, ' ').trim()}`)
        .filter((line) => !line.endsWith('：'))
        .join('；')
        .slice(0, 500);
      const reply = lastSentText(session);
      const turnSummary = [
        incoming ? `本轮收到：${incoming}` : '',
        reply ? `本轮回复：${reply}` : ''
      ].filter(Boolean).join('；');
      draft = {
        topic: previous?.topic || safeSlice(String(triggerEntries?.[0]?.text || reply), 200),
        summary: [previous?.summary, turnSummary].filter(Boolean).join('；').slice(-1200)
      };
      session.handoffFallback = true;
    }
    if (!draft) return null;

    try {
      const handoff = memory.setHandoff(chatKey, draft, {
        sourceSessionId: session.id,
        participantIds: handoffParticipantIds(triggerEntries),
        lastReply: lastSentText(session)
      });
      session.handoffUpdated = draft.clearHandoff !== true && Boolean(handoff);
      session.handoffCleared = draft.clearHandoff === true;
      session.handoffUpdatedAt = handoff?.updatedAt || Date.now();
      this.emit('memory-update', {
        chatKey,
        phase: session.handoffCleared ? 'handoff-clear' : 'handoff-update'
      });
      return handoff;
    } catch (error) {
      session.handoffError = String(error?.message ?? error);
      log.warn(`[memory] ${chatKey} 保存会话交接失败:`, session.handoffError);
      return null;
    }
  }

  #commitConversationThread(session, {
    chatKey,
    triggerEntries,
    handoff,
    conversation,
    runResult = null,
    leaseId = '',
    runId = ''
  }) {
    const mode = conversation?.mode || 'legacy';
    const currentMode = conversationConfigForChat(chatKey).mode;
    if (currentMode !== mode) {
      if (mode === 'lifecycle') {
        this.store.commitLifecycleRun({
          chatKey, leaseId, runId, persistThread: false, closeReason: 'mode-changed'
        });
      } else {
        this.store.closeConversationThread?.(chatKey, 'mode-changed');
      }
      this.#applyThreadSnapshot(session, null, 'closed');
      session.threadCloseReason = 'mode-changed';
      return;
    }
    if (mode === 'legacy') return;
    const lastMessageId = Math.max(0, ...(triggerEntries || []).map((m) => Number(m.id) || 0));
    const lastHumanAt = Math.max(0, ...(triggerEntries || []).map((m) => Number(m.ts) || 0));
    const participantIds = mode === 'threaded'
      ? continuationParticipantIds(session, triggerEntries, this.store, chatKey)
      : handoffParticipantIds(triggerEntries);
    if (mode === 'lifecycle') {
      const hasOpenWork = Boolean(
        handoff?.nextStep
        || handoff?.openQuestions?.length
        || handoff?.hypotheses?.length
      );
      const disposition = session.threadDisposition
        || (session.sent.length > 0 || hasOpenWork ? 'active' : 'listening');
      const closeReason = session.threadDisposition === 'close'
        ? 'model-close'
        : '';
      const persistThread = triggerEntries.length > 0
        || session.sent.length > 0
        || Boolean(session.threadDisposition);
      const checkpointState = handoff || session.handoffDraft || {
        summary: session.sent.length
          ? `本轮已发送 ${session.sent.length} 条消息`
          : '本轮已读取消息并保持沉默',
        lastReply: lastSentText(session)
      };
      const result = this.store.commitLifecycleRun({
        chatKey,
        leaseId,
        runId,
        persistThread,
        closeReason,
        threadOptions: {
          disposition,
          participantIds,
          topic: handoff?.topic || session.handoffDraft?.topic || '',
          lastMessageId,
          lastHumanAt,
          lastAgentAt: session.sent.length ? Date.now() : 0,
          promptHash: session.promptPrefixHash || '',
          promptTokens: session.callUsage?.at(-1)?.promptTokens || 0,
          silentIdleMs: conversation?.silentIdleMs,
          activeIdleMs: conversation?.activeIdleMs,
          hardLifetimeMs: conversation?.hardLifetimeMs,
          rolloverArmedMs: conversation?.rolloverArmedMs,
          acceptedAt: session.startedAt
        },
        checkpointState: { ...checkpointState,
          recallKeys: [...new Set([...(session.priorRecallKeys || []), ...(session.crossChatRecall?.keys || [])])].slice(-512) },
        sourceMessageIds: (triggerEntries || []).map((m) => m.id),
        messages: runResult?.providerTranscriptDelta || [],
        maxTranscriptChars: conversation?.maxTranscriptChars,
        forceRollover: runResult?.forceThreadRollover || '',
        rolloverArmedMs: conversation?.rolloverArmedMs
      });
      session.threadId = result.thread?.threadId || session.threadId || null;
      this.#applyThreadSnapshot(session, result.thread, closeReason ? 'closed' : null);
      if (closeReason) session.threadCloseReason = closeReason;
      session.threadTranscriptChars = result.transcriptChars;
      return;
    }

    if (session.handoffDraft?.clearHandoff === true) {
      this.store.closeConversationThread?.(chatKey, 'handoff-cleared');
      return;
    }
    try {
      if (mode === 'threaded') {
        if (!session.sent.length || typeof this.store.upsertConversationThread !== 'function') return;
        const thread = this.store.upsertConversationThread(chatKey, {
          participantIds,
          topic: handoff?.topic || session.handoffDraft?.topic || '',
          lastMessageId,
          lastHumanAt,
          lastAgentAt: Date.now(),
          continuationWindowMs: conversation?.continuationWindowMs,
          ttlMs: conversation?.threadTtlMs
        });
        session.threadId = thread.threadId;
        session.threadState = thread.state;
        this.store.appendThreadCheckpoint(
          chatKey,
          thread.threadId,
          session.id,
          handoff || session.handoffDraft || {
            summary: `本轮已发送 ${session.sent.length} 条消息`,
            lastReply: lastSentText(session)
          },
          (triggerEntries || []).map((m) => m.id)
        );
      }
    } catch (error) {
      session.threadError = String(error?.message ?? error);
      log.warn(`[thread] ${chatKey} 保存线程状态失败:`, session.threadError);
    }
  }

  /** 明确被叫到却没有任何可见发送时，最多再请求一次模型；仍失败只发固定说明。 */
  async #ensureDirectedReply({
    session, messages, ctx, toolDefs, kind, triggerEntries, proactive, privateProactive,
    manual, signal, runLimits, replyRepairAttempted, roundsExhausted, stickToFallback = false, reminderOverride = null, deadlineAt = 0
  }) {
    if (replyRepairAttempted && session.sent.length) {
      session.replyCorrection = 'corrected';
      session.finishReason ||= '该回未发，已自动纠正';
      return;
    }
    if (getConfig().conversation?.replyGuardEnabled === false || proactive || privateProactive || manual) return;
    if (!triggerEntries?.length || session.sent.length || this.store.hasEffects(session.leaseId)) return;
    if (!isDirectedAtBot({
      kind, triggerEntries, persona: getConfig().persona,
      selfId: this.onebot.selfId, accountNickname: this.onebot.selfNickname
    })) return;
    if (this.store.hasUncertainEffects(session.leaseId)) return;
    if (session.replyRepairSendBlocked) {
      session.replyCorrection = 'failed';
      return;
    }
    const sendTool = toolDefs.find((tool) => tool.name === 'send_message');
    if (!sendTool) return;
    const sendTools = [sendTool];
    const fallbackText = roundsExhausted
      ? '这条我还没处理完，稍后再试。'
      : '这条我暂时处理不了，稍后再试。';
    const correctionMessages = [...messages, {
      role: 'user',
      content: '你刚才没有通过 send_message 回复，QQ 用户看不到普通文本。请只调用 send_message 直接回复；如果处理不了，请简短说明原因。不要重做其他操作。'
    }];
    const estimated = estimateNextPromptTokens({
      messages: correctionMessages,
      tools: toOpenAiTools(sendTools),
      previousPromptTokens: Number(session.callUsage?.at(-1)?.promptTokens) || 0,
      previousEstimateChars: Number(session.inputEstimateChars) || 0,
      previousImageCount: Number(session.inputImageCount) || 0
    }).estimatedPromptTokens;
    const budgetLeft = (Number(session.usage?.totalTokens) || 0) + estimated + 2048 <= runLimits.maxRunTokens;
    if (!replyRepairAttempted && budgetLeft) {
      try {
        const response = await chatCompletionWithRetry({
          messages: correctionMessages,
          tools: toOpenAiTools(sendTools),
          signal,
          deadlineAt,
          purpose: 'chat',
          model: reminderOverride ? '' : (stickToFallback ? '' : (session.model || undefined)),
          overrides: reminderOverride || null,
          useFallback: reminderOverride ? false : stickToFallback,
          noFallback: session.chatProfile === 'alt'
        });
        signal.throwIfAborted();
        addUsage(session.usage, response.usage);
        session.usage.calls += 1;
        session.model = response.model || session.model;
        if (response.channelChanged && response.originBaseUrl) {
          session.vendor = vendorOfBaseUrl(getConfig(), response.originBaseUrl) || session.vendor;
        }
        const promptTokens = Number(response.usage?.prompt_tokens) || 0;
        const cachedTokens = Number(response.usage?.prompt_tokens_details?.cached_tokens
          ?? response.usage?.prompt_cache_hit_tokens ?? response.usage?.cached_tokens) || 0;
        session.callUsage ||= [];
        session.callUsage.push({
          round: (session.rounds || 0) + 1,
          promptTokens, cachedTokens: Math.min(promptTokens, cachedTokens),
          cacheHitRate: promptTokens ? Math.min(1, cachedTokens / promptTokens) : 0,
          completionTokens: Number(response.usage?.completion_tokens) || 0,
          totalTokens: Number(response.usage?.total_tokens) || 0,
          correction: true
        });
        session.replyRepairAttempted = true;
        let calls = (Array.isArray(response.message?.tool_calls) ? response.message.tool_calls : [])
          .filter((call) => call?.function?.name === 'send_message')
          .map((call) => call.function.arguments);
        if (!calls.length && typeof response.message?.content === 'string') {
          calls = parseInlineToolCalls(response.message.content)
            .filter((call) => call?.name === 'send_message')
            .map((call) => JSON.stringify(call.args ?? {}));
        }
        for (const args of calls) {
          const before = session.sent.length;
          const result = await executeTool(sendTools, ctx, 'send_message', args);
          if (this.store.hasUncertainEffects(session.leaseId)) {
            throw new Error('Delivery uncertain; batch held for operator review');
          }
          if (session.sent.length === before && /禁言|限频|频率|太快|muted|rate.?limit/i.test(String(result?.content || ''))) {
            session.replyRepairSendBlocked = true;
          }
        }
      } catch (error) {
        if (signal.aborted || this.store.hasUncertainEffects(session.leaseId)) throw error;
        log.warn(`[reply-guard] ${session.chatKey} 纠正请求失败：${error?.message ?? error}`);
      }
    }
    if (session.sent.length || this.store.hasEffects(session.leaseId)) {
      session.replyCorrection = 'corrected';
      session.finishReason ||= '该回未发，已自动纠正';
      return;
    }
    if (session.replyRepairSendBlocked) {
      session.replyCorrection = 'failed';
      return;
    }
    // 不转发内部草稿；固定短句仍走同一个发送器和 outbox 记账。
    try {
      const result = await executeTool(sendTools, ctx, 'send_message', JSON.stringify({ messages: [fallbackText] }));
      if (this.store.hasUncertainEffects(session.leaseId)) {
        throw new Error('Delivery uncertain; batch held for operator review');
      }
      if (!session.sent.length) log.warn(`[reply-guard] ${session.chatKey} 固定兜底未发出：${String(result?.content || '').slice(0, 120)}`);
    } catch (error) {
      if (signal.aborted || this.store.hasUncertainEffects(session.leaseId)) throw error;
      log.warn(`[reply-guard] ${session.chatKey} 固定兜底失败：${error?.message ?? error}`);
    }
    session.replyCorrection = session.sent.length ? 'fallback' : 'failed';
    if (session.sent.length) session.finishReason ||= '该回未发，已发送兜底说明';
  }

  async #runAgent(session, {
    kind,
    chatId,
    chatKey,
    triggerEntries,
    proactive,
    privateProactive = false,
    wakeNote = '',
    paced = false,
    reminder = false,
    manual = false,
    seq,
    contextLimit = null,
    tierInfo = null,
    conversation = null,
    signal,
    deadlineAt = 0
  }) {
    const cfg = getConfig();
    const conversationCfg = conversation || conversationConfigForChat(chatKey);
    const trpg = this.getTrpg();
    const trpgNarrator = trpg?.narratorActive(chatKey) === true;
    session.trpgNarrator = trpgNarrator;
    const trpgAction = !proactive && !privateProactive ? trpg?.actionContext(chatKey, triggerEntries) : null;
    if (!trpgAction && trpgNarrator && trpg.current(chatKey)?.ruleset === 'lotm-tactical-v1') return null;
    // 失效行动不退化成普通聊天；同批次退出游戏后的新聊天仍正常处理。
    if (!trpgAction && triggerEntries?.some((m) => m.eventKind === 'trpg-action')) {
      triggerEntries = triggerEntries.filter((m) => m.eventKind !== 'trpg-action');
      if (!triggerEntries.length) return null;
    }
    if (trpgAction) {
      this.trpgRuns.set(chatKey, trpgAction.campaign.id);
      session.trpgCampaignId = trpgAction.campaign.id;
    }
    const chatName = kind === 'group' ? await this.#chatName(chatId) : '';
    const selfNickname = kind === 'group' ? (cfg.persona.selfNickname || this.onebot.selfNickname || cfg.persona.botName) : cfg.persona.botName;
    let thread = conversationCfg.mode !== 'legacy'
      ? this.store.getConversationThread?.(chatKey)
      : null;
    if (thread && thread.mode !== conversationCfg.mode) thread = null;

    // 上下文统计
    const tenMinAgo = Date.now() - 600000;
    const recentCount = this.store.recent(chatKey, { limit: 200 }).filter((m) => m.ts >= tenMinAgo).length;
    const myMessages = this.store.recent(chatKey, { limit: 100 }).filter((m) => m.self);
    const selfLastMessageAt = myMessages.length ? myMessages[myMessages.length - 1].ts : 0;
    const lastMessageAt = (() => {
      const all = this.store.recent(chatKey, { limit: 10 });
      return all.length ? all[all.length - 1].ts : Date.now();
    })();

    // 表情包总开关：关掉、跑团主持或主动私信（只开放 send_message/finish）时，连动作类工具带清单一起摘（2026-10-02 / 2026-11-29）
    const stickerEnabled = cfg.sticker?.enabled !== false && !trpgNarrator && !privateProactive;
    // 表情库快照（提示词用）
    let stickerEntries = [];
    if (stickerEnabled) {
      try { stickerEntries = (await this.stickers.sync(false)).entries ?? []; } catch { stickerEntries = []; }
    }
    const slangContext = !trpgNarrator && slangPilotEnabled(cfg)
      ? buildSlangContextForChat(chatKey, { max: 8 })
      : '';
    const incidentContext = this.getIncidentPilot()?.active
      ? this.getIncidentPilot().contextForChat(chatKey, this.store.getChatMeta(chatKey))
      : '';

    // 工具集按配置过滤：工具列表属于缓存前缀，必须先固定后再决定是否复用生命周期 transcript。
    // 口径收敛在 vision-scan.visionEnabled：只读 api.vision 会漏掉"模型不支持图片"那一半
    const canSeeImages = visionEnabled(cfg);
    const searchEnabled = cfg.webSearch?.enabled !== false;
    // ASR 有自己的开关与供应商（asr.enabled / asr.provider / asr.apiKey），与"联网搜索"解耦：
    // 关掉搜索的人不该顺带失去语音转写（2026-09-26 审查）。判定收敛在 config.asrAvailable()。
    const asrEnabled = asrAvailable(cfg);
    const identityPilot = this.getIdentityPilot();
    const identityAvailable = identityPilotEnabled(cfg) && identityPilot?.active === true;
    const friendProposalAvailable = identityAvailable && friendProposalEnabled() && promptFriendProposalEnabled(cfg);
    // 模型自安排唤醒的独立开关：关掉后连工具带提示词一起摘掉，
    // 否则模型还会去调一个"安排了也不会开口"的工具（生成一串假的"我到点再说"）。
    const selfWakeEnabled = cfg.proactive?.selfWakeEnabled !== false;
    // 图片生成按张计费：没开/没配就不注入工具，否则模型会去调一个必然失败的画图工具
    const imageGenEnabled = imageGenAvailable(cfg);
    const tacticalTrpg = trpgAction?.campaign?.ruleset === 'lotm-tactical-v1';
    const toolDefs = [...this.toolDefs, ...(trpgAction ? trpgToolDefs(tacticalTrpg) : [])].filter((d) => {
      if (d.feature === 'trpg' && !trpgAction) return false;
      if (trpgAction && !['send_message', 'finish'].includes(d.name) && d.feature !== 'trpg') return false;
      if (trpgNarrator && ['send_face', 'send_poke'].includes(d.name)) return false;
      // 主动私信每轮至多一条文本。其它外发工具（含插件工具）不进入这一轮，
      // 避免模型绕开每日额度和“未回复不追发”的记账。
      if (privateProactive && !['send_message', 'finish'].includes(d.name)) return false;
      if (!canSeeImages && (d.name === 'get_message_images' || d.name === 'get_sticker_image')) return false;
      // 表情包总开关关掉：发送/列表/看图/收藏四个工具一并摘掉。原先只撤了提示词里的清单，
      // 工具还留着 —— 模型仍会发旧库里的表情，而【可用表情包】已被抽走、没有新选项，
      // 只能反复用记得的那一个（2026-10-02 用户反馈："不开那个按钮，它就一直发一个表情"）。
      // 与 schedule_wake / generate_image 是同一口径：开关关掉就连工具带提示词一起撤。
      if (!stickerEnabled && (d.name === 'send_sticker' || d.name === 'list_stickers'
        || d.name === 'get_sticker_image' || d.name === 'collect_sticker'
        || d.name === 'sticker_note')) return false;   // sticker_note 是第五个，别再漏（2026-10-03）
      // 收藏总闸关掉（表情包功能还开着）：只摘"主动收藏"这一个工具 —— 发送/列表/看图不受影响；
      // 留着的话模型会去调一个必然失败的收藏（还先白花一次看图判断，2026-10-02）。
      if (cfg.sticker?.collectEnabled === false && d.name === 'collect_sticker') return false;
      // 语音回复与提醒：提示词侧已按开关收敛（prompt.js 里 send_voice 只在 tts 开启时教、
      // remind 只在 reminders 开启时教），工具表却没跟上 —— 模型调过去必然失败，白花一轮
      // 模型往返（send_voice 的描述还极具诱导性）。与上面几项同一口径（2026-10-03 全量审查）。
      if (!ttsConfigured(cfg) && d.name === 'send_voice') return false;
      if (cfg.reminders?.enabled === false && d.name === 'remind') return false;
      if (!searchEnabled && (d.name === 'web_search' || d.name === 'web_fetch')) return false;
      if (['meme_lookup', 'hot_topics'].includes(d.name) && !knowledgeSettings(cfg).enabled) return false;
      if (d.name === 'recall_conversations' && !recallAvailable(cfg, chatKey)) return false;
      if (!selfWakeEnabled && d.name === 'schedule_wake') return false;
      // ASR 按量计费：开关关掉或没配 key 就不注入，避免模型调用必失败；也防误配置导致意外计费
      if (!asrEnabled && d.name === 'get_message_audio') return false;
      if (!imageGenEnabled && d.name === 'generate_image') return false;
      if (d.feature === 'identityPilot' && !identityAvailable) return false;
      if (d.feature === 'friendProposal' && !friendProposalAvailable) return false;
      if (d.feature === 'jm' && cfg.jm?.enabled === false) return false;
      if (d.feature === 'pixiv' && cfg.pixiv?.enabled !== true) return false;
      return true;
    }).map((definition) => {
      if (trpgAction) return {
        ...definition,
        async execute(ctx, args) {
          if (ctx.signal?.aborted || !trpg.narratorActive(chatKey) || trpg.current(chatKey)?.id !== trpgAction.campaign.id || trpg.current(chatKey)?.status !== 'playing') {
            throw new Error('跑团已暂停、结束或关闭');
          }
          if (definition.name === 'send_message' && ctx.session.trpgSavedRevision !== trpg.current(chatKey).revision) {
            throw new Error('请先用trpg_update成功保存本轮最新状态，再发送剧情');
          }
          let input = args;
          if (tacticalTrpg && definition.name === 'send_message') {
            const panel = trpg.panel(chatKey);
            const messages = Array.isArray(args.messages) ? [...args.messages] : [args.messages];
            messages[messages.length - 1] = `${messages.at(-1) || ''}\n\n${panel}`;
            input = { ...args, messages };
          }
          const result = await definition.execute(ctx, input);
          if (definition.name === 'trpg_update' && !result?.isError) ctx.session.trpgHasNarrativeUpdate = true;
          if (!result?.isError && (definition.name === 'trpg_update' || tacticalTrpg && definition.name.startsWith('trpg_') && ctx.session.trpgHasNarrativeUpdate)) ctx.session.trpgSavedRevision = trpg.current(chatKey).revision;
          return result;
        }
      };
      if (!privateProactive || definition.name !== 'send_message') return definition;
      return {
        ...definition,
        description: '本次主动私信最多发送一条、300 字以内的纯文本；也可以不发。messages 只能是字符串或单项字符串数组。',
        async execute(ctx, args) {
          const messages = args?.messages;
          const text = Array.isArray(messages) && messages.length === 1 ? messages[0] : messages;
          if (session.sent.length || typeof text !== 'string' || !text.trim() || text.length > 300
            || (Array.isArray(messages) && messages.length !== 1)) {
            return { content: '错误：主动私信每轮只允许发送一条 1~300 字的文本', isError: true, reportIncident: false };
          }
          return definition.execute(ctx, { ...args, messages: text });
        }
      };
    });
    const openAiTools = toOpenAiTools(toolDefs);
    // ── 双人设：本会话用哪套人设 / 哪个模型 ──────────────────────────────
    const switchCfg = personaSwitchConfig(getConfig().personaSwitch);
    // 本轮召唤时发现第二人设不可用（额度/鉴权/模型不存在）→ 不切，并在回复里说明一句
    let altUnavailable = null;
    if (switchCfg.enabled) {
      // 机器人自己的名字要从待匹配文本里剔掉：@ 的文本带着群名片，
      // 而默认人设名字「Gemi本咪」里含 homeWords 的 gemi —— 不剔就永远"同时命中两边"。
      const selfNames = [selfNickname, cfg.persona?.selfNickname, cfg.persona?.botName, this.onebot?.selfNickname]
        .map((name) => String(name || '').trim())
        .filter(Boolean);
      // 反过来也成立：第二人设值班时群里 @ 的是「Claude」，`@Claude 叫哈基米回来` 会两边命中。
      // 所以"正在值班"时把它的名字也剔掉（这时它@ 的是自己的名片，不是召唤词）。
      const altNames = [cfg.altPersona?.botName, cfg.altPersona?.selfNickname, switchCfg.altName]
        .map((name) => String(name || '').trim())
        .filter(Boolean);
      const onDutyAlt = resolveChatProfile(chatKey, Date.now(), switchCfg).profile === 'alt';
      const ignore = onDutyAlt ? [...selfNames, ...altNames] : selfNames;
      for (const entry of triggerEntries || []) {
        const bodyText = String(entry?.text || '').replace(/^\[引用[^\]]*\]/, '');
        const mention = entry?.mentionsSelf === true
          || Boolean(entry?.reply && this.onebot.selfId
            && String(entry.reply.senderId || '') === String(this.onebot.selfId));
        const want = matchSwitchRequest(bodyText, { mention, settings: switchCfg, ignore });
        if (!want) continue;
        // 召唤第二人设前先探一次：没额度/欠费/模型不存在就不切（否则会出现
        // "Claude 的名片 + 别人家的脑子在替他说话"）。探针结果缓存，反复喊不会反复探。
        if (want === 'alt' && switchCfg.probeOnSwitch !== false) {
          const probe = await probeModel({ model: switchCfg.altModel });
          if (!probe.ok) {
            altUnavailable = { reason: probe.reason, cached: probe.cached };
            log.warn(`[persona] ${chatKey} 第二人设不可用（${probe.reason}${probe.cached ? '，缓存' : ''}），本轮不切换`);
            // 已经在值班却已经不可用：当场交还，本轮按默认人设回（否则这一轮还会照旧用他）
            if (onDutyAlt) {
              this.#handBackUnavailablePersona({ chatKey, switchCfg, cfg, reason: probe.reason });
            }
            break;
          }
        }
        const result = activateChatProfile(chatKey, want === 'alt' ? 'alt' : 'home', Date.now(), switchCfg);
        if (result.changed) log.info(`[persona] ${chatKey} 切换`);
        break;
      }
    }
    const chatProfile = resolveChatProfile(chatKey, Date.now(), switchCfg);
    const altActive = chatProfile.profile === 'alt';
    // 人设换了，群名片也跟着换（Claude ⇄ Gemi本咪）：群友只认群名片。
    // 这里刻意不 await —— 改名片要排队、限速、抖动 300~900ms，不该拖慢这一轮的回复。
    void this.#syncPersonaGroupCard(chatKey, { altActive, switchCfg, cfg });
    // 头像同理，但它是账号级的：按"全局有没有会话在值班"跟随，配了图片才真正执行
    void this.#syncPersonaAvatar(switchCfg);
    const activePersona = altActive
      ? {
        ...cfg.persona,
        roleText: switchCfg.altRoleText,
        customRules: switchCfg.altCustomRules,
        behaviorProfile: switchCfg.altBehaviorProfile,
        botName: cfg.altPersona?.botName || switchCfg.altName || cfg.persona.botName,
        selfNickname: cfg.altPersona?.selfNickname || ''
      }
      : cfg.persona;
    const activeModel = altActive && switchCfg.altModel ? switchCfg.altModel : cfg.api.model;
    const hasPendingReminders = Boolean(this.reminders?.list?.(chatKey)?.length);
    const recentAssistantText = myMessages.length ? String(myMessages[myMessages.length - 1]?.text || '') : '';
    const shouldRouteReminderModel = !trpgAction && !privateProactive && !altActive && !reminder
      && cfg.reminders?.enabled !== false
      && cfg.reminders?.useChatModel === false
      && looksLikeReminderRequest(triggerEntries, { hasPendingReminders, recentAssistantText });
    const reminderOverride = shouldRouteReminderModel
      ? resolveReminderModelOverride(cfg, currentProviders())
      : null;
    if (shouldRouteReminderModel && !reminderOverride) {
      log.warn(`[reminder] ${chatKey} 命中定时提醒意图，但专用模型未配置完整，本轮沿用默认聊天模型`);
    }
    let useReminderOverride = Boolean(reminderOverride);
    const routedModel = useReminderOverride ? reminderOverride.model : activeModel;
    const routedProvider = useReminderOverride ? reminderOverride.providerId : String(cfg.api.provider || '');
    const routedBaseUrl = useReminderOverride ? reminderOverride.baseUrl : String(cfg.api.baseUrl || '');
    if (useReminderOverride) {
      log.info(`[reminder] ${chatKey} 命中定时提醒意图，本轮切换专用模型 ${reminderOverride.model}`);
    }
    const systemPrompt = buildSystemPrompt({
      persona: activePersona,
      // 与【此刻状态】用同一个名字（群名片优先），否则同一次请求里会出现两个"你在群里的名字"
      selfNickname,
      // 进行中的游戏：只注入公开摘要（不含词与身份）
      gameContext: this.getGames?.()?.summaryFor(chatKey) || '',
      identityPilotAvailable: identityAvailable,
      friendProposalAvailable,
      stickerEntries,
      trpgNarrator,
      privateProactive
    });
    const promptPrefixHash = crypto.createHash('sha256')
      .update(String(routedProvider || ''))
      .update('\0')
      .update(String(routedBaseUrl || ''))
      .update('\0')
      .update(String(routedModel || ''))
      .update('\0')
      .update(systemPrompt)
      .update('\0')
      .update(JSON.stringify(openAiTools))
      .update(recallPolicyKey(cfg))
      .digest('hex');

    let priorProviderMessages = [];
    if (conversationCfg.mode === 'lifecycle' && thread?.mode === 'lifecycle'
      && ['active', 'listening'].includes(thread.state)) {
      if (thread.promptHash && thread.promptHash !== promptPrefixHash) {
        this.store.closeConversationThread?.(chatKey, 'prompt-prefix-changed');
        thread = null;
      } else if (thread.promptTokens >= Math.min(
        500000,
        Math.max(5000, Number(conversationCfg.lifecycleRolloverInputTokens) || 32000)
      )) {
        const previousThreadId = thread.threadId;
        const previousPromptTokens = thread.promptTokens;
        this.store.armLifecycleRollover?.(
          chatKey,
          'input-token-budget',
          conversationCfg.rolloverArmedMs
        );
        thread = this.store.getConversationThread?.(chatKey);
        session.contextRollover = {
          reason: 'input-token-budget',
          previousThreadId,
          promptTokens: previousPromptTokens,
          threshold: Number(conversationCfg.lifecycleRolloverInputTokens) || 32000
        };
      } else {
        priorProviderMessages = this.store.getThreadTurns?.(thread.threadId) || [];
      }
    }
    const threadCheckpoint = conversationCfg.mode === 'lifecycle' && thread
      ? this.store.latestThreadCheckpoint?.(chatKey)
      : null;
    const lifecycleContinuation = priorProviderMessages.length > 0;
    // Keys are committed in the same transaction as the actual provider transcript.
    const priorRecallKeys = lifecycleContinuation && Array.isArray(threadCheckpoint?.state?.recallKeys)
      ? threadCheckpoint.state.recallKeys : [];
    session.priorRecallKeys = priorRecallKeys;

    let recallText;
    if (!trpgNarrator && recallAvailable(cfg, chatKey)) {
      try {
        recallText = await recallConversationsAsync({
          chatKey,
          triggerEntries,
          store: this.store,
          session,
          priorRecallKeys,
          signal: this.controllers.get(chatKey)?.signal
        }, {}, cfg);
      } catch {
        // Fallback handled inside recallConversationsAsync
      }
    }

    // 记忆实例按本会话的人设档选：第二人设只读自己的库（提示词注入 + 交接注入都在这里定下来）。
    const memory = this.#memoryFor(chatKey, chatProfile.profile);

    // 首轮带完整上下文；生命周期后续轮只附加增量，旧消息保持字节级稳定以命中 DeepSeek 前缀缓存。
    const userPrompt = buildUserPrompt({
      chatKey, kind, chatId, chatName,
      priorRecallKeys,
      recallText,
      triggerEntries,
      store: this.store,
      memory,
      stickerEntries,
      slangContext,
      incidentContext,
      selfNickname,
      // 点名标签的文本兜底要用它认「@QQ号」与 CQ 码形态（存档里的 mentionsSelf 才是主判据）。
      // 取值与上面的档位判定保持一致，否则两处会对同一条消息给出不同判断。
      selfId: cfg.onebot?.selfId || this.onebot.selfId || '',
      // 刚切到第二人设时提醒模型"上面的历史是另一个人设说的"（复用 persona-switch 的 since，
      // 不另造时间戳）；默认人设下恒为 0，提示词与升级前逐字一致。
      personaSwitchedAt: altActive ? chatProfile.since : 0,
      selfLastMessageAt,
      lastMessageAt,
      recentCount,
      runSeq: seq,
      moreUnreadDuringRun: this.store.unreadCount(chatKey) > 0,
      proactive,
      manual,
      reminder,
      wakeNote,
      contextLimit,
      tierInfo,
      thread,
      threadCheckpoint,
      conversationMode: conversationCfg.mode,
      lifecycleContinuation,
      session,
      trpgNarrator
    }) + (trpgAction ? trpg.prompt(chatKey, triggerEntries) : '')
      + (altUnavailable ? personaUnavailableNote(switchCfg, altUnavailable) : '');

    session.systemPrompt = systemPrompt;
    session.userPrompt = userPrompt;
    session.promptChars = systemPrompt.length + userPrompt.length
      + JSON.stringify(priorProviderMessages).length;
    session.model = routedModel;
    session.chatProfile = chatProfile.profile;
    session.conversationMode = conversationCfg.mode;
    session.lifecycleContinuation = lifecycleContinuation;
    session.threadId = thread?.threadId || null;
    // 记录本次调用走的是哪个渠道（A6API / openrouter / 本地中转…）。
    // 同名模型在不同渠道是不同商品，用量与价格要分开统计。
    session.vendor = useReminderOverride
      ? (vendorOfBaseUrl(cfg, routedBaseUrl) || vendorOfConfig(cfg))
      : vendorOfConfig(cfg);
    if (useReminderOverride) session.reminderModelRouted = true;
    session.chatName = chatName;
    // 记录本次读了多长的上下文（排查提示词长度时很有用）
    if (tierInfo) {
      session.contextTier = tierInfo.tier;
      session.contextLimit = tierInfo.count;
      session.contextReason = tierInfo.reason || '';
    }
    this.sessions.update(session.id);
    this.emit('session-update', session.id);

    const wakeLead = wakeNote
      ? (String(wakeNote).startsWith('【系统提醒】')
        ? safeSlice(String(wakeNote), 300)
        : `这是你自己之前安排的：${safeSlice(String(wakeNote), 300)}。现在时间到了，看看当前情况决定要不要说话。`)
      : '（主动机会）群里已经安静了一会儿。';
    const selfWakeOn = cfg.proactive?.selfWakeEnabled !== false;
    // 600 而不是 200：定时提醒合并派发时 note 可能有多条（单条正文上限 200），
    // 这里截到 200 会把第二条整体截掉，而它们已经被 markFired（2026-09-29 审查 P2）
    const pacedLead = (wakeNote ? `你之前给自己留过话：${safeSlice(String(wakeNote), 600)}\n` : '')
      + '这些消息是攒着等你按自己的节奏来看的。决定要不要说话、说什么；不想接就安静结束'
      + (selfWakeOn
        ? '，并用 schedule_wake 给自己安排下一次醒来的时间（比如几分钟后、或二三十分钟后）。'
        : '。（自安排唤醒已关闭，不用安排下次唤醒，系统会按配置的节奏再唤醒你。）');
    const wakeTail = String(wakeNote).startsWith('【系统提醒】')
      ? '就按上面那条提醒处理：想补就补一句很短的，补完就放下；不想补就安静结束。'
      : '你可以主动抛一个自然的话题（像随口说的，不要像播报），也可以判断没必要说话就安静结束。';
    const currentUserMessage = {
      role: 'user',
      content: reminder
        ? userPrompt
        : (proactive && !manual
          ? `${userPrompt}\n\n【本次唤醒】${wakeLead}${wakeTail}`
          : (paced ? `${userPrompt}\n\n【本次唤醒】${pacedLead}` : userPrompt))
    };
    const messages = [
      { role: 'system', content: systemPrompt },
      ...structuredClone(priorProviderMessages),
      currentUserMessage
    ];
    const transcriptStart = 1 + priorProviderMessages.length;
    session.injectedMessages = modelMessagesForAudit(priorProviderMessages);
    session.injectedMessageChars = JSON.stringify(priorProviderMessages).length;
    session.inputTools = structuredClone(openAiTools);
    session.inputRequestOptions = {
      toolChoice: 'auto',
      temperature: cfg.api.temperature ?? 0.8
    };

    session.promptLayout = lifecycleContinuation
      ? 'deepseek-lifecycle-append-v1'
      : 'stable-prefix-v2';
    session.promptPrefixHash = promptPrefixHash;

    const ctx = {
      chatKey, kind, chatId,
      priorRecallKeys,
      recallPolicyKey: recallPolicyKey(cfg),
      triggerEntries,
      selfId: this.onebot.selfId,
      selfNickname,
      botName: cfg.persona.botName,
      behaviorProfile: trpgNarrator ? 'grounded' : cfg.persona.behaviorProfile || 'legacy',
      onebot: this.onebot,
      store: this.store,
      memory,
      identityPilot,
      stickers: this.stickers,
      sender: this.sender,
      session,
      signal,
      emit: (type, payload) => this.emit(type, payload),
      // 让模型能给自己安排一次稍后的主动发言
      scheduleWake: (delayMs, note) => this.scheduleInitiativeWake(chatKey, delayMs, note),
      // 定时提醒（remind 工具）：持久化的"给别人的承诺"，到点走主动唤醒
      reminders: this.reminders,
      // 群游戏（group_game 工具）：进行中的局由管理器负责推进与判定
      games: this.getGames?.() || null,
      trpg
    };

    // 省 Token 模式：轮数与单次运行预算夹上限（关闭时与升级前逐字一致）
    const runLimits = effectiveRunLimits(cfg);
    const maxRounds = runLimits.maxRounds;
    let finish = false;
    let completed = false;
    let replyRepairAttempted = false;
    let replyRepairPending = false;
    let replyRepairTranscriptStart = -1;
    let webSearchCount = 0;
    let stickToFallback = false;
    session.activity = '';
    session.webSearchCount = 0;
    const markActivity = (activity) => {
      session.activity = String(activity ?? '');
      this.sessions.update(session.id);
      this.emit('session-update', session.id);
    };
    for (let round = 0; round < maxRounds + Number(replyRepairAttempted) && !finish; round++) {
      signal.throwIfAborted();
      if (this.aborted || !canRun(chatKey)) throw new Error('Run cancelled');
      const correctionRound = replyRepairPending;
      const roundToolDefs = correctionRound
        ? toolDefs.filter((definition) => definition.name === 'send_message')
        : toolDefs;
      const roundTools = correctionRound ? toOpenAiTools(roundToolDefs) : openAiTools;
      replyRepairPending = false;
      const maxRunTokens = runLimits.maxRunTokens;
      const requestPayloadChars = JSON.stringify({
        messages,
        tools: roundTools
      }).length;
      const previousCall = session.callUsage?.at(-1);
      const estimate = estimateNextPromptTokens({
        messages,
        tools: roundTools,
        previousPromptTokens: Number(previousCall?.promptTokens) || 0,
        previousEstimateChars: Number(session.inputEstimateChars) || 0,
        previousImageCount: Number(session.inputImageCount) || 0
      });
      const {
        estimatedPromptTokens,
        estimateChars: requestEstimateChars,
        imageCount: requestImageCount,
        auditMessages: requestAuditMessages
      } = estimate;
      const outputReserveTokens = 2048;
      // 预算检查要放过第一轮：估算只是"字符数折算"的粗估，一个繁忙会话的
      // 已读历史 + 触发批就能把估算顶到预算线以上 —— 若在 round 0 就 break，
      // 这批消息会被 ack 掉、一次模型都没调、也不会重试（用户永远等不到回复）。
      if (round > 0 && session.usage.totalTokens + estimatedPromptTokens + outputReserveTokens > maxRunTokens) {
        session.budgetStopped = true;
        session.budgetStopReason = 'next-call-budget';
        session.estimatedNextPromptTokens = estimatedPromptTokens;
        session.finishReason ||= session.sent.length
          ? '已发送内容，因本轮 Token 预算不足安全结束'
          : '本轮 Token 预算不足，已安全结束';
        completed = true;
        break;
      }
      session.inputRound = round + 1;
      session.inputPayloadChars = requestPayloadChars;
      session.inputEstimateChars = requestEstimateChars;
      session.inputImageCount = requestImageCount;
      session.tokenEstimator = 'audit-chars-plus-image-reserve-v2';
      session.inputHasOmittedImages = hasInlineImage(messages);
      session.inputMessages = requestAuditMessages;
      markActivity('正在思考…');
      // 网络抖动/5xx/429 会自动重试（同一轮请求，messages 不变，幂等不重复发言）
      let response;
      try {
        response = await chatCompletionWithRetry({
          messages,
          tools: roundTools,
          signal,
          deadlineAt,
          cacheKey: `qq-agent:${promptPrefixHash.slice(0, 32)}`,
          purpose: 'chat',
          model: useReminderOverride ? '' : (stickToFallback ? '' : activeModel),
          overrides: useReminderOverride ? reminderOverride : null,
          useFallback: useReminderOverride ? false : stickToFallback,
          // 第二人设值班时不许兜底：宁可这一轮交还默认人设重答，
          // 也不要"Claude 的词配别家的脑子"。
          noFallback: altActive
        });
      } catch (error) {
        if (useReminderOverride && !signal.aborted) {
          log.warn(`[reminder] ${chatKey} 专用模型 ${reminderOverride.model} 调用失败，回落到默认聊天模型：${error?.message ?? error}`);
          useReminderOverride = false;
          session.reminderModelFallback = true;
          session.model = activeModel;
          session.vendor = vendorOfConfig(cfg);
          const fallbackMessages = stripVendorToolCallExtras(messages);
          response = await chatCompletionWithRetry({
            messages: fallbackMessages,
            tools: roundTools,
            signal,
            deadlineAt,
            cacheKey: `qq-agent:${promptPrefixHash.slice(0, 32)}`,
            purpose: 'chat',
            model: stickToFallback ? '' : activeModel,
            useFallback: stickToFallback,
            noFallback: altActive
          });
        } else {
          // 站岗中途额度/鉴权挂了：临时交还默认人设（哈基米顶上），本批消息回队列重答。
          const reason = classifyUnavailable(error);
          if (altActive && this.#handBackUnavailablePersona({ chatKey, switchCfg, cfg, reason })) {
            const handoff = new Error(`第二人设不可用，已临时交还默认人设：${error?.message ?? error}`);
            handoff.code = 'PERSONA_HANDED_BACK';
            throw handoff;
          }
          throw error;
        }
      }
      signal.throwIfAborted();
      if (response.viaFallback && !altActive) stickToFallback = true;
      session.model = response.model || session.model;
      // 2026-10-06 复审 P3：兜底模型接管且端点真的换了渠道时，成本要记到实际渠道名下
      //（model-prices 的约定就是"会话用它自己记录的 vendor"）—— 否则渠道价/渠道价目表
      // 会按主渠道单价给兜底模型计价，而渠道价目表可自动注入，错价路径生产可达。
      if (response.channelChanged && response.originBaseUrl) {
        session.vendor = vendorOfBaseUrl(getConfig(), response.originBaseUrl) || session.vendor;
      }
      addUsage(session.usage, response.usage);
      session.usage.calls += 1;
      const promptTokens = Number(response.usage?.prompt_tokens) || 0;
      const cachedTokens = Number(
        response.usage?.prompt_tokens_details?.cached_tokens
        ?? response.usage?.prompt_cache_hit_tokens
        ?? response.usage?.cached_tokens
      ) || 0;
      session.callUsage ||= [];
      session.callUsage.push({
        round: round + 1,
        promptTokens,
        cachedTokens: Math.min(promptTokens, cachedTokens),
        cacheHitRate: promptTokens ? Math.min(1, cachedTokens / promptTokens) : 0,
        completionTokens: Number(response.usage?.completion_tokens) || 0,
        totalTokens: Number(response.usage?.total_tokens) || 0
      });

      const msg = response.message;
      let personaSwitchBack = false;
      const altRawContent = typeof msg.content === 'string' ? msg.content : (msg.content ?? null);
      const altStrippedContent = altRawContent == null ? null : stripSwitchTags(altRawContent);
      if (altStrippedContent?.switchTo) personaSwitchBack = true;
      const finalContent = altStrippedContent ? altStrippedContent.text : altRawContent;
      const reasoningContent = typeof msg.reasoning_content === 'string'
        ? msg.reasoning_content
        : null;
      // 2026-10-06 复审 P2：部分网关/自部署推理服务返回的 tool_calls 形态不规整（缺 id、
      // 非数组、null 项）。缺 id 的 tool 消息下一轮会被多数 OpenAI 兼容端点整请求 400 拒掉，
      // isRetryableError 判 false → 批次转人工、被 @ 的消息当场无人回。与 inline 路径自造
      // inline_${round}_${i} 同口径：进 messages 前先归一化 —— 补 id、补 type、参数字符串化
      //（id 要同步落在 providerAssistant.tool_calls 上，保证 assistant/tool 配对一致）。
      const normalizedToolCalls = (Array.isArray(msg.tool_calls) ? msg.tool_calls : [])
        .filter((c) => c && typeof c === 'object')
        .map((c, i) => ({
          ...c,
          id: c.id || `toolcall_${round}_${i}`,
          type: c.type || 'function',
          function: {
            name: String(c.function?.name ?? ''),
            arguments: typeof c.function?.arguments === 'string'
              ? c.function.arguments
              : JSON.stringify(c.function?.arguments ?? {})
          }
        }));
      // 双人设：控制标签在发给 QQ 之前剥掉；命中即交还值班权。
      for (const pCall of normalizedToolCalls) {
        if (pCall.function?.name !== 'send_message') continue;
        try {
          const pArgs = JSON.parse(pCall.function.arguments || '{}');
          let pSent = false;
          const pClean = (value) => {
            const pRes = stripSwitchTags(value);
            if (pRes.switchTo) personaSwitchBack = true;
            return pRes.text;
          };
          if (typeof pArgs.messages === 'string') { pArgs.messages = pClean(pArgs.messages); pSent = true; }
          else if (Array.isArray(pArgs.messages)) {
            pArgs.messages = pArgs.messages.map((item) => (typeof item === 'string' ? pClean(item) : item));
            pSent = pArgs.messages.length > 0;
          }
          if (typeof pArgs.text === 'string') { pArgs.text = pClean(pArgs.text); pSent = true; }
          pCall.function.arguments = JSON.stringify(pArgs);
          if (pSent && altActive && !personaSwitchBack) touchAltProfile(chatKey);
        } catch { /* 参数不是合法 JSON 时交给工具自己报错 */ }
      }
      if (personaSwitchBack) {
        // 交还必须 force：冷却只防"来回切着玩"，不该拦住"他下班"
        activateChatProfile(chatKey, 'home', Date.now(), switchCfg, { force: true });
        // 模型自己说要交还：名片当场改回去，不用等这个群里下一条消息
        void this.#syncPersonaGroupCard(chatKey, { altActive: false, switchCfg, cfg });
        void this.#syncPersonaAvatar(switchCfg);
      }
      const finalToolCalls = normalizedToolCalls.length ? normalizedToolCalls : undefined;
      const providerAssistant = {
        role: 'assistant',
        content: finalContent,
        ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
        ...(finalToolCalls ? { tool_calls: finalToolCalls } : {})
      };
      const assistantEntry = {
        ...providerAssistant,
        raw: response.raw ?? null
      };
      messages.push(providerAssistant);
      session.messages.push(structuredClone(assistantEntry));
      session.rounds = round + 1;
      markActivity('');

      let toolCalls = normalizedToolCalls;
      // 兼容：少数模型把工具调用写成文本而不是原生 tool_calls。解析成功后需要把
      // 该 assistant 消息改成 tool_calls 形态回填 messages，并追加真正的 tool 结果。
      const rawContent = typeof msg.content === 'string' ? msg.content : '';
      let inlineCalls = [];
      if (!toolCalls.length && rawContent) {
        inlineCalls = parseInlineToolCalls(rawContent);
      }
      if (inlineCalls.length) {
        toolCalls = inlineCalls.map((c, i) => ({
          id: `inline_${round}_${i}`,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) }
        }));
        // 替换最后一条 assistant 消息：文本清空、附加 tool_calls，避免后续请求报错
        const last = messages[messages.length - 1];
        if (last?.role === 'assistant') {
          last.content = null;
          last.tool_calls = toolCalls;
        }
        const live2 = this.sessions.current.get(session.id);
        const uiLast = live2?.messages?.[live2.messages.length - 1];
        if (uiLast?.role === 'assistant') {
          uiLast.content = null;
          uiLast.tool_calls = structuredClone(toolCalls);
          uiLast.inlineParsed = true;
        }
        this.sessions.update(session.id);
        this.emit('session-update', session.id);
      }
      if (!toolCalls.length) {
        // 明确找机器人说话，或「全部响应」群聊里，部分模型会写出回复文本
        // 却忘记调用发送工具（无论此前是否调用过看图/网页工具）。只补一次
        // 模型轮次，让它自己决定发送或保持沉默；原文本绝不直接外发。
        // 其他普通群聊仍可直接静默结束。
        const needsReplyRepair = !replyRepairAttempted
          && !proactive && !privateProactive && !manual
          && cfg.conversation?.replyGuardEnabled !== false
          && session.sent.length === 0
          && ['private', 'mention', 'reply', 'all'].includes(session.triggerKind)
          && rawContent.trim().length > 0
          && toolDefs.some((definition) => definition.name === 'send_message');
        if (needsReplyRepair) {
          replyRepairAttempted = true;
          replyRepairPending = true;
          replyRepairTranscriptStart = messages.length - 1;
          session.replyRepairAttempted = true;
          messages.push({
            role: 'user',
            content: '【系统补正】你上一轮只输出了普通文本，QQ 用户看不到。如果你打算回复，请现在调用 send_message 发送面向用户的内容；如果决定保持沉默，请调用 finish。不要再次只输出普通文本，也不要汇报操作结果。'
          });
          this.sessions.update(session.id);
          this.emit('session-update', session.id);
          continue;
        }
        if (replyRepairAttempted && !session.sent.length) {
          session.finishReason ||= '模型补正后仍未调用发送工具，未向 QQ 发送消息';
          log.warn(`[orchestrator] ${chatKey} 模型补正后仍未调用发送工具: session=${session.id}`);
        }
        // 没有工具调用 = 模型结束思考（文本不会发给 QQ）
        completed = true;
        break;
      }

      const toolResults = [];
      const imageUserMessages = [];
      // 流式响应结束后，把 assistant 条目的 tool_calls 也同步到会话消息流（一次）
      const liveTool = this.sessions.current.get(session.id);
      const lastAssistantUi = liveTool?.messages?.[liveTool.messages.length - 1];
      if (lastAssistantUi?.role === 'assistant' && Array.isArray(toolCalls) && toolCalls.length) {
        if (!lastAssistantUi.tool_calls) lastAssistantUi.tool_calls = structuredClone(toolCalls);
      }
      for (const call of toolCalls) {
        signal.throwIfAborted();
        if (!canRun(chatKey)) throw new Error('Run cancelled');
        const name = call?.function?.name ?? '';
        const argsRaw = call?.function?.arguments ?? '{}';
        if (!correctionRound && (name === 'web_search' || name === 'web_fetch')) webSearchCount += 1;
        session.webSearchCount = webSearchCount;
        markActivity(`正在调用 ${name}…`);
        const beforeSend = session.sent.length;
        const result = await executeTool(roundToolDefs, ctx, name, argsRaw);
        if (correctionRound && name === 'send_message' && session.sent.length === beforeSend
          && /禁言|限频|频率|太快|muted|rate.?limit/i.test(String(result?.content || ''))) {
          session.replyRepairSendBlocked = true;
        }
        if (
          result.isError
          && result.incidentCaptured !== true
          && result.reportIncident !== false
        ) {
          // 工具报错也写一行 journal（Issue #17 反馈：只进控制台异常面板、journal 里查不到，
          // 排查时容易漏）。同一判定口径：reportIncident:false 的工具照旧不刷。
          // 脱敏走 incident-pilot 同款规则——错误串里可能带上 URL 查询串里的 access_token。
          const toolErrText = String(result.content || '工具执行失败');
          log.warn(`[tool] ${name} 出错：${redactText(toolErrText.replace(/\s+/g, ' '), 160)}`);
          this.getIncidentPilot()?.capture(new Error(toolErrText), {
            source: `tool:${name}`,
            category: 'tool',
            severity: isBillingOrAuthFailure(toolErrText) ? 'error' : 'warning',
            chatKey,
            sessionId: session.id,
            details: { tool: name }
          });
        }
        // 工具结果：文本走 tool 消息；图片（parts 数组）不能塞进 tool 消息——
        // 很多 OpenAI 兼容端点不接受。做法：tool 消息只带文本，图片随后以 user 消息补发
        // （[{type:'text'},{type:'image_url'}]），这是兼容面最广的视觉输入方式。
        let contentStr = '';
        let images = [];
        if (Array.isArray(result.content)) {
          contentStr = result.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
          images = result.content.filter((p) => p.type === 'image_url');
        } else {
          contentStr = String(result.content);
        }
        toolResults.push({ role: 'tool', tool_call_id: call.id, name, content: contentStr, isError: !!result.isError });
        session.messages.push({
          toolCall: {
            name,
            args: result.parsedArgs ?? safeParse(argsRaw),
            result: safeSlice(contentStr, 2000),
            isError: !!result.isError,
            ...(result.errorCode ? { errorCode: result.errorCode } : {}),
            ...(result.argumentsRepaired ? { argumentsRepaired: true } : {})
          }
        });
        if (images.length) {
          imageUserMessages.push({
            role: 'user',
            content: [
              { type: 'text', text: `[系统：以下是工具 ${name} 返回的 ${images.length} 张图片，请直接"看图"回应]` },
              ...images
            ]
          });
          session.messages.push({ toolImages: { tool: name, count: images.length } });
        }
        this.sessions.update(session.id);
        this.emit('session-update', session.id);
        if (this.store.hasUncertainEffects(session.leaseId)) {
          throw new Error('Delivery uncertain; batch held for operator review');
        }
        if (name === 'finish' && !result.isError) finish = true;
      }
      messages.push(...toolResults.map(({ role, tool_call_id, name, content }) => ({ role, tool_call_id, content, name })));
      // 图片消息跟随在全部 tool 结果之后（OpenAI 校验要求每个 tool_call 都有对应 tool 消息）
      messages.push(...imageUserMessages);
      // 补正轮只准发送，并且到此结束；不再恢复完整工具表开新轮，避免重复执行外部操作。
      if (correctionRound) {
        completed = true;
        break;
      }
      // 给 UI 的简化消息流（跳过纯 tool 结果的重复展示）
    }

    signal.throwIfAborted();
    await this.#ensureDirectedReply({
      session, messages, ctx, toolDefs, kind, triggerEntries, proactive, privateProactive,
      manual, signal, runLimits, replyRepairAttempted, roundsExhausted: !finish && !completed,
      stickToFallback, reminderOverride: useReminderOverride ? reminderOverride : null, deadlineAt
    });
    // 轮次用尽是"干不完活"的护栏，不是"需要人工核对"的故障：与 token 预算同口径，
    // 当作本轮正常收尾（已经说的话照常发出、消息正常 ack），并在会话里标注原因。
    // 不能标成可重试去重跑整轮：一条跑满 maxRounds 的会话重跑同样会跑满，成本放大且无解。
    if (!finish && !completed) {
      completed = true;
      session.roundBudgetStopped = true;
      session.finishReason ||= session.sent.length
        ? '已发送内容，因本轮模型轮数用尽安全结束'
        : '本轮模型轮数用尽，已安全结束';
    }
    const providerTranscriptDelta = conversationCfg.mode === 'lifecycle'
      ? structuredClone(messages.slice(transcriptStart).filter((_, i) => {
        const absoluteIndex = transcriptStart + i;
        return absoluteIndex !== replyRepairTranscriptStart
          && absoluteIndex !== replyRepairTranscriptStart + 1;
      }))
      : [];
    // 普通 assistant 文本不会发到 QQ，它只是本次运行的内部输出。下一生命周期轮次
    // 不应把它伪装成机器人曾经说过的话；移除后仍能完整命中上一请求的输入边界。
    const tail = providerTranscriptDelta.at(-1);
    const terminalReasoning = tail?.role === 'assistant' && !tail.tool_calls?.length
      ? tail.reasoning_content
      : '';
    if (tail?.role === 'assistant' && !tail.tool_calls?.length) providerTranscriptDelta.pop();
    providerTranscriptDelta.push({
      role: 'assistant',
      content: session.sent.length
        ? lastSentText(session)
        : '（本轮未向 QQ 发送消息）',
      ...(terminalReasoning ? { reasoning_content: terminalReasoning } : {})
    });
    const containsInlineImage = hasInlineImage(providerTranscriptDelta);
    const rolloverReason = containsInlineImage
      ? 'multimodal-context'
      : (stickToFallback
        ? 'fallback-model'
        : (session.reminderModelRouted || session.reminderModelFallback ? 'reminder-model-route' : ''));
    return {
      providerTranscriptDelta: rolloverReason ? [] : providerTranscriptDelta,
      forceThreadRollover: rolloverReason
    };
  }

  /**
   * 取群名（公开版）。复用 #chatName 的缓存，供 HTTP 接口给 UI 显示用。
   * 与私有版的区别：这个不会因异常抛错，拿不到就返回空串（UI 自行退回显示群号）。
   */
  async getChatName(groupId) {
    try {
      return (await this.#chatName(groupId)) || '';
    } catch {
      return '';
    }
  }

  async #chatName(groupId) {
    if (this.chatNameCache.has(groupId)) return this.chatNameCache.get(groupId);
    try {
      const info = await this.onebot.getGroupInfo(groupId);
      if (info?.group_name) {
        this.chatNameCache.set(groupId, String(info.group_name));
        return String(info.group_name);
      }
    } catch { /* 拿不到就用群号 */ }
    return '';
  }

  // ── 主动开话题 ─────────────────────────────────────────────────────────

  // ── 模型自主安排的稍后发言 ──────────────────────────────────────────────
  // 与 proactive 定时器不同：这是模型自己决定"过一会儿再来看看"，
  // 到点后按主动机会唤醒，并把模型当时留下的想法一起注入。
  startScheduledWakeTicker() {
    if (this.scheduledWakeTicker) return;
    scheduleTaskObservation(this, 'scheduled-wakes', Date.now() + 30000);
    this.scheduledWakeTicker = setInterval(() => {
      scheduleTaskObservation(this, 'scheduled-wakes', Date.now() + 30000);
      // 不空吞：这条链路会碰 sqlite（SQLITE_BUSY/库锁）——静默抛每 30 秒一次，运维从日志里
      // 看不出"机器人不说话了"和"本来就没到点"的区别（2026-10-03 全量审查）。
      try { observeTask(this, 'scheduled-wakes', () => this.fireDueScheduledWakes()); }
      catch (error) { log.error('[wake] 自安排唤醒调度出错（不影响下一轮）:', error?.message ?? error); }
    }, 30000);
    if (this.scheduledWakeTicker.unref) this.scheduledWakeTicker.unref();
  }

  stopScheduledWakeTicker() {
    clearInterval(this.scheduledWakeTicker);
    this.scheduledWakeTicker = null;
    for (const item of this.scheduledWakes.values()) clearTimeout(item.timer);
    this.scheduledWakes.clear();
  }

  fireDueScheduledWakes() {
    const now = Date.now();
    const cfgNow = getConfig();
    for (const [chatKey, item] of [...this.scheduledWakes.entries()]) {
      if (!item || item.at > now) continue;
      const kind = item.kind || (item.paced ? 'paced' : 'selfWake');
      // 开关关掉后，已经排上队的主动开口一并作废（不然关了开关旧的安排还会冒出来一次）
      const blocked = (kind === 'followUp' && cfgNow.proactive?.followUpEnabled === false)
        || (kind === 'selfWake' && cfgNow.proactive?.selfWakeEnabled === false);
      this.scheduledWakes.delete(chatKey);
      if (item.timer) clearTimeout(item.timer);
      if (blocked) {
        log.info(`[wake] ${chatKey} 跳过：${kind === 'followUp' ? '补话' : '自安排唤醒'}开关已关闭，这次安排作废`);
        continue;
      }
      // 系统提醒的补话：等待期间有人说话了（正常流程已经在处理），这次就不必再唤一次
      if (String(item.note || '').startsWith('【系统提醒】') && this.store.unreadCount(chatKey) > 0) continue;
      if (!item.paced) {
        const window = proactiveWindowState(cfgNow.proactive?.activeHours, now);
        if (!window.active) {
          // 静默时段不主动开口：顺延到下一个活跃窗口
          this.scheduleInitiativeWake(chatKey, Math.max(60000, window.nextActiveAt - now + 1000), item.note, { kind });
          continue;
        }
      }
      // 到点但会话现在接不了这次唤醒（在跑 / 被阻塞 / 并发满 / 没配模型）：#wake 在这些分支上是
      // **静默 return**，而上面已经把安排删掉了 —— 模型给自己留的那句"我过会儿回来看"就永久消失
      // （与定时提醒同一类静默丢失，2026-09-29 审查）。顺延一轮再试，而不是丢掉。
      // paced 不在此列：它每次运行结束都会由 #ensurePacedWake 重新排，不需要这里兜。
      // 不走 scheduleInitiativeWake 重排：那个函数按默认 noteLimit(200) 截断留言，这里原样保留。
      if (!item.paced && this.#wakeBlockedNow(chatKey, cfgNow)) {
        const timer = setTimeout(() => { try { this.fireDueScheduledWakes(); } catch { /* 忽略 */ } }, WAKE_RETRY_MS + 50);
        if (timer.unref) timer.unref();
        this.scheduledWakes.set(chatKey, { ...item, at: Date.now() + WAKE_RETRY_MS, timer });
        continue;
      }
      this.wake(chatKey, item.paced
        ? { manual: true, paced: true, wakeNote: item.note }
        : { proactive: true, wakeNote: item.note })
        .catch((error) => log.error('[orchestrator] 自主唤醒出错:', error));
    }
  }

  /**
   * 这一轮 #wake 会不会因为"接不了"而静默丢弃（在跑 / 被暂停 / 被阻塞 / 并发满 / 没配模型）。
   * 主动派发（提醒、自安排唤醒）都必须在**派发前**问一次，否则会先标记完成/先删安排、
   * 再被 #wake 静默吞掉（2026-09-29 审查：同一模式在两处各犯过一次）。
   */
  #wakeBlockedNow(chatKey, cfg = getConfig()) {
    if (this.aborted || this.paused) return true;
    if (this.runningChats.has(chatKey)) return true;
    if (!this.#chatRuntimeDecision(chatKey).allowed) return true;
    if (!String(cfg.api?.model || '').trim()) return true;
    return this.runningChats.size >= Math.max(1, Number(cfg.maxConcurrentRuns) || 2);
  }

  /** 安排一次稍后的主动发言（模型调用 schedule_wake / 补话 / 自主节奏唤醒共用）。 */
  scheduleInitiativeWake(chatKey, delayMs, note = '', { paced = false, kind = '', noteLimit = 200 } = {}) {
    const minMs = 60 * 1000;
    const maxMs = 4 * 60 * 60 * 1000;
    const wait = Math.max(minMs, Math.min(Number(delayMs) || minMs, maxMs));
    const at = Date.now() + wait;
    const prev = this.scheduledWakes.get(chatKey);
    if (prev?.timer) clearTimeout(prev.timer);
    const timer = setTimeout(() => { try { this.fireDueScheduledWakes(); } catch { /* 忽略 */ } }, wait + 50);
    if (timer.unref) timer.unref();
    // kind 只用于派发时按开关作废（followUp=补话 / selfWake=模型自安排 / paced=自主节奏），不进提示词
    const label = kind || (paced ? 'paced' : 'selfWake');
    this.scheduledWakes.set(chatKey, { at, note: safeSlice(String(note || ''), noteLimit), timer, paced, kind: label });
    return at;
  }

  /** 定时提醒循环：到期 → 用主动唤醒让模型把提醒说出来（重启后由落盘数据继续）。 */
  startReminderLoop() {
    if (this.reminderTimer) return;
    const tick = () => {
      scheduleTaskObservation(this, 'reminders', Date.now() + 30000);
      try { observeTask(this, 'reminders', () => this.fireDueReminders()); } catch (error) { log.error('[reminder] 派发出错（不影响下一轮）:', error?.message ?? error); }
    };
    tick();
    this.reminderTimer = setInterval(tick, 30000);
    if (this.reminderTimer.unref) this.reminderTimer.unref();
  }

  stopReminderLoop() {
    if (this.reminderTimer) clearInterval(this.reminderTimer);
    this.reminderTimer = null;
  }

  fireDueReminders() {
    if (!this.reminders) return;
    // 控制台开关（设置 → 定时提醒）：关掉后不派发，已存数据保留，重新打开继续用
    if (getConfig().reminders?.enabled === false) return;
    const now = Date.now();
    // 离线太久（迟到 >12 小时）的直接作废：不补发一串"迟到的提醒"
    for (const item of this.reminders.expired(now)) {
      this.reminders.markExpired(item.id, now);
      log.info(`[reminder] 过期作废（迟到超过 12 小时）：${item.chatKey} ${String(item.text).slice(0, 30)}`);
    }
    // 同一会话多条同时到期：**合并成一条 note 只排一次唤醒** —— scheduledWakes 每会话单槽，
    // 逐条排会互相覆盖：先排的被顶掉，却已经标记 fired，内容就永久丢了（2026-09-28 审查 P2）。
    const byChat = new Map();
    for (const item of this.reminders.due(now)) {
      if (this.aborted || !canRun(item.chatKey)) continue;
      if (!byChat.has(item.chatKey)) byChat.set(item.chatKey, []);
      byChat.get(item.chatKey).push(item);
    }
    for (const [chatKey, items] of byChat) {
      const first = items[0];
      const late = now - first.at;
      const at = new Date(first.at).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, hour: '2-digit', minute: '2-digit' });
      // 一次只合并"能完整写进 note"的条目：note 在 #wake 里被 safeSlice(…, 600) 截断，
      // 而下面会对合并进来的每一条 markFired。无限合并（单条正文 200 字 × 每会话最多 10 条）
      // 会让第 4 条起的内容被截掉却照样标记已触发 —— 内容永久丢失（2026-09-29 审查 P1）。
      // 第一条无论如何都进（否则会永远卡在同一条上）；放不下的留到下一轮 tick 继续。
      const chosen = [];
      let bodyChars = 0;
      for (const item of items) {
        const cost = String(item.text || '').length + 4;
        if (chosen.length && bodyChars + cost > REMINDER_NOTE_BODY_MAX) break;
        chosen.push(item);
        bodyChars += cost;
      }
      // 不再自称（createdBy 是机器人自己的名字，写成"小鲸鱼之前让你…"很怪）
      const body = chosen.length === 1
        ? `之前有人让你在 ${at} 提醒：${chosen[0].text}`
        : `到点了，要提醒的事有 ${chosen.length} 件：${chosen.map((x) => `「${x.text}」`).join('、')}`;
      const note = `【定时提醒】${body}`
        + `${late > 3 * 60000 ? '（已经迟到了一点，顺口说明下）' : ''}。现在自然地把这些说出来（一两句，别说"系统提醒"）。`;
      // **直接唤醒**，不走 scheduledWakes：那是"每会话单槽"，两批提醒只要落在相邻 tick
      // （30 秒一轮）就会互相顶掉——先被顶掉的那批已经标记 fired，内容永久丢失。
      // 2026-09-28 服务器实测：相隔 5 秒的两条提醒，第一条"喝水"从未发出。
      // manual+paced 与原先 paced:true 的派发形态一致：不按概率跳过、也不受活跃时段顺延。
      //
      // 派发前同步预检 #wake 的"静默空转"闸门（会话在跑 / 会话被阻塞 / 并发满 / 无模型，
      // 判据统一在 #wakeBlockedNow 里，与自安排唤醒共用）+ 该会话已有未过期租约：
      // 这些判断在 #wake 里也是同步做的，这里不满足就**本轮不派发、不 markFired**，
      // 留在 due() 里 30 秒后再试 —— 否则提醒被标成已发却永远没人说（2026-09-29 审查 P1）。
      // 最后那条租约闸门对应 #wake 里 claimUnread 取不到租约的静默 return：
      // 硬崩溃（kill -9/OOM）会留下 runs.state='leased' 的残行，recoverExpired 最多 5 秒后回收。
      const budgetDrop = this.#budgetWouldDrop(chatKey);
      const dispatchable = !this.#wakeBlockedNow(chatKey)
        && !this.store.hasLeasedRun(chatKey)
        && !budgetDrop;
      if (!dispatchable) {
        // ⚠️ 只有"预算会丢"这一类才顺延（瞬时的在跑/断线不值得动到点时间）：
        // 上面注释说"明天预算重置后自然补发"，但 reminders 的 expired() 对迟到满
        // 12 小时的条目会静默作废 —— 持续超预算一整天，到点的提醒照样丢。
        // 显式把到点时间顺延 24 小时（作废窗口 12 小时 → 充分错开），
        // deferTo 只改 at、不动 status，作废时钟随新 at 重新起算（2026-10-04 复审 P2）。
        if (budgetDrop) {
          const later = Date.now() + 24 * 60 * 60 * 1000;
          for (const it of chosen) this.reminders.deferTo(it.id, later);
          log.info(`[reminder] 预算超限，${chosen.length} 条顺延 24 小时后补发`);
        }
        continue;
      }
      this.wake(chatKey, { manual: true, paced: true, reminder: true, wakeNote: note })
        .catch((error) => log.error('[reminder] 唤醒出错:', error?.message ?? error));
      for (const it of chosen) this.reminders.markFired(it.id, now);
      const deferred = items.length - chosen.length;
      log.info(`[reminder] 到点派发 ${chosen.length} 条：${chatKey} ${chosen.map((x) => String(x.text).slice(0, 20)).join(' / ')}`
        + (deferred > 0 ? `（另有 ${deferred} 条本轮装不进提示词，30 秒后继续派发）` : ''));
    }
  }

  startProactiveLoop() {
    this.stopProactiveLoop();
    const tick = () => observeTask(this, 'proactive', async () => {
      const cfg = getConfig();
      const nowTick = Date.now();
      const window = proactiveWindowState(cfg.proactive?.activeHours, nowTick);
      // 窗口外：下一次直接排到窗口开始，不白白消耗一个间隔
      const next = window.active
        ? randInt(
          Math.max(60000, Number(cfg.proactive?.checkIntervalMinMs) || 1800000),
          Math.max(120000, Number(cfg.proactive?.checkIntervalMaxMs) || 5400000)
        )
        : Math.max(60000, window.nextActiveAt - nowTick + 1000);
      scheduleTaskObservation(this, 'proactive', nowTick + next);
      this.proactiveTimer = setTimeout(() => { tick().catch(() => {}); }, next);
      if (this.aborted || this.paused || cfg.proactive?.enabled !== true) return;
      if (!window.active) return;
      // 距上次判定不足一个间隔（例如刚重启过）就跳过：重启不额外换来一次开话题的机会
      const minGapMs = Math.max(60000, Number(cfg.proactive?.checkIntervalMinMs) || 1800000);
      if (nowTick - readProactiveLastAttempt() < minGapMs * 0.8) {
        log.info('[proactive] 跳过：距上次判定不足一个间隔');
        return;
      }
      if (this.proactiveSuppressions.size > 0) {
        log.info('[proactive] 跳过：有后台任务在跑');
        return;
      }
      if (this.runningChats.size >= Math.max(1, Number(cfg.maxConcurrentRuns) || 2)) {
        log.info('[proactive] 跳过：并发任务已满');
        return;
      }
      if (this.random() > proactiveProbability(cfg.proactive?.probability)) {
        log.info('[proactive] 跳过：这次摇到了不发言');
        // 摇了不发言也算把这一轮用掉
        writeProactiveLastAttempt(nowTick);
        return;
      }
      // 挑一个"安静且允许"的群
      const candidates = this.#proactiveCandidates(cfg);
      if (!candidates.length) {
        // 群里正热闹、或都在忙：这不算消耗，45 分钟后再看，别白瞎一个间隔
        log.info('[proactive] 跳过：没有安静下来的群，45 分钟后再看');
        clearTimeout(this.proactiveTimer);
        scheduleTaskObservation(this, 'proactive', Date.now() + 45 * 60 * 1000);
        this.proactiveTimer = setTimeout(() => { tick().catch(() => {}); }, 45 * 60 * 1000);
        return;
      }
      // 真要开口了，才把这一轮用掉（本间隔内不再判定）
      writeProactiveLastAttempt(nowTick);
      const chatKey = candidates[Math.floor(this.random() * candidates.length)];
      log.info('[proactive] 主动开话题 → ' + chatKey);
      this.wake(chatKey, { proactive: true }).catch((error) => log.error('[orchestrator] proactive 出错:', error));
    });
    scheduleTaskObservation(this, 'proactive', Date.now() + 15000);
    this.proactiveTimer = setTimeout(() => { tick().catch(() => {}); }, 15000);
  }

  #proactiveCandidates(cfg) {
    const idleMs = Math.max(300000, Number(cfg.proactive?.idleThresholdMs) || 1800000);
    const allowGroups = (cfg.allow?.groups ?? []).map(String);
    const out = [];
    for (const chatKey of this.store.listChats()) {
      const [kind, id] = chatKey.split(':');
      if (kind !== 'group') continue;
      if (!canRun(chatKey)) continue;
      if (allowGroups.length > 0 ? !allowGroups.includes(id) : !cfg.allowAllWhenEmpty) continue;
      const meta = this.store.getChatMeta(chatKey);
      if (meta.unread > 0) continue;
      if (Date.now() - meta.lastTs < idleMs) continue;
      if (this.runningChats.has(chatKey)) continue;
      out.push(chatKey);
    }
    return out;
  }

  // ── 群友印象自动整理 ──
  // 触发条件（二者同时满足）：印象条数超过阈值，且距上次整理超过冷却时间。
  //
  // 阈值原为硬编码 8，实测用户群里 5 位成员各 1 条印象（合计 5），5 > 8 恒 false
  // → 自动整理永远不触发。改为可配置（config.memory.consolidateMinImpressions），
  // 且默认值下调，避免在"人不多、印象还没攒起来"的群里彻底失灵。
  static MEMORY_THRESHOLDS = { memberImpression: 4 };
  static MEMBER_MIN_MESSAGES = 3;         // 整理条件：该群友在聊天记录里至少出现 3 条
  static MEMBER_MIN_IMPRESSIONS = 1;      // 整理条件：至少有 1 条印象（旧数据也可整理）
  // "发现新人"：批量整理时，聊天记录里发言够多但完全没有印象的人，也纳入整理（新建印象）。
  // 否则记忆为空的群点整理会得到"没有可整理的群友"，功能对新群完全无效。
  static DISCOVER_MIN_MESSAGES = 20;      // 至少发过这么多条才值得分析
  static DISCOVER_MAX_MEMBERS = 3;        // 单次最多发现几个人（控制成本）

  #maybeConsolidateMemory(chatKey) {
    try {
      const cfg = getConfig();
      if (!canRun(chatKey)) return;
      if (cfg.memory?.consolidateEnabled === false) return;
      if (this.paused || this.aborted) return;
      if (!cfg.api?.model || !cfg.api?.baseUrl) return;   // 没选模型就不整理
      if (this.consolidating.has(chatKey)) return;
      // 整理哪个库由这个会话当前的人设档决定：第二人设的群印象只从它自己的库里长出来。
      const memory = this.#memoryFor(chatKey);
      const st = memory.consolidationState(chatKey);
      // 阈值可配置：config.memory.consolidateMinImpressions（默认取类常量）
      // 注意：这里原先误写成裸标识符 T，运行时会抛 ReferenceError 导致自动整理彻底失效。
      const minImpressions = Math.max(1,
        Number(cfg.memory?.consolidateMinImpressions) || Orchestrator.MEMORY_THRESHOLDS.memberImpression);
      // 触发条件二选一：
      //   A. 全群印象总数超过阈值
      //   B. 任一成员的印象条数超过上限
      // 只看总数会在"人少"的群里彻底失灵 —— 比如 3 位成员各 1 条，
      // 总数 3 永远够不到阈值，自动整理形同虚设。
      const maxPerMember = Math.max(2, Number(cfg.memory?.maxImpressionsPerMember) || 5);
      if (!shouldAutoConsolidate({
        impressionCount: st.counts?.memberImpression,
        memberCounts: (st.members || []).map((m) => m.count),
        minImpressions,
        maxPerMember
      })) return;
      const minInterval = Math.max(30 * 60 * 1000, Number(cfg.memory?.consolidateMinIntervalMs) || 6 * 60 * 60 * 1000);
      if (Date.now() - (st.lastConsolidatedAt || 0) < minInterval) return;
      this.consolidating.add(chatKey);
      this.consolidateMemoryForChat(chatKey)
        .catch((error) => log.error(`[memory] 整理 ${chatKey} 失败:`, error?.message ?? error))
        .finally(() => this.consolidating.delete(chatKey));
    } catch { /* 整理是锦上添花，绝不影响聊天主流程 */ }
  }

  /**
   * 整理群友印象 —— 唯一入口。
   * 手动按钮、自动整理、针对特定群友，三种用法都走这里，避免逻辑分叉走样。
   *
   * @param {string} chatKey  会话 key
   * @param {object} [opts]
   * @param {string[]} [opts.userIds]  只整理这些人（指定群友时用）；不传 = 按规则筛选全部
   * @param {boolean} [opts.force]     跳过冷却/门槛检查（手动触发时用）
   * @returns {Promise<{ok, note, changed, results, skipped, failed}>}
   *
   * 身份识别（"同一个人"的判定）：
   *   1) 优先用记忆里的 userId（QQ 号）匹配聊天记录 senderId；
   *   2) 匹配不到时，用备注名/记忆名反查 senderName，命中后把 QQ 号回写进记忆；
   *   3) 仍匹配不到但有名字 → 允许整理（历史遗留的"按名字存"条目不能永远排队）；
   *   4) 既无名也无号 → 跳过。
   */
  consolidateMemoryForChat(chatKey, options = {}) {
    return withTimeScope(chatKey, async () => {
      assertTimeAllowed();
      return this.#consolidateMemoryForChat(chatKey, options);
    });
  }

  async #consolidateMemoryForChat(chatKey, { userIds = null, force = false } = {}) {
    const cfg = getConfig();
    if (!cfg.api?.model || !cfg.api?.baseUrl) throw new Error('模型未配置，无法整理记忆');
    // 整个整理过程只认一个库：中途人设变了也不会把一半印象写进另一个库。
    const memory = this.#memoryFor(chatKey);
    const notes = cfg.memberNotes || {};
    const only = Array.isArray(userIds) && userIds.length
      ? new Set(userIds.map((u) => String(u ?? '').trim()).filter(Boolean))
      : null;

    const stats = this.#scanChatActivity(chatKey);
    const existing = memory.members(chatKey);

    // ── 选出要整理的人 ──
    const targets = [];
    const skipped = [];

    // 指定群友但记忆里还没有 → 也要能"新建"印象（这是本功能的关键价值：
    // 聊了 200 条却零印象的人，可以手动让他被分析一次）
    if (only) {
      for (const uid of only) {
        const found = existing.find((m) => String(m.userId || '') === uid);
        if (found) {
          const resolved = this.#resolveIdentity(chatKey, found, stats, notes, memory);
          targets.push({ ...resolved, isNew: false });
          continue;
        }
        // 记忆里没有这个人：用聊天记录里的名字兜底，允许新建
        const name = stats.uidToName.get(uid) || notes[uid] || '';
        if (!name && !stats.memberMsgCount.get(uid)) {
          skipped.push({ userId: uid, name: '', reason: '聊天记录里没有此人发言' });
          continue;
        }
        targets.push({
          userId: uid,
          name: name || `QQ ${uid}`,
          impressions: [],
          isNew: true
        });
      }
    } else {
      // 先整理记忆里已有的人
      const knownUserIds = new Set();
      // 反查之后，同一个人的两条记录（"只有名字的遗留条目" + 本人的记录）会指向同一个 QQ 号：
      // 必须并成一条再送给模型 —— 分开整理的话，后写回的那条会把前一条的并集结果覆盖掉。
      const targetByUid = new Map();
      for (const mem of existing) {
        const resolved = this.#resolveIdentity(chatKey, mem, stats, notes, memory);
        const uid = String(resolved.userId || '');
        if (uid) knownUserIds.add(uid);
        if (this.#shouldSkip(resolved, force)) {
          skipped.push({
            userId: resolved.userId,
            name: resolved.name,
            reason: this.#skipReason(resolved)
          });
          continue;
        }
        const dup = uid ? targetByUid.get(uid) : null;
        if (dup) {
          dup.impressions = mergeImpressionLists(dup.impressions, resolved.impressions);
          if (!dup.name && resolved.name) dup.name = resolved.name;
          continue;
        }
        const target = { ...resolved, isNew: false };
        if (uid) targetByUid.set(uid, target);
        targets.push(target);
      }

      // 再"发现"聊天记录里的活跃群友：他们发言很多却没有任何印象。
      // 没有这一步，记忆为空的群（如刚启用记忆的群）点整理只会得到
      // "没有可整理的群友"，功能形同虚设。
      // 两端都夹：只夹下界的话，手输 9999 会存进配置并让"发现新人"事实上永久失效
      const discoverMin = Math.min(500, Math.max(1,
        Number(cfg.memory?.discoverMinMessages) || Orchestrator.DISCOVER_MIN_MESSAGES));
      const discoverMax = Math.min(20, Math.max(1,
        Number(cfg.memory?.discoverMaxMembers) || Orchestrator.DISCOVER_MAX_MEMBERS));
      const discovered = [...stats.memberMsgCount.entries()]
        .filter(([uid, n]) => n >= discoverMin && !knownUserIds.has(uid))
        .sort((a, b) => b[1] - a[1])
        .slice(0, discoverMax);
      for (const [uid, n] of discovered) {
        targets.push({
          userId: uid,
          name: stats.uidToName.get(uid) || notes[uid] || `QQ ${uid}`,
          impressions: [],
          isNew: true,
          discoveredFrom: n
        });
      }
    }

    const skippedNote = skipped.length
      ? `（跳过 ${skipped.length} 位：${skipped.slice(0, 3).map((s) => `${s.name || s.userId} ${s.reason}`).join('；')}${skipped.length > 3 ? ' 等' : ''}）`
      : '';

    if (!targets.length) {
      // 没对象也要记一次时间戳，否则零印象的会话每次运行都会重扫一遍聊天记录
      try { memory.markConsolidated?.(chatKey); } catch { /* 锦上添花 */ }
      return {
        ok: true,
        note: `没有可整理的群友${skippedNote || (only ? '（未指定有效群友）' : '（该群还没有任何群友印象，且聊天记录里没有发言足够多的活跃成员）')}`,
        changed: 0,
        results: [],
        skipped,
        failed: []
      };
    }

    // ── 逐个整理 ──
    const results = [];
    const failed = [];
    let changed = 0;

    for (const mem of targets) {
      if (this.aborted) break;
      assertTimeAllowed();
      const before = mem.impressions.map((e) => e.content);
      try {
        const next = await this.#consolidateOneMember(chatKey, mem, { force, stats, memory });
        if (!next) { failed.push({ userId: mem.userId, name: mem.name, reason: '模型返回无法解析' }); continue; }
        const after = next.impressions.map((e) => e.content);
        const isChanged = after.length !== before.length || after.some((c, i) => c !== before[i]);
        if (isChanged) changed += 1;
        results.push({
          userId: mem.userId,
          name: mem.name,
          before: before.length,
          after: after.length,
          changed: isChanged,
          isNew: !!mem.isNew
        });
      } catch (error) {
        failed.push({ userId: mem.userId, name: mem.name, reason: String(error?.message ?? error) });
      }
    }

    const discoveredCount = targets.filter((t) => t.isNew).length;
    const note = this.#buildConsolidateNote({
      total: targets.length, changed, failed, skipped, only, discoveredCount
    });
    this.#markConsolidated(chatKey, targets.map((t) => t.userId).filter(Boolean), memory);
    return { ok: true, note, changed, results, skipped, failed };
  }

  /** 统计会话里各成员的出现次数与名字（用于身份识别与"新建印象"）。 */
  #scanChatActivity(chatKey) {
    const memberMsgCount = new Map();
    const nameMsgCount = new Map();
    const nameToUserId = new Map();
    const nameToUids = new Map();   // 名字 → 出现过的 QQ 号集合：nameToUserId 是"先见到先赢"，看不出重名
    const uidToName = new Map();
    for (const m of this.store.recent(chatKey, { limit: 2000 })) {
      if (m.self || !m.senderId) continue;
      const uid = String(m.senderId);
      memberMsgCount.set(uid, (memberMsgCount.get(uid) || 0) + 1);
      const nm = String(m.senderName || '').trim();
      // 跳过占位名（历史脏数据：拍一拍事件曾把 senderName 写成"（拍一拍事件）"）
      if (nm && !PLACEHOLDER_NAMES.has(nm)) {
        nameMsgCount.set(nm, (nameMsgCount.get(nm) || 0) + 1);
        if (!nameToUserId.has(nm)) nameToUserId.set(nm, uid);
        if (!nameToUids.has(nm)) nameToUids.set(nm, new Set());
        nameToUids.get(nm).add(uid);
        if (!uidToName.has(uid)) uidToName.set(uid, nm);
      }
    }
    return { memberMsgCount, nameMsgCount, nameToUserId, nameToUids, uidToName };
  }

  /** 确定一个记忆条目的 QQ 号（必要时反查名字并回写记忆文件）。 */
  #resolveIdentity(chatKey, mem, stats, notes, memory) {
    const own = String(mem.userId || '').trim();
    let userId = own;
    let impressions = mem.impressions || [];
    let msgCount = userId ? (stats.memberMsgCount.get(userId) || 0) : 0;

    // 只有"自己没带 QQ 号的遗留条目"才按名字反查：条目已经带了号码就以它为准 ——
    // 名字映射是"先见到先赢"的启发式，把一个号码改写成同名另一个人的之后，
    // 这轮整理的结果会写到别人头上（重名时尤其危险）。
    if (!/^\d{1,15}$/.test(userId) && msgCount < Orchestrator.MEMBER_MIN_MESSAGES) {
      for (const name of [notes[userId], mem.name, userId].filter(Boolean)) {
        const uids = stats.nameToUids.get(name);
        // 同名多个号：不敢猜，宁可这条不整理，也不能把印象挂错人
        if (!uids || uids.size !== 1) continue;
        const byName = stats.nameMsgCount.get(name) || 0;
        if (byName < Orchestrator.MEMBER_MIN_MESSAGES) continue;
        const matched = [...uids][0];
        if (matched) {
          userId = matched;
          msgCount = byName;
          try {
            // 合并写入，不能整份替换：这个人名下可能已经有印象（他也在这个群里说过话），
            // replace 会拿这条遗留记录的内容把人家原有的印象全部覆盖掉。
            memory.adoptImpressions(chatKey, userId, mem.name, impressions);
            // 送模型整理的必须是**合并后**的全量印象：否则模型看不到本人原有的印象，
            // 写回时（replace 是整份替换）那些印象会连同这次整理一起消失。
            const merged = memory.getMember(chatKey, userId);
            if (merged?.impressions?.length) impressions = merged.impressions;
          } catch { /* 回写失败不阻塞整理 */ }
        }
        break;
      }
    }
    return { ...mem, userId, impressions, name: mem.name || stats.uidToName.get(userId) || '', msgCount };
  }

  /** 批量整理时是否跳过某人（指定群友 / 强制模式不跳过）。 */
  #shouldSkip(resolved, force) {
    if (force) return false;
    // 没有数字 QQ 号的条目（旧数据里"按名字存"的遗留）无法写回：replaceMember 只接受数字 uid。
    // 必须在**调模型之前**跳过，否则每轮整理都白烧一次调用、再在写回时抛错记成 failed。
    if (!/^\d{1,15}$/.test(String(resolved.userId || '').trim())) return true;
    if (resolved.msgCount < Orchestrator.MEMBER_MIN_MESSAGES && !String(resolved.name || '').trim()) return true;
    if (resolved.msgCount < Orchestrator.MEMBER_MIN_MESSAGES && !resolved.impressions.length) return true;
    if (resolved.impressions.length < Orchestrator.MEMBER_MIN_IMPRESSIONS) return true;
    return false;
  }

  #skipReason(resolved) {
    if (!/^\d{1,15}$/.test(String(resolved.userId || '').trim())) {
      return '这条历史印象只有名字、没有 QQ 号，无法合并（不消耗模型调用）';
    }
    if (resolved.impressions.length < Orchestrator.MEMBER_MIN_IMPRESSIONS) return '没有印象';
    if (resolved.msgCount < Orchestrator.MEMBER_MIN_MESSAGES) return '聊天记录出现不足 3 条';
    return '无法确认身份';
  }

  /** 生成人话总结：区分"整理过但没变化"与"真的失败了"。 */
  #buildConsolidateNote({ total, changed, failed, skipped, only, discoveredCount = 0 }) {
    const skippedNote = skipped.length
      ? `（跳过 ${skipped.length} 位：${skipped.slice(0, 3).map((s) => `${s.name || s.userId} ${s.reason}`).join('；')}${skipped.length > 3 ? ' 等' : ''}）`
      : '';
    const head = only ? '已整理指定群友' : '已整理';
    const discoverNote = discoveredCount > 0 ? `（其中 ${discoveredCount} 位是新建印象）` : '';
    const body = changed > 0
      ? `${head} ${total} 位${discoverNote}，其中 ${changed} 位印象有更新`
      : `${head} ${total} 位${discoverNote}，内容无需改动（印象已足够精简）`;
    const failNote = failed.length
      ? `；${failed.length} 位失败（已保留原印象）`
      : '';
    return body + failNote + skippedNote;
  }

  /** 记录整理时间，供冷却判断使用。 */
  #markConsolidated(chatKey, userIds, memory) {
    const now = Date.now();
    try {
      memory.markConsolidated(chatKey, now, userIds);
    } catch (error) {
      log.warn('[memory] 记录整理时间失败:', error?.message ?? error);
    }
  }

  /**
   * 整理单个群友的印象。
   *
   * 两种模式：
   *   - 整理模式（已有印象）：合并重复、删过时，只减不增，绝不发明新事实
   *   - 新建模式（isNew，针对零印象的活跃群友）：读他最近的发言，提炼长期印象
   *
   * 新建模式是本功能的关键补充：实测有群友聊了 200+ 条却零印象，
   * 而模型日常几乎不主动调 memory_append —— 没有这个入口就永远补不上。
   */
  async #consolidateOneMember(chatKey, mem, { force = false, stats = null, memory = null } = {}) {
    // 写回必须落在整理开始时选定的那个库上（memory 由 #consolidateMemoryForChat 传来）
    const store = memory || this.memory;
    const existing = mem.impressions || [];
    const isNew = !!mem.isNew || (!existing.length && !!force);

    const { system, user } = isNew
      ? this.#buildNewImpressionPrompt(chatKey, mem, stats)
      : this.#buildConsolidatePrompt(mem);

    const res = await this.#memoryChat([
      { role: 'system', content: system },
      { role: 'user', content: user }
    ]);
    assertTimeAllowed();

    const parsed = extractJsonObject(String(res?.message?.content ?? ''));
    if (!parsed) {
      log.warn(`[memory] ${isNew ? '新建' : '整理'} ${chatKey}/${mem.userId || mem.name} 结果无法解析为 JSON，本轮放弃`);
      if (process.env.QQ_AGENT_DEBUG_MEMORY) {
        log.warn('[memory][debug] 原始返回 =', JSON.stringify(String(res?.message?.content ?? '')).slice(0, 1500));
      }
      return null;
    }

    const parsedImpressions = parsed.impressions;
    const raw = Array.isArray(parsedImpressions) ? parsedImpressions : [];
    const maxKeep = Number(getConfig().memory?.maxImpressionsPerMember) || 5;

    const rejection = consolidationRejectionReason({ isNew, existing, next: parsedImpressions });
    if (rejection) {
      log.warn(`[memory] 整理 ${chatKey}/${mem.userId} 放弃：${rejection}`);
      return null;
    }

    const clean = raw
      .map((s) => String(s ?? '').trim())
      .filter(Boolean)
      .slice(0, maxKeep)
      .map((content) => safeSlice(content, 120));

    // ⚠️ 整理期间的 `memory_append` 不能被这次写回整表覆盖（2026-10-04 全面复审 P2 实测：
    // 快照是上面 await 之前取的，模型跑完这一分钟里新写进去的印象会被 replaceMember 静默抹掉）。
    // 写回前重读一次当前值，把「快照里没有、现在有」的条目并回去；模型对已有条目的
    // 增删改照旧生效（那正是整理要做的事），只补它看不见的那部分。
    const snapshotTexts = new Set(existing.map((e) => String(e?.content ?? '').trim()));
    const currentRow = (store.members(chatKey) || [])
      .find((m) => String(m?.userId || '') === String(mem.userId || ''));
    const appendedDuring = (currentRow?.impressions || [])
      .map((e) => String(e?.content ?? '').trim())
      .filter((t) => t && !snapshotTexts.has(t));
    // ⚠️ 先给"整理期间新增的"留出配额再截模型输出：clean 之前已经 slice 到 maxKeep，
    // 若先满再并，一条都并不进去（break 直接触发），新增的印象还是会随整表替换被丢掉
    //（2026-10-04 复审 P3：日志还按 appendedDuring.length 虚报"并回 N 条"）。
    // 优先保留新增的、裁掉模型输出末尾的（越靠后越是模型排出来的低价值条目）。
    const room = Math.max(0, maxKeep - appendedDuring.length);
    const merged = [...clean.slice(0, room)];
    let mergedCount = 0;
    for (const text of appendedDuring) {
      if (merged.length >= maxKeep) break;
      if (merged.includes(text)) continue;
      merged.push(safeSlice(text, 120));
      mergedCount += 1;
    }
    if (mergedCount) {
      log.info(`[memory] 整理 ${chatKey}/${mem.userId}：并回整理期间新增的 ${mergedCount} 条印象`);
    }

    return store.replaceMember(chatKey, mem.userId, mem.name, merged);
  }

  /** 整理模式：合并/删减已有印象。 */
  #buildConsolidatePrompt(mem) {
    // 与"今天"同口径（上海）：原来用 UTC，凌晨产生的印象在模型眼里会算成前一天。
    // 坏时间戳（负数/纳秒级/超范围）必须先夹住：toISOString 碰到 Invalid Date 会抛 RangeError，
    // 这条人物会因此永远整理不了（异常被记成 failed，坏值本身没人清理）。
    // 上界要扣掉时区偏移：格式化时会再加 ZONE_OFFSET_MS，贴着 8.64e15 的值加完就溢出成 Invalid Date
    const clampTs = (t) => {
      const raw = Number(t) || 0;
      return Number.isFinite(raw) && raw > 0 && raw <= 8.64e15 - ZONE_OFFSET_MS ? raw : 0;
    };
    const fmtTs = (t) => {
      const at = clampTs(t);
      return at ? new Date(at + ZONE_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ') : '日期未知';
    };
    const cfg = getConfig();
    // 整理这次调用是"另一个进程"：它看不到角色卡，也不知道谁是管理员。
    // 不点明身份的话，"他改人设、问人设"就容易被写成性格缺陷（"扬言改人设提示词"就是这么来的）。
    const ownerUin = String(cfg?.admin?.ownerUin || '').trim();
    // 必须挡住"两边都是空串"：没配管理员时 '' === '' 会把匿名遗留条目当成管理员本人
    const isOwner = Boolean(ownerUin) && ownerUin === String(mem.userId || '').trim();
    // 要算"90 天前"就得知道今天，整理这次调用看不到别的时间来源
    const today = todayKey();
    const lines = [`群友 QQ：${mem.userId}`, `当前名字：${mem.name}`, `今天：${today}（Asia/Shanghai）`];
    if (isOwner) lines.push('身份：这是机器人管理员本人（设置角色卡、管这台机器人的人）');
    for (const e of mem.impressions) {
      const created = clampTs(e.createdAt);
      const observed = clampTs(e.lastObservedAt);
      lines.push(`- ${e.content}（记于 ${fmtTs(created)}${observed && observed !== created ? `，最近观察到 ${fmtTs(observed)}` : ''}）`);
    }
    const maxKeep = Number(cfg.memory?.maxImpressionsPerMember) || 5;
    return {
      system: '你是聊天机器人的记忆整理模块，负责整理对某一位群友的长期印象。你只做合并、改写与删除，绝不发明任何新事实。输出必须是严格的 JSON 对象，不要 Markdown 代码块，不要任何解释文字。格式：{"impressions":["…"]}',
      user: [
        '下面是机器人对一位群友的全部印象，请整理：',
        '1. 把同义/重复的印象合并成一条。冲突时以**最近观察到的**为准；拿不准就保留较新的一条，别自己裁量。',
        '2. 明显过时、矛盾、或一次性事件（不会再次影响相处）的印象删除。',
        '3. 只有被反复观察到、或对方明确说出来的，才算稳定特征；只出现过一次的拌嘴、玩笑、临时要求，不要升级成"他是什么人"。',
        '4. 很久没再被观察到（记于/观察到都在 90 天前）、近期也没新证据提到的，直接删掉。',
        `5. 最多保留 ${maxKeep} 条，每条不超过 120 字。`,
        '6. 只写可观察的事实与偏好（爱聊什么、什么口气、玩什么梗、有哪些雷点），不写评价、不揣测动机：',
        '   写"会反复问人设、爱逗人表演"，不要写"想掌控设定""扬言改人设""喜欢试探规则"这类带立场的说法。',
        '7. 如果写的是管理员本人：他改人设、问人设、逗你玩都是本职，不是"试探"或"施压"，照事实记就行。',
        '原则：所有信息只能来自原文，语义不变，宁少勿错；没有可保留的时输出空数组。',
        '',
        ...lines
      ].join('\n')
    };
  }

  /** 新建模式：从聊天记录里提炼对某人的长期印象。 */
  #buildNewImpressionPrompt(chatKey, mem) {
    const maxKeep = Number(getConfig().memory?.maxImpressionsPerMember) || 5;
    const uid = String(mem.userId || '');
    const sample = (this.store.recent(chatKey, { limit: 2000 }) || [])
      .filter((m) => !m.self && String(m.senderId) === uid)
      .slice(-40)
      .map((m) => safeSlice(String(m.text || ''), 200))
      .filter(Boolean);

    return {
      system: '你是聊天机器人的记忆模块，负责从聊天记录里提炼对某一位群友的长期印象。只提炼"以后跟这个人打交道用得上"的稳定特征，严格依据给定的发言，不要编造。输出必须是严格的 JSON 对象，不要 Markdown 代码块，不要任何解释文字。格式：{"impressions":["…"]}',
      user: [
        `下面是群友（QQ ${uid}${(mem.name && `，名字 ${mem.name}`) || ''}${(uid && String(getConfig()?.admin?.ownerUin || '').trim() === uid) ? '，**这是机器人管理员本人**（设置角色卡、管这台机器人的人）' : ''}）最近的部分发言，请提炼对他的长期印象：`,
        '1. 只保留稳定特征：说话风格、爱玩的梗、常聊话题、雷点、身份关系。',
        '2. 不要记一次性事件、临时话题，也不要记录流水账。',
        `3. 最多 ${maxKeep} 条，每条不超过 120 字，用第一人称视角（"他/她…"）。`,
        '4. 只写可观察的事实与偏好，不写评价、不揣测动机：写"爱反复问人设、爱逗人表演"，',
        '   不要写"想掌控设定""扬言改人设""喜欢试探规则"这类带立场的说法。',
        '5. 宁少勿错：信息不足就少写，不要脑补。',
        '6. 若实在提炼不出任何稳定特征，输出空数组。',
        '',
        sample.length ? sample.join('\n') : '（没有抓到该群友的发言）'
      ].join('\n')
    };
  }

  /**
   * 记忆整理专用模型调用。
   * useChatModel=true 时跟随聊天模型（cfg.api.*）；
   * false 时使用 cfg.memory.provider/model 指向的目录模型（端点/密钥取自 providers）。
   */
  async #memoryChat(messages) {
    const cfg = getConfig();
    const mem = cfg.memory || {};
    if (mem.useChatModel !== false) {
      // 记忆整理 = 判断/总结类任务（与聊天、写作可各自设思考档位）。
      return chatCompletion({ messages, temperature: 0.2, purpose: 'judge' });
    }    const providers = currentProviders();
    const p = providers.find((x) => x.id === mem.provider);
    if (!p?.baseURL || !p?.apiKey || !mem.model) {
      throw new Error('记忆整理专用模型未配置：请在设置 → 记忆里选择提供商与模型');
    }
    return chatCompletion({
      messages,
      temperature: 0.2,
      purpose: 'judge',
      overrides: { baseUrl: p.baseURL, apiKey: p.apiKey, model: mem.model, timeoutMs: 180000 }
    });
  }

  stopProactiveLoop() {
    clearTimeout(this.proactiveTimer);
    this.proactiveTimer = null;
  }

  startPrivateProactiveLoop() { this.privateProactive.start(); }
  stopPrivateProactiveLoop() { this.privateProactive.stop(); }

  // ── 控制接口 ───────────────────────────────────────────────────────────

  setPaused(paused, reason = 'manual') {
    this.paused = !!paused;
    updateConfig({ runtime: { paused: this.paused } });
    if (this.paused) {
      for (const controller of this.controllers.values()) controller.abort(new Error('Run cancelled'));
    }
    this.pauseReason = this.paused ? reason : null;
    this.emit('status', { paused: this.paused, pauseReason: this.pauseReason });
  }

  async abortAll() {
    this.aborted = true;
    clearInterval(this.retryTimer);
    this.stopReminderLoop();
    this.stopScheduledWakeTicker();
    for (const controller of this.controllers.values()) controller.abort(new Error('Run cancelled'));
    for (const timer of this.wakeTimers.values()) clearTimeout(timer);
    this.wakeTimers.clear();
    this.pendingWake.clear();
    this.firstPendingAt.clear();
    for (const sessionId of this.pendingSessions.values()) this.#finishWaiting(sessionId, 'aborted');
    this.pendingSessions.clear();
    this.stopProactiveLoop();
    this.stopPrivateProactiveLoop();
    await Promise.allSettled([...this.runTasks]);
  }

  statusSummary() {
    const cfg = getConfig();
    return {
      paused: this.paused,
      mode: cfg.runtime?.mode || 'observe',
      pauseReason: this.pauseReason ?? null,
      running: [...this.runningChats],
      activeSessions: [...this.activeRuns.entries()].map(([chatKey, sessionId]) => ({ chatKey, sessionId })),
      consolidating: [...this.consolidating],
      onebotConnected: this.onebot.connected,
      model: cfg.api.model,
      maxConcurrentRuns: cfg.maxConcurrentRuns
    };
  }
}

function safeParse(text) {
  try { return typeof text === 'string' ? JSON.parse(text) : text; } catch { return { raw: String(text).slice(0, 500) }; }
}

// ── 内联工具调用解析（已抽到 src/tools/inline-tools.js，判断类模块共用） ──
export { parseInlineToolCalls };


/**
 * 聊天记录里可能出现的占位名（非真实昵称）。
 * 来源：历史版本的拍一拍事件把 senderName 硬编码成"（拍一拍事件）"。
 * 取名字时必须跳过，否则记忆里会出现"某人的名字叫（拍一拍事件）"。
 */
const PLACEHOLDER_NAMES = new Set([
  '（拍一拍事件）',
  '(拍一拍事件)',
  '未知',
  '某人'
]);

/**
 * 从模型输出里稳健提取 JSON 对象。
 *
 * 模型并不总会乖乖只吐 JSON，常见变体：
 *   1) ```json\n{...}\n```            —— Markdown 代码块
 *   2) "好的，这是整理结果：\n{...}"   —— 前后带解释文字
 *   3) '{"impressions":[...]}'        —— 用了单引号
 *   4) 结尾多了个逗号                  —— 尾随逗号
 * 原实现只会剥掉"整段被 ``` 包裹"这一种，其余全部解析失败 → 整理静默放弃。
 */
function extractJsonObject(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;

  // 1) 先尝试直接解析
  try { return JSON.parse(text); } catch { /* 继续尝试 */ }

  // 2) 剥掉 ``` 代码块（可能在中间任意位置）
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [];
  if (fence) candidates.push(fence[1].trim());

  // 3) 取第一个 { 到最后一个 } 之间的内容
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));

  for (const cand of candidates) {
    try { return JSON.parse(cand); } catch { /* 继续 */ }
    // 修正常见瑕疵后重试：尾随逗号、单引号
    try {
      const fixed = cand
        .replace(/,\s*([}\]])/g, '$1')          // 尾随逗号
        .replace(/'/g, '"');                     // 单引号 → 双引号
      const parsed = JSON.parse(fixed);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* 继续 */ }
    // 兜底：只抽 impressions 数组
    const arrMatch = cand.match(/"impressions"\s*:\s*\[([\s\S]*?)\]\s*[,}]?/);
    if (arrMatch) {
      try {
        const items = JSON.parse('[' + arrMatch[1].replace(/,\s*$/, '') + ']');
        return { impressions: items };
      } catch { /* 继续 */ }
    }
  }
  return null;
}
