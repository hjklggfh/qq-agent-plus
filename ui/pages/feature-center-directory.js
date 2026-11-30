import { api } from '../core/api.js';
import { esc } from '../core/dom.js';
import { chatNameOf } from '../core/format.js';
import { state } from '../core/state.js';

const REASON_LABELS = {
  'base-denied': '已被基础黑名单屏蔽',
  'base-not-allowed': '基础聊天未放行',
  'parent-disabled': '依赖的父功能总开关已关',
  'global-disabled': '功能总开关已关',
  'feature-denied': '本群已独立关闭',
  'not-in-allowlist': '不在功能白名单中',
  'private-global-off': '全局私聊开关已关'
};

function describeReasonList(reasons = []) {
  return (Array.isArray(reasons) ? reasons : [])
    .map((code) => REASON_LABELS[code] || code)
    .filter(Boolean)
    .join(' · ');
}

function describeFeatureScopeBrief(feature, access) {
  const s = feature?.scopeSummary;
  if (!s) {
    if (feature?.scopeKind === 'admin-only') {
      return access?.base?.ownerUin ? `仅私聊管理员（${access.base.ownerUin}）` : '需先配置全局管理员 QQ';
    }
    if (feature?.scopeKind === 'qzone') return 'QQ 空间账号级功能';
    if (feature?.scopeKind === 'private-only') return '按私聊白名单 / 指定 QQ 运行';
    return '全局生效（跟随基础聊天白名单）';
  }
  const bits = [];
  if (s.mode === 'jm-layered') {
    if (s.groupMode === 'jm-legacy-allowlist') {
      bits.push(`JM 旧群名单 ${s.legacyGroups.length} 群`);
    } else {
      bits.push('默认全部允许群可用');
    }
    if (s.allowedGroups.length && s.groupMode === 'jm-legacy-allowlist') {
      bits.push(`共允许 ${s.allowedGroups.length} 群`);
    }
    if (s.deniedGroups.length) bits.push(`排除 ${s.deniedGroups.length} 群`);
    if (s.deniedPrivate?.length) bits.push(`排除 ${s.deniedPrivate.length} 私聊`);
    else bits.push('私聊默认放行');
    return bits.join(' · ');
  }
  if (s.groupMode === 'all') {
    bits.push(s.deniedGroups.length ? `跟随基础群（已排除 ${s.deniedGroups.length} 群）` : '跟随全部基础白名单群');
  } else {
    bits.push(s.allowedGroups.length ? `已选 ${s.allowedGroups.length} 个群` : '未授权任何群');
  }
  if (s.privateMode === 'bool') {
    bits.push(s.allowPrivate ? '私聊已开' : '私聊关闭');
  } else if (s.privateMode === 'list') {
    bits.push(s.allowedPrivate.length ? `已选 ${s.allowedPrivate.length} 个私聊` : '私聊未授权');
  } else if (s.privateMode === 'unsupported') {
    bits.push('仅群聊');
  }
  return bits.join(' · ');
}

async function loadAccessDirectory({ force = false } = {}) {
  const dir = state.featureCenterDirectory;
  if (dir.loading) return dir;
  if (dir.loaded && !force) return dir;
  dir.loading = true;
  try {
    const [groupsRes, friendsRes, chatsRes] = await Promise.allSettled([
      api('/api/onebot/groups'),
      api('/api/onebot/friends'),
      api('/api/chats')
    ]);
    const errors = [];
    if (groupsRes.status === 'fulfilled' && Array.isArray(groupsRes.value?.groups)) {
      dir.groups = groupsRes.value.groups.map((g) => ({ id: String(g.id), name: String(g.name || g.id) }));
    } else if (groupsRes.status === 'rejected') {
      errors.push('群列表未拉取到');
    }
    if (friendsRes.status === 'fulfilled' && Array.isArray(friendsRes.value?.friends)) {
      dir.friends = friendsRes.value.friends.map((f) => ({ id: String(f.id), name: String(f.name || f.id) }));
    } else if (friendsRes.status === 'rejected') {
      errors.push('好友列表未拉取到');
    }
    if (chatsRes.status === 'fulfilled' && Array.isArray(chatsRes.value?.chats)) {
      state.chats = chatsRes.value.chats;
    }
    dir.loaded = true;
    dir.error = errors.length ? `${errors.join('、')}（OneBot 未连接时仍可管理已配置会话）` : '';
  } finally {
    dir.loading = false;
  }
  return dir;
}

