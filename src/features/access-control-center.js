// 统一功能开关、群/私聊白名单与按群行为参数的单一真相源。
// Web 控制台（「功能与群权限中心」）与 QQ 管理员私聊指令共用这一份判定与补丁生成器。
import { FEATURE_CATALOG, SCOPED_FEATURE_IDS } from '../../ui/core/feature-catalog.js';
import { chatAllowed } from '../core/access.js';
import { timeControlState } from '../core/time-control.js';
import { validRatings } from './pixiv/config.js';

export const CHAT_TARGET_PATTERN = /^(group|private):\d{5,15}$/;
export const CHAT_ID_PATTERN = /^\d{5,15}$/;

export const SCOPED_FEATURE_SPECS = Object.freeze({
  'image-search': Object.freeze({
    id: 'image-search', name: '以图搜图', section: 'imageSearch', mode: 'allowlist-groups-private-bool',
    groupsField: 'allowedGroups', privateBoolField: 'allowPrivate', groupIdOnly: true
  }),
  'resource-search': Object.freeze({
    id: 'resource-search', name: '资源检索', section: 'resourceSearch', mode: 'allowlist-groups-private-bool',
    groupsField: 'allowedGroups', privateBoolField: 'allowPrivate', groupIdOnly: true
  }),
  'novel-search': Object.freeze({
    id: 'novel-search', name: '小说检索', section: 'novelSearch', mode: 'allowlist-groups-private-bool',
    groupsField: 'allowedGroups', privateBoolField: 'allowPrivate', groupIdOnly: true
  }),
  pixiv: Object.freeze({
    id: 'pixiv', name: 'PID 搜索', section: 'pixiv', mode: 'follow-groups-private-bool',
    scopeField: 'groupScope', groupsField: 'allowedGroups', deniedGroupsField: 'deniedGroups',
    privateBoolField: 'allowPrivate', defaultPrivateBool: true, groupIdOnly: true
  }),
  'pixiv-meitu': Object.freeze({
    id: 'pixiv-meitu', name: '/美图 随机图', section: 'pixiv', mode: 'allowlist-groups-private-bool',
    groupsField: 'meituGroups', privateBoolField: 'meituAllowPrivate', groupIdOnly: true, noGlobalToggle: true
  }),
  bilibili: Object.freeze({
    id: 'bilibili', name: 'B 站媒体转发', section: 'bilibili', mode: 'follow-groups-private-bool',
    scopeField: 'groupScope', groupsField: 'allowedGroups', deniedGroupsField: 'deniedGroups',
    privateBoolField: 'allowPrivate', defaultPrivateBool: false, groupIdOnly: true
  }),
  douyin: Object.freeze({
    id: 'douyin', name: '抖音媒体转发', section: 'douyin', mode: 'follow-groups-private-bool',
    scopeField: 'groupScope', groupsField: 'allowedGroups', deniedGroupsField: 'deniedGroups',
    privateBoolField: 'allowPrivate', defaultPrivateBool: false, groupIdOnly: true
  }),
  jm: Object.freeze({
    id: 'jm', name: 'JM 禁漫下载', section: 'jm', mode: 'jm-layered',
    allowedChatsField: 'allowedChats', deniedChatsField: 'deniedChats'
  }),
  'jm-rank-push': Object.freeze({
    id: 'jm-rank-push', name: 'JM 榜单推送', section: 'jm', mode: 'allowlist-groups',
    groupsField: 'rankPushChats', groupIdOnly: false, enabledKey: 'rankPushEnabled',
    parentFeatureId: 'jm', maxGroups: 100
  }),
  'group-digest': Object.freeze({
    id: 'group-digest', name: '群日报', section: 'groupDigest', mode: 'allowlist-groups',
    groupsField: 'chats', groupIdOnly: false
  }),
  'group-game': Object.freeze({
    id: 'group-game', name: '群游戏', section: 'groupGame', mode: 'allowlist-groups',
    groupsField: 'chats', groupIdOnly: false
  }),
  'haigui-tang': Object.freeze({
    id: 'haigui-tang', name: '海龟汤', section: 'haiguiTang', mode: 'allowlist-chats',
    chatsField: 'allowedChats', maxChats: 100
  }),
  trpg: Object.freeze({
    id: 'trpg', name: '跑团 (TRPG)', section: 'trpg', mode: 'trpg-split',
    groupsField: 'allowedGroups', privateField: 'allowedPrivate', groupIdOnly: true
  })
});

const FEATURE_BY_ID = new Map(FEATURE_CATALOG.map((item) => [item.id, item]));

function normIds(list, max = 500) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map((v) => String(v ?? '').trim()).filter((id) => CHAT_ID_PATTERN.test(id)))].slice(0, max);
}

function normChatKeys(list, kindFilter = null, max = 500) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const key = String(raw ?? '').trim();
    if (!CHAT_TARGET_PATTERN.test(key)) continue;
    if (kindFilter && !key.startsWith(`${kindFilter}:`)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
    if (out.length >= max) break;
  }
  return out;
}

function groupIdsFromChatKeys(list) {
  return normChatKeys(list, 'group').map((key) => key.slice('group:'.length));
}

function privateIdsFromChatKeys(list) {
  return normChatKeys(list, 'private').map((key) => key.slice('private:'.length));
}

function assertValidTarget(target) {
  const key = String(target || '').trim();
  if (!CHAT_TARGET_PATTERN.test(key)) throw new Error(`无效会话标识：${key}（须为 group:群号 或 private:QQ号）`);
  const [kind, id] = key.split(':');
  return { key, kind, id };
}

