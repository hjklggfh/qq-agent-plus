import { switchTab } from '../app.js';
import { api } from '../core/api.js';
import { askForConfirmation } from '../core/dom-util.js';
import { $, esc } from '../core/dom.js';
import { FEATURE_CATALOG, FEATURE_CATEGORIES } from '../core/feature-catalog.js';
import { fmtTime } from '../core/format.js';
import { state } from '../core/state.js';
import { renderChatsWorkbench } from './feature-center-chats.js';
import {
  bindScopeEditor,
  describeFeatureScopeBrief,
  loadAccessDirectory,
  renderScopeEditorHtml
} from './feature-center-directory.js';

const BACKGROUND_STATE_LABELS = { waiting: '等待调度', running: '执行中', disabled: '已关闭', stopped: '未启动', error: '异常' };

function fallbackFeatureEnabled(item, config) {
  if (item.id === 'pixiv-meitu') {
    const px = config?.pixiv || {};
    return Boolean((px.meituGroups || []).length || px.meituAllowPrivate === true);
  }
  const section = item.nestedKey
    ? config?.[item.configKey]?.[item.nestedKey]
    : config?.[item.configKey];
  const raw = section?.[item.enabledKey || 'enabled'];
  return item.defaultEnabled ? raw !== false : raw === true;
}

function fallbackBaseAccess(config) {
  const c = config || {};
  return {
    allow: {
      groups: Array.isArray(c.allow?.groups) ? c.allow.groups.map(String) : [],
      private: Array.isArray(c.allow?.private) ? c.allow.private.map(String) : []
    },
    deny: {
      groups: Array.isArray(c.deny?.groups) ? c.deny.groups.map(String) : [],
      private: Array.isArray(c.deny?.private) ? c.deny.private.map(String) : []
    },
    allowAllWhenEmpty: c.allowAllWhenEmpty === true,
    ownerUin: String(c.admin?.ownerUin || '').trim()
  };
}

function renderFeatureCenter() {
  const view = state.featureCenterView === 'chats' ? 'chats' : 'features';
  return `<div id="feature-center">
    <div class="fc-header">
      <div>
        <h3>功能与群权限中心</h3>
        <p class="hint">统一管理 28 项功能总开关、基础聊天白名单/黑名单、分群功能授权与单群行为参数；详细参数、密钥与历史记录仍保留在各功能子页。</p>
      </div>
      <div class="fc-header-actions">
        <button id="feature-center-refresh" type="button" class="btn btn-small">刷新状态</button>
      </div>
    </div>
    <p id="feature-center-note" class="hint" role="status"></p>
    <div id="feature-center-summary" class="fc-summary-bar"></div>
    <div id="feature-center-view-tabs" class="fc-view-tabs" role="tablist" aria-label="权限管理视角">
      <button type="button" role="tab" class="${view === 'features' ? 'active' : ''}" aria-selected="${view === 'features'}" data-fc-view="features">按功能管理</button>
      <button type="button" role="tab" class="${view === 'chats' ? 'active' : ''}" aria-selected="${view === 'chats'}" data-fc-view="chats">按群 / 会话管理</button>
    </div>

    <div id="fc-panel-features" class="${view === 'features' ? '' : 'hidden'}">
      <div class="field-row">
        <div class="field">
          <label for="feature-center-search">查找功能</label>
          <input id="feature-center-search" type="search" placeholder="功能名称、简写或用途" value="${esc(state.featureCenterQuery)}">
        </div>
        <div class="field">
          <label for="feature-center-filter">显示范围</label>
          <select id="feature-center-filter">
            ${[
              ['all', '全部功能'],
              ['enabled', '已启用'],
              ['disabled', '已关闭'],
              ['scoped', '支持分群/私聊范围'],
              ['attention', '异常或待核对']
            ].map(([value, name]) => `<option value="${value}" ${state.featureCenterFilter === value ? 'selected' : ''}>${name}</option>`).join('')}
          </select>
        </div>
      </div>
      <div id="feature-center-cat-bar" class="fc-cat-bar"></div>
      <div id="feature-center-list" class="feature-center-grid"></div>
    </div>

    <div id="fc-panel-chats" class="${view === 'chats' ? '' : 'hidden'}">
      <div id="feature-center-chats-host"></div>
    </div>

    <div class="fc-tasks-section">
      <h3>后台任务</h3>
      <p class="hint">检查完成表示调度检查正常结束，不代表已发送消息；发送成功以功能记录为准。进程内检查时间在重启后重新积累。发送结果待核对时不会在这里自动重试。</p>
      <div id="background-task-list" class="feature-center-grid"></div>
      <p id="feature-external-tasks" class="hint"></p>
    </div>
  </div>`;
}