function buildFallbackChatEntry(key, access) {
  const [kind, id] = key.split(':');
  const base = access?.base || { allow: { groups: [], private: [] }, deny: { groups: [], private: [] }, allowAllWhenEmpty: false, ownerUin: '' };
  const allowList = kind === 'group' ? (base.allow?.groups || []) : (base.allow?.private || []);
  const denyList = kind === 'group' ? (base.deny?.groups || []) : (base.deny?.private || []);
  const denied = denyList.includes(id);
  const explicitAllow = allowList.includes(id);
  const allowed = !denied && (allowList.length ? explicitAllow : base.allowAllWhenEmpty === true);
  return {
    key,
    kind,
    id,
    base: {
      allowed,
      denied,
      explicitAllow,
      isOwner: kind === 'private' && Boolean(base.ownerUin) && id === base.ownerUin
    },
    features: {},
    enabledFeatureCount: 0,
    attentionCount: 0,
    behavior: null,
    runtimeControl: null
  };
}

function buildUnifiedChatDirectory(access) {
  const dir = state.featureCenterDirectory || { groups: [], friends: [] };
  const liveGroups = new Map((dir.groups || []).map((g) => [String(g.id), String(g.name || g.id)]));
  const liveFriends = new Map((dir.friends || []).map((f) => [String(f.id), String(f.name || f.id)]));
  const archived = new Map((state.chats || []).map((c) => [String(c.key), c]));
  const accessChats = access?.chats || {};

  const keySet = new Set([
    ...Object.keys(accessChats),
    ...(state.featureCenterManualChats || []),
    ...[...liveGroups.keys()].map((id) => `group:${id}`),
    ...[...liveFriends.keys()].map((id) => `private:${id}`),
    ...[...archived.keys()].filter((key) => /^(group|private):\d{5,15}$/.test(key))
  ]);

  const items = [];
  for (const key of keySet) {
    if (!/^(group|private):\d{5,15}$/.test(key)) continue;
    const [kind, id] = key.split(':');
    const inOnebot = kind === 'group' ? liveGroups.has(id) : liveFriends.has(id);
    const liveName = kind === 'group' ? liveGroups.get(id) : liveFriends.get(id);
    const archivedChat = archived.get(key);
    const fallbackName = archivedChat?.chatName || chatNameOf(key) || '';
    const displayName = liveName || fallbackName || (kind === 'group' ? `群 ${id}` : `QQ ${id}`);
    const entry = accessChats[key] || buildFallbackChatEntry(key, access);
    const runtimeControl = entry.runtimeControl
      || (kind === 'private' ? archivedChat?.runtimeMode : archivedChat?.incidentControl)
      || null;
    items.push({
      ...entry,
      name: displayName,
      inOnebot,
      hasArchive: Boolean(archivedChat),
      runtimeControl
    });
  }

  items.sort((a, b) => {
    // 排序：管理员 > 基础聊天已放行 > 含告警/黑名单 > 在 OneBot 列表中 > ID 升序
    if (a.base.isOwner !== b.base.isOwner) return a.base.isOwner ? -1 : 1;
    if (a.base.allowed !== b.base.allowed) return a.base.allowed ? -1 : 1;
    if (a.base.denied !== b.base.denied) return a.base.denied ? -1 : 1;
    if (a.attentionCount !== b.attentionCount) return b.attentionCount - a.attentionCount;
    if (a.inOnebot !== b.inOnebot) return a.inOnebot ? -1 : 1;
    return a.id.localeCompare(b.id, 'zh-CN');
  });
  return items;
}

