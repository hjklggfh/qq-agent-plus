// 管理员私聊中的会话权限与功能总开关指令。
// 与 Web 控制台「功能与群权限中心」共用 access-control-center.js 的判定与补丁生成器。
import { FEATURE_CATALOG } from '../../ui/core/feature-catalog.js';
import { chatAllowed } from '../core/access.js';
import {
  CHAT_TARGET_PATTERN,
  evaluateChatFeature,
  planBaseChatAccessPatch,
  planChatFeaturePatch,
  planGlobalTogglePatch,
  readFeatureEnabled,
  readFeatureScopeSummary
} from './access-control-center.js';

const CHAT_FEATURE_MAP = Object.freeze({
  '海龟汤': { id: 'haigui-tang' },
  '跑团': { id: 'trpg' },
  '群游戏': { id: 'group-game', kind: 'group' },
  '群日报': { id: 'group-digest', kind: 'group' },
  '群搜图': { id: 'image-search', kind: 'group' },
  '群找资源': { id: 'resource-search', kind: 'group' },
  '群搜小说': { id: 'novel-search', kind: 'group' },
  '美图': { id: 'pixiv-meitu', kind: 'group' },
  PID: { id: 'pixiv', kind: 'group' },
  'B站': { id: 'bilibili', kind: 'group' },
  '抖音': { id: 'douyin', kind: 'group' },
  'JM推送': { id: 'jm-rank-push', kind: 'group' }
});

const CHAT_ALIASES = Object.freeze({
  '聊天': '基础聊天', '基础聊天': '基础聊天',
  '搜图': '群搜图', '以图搜图': '群搜图',
  '找资源': '群找资源', '资源检索': '群找资源',
  '搜小说': '群搜小说', '小说检索': '群搜小说',
  '/美图': '美图', '群美图': '美图', '随机图': '美图',
  pid: 'PID', Pixiv: 'PID', pixiv: 'PID', 'P站': 'PID', 'p站': 'PID', 'PID搜索': 'PID',
  'b站': 'B站', bilibili: 'B站', 'B站转发': 'B站', 'B站媒体': 'B站', 'B站媒体转发': 'B站',
  douyin: '抖音', '抖音转发': '抖音', '抖音媒体': '抖音', '抖音媒体转发': '抖音',
  '禁漫': 'JM', 'JM禁漫': 'JM', 'JM下载': 'JM',
  'JM榜单': 'JM推送', 'JM榜单推送': 'JM推送', '禁漫推送': 'JM推送',
  trpg: '跑团', TRPG: '跑团'
});

const GLOBAL_ALIASES = Object.freeze({
  '搜索': 'search', '联网搜索': 'search', '搜索服务': 'search',
  '搜图': 'image-search', '群搜图': 'image-search', '以图搜图': 'image-search',
  '找资源': 'resource-search', '群找资源': 'resource-search', '资源检索': 'resource-search',
  '搜小说': 'novel-search', '群搜小说': 'novel-search', '小说检索': 'novel-search',
  pid: 'pixiv', PID: 'pixiv', Pixiv: 'pixiv', pixiv: 'pixiv', 'PID搜索': 'pixiv',
  'B站': 'bilibili', 'b站': 'bilibili', bilibili: 'bilibili', 'B站转发': 'bilibili', 'B站媒体转发': 'bilibili',
  '抖音': 'douyin', douyin: 'douyin', '抖音转发': 'douyin', '抖音媒体转发': 'douyin',
  JM: 'jm', jm: 'jm', '禁漫': 'jm', 'JM下载': 'jm', 'JM禁漫下载': 'jm',
  'JM推送': 'jm-rank-push', 'JM榜单推送': 'jm-rank-push', '禁漫推送': 'jm-rank-push',
  asr: 'asr', ASR: 'asr', '语音识别': 'asr', '语音转文字': 'asr',
  tts: 'tts', TTS: 'tts', '语音回复': 'tts',
  '画图': 'image-gen', '图片生成': 'image-gen', '生图': 'image-gen',
  '表情包': 'sticker',
  '跑团': 'trpg', trpg: 'trpg', TRPG: 'trpg',
  '海龟汤': 'haigui-tang',
  '群游戏': 'group-game',
  '汇报': 'daily-report', '每晚汇报': 'daily-report',
  '动态': 'moments', '每日动态': 'moments',
  '群日报': 'group-digest',
  '提醒': 'reminders', '定时提醒': 'reminders',
  '互动': 'qzone-interactions', '动态互动': 'qzone-interactions',
  '主动发言': 'proactive',
  '主动私信': 'private-proactive',
  '时间控制': 'time-control',
  '第二人设': 'persona-switch',
  '跨对话回忆': 'cross-chat-recall', '跨聊回忆': 'cross-chat-recall',
  '百炼': 'bailian-rag', '百炼记忆增强': 'bailian-rag'
});

function resolveGlobalFeatureId(rawName) {
  const text = String(rawName || '').trim();
  if (!text) return '';
  if (GLOBAL_ALIASES[text]) return GLOBAL_ALIASES[text];
  const lower = text.toLowerCase();
  if (GLOBAL_ALIASES[lower]) return GLOBAL_ALIASES[lower];
  const hit = FEATURE_CATALOG.find((item) => item.id === lower || item.name === text || item.shortName === text);
  return hit ? hit.id : '';
}

