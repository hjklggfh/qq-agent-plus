// UI 真实 DOM 冒烟（改进方案 #1 A 档）：happy-dom 提供真实 DOM 语义（对比 render-test 的
// 手写桩件），加载 index.html 骨架 + 全部 ui/*.js（按 script 清单顺序），断言：
// 所有主导航入口都不抛、api() 走 fetch 桩、登录表单提交走通。
// **缺 happy-dom 时自动跳过** —— D6 约定：更新器用 --omit=dev 不装 devDeps，
// 这条 skip 路径是必须守住的（不许删；删了更新器环境会红）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';
import { toClassicScript } from './helpers/ui-module-source.mjs';
import { FEATURE_CATALOG as PUBLIC_FEATURES } from '../ui/core/feature-catalog.js';

let WindowClass = null;
try {
  ({ Window: WindowClass } = await import('happy-dom'));
} catch (e) {
  // 只有"依赖确实没装"才跳过（生产/更新器环境是 npm ci --omit=dev）；装了却加载失败
  // （版本与 Node 不兼容 / 包损坏）必须抛出去 —— 否则这层门禁静默消失，CI 照样绿（2026-10-01 审查）。
  if (e?.code !== 'ERR_MODULE_NOT_FOUND') throw e;
}
const SKIP = WindowClass ? false : 'happy-dom 未安装（devDependencies；--omit=dev 环境按约定跳过）';