function baseBadgeHtml(chat) {
  if (chat.base.isOwner) return '<span class="fc-pill fc-pill-accent">管理员</span>';
  if (chat.base.denied) return '<span class="fc-pill fc-pill-danger">已屏蔽 (deny)</span>';
  if (chat.base.allowed) return '<span class="fc-pill fc-pill-ok">基础聊天已放行</span>';
  return '<span class="fc-pill fc-pill-muted">基础聊天未放行</span>';
}

function renderScopeEditorHtml(feature, access) {
  const s = feature?.scopeSummary;
  if (!s) return '';
  const allChats = buildUnifiedChatDirectory(access);
  const groups = allChats.filter((c) => c.kind === 'group');
  const privates = allChats.filter((c) => c.kind === 'private');
  const isFollow = s.mode === 'follow-groups-private-bool';
  const isJm = s.mode === 'jm-layered';
  const groupMode = s.groupMode;
  const isGroupChecked = (chat) => {
    if (isJm) {
      const f = chat.features?.jm;
      if (f) return f.granted === true;
      if ((s.deniedGroups || []).includes(chat.id)) return false;
      if ((s.allowedGroups || []).includes(chat.id)) return true;
      return s.groupMode === 'jm-legacy-all';
    }
    if (isFollow && groupMode === 'all') {
      return !(s.deniedGroups || []).includes(chat.id);
    }
    return (s.allowedGroups || []).includes(chat.id);
  };
  const isPrivateChecked = (chat) => {
    if (isJm) {
      const f = chat.features?.jm;
      if (f) return f.granted === true;
      return !(s.deniedPrivate || []).includes(chat.id);
    }
    return (s.allowedPrivate || []).includes(chat.id);
  };

  const groupRows = groups.map((g) => {
    const checked = isGroupChecked(g);
    const staleTag = !g.inOnebot && state.featureCenterDirectory.groups.length
      ? '<span class="group-checklist-stale">不在当前群列表</span>' : '';
    const baseTag = g.base.denied
      ? '<span class="fc-pill fc-pill-danger">黑名单</span>'
      : (!g.base.allowed ? '<span class="fc-pill fc-pill-warn">未放行基础聊天</span>' : '');
    return `<label class="group-checklist-row" data-search="${esc(`${g.name} ${g.id}`.toLowerCase())}">
      <input type="checkbox" class="fc-scope-group-cb" value="${esc(g.id)}" ${checked ? 'checked' : ''} />
      <span class="group-checklist-name" title="${esc(g.name)}">${esc(g.name)}</span>
      ${baseTag}${staleTag}
      <span class="group-checklist-id">${esc(g.id)}</span>
    </label>`;
  }).join('');

  const showPrivateList = s.privateMode === 'list' || s.privateMode === 'jm-layered';
  const privateRows = showPrivateList ? privates.map((p) => {
    const checked = isPrivateChecked(p);
    const baseTag = p.base.denied
      ? '<span class="fc-pill fc-pill-danger">黑名单</span>'
      : (!p.base.allowed ? '<span class="fc-pill fc-pill-warn">未放行基础聊天</span>' : '');
    return `<label class="group-checklist-row" data-search="${esc(`${p.name} ${p.id}`.toLowerCase())}">
      <input type="checkbox" class="fc-scope-private-cb" value="${esc(p.id)}" ${checked ? 'checked' : ''} />
      <span class="group-checklist-name" title="${esc(p.name)}">${esc(p.name)}</span>
      ${baseTag}
      <span class="group-checklist-id">${esc(p.id)}</span>
    </label>`;
  }).join('') : '';

  return `<div class="fc-scope-drawer" data-scope-feature="${esc(feature.id)}">
    ${isFollow ? `<div class="fc-scope-mode">
      <label><input type="radio" name="fc-scope-mode-${esc(feature.id)}" value="all" ${groupMode === 'all' ? 'checked' : ''} /> 跟随全部允许聊天的群（下方取消勾选＝单群排除）</label>
      <label><input type="radio" name="fc-scope-mode-${esc(feature.id)}" value="allowlist" ${groupMode === 'allowlist' ? 'checked' : ''} /> 仅允许下方勾选的群（白名单模式）</label>
    </div>` : ''}
    ${isJm ? `<p class="hint" style="margin:0 0 8px">JM 权限基线：${s.groupMode === 'jm-legacy-allowlist'
      ? `已存在旧群名单（${s.legacyGroups.length} 个群），下方勾选自动写入覆盖层且不修改原 enabled-groups.json`
      : '默认允许所有已放行群与私聊，取消勾选将写入排除覆盖层（jm.deniedChats）'}。</p>` : ''}
    <div class="fc-scope-section">
      <div class="group-checklist-bar">
        <strong>群聊范围</strong>
        <input type="search" class="group-checklist-filter fc-scope-filter" data-kind="group" placeholder="筛选群名或群号" />
        <button type="button" class="btn btn-small fc-scope-all" data-kind="group">全选可见</button>
        <button type="button" class="btn btn-small fc-scope-none" data-kind="group">清空可见</button>
        <span class="group-checklist-count muted fc-scope-count" data-kind="group"></span>
      </div>
      <div class="group-checklist-list fc-scope-list" data-kind="group">${groupRows || '<div class="muted" style="padding:8px">暂无群记录，可下方手动添加群号。</div>'}</div>
      <div class="fc-manual-add">
        <input type="text" class="fc-scope-manual-id" data-kind="group" inputmode="numeric" placeholder="手动添加群号（5-15位数字）" />
        <button type="button" class="btn btn-small fc-scope-manual-add" data-kind="group">+ 添加并勾选</button>
      </div>
    </div>
    ${s.privateMode === 'bool' ? `<div class="fc-scope-section">
      <label class="checkbox-row" style="margin:0">
        <input type="checkbox" class="fc-scope-allow-private" ${s.allowPrivate ? 'checked' : ''} />
        <span>允许私聊使用「${esc(feature.name)}」（作用于所有已放行私聊白名单）</span>
      </label>
    </div>` : ''}
    ${showPrivateList ? `<div class="fc-scope-section">
      <div class="group-checklist-bar">
        <strong>私聊范围</strong>
        <input type="search" class="group-checklist-filter fc-scope-filter" data-kind="private" placeholder="筛选备注或 QQ 号" />
        <button type="button" class="btn btn-small fc-scope-all" data-kind="private">全选可见</button>
        <button type="button" class="btn btn-small fc-scope-none" data-kind="private">清空可见</button>
        <span class="group-checklist-count muted fc-scope-count" data-kind="private"></span>
      </div>
      <div class="group-checklist-list fc-scope-list" data-kind="private">${privateRows || '<div class="muted" style="padding:8px">暂无私聊记录，可下方手动添加 QQ 号。</div>'}</div>
      <div class="fc-manual-add">
        <input type="text" class="fc-scope-manual-id" data-kind="private" inputmode="numeric" placeholder="手动添加 QQ 号（5-15位数字）" />
        <button type="button" class="btn btn-small fc-scope-manual-add" data-kind="private">+ 添加并勾选</button>
      </div>
    </div>` : ''}
    <div class="fc-scope-actions">
      <button type="button" class="btn btn-primary btn-small fc-scope-save">保存范围</button>
      <button type="button" class="btn btn-small fc-scope-close">收起</button>
      <span class="muted fc-scope-result" role="status"></span>
    </div>
  </div>`;
}