function readJmLegacyGroups(options = {}) {
  const getter = options.jmConfiguredGroups;
  const raw = typeof getter === 'function' ? getter() : (Array.isArray(options.jmLegacyGroups) ? options.jmLegacyGroups : []);
  return normIds(raw);
}

function evaluateJmChatAllowed(cfg, chatKey, options = {}) {
  const checker = options.jmChatAllowed;
  if (typeof checker === 'function') return Boolean(checker(chatKey));
  const jm = cfg?.jm || {};
  const denied = normChatKeys(jm.deniedChats);
  if (denied.includes(chatKey)) return false;
  const allowed = normChatKeys(jm.allowedChats);
  if (allowed.includes(chatKey)) return true;
  const legacyGroups = readJmLegacyGroups(options);
  if (!legacyGroups.length) return true;
  if (chatKey.startsWith('private:')) return true;
  const gid = chatKey.startsWith('group:') ? chatKey.slice('group:'.length) : chatKey;
  return legacyGroups.includes(gid);
}

export function readFeatureEnabled(cfg = {}, featureId = '') {
  const meta = FEATURE_BY_ID.get(featureId);
  if (!meta) return false;
  if (featureId === 'pixiv-meitu') {
    const px = cfg?.pixiv || {};
    return normIds(px.meituGroups).length > 0 || px.meituAllowPrivate === true;
  }
  const section = meta.nestedKey ? cfg?.[meta.configKey]?.[meta.nestedKey] : cfg?.[meta.configKey];
  const key = meta.enabledKey || 'enabled';
  if (meta.defaultEnabled) return section?.[key] !== false;
  return section?.[key] === true;
}

export function readFeatureScopeSummary(cfg = {}, featureId = '', options = {}) {
  const spec = SCOPED_FEATURE_SPECS[featureId];
  if (!spec) return null;
  const sec = cfg?.[spec.section] || {};

  if (spec.mode === 'allowlist-groups') {
    const groups = spec.groupIdOnly ? normIds(sec[spec.groupsField]) : groupIdsFromChatKeys(sec[spec.groupsField]);
    return {
      mode: spec.mode,
      groupMode: 'allowlist',
      allowedGroups: groups,
      deniedGroups: [],
      privateMode: 'unsupported',
      allowPrivate: false,
      allowedPrivate: []
    };
  }
  if (spec.mode === 'allowlist-groups-private-bool') {
    return {
      mode: spec.mode,
      groupMode: 'allowlist',
      allowedGroups: normIds(sec[spec.groupsField]),
      deniedGroups: [],
      privateMode: 'bool',
      allowPrivate: sec[spec.privateBoolField] === true,
      allowedPrivate: []
    };
  }
  if (spec.mode === 'follow-groups-private-bool') {
    const groupMode = sec[spec.scopeField] === 'allowlist' ? 'allowlist' : 'all';
    const allowPrivate = spec.defaultPrivateBool === true
      ? sec[spec.privateBoolField] !== false
      : sec[spec.privateBoolField] === true;
    return {
      mode: spec.mode,
      groupMode,
      allowedGroups: normIds(sec[spec.groupsField]),
      deniedGroups: normIds(sec[spec.deniedGroupsField]),
      privateMode: 'bool',
      allowPrivate,
      allowedPrivate: []
    };
  }
  if (spec.mode === 'allowlist-chats') {
    const chats = normChatKeys(sec[spec.chatsField]);
    return {
      mode: spec.mode,
      groupMode: 'allowlist',
      allowedGroups: groupIdsFromChatKeys(chats),
      deniedGroups: [],
      privateMode: 'list',
      allowPrivate: privateIdsFromChatKeys(chats).length > 0,
      allowedPrivate: privateIdsFromChatKeys(chats)
    };
  }
  if (spec.mode === 'trpg-split') {
    const allowedPrivate = normIds(sec[spec.privateField]);
    return {
      mode: spec.mode,
      groupMode: 'allowlist',
      allowedGroups: normIds(sec[spec.groupsField]),
      deniedGroups: [],
      privateMode: 'list',
      allowPrivate: allowedPrivate.length > 0,
      allowedPrivate
    };
  }
  if (spec.mode === 'jm-layered') {
    const legacyGroups = readJmLegacyGroups(options);
    const allowedChats = normChatKeys(sec[spec.allowedChatsField]);
    const deniedChats = normChatKeys(sec[spec.deniedChatsField]);
    return {
      mode: spec.mode,
      groupMode: legacyGroups.length > 0 ? 'jm-legacy-allowlist' : 'jm-legacy-all',
      legacyGroups,
      allowedChats,
      deniedChats,
      allowedGroups: [...new Set([...legacyGroups, ...groupIdsFromChatKeys(allowedChats)])]
        .filter((id) => !deniedChats.includes(`group:${id}`)),
      deniedGroups: groupIdsFromChatKeys(deniedChats),
      privateMode: 'jm-layered',
      allowPrivate: true,
      allowedPrivate: privateIdsFromChatKeys(allowedChats),
      deniedPrivate: privateIdsFromChatKeys(deniedChats),
      allowIds: String(sec.allowIds || '').trim()
    };
  }
  return null;
}

