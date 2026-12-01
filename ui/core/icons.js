// 统一线性 SVG 图标库（1.65px 柔和圆头描边，零外部依赖，供外壳导航/顶栏/卡片/命令面板复用）。
'use strict';

const ICON_PATHS = Object.freeze({
  overview: '<rect x="3" y="3" width="7.5" height="7.5" rx="2.2"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="2.2"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="2.2"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="2.2"/>',
  chat: '<path d="M7.5 18.5 3.5 20.5l1.2-4.1A8 8 0 1 1 12 20a8.4 8.4 0 0 1-4.5-1.5Z"/><path d="M8.5 11.5h.01M12 11.5h.01M15.5 11.5h.01"/>',
  memory: '<circle cx="12" cy="5.5" r="2.2"/><circle cx="5.5" cy="16.5" r="2.2"/><circle cx="18.5" cy="16.5" r="2.2"/><path d="M10.8 7.4 6.7 14.6M13.2 7.4l4.1 7.2M7.7 16.5h8.6"/>',
  ops: '<path d="M3 12h3.8l2.2-6 4 12 2.4-6H21"/>',
  features: '<path d="M12 3 4.5 7.2v9.6L12 21l7.5-4.2V7.2L12 3Z"/><path d="M12 12 4.5 7.2M12 12l7.5-4.8M12 12v9"/>',
  games: '<rect x="3.5" y="6.5" width="17" height="11" rx="4.5"/><path d="M8.5 10v4M6.5 12h4"/><circle cx="15.5" cy="10.8" r=".7" fill="currentColor" stroke="none"/><circle cx="17.2" cy="13.2" r=".7" fill="currentColor" stroke="none"/>',
  settings: '<path d="M4 6.5h4.5M12.5 6.5H20M4 12h9.5M17.5 12H20M4 17.5h2.5M10.5 17.5H20"/><circle cx="10.5" cy="6.5" r="2"/><circle cx="15.5" cy="12" r="2"/><circle cx="8.5" cy="17.5" r="2"/>',
  search: '<circle cx="11" cy="11" r="6.8"/><path d="m20 20-3.8-3.8"/>',
  sparkle: '<path d="M12 3.5c.7 4.7 3.8 7.8 8.5 8.5-4.7.7-7.8 3.8-8.5 8.5-.7-4.7-3.8-7.8-8.5-8.5 4.7-.7 7.8-3.8 8.5-8.5Z"/>',
  'theme-dark': '<path d="M19.2 14.8A7.5 7.5 0 0 1 9.2 4.8a7.5 7.5 0 1 0 10 10Z"/>',
  'theme-light': '<circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M3 12h2M19 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  'theme-system': '<rect x="3" y="4.5" width="18" height="12" rx="2.2"/><path d="M8.5 20h7M12 16.5V20"/>',
  refresh: '<path d="M20 11a8 8 0 1 0 2 5.3"/><path d="M20 4.5V11h-6.5"/>',
  alert: '<path d="M10.4 4.3 3.2 17a1.8 1.8 0 0 0 1.6 2.7h14.4A1.8 1.8 0 0 0 20.8 17L13.6 4.3a1.8 1.8 0 0 0-3.2 0Z"/><path d="M12 9.2v4.3M12 16.5h.01"/>',
  wallet: '<rect x="3" y="6" width="18" height="12.5" rx="2.5"/><path d="M15.5 12.2h5.5"/><circle cx="16.5" cy="12.2" r=".7" fill="currentColor" stroke="none"/>',
  cpu: '<rect x="7" y="7" width="10" height="10" rx="2"/><path d="M9.5 3.5V7M14.5 3.5V7M9.5 17v3.5M14.5 17v3.5M3.5 9.5H7M3.5 14.5H7M17 9.5h3.5M17 14.5h3.5"/>',
  arrowUpRight: '<path d="M7 17 17 7M9 7h8v8"/>',
  chevronRight: '<path d="m9.5 6.5 5.5 5.5-5.5 5.5"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  bolt: '<path d="M13 3 4.5 13.5h6.5L10.5 21 19.5 10.5H13L13 3Z"/>'
});

function iconSvg(name, className = '') {
  const body = ICON_PATHS[name] || ICON_PATHS.sparkle;
  const cls = className ? ` class="ui-icon ${className}"` : ' class="ui-icon"';
  return `<svg${cls} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

export { ICON_PATHS, iconSvg };