function bindScopeEditor(drawer, feature, access, applyAction) {
  if (!drawer) return;
  const s = feature?.scopeSummary;
  if (!s) return;

  const refreshCounts = () => {
    for (const kind of ['group', 'private']) {
      const list = drawer.querySelector(`.fc-scope-list[data-kind="${kind}"]`);
      const countEl = drawer.querySelector(`.fc-scope-count[data-kind="${kind}"]`);
      if (!list || !countEl) continue;
      const cls = kind === 'group' ? '.fc-scope-group-cb' : '.fc-scope-private-cb';
      const all = [...list.querySelectorAll(cls)];
      countEl.textContent = `已选 ${all.filter((n) => n.checked).length} / ${all.length}`;
    }
  };

  drawer.querySelectorAll('.fc-scope-filter').forEach((input) => {
    input.addEventListener('input', () => {
      const kind = input.dataset.kind;
      const q = input.value.trim().toLowerCase();
      const list = drawer.querySelector(`.fc-scope-list[data-kind="${kind}"]`);
      if (!list) return;
      for (const row of list.querySelectorAll('.group-checklist-row')) {
        row.classList.toggle('is-hidden', Boolean(q) && !(row.dataset.search || '').includes(q));
      }
    });
  });

  const setVisible = (kind, checked) => {
    const list = drawer.querySelector(`.fc-scope-list[data-kind="${kind}"]`);
    if (!list) return;
    const cls = kind === 'group' ? '.fc-scope-group-cb' : '.fc-scope-private-cb';
    for (const row of list.querySelectorAll('.group-checklist-row:not(.is-hidden)')) {
      const cb = row.querySelector(cls);
      if (cb) cb.checked = checked;
    }
    refreshCounts();
  };

  drawer.querySelectorAll('.fc-scope-all').forEach((btn) => {
    btn.addEventListener('click', () => setVisible(btn.dataset.kind, true));
  });
  drawer.querySelectorAll('.fc-scope-none').forEach((btn) => {
    btn.addEventListener('click', () => setVisible(btn.dataset.kind, false));
  });
  drawer.addEventListener('change', (event) => {
    if (event.target.matches('.fc-scope-group-cb, .fc-scope-private-cb')) refreshCounts();
  });

  if (s.mode === 'follow-groups-private-bool') {
    const allowedSet = new Set(s.allowedGroups || []);
    const deniedSet = new Set(s.deniedGroups || []);
    const baseAllowedGroups = new Set(
      buildUnifiedChatDirectory(access)
        .filter((c) => c.kind === 'group' && c.base.allowed)
        .map((c) => c.id)
    );
    drawer.querySelectorAll(`input[name="fc-scope-mode-${feature.id}"]`).forEach((radio) => {
      radio.addEventListener('change', () => {
        if (!radio.checked) return;
        const nextMode = radio.value === 'allowlist' ? 'allowlist' : 'all';
        const groupCbs = [...drawer.querySelectorAll('.fc-scope-group-cb')];
        for (const cb of groupCbs) {
          if (nextMode === 'all') {
            cb.checked = !deniedSet.has(cb.value);
          } else if (allowedSet.size > 0) {
            cb.checked = allowedSet.has(cb.value);
          } else {
            cb.checked = baseAllowedGroups.has(cb.value) && !deniedSet.has(cb.value);
          }
        }
        refreshCounts();
        const result = drawer.querySelector('.fc-scope-result');
        if (result) {
          result.textContent = nextMode === 'allowlist'
            ? '已切换为仅白名单群模式，请核对勾选群后点击“保存范围”'
            : '已切换为跟随全部允许群（仅排除未勾选群），点击“保存范围”生效';
        }
      });
    });
  }

  drawer.querySelectorAll('.fc-scope-manual-add').forEach((btn) => {
    btn.addEventListener('click', () => {
      const kind = btn.dataset.kind;
      const input = drawer.querySelector(`.fc-scope-manual-id[data-kind="${kind}"]`);
      const id = String(input?.value || '').trim();
      const result = drawer.querySelector('.fc-scope-result');
      if (!/^\d{5,15}$/.test(id)) {
        if (result) result.textContent = '请输入 5 到 15 位数字账号';
        return;
      }
      const key = `${kind}:${id}`;
      if (!state.featureCenterManualChats.includes(key)) state.featureCenterManualChats.push(key);
      const list = drawer.querySelector(`.fc-scope-list[data-kind="${kind}"]`);
      const cls = kind === 'group' ? 'fc-scope-group-cb' : 'fc-scope-private-cb';
      const existing = list?.querySelector(`.${cls}[value="${id}"]`);
      if (existing) {
        existing.checked = true;
      } else if (list) {
        const emptyHint = list.querySelector(':scope > .muted');
        if (emptyHint) emptyHint.remove();
        const label = kind === 'group' ? `群 ${id}` : `QQ ${id}`;
        list.insertAdjacentHTML('afterbegin', `<label class="group-checklist-row" data-search="${esc(`${label} ${id}`.toLowerCase())}">
          <input type="checkbox" class="${cls}" value="${esc(id)}" checked />
          <span class="group-checklist-name">${esc(label)}</span>
          <span class="group-checklist-stale">手动添加</span>
          <span class="group-checklist-id">${esc(id)}</span>
        </label>`);
      }
      if (input) input.value = '';
      if (result) result.textContent = `已加入 ${id}，点击“保存范围”生效`;
      refreshCounts();
    });
  });

  drawer.querySelector('.fc-scope-save')?.addEventListener('click', async (event) => {
    const btn = event.currentTarget;
    const result = drawer.querySelector('.fc-scope-result');
    btn.disabled = true;
    if (result) result.textContent = '正在保存…';
    try {
      const groupCbs = [...drawer.querySelectorAll('.fc-scope-group-cb')];
      const privateCbs = [...drawer.querySelectorAll('.fc-scope-private-cb')];
      const scope = {};
      if (s.mode === 'jm-layered') {
        scope.groupUpdates = groupCbs.map((cb) => ({ id: cb.value, enabled: cb.checked }));
        scope.privateUpdates = privateCbs.map((cb) => ({ id: cb.value, enabled: cb.checked }));
      } else if (s.mode === 'follow-groups-private-bool') {
        const modeInput = drawer.querySelector(`input[name="fc-scope-mode-${feature.id}"]:checked`);
        const nextMode = modeInput?.value === 'allowlist' ? 'allowlist' : 'all';
        scope.groupScope = nextMode;
        if (nextMode === 'allowlist') {
          scope.allowedGroups = groupCbs.filter((cb) => cb.checked).map((cb) => cb.value);
          scope.deniedGroups = [];
        } else {
          scope.deniedGroups = groupCbs.filter((cb) => !cb.checked).map((cb) => cb.value);
        }
        const privToggle = drawer.querySelector('.fc-scope-allow-private');
        if (privToggle) scope.allowPrivate = privToggle.checked;
      } else {
        scope.allowedGroups = groupCbs.filter((cb) => cb.checked).map((cb) => cb.value);
        if (s.privateMode === 'bool') {
          const privToggle = drawer.querySelector('.fc-scope-allow-private');
          if (privToggle) scope.allowPrivate = privToggle.checked;
        } else if (s.privateMode === 'list') {
          scope.allowedPrivate = privateCbs.filter((cb) => cb.checked).map((cb) => cb.value);
        }
      }
      await applyAction({ action: 'feature-scope', featureId: feature.id, scope });
      const liveResult = document.querySelector(`.fc-scope-drawer[data-scope-feature="${feature.id}"] .fc-scope-result`);
      if (liveResult) liveResult.textContent = '已保存并立即生效';
    } catch (error) {
      if (result) result.textContent = `保存失败：${error.message}`;
    } finally {
      if (btn.isConnected) btn.disabled = false;
    }
  });

  refreshCounts();
}

export {
  baseBadgeHtml,
  bindScopeEditor,
  buildUnifiedChatDirectory,
  describeFeatureScopeBrief,
  describeReasonList,
  loadAccessDirectory,
  renderScopeEditorHtml
};