export function evaluateChatFeature(cfg = {}, target = '', featureId = '', options = {}) {
  const { key, kind, id } = assertValidTarget(target);
  const spec = SCOPED_FEATURE_SPECS[featureId];
  if (!spec) throw new Error(`未知的分群功能：${featureId}`);
  const summary = readFeatureScopeSummary(cfg, featureId, options);
  const baseDenied = (cfg?.deny?.[kind === 'group' ? 'groups' : 'private'] || []).map(String).includes(id);
  const baseAllowed = chatAllowed(key, cfg);
  const globalEnabled = spec.noGlobalToggle ? true : readFeatureEnabled(cfg, featureId);
  const parentFeatureId = spec.parentFeatureId || '';
  const parentEnabled = parentFeatureId ? readFeatureEnabled(cfg, parentFeatureId) : true;

  if (kind === 'private' && summary.privateMode === 'unsupported') {
    return {
      applicable: false,
      granted: false,
      effective: false,
      globalEnabled,
      parentEnabled,
      parentFeatureId,
      baseAllowed,
      baseDenied,
      source: 'unsupported',
      privateGlobalControlled: false,
      reasons: ['unsupported-private']
    };
  }

  let granted = false;
  let source = 'none';
  let privateGlobalControlled = false;

  if (spec.mode === 'jm-layered') {
    granted = evaluateJmChatAllowed(cfg, key, options);
    if (summary.deniedChats.includes(key)) source = 'jm-override-deny';
    else if (summary.allowedChats.includes(key)) source = 'jm-override-allow';
    else if (kind === 'private') source = 'jm-default-private';
    else if (summary.legacyGroups.length > 0) source = summary.legacyGroups.includes(id) ? 'jm-legacy' : 'none';
    else source = 'jm-default-all';
  } else if (kind === 'group') {
    if (summary.groupMode === 'all') {
      if (summary.deniedGroups.includes(id)) {
        granted = false;
        source = 'denied';
      } else {
        granted = true;
        source = 'follow-all';
      }
    } else if (summary.allowedGroups.includes(id)) {
      granted = true;
      source = 'allowlist';
    } else {
      granted = false;
      source = 'none';
    }
  } else {
    // private
    if (summary.privateMode === 'bool') {
      granted = summary.allowPrivate === true;
      source = granted ? 'private-global' : 'none';
      privateGlobalControlled = true;
    } else if (summary.privateMode === 'list') {
      granted = summary.allowedPrivate.includes(id);
      source = granted ? 'allowlist' : 'none';
    }
  }

  const reasons = [];
  if (baseDenied) reasons.push('base-denied');
  else if (!baseAllowed) reasons.push('base-not-allowed');
  if (!parentEnabled) reasons.push('parent-disabled');
  if (!globalEnabled) reasons.push('global-disabled');
  if (!granted) {
    if (source === 'denied' || source === 'jm-override-deny') reasons.push('feature-denied');
    else if (privateGlobalControlled) reasons.push('private-global-off');
    else reasons.push('not-in-allowlist');
  }

  const effective = granted && globalEnabled && parentEnabled && baseAllowed;
  return {
    applicable: true,
    granted,
    effective,
    globalEnabled,
    parentEnabled,
    parentFeatureId,
    baseAllowed,
    baseDenied,
    source,
    privateGlobalControlled,
    reasons
  };
}

function buildFeatureWarnings(cfg, meta, enabled, scopeSummary) {
  const warnings = [];
  if (meta.id === 'daily-report' && enabled && !String(cfg?.admin?.ownerUin || '').trim()) {
    warnings.push('未配置全局管理员 QQ，汇报不会发送');
  }
  const spec = SCOPED_FEATURE_SPECS[meta.id];
  if (spec?.parentFeatureId && enabled && !readFeatureEnabled(cfg, spec.parentFeatureId)) {
    const parentName = FEATURE_BY_ID.get(spec.parentFeatureId)?.name || spec.parentFeatureId;
    warnings.push(`依赖的「${parentName}」总开关已关闭，本功能暂不会执行`);
  }
  if (!scopeSummary) return warnings;

  const isAllowlist = scopeSummary.groupMode === 'allowlist';
  const explicitGroupCount = isAllowlist ? scopeSummary.allowedGroups.length : 0;
  const explicitPrivateCount = scopeSummary.privateMode === 'list' ? scopeSummary.allowedPrivate.length : 0;

  if (meta.hasGlobalToggle && !enabled && (explicitGroupCount > 0 || explicitPrivateCount > 0)) {
    warnings.push(`总开关已关闭，已授权的 ${explicitGroupCount + explicitPrivateCount} 个会话暂不生效`);
  }
  if (meta.hasGlobalToggle && enabled && isAllowlist && explicitGroupCount === 0 && !scopeSummary.allowPrivate) {
    warnings.push('已启用但尚未授权任何群或私聊');
  }
  if (isAllowlist && scopeSummary.allowedGroups.length > 0) {
    const blockedCount = scopeSummary.allowedGroups.filter((gid) => !chatAllowed(`group:${gid}`, cfg)).length;
    if (blockedCount > 0) {
      warnings.push(`有 ${blockedCount} 个已授权群未放行基础聊天或已被屏蔽`);
    }
  }
  if (scopeSummary.privateMode === 'list' && scopeSummary.allowedPrivate.length > 0) {
    const blockedPrivate = scopeSummary.allowedPrivate.filter((uid) => !chatAllowed(`private:${uid}`, cfg)).length;
    if (blockedPrivate > 0) {
      warnings.push(`有 ${blockedPrivate} 个已授权私聊未放行基础聊天或已被屏蔽`);
    }
  }
  return warnings;
}

export function buildFeatureInventory(cfg = {}, options = {}) {
  return FEATURE_CATALOG.map((meta) => {
    const enabled = readFeatureEnabled(cfg, meta.id);
    const scopeSummary = readFeatureScopeSummary(cfg, meta.id, options);
    const warnings = buildFeatureWarnings(cfg, meta, enabled, scopeSummary);
    return {
      ...meta,
      enabled,
      ...(scopeSummary ? { scopeSummary } : {}),
      warnings
    };
  });
}