const UI = path.resolve('ui');
const RAW_HTML = fs.readFileSync(path.join(UI, 'index.html'), 'utf8');
const SCRIPT_FILES = [...RAW_HTML.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1].replace(/^\//, ''));
const TABS = [...new Set([...RAW_HTML.matchAll(/data-tab="([a-z-]+)"/g)].map((m) => m[1]))];

function settle(ms = 250) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('JM 并发 1～48 与 CDN 回退策略在真实 DOM 显示、保存后保持一致', { skip: SKIP }, async () => {
  const { window, ctx } = loadPage();
  await settle();
  try {
    const cfg = {
      jm: {
        concurrency: 48,
        cdnStrategy: 'fixed',
        rankTopN: 48,
        rankCategoryTopN: 24,
        rankCacheTtlMinutes: 60,
        rankPushEnabled: true,
        rankPushTime: '00:05',
        rankPushKinds: ['daily', 'weekly'],
        rankPushChats: ['group:747206342', 'group:892485992'],
      },
    };
    window.__jmConfig = cfg;
    vm.runInContext('state.config = __jmConfig; state.settingsSection = "jm";', ctx);
    const container = window.document.createElement('div');
    window.document.body.append(container);
    container.innerHTML = vm.runInContext('renderJmSection(__jmConfig)', ctx);
    const input = container.querySelector('#cfg-jm-concurrency');
    assert.equal(input.max, '48');
    assert.equal(input.value, '48');
    assert.equal(container.querySelector('#cfg-jm-cdn-strategy').value, 'fixed');
    assert.equal(container.querySelector('#cfg-jm-rank-top-n').max, '60');
    assert.equal(container.querySelector('#cfg-jm-rank-top-n').value, '48');
    assert.equal(container.querySelector('#cfg-jm-rank-cat-top-n').max, '60');
    assert.equal(container.querySelector('#cfg-jm-rank-cat-top-n').value, '24');
    assert.equal(container.querySelector('#cfg-jm-rank-ttl').value, '60');
    assert.equal(container.querySelector('#cfg-jm-rank-push-enabled').checked, true);
    assert.equal(container.querySelector('#cfg-jm-rank-push-time').value, '00:05');
    assert.equal(container.querySelector('#cfg-jm-rank-push-chats').value, '747206342, 892485992');
    const patches = [];
    window.fetch = async (_url, opts = {}) => {
      if (opts.method === 'POST') patches.push(JSON.parse(opts.body));
      return { ok: true, json: async () => ({ config: cfg }) };
    };
    await window.saveConfig({ quiet: true });
    assert.equal(patches[0].jm.concurrency, 48);
    assert.equal(patches[0].jm.cdnStrategy, 'fixed');
    assert.equal(patches[0].jm.rankTopN, 48);
    assert.equal(patches[0].jm.rankCategoryTopN, 24);
    assert.equal(patches[0].jm.rankCacheTtlMinutes, 60);
    assert.equal(patches[0].jm.rankPushEnabled, true);
    assert.equal(patches[0].jm.rankPushTime, '00:05');
    assert.deepEqual(patches[0].jm.rankPushKinds, ['daily', 'weekly']);
    assert.deepEqual(patches[0].jm.rankPushChats, ['group:747206342', 'group:892485992']);
    input.value = '1';
    container.querySelector('#cfg-jm-cdn-strategy').value = 'adaptive';
    container.querySelector('#cfg-jm-rank-push-chats').value = '747206342';
    container.querySelector('#cfg-jm-rank-kind-total').checked = true;
    await window.saveConfig({ quiet: true });
    assert.equal(patches[1].jm.concurrency, 1);
    assert.equal(patches[1].jm.cdnStrategy, 'adaptive');
    assert.deepEqual(patches[1].jm.rankPushChats, ['group:747206342']);
    assert.deepEqual(patches[1].jm.rankPushKinds, ['daily', 'weekly', 'total']);
  } finally { window.happyDOM?.abort?.(); }
});

function loadPage() {
  const window = new WindowClass({ url: 'http://127.0.0.1:3210/' });
  // 骨架进 DOM；script 标签不交给 happy-dom 自己加载，由测试按清单手动按序执行
  window.document.write(RAW_HTML.replace(/<script[^>]*>\s*<\/script>/g, ''));
  const fetchLog = [];
  const cfgStub = {
    api: { model: 'smoke-model', maxRounds: 3 },
    allow: { groups: ['10001'], private: [] },
    server: {}, runtime: { mode: 'observe' },
    webSearch: { enabled: false }, asr: {}, tts: {},
    identityPilot: {}, slangPilot: {}, incidentPilot: {}, memory: {}
  };
  window.fetch = async (url) => {
    fetchLog.push(String(url));
    return {
      ok: true,
      status: 200,
      json: async () => (String(url).includes('/api/config') ? cfgStub : String(url) === '/api/features'
        ? { features: PUBLIC_FEATURES.map(feature => ({ ...feature, enabled: false })), tasks: [], observedAt: Date.now() } : {})
    };
  };
  window.EventSource = class EventSourceStub {
    constructor() { this.readyState = 0; }
    addEventListener() {}
    close() {}
  };
  const errors = [];
  window.addEventListener('error', (event) => errors.push(String(event?.error ?? event?.message ?? event)));
  const ctx = vm.createContext(window);
  for (const file of SCRIPT_FILES) {
    const raw = fs.readFileSync(path.join(UI, file), 'utf8');
    new vm.Script(toClassicScript(raw, file), { filename: `ui/${file}` }).runInContext(ctx);
  }
  return { window, fetchLog, errors, ctx };
}

test('真实 DOM 冒烟：加载全部脚本、主导航切换入口不抛', { skip: SKIP }, async () => {
  const { window, errors } = loadPage();
  await settle();
  try {
    assert.ok(SCRIPT_FILES.length >= 12, `脚本清单应含 i18n+core+app+8 外挂，实际 ${SCRIPT_FILES.length}`);
    assert.deepEqual(errors, [], `加载期出现未捕获错误：${errors.join(' | ')}`);
    assert.ok(typeof window.switchTab === 'function', 'switchTab 应可用');
    const failed = [];
    for (const tab of TABS) {
      try {
        window.switchTab(tab);
        await settle(30);
      } catch (error) {
        failed.push(`${tab}: ${error?.message ?? error}`);
      }
    }
    assert.deepEqual(failed, [], `这些 tab 的渲染入口抛错：${failed.join(' | ')}`);
  } finally { window.happyDOM?.abort?.(); }
});

test('总览用量图只在首次加载时播放入场动画', { skip: SKIP }, async () => {
  const { window, errors } = loadPage();
  await settle();
  try {
    const doc = window.document;
    window.switchTab('overview');
    await settle();
    assert.ok(doc.querySelector('.overview-chart.is-entering'));
    doc.querySelector('[data-overview-refresh]').click();
    await settle();
    assert.ok(doc.querySelector('.overview-chart'));
    assert.equal(doc.querySelector('.overview-chart.is-entering'), null);
    assert.deepEqual(errors, []);
  } finally { window.happyDOM?.abort?.(); }
});

test('功能、游戏和记忆入口能抵达原有页面', { skip: SKIP }, async () => {
  const { window, errors } = loadPage();
  await settle();
  try {
    const doc = window.document;
    doc.querySelector('[data-tab="features"]').click();
    await settle(60);
    assert.ok(doc.querySelector('[data-tab="features"]').classList.contains('active'));
    assert.ok(doc.querySelector('#view-settings').classList.contains('active'));
    assert.ok(doc.querySelector('#settings-sidebar').innerHTML.includes('data-section="image-search"'));
    assert.ok(!doc.querySelector('#settings-sidebar').innerHTML.includes('data-section="api"'));
    doc.querySelector('#settings-sidebar [data-section="pixiv"]').click();
    await settle(60);
    assert.ok(doc.querySelector('#settings-sidebar [data-section="pixiv"]').classList.contains('active'));
    assert.ok(doc.querySelector('#settings-form').innerHTML.includes('PID'));

    doc.querySelector('[data-tab="games"]').click();
    assert.ok(doc.querySelector('#view-games').classList.contains('active'));
    doc.querySelector('[data-game-section="groupGame"]').click();
    await settle(60);
    assert.ok(doc.querySelector('#view-settings').classList.contains('active'));
    assert.ok(doc.querySelector('#settings-sidebar').innerHTML.includes('data-section="groupGame"'));
    assert.ok(doc.querySelector('[data-tab="games"]').classList.contains('active'));
    doc.querySelector('[data-tab="games"]').click();
    doc.querySelector('[data-game-target="trpg"]').click();
    await settle(60);
    assert.ok(doc.querySelector('#view-trpg').classList.contains('active'));
    assert.ok(doc.querySelector('[data-tab="games"]').classList.contains('active'));

    doc.querySelector('[data-tab="memory"]').click();
    doc.querySelector('[data-memory-tab="people-memory"]').click();
    await settle(60);
    assert.ok(doc.querySelector('#view-people-memory').classList.contains('active'));
    assert.ok(doc.querySelector('[data-tab="memory"]').classList.contains('active'));
    assert.deepEqual(errors, []);
  } finally { window.happyDOM?.abort?.(); }
});

test('功能总览可筛选、刷新与跳转，状态刷新保留输入且不执行后台任务', { skip: SKIP }, async () => {
  const { window, errors } = loadPage();
  await settle();
  try {
    const calls = []; const previousFetch = window.fetch;
    window.fetch = async (url, options = {}) => {
      if (url !== '/api/features') return previousFetch(url, options);
      calls.push(options.method || 'GET');
      return { ok: true, json: async () => ({
        features: PUBLIC_FEATURES.map(feature => ({ ...feature, enabled: feature.id === 'daily-report' })),
        tasks: [{ id: 'daily-report', featureId: 'daily-report', name: '汇报后台', state: 'waiting', needsReview: true, schedule: '每日23:00',
          successKind: 'delivery', lastSuccessAt: 1792750000000, nextRunAt: 1792760000000,
          lastErrorAt: 1792740000000, failureReason: '<img src=x onerror=alert(1)>' },
        { id: 'reminders', name: '提醒检查', state: 'error', enabled: false, successKind: 'check' }],
        external: ['外部定时器独立管理'], observedAt: Date.now()
      }) };
    };
    window.switchTab('features'); await settle(60);
    const doc = window.document;
    assert.equal(Boolean(doc.querySelector('#feature-center')), true);
    assert.equal(Boolean(doc.querySelector('[data-global-admin-settings]')), false, 'overview is not a settings editor');
    assert.equal(doc.querySelectorAll('#feature-center-list article').length, PUBLIC_FEATURES.length);
    const search = doc.querySelector('#feature-center-search');
    search.value = '汇报'; search.dispatchEvent(new window.Event('input'));
    assert.equal(doc.querySelectorAll('#feature-center-list article').length, 1);
    doc.querySelector('#feature-center-refresh').click(); await settle(30);
    assert.equal(search.value, '汇报');
    assert.match(doc.querySelector('#background-task-list').textContent, /待核对/);
    const taskText = doc.querySelector('#background-task-list').textContent;
    assert.match(taskText, /最近发送成功/); assert.match(taskText, /最近检查完成/);
    assert.match(taskText, /下次检查/); assert.match(taskText, /尚无记录/); assert.match(taskText, /未安排/);
    assert.match(taskText, /最近失败/);
    assert.equal(doc.querySelectorAll('#background-task-list img').length, 0, 'failure text is escaped');
    doc.querySelector('#feature-center-list [data-feature-open="daily-report"]').click(); await settle(60);
    assert.equal(Boolean(doc.querySelector('#daily-report-time')), true);
    assert.equal(calls.every(method => method === 'GET'), true);
    assert.deepEqual(errors, []);
  } finally { window.happyDOM?.abort?.(); }
});

test('功能中的每晚汇报可选择内容，预览不发送，切页保留草稿且保存只改自身', { skip: SKIP }, async () => {
  const { window, errors } = loadPage();
  await settle();
  try {
    const calls = []; const previews = [];
    let saved = { enabled: true, time: '23:00' };
    const previousFetch = window.fetch;
    window.fetch = async (url, options = {}) => {
      if (url === '/api/daily-report') return { ok: true, json: async () => ({
        settings: { enabled: true, time: '23:00' }, last: { day: '2026-10-23', outcome: 'unknown' }
      }) };
      if (url === '/api/config' && options.method === 'POST') {
        calls.push(JSON.parse(options.body));
        saved = calls.at(-1).dailyReport;
        return { ok: true, json: async () => ({ ok: true }) };
      }
      if (url === '/api/config') {
        const response = await previousFetch(url, options);
        return { ok: true, json: async () => ({ ...await response.json(), dailyReport: saved }) };
      }
      if (url === '/api/daily-report/preview') {
        previews.push(JSON.parse(options.body));
        return { ok: true, json: async () => ({ text: 'Token：150\n<script>preview text</script>' }) };
      }
      return previousFetch(url, options);
    };
    window.switchTab('features'); await settle(60);
    const doc = window.document;
    doc.querySelector('[data-section="daily-report"]').click(); await settle(30);
    assert.equal(doc.querySelector('#daily-report-time').value, '23:00');
    assert.match(doc.querySelector('#daily-report-hint').textContent, /待核对/);
    doc.querySelector('#daily-report-time').value = '23:55';
    doc.querySelector('#daily-report-time').dispatchEvent(new window.Event('change'));
    doc.querySelector('#daily-report-content-cost').checked = false;
    doc.querySelector('#daily-report-content-cost').dispatchEvent(new window.Event('change'));
    doc.querySelector('#daily-report-preview').click(); await settle(30);
    assert.equal(previews[0].content.cost, false);
    assert.equal(Boolean(doc.querySelector('#daily-report-preview-result script')), false);
    assert.match(doc.querySelector('#daily-report-preview-result').textContent, /preview text/);
    assert.equal(calls.length, 0, 'preview never saves configuration');
    doc.querySelector('[data-section="image-search"]').click();
    doc.querySelector('[data-section="daily-report"]').click(); await settle(30);
    assert.equal(doc.querySelector('#daily-report-time').value, '23:55');
    assert.equal(doc.querySelector('#daily-report-content-cost').checked, false);
    doc.querySelector('#save-cfg-btn').click(); await settle(80);
    assert.deepEqual(Object.keys(calls[0]), ['dailyReport']);
    assert.equal(calls[0].dailyReport.time, '23:55');
    assert.equal(calls[0].dailyReport.content.cost, false);
    assert.equal(calls[0].dailyReport.content.tokens, true);
    doc.querySelector('#daily-report-enabled').checked = false;
    doc.querySelector('#save-cfg-btn').click(); await settle(80);
    assert.equal(calls[1].dailyReport.enabled, false);
    window.switchTab('usage'); await settle(30);
    // Settings stay mounted while hidden. Scope to the usage view, and compare a
    // primitive: formatting a failed assertion's happy-dom node can exhaust memory.
    assert.equal(Boolean(doc.querySelector('#view-usage #daily-report-time')), false, 'usage view has no duplicate editor');
    assert.deepEqual(errors, []);
  } finally { window.happyDOM?.abort?.(); }
});

test('外观系统可即时切换、保存并恢复默认', { skip: SKIP }, async () => {
  const { window, errors } = loadPage();
  await settle();
  try {
    const doc = window.document;
    doc.querySelector('[data-tab="settings"]').click();
    await settle(60);
    doc.querySelector('#settings-sidebar [data-section="appearance"]').click();
    assert.ok(doc.querySelector('#view-settings').classList.contains('active'));
    assert.equal(doc.querySelector('[data-global-admin-settings]'), null);
    assert.ok(doc.querySelector('[data-appearance-preset="ocean"]'));
    assert.ok(doc.querySelector('[data-appearance-preset="daybreak"]'));
    assert.ok(doc.querySelector('.appearance-live-preview'));
    assert.equal(doc.querySelector('.appearance-advanced').open, false);
    assert.equal(doc.querySelector('[data-appearance-key="trail"]'), null, '已移除鼠标拖尾特效选项');
    assert.equal(doc.querySelector('[data-appearance-key="click"]'), null, '已移除点击粒子特效选项');
    assert.deepEqual(errors, []);
    doc.querySelector('[data-appearance-preset="aurora"]').click();
    assert.deepEqual(errors, []);
    assert.equal(doc.documentElement.dataset.backdrop, 'glow');
    assert.equal(doc.documentElement.dataset.surface, 'glass');
    assert.equal(doc.documentElement.dataset.accent, 'violet');
    assert.equal(doc.documentElement.dataset.theme, 'dark');
    doc.querySelector('[data-appearance-key="accent"][data-appearance-value="emerald"]').click();
    assert.equal(doc.documentElement.dataset.accent, 'emerald');
    assert.equal(JSON.parse(window.localStorage.getItem('qqa-appearance-v1')).accent, 'emerald');
    const customAccent = doc.querySelector('[data-appearance-color="accentColor"]');
    customAccent.value = '#123abc';
    customAccent.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.equal(doc.documentElement.dataset.accent, 'custom');
    assert.equal(doc.documentElement.style.getPropertyValue('--accent'), '#123abc');
    doc.querySelector('.appearance-advanced').open = true;
    doc.querySelector('[data-appearance-key="layout"][data-appearance-value="wide"]').click();
    assert.equal(doc.documentElement.dataset.layout, 'wide');
    assert.equal(doc.querySelector('.appearance-advanced').open, true);
    doc.querySelector('[data-appearance-theme="light"]').click();
    assert.equal(doc.documentElement.dataset.theme, 'light');
    doc.querySelector('[data-appearance-reset]').click();
    assert.equal(doc.documentElement.dataset.backdrop, 'mist');
    assert.equal(doc.documentElement.dataset.surface, 'glass');
    assert.equal(doc.documentElement.dataset.accent, 'blue');
    assert.equal(doc.documentElement.dataset.theme, 'dark');
    assert.equal(doc.documentElement.dataset.trail, undefined);
    assert.deepEqual(errors, []);
  } finally { window.happyDOM?.abort?.(); }
});

test('7 空间主导航、顶部横向子导航与 Cmd/Ctrl+K 命令面板正常联动', { skip: SKIP }, async () => {
  const { window, errors } = loadPage();
  await settle();
  try {
    const doc = window.document;
    assert.equal(doc.querySelectorAll('#tabs .tab').length, 7);
    // 对话空间 -> 消息存档
    doc.querySelector('[data-tab="sessions"]').click();
    assert.equal(doc.querySelector('#chat-subnav').classList.contains('hidden'), false);
    doc.querySelector('#chat-subnav [data-sub-tab="chats"]').click();
    assert.ok(doc.querySelector('#view-chats').classList.contains('active'));
    assert.ok(doc.querySelector('[data-tab="sessions"]').classList.contains('active'));
    // 记忆与关系空间 -> 好友管理
    doc.querySelector('[data-tab="memory"]').click();
    assert.equal(doc.querySelector('#memory-subnav').classList.contains('hidden'), false);
    doc.querySelector('#memory-subnav [data-memory-tab="friends"]').click();
    assert.ok(doc.querySelector('#view-friends').classList.contains('active'));
    assert.ok(doc.querySelector('[data-tab="memory"]').classList.contains('active'));
    // 运维空间 -> 用量与成本 / 异常处理 / 资产观测
    doc.querySelector('[data-tab="control"]').click();
    assert.equal(doc.querySelector('#ops-subnav').classList.contains('hidden'), false);
    doc.querySelector('#ops-subnav [data-sub-tab="usage"]').click();
    assert.ok(doc.querySelector('#view-usage').classList.contains('active'));
    assert.ok(doc.querySelector('[data-tab="control"]').classList.contains('active'));
    doc.querySelector('#ops-subnav [data-sub-tab="incidents"]').click();
    assert.ok(doc.querySelector('#view-incidents').classList.contains('active'));
    doc.querySelector('#ops-subnav [data-sub-tab="assets"]').click();
    assert.ok(doc.querySelector('#view-assets').classList.contains('active'));
    // Cmd/Ctrl+K 全局快速跳转
    doc.querySelector('#cmdk-trigger').click();
    const overlay = doc.querySelector('#cmdk-overlay');
    assert.ok(overlay && !overlay.hidden, '点击搜索入口应打开命令面板');
    const input = doc.querySelector('#cmdk-input');
    input.value = '外观';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    const firstItem = doc.querySelector('.cmdk-item');
    assert.ok(firstItem && firstItem.textContent.includes('外观'));
    firstItem.click();
    await settle(60);
    assert.equal(overlay.hidden, true);
    assert.ok(doc.querySelector('#appearance-page'));
    assert.deepEqual(errors, []);
  } finally { window.happyDOM?.abort?.(); }
});

test('记忆和搜索设置展示实际开关及预算，保存包含独立配置', { skip: SKIP }, async () => {
  const { window, ctx } = loadPage();
  await settle();
  try {
    const cfg = { api: {}, memory: { crossChat: { enabled: true, privacy: true, maxChars: 600, maxMessages: 2, lookbackDays: 7 } },
      webSearch: { knowledge: { enabled: false, summaryChars: 500, maxEntries: 1, hotLimit: 3 } } };
    const container = window.document.createElement('div');
    window.document.body.append(container);
    container.innerHTML = window.renderMemorySettingsSection(cfg) + window.renderSearchSection(cfg);
    assert.equal(container.querySelector('#cfg-recall-enabled').checked, true);
    assert.equal(container.querySelector('#cfg-recall-privacy').checked, true);
    assert.equal(container.querySelector('#cfg-recall-chars').value, '600');
    assert.equal(container.querySelector('#cfg-knowledge-enabled').checked, false);
    assert.equal(container.querySelector('#cfg-knowledge-chars').value, '500');
    assert.ok(container.textContent.includes('已发送到当前窗口的内容无法撤回'));
    const patches = [];
    window.fetch = async (_url, options = {}) => {
      if (options.method === 'POST') patches.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({ config: cfg }) };
    };
    window.__recallConfig = cfg;
    vm.runInContext('state.config = __recallConfig; state.settingsSection = "memory";', ctx);
    await window.saveConfig({ quiet: true });
    assert.equal(patches[0].memory.crossChat.privacy, true);
    assert.equal(patches[0].memory.crossChat.maxChars, 600);
    assert.equal(Object.hasOwn(patches[0], 'webSearch'), false);
    vm.runInContext('state.config = __recallConfig; state.settingsSection = "search";', ctx);
    await window.saveConfig({ quiet: true });
    assert.equal(patches[1].webSearch.knowledge.enabled, false);
    assert.equal(patches[1].webSearch.knowledge.summaryChars, 500);
    assert.equal(Object.hasOwn(patches[1], 'memory'), false);
  } finally { window.happyDOM?.abort?.(); }
});

