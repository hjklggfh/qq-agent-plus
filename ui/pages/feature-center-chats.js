import { api } from '../core/api.js';
import { TIME_DAYS, TIME_RULE_LABELS } from '../core/constants.js';
import { askForConfirmation } from '../core/dom-util.js';
import { esc } from '../core/dom.js';
import { FEATURE_CATALOG, SCOPED_FEATURE_IDS } from '../core/feature-catalog.js';
import { state } from '../core/state.js';
import {
  baseBadgeHtml,
  buildUnifiedChatDirectory,
  describeReasonList
} from './feature-center-directory.js';

const CONV_MODE_LABELS = {
  legacy: '传统触发',
  threaded: '参与者续接',
  lifecycle: '完整生命周期'
};

const SOURCE_LABELS = {
  allowlist: '白名单',
  'follow-all': '跟随全部群',
  denied: '已单群排除',
  'jm-legacy': 'JM 旧群名单',
  'jm-default-all': 'JM 默认全群',
  'jm-default-private': 'JM 私聊默认',
  'jm-override-allow': 'JM 覆盖授权',
  'jm-override-deny': 'JM 覆盖禁用',
  'private-global': '全局私聊开关',
  none: ''
};

function featureMeta(id) {
  return FEATURE_CATALOG.find((item) => item.id === id);
}

