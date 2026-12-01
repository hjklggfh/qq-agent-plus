// 全局快速跳转命令面板（Cmd/Ctrl+K）：一键搜索直达 7 大空间、子视图、全部功能、基础设置与快捷动作。
'use strict';

import { cycleTheme, switchTab } from '../app.js';
import { $, esc } from './dom.js';
import { FEATURE_CATALOG } from './feature-catalog.js';
import { iconSvg } from './icons.js';
import { state } from './state.js';

const BASE_ITEMS = Object.freeze([
  // 空间与视图
  { id: 'tab:overview', group: '页面与空间', label: '总览', hint: '连接、今日运行、7 天趋势与主机资源', keywords: 'overview home dashboard zonglan 首页 仪表盘', icon: 'overview', run: () => switchTab('overview') },
  { id: 'tab:sessions', group: '页面与空间', label: '对话 · 会话追踪', hint: '查看逐条对话执行过程、工具调用与上下文', keywords: 'sessions chat duihua huihua 会话 追踪', icon: 'chat', run: () => switchTab('sessions') },
  { id: 'tab:chats', group: '页面与空间', label: '对话 · 消息存档', hint: '分群与私聊聊天记录归档与唤醒', keywords: 'chats archive cundang 存档 消息 群聊', icon: 'chat', run: () => switchTab('chats') },
  { id: 'tab:memory', group: '页面与空间', label: '记忆与关系 · 会话记忆', hint: '分群会话交接与工作状态 handoff', keywords: 'memory handoff jiyi 记忆 会话', icon: 'memory', run: () => switchTab('memory') },
  { id: 'tab:people-memory', group: '页面与空间', label: '记忆与关系 · 人物记忆', hint: '按 QQ 全局统一的人物长期记忆与备注', keywords: 'people memory renwu 人物 备注', icon: 'memory', run: () => switchTab('people-memory') },
  { id: 'tab:identity', group: '页面与空间', label: '记忆与关系 · 人物印象', hint: '人物统一印象观察与管理', keywords: 'identity yinxiang 印象', icon: 'memory', run: () => switchTab('identity') },
  { id: 'tab:friends', group: '页面与空间', label: '记忆与关系 · 好友管理', hint: '好友申请审核与主动好友派发', keywords: 'friends haoyou 好友 申请', icon: 'memory', run: () => switchTab('friends') },
  { id: 'tab:control', group: '页面与空间', label: '运维 · 服务控制', hint: '版本更新、服务状态与运行控制', keywords: 'control ops update kongzhi 控制 更新', icon: 'ops', run: () => switchTab('control') },
  { id: 'tab:usage', group: '页面与空间', label: '运维 · 用量与成本', hint: 'Token 统计、模型定价与费用明细', keywords: 'usage cost token yongliang 用量 成本 费用', icon: 'wallet', run: () => switchTab('usage') },
  { id: 'tab:incidents', group: '页面与空间', label: '运维 · 异常处理', hint: '告警日志、待处理异常与故障排查', keywords: 'incidents alert error yichang 异常 告警', icon: 'alert', run: () => switchTab('incidents') },
  { id: 'tab:assets', group: '页面与空间', label: '运维 · 资产观测', hint: '素材、表情库与实验能力状态', keywords: 'assets guance 观测 素材', icon: 'cpu', run: () => switchTab('assets') },
  { id: 'tab:features', group: '页面与空间', label: '功能与权限中心', hint: '28 项功能总开关、白名单与群权限矩阵', keywords: 'features permission gongneng 功能 权限 矩阵 白名单', icon: 'features', run: () => switchTab('features') },
  { id: 'tab:games', group: '页面与空间', label: '游戏空间', hint: '跑团工作台、海龟汤与群游戏入口', keywords: 'games youxi 游戏 跑团 海龟汤', icon: 'games', run: () => switchTab('games') },
  { id: 'tab:trpg', group: '页面与空间', label: '游戏 · 跑团工作台', hint: '世界卡、角色卡编辑器与战役存档', keywords: 'trpg paotuan 跑团 诡秘 战役', icon: 'games', run: () => switchTab('trpg') },
  // 核心设置分区
  { id: 'sec:api', group: '系统设置', label: '设置 · 模型 API', hint: '主模型切换、服务预设、温度与思考模式', keywords: 'api model gemini deepseek moxing 模型 渠道', icon: 'settings', run: () => openSettingsSection('api') },
  { id: 'sec:appearance', group: '系统设置', label: '设置 · 外观主题', hint: '切换主题预设、明暗模式、强调色与玻璃材质', keywords: 'appearance theme waiguan 外观 主题 暗色 亮色 玻璃', icon: 'sparkle', run: () => openSettingsSection('appearance') },
  { id: 'sec:persona', group: '系统设置', label: '设置 · 人设', hint: '角色卡库、正文编辑与交流策略', keywords: 'persona renshe 人设 角色卡', icon: 'settings', run: () => openSettingsSection('persona') },
  { id: 'sec:persona-switch', group: '系统设置', label: '设置 · 第二人设', hint: '第二人设召唤词、独立模型与群名片同步', keywords: 'persona-switch alt dierrenshe 第二人设', icon: 'settings', run: () => openSettingsSection('persona-switch') },
  { id: 'sec:chat', group: '系统设置', label: '设置 · 聊天设置', hint: '对话模式、响应频率与消息发送策略', keywords: 'chat liaotian 聊天 对话模式', icon: 'settings', run: () => openSettingsSection('chat') },
  { id: 'sec:allow', group: '系统设置', label: '设置 · 聊天白名单', hint: '允许响应的群聊与私聊名单', keywords: 'allow whitelist baimingdan 白名单 群号', icon: 'settings', run: () => openSettingsSection('allow') },
  { id: 'sec:token-saver', group: '系统设置', label: '设置 · 省 Token', hint: '上下文压缩与缓存命中优化策略', keywords: 'token saver sheng 省token 压缩', icon: 'settings', run: () => openSettingsSection('token-saver') },
  { id: 'sec:memory', group: '系统设置', label: '设置 · 记忆整理', hint: '跨对话回忆、隐私保护与窗口规则', keywords: 'memory recall jiyi 记忆整理 回忆', icon: 'settings', run: () => openSettingsSection('memory') },
  { id: 'sec:bailian', group: '系统设置', label: '设置 · 百炼记忆增强', hint: 'RAG 向量检索增强配置与连通性测试', keywords: 'bailian rag 百炼', icon: 'settings', run: () => openSettingsSection('bailian') },
  { id: 'sec:experiments', group: '系统设置', label: '设置 · 实验功能', hint: '实验性特性与试点模块配置', keywords: 'experiments shiyan 实验', icon: 'settings', run: () => openSettingsSection('experiments') },
  { id: 'sec:desktop', group: '系统设置', label: '设置 · 系统', hint: '控制台端口、日志与桌面基础选项', keywords: 'desktop system xitong 系统', icon: 'settings', run: () => openSettingsSection('desktop') },
  { id: 'sec:onebot', group: '系统设置', label: '设置 · OneBot', hint: '协议端 WS / HTTP 地址与连接状态', keywords: 'onebot qq xieyi 协议端', icon: 'settings', run: () => openSettingsSection('onebot') },
  { id: 'sec:haigui-tang', group: '游戏设置', label: '游戏 · 海龟汤设置', hint: '题库、难度与自定义出题', keywords: 'haigui tang 海龟汤', icon: 'games', run: () => openSettingsSection('haigui-tang') },
  { id: 'sec:groupGame', group: '游戏设置', label: '游戏 · 群游戏设置', hint: '群互动玩法开关与规则', keywords: 'groupGame 群游戏', icon: 'games', run: () => openSettingsSection('groupGame') },
  // 快捷动作
  { id: 'act:theme', group: '快捷动作', label: '切换明暗主题', hint: '在深色 / 浅色 / 跟随系统间循环切换', keywords: 'theme dark light zhuti 切换主题 夜间 日间', icon: 'theme-dark', run: () => cycleTheme() },
  { id: 'act:pause', group: '快捷动作', label: '暂停 / 恢复机器人', hint: '切换机器人全局消息处理状态', keywords: 'pause resume zanting huifu 暂停 恢复', icon: 'bolt', run: () => $('#pause-btn')?.click() }
]);