function openFeatureSettings(id) {
  const feature = FEATURE_CATALOG.find(item => item.id === id);
  if (!feature) return;
  if (feature.tab) {
    switchTab(feature.tab);
    return;
  }
  state.settingsSection = feature.section || feature.id;
  switchTab('settings');
}

function isUserActivelyEditing() {
  if (state.featureCenterExpandedFeature) return true;
  if (state.featureCenterBehaviorDirty) return true;
  const active = document.activeElement;
  if (!active || active === document.body) return false;
  if (!active.matches('input, select, textarea')) return false;
  return Boolean(active.closest('#feature-center-chats-host, #feature-center-list'));
}

function renderSummaryBar(access) {
  const bar = $('#feature-center-summary');
  if (!bar) return;
  const base = access?.base || fallbackBaseAccess(state.config);
  const allowGroups = base.allow?.groups?.length || 0;
  const allowPrivate = base.allow?.private?.length || 0;
  const denyGroups = base.deny?.groups?.length || 0;
  const denyPrivate = base.deny?.private?.length || 0;
  const denyTotal = denyGroups + denyPrivate;
  const stats = access?.stats || null;

  bar.innerHTML = `<div class="fc-summary-metrics">
      <span class="fc-metric"><strong>基础白名单</strong> ${allowGroups} 群 · ${allowPrivate} 私聊</span>
      <span class="fc-metric ${denyTotal ? 'is-danger' : ''}"><strong>黑名单屏蔽</strong> ${denyGroups} 群 · ${denyPrivate} 私聊</span>
      ${stats ? `<span class="fc-metric"><strong>总开关</strong> ${stats.enabledFeatures} / ${stats.totalFeatures} 已开启</span>` : ''}
      ${stats?.attentionChats ? `<span class="fc-metric is-warn"><strong>待留意</strong> ${stats.attentionChats} 个会话含未生效授权</span>` : ''}
    </div>
    <div class="fc-summary-controls">
      <label class="fc-inline-check" title="白名单为空时是否放行所有未拉黑的会话">
        <input type="checkbox" id="fc-allow-all-empty" ${base.allowAllWhenEmpty ? 'checked' : ''} />
        <span>白名单为空时放行全部</span>
      </label>
      <button type="button" class="btn btn-small" data-fc-jump-allow="1">基础白名单详情</button>
    </div>`;

  bar.querySelector('#fc-allow-all-empty')?.addEventListener('change', async (event) => {
    const cb = event.currentTarget;
    const next = cb.checked;
    if (next && !await askForConfirmation('开启“白名单为空时放行全部”后，当群或私聊白名单为空时，机器人会响应所有未拉黑的会话。确认开启？')) {
      cb.checked = false;
      return;
    }
    cb.disabled = true;
    try {
      await applyAccessAction({ action: 'base-chat', mode: 'allow-all-when-empty', allowAllWhenEmpty: next });
    } catch (error) {
      cb.checked = !next;
      cb.disabled = false;
      const note = $('#feature-center-note');
      if (note) note.textContent = `更新失败：${error.message}`;
    }
  });

  bar.querySelector('[data-fc-jump-allow]')?.addEventListener('click', () => {
    state.settingsSection = 'allow';
    switchTab('settings');
  });
}

function renderBackgroundTasks(data) {
  const list = $('#background-task-list');
  const ext = $('#feature-external-tasks');
  if (!list) return;
  const tasks = data?.tasks || [];
  list.innerHTML = tasks.map(task => `<article class="feature-center-card">
    <div class="feature-center-heading"><strong>${esc(task.name)}</strong><span>${esc(BACKGROUND_STATE_LABELS[task.state] || '状态未知')}</span></div>
    <p class="hint">${esc(task.schedule)}</p>
    <p class="hint">${task.nextKind === 'schedule' ? '下次调度' : '下次检查'}：${task.nextRunAt ? esc(fmtTime(task.nextRunAt)) : task.enabled === false || ['disabled', 'stopped'].includes(task.state) ? '未安排' : '暂未提供时间'}</p>
    <p class="hint">${task.successKind === 'delivery' ? '最近发送成功' : '最近检查完成'}：${task.lastSuccessAt ? esc(fmtTime(task.lastSuccessAt)) : '尚无记录'}</p>
    ${task.lastRunAt ? `<p class="hint">最近执行：${esc(fmtTime(task.lastRunAt))}</p>` : ''}
    ${task.failureReason ? `<p class="hint error">最近失败${task.lastErrorAt ? `（${esc(fmtTime(task.lastErrorAt))}）` : ''}：${esc(task.failureReason)}</p>` : ''}
    ${task.needsReview ? '<p class="hint">有发送结果待核对，请到功能页查看。</p>' : ''}
    ${task.error && !task.failureReason ? `<p class="hint error">${esc(task.error)}</p>` : ''}
    ${task.featureId ? `<button class="btn btn-small" type="button" data-feature-open="${esc(task.featureId)}">打开设置</button>` : '<small class="muted">系统任务，随应用启动和停止</small>'}</article>`).join('') || '<p class="hint">后台状态尚未加载。</p>';
  if (ext) ext.textContent = (data?.external || []).join('；');
}

