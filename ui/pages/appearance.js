'use strict';

import { applyTheme, getThemePref } from '../app.js';
import { api } from '../core/api.js';
import { $ } from '../core/dom.js';
import { state } from '../core/state.js';

const STORAGE_KEY = 'qqa-appearance-v1';
const DEFAULTS = Object.freeze({
  accent: 'blue',
  backdrop: 'mist',
  surface: 'glass',
  layout: 'standard',
  density: 'balanced',
  typography: 'system',
  motion: 'subtle',
  radius: 'soft',
  preset: 'ocean',
  accentColor: '#4f94ff'
});

const OPTIONS = {
  accent: [
    ['blue', '星海蓝', '清透、沉稳'],
    ['cyan', '冰湖青', '轻盈、明澈'],
    ['violet', '星云紫', '深邃、灵动'],
    ['emerald', '海松翠', '自然、克制'],
    ['amber', '暖珀金', '温润、柔和'],
    ['custom', '自定义', '使用下方色值']
  ],
  backdrop: [
    ['mist', '柔和光雾', '微妙星海漫反射层次'],
    ['glow', '角落星辉', '轻盈局部环境氛围'],
    ['grid', '极细网格', '精密工作台秩序感'],
    ['plain', '纯净素面', '无背景纹理，极致专注']
  ],
  surface: [
    ['glass', '磨砂玻璃', '通透桌面层次与微高光'],
    ['solid', '柔润实心', '最高对比度与稳重质感'],
    ['outline', '轻盈线框', '减少面板视觉重量']
  ],
  layout: [
    ['focus', '聚焦阅读', '适度收窄内容列宽'],
    ['standard', '均衡标准', '桌面端舒适视觉比例'],
    ['wide', '宽屏展开', '充分释放大屏横向视野']
  ],
  density: [
    ['compact', '紧凑高效', '同屏容纳更多信息'],
    ['balanced', '标准均衡', '默认呼吸感留白'],
    ['spacious', '舒展通透', '更大间距与柔和节奏']
  ],
  typography: [
    ['system', '系统原生', '贴合桌面原生清晰度'],
    ['reading', '温润阅读', '优化中文长文与对话观感'],
    ['technical', '精密等宽', '数字、用量与日志更齐整']
  ],
  motion: [
    ['subtle', '克制流畅', '默认桌面级顺滑过渡'],
    ['lively', '轻盈灵动', '卡片带微幅悬浮层次'],
    ['off', '静止关闭', '停用过渡与入场动画']
  ],
  radius: [
    ['soft', '柔和饱满', 'macOS 风格圆润边角'],
    ['square', '利落微圆', '精密工具台硬朗轮廓'],
    ['round', '大弧轻盈', '更放松柔和的卡片圆弧']
  ]
};

const PRESETS = [
  ['ocean', '深海玻璃', '深色 · 光雾 · 磨砂 · 星海蓝', 'dark', {
    accent: 'blue', backdrop: 'mist', surface: 'glass', density: 'balanced', typography: 'system', motion: 'subtle', radius: 'soft'
  }],
  ['daybreak', '晴海晨雾', '浅色 · 晴雾 · 磨砂 · 晴海蓝', 'light', {
    accent: 'blue', backdrop: 'mist', surface: 'glass', density: 'balanced', typography: 'reading', motion: 'subtle', radius: 'soft'
  }],
  ['aurora', '星云极光', '深色 · 星辉 · 磨砂 · 星云紫', 'dark', {
    accent: 'violet', backdrop: 'glow', surface: 'glass', density: 'spacious', typography: 'system', motion: 'lively', radius: 'round'
  }],
  ['graphite', '静谧曜石', '深色 · 网格 · 线框 · 冰湖青', 'dark', {
    accent: 'cyan', backdrop: 'grid', surface: 'outline', density: 'compact', typography: 'technical', motion: 'subtle', radius: 'square'
  }],
  ['warm', '暖沙轻纸', '浅色 · 素面 · 实心 · 暖珀金', 'light', {
    accent: 'amber', backdrop: 'plain', surface: 'solid', density: 'spacious', typography: 'reading', motion: 'subtle', radius: 'soft'
  }]
];