function openSettingsSection(sectionId) {
  state.settingsSection = sectionId;
  switchTab('settings');
}

function allCommandItems() {
  const featureItems = FEATURE_CATALOG
    .filter((item) => item && item.id && item.id !== 'feature-center')
    .map((item) => ({
      id: `feat:${item.id}`,
      group: '功能配置',
      label: item.name || item.id,
      hint: item.summary || '打开该功能的独立配置表单',
      keywords: `${item.id} ${item.name || ''} ${item.summary || ''} ${(item.keywords || []).join(' ')}`,
      icon: 'features',
      run: () => openSettingsSection(item.id)
    }));
  return [...BASE_ITEMS, ...featureItems];
}

function matchCommand(item, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return true;
  const hay = `${item.label} ${item.hint} ${item.group} ${item.keywords || ''}`.toLowerCase();
  return q.split(/\s+/).every((part) => hay.includes(part));
}

function highlightText(text, query) {
  const safe = esc(text);
  const terms = String(query || '').trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return safe;
  const escaped = terms.map((t) => esc(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).filter(Boolean);
  if (!escaped.length) return safe;
  return safe.replace(new RegExp(`(${escaped.join('|')})`, 'gi'), '<mark class="cmdk-hl">$1</mark>');
}

function closeCommandPalette() {
  const overlay = $('#cmdk-overlay');
  if (!overlay || overlay.hidden) return;
  overlay.hidden = true;
  overlay.classList.remove('is-open');
  const trigger = $('#cmdk-trigger');
  if (trigger && document.activeElement && overlay.contains(document.activeElement)) {
    trigger.focus?.();
  }
}

function ensureCommandPalette() {
  let overlay = $('#cmdk-overlay');
  if (overlay) return overlay;
  overlay = document.createElement('div');
  overlay.id = 'cmdk-overlay';
  overlay.className = 'cmdk-overlay';
  overlay.hidden = true;
  overlay.innerHTML = `
    <div class="cmdk-dialog" role="dialog" aria-modal="true" aria-label="快速跳转">
      <div class="cmdk-input-wrap">
        <span class="cmdk-search-icon">${iconSvg('search')}</span>
        <input id="cmdk-input" type="text" autocomplete="off" spellcheck="false"
               placeholder="搜索页面、功能、设置项或快捷动作…"
               role="combobox" aria-expanded="true" aria-controls="cmdk-list" />
        <kbd class="cmdk-esc-hint">ESC</kbd>
      </div>
      <div id="cmdk-list" class="cmdk-list" role="listbox"></div>
      <div class="cmdk-foot">
        <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
        <span><kbd>Enter</kbd> 跳转</span>
        <span><kbd>ESC</kbd> 关闭</span>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  const input = $('#cmdk-input');
  const list = $('#cmdk-list');
  let filtered = [];
  let activeIndex = 0;

  const renderList = () => {
    const query = input.value;
    filtered = allCommandItems().filter((item) => matchCommand(item, query)).slice(0, 40);
    if (activeIndex >= filtered.length) activeIndex = 0;
    if (!filtered.length) {
      list.innerHTML = '<div class="cmdk-empty">没有找到匹配的页面或设置项</div>';
      return;
    }
    let lastGroup = '';
    list.innerHTML = filtered.map((item, index) => {
      const groupHead = item.group !== lastGroup
        ? `<div class="cmdk-group">${esc(item.group)}</div>`
        : '';
      lastGroup = item.group;
      return `${groupHead}<button type="button" class="cmdk-item${index === activeIndex ? ' is-active' : ''}" role="option" aria-selected="${index === activeIndex}" data-cmdk-index="${index}">
        <span class="cmdk-item-icon">${iconSvg(item.icon)}</span>
        <span class="cmdk-item-copy"><strong>${highlightText(item.label, query)}</strong><small>${highlightText(item.hint, query)}</small></span>
        <span class="cmdk-item-enter">${iconSvg('chevronRight')}</span>
      </button>`;
    }).join('');
  };

  const runIndex = (index) => {
    const item = filtered[index];
    if (!item) return;
    closeCommandPalette();
    item.run();
  };

  overlay._renderCmdk = () => {
    activeIndex = 0;
    input.value = '';
    renderList();
  };

  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) {
      closeCommandPalette();
      return;
    }
    const button = event.target.closest('[data-cmdk-index]');
    if (button) runIndex(Number(button.dataset.cmdkIndex));
  });

  input.addEventListener('input', () => {
    activeIndex = 0;
    renderList();
  });

  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeCommandPalette();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!filtered.length) return;
      activeIndex = (activeIndex + 1) % filtered.length;
      renderList();
      list.querySelector('.cmdk-item.is-active')?.scrollIntoView?.({ block: 'nearest' });
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!filtered.length) return;
      activeIndex = (activeIndex - 1 + filtered.length) % filtered.length;
      renderList();
      list.querySelector('.cmdk-item.is-active')?.scrollIntoView?.({ block: 'nearest' });
    } else if (event.key === 'Enter') {
      event.preventDefault();
      runIndex(activeIndex);
    }
  });

  return overlay;
}

function openCommandPalette() {
  const overlay = ensureCommandPalette();
  overlay.hidden = false;
  overlay.classList.add('is-open');
  overlay._renderCmdk?.();
  $('#cmdk-input')?.focus?.();
}

function initCommandPalette() {
  const root = document.documentElement;
  if (root.dataset.cmdkBound === 'true') return;
  root.dataset.cmdkBound = 'true';

  const isMac = /mac/i.test(navigator.platform || navigator.userAgent || '');
  const kbd = $('#cmdk-kbd');
  const trigger = $('#cmdk-trigger');
  if (kbd) kbd.textContent = isMac ? '⌘ K' : 'Ctrl K';
  if (trigger) trigger.title = isMac ? '快速跳转（⌘ + K）' : '快速跳转（Ctrl + K）';
  trigger?.addEventListener('click', () => openCommandPalette());

  document.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && !event.altKey && String(event.key || '').toLowerCase() === 'k') {
      event.preventDefault();
      const overlay = $('#cmdk-overlay');
      if (overlay && !overlay.hidden) closeCommandPalette();
      else openCommandPalette();
    } else if (event.key === 'Escape') {
      const overlay = $('#cmdk-overlay');
      if (overlay && !overlay.hidden) {
        event.preventDefault();
        closeCommandPalette();
      }
    }
  });
}

export { closeCommandPalette, initCommandPalette, openCommandPalette };