function collectKnownChatKeys(cfg = {}, options = {}) {
  const keys = new Set();
  const addKey = (key) => {
    if (CHAT_TARGET_PATTERN.test(String(key || ''))) keys.add(String(key));
  };
  const owner = String(cfg?.admin?.ownerUin || '').trim();
  if (CHAT_ID_PATTERN.test(owner)) addKey(`private:${owner}`);
  for (const id of [...(cfg?.allow?.groups || []), ...(cfg?.deny?.groups || [])]) addKey(`group:${id}`);
  for (const id of [...(cfg?.allow?.private || []), ...(cfg?.deny?.private || [])]) addKey(`private:${id}`);
  for (const id of readJmLegacyGroups(options)) addKey(`group:${id}`);
  for (const featureId of SCOPED_FEATURE_IDS) {
    const summary = readFeatureScopeSummary(cfg, featureId, options);
    if (!summary) continue;
    for (const id of [...(summary.allowedGroups || []), ...(summary.deniedGroups || [])]) addKey(`group:${id}`);
    for (const id of [...(summary.allowedPrivate || []), ...(summary.deniedPrivate || [])]) addKey(`private:${id}`);
    for (const key of [...(summary.allowedChats || []), ...(summary.deniedChats || [])]) addKey(key);
  }
  for (const id of Object.keys(cfg?.conversation?.groupModes || {})) addKey(`group:${id}`);
  for (const id of Object.keys(cfg?.store?.groupSliderPos || {})) addKey(`group:${id}`);
  for (const key of Object.keys(cfg?.timeControl?.overrides || {})) addKey(key);
  const pixivRatingsMap = options.pixivChatRatings || cfg?.pixiv?.chatRatings || {};
  for (const key of Object.keys(pixivRatingsMap)) addKey(key);
  for (const key of Object.keys(cfg?.memory?.crossChat?.chats || {})) addKey(key);
  for (const key of options.archivedChats || []) addKey(key);
  return [...keys].sort();
}

function buildChatBehaviorSnapshot(cfg = {}, key = '', options = {}) {
  const [kind, id] = key.split(':');
  const conv = cfg?.conversation || {};
  const globalConvMode = ['legacy', 'threaded', 'lifecycle'].includes(conv.mode) ? conv.mode : 'legacy';
  const rawGroupMode = kind === 'group' && ['legacy', 'threaded', 'lifecycle'].includes(conv.groupModes?.[id])
    ? conv.groupModes[id]
    : null;
  const effectiveConvMode = kind === 'group' && conv.unifiedMode === false && rawGroupMode
    ? rawGroupMode
    : globalConvMode;

  const st = cfg?.store || {};
  const globalSliderPos = Number.isFinite(Number(st.contextSliderPos)) ? Number(st.contextSliderPos) : 100;
  const rawGroupPos = kind === 'group' && st.groupSliderPos && Object.hasOwn(st.groupSliderPos, id)
    && Number.isFinite(Number(st.groupSliderPos[id]))
    ? Number(st.groupSliderPos[id])
    : null;
  const effectiveSliderPos = kind === 'group' && st.unifiedTier === false && rawGroupPos !== null
    ? rawGroupPos
    : globalSliderPos;

  const tc = cfg?.timeControl || { enabled: false, schedule: { mode: 'deepseek-offpeak', windows: [] }, overrides: {} };
  const tcOverride = tc.overrides?.[key] || null;
  const tcLive = timeControlState(tc, key);

  const pxRatingsMap = options.pixivChatRatings || cfg?.pixiv?.chatRatings || {};
  const pxDefault = Array.isArray(cfg?.pixiv?.ratings) && cfg.pixiv.ratings.length ? cfg.pixiv.ratings : ['safe'];
  const pxOverride = Array.isArray(pxRatingsMap[key]) && pxRatingsMap[key].length ? pxRatingsMap[key] : null;

  const cc = cfg?.memory?.crossChat || {};
  const ccRule = cc.chats && Object.hasOwn(cc.chats, key) ? cc.chats[key] : null;

  return {
    conversation: {
      globalMode: globalConvMode,
      unifiedMode: conv.unifiedMode !== false,
      override: rawGroupMode,
      effectiveMode: effectiveConvMode
    },
    responseRate: {
      globalPos: globalSliderPos,
      unifiedTier: st.unifiedTier !== false,
      override: rawGroupPos,
      effectivePos: effectiveSliderPos
    },
    timeControl: {
      enabled: tc.enabled === true,
      globalSchedule: tc.schedule || { mode: 'deepseek-offpeak', windows: [] },
      override: tcOverride,
      active: tcLive.active,
      source: tcLive.source
    },
    pixivRatings: {
      defaultRatings: pxDefault,
      override: pxOverride,
      effectiveRatings: pxOverride || pxDefault
    },
    crossChat: {
      enabled: cc.enabled === true,
      globalPrivacy: cc.privacy === true,
      rule: ccRule
    }
  };
}