function readAppearance() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {}; } catch { /* 损坏的本地记录回退默认 */ }
  const result = { ...DEFAULTS };
  for (const [key, choices] of Object.entries(OPTIONS)) {
    if (choices.some(([value]) => value === saved[key])) result[key] = saved[key];
  }
  if (/^#[0-9a-fA-F]{6}$/.test(saved.accentColor)) {
    result.accentColor = saved.accentColor.toLowerCase();
  }
  if (PRESETS.some(([id]) => id === saved.preset)) result.preset = saved.preset;
  else if (Object.keys(saved).length > 0 && saved.preset === 'custom') result.preset = 'custom';
  return result;
}

function applyAppearance(next) {
  state.appearance = next;
  const root = document.documentElement;
  for (const key of Object.keys(OPTIONS)) root.dataset[key] = next[key];
  // 清理旧版本可能残留的鼠标特效属性，确保画面纯净
  for (const legacy of ['hover', 'click', 'trail']) delete root.dataset[legacy];
  root.style.removeProperty('--effect-color');
  root.style.removeProperty('--trail-color');
  if (next.accent === 'custom') root.style.setProperty('--accent', next.accentColor);
  else root.style.removeProperty('--accent');
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch { /* 隐私模式下仍保留本次选择 */ }
}

function setTheme(pref) {
  applyTheme(pref);
  api('/api/config', { method: 'POST', body: JSON.stringify({ ui: { theme: pref } }) })
    .catch(() => { /* 页面外观已经在本地生效 */ });
}

function choiceGroup(key, title, description) {
  const current = state.appearance[key];
  const choices = OPTIONS[key].map(([value, label, hint]) => `
    <button type="button" class="appearance-option${current === value ? ' is-selected' : ''}" data-appearance-key="${key}" data-appearance-value="${value}" aria-pressed="${current === value}">
      ${key === 'accent' ? `<i class="appearance-swatch swatch-${value}" aria-hidden="true"></i>` : ''}
      <strong>${label}</strong><small>${hint}</small>
    </button>`).join('');
  return `<section class="appearance-group"><div class="appearance-group-heading"><h2>${title}</h2><p>${description}</p></div><div class="appearance-options">${choices}</div></section>`;
}

function colorControl(key, title, description) {
  const value = state.appearance[key];
  return `<label class="appearance-color-control"><span><strong>${title}</strong><small>${description}</small></span><input type="color" value="${value}" data-appearance-color="${key}" aria-label="${title}"><input type="text" value="${value}" maxlength="7" spellcheck="false" data-appearance-hex="${key}" aria-label="${title}十六进制色值"></label>`;
}