test('回忆窗口规则可独立保存；来源片段按文字展示且纠错可确认与恢复', { skip: SKIP }, async () => {
  const { window, ctx } = loadPage();
  await settle();
  try {
    const cfg = { api: {}, memory: { crossChat: { enabled: true, privacy: false,
      chats: { 'private:12345': { allowSource: false } }, excludedMessages: [] } } };
    const container = window.document.createElement('div'); window.document.body.append(container);
    container.innerHTML = window.renderMemorySettingsSection(cfg);
    const patches = []; let exclusions = [];
    window.fetch = async (url, options = {}) => {
      let data = {};
      if (url === '/api/recall-traces') data = { sessions: [{ id: 'recall-1', chatKey: 'group:20000', startedAt: 1000, chars: 120, savedChars: 60 }], excludedMessages: exclusions };
      if (url === '/api/recall-traces/recall-1') data = { chatKey: 'group:20000', startedAt: 1000,
        recall: { entries: [{ mode: 'auto', query: '游戏', injectedChars: 120, skipped: 0,
          fragments: [{ chatKey: 'private:12345', id: 1, ts: 1000, userId: '12345', text: '<img src=x onerror=alert(1)>', reused: false }] }] } };
      if (url === '/api/config' && options.method === 'POST') { patches.push(JSON.parse(options.body)); data = { config: cfg }; }
      if (url === '/api/recall-exclusions') {
        const body = JSON.parse(options.body); patches.push(body);
        exclusions = body.action === 'restore' ? [] : [{ chatKey: body.chatKey, id: body.id, reason: body.reason }];
        data = { ok: true, excludedMessages: exclusions };
      }
      return { ok: true, status: 200, json: async () => data };
    };
    window.__recallConfig = cfg;
    vm.runInContext('state.config = __recallConfig; state.settingsSection = "memory";', ctx);
    window.bindRecallControls(); await settle(20);
    const doc = window.document;
    doc.querySelector('#recall-rule-id').value = '20000'; doc.querySelector('#recall-rule-add').click();
    const rule = doc.querySelector('[data-chatkey="group:20000"]');
    rule.querySelector('[data-rule="privacy"]').checked = true;
    await window.saveConfig({ quiet: true });
    assert.equal(patches[0].memory.crossChat.chats.__replace__['group:20000'].privacy, true);
    assert.equal(patches[0].memory.crossChat.chats.__replace__['private:12345'].allowSource, false);
    doc.querySelector('[data-recall-detail]').click(); await settle(20);
    assert.equal(Boolean(doc.querySelector('#recall-trace-detail img')), false);
    assert.ok(doc.querySelector('#recall-trace-detail').textContent.includes('<img'));
    doc.querySelector('[data-recall-exclude="incorrect"]').click();
    doc.querySelector('[data-confirm-accept]').click(); await settle(20);
    assert.equal(patches[1].confirm, true); assert.equal(patches[1].reason, 'incorrect');
    assert.ok(doc.querySelector('#recall-exclusions').textContent.includes('记忆纠错'));
    doc.querySelector('[data-recall-restore]').click(); doc.querySelector('[data-confirm-accept]').click(); await settle(20);
    assert.equal(patches[2].action, 'restore');
    assert.ok(doc.querySelector('#recall-exclusions').textContent.includes('暂无排除项'));
  } finally { window.happyDOM?.abort?.(); }
});