export function buildAccessCenterSnapshot(cfg = {}, options = {}) {
  const ownerUin = String(cfg?.admin?.ownerUin || '').trim();
  const allowGroups = normIds(cfg?.allow?.groups);
  const allowPrivate = normIds(cfg?.allow?.private);
  const denyGroups = normIds(cfg?.deny?.groups);
  const denyPrivate = normIds(cfg?.deny?.private);
  const jmLegacyGroups = readJmLegacyGroups(options);
  const getRuntime = options.getChatRuntime;

  const chats = {};
  for (const key of collectKnownChatKeys(cfg, options)) {
    const [kind, id] = key.split(':');
    const explicitAllow = (kind === 'group' ? allowGroups : allowPrivate).includes(id);
    const denied = (kind === 'group' ? denyGroups : denyPrivate).includes(id);
    const allowed = chatAllowed(key, cfg);
    const features = {};
    let enabledFeatureCount = 0;
    let attentionCount = 0;
    for (const featureId of SCOPED_FEATURE_IDS) {
      const status = evaluateChatFeature(cfg, key, featureId, options);
      features[featureId] = status;
      if (status.applicable && status.effective) enabledFeatureCount += 1;
      if (status.applicable && status.granted && !status.effective) attentionCount += 1;
    }
    chats[key] = {
      key,
      kind,
      id,
      base: {
        allowed,
        denied,
        explicitAllow,
        isOwner: kind === 'private' && Boolean(ownerUin) && id === ownerUin
      },
      features,
      enabledFeatureCount,
      attentionCount,
      behavior: buildChatBehaviorSnapshot(cfg, key, options),
      runtimeControl: typeof getRuntime === 'function' ? getRuntime(key) : null
    };
  }

  const chatValues = Object.values(chats);
  const enabledFeatures = FEATURE_CATALOG.filter((item) => readFeatureEnabled(cfg, item.id)).length;
  const attentionChats = chatValues.filter((c) => c.attentionCount > 0).length;

  return {
    base: {
      allowAllWhenEmpty: cfg?.allowAllWhenEmpty === true,
      ownerUin,
      allow: { groups: allowGroups, private: allowPrivate },
      deny: { groups: denyGroups, private: denyPrivate }
    },
    scopedFeatureIds: [...SCOPED_FEATURE_IDS],
    stats: {
      totalFeatures: FEATURE_CATALOG.length,
      enabledFeatures,
      allowGroups: allowGroups.length,
      allowPrivate: allowPrivate.length,
      denyGroups: denyGroups.length,
      denyPrivate: denyPrivate.length,
      attentionChats
    },
    jmLegacyGroups,
    jmLegacyMode: jmLegacyGroups.length > 0 ? 'allowlist' : 'all',
    globalBehavior: {
      conversationMode: ['legacy', 'threaded', 'lifecycle'].includes(cfg?.conversation?.mode) ? cfg.conversation.mode : 'legacy',
      unifiedMode: cfg?.conversation?.unifiedMode !== false,
      sliderPos: Number.isFinite(Number(cfg?.store?.contextSliderPos)) ? Number(cfg.store.contextSliderPos) : 100,
      unifiedTier: cfg?.store?.unifiedTier !== false,
      timeControlEnabled: cfg?.timeControl?.enabled === true,
      timeControlSchedule: cfg?.timeControl?.schedule || { mode: 'deepseek-offpeak', windows: [] },
      pixivRatings: Array.isArray(cfg?.pixiv?.ratings) && cfg.pixiv.ratings.length ? cfg.pixiv.ratings : ['safe'],
      crossChatEnabled: cfg?.memory?.crossChat?.enabled === true,
      crossChatPrivacy: cfg?.memory?.crossChat?.privacy === true
    },
    chats
  };
}

export function planGlobalTogglePatch(cfg = {}, featureId = '', enabled = false) {
  if (typeof enabled !== 'boolean') throw new Error('功能开关状态必须为布尔值');
  const meta = FEATURE_BY_ID.get(featureId);
  if (!meta) throw new Error(`未知功能：${featureId}`);
  if (!meta.hasGlobalToggle) throw new Error(`「${meta.name}」按会话单独授权，没有全局总开关`);
  if (featureId === 'daily-report' && enabled && !String(cfg?.admin?.ownerUin || '').trim()) {
    throw new Error('启用每晚汇报需要先配置全局管理员 QQ');
  }
  const key = meta.enabledKey || 'enabled';
  const patch = meta.nestedKey
    ? { [meta.configKey]: { [meta.nestedKey]: { [key]: enabled } } }
    : { [meta.configKey]: { [key]: enabled } };
  return {
    patch,
    note: `已${enabled ? '启用' : '关闭'}「${meta.name}」`,
    affectedFeatures: [featureId],
    affectedChats: []
  };
}

export function planBaseChatAccessPatch(cfg = {}, payload = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('基础聊天权限参数无效');
  }
  if (Object.hasOwn(payload, 'allowAllWhenEmpty')) {
    if (typeof payload.allowAllWhenEmpty !== 'boolean') throw new Error('allowAllWhenEmpty 必须为布尔值');
    return {
      patch: { allowAllWhenEmpty: payload.allowAllWhenEmpty },
      note: payload.allowAllWhenEmpty ? '已开启“白名单留空时允许所有会话”' : '已关闭“白名单留空时允许所有会话”',
      affectedFeatures: ['base'],
      affectedChats: ['*']
    };
  }
  const { key, kind, id } = assertValidTarget(payload.target);
  const mode = String(payload.mode || '').trim();
  if (!['allow', 'disallow', 'deny', 'undeny'].includes(mode)) {
    throw new Error(`不支持的基础聊天操作：${mode}`);
  }
  const owner = String(cfg?.admin?.ownerUin || '').trim();
  if (kind === 'private' && owner && id === owner && ['disallow', 'deny'].includes(mode)) {
    throw new Error('不能关闭或屏蔽全局管理员 QQ 的基础聊天权限');
  }
  const field = kind === 'group' ? 'groups' : 'private';
  const allow = new Set(normIds(cfg?.allow?.[field]));
  const deny = new Set(normIds(cfg?.deny?.[field]));
  const openWhenEmpty = cfg?.allowAllWhenEmpty === true;

  if (mode === 'allow') {
    if (allow.size || !openWhenEmpty) allow.add(id);
    deny.delete(id);
  } else if (mode === 'disallow') {
    if (openWhenEmpty) {
      // 开放模式下移除最后一个 allow 会导致放开全部会话，改由 deny 精准阻断。
      if (!(allow.size === 1 && allow.has(id))) allow.delete(id);
      deny.add(id);
    } else {
      allow.delete(id);
      deny.delete(id);
    }
  } else if (mode === 'deny') {
    if (!(openWhenEmpty && allow.size === 1 && allow.has(id))) allow.delete(id);
    deny.add(id);
  } else if (mode === 'undeny') {
    deny.delete(id);
  }

  const label = { allow: '放行基础聊天', disallow: '移出基础白名单', deny: '加入屏蔽黑名单', undeny: '移出屏蔽黑名单' }[mode];
  return {
    patch: { allow: { [field]: [...allow] }, deny: { [field]: [...deny] } },
    note: `${key} 已${label}`,
    affectedFeatures: ['base'],
    affectedChats: [key]
  };
}