function fallbackFeatureStatus(chat, feature, featuresById = null) {
  const s = feature?.scopeSummary;
  const globalEnabled = feature?.hasGlobalToggle === false ? true : feature?.enabled === true;
  const parentFeatureId = feature?.id === 'jm-rank-push' ? 'jm' : '';
  const parentEnabled = parentFeatureId ? (featuresById?.get(parentFeatureId)?.enabled === true) : true;
  const baseAllowed = chat.base.allowed;
  const baseDenied = chat.base.denied;
  if (!s) {
    return { applicable: false, granted: false, effective: false, globalEnabled, parentEnabled, parentFeatureId, baseAllowed, baseDenied, source: 'none', privateGlobalControlled: false, reasons: [] };
  }
  if (chat.kind === 'private' && s.privateMode === 'unsupported') {
    return { applicable: false, granted: false, effective: false, globalEnabled, parentEnabled, parentFeatureId, baseAllowed, baseDenied, source: 'unsupported', privateGlobalControlled: false, reasons: ['unsupported-private'] };
  }
  let granted = false;
  let source = 'none';
  let privateGlobalControlled = false;
  if (s.mode === 'jm-layered') {
    if (chat.kind === 'group') {
      if ((s.deniedGroups || []).includes(chat.id)) { granted = false; source = 'jm-override-deny'; }
      else if ((s.allowedGroups || []).includes(chat.id)) { granted = true; source = s.groupMode === 'jm-legacy-allowlist' ? 'jm-legacy' : 'jm-override-allow'; }
      else if (s.groupMode === 'jm-legacy-all') { granted = true; source = 'jm-default-all'; }
    } else if ((s.deniedPrivate || []).includes(chat.id)) {
      granted = false; source = 'jm-override-deny';
    } else {
      granted = true; source = 'jm-default-private';
    }
  } else if (chat.kind === 'group') {
    if (s.groupMode === 'all') {
      if ((s.deniedGroups || []).includes(chat.id)) { granted = false; source = 'denied'; }
      else { granted = true; source = 'follow-all'; }
    } else if ((s.allowedGroups || []).includes(chat.id)) {
      granted = true; source = 'allowlist';
    }
  } else if (s.privateMode === 'bool') {
    granted = s.allowPrivate === true;
    source = granted ? 'private-global' : 'none';
    privateGlobalControlled = true;
  } else if (s.privateMode === 'list') {
    granted = (s.allowedPrivate || []).includes(chat.id);
    source = granted ? 'allowlist' : 'none';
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
  return {
    applicable: true,
    granted,
    effective: granted && globalEnabled && parentEnabled && baseAllowed,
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

function chatFeatureState(chat, featureId, featuresById) {
  if (chat.features && Object.hasOwn(chat.features, featureId)) return chat.features[featureId];
  return fallbackFeatureStatus(chat, featuresById.get(featureId), featuresById);
}

function renderStatusPill(status) {
  if (!status.applicable) return '<span class="fc-pill fc-pill-muted">不适用</span>';
  if (status.effective) return '<span class="fc-pill fc-pill-ok">已生效</span>';
  if (status.granted) {
    const why = [];
    if (status.parentEnabled === false || (status.reasons || []).includes('parent-disabled')) {
      const parentName = status.parentFeatureId ? (featureMeta(status.parentFeatureId)?.shortName || status.parentFeatureId) : '父功能';
      why.push(`${parentName}总开关已关`);
    }
    if (!status.globalEnabled) why.push('总开关已关');
    if (status.baseDenied) why.push('已被黑名单屏蔽');
    else if (!status.baseAllowed) why.push('基础聊天未放行');
    return `<span class="fc-pill fc-pill-warn">未生效：${esc(why.join(' · ') || '受前置条件限制')}</span>`;
  }
  if (status.source === 'denied' || status.source === 'jm-override-deny') {
    return '<span class="fc-pill fc-pill-muted">已独立关闭</span>';
  }
  return '<span class="fc-pill fc-pill-muted">未授权</span>';
}

function renderTimeWindowRow(window = { days: [1, 2, 3, 4, 5], start: '18:00', end: '24:00' }, index = 0) {
  return `<div class="tc-window fc-tc-window" data-index="${index}">
    <div class="tc-days">${TIME_DAYS.map((label, i) =>
      `<label><input type="checkbox" data-day="${i + 1}" ${(window.days || []).includes(i + 1) ? 'checked' : ''} />${label}</label>`
    ).join('')}</div>
    <div class="field"><label>开始</label><input class="fc-tc-start" type="time" value="${esc(window.start || '00:00')}" /></div>
    <div class="field"><label>结束</label><input class="fc-tc-end" type="text" inputmode="numeric" value="${esc(window.end || '24:00')}" placeholder="24:00" /></div>
    <button type="button" class="icon-btn fc-tc-remove" title="删除时间段" aria-label="删除时间段">×</button>
  </div>`;
}

function renderBehaviorCard(chat, access) {
  const g = access?.globalBehavior || {};
  const b = chat.behavior || {
    conversation: { globalMode: g.conversationMode || 'legacy', unifiedMode: g.unifiedMode !== false, override: null, effectiveMode: g.conversationMode || 'legacy' },
    responseRate: { globalPos: g.sliderPos ?? 100, unifiedTier: g.unifiedTier !== false, override: null, effectivePos: g.sliderPos ?? 100 },
    timeControl: { enabled: g.timeControlEnabled === true, globalSchedule: g.timeControlSchedule || { mode: 'deepseek-offpeak', windows: [] }, override: null, active: true },
    pixivRatings: { defaultRatings: g.pixivRatings || ['safe'], override: null, effectiveRatings: g.pixivRatings || ['safe'] },
    crossChat: { enabled: g.crossChatEnabled === true, globalPrivacy: g.crossChatPrivacy === true, rule: null }
  };

  const convValue = b.conversation.override || 'inherit';
  const rateInherited = b.responseRate.override === null || b.responseRate.override === undefined;
  const rateVal = rateInherited ? b.responseRate.globalPos : b.responseRate.override;
  const tcMode = b.timeControl.override?.mode || 'inherit';
  const tcWindows = b.timeControl.override?.windows || [];
  const pxInherited = !b.pixivRatings.override;
  const pxSelected = b.pixivRatings.override || b.pixivRatings.defaultRatings || ['safe'];
  const ccInherited = !b.crossChat.rule;
  const ccRule = b.crossChat.rule || { allowSource: true, allowTarget: true, privacy: false };

  return `<section class="fc-panel-card" id="fc-behavior-card">
    <div class="fc-panel-head">
      <div><h4>本会话行为参数汇总</h4><p class="hint" style="margin:2px 0 0">统一管理当前会话的对话模式、响应概率、活跃时段、Pixiv 分级与跨对话隐私，与各独立设置页双向同步。</p></div>
    </div>
    <div class="fc-behavior-grid">
      ${chat.kind === 'group' ? `
      <div class="fc-behavior-item">
        <div class="fc-behavior-title"><strong>对话模式</strong><span class="fc-pill fc-pill-muted">生效：${esc(CONV_MODE_LABELS[b.conversation.effectiveMode] || b.conversation.effectiveMode)}</span></div>
        <select id="fc-beh-conv">
          <option value="inherit" ${convValue === 'inherit' ? 'selected' : ''}>跟随全局（${esc(CONV_MODE_LABELS[b.conversation.globalMode] || b.conversation.globalMode)}）</option>
          <option value="legacy" ${convValue === 'legacy' ? 'selected' : ''}>传统触发</option>
          <option value="threaded" ${convValue === 'threaded' ? 'selected' : ''}>参与者续接</option>
          <option value="lifecycle" ${convValue === 'lifecycle' ? 'selected' : ''}>完整生命周期</option>
        </select>
        ${b.conversation.unifiedMode && b.conversation.override ? '<p class="hint">当前全局仍勾选「统一对话模式」，保存本项会自动开启分群模式使覆盖生效。</p>' : '<p class="hint">设为独立模式时会自动关闭全局统一锁定，其他未设群仍跟随全局。</p>'}
      </div>
      <div class="fc-behavior-item">
        <div class="fc-behavior-title"><strong>响应概率</strong><span class="fc-pill fc-pill-muted">生效：${esc(String(b.responseRate.effectivePos))}%</span></div>
        <label class="checkbox-row" style="margin:4px 0"><input type="checkbox" id="fc-beh-rate-inherit" ${rateInherited ? 'checked' : ''} /><span>跟随全局（${esc(String(b.responseRate.globalPos))}%）</span></label>
        <div class="fc-rate-row" id="fc-beh-rate-wrap" ${rateInherited ? 'style="opacity:.55"' : ''}>
          <input type="range" id="fc-beh-rate-range" min="0" max="100" step="0.5" value="${esc(String(rateVal))}" ${rateInherited ? 'disabled' : ''} />
          <input type="number" id="fc-beh-rate-num" min="0" max="100" step="0.5" value="${esc(String(rateVal))}" style="width:76px" ${rateInherited ? 'disabled' : ''} />
          <span class="muted">%</span>
        </div>
        ${b.responseRate.unifiedTier && !rateInherited ? '<p class="hint">全局统一响应概率当前已开启，保存本项会自动解锁分群覆盖。</p>' : '<p class="hint">0% = 仅回 @/关键词；100% = 全响应。</p>'}
      </div>` : ''}

      <div class="fc-behavior-item">
        <div class="fc-behavior-title"><strong>时间控制</strong><span class="fc-pill ${b.timeControl.enabled ? (b.timeControl.active ? 'fc-pill-ok' : 'fc-pill-warn') : 'fc-pill-muted'}">${b.timeControl.enabled ? (b.timeControl.active ? '当前活跃' : '当前仅记录') : '全局时间控制未启用'}</span></div>
        <select id="fc-beh-tc-mode">
          <option value="inherit" ${tcMode === 'inherit' ? 'selected' : ''}>跟随全局（${esc(TIME_RULE_LABELS[b.timeControl.globalSchedule?.mode] || '非高峰')}）</option>
          <option value="always" ${tcMode === 'always' ? 'selected' : ''}>始终活跃</option>
          <option value="deepseek-offpeak" ${tcMode === 'deepseek-offpeak' ? 'selected' : ''}>DeepSeek 非高峰时段</option>
          <option value="custom" ${tcMode === 'custom' ? 'selected' : ''}>自定义时间段</option>
        </select>
        <div id="fc-beh-tc-custom" ${tcMode === 'custom' ? '' : 'hidden'}>
          <div id="fc-beh-tc-windows">${(tcWindows.length ? tcWindows : [{ days: [1, 2, 3, 4, 5], start: '18:00', end: '24:00' }]).map((w, i) => renderTimeWindowRow(w, i)).join('')}</div>
          <button type="button" class="btn btn-small" id="fc-beh-tc-add">+ 添加时间段</button>
        </div>
      </div>

      <div class="fc-behavior-item">
        <div class="fc-behavior-title"><strong>Pixiv 内容分级</strong><span class="fc-pill fc-pill-muted">生效：${esc((b.pixivRatings.effectiveRatings || ['safe']).map((r) => (r === 'safe' ? '全年龄' : r.toUpperCase())).join(' / '))}</span></div>
        <label class="checkbox-row" style="margin:4px 0"><input type="checkbox" id="fc-beh-px-inherit" ${pxInherited ? 'checked' : ''} /><span>跟随全局默认（${esc((b.pixivRatings.defaultRatings || ['safe']).map((r) => (r === 'safe' ? '全年龄' : r.toUpperCase())).join(' / '))}）</span></label>
        <div class="fc-inline-checks" id="fc-beh-px-wrap" ${pxInherited ? 'style="opacity:.55"' : ''}>
          ${[['safe', '全年龄'], ['r18', 'R18'], ['r18g', 'R18G']].map(([r, label]) =>
            `<label><input type="checkbox" class="fc-beh-px-cb" value="${r}" ${pxSelected.includes(r) ? 'checked' : ''} ${pxInherited ? 'disabled' : ''} /> ${label}</label>`
          ).join('')}
        </div>
      </div>

      <div class="fc-behavior-item">
        <div class="fc-behavior-title"><strong>跨对话回忆隐私</strong><span class="fc-pill ${b.crossChat.globalPrivacy ? 'fc-pill-warn' : b.crossChat.enabled ? 'fc-pill-ok' : 'fc-pill-muted'}">${b.crossChat.globalPrivacy ? '全局隐私已开启' : b.crossChat.enabled ? '跨聊回忆已开' : '跨聊回忆未开'}</span></div>
        <label class="checkbox-row" style="margin:4px 0"><input type="checkbox" id="fc-beh-cc-inherit" ${ccInherited ? 'checked' : ''} /><span>跟随全局默认规则</span></label>
        <div class="fc-inline-checks" id="fc-beh-cc-wrap" ${ccInherited ? 'style="opacity:.55"' : ''}>
          <label><input type="checkbox" id="fc-beh-cc-source" ${ccRule.allowSource !== false ? 'checked' : ''} ${ccInherited ? 'disabled' : ''} /> 提供回忆</label>
          <label><input type="checkbox" id="fc-beh-cc-target" ${ccRule.allowTarget !== false ? 'checked' : ''} ${ccInherited ? 'disabled' : ''} /> 使用别处回忆</label>
          <label><input type="checkbox" id="fc-beh-cc-privacy" ${ccRule.privacy === true ? 'checked' : ''} ${ccInherited ? 'disabled' : ''} /> 独立隐私</label>
        </div>
      </div>
    </div>
    <div class="fc-scope-actions" style="margin-top:12px">
      <button type="button" class="btn btn-primary btn-small" id="fc-behavior-save">保存行为参数</button>
      <button type="button" class="btn btn-small" id="fc-behavior-reset">全部恢复跟随全局</button>
      <span id="fc-behavior-result" class="muted" role="status"></span>
    </div>
  </section>`;
}

function renderChatDetailPanel(chat, featuresById, access) {
  if (!chat) {
    return '<div class="empty-hint">← 请从左侧选择一个群或私聊会话，或手动添加账号</div>';
  }
  const rt = chat.runtimeControl || null;
  const rtMode = rt?.mode || (chat.kind === 'private' ? 'normal' : 'auto');
  const showGroupRuntime = chat.kind === 'group' && state.config?.incidentPilot?.enabled === true;

  const applicableIds = SCOPED_FEATURE_IDS.filter((fid) => {
    const st = chatFeatureState(chat, fid, featuresById, access);
    return st.applicable;
  });
  const perChatIds = chat.kind === 'private'
    ? applicableIds.filter((fid) => !chatFeatureState(chat, fid, featuresById, access).privateGlobalControlled)
    : applicableIds;
  const globalPrivateIds = chat.kind === 'private'
    ? applicableIds.filter((fid) => chatFeatureState(chat, fid, featuresById, access).privateGlobalControlled)
    : [];

  const renderFeatureRow = (fid, isGlobalPrivate = false) => {
    const meta = featureMeta(fid);
    const st = chatFeatureState(chat, fid, featuresById, access);
    const srcText = SOURCE_LABELS[st.source] || '';
    const needParentFix = st.granted && st.parentEnabled === false && Boolean(st.parentFeatureId);
    const parentLabel = st.parentFeatureId ? (featureMeta(st.parentFeatureId)?.shortName || st.parentFeatureId) : '父功能';
    const needGlobalFix = st.granted && !st.globalEnabled && meta?.hasGlobalToggle !== false;
    const needBaseFix = st.granted && !st.baseAllowed && !st.baseDenied;
    return `<div class="fc-chat-feat-row" data-feature-row="${esc(fid)}">
      <div class="fc-chat-feat-info">
        <div class="fc-chat-feat-head">
          <strong>${esc(meta?.name || fid)}</strong>
          ${renderStatusPill(st)}
          ${srcText ? `<span class="fc-source-tag">${esc(srcText)}</span>` : ''}
        </div>
        <small class="muted">${esc(meta?.description || '')}${isGlobalPrivate ? '（此项为全局私聊开关，影响所有允许私聊的好友）' : ''}</small>
      </div>
      <div class="fc-chat-feat-actions">
        ${needParentFix ? `<button type="button" class="btn btn-small" data-quick-global-enable="${esc(st.parentFeatureId)}">开启${esc(parentLabel)}总开关</button>` : ''}
        ${needGlobalFix ? `<button type="button" class="btn btn-small" data-quick-global-enable="${esc(fid)}">开启总开关</button>` : ''}
        ${needBaseFix ? `<button type="button" class="btn btn-small" data-quick-base-allow="${esc(chat.key)}">放行基础聊天</button>` : ''}
        <button type="button" class="btn btn-small" data-feature-open="${esc(fid)}">高级</button>
        <label class="fc-switch" title="${st.granted ? '取消本会话授权' : '授权本会话使用'}">
          <input type="checkbox" class="fc-chat-feat-toggle" data-target="${esc(chat.key)}" data-feature="${esc(fid)}" ${st.granted ? 'checked' : ''} />
          <span class="fc-switch-track"></span>
        </label>
      </div>
    </div>`;
  };

  return `<div class="fc-chat-detail-inner" data-selected-chat="${esc(chat.key)}">
    <button type="button" class="btn btn-small fc-mobile-back" id="fc-mobile-back-chats">← 返回会话列表</button>
    <section class="fc-panel-card">
      <div class="fc-panel-head">
        <div>
          <h3>${esc(chat.name)} <code class="fc-chat-key">${esc(chat.key)}</code></h3>
          <div class="fc-badge-row">
            ${baseBadgeHtml(chat)}
            ${chat.inOnebot ? '<span class="fc-pill fc-pill-muted">在当前 QQ 列表</span>' : '<span class="fc-pill fc-pill-muted">本地已配置 / 未在实时列表</span>'}
            ${chat.attentionCount ? `<span class="fc-pill fc-pill-warn">${chat.attentionCount} 项未生效</span>` : ''}
          </div>
        </div>
      </div>
      <div class="fc-base-controls">
        <label class="fc-base-toggle-label">
          <span>基础聊天白名单</span>
          <label class="fc-switch">
            <input type="checkbox" id="fc-detail-base-allow" data-target="${esc(chat.key)}" ${chat.base.allowed ? 'checked' : ''} ${chat.base.isOwner ? 'disabled' : ''} />
            <span class="fc-switch-track"></span>
          </label>
        </label>
        ${chat.base.isOwner
          ? '<span class="hint" style="margin:0">全局管理员 QQ 始终保持私聊放行，不可关闭或屏蔽。</span>'
          : `<button type="button" class="btn btn-small ${chat.base.denied ? '' : 'btn-danger'}" id="fc-detail-base-deny" data-target="${esc(chat.key)}" data-denied="${chat.base.denied ? '1' : '0'}">${chat.base.denied ? '移出黑名单 (deny)' : '加入黑名单 (deny)'}</button>`}
        ${chat.kind === 'private' ? `<label class="fc-runtime-inline"><span>私聊运行模式</span>
          <select id="fc-detail-runtime-mode" data-target="${esc(chat.key)}" data-version="${esc(String(rt?.version ?? 0))}">
            <option value="normal" ${rtMode === 'normal' ? 'selected' : ''}>正常模式（AI + 功能）</option>
            <option value="functions" ${rtMode === 'functions' ? 'selected' : ''}>仅功能模式（跳过 AI，保留指令）</option>
            <option value="blocked" ${rtMode === 'blocked' ? 'selected' : ''}>完全阻塞</option>
          </select></label>` : ''}
        ${showGroupRuntime ? `<label class="fc-runtime-inline"><span>群异常控制</span>
          <select id="fc-detail-runtime-mode" data-target="${esc(chat.key)}" data-version="${esc(String(rt?.version ?? 0))}">
            <option value="auto" ${rtMode === 'auto' ? 'selected' : ''}>自动处理（推荐）</option>
            <option value="blocked" ${rtMode === 'blocked' ? 'selected' : ''}>阻塞会话</option>
            <option value="continue" ${rtMode === 'continue' ? 'selected' : ''}>继续处理新消息</option>
          </select></label>` : ''}
      </div>
      <p id="fc-detail-note" class="hint" role="status" style="margin:6px 0 0"></p>
    </section>

    <section class="fc-panel-card">
      <div class="fc-panel-head">
        <div><h4>${chat.kind === 'group' ? '本群功能权限（即时保存）' : '本私聊独立授权功能（即时保存）'}</h4>
          <p class="hint" style="margin:2px 0 0">${chat.kind === 'group'
            ? '切换开关立即落盘生效；若某项显示“未生效”，可点击右侧快捷按钮一键补齐前置开关。'
            : '下列 3 项支持按单个 QQ 号独立授权或排除。'}</p></div>
      </div>
      <div class="fc-chat-feat-list">${perChatIds.map((fid) => renderFeatureRow(fid, false)).join('')}</div>
      ${globalPrivateIds.length ? `
        <h4 style="margin:14px 0 6px">全局私聊功能开关（影响全部允许私聊的好友）</h4>
        <div class="fc-chat-feat-list">${globalPrivateIds.map((fid) => renderFeatureRow(fid, true)).join('')}</div>` : ''}
    </section>

    ${renderBehaviorCard(chat, access)}
  </div>`;
}

function renderMatrixRowsHtml(filtered, cols, featuresById, access) {
  return filtered.map((g) => {
    const baseCell = g.base.denied
      ? `<button type="button" class="fc-cell-btn is-denied" data-matrix-base="${esc(g.key)}" data-next="undeny" title="已被黑名单(deny)屏蔽，点击移出黑名单">✕</button>`
      : g.base.allowed
        ? `<button type="button" class="fc-cell-btn is-ok" data-matrix-base="${esc(g.key)}" data-next="disallow" title="基础聊天已放行，点击关闭">✓</button>`
        : `<button type="button" class="fc-cell-btn is-off" data-matrix-base="${esc(g.key)}" data-next="allow" title="基础聊天未放行，点击放行">—</button>`;

    const featCells = cols.map((col) => {
      const st = chatFeatureState(g, col.id, featuresById, access);
      const cls = st.effective ? 'is-ok' : st.granted ? 'is-warn' : 'is-off';
      const glyph = st.effective ? '✓' : st.granted ? '!' : '—';
      const reasonText = describeReasonList(st.reasons);
      const title = `${g.name} · ${col.name}：${st.effective ? '已生效（点击关闭）' : st.granted ? `已授权但未生效（${reasonText}；点击取消授权）` : '未授权（点击授权）'}`;
      return `<td><button type="button" class="fc-cell-btn ${cls}" data-matrix-chat="${esc(g.key)}" data-matrix-feature="${esc(col.id)}" data-granted="${st.granted ? '1' : '0'}" title="${esc(title)}">${glyph}</button></td>`;
    }).join('');

    return `<tr>
      <th class="fc-matrix-sticky">
        <button type="button" class="fc-matrix-group-link" data-matrix-open-detail="${esc(g.key)}" title="查看该群完整设置与行为参数">
          <strong>${esc(g.name)}</strong><small>${esc(g.id)}</small>
        </button>
      </th>
      <td>${baseCell}</td>
      ${featCells}
    </tr>`;
  }).join('') || '<tr><td colspan="15" class="muted" style="text-align:center;padding:18px">没有匹配的群聊</td></tr>';
}

function renderMatrixView(allGroups, featuresById, access) {
  const q = state.featureCenterChatQuery.trim().toLowerCase();
  const filtered = allGroups.filter((g) => {
    if (state.featureCenterMatrixOnlyAllowed && !g.base.allowed) return false;
    return !q || `${g.name} ${g.id}`.toLowerCase().includes(q);
  });

  const cols = SCOPED_FEATURE_IDS.map((fid) => {
    const meta = featureMeta(fid);
    const live = featuresById.get(fid);
    const on = meta?.hasGlobalToggle === false ? true : live?.enabled === true;
    return { id: fid, shortName: meta?.shortName || meta?.name || fid, name: meta?.name || fid, globalOn: on };
  });

  const headerCells = cols.map((col) =>
    `<th title="${esc(`${col.name}（总开关：${col.globalOn ? '已开启' : '已关闭'}）`)}">
      <span class="fc-col-dot ${col.globalOn ? 'on' : 'off'}"></span>
      <span>${esc(col.shortName)}</span>
    </th>`
  ).join('');

  const rowsHtml = renderMatrixRowsHtml(filtered, cols, featuresById, access);

  return `<div class="fc-matrix-panel">
    <div class="fc-matrix-bar">
      <input type="search" id="fc-matrix-search" placeholder="筛选群名或群号" value="${esc(state.featureCenterChatQuery)}" />
      <label class="checkbox-row" style="margin:0"><input type="checkbox" id="fc-matrix-only-allowed" ${state.featureCenterMatrixOnlyAllowed ? 'checked' : ''} /><span>只看基础聊天已放行的群</span></label>
      <span class="fc-matrix-legend muted"><span><b class="fc-leg ok">✓</b> 已生效</span><span><b class="fc-leg warn">!</b> 已授权但未生效</span><span><b class="fc-leg deny">✕</b> 黑名单</span><span><b class="fc-leg off">—</b> 未授权</span> · 列头绿点=总开关已开</span>
    </div>
    <p id="fc-matrix-note" class="hint" role="status" style="margin:4px 0 8px">点击任意单元格即时切换该群权限；点击群名可进入完整详情与行为参数页。</p>
    <div class="fc-matrix-wrap">
      <table class="fc-matrix-table">
        <thead><tr><th class="fc-matrix-sticky" id="fc-matrix-group-th">群聊（${filtered.length}）</th><th>基础聊天</th>${headerCells}</tr></thead>
        <tbody id="fc-matrix-tbody">${rowsHtml}</tbody>
      </table>
    </div>
  </div>`;
}

function bindBehaviorForm(container, chat, applyAction) {
  const card = container.querySelector('#fc-behavior-card');
  if (!card) return;
  const markDirty = () => { state.featureCenterBehaviorDirty = true; };

  const rateInherit = card.querySelector('#fc-beh-rate-inherit');
  const rateRange = card.querySelector('#fc-beh-rate-range');
  const rateNum = card.querySelector('#fc-beh-rate-num');
  const rateWrap = card.querySelector('#fc-beh-rate-wrap');
  rateInherit?.addEventListener('change', () => {
    markDirty();
    const dis = rateInherit.checked;
    if (rateRange) rateRange.disabled = dis;
    if (rateNum) rateNum.disabled = dis;
    if (rateWrap) rateWrap.style.opacity = dis ? '.55' : '';
  });
  rateRange?.addEventListener('input', () => { markDirty(); if (rateNum) rateNum.value = rateRange.value; });
  rateNum?.addEventListener('input', () => { markDirty(); if (rateRange) rateRange.value = rateNum.value; });

  card.querySelector('#fc-beh-conv')?.addEventListener('change', markDirty);

  const tcMode = card.querySelector('#fc-beh-tc-mode');
  const tcCustom = card.querySelector('#fc-beh-tc-custom');
  const tcWindowsBox = card.querySelector('#fc-beh-tc-windows');
  tcMode?.addEventListener('change', () => {
    markDirty();
    if (tcCustom) tcCustom.hidden = tcMode.value !== 'custom';
  });
  card.querySelector('#fc-beh-tc-add')?.addEventListener('click', () => {
    markDirty();
    const idx = tcWindowsBox?.querySelectorAll('.fc-tc-window').length || 0;
    tcWindowsBox?.insertAdjacentHTML('beforeend', renderTimeWindowRow({ days: [1, 2, 3, 4, 5], start: '18:00', end: '24:00' }, idx));
  });
  tcWindowsBox?.addEventListener('click', (event) => {
    const rm = event.target.closest('.fc-tc-remove');
    if (!rm) return;
    markDirty();
    rm.closest('.fc-tc-window')?.remove();
  });
  tcWindowsBox?.addEventListener('change', markDirty);
  tcWindowsBox?.addEventListener('input', markDirty);

  const pxInherit = card.querySelector('#fc-beh-px-inherit');
  const pxWrap = card.querySelector('#fc-beh-px-wrap');
  pxInherit?.addEventListener('change', () => {
    markDirty();
    const dis = pxInherit.checked;
    if (pxWrap) pxWrap.style.opacity = dis ? '.55' : '';
    card.querySelectorAll('.fc-beh-px-cb').forEach((cb) => { cb.disabled = dis; });
  });
  pxWrap?.addEventListener('change', markDirty);

  const ccInherit = card.querySelector('#fc-beh-cc-inherit');
  const ccWrap = card.querySelector('#fc-beh-cc-wrap');
  ccInherit?.addEventListener('change', () => {
    markDirty();
    const dis = ccInherit.checked;
    if (ccWrap) ccWrap.style.opacity = dis ? '.55' : '';
    for (const sel of ['#fc-beh-cc-source', '#fc-beh-cc-target', '#fc-beh-cc-privacy']) {
      const node = card.querySelector(sel);
      if (node) node.disabled = dis;
    }
  });
  ccWrap?.addEventListener('change', markDirty);

  const resultEl = card.querySelector('#fc-behavior-result');

  card.querySelector('#fc-behavior-save')?.addEventListener('click', async (event) => {
    const btn = event.currentTarget;
    btn.disabled = true;
    if (resultEl) resultEl.textContent = '正在保存行为参数…';
    try {
      const behavior = {};
      if (chat.kind === 'group') {
        behavior.conversationMode = card.querySelector('#fc-beh-conv')?.value || 'inherit';
        behavior.sliderPos = rateInherit?.checked ? 'inherit' : Number(rateNum?.value ?? rateRange?.value ?? 100);
      }
      const selectedTcMode = tcMode?.value || 'inherit';
      if (selectedTcMode === 'custom') {
        const windows = [...(tcWindowsBox?.querySelectorAll('.fc-tc-window') || [])].map((row) => ({
          days: [...row.querySelectorAll('input[data-day]:checked')].map((n) => Number(n.dataset.day)),
          start: row.querySelector('.fc-tc-start')?.value || '00:00',
          end: (row.querySelector('.fc-tc-end')?.value || '24:00').trim()
        }));
        behavior.timeControl = { mode: 'custom', windows };
      } else {
        behavior.timeControl = { mode: selectedTcMode, windows: [] };
      }
      if (pxInherit?.checked) {
        behavior.pixivRatings = 'inherit';
      } else {
        const ratings = [...card.querySelectorAll('.fc-beh-px-cb:checked')].map((cb) => cb.value);
        if (!ratings.length) throw new Error('Pixiv 分级至少需要勾选一项，恢复默认请勾选“跟随全局默认”');
        behavior.pixivRatings = ratings;
      }
      if (ccInherit?.checked) {
        behavior.crossChat = 'inherit';
      } else {
        behavior.crossChat = {
          allowSource: card.querySelector('#fc-beh-cc-source')?.checked !== false,
          allowTarget: card.querySelector('#fc-beh-cc-target')?.checked !== false,
          privacy: card.querySelector('#fc-beh-cc-privacy')?.checked === true
        };
      }
      const res = await applyAction({ action: 'chat-behavior', target: chat.key, behavior });
      state.featureCenterBehaviorDirty = false;
      const liveResult = container.querySelector('#fc-behavior-result');
      if (liveResult) liveResult.textContent = res?.note || '行为参数已保存';
    } catch (error) {
      if (resultEl) resultEl.textContent = `保存失败：${error.message}`;
    } finally {
      if (btn.isConnected) btn.disabled = false;
    }
  });

  card.querySelector('#fc-behavior-reset')?.addEventListener('click', async (event) => {
    if (!await askForConfirmation(`确定将 ${chat.name} 的所有行为参数全部恢复为跟随全局默认？`)) return;
    const btn = event.currentTarget;
    btn.disabled = true;
    try {
      const behavior = {
        ...(chat.kind === 'group' ? { conversationMode: 'inherit', sliderPos: 'inherit' } : {}),
        timeControl: { mode: 'inherit' },
        pixivRatings: 'inherit',
        crossChat: 'inherit'
      };
      const res = await applyAction({ action: 'chat-behavior', target: chat.key, behavior });
      state.featureCenterBehaviorDirty = false;
      const liveResult = container.querySelector('#fc-behavior-result');
      if (liveResult) liveResult.textContent = res?.note || '已恢复为跟随全局默认';
    } catch (error) {
      if (resultEl) resultEl.textContent = `恢复失败：${error.message}`;
    } finally {
      if (btn.isConnected) btn.disabled = false;
    }
  });
}

function renderChatListRowsHtml(chats, selectedKey) {
  return chats.map((c) => `<button type="button" class="fc-chat-row ${c.key === selectedKey ? 'selected' : ''}" data-select-chat="${esc(c.key)}">
    <div class="fc-chat-row-top">
      <strong title="${esc(c.name)}">${esc(c.name)}</strong>
      ${c.base.denied
        ? '<span class="fc-dot danger" title="黑名单屏蔽"></span>'
        : c.base.allowed
          ? '<span class="fc-dot ok" title="基础聊天已放行"></span>'
          : '<span class="fc-dot off" title="基础聊天未放行"></span>'}
    </div>
    <div class="fc-chat-row-meta">
      <span>${c.kind === 'group' ? '群' : '私'} ${esc(c.id)}</span>
      <span>${c.enabledFeatureCount} 项生效${c.attentionCount ? ` · <b class="fc-warn-text">${c.attentionCount} 未生效</b>` : ''}</span>
    </div>
  </button>`).join('') || '<div class="muted" style="padding:12px">没有匹配的会话，可在上方手动添加群号或 QQ 号。</div>';
}

function filterChatsForSidebar(allChats) {
  const f = state.featureCenterChatFilter;
  const q = state.featureCenterChatQuery.trim().toLowerCase();
  return allChats.filter((c) => {
    if (state.featureCenterChatKind === 'group' && c.kind !== 'group') return false;
    if (state.featureCenterChatKind === 'private' && c.kind !== 'private') return false;
    if (f === 'allowed' && !c.base.allowed) return false;
    if (f === 'unallowed' && (c.base.allowed || c.base.denied)) return false;
    if (f === 'denied' && !c.base.denied) return false;
    if (f === 'attention' && !c.attentionCount) return false;
    return !q || `${c.name} ${c.id} ${c.key}`.toLowerCase().includes(q);
  });
}

function renderChatsWorkbench(container, data, { applyAction, openFeatureSettings, onRerender }) {
  if (!container) return;
  const access = data?.access || null;
  const features = data?.features || [];
  const featuresById = new Map(features.map((f) => [f.id, f]));
  const allChats = buildUnifiedChatDirectory(access);
  const allGroups = allChats.filter((c) => c.kind === 'group');
  const allPrivates = allChats.filter((c) => c.kind === 'private');
  const setLiveText = (selector, text) => {
    const el = container.querySelector(selector);
    if (el) el.textContent = text;
  };

  const prevMatrixWrap = container.querySelector('.fc-matrix-wrap');
  const prevScrollLeft = prevMatrixWrap?.scrollLeft || 0;
  const prevScrollTop = prevMatrixWrap?.scrollTop || 0;

  const mode = state.featureCenterChatMode === 'matrix' ? 'matrix' : 'detail';

  const filteredChats = filterChatsForSidebar(allChats);

  let selectedChat = allChats.find((c) => c.key === state.featureCenterSelectedChat) || null;
  if (!selectedChat || (mode === 'detail' && filteredChats.length && !filteredChats.some((c) => c.key === selectedChat.key))) {
    selectedChat = filteredChats[0] || allChats[0] || null;
    state.featureCenterSelectedChat = selectedChat?.key || '';
  }

  container.innerHTML = `
    <div class="fc-submode-bar">
      <div class="fc-seg" role="tablist" aria-label="群与会话管理模式">
        <button type="button" class="${mode === 'detail' ? 'active' : ''}" data-chat-mode="detail">逐群 / 逐私聊详情</button>
        <button type="button" class="${mode === 'matrix' ? 'active' : ''}" data-chat-mode="matrix">群权限总览矩阵（${allGroups.length} 群）</button>
      </div>
      <span class="muted" style="font-size:12px">已汇总 ${allGroups.length} 个群聊 · ${allPrivates.length} 个私聊${state.featureCenterDirectory.error ? ` · ${esc(state.featureCenterDirectory.error)}` : ''}</span>
    </div>
    ${mode === 'matrix'
      ? renderMatrixView(allGroups, featuresById, access)
      : `<div class="fc-chat-layout ${state.featureCenterMobileDetail ? 'is-mobile-detail' : ''}">
          <aside class="fc-chat-sidebar">
            <div class="fc-kind-tabs">
              <button type="button" class="${state.featureCenterChatKind === 'group' ? 'active' : ''}" data-chat-kind="group">群聊 (${allGroups.length})</button>
              <button type="button" class="${state.featureCenterChatKind === 'private' ? 'active' : ''}" data-chat-kind="private">私聊 (${allPrivates.length})</button>
              <button type="button" class="${state.featureCenterChatKind === 'all' ? 'active' : ''}" data-chat-kind="all">全部 (${allChats.length})</button>
            </div>
            <input type="search" id="fc-chat-search" placeholder="搜索群名 / 备注 / 号码" value="${esc(state.featureCenterChatQuery)}" />
            <select id="fc-chat-filter" aria-label="按基础聊天状态筛选">
              ${[
                ['all', '全部状态'],
                ['allowed', '基础聊天已放行'],
                ['unallowed', '基础聊天未放行'],
                ['denied', '黑名单屏蔽 (deny)'],
                ['attention', '含未生效功能配置']
              ].map(([v, label]) => `<option value="${v}" ${state.featureCenterChatFilter === v ? 'selected' : ''}>${label}</option>`).join('')}
            </select>
            <div class="fc-manual-add">
              <select id="fc-chat-manual-kind" aria-label="手动添加类型">
                <option value="group" ${state.featureCenterChatKind !== 'private' ? 'selected' : ''}>群</option>
                <option value="private" ${state.featureCenterChatKind === 'private' ? 'selected' : ''}>QQ</option>
              </select>
              <input type="text" id="fc-chat-manual-id" inputmode="numeric" placeholder="手动输入群号/QQ" />
              <button type="button" class="btn btn-small" id="fc-chat-manual-add">+</button>
            </div>
            <div class="fc-chat-list" id="fc-chat-list">
              ${renderChatListRowsHtml(filteredChats, selectedChat?.key || '')}
            </div>
          </aside>
          <div class="fc-chat-detail" id="fc-chat-detail">
            ${renderChatDetailPanel(selectedChat, featuresById, access)}
          </div>
        </div>`}`;

  // 还原矩阵滚动位置
  if (mode === 'matrix') {
    const wrap = container.querySelector('.fc-matrix-wrap');
    if (wrap) {
      wrap.scrollLeft = prevScrollLeft;
      wrap.scrollTop = prevScrollTop;
    }
  }

  // 绑定子模式切换
  container.querySelectorAll('[data-chat-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.featureCenterChatMode = btn.dataset.chatMode;
      state.featureCenterBehaviorDirty = false;
      onRerender();
    });
  });

  if (mode === 'matrix') {
    const cols = SCOPED_FEATURE_IDS.map((fid) => {
      const meta = featureMeta(fid);
      const live = featuresById.get(fid);
      const on = meta?.hasGlobalToggle === false ? true : live?.enabled === true;
      return { id: fid, shortName: meta?.shortName || meta?.name || fid, name: meta?.name || fid, globalOn: on };
    });
    const updateMatrixBody = () => {
      const q = state.featureCenterChatQuery.trim().toLowerCase();
      const matched = allGroups.filter((g) => {
        if (state.featureCenterMatrixOnlyAllowed && !g.base.allowed) return false;
        return !q || `${g.name} ${g.id}`.toLowerCase().includes(q);
      });
      const tbody = container.querySelector('#fc-matrix-tbody');
      if (tbody) tbody.innerHTML = renderMatrixRowsHtml(matched, cols, featuresById, access);
      const th = container.querySelector('#fc-matrix-group-th');
      if (th) th.textContent = `群聊（${matched.length}）`;
    };
    const matrixSearch = container.querySelector('#fc-matrix-search');
    if (matrixSearch) {
      let composing = false;
      matrixSearch.addEventListener('compositionstart', () => { composing = true; });
      matrixSearch.addEventListener('compositionend', (e) => {
        composing = false;
        state.featureCenterChatQuery = e.target.value;
        updateMatrixBody();
      });
      matrixSearch.addEventListener('input', (e) => {
        state.featureCenterChatQuery = e.target.value;
        if (composing || e.isComposing) return;
        updateMatrixBody();
      });
    }
    container.querySelector('#fc-matrix-only-allowed')?.addEventListener('change', (e) => {
      state.featureCenterMatrixOnlyAllowed = e.target.checked;
      updateMatrixBody();
    });
    container.querySelector('.fc-matrix-wrap')?.addEventListener('click', async (event) => {
      const openBtn = event.target.closest('[data-matrix-open-detail]');
      if (openBtn) {
        state.featureCenterSelectedChat = openBtn.dataset.matrixOpenDetail;
        state.featureCenterChatKind = 'group';
        state.featureCenterChatMode = 'detail';
        state.featureCenterMobileDetail = true;
        state.featureCenterBehaviorDirty = false;
        onRerender();
        return;
      }
      const baseBtn = event.target.closest('[data-matrix-base]');
      if (baseBtn) {
        baseBtn.disabled = true;
        try {
          const res = await applyAction({ action: 'base-chat', target: baseBtn.dataset.matrixBase, mode: baseBtn.dataset.next });
          setLiveText('#fc-matrix-note', res?.note || '基础聊天状态已更新');
        } catch (error) {
          setLiveText('#fc-matrix-note', `操作失败：${error.message}`);
          if (baseBtn.isConnected) baseBtn.disabled = false;
        }
        return;
      }
      const cellBtn = event.target.closest('[data-matrix-chat]');
      if (cellBtn) {
        cellBtn.disabled = true;
        const nextEnabled = cellBtn.dataset.granted !== '1';
        try {
          const res = await applyAction({
            action: 'chat-feature',
            target: cellBtn.dataset.matrixChat,
            featureId: cellBtn.dataset.matrixFeature,
            enabled: nextEnabled
          });
          setLiveText('#fc-matrix-note', res?.note || '权限已更新');
        } catch (error) {
          setLiveText('#fc-matrix-note', `操作失败：${error.message}`);
          if (cellBtn.isConnected) cellBtn.disabled = false;
        }
      }
    });
    return;
  }

  // Detail 模式事件绑定
  container.querySelectorAll('[data-chat-kind]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.featureCenterChatKind = btn.dataset.chatKind;
      state.featureCenterMobileDetail = false;
      state.featureCenterBehaviorDirty = false;
      onRerender();
    });
  });
  const chatListEl = container.querySelector('#fc-chat-list');
  chatListEl?.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-select-chat]');
    if (!btn) return;
    state.featureCenterSelectedChat = btn.dataset.selectChat;
    state.featureCenterMobileDetail = true;
    state.featureCenterBehaviorDirty = false;
    onRerender();
  });
  const updateSidebarList = () => {
    if (!chatListEl) return;
    chatListEl.innerHTML = renderChatListRowsHtml(filterChatsForSidebar(allChats), state.featureCenterSelectedChat);
  };
  const chatSearch = container.querySelector('#fc-chat-search');
  if (chatSearch) {
    let composing = false;
    chatSearch.addEventListener('compositionstart', () => { composing = true; });
    chatSearch.addEventListener('compositionend', (e) => {
      composing = false;
      state.featureCenterChatQuery = e.target.value;
      updateSidebarList();
    });
    chatSearch.addEventListener('input', (e) => {
      state.featureCenterChatQuery = e.target.value;
      if (composing || e.isComposing) return;
      updateSidebarList();
    });
  }
  container.querySelector('#fc-chat-filter')?.addEventListener('change', (e) => {
    state.featureCenterChatFilter = e.target.value;
    onRerender();
  });
  container.querySelector('#fc-chat-manual-add')?.addEventListener('click', () => {
    const kind = container.querySelector('#fc-chat-manual-kind')?.value || 'group';
    const id = String(container.querySelector('#fc-chat-manual-id')?.value || '').trim();
    if (!/^\d{5,15}$/.test(id)) {
      setLiveText('#fc-detail-note', '请输入 5 到 15 位数字群号或 QQ 号');
      return;
    }
    const key = `${kind}:${id}`;
    if (!state.featureCenterManualChats.includes(key)) state.featureCenterManualChats.push(key);
    state.featureCenterChatKind = kind;
    state.featureCenterChatFilter = 'all';
    state.featureCenterChatQuery = '';
    state.featureCenterSelectedChat = key;
    state.featureCenterMobileDetail = true;
    state.featureCenterBehaviorDirty = false;
    onRerender();
  });
  container.querySelector('#fc-mobile-back-chats')?.addEventListener('click', () => {
    state.featureCenterMobileDetail = false;
    onRerender();
  });

  if (!selectedChat) return;

  container.querySelector('#fc-detail-base-allow')?.addEventListener('change', async (e) => {
    const cb = e.currentTarget;
    cb.disabled = true;
    try {
      const res = await applyAction({ action: 'base-chat', target: cb.dataset.target, mode: cb.checked ? 'allow' : 'disallow' });
      setLiveText('#fc-detail-note', res?.note || '已更新');
    } catch (error) {
      cb.checked = !cb.checked;
      cb.disabled = false;
      setLiveText('#fc-detail-note', `操作失败：${error.message}`);
    }
  });

  container.querySelector('#fc-detail-base-deny')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const isDenied = btn.dataset.denied === '1';
    if (!isDenied && !await askForConfirmation(`确定将 ${btn.dataset.target} 加入屏蔽黑名单 (deny)？加入后机器人将忽略该会话的全部消息。`)) {
      return;
    }
    btn.disabled = true;
    try {
      const res = await applyAction({ action: 'base-chat', target: btn.dataset.target, mode: isDenied ? 'undeny' : 'deny' });
      setLiveText('#fc-detail-note', res?.note || '已更新');
    } catch (error) {
      btn.disabled = false;
      setLiveText('#fc-detail-note', `操作失败：${error.message}`);
    }
  });

  container.querySelector('#fc-detail-runtime-mode')?.addEventListener('change', async (e) => {
    const sel = e.currentTarget;
    const chatKey = sel.dataset.target;
    const isPrivate = chatKey.startsWith('private:');
    const modeVal = sel.value;
    if (!isPrivate && modeVal === 'continue' && !await askForConfirmation('确认强制继续处理新消息？不会自动重试未知写入。')) {
      onRerender();
      return;
    }
    sel.disabled = true;
    try {
      const current = await api(`/api/chats/${chatKey.replace(':', '_')}/runtime-control`);
      const version = isPrivate ? (current.runtimeMode?.version ?? 0) : (current.control?.version ?? 0);
      await api(`/api/chats/${chatKey.replace(':', '_')}/runtime-control`, {
        method: 'PUT',
        body: JSON.stringify({
          mode: modeVal,
          reason: '功能与权限中心调整',
          backlogAction: 'keep',
          expectedVersion: version,
          confirm: !isPrivate && modeVal === 'continue'
        })
      });
      setLiveText('#fc-detail-note', `${chatKey} 运行模式已切换为 ${modeVal}`);
      onRerender(true);
    } catch (error) {
      sel.disabled = false;
      setLiveText('#fc-detail-note', `切换运行模式失败：${error.message}`);
    }
  });

  container.querySelectorAll('.fc-chat-feat-toggle').forEach((cb) => {
    cb.addEventListener('change', async () => {
      cb.disabled = true;
      try {
        const res = await applyAction({
          action: 'chat-feature',
          target: cb.dataset.target,
          featureId: cb.dataset.feature,
          enabled: cb.checked
        });
        setLiveText('#fc-detail-note', res?.note || '权限已更新');
      } catch (error) {
        cb.checked = !cb.checked;
        cb.disabled = false;
        setLiveText('#fc-detail-note', `更新失败：${error.message}`);
      }
    });
  });

  container.querySelectorAll('[data-quick-global-enable]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const res = await applyAction({ action: 'global-toggle', featureId: btn.dataset.quickGlobalEnable, enabled: true });
        setLiveText('#fc-detail-note', res?.note || '总开关已开启');
      } catch (error) {
        btn.disabled = false;
        setLiveText('#fc-detail-note', `开启失败：${error.message}`);
      }
    });
  });

  container.querySelectorAll('[data-quick-base-allow]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const res = await applyAction({ action: 'base-chat', target: btn.dataset.quickBaseAllow, mode: 'allow' });
        setLiveText('#fc-detail-note', res?.note || '基础聊天已放行');
      } catch (error) {
        btn.disabled = false;
        setLiveText('#fc-detail-note', `放行失败：${error.message}`);
      }
    });
  });

  container.querySelectorAll('[data-feature-open]').forEach((btn) => {
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      openFeatureSettings(btn.dataset.featureOpen);
    });
  });

  bindBehaviorForm(container, selectedChat, applyAction);
}

export { renderChatsWorkbench };