function buildFeatureAttentionHints(feature, access, relevantTasks) {
  const hints = [];
  const pushUnique = (text) => {
    if (text && !hints.includes(text)) hints.push(text);
  };
  if (relevantTasks.some(task => task.state === 'error')) pushUnique('后台异常');
  if (relevantTasks.some(task => task.needsReview)) pushUnique('有发送结果待核对');
  if (Array.isArray(feature.warnings)) {
    for (const warning of feature.warnings) pushUnique(warning);
    return hints;
  }
  const s = feature.scopeSummary;
  if (s && feature.enabled && feature.hasGlobalToggle !== false) {
    if (s.groupMode === 'allowlist' && !s.allowedGroups?.length && !s.allowPrivate && !(s.allowedPrivate?.length)) {
      pushUnique('已开启但尚未授权任何群或私聊');
    }
  }
  if (feature.id === 'daily-report' && feature.enabled && access?.base && !access.base.ownerUin) {
    pushUnique('未配置全局管理员 QQ，汇报无法投递');
  }
  return hints;
}

function renderFeaturesView(data) {
  const box = $('#feature-center-list');
  if (!box) return;
  const access = data?.access || null;
  const features = data?.features || FEATURE_CATALOG.map(item => ({
    ...item,
    enabled: fallbackFeatureEnabled(item, state.config)
  }));
  const tasks = data?.tasks || [];

  // 分类筛选栏
  const catBar = $('#feature-center-cat-bar');
  if (catBar) {
    const counts = new Map();
    for (const f of features) counts.set(f.category, (counts.get(f.category) || 0) + 1);
    catBar.innerHTML = [
      ['all', `全部 (${features.length})`],
      ...FEATURE_CATEGORIES.map((cat) => [cat, `${cat} (${counts.get(cat) || 0})`])
    ].map(([val, label]) => `<button type="button" class="fc-cat-chip ${state.featureCenterCategory === val ? 'active' : ''}" data-fc-cat="${esc(val)}">${esc(label)}</button>`).join('');
    catBar.querySelectorAll('[data-fc-cat]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.featureCenterCategory = btn.dataset.fcCat;
        renderFeaturesView(state.featureCenterData);
      });
    });
  }

  const query = state.featureCenterQuery.trim().toLowerCase();
  const catFilter = state.featureCenterCategory || 'all';
  const selected = features.filter(feature => {
    if (catFilter !== 'all' && feature.category !== catFilter) return false;
    const relevant = tasks.filter(task => task.featureId === feature.id);
    const hints = buildFeatureAttentionHints(feature, access, relevant);
    const attention = hints.length > 0;
    const matchText = !query || `${feature.name} ${feature.shortName || ''} ${feature.description} ${feature.category} ${feature.id}`.toLowerCase().includes(query);
    if (!matchText) return false;
    if (state.featureCenterFilter === 'enabled') return feature.enabled === true;
    if (state.featureCenterFilter === 'disabled') return feature.enabled !== true;
    if (state.featureCenterFilter === 'scoped') return Boolean(feature.scopeSummary);
    if (state.featureCenterFilter === 'attention') return attention;
    return true;
  });

  box.innerHTML = selected.map(feature => {
    const relevant = tasks.filter(task => task.featureId === feature.id);
    const summary = relevant.map(task => task.needsReview ? '发送结果待核对' : BACKGROUND_STATE_LABELS[task.state] || '状态未知').join(' · ');
    const hints = buildFeatureAttentionHints(feature, access, relevant);
    const expanded = state.featureCenterExpandedFeature === feature.id && Boolean(feature.scopeSummary);
    const hasToggle = feature.hasGlobalToggle !== false;
    const statusLabel = !hasToggle
      ? (feature.enabled ? '已授权会话' : '未授权会话')
      : (feature.enabled ? '已启用' : '已关闭');

    return `<article class="feature-center-card ${expanded ? 'is-expanded' : ''} ${feature.enabled ? 'is-on' : 'is-off'}" data-feature-card="${esc(feature.id)}">
      <div class="feature-center-heading">
        <div class="fc-card-title">
          <strong>${esc(feature.name)}</strong>
          <span class="fc-pill ${feature.enabled ? 'fc-pill-ok' : 'fc-pill-muted'}">${statusLabel}</span>
        </div>
        ${hasToggle ? `<label class="fc-switch" title="切换「${esc(feature.name)}」全局开关">
          <input type="checkbox" class="fc-global-toggle" data-feature-toggle="${esc(feature.id)}" ${feature.enabled ? 'checked' : ''} />
          <span class="fc-slider"></span>
        </label>` : ''}
      </div>
      <div class="fc-card-meta">
        <small class="muted">${esc(feature.category)}</small>
        <small class="fc-scope-brief">${esc(describeFeatureScopeBrief(feature, access))}</small>
      </div>
      <p class="fc-card-desc">${esc(feature.description)}</p>
      ${hints.length ? `<div class="fc-card-warnings">${hints.map((h) => `<span class="fc-pill fc-pill-warn">⚠ ${esc(h)}</span>`).join('')}</div>` : ''}
      ${summary ? `<p class="hint">后台：${esc(summary)}</p>` : '<p class="hint">按请求触发或由会话规则控制</p>'}
      <div class="fc-card-actions">
        ${feature.scopeSummary ? `<button class="btn btn-small ${expanded ? 'btn-primary' : ''}" type="button" data-feature-scope-toggle="${esc(feature.id)}">${expanded ? '收起范围' : '管理群/私聊范围'}</button>` : ''}
        <button class="btn btn-small" type="button" data-feature-open="${esc(feature.id)}">打开设置</button>
      </div>
      ${expanded ? renderScopeEditorHtml(feature, access) : ''}
    </article>`;
  }).join('') || '<p class="hint">没有符合条件的功能。</p>';

  // 绑定卡片内全局开关
  box.querySelectorAll('.fc-global-toggle').forEach((cb) => {
    cb.addEventListener('change', async () => {
      cb.disabled = true;
      try {
        await applyAccessAction({
          action: 'global-toggle',
          featureId: cb.dataset.featureToggle,
          enabled: cb.checked
        });
      } catch (error) {
        cb.checked = !cb.checked;
        cb.disabled = false;
        const note = $('#feature-center-note');
        if (note) note.textContent = `切换失败：${error.message}`;
      }
    });
  });

  // 绑定范围抽屉开关
  box.querySelectorAll('[data-feature-scope-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.featureScopeToggle;
      state.featureCenterExpandedFeature = state.featureCenterExpandedFeature === id ? '' : id;
      renderFeaturesView(state.featureCenterData);
      if (state.featureCenterExpandedFeature && !state.featureCenterDirectory.loaded) {
        loadAccessDirectory().then(() => {
          if ($('#feature-center-list')?.isConnected) renderFeaturesView(state.featureCenterData);
        });
      }
    });
  });

  // 若有展开的范围编辑器，绑定其内部事件
  if (state.featureCenterExpandedFeature) {
    const drawer = box.querySelector(`.fc-scope-drawer[data-scope-feature="${state.featureCenterExpandedFeature}"]`);
    const feature = selected.find((f) => f.id === state.featureCenterExpandedFeature);
    if (drawer && feature) {
      bindScopeEditor(drawer, feature, access, applyAccessAction);
      drawer.querySelector('.fc-scope-close')?.addEventListener('click', () => {
        state.featureCenterExpandedFeature = '';
        renderFeaturesView(state.featureCenterData);
      });
    }
  }
}