test('百炼记忆增强设置在真实 DOM 显示、测试连通性与保存', { skip: SKIP }, async () => {
  const { window, ctx } = loadPage();
  await settle();
  try {
    const cfg = {
      api: {},
      memory: {
        bailian: {
          enabled: false,
          apiKey: '',
          baseUrl: 'https://dashscope.aliyuncs.com',
          rerankModel: 'gte-rerank',
          embeddingModel: 'text-embedding-v3',
          topN: 5,
          minScore: 0.15
        }
      }
    };
    window.__bailianConfig = cfg;
    vm.runInContext('state.config = __bailianConfig; state.settingsSection = "bailian";', ctx);
    const container = window.document.createElement('div');
    window.document.body.append(container);
    container.innerHTML = vm.runInContext('renderBailianSettingsSection(__bailianConfig)', ctx);

    const enabledBox = container.querySelector('#cfg-bailian-enabled');
    const keyInput = container.querySelector('#cfg-bailian-apikey');
    const toggleBtn = container.querySelector('#cfg-bailian-apikey-toggle');
    const testBtn = container.querySelector('#cfg-bailian-test-btn');
    const testResult = container.querySelector('#cfg-bailian-test-result');

    assert.ok(enabledBox && keyInput && toggleBtn && testBtn && testResult, '百炼设置关键控件应存在');
    assert.equal(enabledBox.checked, false);

    const patches = [];
    window.fetch = async (url, options = {}) => {
      if (url === '/api/bailian/test' && options.method === 'POST') {
        const body = JSON.parse(options.body);
        assert.equal(body.apiKey, 'sk-bailian-manual-input');
        return { ok: true, status: 200, json: async () => ({ ok: true, latencyMs: 88, message: '连通成功' }) };
      }
      if (url === '/api/config' && options.method === 'POST') {
        patches.push(JSON.parse(options.body));
        return { ok: true, status: 200, json: async () => ({ config: cfg }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    vm.runInContext('bindBailianSection()', ctx);
    keyInput.value = 'sk-bailian-manual-input';
    enabledBox.checked = true;

    // Test connectivity
    testBtn.click();
    await settle(50);
    assert.ok(testResult.textContent.includes('测试通过'), '连通性测试应成功显示');

    // Save config
    await window.saveConfig({ quiet: true });
    assert.equal(patches.length, 1);
    assert.equal(patches[0].memory.bailian.enabled, true);
    assert.equal(patches[0].memory.bailian.apiKey, 'sk-bailian-manual-input');
    assert.equal(patches[0].memory.bailian.rerankModel, 'gte-rerank');
  } finally { window.happyDOM?.abort?.(); }
});

test('真实 DOM 冒烟：api() 走 fetch 桩', { skip: SKIP }, async () => {
  const { window, fetchLog } = loadPage();
  await settle();
  try {
    const data = await window.api('/api/smoke-probe');
    assert.ok(fetchLog.includes('/api/smoke-probe'), `fetch 桩应收到调用，实际：${fetchLog.slice(0, 5).join(', ')}`);
    assert.deepEqual(data, {}, '桩返回空对象');
  } finally { window.happyDOM?.abort?.(); }
});

test('真实 DOM 冒烟：登录表单提交打到 /api/login 且不抛', { skip: SKIP }, async () => {
  const { window, fetchLog } = loadPage();
  await settle();
  try {
    const form = window.document.querySelector('#console-login-form');
    assert.ok(form, 'index.html 应含 #console-login-form');
    const input = form.querySelector('input');
    if (input) input.value = 'smoke-token';
    form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await settle(150);
    assert.ok(fetchLog.some((u) => u.includes('/api/login')), `提交应请求 /api/login，实际：${fetchLog.slice(0, 6).join(', ')}`);
  } finally { window.happyDOM?.abort?.(); }
});

// 去插件化（§11 C2）之后的交互层覆盖：render-test 只验"渲染不抛"，这里验"钩子真的改写了输出"。
// 这条断言的由来：stable-features.js 原先靠 `window[name] = wrapped` 包裹渲染函数，
// 改成 QARegistry 注册后，"注册了但没人调用"会变成静默失效 —— 页面照常渲染，只是改造没了。
test('真实 DOM 冒烟：QARegistry 的 transform / after / override 真的接上了渲染入口', { skip: SKIP }, async () => {
  const { window } = loadPage();
  await settle();
  try {
    const { QARegistry } = window;
    assert.ok(QARegistry, 'index.html 必须先加载 core/registry.js');

    const cfg = {
      identityPilot: { enabled: false, graduated: false },
      slangPilot: {}, incidentPilot: {},
      api: {}, allow: {}, server: {}, runtime: {}
    };

    // ① transform：返回值被钩子改写（stable-features 的"摘掉已转正/退役控件"走的就是这条）
    const before = window.renderExperimentalSettingsSection(cfg);
    assert.ok(typeof before === 'string' && before.length > 0, '原实现应返回 html');
    QARegistry.onTransform('renderExperimentalSettingsSection', (html) => `${html}<!--smoke-transform-->`);
    const after = window.renderExperimentalSettingsSection(cfg);
    assert.ok(after.includes('<!--smoke-transform-->') && !before.includes('<!--smoke-transform-->'),
      '注册 transform 后，渲染函数的输出应被改写');

    // ② after：原实现跑完后触发（stable-features 在此挂"全局管理员"面板）
    // 注意：app.js 的 `const state` 是全局**词法**绑定，不挂 window（只有函数声明会挂），
    // 所以这里不能写 window.state.xxx —— 渲染函数自己闭包取 state 就行。
    let afterCalls = 0;
    QARegistry.onAfter('renderIdentityFeaturePage', () => { afterCalls += 1; });
    window.renderIdentityFeaturePage({ active: true, people: 0, aliases: 0, sources: 0, legacyMemories: 0, friends: 0 }, [], []);
    assert.equal(afterCalls, 1, 'after 钩子应在渲染函数返回后触发一次');

    // ③ override：整体接管（status-refresh.js 接管 refreshStatus 走的就是这条）
    QARegistry.override('refreshStatus', async () => 'smoke-override');
    assert.equal(await window.refreshStatus(), 'smoke-override', 'override 应接管全局入口');
    assert.equal(typeof QARegistry.base('refreshStatus'), 'function', 'override 之后仍能取回原实现');
  } finally { window.happyDOM?.abort?.(); }
});

// 第二人设设置页：渲染 / 就绪提示 / 保存只写 personaSwitch（正文不重复存一份）。
test('真实 DOM 冒烟：第二人设设置页渲染、保存与叫回', { skip: SKIP }, async () => {
  const { window, ctx } = loadPage();
  await settle();
  try {
    const cfg = {
      api: { provider: 'p-relay' }, allow: {}, server: {}, runtime: {},
      persona: { botName: '哈基米' },
      altPersona: { name: 'Claude', botName: '', selfNickname: '' },
      personaSwitch: {
        enabled: true,
        idleMinutes: 30,
        cooldownSeconds: 60,
        altName: 'Claude',
        altModel: 'claude-sonnet-5-5-low',
        altRoleText: '你是克劳德',
        altCustomRules: '',
        altBehaviorProfile: 'legacy',
        callWords: ['claude', '克劳德'],
        homeWords: ['gemi', '哈基米'],
        callVerbs: ['呼叫']
      }
    };
    // 模型目录：第二人设只换模型名、不换渠道，这一列决定提示怎么写
    const providers = [
      { id: 'p-relay', displayName: '127.0.0.1', baseURL: 'http://127.0.0.1:1', models: ['gemini-3.8-flash', 'claude-sonnet-5-5-low'] },
      { id: 'p-other', displayName: 'api.deepseek.com', baseURL: 'https://api.deepseek.com', models: ['claude-opus-5-5'] }
    ];
    window.__altCfg = cfg;
    window.__altProviders = providers;
    vm.runInContext('state.config = __altCfg; state.providers = __altProviders; state.settingsSection = "persona-switch";', ctx);
    const container = window.document.createElement('div');
    window.document.body.append(container);
    container.innerHTML = vm.runInContext('renderPersonaSwitchSection(__altCfg)', ctx);
    // 真实页面里由 renderSettings 在渲染后调用它（绑定刷新/叫回，并拉一次状态）
    vm.runInContext('bindPersonaSwitchSection()', ctx);

    assert.equal(container.querySelector('#cfg-alt-model').value, 'claude-sonnet-5-5-low');
    assert.equal(container.querySelector('#cfg-alt-roletext').value, '你是克劳德');
    assert.equal(container.querySelector('#cfg-alt-enabled').checked, true);
    assert.equal(container.querySelector('#cfg-alt-callwords').value, 'claude, 克劳德');
    assert.match(container.querySelector('#alt-persona-ready').textContent, /已就绪/);
    assert.ok(container.querySelector('#alt-model-pick'), '模型 id 旁边要有「选择模型」入口');
    // 群名片同步：默认开，可以关
    assert.equal(container.querySelector('#cfg-alt-rename-card').checked, true, '换人设改群名片默认开启');
    // 头像同步：默认开，但要填了图片地址才生效
    assert.equal(container.querySelector('#cfg-alt-switch-avatar').checked, true, '换人设改头像默认开启');
    assert.equal(container.querySelector('#cfg-alt-avatar').value, '', '没配图片时是空的');
    // 召唤前探活：默认开
    assert.equal(container.querySelector('#cfg-alt-probe').checked, true, '召唤前探活默认开启');

    // 模型属于当前渠道 → 明确说"有它"
    assert.match(container.querySelector('#alt-model-hint').textContent, /当前渠道有它/);
    // 模型只存在于别的渠道 → 必须提醒"请求仍会打到当前渠道，多半 404"
    container.querySelector('#cfg-alt-model').value = 'claude-opus-5-5';
    container.querySelector('#cfg-alt-model').dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.match(container.querySelector('#alt-model-hint').textContent, /渠道不匹配/);
    assert.match(container.querySelector('#alt-model-hint').textContent, /api\.deepseek\.com/);
    // 目录里完全没有 → 也不能假装没问题
    container.querySelector('#cfg-alt-model').value = 'made-up-model';
    container.querySelector('#cfg-alt-model').dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.match(container.querySelector('#alt-model-hint').textContent, /目录里没有/);

    // 缺模型时提示必须跟着变（群友叫了也不会生效，得当场说清楚）
    container.querySelector('#cfg-alt-model').value = '';
    container.querySelector('#cfg-alt-model').dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.match(container.querySelector('#alt-persona-ready').textContent, /还差模型/);

    // 保存：只提交 personaSwitch + 展示名，正文只出现一份
    const patches = [];
    window.fetch = async (url, options = {}) => {
      if (String(url).includes('/api/persona-switch')) {
        return { ok: true, status: 200, json: async () => ({ enabled: true, altName: 'Claude', active: [] }) };
      }
      if (url === '/api/config' && options.method === 'POST') {
        patches.push(JSON.parse(options.body));
        return { ok: true, status: 200, json: async () => ({ config: cfg }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };
    container.querySelector('#cfg-alt-model').value = 'claude-sonnet-5-5-low';
    container.querySelector('#cfg-alt-idle').value = '45';
    container.querySelector('#cfg-alt-callwords').value = '';
    container.querySelector('#cfg-alt-rename-card').checked = false;
    container.querySelector('#cfg-alt-avatar').value = '/data/avatar-claude.png';
    container.querySelector('#cfg-alt-avatar-home').value = '/data/avatar-home.png';
    await window.saveConfig({ quiet: true });
    assert.equal(patches.length, 1, '保存应只提交一次');
    const patch = patches[0];
    assert.equal(patch.personaSwitch.altModel, 'claude-sonnet-5-5-low');
    assert.equal(patch.personaSwitch.idleMinutes, 45);
    assert.equal(patch.personaSwitch.renameGroupCard, false, '取消勾选要能存下去');
    assert.equal(patch.personaSwitch.probeOnSwitch, true, '探活开关要能存下去');
    assert.equal(patch.personaSwitch.altAvatar, '/data/avatar-claude.png', '头像路径要存下去');
    assert.equal(patch.personaSwitch.homeAvatar, '/data/avatar-home.png');
    assert.equal(patch.personaSwitch.altRoleText, '你是克劳德');
    // 清空呼叫词会回落到默认词（服务端也会回落，界面别显示空）
    assert.deepEqual(patch.personaSwitch.callWords, ['claude', '克劳德']);
    assert.ok(!patch.persona?.roleText, '第二人设页不该顺手覆盖默认人设');
    assert.equal(String(patch.altPersona.roleText ?? ''), '', '第二人设正文只存 personaSwitch 一份');
  } finally { window.happyDOM?.abort?.(); }
});

test('设置页数值 0 保留、会话切走后旧请求报错不覆盖新详情、实验模态框点遮罩正常收口', { skip: SKIP }, async () => {
  const { window, ctx } = loadPage();
  await settle();
  try {
    const baseCfg = {
      api: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', temperature: 0.8, maxRounds: 12, thinking: 'auto' },
      memory: { bailian: { enabled: false, minScore: 0.15, topN: 5 } },
      proactive: { enabled: true, probability: 0.25 },
      allow: { private: ['123456'], groups: [] },
      allowAllWhenEmpty: false
    };
    window.__testCfg = structuredClone(baseCfg);
    vm.runInContext('state.config = __testCfg;', ctx);

    const patches = [];
    window.fetch = async (url, opts = {}) => {
      if (url === '/api/config' && opts.method === 'POST') {
        patches.push(JSON.parse(opts.body));
        return { ok: true, status: 200, json: async () => ({ config: baseCfg }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    const holder = window.document.createElement('div');
    holder.innerHTML = `
      <input id="cfg-bailian-minscore" value="0" />
      <input id="cfg-temperature" value="0" />
      <input id="cfg-pro-prob" value="0" />
    `;
    window.document.body.append(holder);

    vm.runInContext('state.settingsSection = "bailian";', ctx);
    await window.saveConfig({ quiet: true });
    assert.equal(patches.at(-1).memory.bailian.minScore, 0);

    vm.runInContext('state.settingsSection = "api";', ctx);
    await window.saveConfig({ quiet: true });
    assert.equal(patches.at(-1).api.temperature, 0);

    vm.runInContext('state.settingsSection = "chat";', ctx);
    await window.saveConfig({ quiet: true });
    assert.equal(patches.at(-1).proactive.probability, 0);

    // requestExperimentOwnerUin：点击遮罩也必须 resolve('')，不能永远挂起
    const ownerPromise = vm.runInContext('requestExperimentOwnerUin("incidents", "")', ctx);
    const overlay = window.document.querySelector('.model-modal-overlay');
    assert.ok(overlay, '应渲染实验管理员模态框');
    overlay.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    assert.equal(await ownerPromise, '');

    // loadSessionDetail：切到 B 后，A 的晚到失败不能覆盖 #session-detail
    const detailEl = window.document.querySelector('#session-detail');
    detailEl.innerHTML = '<div id="new-session-b">Session B</div>';
    let rejectSlowA;
    window.fetch = (url) => {
      if (String(url).includes('/api/sessions/sess-a')) {
        return new Promise((_resolve, reject) => { rejectSlowA = reject; });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
    };
    vm.runInContext('state.currentSessionId = "sess-a"; state.tab = "sessions";', ctx);
    const reqA = vm.runInContext('loadSessionDetail("sess-a")', ctx);
    vm.runInContext('state.currentSessionId = "sess-b";', ctx);
    rejectSlowA(new Error('late timeout'));
    await reqA;
    assert.ok(detailEl.querySelector('#new-session-b'), '切走后旧请求的报错不应覆盖新会话内容');
  } finally { window.happyDOM?.abort?.(); }
});

test('媒体转发设置真实DOM渲染B站与抖音独立配置、无yt-dlp旧字段且正确保存与展示总览状态', async () => {
  const { window, ctx } = loadPage();
  const doc = window.document;
  try {
    await settle(150);
    const savedPatches = [];
    const mediaCfg = {
      api: { provider: '', model: '', baseUrl: '', apiKey: '' },
      onebot: {},
      runtime: { mode: 'observe' },
      safety: {},
      bilibili: {
        enabled: false,
        allowPrivate: true,
        qn: 32,
        maxDurationSeconds: 600,
        maxFileBytes: 200 * 1048576,
        maxConcurrent: 2,
        rejectCollections: true,
        collectionKeywords: ['合集', '歌单'],
        preferredUploader: '原UP',
        keywordCompletion: false,
        searchLimit: 4,
        searchMaxDurationSeconds: 500,
        searchSort: 'views'
      },
      douyin: {
        enabled: true,
        allowPrivate: false,
        forwardGallery: true,
        maxGalleryImages: 8,
        maxDurationSeconds: 480,
        maxFileBytes: 80 * 1048576,
        maxConcurrent: 1,
        rejectCollections: true,
        collectionKeywords: ['循环', '白噪音'],
        preferredAuthor: ''
      }
    };
    window.fetch = async (url, opts = {}) => {
      if (String(url) === '/api/config' && opts.method === 'POST') {
        const body = JSON.parse(opts.body);
        savedPatches.push(body);
        return { ok: true, status: 200, json: async () => ({ config: { ...mediaCfg, ...body } }) };
      }
      if (String(url).includes('/api/config')) {
        return { ok: true, status: 200, json: async () => ({ config: mediaCfg }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };
    ctx.__mediaCfg = mediaCfg;
    vm.runInContext('state.tab = "settings"; state.settingsSection = "media"; state.config = Object.assign({}, __mediaCfg, state.config, __mediaCfg); renderSettings();', ctx);
    await settle(40);

    assert.equal(doc.querySelector('#cfg-bili-downloader'), null, '应清理过时的 yt-dlp 输入框');
    assert.equal(doc.querySelector('#cfg-bili-ffmpeg'), null, '应清理过时的 ffmpeg 输入框');
    assert.equal(doc.querySelector('#cfg-bili-qn')?.value, '32');
    assert.equal(doc.querySelector('#cfg-bili-keyword-completion')?.checked, false);
    assert.equal(doc.querySelector('#cfg-bili-collection-keywords')?.value, '合集, 歌单');
    assert.equal(doc.querySelector('#cfg-dy-enabled')?.checked, true);
    assert.equal(doc.querySelector('#cfg-dy-quality')?.value, '720p');
    assert.equal(doc.querySelector('#cfg-dy-max-gallery-images')?.value, '8');

    doc.querySelector('#cfg-bili-enabled').checked = true;
    doc.querySelector('#cfg-bili-qn').value = '64';
    doc.querySelector('#cfg-bili-collection-keywords').value = '歌单, 白噪音';
    doc.querySelector('#cfg-bili-keyword-completion').checked = true;
    doc.querySelector('#cfg-dy-quality').value = '540p';
    doc.querySelector('#cfg-dy-max-gallery-images').value = '15';
    doc.querySelector('#cfg-dy-author').value = '科技评测';
    doc.querySelector('#save-cfg-btn').click();
    await settle(60);

    assert.equal(savedPatches.length, 1);
    assert.equal(savedPatches[0].bilibili.enabled, true);
    assert.equal(savedPatches[0].bilibili.downloader, 'bilibili-api');
    assert.equal(savedPatches[0].bilibili.qn, 64);
    assert.deepEqual(savedPatches[0].bilibili.collectionKeywords, ['歌单', '白噪音']);
    assert.equal(savedPatches[0].bilibili.keywordCompletion, true);
    assert.equal(savedPatches[0].douyin.enabled, true);
    assert.equal(savedPatches[0].douyin.preferredQuality, '540p');
    assert.equal(savedPatches[0].douyin.maxGalleryImages, 15);
    assert.equal(savedPatches[0].douyin.preferredAuthor, '科技评测');

    // 验证仅启用抖音时功能总览回退状态：抖音已启用、B站已关闭
    ctx.__dyOnly = { bilibili: { enabled: false }, douyin: { enabled: true } };
    vm.runInContext('state.settingsSection = "feature-center"; state.featureCenterData = null; state.config = Object.assign({}, state.config, __dyOnly); renderSettings();', ctx);
    await settle(40);
    const cards = [...doc.querySelectorAll('.feature-center-card')];
    const dyCard = cards.find(card => card.textContent.includes('抖音媒体转发'));
    const biliCard = cards.find(card => card.textContent.includes('B 站媒体转发'));
    assert.ok(dyCard, '功能总览应包含抖音媒体转发卡片');
    assert.ok(biliCard, '功能总览应包含 B 站媒体转发卡片');
    assert.match(dyCard.textContent, /已启用/);
    assert.match(biliCard.textContent, /已关闭/);
  } finally { window.happyDOM?.abort?.(); }
});

test('功能与群权限中心：双视角切换、直接开关、范围抽屉、单群行为参数、矩阵点击与静默轮询不冲掉编辑', { skip: SKIP }, async () => {
  const { window, ctx, errors } = loadPage();
  await settle();
  try {
    const applied = [];
    const buildPayload = (biliEnabled = true, biliDenied = [], convMode = undefined) => ({
      features: PUBLIC_FEATURES.map((f) => ({
        ...f,
        enabled: f.id === 'bilibili' ? biliEnabled : f.id === 'haigui-tang' ? false : f.defaultEnabled === true,
        warnings: f.id === 'haigui-tang' ? ['总开关已关闭，已授权的 1 个会话暂不生效'] : [],
        scopeSummary: f.id === 'bilibili'
          ? { mode: 'follow-groups-private-bool', groupMode: 'all', allowedGroups: [], deniedGroups: biliDenied, privateMode: 'bool', allowPrivate: false, allowedPrivate: [], deniedPrivate: [] }
          : f.id === 'haigui-tang'
            ? { mode: 'allowlist-chats', groupMode: 'allowlist', allowedGroups: ['100001'], deniedGroups: [], privateMode: 'list', allowPrivate: false, allowedPrivate: [], deniedPrivate: [] }
            : null
      })),
      access: {
        base: { allow: { groups: ['100001'], private: ['123456'] }, deny: { groups: [], private: [] }, allowAllWhenEmpty: false, ownerUin: '123456' },
        scopedFeatureIds: ['bilibili', 'haigui-tang'],
        globalBehavior: { conversationMode: 'legacy', unifiedMode: true, sliderPos: 100, unifiedTier: true, timeControlEnabled: false, timeControlSchedule: { mode: 'always', windows: [] }, pixivRatings: ['safe'], crossChatEnabled: false, crossChatPrivacy: false },
        chats: {
          'group:100001': {
            key: 'group:100001', kind: 'group', id: '100001',
            base: { allowed: true, denied: false, explicitAllow: true, isOwner: false },
            features: {
              bilibili: { applicable: true, granted: !biliDenied.includes('100001'), effective: biliEnabled && !biliDenied.includes('100001'), globalEnabled: biliEnabled, baseAllowed: true, baseDenied: false, source: biliDenied.includes('100001') ? 'denied' : 'follow-all', privateGlobalControlled: false, reasons: biliDenied.includes('100001') ? ['feature-denied'] : [] },
              'haigui-tang': { applicable: true, granted: true, effective: false, globalEnabled: false, baseAllowed: true, baseDenied: false, source: 'allowlist', privateGlobalControlled: false, reasons: ['global-disabled'] }
            },
            enabledFeatureCount: biliEnabled && !biliDenied.includes('100001') ? 1 : 0,
            attentionCount: 1,
            behavior: {
              conversation: { globalMode: 'legacy', unifiedMode: true, override: convMode || null, effectiveMode: convMode || 'legacy' },
              responseRate: { globalPos: 100, unifiedTier: true, override: null, effectivePos: 100 },
              timeControl: { enabled: false, globalSchedule: { mode: 'always', windows: [] }, override: null, active: true },
              pixivRatings: { defaultRatings: ['safe'], override: null, effectiveRatings: ['safe'] },
              crossChat: { enabled: false, globalPrivacy: false, rule: null }
            },
            runtimeControl: null
          }
        },
        stats: { totalFeatures: PUBLIC_FEATURES.length, enabledFeatures: biliEnabled ? 5 : 4, allowGroups: 1, allowPrivate: 1, denyGroups: 0, denyPrivate: 0, attentionChats: 1 }
      },
      tasks: [],
      runtime: { mode: 'active', paused: false },
      external: [],
      observedAt: Date.now()
    });

    let curBiliEnabled = true;
    let curBiliDenied = [];
    let curConvMode = undefined;
    const previousFetch = window.fetch;
    window.fetch = async (url, options = {}) => {
      if (url === '/api/features') {
        return { ok: true, json: async () => buildPayload(curBiliEnabled, curBiliDenied, curConvMode) };
      }
      if (url === '/api/onebot/groups') {
        return { ok: true, json: async () => ({ groups: [{ id: '100001', name: '测试大群' }] }) };
      }
      if (url === '/api/onebot/friends') {
        return { ok: true, json: async () => ({ friends: [{ id: '123456', name: '管理员好友' }] }) };
      }
      if (url === '/api/chats') {
        return { ok: true, json: async () => ({ chats: [] }) };
      }
      if (url === '/api/access-center/apply' && options.method === 'POST') {
        const body = JSON.parse(options.body);
        applied.push(body);
        if (body.action === 'global-toggle' && body.featureId === 'bilibili') curBiliEnabled = body.enabled;
        if (body.action === 'feature-scope' && body.featureId === 'bilibili') curBiliDenied = body.scope.deniedGroups || [];
        if (body.action === 'chat-feature' && body.featureId === 'bilibili') curBiliDenied = body.enabled ? [] : ['100001'];
        if (body.action === 'chat-behavior' && body.behavior?.conversationMode) curConvMode = body.behavior.conversationMode;
        const p = buildPayload(curBiliEnabled, curBiliDenied, curConvMode);
        return { ok: true, json: async () => ({ ok: true, note: '已应用', features: p.features, access: p.access, observedAt: Date.now() }) };
      }
      return previousFetch(url, options);
    };

    window.switchTab('features');
    await settle(60);
    const doc = window.document;

    // 1) 直接切换卡片全局开关
    const biliToggle = doc.querySelector('[data-feature-toggle="bilibili"]');
    assert.ok(biliToggle && biliToggle.checked === true);
    biliToggle.checked = false;
    biliToggle.dispatchEvent(new window.Event('change'));
    await settle(50);
    assert.equal(applied.at(-1).action, 'global-toggle');
    assert.equal(applied.at(-1).featureId, 'bilibili');
    assert.equal(applied.at(-1).enabled, false);

    // 2) 验证卡片展示后端 warnings；展开范围抽屉、测试 all <-> allowlist 勾选同步、真实群名、静默轮询与保存提示
    const htCard = [...doc.querySelectorAll('.feature-center-card')].find((c) => c.dataset.featureCard === 'haigui-tang');
    assert.ok(htCard, '应渲染海龟汤卡片');
    assert.match(htCard.textContent, /总开关已关闭，已授权的 1 个会话暂不生效/, '卡片应展示后端返回的 warnings');

    doc.querySelector('[data-feature-scope-toggle="bilibili"]').click();
    await settle(60);
    assert.ok(doc.querySelector('.fc-scope-drawer[data-scope-feature="bilibili"]'));
    assert.match(doc.querySelector('.fc-scope-drawer').textContent, /测试大群/);
    // 从 all 切到 allowlist 仅勾选基础聊天已放行群，再切回 all 恢复全选不产生误排除
    const allowlistRadio = doc.querySelector('input[name="fc-scope-mode-bilibili"][value="allowlist"]');
    allowlistRadio.checked = true;
    allowlistRadio.dispatchEvent(new window.Event('change'));
    assert.equal(doc.querySelector('.fc-scope-group-cb[value="100001"]').checked, true);
    const allRadio = doc.querySelector('input[name="fc-scope-mode-bilibili"][value="all"]');
    allRadio.checked = true;
    allRadio.dispatchEvent(new window.Event('change'));
    assert.equal(doc.querySelector('.fc-scope-group-cb[value="100001"]').checked, true);

    await vm.runInContext('loadFeatureCenter({ quiet: true })', ctx);
    await settle(40);
    assert.ok(doc.querySelector('.fc-scope-drawer[data-scope-feature="bilibili"]'), '静默轮询不应收起已展开的范围抽屉');
    doc.querySelector('.fc-scope-save').click();
    await settle(50);
    assert.equal(applied.at(-1).action, 'feature-scope');
    assert.match(doc.querySelector('.fc-scope-drawer[data-scope-feature="bilibili"] .fc-scope-result').textContent, /已保存并立即生效/);

    // 3) 切换至「按群 / 会话管理」逐群详情：搜索框原地过滤不销毁输入框（防 IME 中断）、看到真实群名 + 未生效原因 + 行为参数保存提示
    doc.querySelector('[data-fc-view="chats"]').click();
    await settle(60);
    assert.match(doc.querySelector('#fc-chat-list').textContent, /测试大群/);
    assert.match(doc.querySelector('#fc-chat-detail').textContent, /未生效：总开关已关/);
    const chatSearchBefore = doc.querySelector('#fc-chat-search');
    chatSearchBefore.value = '测试';
    chatSearchBefore.dispatchEvent(new window.Event('input'));
    assert.equal(doc.querySelector('#fc-chat-search'), chatSearchBefore, '侧栏搜索不应销毁重建输入框');
    chatSearchBefore.value = '';
    chatSearchBefore.dispatchEvent(new window.Event('input'));

    const convSel = doc.querySelector('#fc-beh-conv');
    convSel.value = 'lifecycle';
    convSel.dispatchEvent(new window.Event('change'));
    await vm.runInContext('loadFeatureCenter({ quiet: true })', ctx);
    await settle(40);
    assert.equal(doc.querySelector('#fc-beh-conv').value, 'lifecycle', '静默轮询不应冲掉未保存的单群行为参数');
    doc.querySelector('#fc-behavior-save').click();
    await settle(50);
    assert.equal(applied.at(-1).action, 'chat-behavior');
    assert.equal(applied.at(-1).behavior.conversationMode, 'lifecycle');
    assert.match(doc.querySelector('#fc-behavior-result').textContent, /已应用/);

    // 4) 切换至「群权限总览矩阵」：搜索框不重建、点击单元格即时切换并展示最新提示
    doc.querySelector('[data-chat-mode="matrix"]').click();
    await settle(50);
    const matrixSearchBefore = doc.querySelector('#fc-matrix-search');
    matrixSearchBefore.value = '测试';
    matrixSearchBefore.dispatchEvent(new window.Event('input'));
    assert.equal(doc.querySelector('#fc-matrix-search'), matrixSearchBefore, '矩阵搜索不应销毁重建输入框');
    matrixSearchBefore.value = '';
    matrixSearchBefore.dispatchEvent(new window.Event('input'));
    const cell = doc.querySelector('[data-matrix-chat="group:100001"][data-matrix-feature="bilibili"]');
    assert.ok(cell, '矩阵应渲染 group:100001 的 B 站单元格');
    cell.click();
    await settle(50);
    assert.equal(applied.at(-1).action, 'chat-feature');
    assert.equal(applied.at(-1).featureId, 'bilibili');
    assert.equal(applied.at(-1).enabled, false);
    assert.match(doc.querySelector('#fc-matrix-note').textContent, /已应用/);

    assert.deepEqual(errors, []);
  } finally { window.happyDOM?.abort?.(); }
});