export function parseAdminChatAccessCommand(raw) {
  const text = String(raw || '').trim();
  if (!/^\/?功能(?:\s|$)/.test(text)) return null;
  const parts = text.replace(/^\/?功能\s*/, '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length || parts[0] === '帮助') return { action: 'help' };
  if (parts[0] === '列表' && parts.length === 1) return { action: 'list' };
  if (parts[0] === '查看' && parts.length === 2 && CHAT_TARGET_PATTERN.test(parts[1])) {
    return { action: 'show', target: parts[1] };
  }
  if (parts[0] === '总开关') {
    if (parts.length === 1 || (parts.length === 2 && ['列表', '查看'].includes(parts[1]))) {
      return { action: 'global-list' };
    }
    if (parts.length === 3 && ['开启', '关闭'].includes(parts[1])) {
      return { action: 'global-toggle', enabled: parts[1] === '开启', feature: parts[2] };
    }
    return { action: 'invalid' };
  }
  if (['开启', '关闭', '添加', '删除'].includes(parts[0]) && parts.length === 3 && CHAT_TARGET_PATTERN.test(parts[1])) {
    const rawFeature = parts[2];
    const resolved = CHAT_ALIASES[rawFeature] || CHAT_ALIASES[rawFeature.toLowerCase()] || rawFeature;
    return { action: ['开启', '添加'].includes(parts[0]) ? 'enable' : 'disable', target: parts[1], feature: resolved };
  }
  return { action: 'invalid' };
}

function formatFeatureLine(cfg, target, label, featureId, options) {
  const st = evaluateChatFeature(cfg, target, featureId, options);
  if (!st.applicable) return null;
  if (!st.granted) {
    if (st.source === 'denied' || st.source === 'jm-override-deny') return `${label}：未授权（已独立关闭）`;
    return `${label}：未授权`;
  }
  const inactive = [];
  if (st.parentEnabled === false) inactive.push('JM总开关关闭');
  if (!st.globalEnabled) inactive.push('全局关闭');
  if (st.baseDenied) inactive.push('基础聊天已屏蔽');
  else if (!st.baseAllowed) inactive.push('基础聊天关闭');
  const suffix = inactive.length ? `（${inactive.join('、')}）` : '';
  return `${label}：已授权${suffix}`;
}

function show(cfg, target, options = {}) {
  const [kind, id] = target.split(':');
  const field = kind === 'group' ? 'groups' : 'private';
  const baseDenied = (cfg.deny?.[field] || []).map(String).includes(id);
  const baseAllowed = chatAllowed(target, cfg);
  const baseText = baseAllowed ? '已开启' : (baseDenied ? '已关闭（黑名单屏蔽）' : '已关闭');
  const lines = [`${target} 的功能权限`, `基础聊天：${baseText}`];
  for (const [label, meta] of Object.entries(CHAT_FEATURE_MAP)) {
    if (meta.kind && meta.kind !== kind) continue;
    const line = formatFeatureLine(cfg, target, label, meta.id, options);
    if (line) lines.push(line);
  }
  if (typeof options.jmChatAllowed === 'function') {
    const line = formatFeatureLine(cfg, target, 'JM', 'jm', options);
    if (line) lines.push(line);
  }
  if (kind === 'private') {
    const privateGlobals = [
      ['搜图', cfg.imageSearch?.allowPrivate === true],
      ['找资源', cfg.resourceSearch?.allowPrivate === true],
      ['搜小说', cfg.novelSearch?.allowPrivate === true],
      ['PID', cfg.pixiv?.allowPrivate !== false],
      ['美图', cfg.pixiv?.meituAllowPrivate === true],
      ['B站', cfg.bilibili?.allowPrivate === true],
      ['抖音', cfg.douyin?.allowPrivate === true]
    ].map(([name, on]) => `${name}${on ? '开' : '关'}`).join('、');
    lines.push(`私聊全局开关：${privateGlobals}（在控制台「功能与权限」统一管理）。`);
  }
  lines.push('发送「功能 总开关 列表」可查看与切换全局总开关。');
  return lines.join('\n');
}

function showGlobalList(cfg) {
  const toggleable = FEATURE_CATALOG.filter((item) => item.hasGlobalToggle);
  const lines = [`功能全局总开关（${toggleable.length} 项）：`];
  for (const item of toggleable) {
    const on = readFeatureEnabled(cfg, item.id);
    lines.push(`${item.name}（${item.shortName || item.id}）：${on ? '已开启' : '已关闭'}`);
  }
  lines.push('用法：功能 总开关 开启/关闭 <功能名>');
  return lines.join('\n');
}

function list(cfg, options = {}) {
  const keys = new Set();
  const addKey = (key) => { if (CHAT_TARGET_PATTERN.test(key)) keys.add(key); };
  for (const [kind, field] of [['group', 'groups'], ['private', 'private']]) {
    for (const id of [...(cfg.allow?.[field] || []), ...(cfg.deny?.[field] || [])]) {
      if (/^\d{5,15}$/.test(String(id))) addKey(`${kind}:${id}`);
    }
  }
  for (const meta of Object.values(CHAT_FEATURE_MAP)) {
    const summary = readFeatureScopeSummary(cfg, meta.id, options);
    if (!summary) continue;
    for (const id of [...(summary.allowedGroups || []), ...(summary.deniedGroups || [])]) addKey(`group:${id}`);
    for (const id of [...(summary.allowedPrivate || []), ...(summary.deniedPrivate || [])]) addKey(`private:${id}`);
  }
  for (const key of [...(cfg.jm?.allowedChats || []), ...(cfg.jm?.deniedChats || [])]) addKey(key);
  const jmGroupsGetter = options.jmConfiguredGroups;
  for (const id of (typeof jmGroupsGetter === 'function' ? jmGroupsGetter() : [])) addKey(`group:${id}`);
  const all = [...keys].sort();
  return `已配置的会话（${all.length}）：${all.length ? '\n' + all.slice(0, 50).join('\n') : '无'}${all.length > 50 ? '\n仅显示前 50 项；可用「功能 查看 group:群号」查询指定会话。' : ''}${cfg.allowAllWhenEmpty ? '\n当前允许名单为空时可开放同类全部会话；列表无法列出全部会话。' : ''}`;
}

export function executeAdminChatAccessCommand(command, options) {
  if (!command) return null;
  const readConfig = options.getConfig;
  const writeConfig = options.updateConfig;
  const onChange = options.onChange || (() => {});
  const cfg = readConfig();
  const owner = String(cfg.admin?.ownerUin || '');
  if (!owner || String(options.actorId) !== owner) return null;
  if (command.action === 'help' || command.action === 'invalid') {
    return '功能管理指令：\n功能 列表\n功能 查看 group:群号 / private:QQ号\n功能 开启 group:群号 基础聊天/海龟汤/跑团/群游戏/群日报/群搜图/群找资源/群搜小说/美图/PID/B站/抖音/JM/JM推送\n功能 关闭 group:群号 功能名\n功能 总开关 列表\n功能 总开关 开启/关闭 功能名\n私聊支持基础聊天、海龟汤、跑团、JM；也可用“添加/删除”代替“开启/关闭”。';
  }
  if (command.action === 'list') return list(cfg, options);
  if (command.action === 'show') return show(cfg, command.target, options);
  if (command.action === 'global-list') return showGlobalList(cfg);
  if (command.action === 'global-toggle') {
    const featureId = resolveGlobalFeatureId(command.feature);
    if (!featureId) return `无法识别功能「${command.feature}」。发送「功能 总开关 列表」查看可用功能名。`;
    const meta = FEATURE_CATALOG.find((item) => item.id === featureId);
    if (!meta?.hasGlobalToggle) return `「${meta?.name || command.feature}」没有全局总开关，请按群开启或关闭。`;
    const current = readFeatureEnabled(cfg, featureId);
    if (current === command.enabled) return `「${meta.name}」全局总开关已是${command.enabled ? '开启' : '关闭'}状态。`;
    const planned = planGlobalTogglePatch(cfg, featureId, command.enabled);
    writeConfig(planned.patch);
    onChange(`总开关:${featureId}`, 'global');
    return `${planned.note}。`;
  }
  if (!['enable', 'disable'].includes(command.action)) return '未知功能管理指令。发送「功能」查看用法。';
  const { target, feature } = command;
  const [kind] = target.split(':');
  const enabled = command.action === 'enable';
  if (feature === '基础聊天') {
    if (target === `private:${owner}` && !enabled) return '不能关闭管理员自己的基础聊天权限。';
    if (chatAllowed(target, cfg) === enabled) return `${target} 的基础聊天已${enabled ? '开启' : '关闭'}。`;
    const planned = planBaseChatAccessPatch(cfg, { target, mode: enabled ? 'allow' : 'deny' });
    writeConfig(planned.patch);
  } else if (feature === 'JM') {
    if (typeof options.jmChatAllowed !== 'function') return 'JM 权限服务暂不可用。';
    if (options.jmChatAllowed(target) === enabled) return `${target} 的JM已${enabled ? '授权' : '取消授权'}。`;
    const planned = planChatFeaturePatch(cfg, target, 'jm', enabled, options);
    writeConfig(planned.patch);
  } else {
    const meta = CHAT_FEATURE_MAP[feature];
    if (!meta || (meta.kind && meta.kind !== kind)) {
      return `无法为 ${target} 管理「${feature}」。发送「功能」查看支持的功能和会话类型。`;
    }
    const status = evaluateChatFeature(cfg, target, meta.id, options);
    if (status.granted === enabled) return `${target} 的${feature}已${enabled ? '授权' : '取消授权'}。`;
    const planned = planChatFeaturePatch(cfg, target, meta.id, enabled, options);
    writeConfig(planned.patch);
  }
  onChange(feature, target);
  return `${target} 的${feature}已${enabled ? '开启' : '关闭'}。\n${show(readConfig(), target, options)}`;
}