function updateViewTabs() {
  const view = state.featureCenterView === 'chats' ? 'chats' : 'features';
  const tabs = $('#feature-center-view-tabs');
  if (tabs) {
    tabs.querySelectorAll('[data-fc-view]').forEach((btn) => {
      const active = btn.dataset.fcView === view;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
  }
  $('#fc-panel-features')?.classList.toggle('hidden', view !== 'features');
  $('#fc-panel-chats')?.classList.toggle('hidden', view !== 'chats');
}

function updateFeatureCenter({ skipActiveViews = false } = {}) {
  const root = $('#feature-center');
  if (!root) return;
  const data = state.featureCenterData;
  updateViewTabs();
  renderSummaryBar(data?.access || null);
  renderBackgroundTasks(data);
  if (skipActiveViews) return;
  if (state.featureCenterView === 'chats') {
    const host = $('#feature-center-chats-host');
    renderChatsWorkbench(host, data, {
      applyAction: applyAccessAction,
      openFeatureSettings,
      onRerender: (reload = false) => {
        if (reload) loadFeatureCenter({ quiet: true, forceRender: true });
        else updateFeatureCenter();
      }
    });
  } else {
    renderFeaturesView(data);
  }
}

async function applyAccessAction(payload) {
  const note = $('#feature-center-note');
  const res = await api('/api/access-center/apply', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
  if (res.config) state.config = res.config;
  const prev = state.featureCenterData || {};
  state.featureCenterData = {
    ...prev,
    features: Array.isArray(res.features) ? res.features : (prev.features || []),
    access: res.access || prev.access || null,
    tasks: Array.isArray(res.tasks) ? res.tasks : (prev.tasks || []),
    runtime: prev.runtime || null,
    external: prev.external || [],
    observedAt: res.observedAt || Date.now()
  };
  updateFeatureCenter();
  if (note && res.note) {
    note.textContent = `${res.note}（${fmtTime(res.observedAt || Date.now())}）`;
  }
  return res;
}

async function loadFeatureCenter({ quiet = false, forceRender = false } = {}) {
  const note = $('#feature-center-note');
  if (!note || note.dataset.loading) return;
  note.dataset.loading = '1';
  const requestId = ++state.featureCenterRequest;
  if (!quiet) note.textContent = '正在读取功能和后台任务状态…';
  try {
    const data = await api('/api/features');
    if (!Array.isArray(data.features) || !Array.isArray(data.tasks)) throw new Error('服务未返回功能状态');
    if (!note.isConnected || requestId !== state.featureCenterRequest) return;
    state.featureCenterData = data;
    const skipActiveViews = quiet && !forceRender && isUserActivelyEditing();
    updateFeatureCenter({ skipActiveViews });
    const mode = data.runtime?.paused ? '已暂停' : data.runtime?.mode === 'observe' ? '观察模式' : '启用模式';
    note.textContent = `已刷新 ${fmtTime(data.observedAt)} · ${data.features.length} 个功能 · ${data.tasks.length} 项后台任务 · ${mode}。各任务沿用自己的执行规则。`;
  } catch (error) {
    if (note.isConnected) note.textContent = `状态读取失败：${error.message}`;
  } finally {
    delete note.dataset.loading;
  }
}

function bindFeatureCenter() {
  updateFeatureCenter();
  $('#feature-center-search')?.addEventListener('input', event => {
    state.featureCenterQuery = event.target.value;
    renderFeaturesView(state.featureCenterData);
  });
  $('#feature-center-filter')?.addEventListener('change', event => {
    state.featureCenterFilter = event.target.value;
    renderFeaturesView(state.featureCenterData);
  });
  $('#feature-center-refresh')?.addEventListener('click', () => {
    if (state.featureCenterView === 'chats' || state.featureCenterExpandedFeature) {
      loadAccessDirectory({ force: true }).then(() => {
        if ($('#feature-center')?.isConnected) updateFeatureCenter();
      });
    }
    loadFeatureCenter({ forceRender: true });
  });
  $('#feature-center-view-tabs')?.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-fc-view]');
    if (!btn) return;
    const nextView = btn.dataset.fcView === 'chats' ? 'chats' : 'features';
    if (state.featureCenterView === nextView) return;
    state.featureCenterView = nextView;
    state.featureCenterBehaviorDirty = false;
    updateFeatureCenter();
    if (nextView === 'chats' && !state.featureCenterDirectory.loaded) {
      loadAccessDirectory().then(() => {
        if ($('#feature-center')?.isConnected && state.featureCenterView === 'chats') updateFeatureCenter();
      });
    }
  });
  $('#feature-center')?.addEventListener('click', event => {
    const button = event.target.closest('[data-feature-open]');
    if (button) openFeatureSettings(button.dataset.featureOpen);
  });
  loadFeatureCenter();
  if (state.featureCenterView === 'chats' || state.featureCenterExpandedFeature) {
    loadAccessDirectory().then(() => {
      if ($('#feature-center')?.isConnected) updateFeatureCenter();
    });
  }
}

export { renderFeatureCenter, bindFeatureCenter, loadFeatureCenter };