export function planChatFeaturePatch(cfg = {}, target = '', featureId = '', enabled = false, options = {}) {
  if (typeof enabled !== 'boolean') throw new Error('功能授权状态必须为布尔值');
  const { key, kind, id } = assertValidTarget(target);
  const spec = SCOPED_FEATURE_SPECS[featureId];
  if (!spec) throw new Error(`该功能不支持按会话单独控制：${featureId}`);
  const summary = readFeatureScopeSummary(cfg, featureId, options);
  if (kind === 'private' && summary.privateMode === 'unsupported') {
    throw new Error(`「${spec.name}」仅支持群聊，不适用于私聊`);
  }

  let patch;
  if (spec.mode === 'jm-layered') {
    const allow = new Set(summary.allowedChats);
    const deny = new Set(summary.deniedChats);
    if (enabled) {
      deny.delete(key);
      // 私聊默认放行，无需显式写入 allowedChats，避免污染配置列表。
      if (kind === 'private') allow.delete(key);
      else allow.add(key);
    } else {
      allow.delete(key);
      deny.add(key);
    }
    patch = { jm: { allowedChats: [...allow], deniedChats: [...deny] } };
  } else if (spec.mode === 'allowlist-groups') {
    const value = spec.groupIdOnly ? id : key;
    const raw = spec.groupIdOnly ? summary.allowedGroups : summary.allowedGroups.map((gid) => `group:${gid}`);
    const values = new Set(raw);
    if (enabled) values.add(value);
    else values.delete(value);
    if (spec.maxGroups && values.size > spec.maxGroups) throw new Error(`「${spec.name}」最多支持 ${spec.maxGroups} 个群`);
    patch = { [spec.section]: { [spec.groupsField]: [...values] } };
  } else if (spec.mode === 'allowlist-groups-private-bool') {
    if (kind === 'private') {
      patch = { [spec.section]: { [spec.privateBoolField]: enabled } };
    } else {
      const values = new Set(summary.allowedGroups);
      if (enabled) values.add(id);
      else values.delete(id);
      patch = { [spec.section]: { [spec.groupsField]: [...values] } };
    }
  } else if (spec.mode === 'follow-groups-private-bool') {
    if (kind === 'private') {
      patch = { [spec.section]: { [spec.privateBoolField]: enabled } };
    } else if (summary.groupMode === 'allowlist') {
      const allow = new Set(summary.allowedGroups);
      const deny = new Set(summary.deniedGroups);
      if (enabled) { allow.add(id); deny.delete(id); }
      else { allow.delete(id); }
      patch = { [spec.section]: { [spec.groupsField]: [...allow], [spec.deniedGroupsField]: [...deny] } };
    } else {
      const deny = new Set(summary.deniedGroups);
      if (enabled) deny.delete(id);
      else deny.add(id);
      patch = { [spec.section]: { [spec.deniedGroupsField]: [...deny] } };
    }
  } else if (spec.mode === 'allowlist-chats') {
    const values = new Set([
      ...summary.allowedGroups.map((gid) => `group:${gid}`),
      ...summary.allowedPrivate.map((uid) => `private:${uid}`)
    ]);
    if (enabled) values.add(key);
    else values.delete(key);
    if (spec.maxChats && values.size > spec.maxChats) throw new Error(`「${spec.name}」最多支持 ${spec.maxChats} 个会话`);
    patch = { [spec.section]: { [spec.chatsField]: [...values] } };
  } else if (spec.mode === 'trpg-split') {
    const field = kind === 'group' ? spec.groupsField : spec.privateField;
    const values = new Set(kind === 'group' ? summary.allowedGroups : summary.allowedPrivate);
    if (enabled) values.add(id);
    else values.delete(id);
    patch = { [spec.section]: { [field]: [...values] } };
  } else {
    throw new Error(`未支持的权限存储模式：${spec.mode}`);
  }

  return {
    patch,
    note: `${key} 的「${spec.name}」已${enabled ? '授权开启' : '取消授权'}`,
    affectedFeatures: [featureId],
    affectedChats: [key]
  };
}

