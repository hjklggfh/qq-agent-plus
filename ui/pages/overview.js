// 控制台首页。复用状态、用量和异常接口；每块数据独立降级。
import { switchTab } from '../app.js';
import { api } from '../core/api.js';
import { $, esc } from '../core/dom.js';
import { fmtTime, fmtTokens } from '../core/format.js';
import { iconSvg } from '../core/icons.js';
import { state } from '../core/state.js';

const number = (value) => Number(value) || 0;
const percent = (used, total) => total > 0 ? Math.min(100, Math.max(0, used / total * 100)) : 0;
const size = (bytes) => `${(number(bytes) / 1073741824).toFixed(1)} GB`;
const money = (value) => `¥${number(value).toFixed(3)}`;

function lastSevenDays() {
  const today = new Date();
  return Array.from({ length: 7 }, (_, index) => {
    const date = new Date(today.getTime() - (6 - index) * 86400000);
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(date).map((part) => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  });
}

function card(label, value, detail, { className = '', icon = 'sparkle', pulse = '' } = {}) {
  return `<div class="overview-card ${className}">
    <div class="overview-card-top">
      <span class="overview-card-label">${pulse ? `<i class="overview-pulse is-${pulse}" aria-hidden="true"></i>` : ''}${esc(label)}</span>
      <span class="overview-card-icon">${iconSvg(icon)}</span>
    </div>
    <strong class="overview-card-value">${esc(value)}</strong>
    <small class="overview-card-detail">${esc(detail)}</small>
  </div>`;
}

function renderTrend(stats, animate = false) {
  if (!stats) return '<div class="overview-empty">用量数据暂不可用</div>';
  const byDay = new Map((stats.days || []).map((day) => [day.day, day]));
  const days = lastSevenDays().map((key) => ({ key, ...byDay.get(key) }));
  const max = Math.max(1, ...days.map((day) => number(day.runs)));
  return `<div class="overview-chart-shell">
    <div class="overview-chart-grid" aria-hidden="true"><span></span><span></span><span></span></div>
    <div class="overview-chart${animate ? ' is-entering' : ''}" role="group" aria-label="近 7 天模型调用次数">
      ${days.map((day, index) => {
        const runs = number(day.runs);
        const tokens = number(day.totalTokens);
        const h = Math.max(runs ? 8 : 3, percent(runs, max));
        const isToday = index === days.length - 1;
        return `<div class="overview-chart-day${runs === 0 ? ' is-empty' : ''}${isToday ? ' is-today' : ''}" tabindex="0"
          title="${esc(day.key)}：${runs} 次模型调用 · ${fmtTokens(tokens)} · ${money(day.cost)}">
          <div class="overview-chart-tip" role="tooltip">
            <b>${esc(day.key)}</b>
            <span>${runs} 次调用 · ${fmtTokens(tokens)}</span>
            <em>${money(day.cost)}</em>
          </div>
          <strong>${runs || ''}</strong>
          <div class="overview-chart-track"><i style="height:${h.toFixed(1)}%"></i></div>
          <span>${isToday ? '今天' : esc(day.key.slice(5))}</span>
        </div>`;
      }).join('')}
    </div>
  </div>`;
}

function renderIncidents(data) {
  if (!data) return '<div class="overview-empty">异常数据暂不可用</div>';
  const incidents = (data.incidents || []).slice().sort((a, b) => number(b.lastAt) - number(a.lastAt)).slice(0, 5);
  if (!incidents.length) return '<div class="overview-empty">运行平稳，暂无异常记录</div>';
  return `<div class="overview-incidents">${incidents.map((item) => `<div class="overview-incident">
    <time>${esc(fmtTime(item.lastAt))}</time>
    <span class="incident-severity severity-${esc(item.severity || 'info')}">${esc(item.severity || '信息')}</span>
    <span class="overview-incident-message" title="${esc(item.message || item.code || '')}">${esc(item.message || item.code || '未命名异常')}</span>
    <small>${esc(item.state === 'resolved' ? '已解决' : item.state === 'acknowledged' ? '已确认' : '待处理')}</small>
  </div>`).join('')}</div>`;
}

function resource(label, used, total, detail) {
  const ratio = percent(used, total);
  const tone = ratio >= 85 ? 'danger' : ratio >= 68 ? 'warn' : 'ok';
  return `<div class="overview-resource tone-${tone}">
    <div class="overview-resource-head"><span>${esc(label)}</span><strong>${ratio.toFixed(1)}%</strong></div>
    <div class="overview-resource-bar"><i style="width:${ratio.toFixed(1)}%"></i></div>
    <small>${esc(detail)}</small>
  </div>`;
}

function renderOverview({ status, usage, incidents, host, errors = [] }) {
  const box = $('#overview-page');
  if (!box) return;
  const animateTrend = !!usage && box.dataset.trendAnimated !== 'true';
  if (animateTrend) box.dataset.trendAnimated = 'true';
  const ob = status?.onebot || {};
  const count = status?.incidentPilot?.counts || incidents?.status?.counts || {};
  const today = status?.usage || {};
  const total = usage?.totals || {};
  const connected = ob.connected === true;
  const mode = status?.orchestrator?.mode || 'observe';
  const paused = status?.paused === true;
  const openCount = number(count.open);

  box.innerHTML = `<div class="overview-wrap">
    <div class="overview-heading">
      <div>
        <h1>控制台总览</h1>
        <p>实时掌握协议端连接、今日调用成本、近 7 天活跃趋势与主机健康状态</p>
      </div>
      <button type="button" class="btn btn-small" data-overview-refresh>${iconSvg('refresh')}<span>刷新数据</span></button>
    </div>
    ${errors.length ? `<div class="overview-notice" role="status">部分数据读取失败：${esc(errors.join('、'))}。可点击刷新重试。</div>` : ''}
    <div class="overview-cards">
      ${card('机器人状态',
        status ? (paused ? '已暂停' : mode === 'active' ? '运行中' : '观察中') : '状态未知',
        status ? `OneBot ${connected ? '已连接' : '未连接'}${ob.self?.nickname ? ` · ${ob.self.nickname}` : ''}` : '状态接口不可用',
        { className: connected && !paused ? 'good' : 'warn', icon: 'sparkle', pulse: connected && !paused ? 'ok' : 'warn' })}
      ${card('今日运行',
        status ? `${number(today.runs)} 次` : '—',
        status ? `${fmtTokens(today.totalTokens)} · 搜索 ${number(status.webSearchCount)} 次` : '今日数据暂不可用',
        { icon: 'ops' })}
      ${card('今日成本',
        status ? money(status.cost?.cost) : '—',
        number(today.unpricedRuns) || status?.cost?.unpriced ? '含未定价调用，金额仅供参考' : status?.cost?.costMode === 'subscription' ? '另有订阅费用' : '按当前模型价格统计',
        { icon: 'wallet' })}
      ${card('待处理异常',
        status ? `${openCount} 条` : '—',
        status?.incidentPilot?.active ? `严重 ${number(count.critical)} · 已确认 ${number(count.acknowledged)}` : '异常模块未启用或不可用',
        { className: openCount ? 'warn' : '', icon: 'alert', pulse: openCount ? 'warn' : '' })}
    </div>
    <section class="overview-panel overview-trend-panel">
      <div class="overview-panel-head">
        <div>
          <h2>近 7 天调用趋势</h2>
          <p>${usage ? `${number(total.runs)} 次模型调用 · ${fmtTokens(total.totalTokens)} · 合计 ${money(total.cost)}` : '正在等待用量数据'}</p>
        </div>
        <button type="button" class="overview-link" data-overview-go="usage">用量详情 ${iconSvg('arrowUpRight')}</button>
      </div>
      ${renderTrend(usage, animateTrend)}
    </section>
    <div class="overview-grid">
      <section class="overview-panel">
        <div class="overview-panel-head">
          <div><h2>连接与身份</h2><p>当前 QQ 账号、模型与运行配置</p></div>
          <button type="button" class="overview-link" data-overview-go="control">服务控制 ${iconSvg('arrowUpRight')}</button>
        </div>
        <dl class="overview-facts">
          <div><dt>OneBot</dt><dd><span class="fc-pill ${connected ? 'fc-pill-ok' : 'fc-pill-warn'}">${status ? (connected ? '已连接' : '未连接') : '未知'}</span></dd></div>
          <div><dt>机器人</dt><dd>${esc(ob.self ? `${ob.self.nickname || '未命名'} · ${ob.self.userId || ''}` : '尚未读取身份')}</dd></div>
          <div><dt>主模型</dt><dd class="mono-val">${esc(status?.orchestrator?.model || '未设置')}</dd></div>
          <div><dt>运行模式</dt><dd>${paused ? '已暂停' : mode === 'active' ? '启用' : '观察'}${status?.version ? ` · v${esc(status.version)}` : ''}</dd></div>
        </dl>
      </section>
      <section class="overview-panel">
        <div class="overview-panel-head">
          <div><h2>最近异常</h2><p>最近 ${Math.min(5, (incidents?.incidents || []).length)} 条 · 待处理 ${openCount} 条</p></div>
          <button type="button" class="overview-link" data-overview-go="incidents">全部异常 ${iconSvg('arrowUpRight')}</button>
        </div>
        ${renderIncidents(incidents)}
      </section>
    </div>
    <section class="overview-panel overview-host-panel">
      <div class="overview-panel-head">
        <div>
          <h2>主机资源</h2>
          <p>${host ? `${esc(host.hostname)} · ${number(host.cpuCount)} 核 · 服务持续运行 ${Math.floor(number(host.processUptimeSeconds) / 3600)} 小时` : '主机数据暂不可用'}</p>
        </div>
      </div>
      ${host ? `<div class="overview-resources">
        <div class="overview-resource tone-ok">
          <div class="overview-resource-head"><span>CPU 负载</span><strong>${number(host.loadAverage?.[0]).toFixed(2)}</strong></div>
          <div class="overview-resource-bar"><i style="width:${Math.min(100, percent(number(host.loadAverage?.[0]), Math.max(1, number(host.cpuCount)))).toFixed(1)}%"></i></div>
          <small>近 1 分钟均值 · ${number(host.cpuCount)} 核处理器</small>
        </div>
        ${resource('内存占用', host.memory?.used, host.memory?.total, `${size(host.memory?.used)} / ${size(host.memory?.total)}`)}
        ${host.disk ? resource('磁盘空间', host.disk.used, host.disk.total, `${size(host.disk.used)} / ${size(host.disk.total)}`) : '<div class="overview-resource muted">磁盘数据暂不可用</div>'}
      </div>` : '<div class="overview-empty">主机资源接口不可用</div>'}
    </section>
  </div>`;
  box.querySelector('[data-overview-refresh]')?.addEventListener('click', () => loadOverview());
  box.querySelectorAll('[data-overview-go]').forEach((button) => button.addEventListener('click', () => switchTab(button.dataset.overviewGo)));
}

async function loadOverview({ status } = {}) {
  const box = $('#overview-page');
  if (!box || state.tab !== 'overview') return;
  const token = ++state.overviewLoadSeq;
  if (!box.innerHTML) box.innerHTML = '<div class="overview-empty">正在加载总览…</div>';
  const results = await Promise.allSettled([
    status ? Promise.resolve(status) : api('/api/status'),
    api('/api/usage/stats?range=7'),
    api('/api/incidents?limit=5'),
    api('/api/overview/host')
  ]);
  if (token !== state.overviewLoadSeq || state.tab !== 'overview') return;
  const names = ['状态', '用量', '异常', '主机'];
  const values = results.map((result) => result.status === 'fulfilled' ? result.value : null);
  renderOverview({
    status: values[0], usage: values[1], incidents: values[2], host: values[3],
    errors: results.flatMap((result, index) => result.status === 'rejected' ? [names[index]] : [])
  });
}

export { loadOverview };