function renderAppearancePage() {
  const page = $('#appearance-page');
  if (!page) return;
  if (!state.appearance) applyAppearance(readAppearance());
  bindAppearanceControls(page);
  const theme = getThemePref();
  const advancedOpen = page.querySelector('.appearance-advanced')?.open === true;
  page.innerHTML = `
    <div class="appearance-heading">
      <div>
        <h1>外观与材质</h1>
        <p>挑选预设桌面主题，或微调强调色、玻璃通透度与阅读节奏。所有改动即时生效并保存在当前浏览器。</p>
      </div>
      <button type="button" class="btn" data-appearance-reset>恢复默认</button>
    </div>

    <div class="appearance-live-preview">
      <div class="appearance-preview-copy">
        <strong>实时材质预览</strong>
        <small>组件描边、磨砂层次、圆角与强调色会随下方选项同步变化。</small>
      </div>
      <div class="appearance-preview-samples">
        <span class="fc-pill fc-pill-ok">运行正常</span>
        <button type="button" class="btn btn-small">次要操作</button>
        <button type="button" class="btn btn-small btn-primary">主要操作</button>
      </div>
    </div>

    <section class="appearance-group">
      <div class="appearance-group-heading">
        <h2>桌面主题预设</h2>
        <p>5 套成套调色的深浅主题，一键切换整体氛围。</p>
      </div>
      <div class="appearance-presets">
        ${PRESETS.map(([id, label, hint]) => `
          <button type="button" class="appearance-preset preset-${id}${state.appearance.preset === id ? ' is-selected' : ''}" data-appearance-preset="${id}" aria-pressed="${state.appearance.preset === id}">
            <span class="appearance-preset-art">
              <span class="art-rail"></span>
              <span class="art-canvas"><i></i><i></i></span>
            </span>
            <strong>${label}</strong>
            <small>${hint}</small>
          </button>`).join('')}
      </div>
    </section>

    <section class="appearance-group">
      <div class="appearance-group-heading">
        <h2>明暗模式</h2>
        <p>暗色（深海静谧玻璃）与浅色（晴海晨雾玻璃）均按桌面级标准独立调校。</p>
      </div>
      <div class="appearance-options">
        ${[['dark', '深色模式', '深海静谧玻璃，久看不刺眼'], ['light', '浅色模式', '晴海晨雾通透，清爽明亮'], ['system', '跟随系统', '随操作系统外观自动切换']].map(([value, label, hint]) => `
          <button type="button" class="appearance-option${theme === value ? ' is-selected' : ''}" data-appearance-theme="${value}" aria-pressed="${theme === value}">
            <strong>${label}</strong><small>${hint}</small>
          </button>`).join('')}
      </div>
    </section>

    ${choiceGroup('accent', '强调色', '主按钮、焦点光环、图表与导航高亮全部同源跟随；告警状态色保持独立。')}
    <div class="appearance-color-row">${colorControl('accentColor', '自定义强调色', '选色后自动切换为自定义并联动全站。')}</div>

    ${choiceGroup('motion', '过渡动效', '系统开启「减少动态效果」时会自动优先尊重系统无障碍设置。')}

    <details class="appearance-advanced"${advancedOpen ? ' open' : ''}>
      <summary><span>更多视觉细节</span><small>背景光雾、玻璃材质、页面版式、布局密度、圆角与排版</small></summary>
      ${choiceGroup('surface', '卡片材质', '控制全局卡片与浮层的玻璃通透度与描边质感。')}
      ${choiceGroup('backdrop', '环境背景', '仅作用于画布底层，避免干扰正文和表单阅读。')}
      ${choiceGroup('layout', '页面版式', '控制设置与仪表盘的最大内容宽度。')}
      ${choiceGroup('density', '布局密度', '微调侧栏宽度、卡片间距与页面留白。')}
      ${choiceGroup('radius', '边角风格', '统一控制主要卡片与容器圆角弧度。')}
      ${choiceGroup('typography', '排版风格', '选择桌面原生、阅读优化或精密等宽数字风格。')}
    </details>

    <p class="appearance-footnote">外观选项即时保存在本地浏览器；明暗模式会同步至控制台配置以便跨设备一致。</p>`;
}

function updateColor(key, value, rerender = false) {
  if (!/^#[0-9a-fA-F]{6}$/.test(value)) { if (rerender) renderAppearancePage(); return; }
  const next = { ...state.appearance, [key]: value.toLowerCase(), preset: 'custom' };
  if (key === 'accentColor') next.accent = 'custom';
  applyAppearance(next);
  if (rerender) renderAppearancePage();
}

function bindAppearanceControls(page) {
  if (page.dataset.appearanceBound) return;
  page.dataset.appearanceBound = 'true';
  page.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.hasAttribute('data-appearance-reset')) {
      applyAppearance({ ...DEFAULTS });
      setTheme('dark');
    } else if (button.dataset.appearancePreset) {
      const preset = PRESETS.find(([id]) => id === button.dataset.appearancePreset);
      if (!preset) return;
      applyAppearance({ ...DEFAULTS, ...preset[4], preset: preset[0] });
      setTheme(preset[3]);
    } else if (button.dataset.appearanceTheme) {
      setTheme(button.dataset.appearanceTheme);
      applyAppearance({ ...state.appearance, preset: 'custom' });
    } else if (button.dataset.appearanceKey) {
      const key = button.dataset.appearanceKey;
      const value = button.dataset.appearanceValue;
      if (!OPTIONS[key]?.some(([allowed]) => allowed === value)) return;
      applyAppearance({ ...state.appearance, [key]: value, preset: 'custom' });
    } else return;
    renderAppearancePage();
  });
  page.addEventListener('input', (event) => {
    const key = event.target.dataset?.appearanceColor;
    if (key !== 'accentColor') return;
    updateColor(key, event.target.value);
    const hex = page.querySelector(`[data-appearance-hex="${key}"]`);
    if (hex) hex.value = event.target.value;
  });
  page.addEventListener('change', (event) => {
    const key = event.target.dataset?.appearanceColor || event.target.dataset?.appearanceHex;
    if (key === 'accentColor') updateColor(key, event.target.value, true);
  });
}

function initAppearance() {
  applyAppearance(readAppearance());
  const page = $('#appearance-page');
  if (page) bindAppearanceControls(page);
}

export { initAppearance, renderAppearancePage };