export function planFeatureScopePatch(cfg = {}, featureId = '', scopeInput = {}, options = {}) {
  const spec = SCOPED_FEATURE_SPECS[featureId];
  if (!spec) throw new Error(`该功能不支持独立白名单配置：${featureId}`);
  if (!scopeInput || typeof scopeInput !== 'object' || Array.isArray(scopeInput)) {
    throw new Error('功能范围配置必须是对象');
  }
  const secPatch = {};
  const maxGroups = spec.maxGroups || 500;
  const validateGroupIds = (raw) => {
    if (!Array.isArray(raw) || raw.length > maxGroups || raw.some((id) => !CHAT_ID_PATTERN.test(String(id || '')))) {
      throw new Error(`群号列表格式无效（须为 5–15 位数字，最多 ${maxGroups} 项）`);
    }
    return [...new Set(raw.map(String))];
  };
  const validatePrivateIds = (raw, max = 500) => {
    if (!Array.isArray(raw) || raw.length > max || raw.some((id) => !CHAT_ID_PATTERN.test(String(id || '')))) {
      throw new Error(`QQ 号列表格式无效（须为 5–15 位数字，最多 ${max} 项）`);
    }
    return [...new Set(raw.map(String))];
  };

  if (spec.mode === 'allowlist-groups') {
    if (!Object.hasOwn(scopeInput, 'allowedGroups')) {
      throw new Error('缺少群号列表（allowedGroups）');
    }
    const ids = validateGroupIds(scopeInput.allowedGroups);
    secPatch[spec.groupsField] = spec.groupIdOnly ? ids : ids.map((id) => `group:${id}`);
  } else if (spec.mode === 'allowlist-groups-private-bool') {
    if (Object.hasOwn(scopeInput, 'allowedGroups')) {
      secPatch[spec.groupsField] = validateGroupIds(scopeInput.allowedGroups);
    }
    if (Object.hasOwn(scopeInput, 'allowPrivate')) {
      if (typeof scopeInput.allowPrivate !== 'boolean') throw new Error('私聊开关必须为布尔值');
      secPatch[spec.privateBoolField] = scopeInput.allowPrivate;
    }
  } else if (spec.mode === 'follow-groups-private-bool') {
    if (Object.hasOwn(scopeInput, 'groupScope')) {
      if (!['all', 'allowlist'].includes(scopeInput.groupScope)) throw new Error('群范围模式仅支持 all 或 allowlist');
      secPatch[spec.scopeField] = scopeInput.groupScope;
    }
    if (Object.hasOwn(scopeInput, 'allowedGroups')) {
      secPatch[spec.groupsField] = validateGroupIds(scopeInput.allowedGroups);
    }
    if (Object.hasOwn(scopeInput, 'deniedGroups')) {
      secPatch[spec.deniedGroupsField] = validateGroupIds(scopeInput.deniedGroups);
    }
    if (Object.hasOwn(scopeInput, 'allowPrivate')) {
      if (typeof scopeInput.allowPrivate !== 'boolean') throw new Error('私聊开关必须为布尔值');
      secPatch[spec.privateBoolField] = scopeInput.allowPrivate;
    }
  } else if (spec.mode === 'allowlist-chats') {
    const hasGroups = Object.hasOwn(scopeInput, 'allowedGroups');
    const hasPrivates = Object.hasOwn(scopeInput, 'allowedPrivate');
    if (!hasGroups && !hasPrivates) {
      throw new Error('缺少会话白名单（allowedGroups 或 allowedPrivate）');
    }
    const currentSummary = readFeatureScopeSummary(cfg, featureId, options);
    const groups = hasGroups ? validateGroupIds(scopeInput.allowedGroups) : currentSummary.allowedGroups;
    const privates = hasPrivates ? validatePrivateIds(scopeInput.allowedPrivate) : currentSummary.allowedPrivate;
    const merged = [...groups.map((id) => `group:${id}`), ...privates.map((id) => `private:${id}`)];
    if (spec.maxChats && merged.length > spec.maxChats) {
      throw new Error(`「${spec.name}」最多支持 ${spec.maxChats} 个会话`);
    }
    secPatch[spec.chatsField] = merged;
  } else if (spec.mode === 'trpg-split') {
    if (Object.hasOwn(scopeInput, 'allowedGroups')) secPatch[spec.groupsField] = validateGroupIds(scopeInput.allowedGroups);
    if (Object.hasOwn(scopeInput, 'allowedPrivate')) secPatch[spec.privateField] = validatePrivateIds(scopeInput.allowedPrivate);
  } else if (spec.mode === 'jm-layered') {
    const hasUpdate = Array.isArray(scopeInput.groupUpdates)
      || Array.isArray(scopeInput.privateUpdates)
      || Array.isArray(scopeInput.allowedChats)
      || Array.isArray(scopeInput.deniedChats);
    if (!hasUpdate) throw new Error('缺少 JM 会话范围变更项');
    const legacyGroups = readJmLegacyGroups(options);
    const legacyMode = legacyGroups.length > 0 ? 'allowlist' : 'all';
    const currentSummary = readFeatureScopeSummary(cfg, 'jm', options);
    const nextAllowed = new Set(currentSummary.allowedChats);
    const nextDenied = new Set(currentSummary.deniedChats);
    if (Array.isArray(scopeInput.groupUpdates)) {
      for (const item of scopeInput.groupUpdates) {
        const gid = String(item?.id || '').trim();
        if (!CHAT_ID_PATTERN.test(gid)) throw new Error(`无效群号：${gid}`);
        const key = `group:${gid}`;
        const allow = item?.enabled === true;
        if (allow) {
          nextDenied.delete(key);
          if (legacyMode === 'allowlist' && !legacyGroups.includes(gid)) nextAllowed.add(key);
          else nextAllowed.delete(key);
        } else {
          nextAllowed.delete(key);
          if (legacyMode === 'all' || legacyGroups.includes(gid)) nextDenied.add(key);
          else nextDenied.delete(key);
        }
      }
    }
    if (Array.isArray(scopeInput.privateUpdates)) {
      for (const item of scopeInput.privateUpdates) {
        const uid = String(item?.id || '').trim();
        if (!CHAT_ID_PATTERN.test(uid)) throw new Error(`无效 QQ 号：${uid}`);
        const key = `private:${uid}`;
        // JM 私聊默认全放行，开启时只需清掉拒绝与冗余白名单覆盖，避免把全部好友写爆 allowedChats。
        if (item?.enabled === true) { nextDenied.delete(key); nextAllowed.delete(key); }
        else { nextAllowed.delete(key); nextDenied.add(key); }
      }
    }
    if (Array.isArray(scopeInput.allowedChats)) {
      const cleaned = normChatKeys(scopeInput.allowedChats);
      nextAllowed.clear();
      for (const k of cleaned) nextAllowed.add(k);
    }
    if (Array.isArray(scopeInput.deniedChats)) {
      const cleaned = normChatKeys(scopeInput.deniedChats);
      nextDenied.clear();
      for (const k of cleaned) nextDenied.add(k);
    }
    secPatch.allowedChats = [...nextAllowed];
    secPatch.deniedChats = [...nextDenied];
  }

  if (!Object.keys(secPatch).length) {
    throw new Error('没有需要保存的会话范围变更');
  }

  return {
    patch: { [spec.section]: secPatch },
    note: `已保存「${spec.name}」的会话范围`,
    affectedFeatures: [featureId],
    affectedChats: ['*']
  };
}

export function planChatBehaviorPatch(cfg = {}, target = '', input = {}, options = {}) {
  const { key, kind, id } = assertValidTarget(target);
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('会话行为参数必须是对象');
  }
  const patch = {};
  const notes = [];

  if (Object.hasOwn(input, 'conversationMode')) {
    if (kind !== 'group') throw new Error('对话模式覆盖仅适用于群聊');
    const mode = String(input.conversationMode || 'inherit');
    const nextMap = { ...(cfg?.conversation?.groupModes || {}) };
    if (mode === 'inherit') {
      delete nextMap[id];
      patch.conversation = { groupModes: { __replace__: nextMap } };
    } else if (['legacy', 'threaded', 'lifecycle'].includes(mode)) {
      nextMap[id] = mode;
      patch.conversation = { unifiedMode: false, groupModes: { __replace__: nextMap } };
      if (cfg?.conversation?.unifiedMode !== false) notes.push('已自动开启分群对话模式');
    } else {
      throw new Error(`无效对话模式：${mode}`);
    }
  }

  if (Object.hasOwn(input, 'sliderPos')) {
    if (kind !== 'group') throw new Error('响应概率覆盖仅适用于群聊');
    const nextMap = { ...(cfg?.store?.groupSliderPos || {}) };
    if (input.sliderPos === null || input.sliderPos === 'inherit' || input.sliderPos === '') {
      delete nextMap[id];
      patch.store = { groupSliderPos: { __replace__: nextMap } };
    } else {
      const pos = Number(input.sliderPos);
      if (!Number.isFinite(pos) || pos < 0 || pos > 100) throw new Error('响应概率须在 0 到 100 之间');
      nextMap[id] = Math.round(pos * 2) / 2;
      patch.store = { unifiedTier: false, groupSliderPos: { __replace__: nextMap } };
      if (cfg?.store?.unifiedTier !== false) notes.push('已自动开启分群响应概率');
    }
  }

  if (Object.hasOwn(input, 'timeControl')) {
    const rule = input.timeControl;
    const nextOverrides = structuredClone(cfg?.timeControl?.overrides || {});
    if (!rule || rule.mode === 'inherit') {
      delete nextOverrides[key];
    } else if (['always', 'deepseek-offpeak', 'custom'].includes(rule.mode)) {
      const windows = rule.mode === 'custom' ? (Array.isArray(rule.windows) ? rule.windows : []) : [];
      nextOverrides[key] = { mode: rule.mode, windows };
    } else {
      throw new Error(`无效时间规则模式：${rule.mode}`);
    }
    patch.timeControl = {
      ...(cfg?.timeControl || { enabled: false, schedule: { mode: 'deepseek-offpeak', windows: [] } }),
      overrides: { __replace__: nextOverrides }
    };
  }

  if (Object.hasOwn(input, 'pixivRatings')) {
    const currentRatings = structuredClone(options.pixivChatRatings || cfg?.pixiv?.chatRatings || {});
    const val = input.pixivRatings;
    if (val === null || val === 'inherit') {
      delete currentRatings[key];
    } else if (validRatings(val)) {
      currentRatings[key] = [...new Set(val)];
    } else {
      throw new Error('Pixiv 分级须至少勾选一项有效分级（safe / r18 / r18g）');
    }
    patch.pixiv = {
      ...(patch.pixiv || {}),
      chatRatings: { __replace__: currentRatings },
      chatRatingsMigrated: true
    };
  }

  if (Object.hasOwn(input, 'crossChat')) {
    const nextChats = structuredClone(cfg?.memory?.crossChat?.chats || {});
    const val = input.crossChat;
    if (val === null || val === 'inherit') {
      delete nextChats[key];
    } else if (val && typeof val === 'object' && !Array.isArray(val)) {
      nextChats[key] = {
        allowSource: val.allowSource !== false,
        allowTarget: val.allowTarget !== false,
        privacy: val.privacy === true
      };
    } else {
      throw new Error('跨对话回忆规则无效');
    }
    patch.memory = {
      ...(patch.memory || {}),
      crossChat: {
        chats: { __replace__: nextChats }
      }
    };
  }

  if (!Object.keys(patch).length) throw new Error('没有需要保存的行为参数变更');
  return {
    patch,
    note: `已保存 ${key} 的行为参数${notes.length ? `（${notes.join('，')}）` : ''}`,
    affectedFeatures: ['behavior'],
    affectedChats: [key]
  };
}
