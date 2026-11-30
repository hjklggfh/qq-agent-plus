import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-access-center-'));
process.env.QQ_AGENT_DATA_DIR = dataDir;
process.on('exit', () => {
  if (path.dirname(dataDir) === path.resolve(os.tmpdir()) && path.basename(dataDir).startsWith('qq-access-center-')) {
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

const { DEFAULT_CONFIG, getConfig, updateConfig } = await import('../src/core/config.js');
const { FEATURE_CATALOG, SCOPED_FEATURE_IDS } = await import('../ui/core/feature-catalog.js');
const {
  buildAccessCenterSnapshot,
  buildFeatureInventory,
  evaluateChatFeature,
  planBaseChatAccessPatch,
  planChatBehaviorPatch,
  planChatFeaturePatch,
  planFeatureScopePatch,
  planGlobalTogglePatch
} = await import('../src/features/access-control-center.js');
const { BilibiliAutoForward } = await import('../src/features/bilibili-auto-forward.js');
const { DouyinAutoForward } = await import('../src/features/douyin-auto-forward.js');
const { PixivManager } = await import('../src/features/pixiv/manager.js');
const { createApp } = await import('../src/console/app.js');

test('bilibili / douyin / pixiv 运行时分群与私聊范围判定（向后兼容默认全群）', () => {
  const b = new BilibiliAutoForward({ getConfig: () => ({ bilibili: { enabled: true } }) });
  assert.equal(b.isChatAllowed('group:100001', { enabled: true }), true);
  assert.equal(b.isChatAllowed('private:200001', { enabled: true }), false);
  assert.equal(b.isChatAllowed('private:200001', { enabled: true, allowPrivate: true }), true);
  assert.equal(b.isChatAllowed('group:100001', { enabled: true, groupScope: 'all', deniedGroups: ['100001'] }), false);
  assert.equal(b.isChatAllowed('group:100002', { enabled: true, groupScope: 'all', deniedGroups: ['100001'] }), true);
  assert.equal(b.isChatAllowed('group:100001', { enabled: true, groupScope: 'allowlist', allowedGroups: ['100001'] }), true);
  assert.equal(b.isChatAllowed('group:100002', { enabled: true, groupScope: 'allowlist', allowedGroups: ['100001'] }), false);

  const d = new DouyinAutoForward({ getConfig: () => ({ douyin: { enabled: true } }) });
  assert.equal(d.isChatAllowed('group:100001', { enabled: true }), true);
  assert.equal(d.isChatAllowed('group:100001', { enabled: true, groupScope: 'all', deniedGroups: ['100001'] }), false);
  assert.equal(d.isChatAllowed('group:100001', { enabled: true, groupScope: 'allowlist', allowedGroups: ['100002'] }), false);
  assert.equal(d.isChatAllowed('group:100002', { enabled: true, groupScope: 'allowlist', allowedGroups: ['100002'] }), true);

  let pxCfg = {
    allow: { groups: ['100001', '100002'], private: ['200001'] },
    deny: { groups: [], private: [] },
    allowAllWhenEmpty: false,
    pixiv: { enabled: true, groupScope: 'all', allowedGroups: [], deniedGroups: [], allowPrivate: true }
  };
  const pm = new PixivManager({ dataDir, getConfig: () => pxCfg, canRun: () => true, log: () => {} });
  assert.equal(pm.allowed('group:100001'), true);
  assert.equal(pm.allowed('private:200001'), true);
  pxCfg = { ...pxCfg, pixiv: { ...pxCfg.pixiv, deniedGroups: ['100001'], allowPrivate: false } };
  assert.equal(pm.allowed('group:100001'), false);
  assert.equal(pm.allowed('group:100002'), true);
  assert.equal(pm.allowed('private:200001'), false);
  pxCfg = { ...pxCfg, pixiv: { ...pxCfg.pixiv, groupScope: 'allowlist', allowedGroups: ['100001'], deniedGroups: [] } };
  assert.equal(pm.allowed('group:100001'), true);
  assert.equal(pm.allowed('group:100002'), false);
});

test('updateConfig 对 bilibili / douyin 非法分群范围字段 fail-closed 拒绝', () => {
  const base = structuredClone(DEFAULT_CONFIG);
  updateConfig(base);
  assert.throws(() => updateConfig({ bilibili: { groupScope: 'invalid' } }), /all 或 allowlist/);
  assert.throws(() => updateConfig({ bilibili: { allowedGroups: ['bad-id'] } }), /群号列表/);
  assert.throws(() => updateConfig({ douyin: { deniedGroups: ['123'] } }), /群号列表/);
});

test('access-control-center 盘点全部 28 项功能并准确推导未生效诊断', () => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.admin.ownerUin = '123456';
  cfg.allow.groups = ['100001'];
  cfg.deny.groups = ['100002'];
  cfg.allow.private = ['123456', '200001'];
  cfg.haiguiTang.enabled = false;
  cfg.haiguiTang.allowedChats = ['group:100001', 'group:100002', 'group:100003'];
  cfg.bilibili.enabled = true;
  cfg.bilibili.deniedGroups = ['100001'];
  cfg.pixiv.meituGroups = ['100001'];
  cfg.memory.crossChat.enabled = true;

  const inventory = buildFeatureInventory(cfg);
  assert.equal(inventory.length, FEATURE_CATALOG.length);
  assert.equal(inventory.length, 28);
  assert.equal(inventory.find((f) => f.id === 'search').enabled, true);
  assert.equal(inventory.find((f) => f.id === 'pixiv-meitu').enabled, true);
  assert.equal(inventory.find((f) => f.id === 'cross-chat-recall').enabled, true);
  assert.equal(inventory.find((f) => f.id === 'bilibili').scopeSummary.deniedGroups.includes('100001'), true);

  // 未生效原因诊断：
  // 1) group:100001 海龟汤已授权但总开关关闭
  const st1 = evaluateChatFeature(cfg, 'group:100001', 'haigui-tang');
  assert.equal(st1.granted, true);
  assert.equal(st1.effective, false);
  assert.deepEqual(st1.reasons, ['global-disabled']);

  // 2) group:100002 在黑名单中
  const st2 = evaluateChatFeature(cfg, 'group:100002', 'haigui-tang');
  assert.equal(st2.granted, true);
  assert.equal(st2.effective, false);
  assert.ok(st2.reasons.includes('base-denied'));
  assert.ok(st2.reasons.includes('global-disabled'));

  // 3) group:100003 不在基础聊天白名单
  const st3 = evaluateChatFeature(cfg, 'group:100003', 'haigui-tang');
  assert.equal(st3.granted, true);
  assert.equal(st3.effective, false);
  assert.ok(st3.reasons.includes('base-not-allowed'));

  // 4) group:100001 B站在单群排除名单中
  const st4 = evaluateChatFeature(cfg, 'group:100001', 'bilibili');
  assert.equal(st4.granted, false);
  assert.equal(st4.effective, false);
  assert.ok(st4.reasons.includes('feature-denied'));

  // 5) group:100001 美图已授权且基础聊天放行 -> 已生效
  const st5 = evaluateChatFeature(cfg, 'group:100001', 'pixiv-meitu');
  assert.equal(st5.granted, true);
  assert.equal(st5.effective, true);
  assert.deepEqual(st5.reasons, []);

  const snap = buildAccessCenterSnapshot(cfg);
  assert.equal(snap.scopedFeatureIds.length, SCOPED_FEATURE_IDS.length);
  assert.ok(snap.chats['group:100001']);
  assert.equal(snap.chats['group:100002'].base.denied, true);
  assert.ok(snap.stats.attentionChats >= 1);
});

test('planners 保护管理员 QQ、支持开放模式、行为参数自动解锁与恢复默认', () => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.admin.ownerUin = '123456';
  cfg.allow.groups = ['100001'];
  cfg.allow.private = ['123456', '200001'];
  cfg.conversation.unifiedMode = true;
  cfg.store.unifiedTier = true;

  // 管理员保护：拒绝拉黑或移出 ownerUin
  assert.throws(() => planBaseChatAccessPatch(cfg, { target: 'private:123456', mode: 'deny' }), /全局管理员/);
  assert.throws(() => planBaseChatAccessPatch(cfg, { target: 'private:123456', mode: 'disallow' }), /全局管理员/);

  // 常规 deny / undeny
  const denyRes = planBaseChatAccessPatch(cfg, { target: 'group:100001', mode: 'deny' });
  assert.deepEqual(denyRes.patch.deny.groups, ['100001']);
  assert.deepEqual(denyRes.patch.allow.groups, []);

  // 全局总开关（含 nestedKey / enabledKey / group-game / 无总开关拒绝）
  const g1 = planGlobalTogglePatch(cfg, 'group-game', true);
  assert.deepEqual(g1.patch, { groupGame: { enabled: true } });
  const g2 = planGlobalTogglePatch(cfg, 'cross-chat-recall', true);
  assert.deepEqual(g2.patch, { memory: { crossChat: { enabled: true } } });
  const g3 = planGlobalTogglePatch(cfg, 'jm-rank-push', true);
  assert.deepEqual(g3.patch, { jm: { rankPushEnabled: true } });
  assert.throws(() => planGlobalTogglePatch(cfg, 'pixiv-meitu', true), /没有全局总开关/);

  // 分群范围（follow-groups-private-bool）
  const s1 = planFeatureScopePatch(cfg, 'bilibili', {
    groupScope: 'allowlist',
    allowedGroups: ['100001', '100009'],
    deniedGroups: [],
    allowPrivate: true
  });
  assert.equal(s1.patch.bilibili.groupScope, 'allowlist');
  assert.deepEqual(s1.patch.bilibili.allowedGroups, ['100001', '100009']);
  assert.equal(s1.patch.bilibili.allowPrivate, true);

  // 行为参数设置：自动解锁 unifiedMode & unifiedTier，并校验非法响应概率
  assert.throws(() => planChatBehaviorPatch(cfg, 'group:100001', { sliderPos: 150 }), /0 到 100/);
  const b1 = planChatBehaviorPatch(cfg, 'group:100001', {
    conversationMode: 'lifecycle',
    sliderPos: 75,
    timeControl: { mode: 'custom', windows: [{ days: [1, 2, 3], start: '09:00', end: '22:00' }] },
    pixivRatings: ['safe', 'r18'],
    crossChat: { allowSource: true, allowTarget: false, privacy: true }
  });
  assert.equal(b1.patch.conversation.unifiedMode, false);
  assert.equal(b1.patch.conversation.groupModes.__replace__['100001'], 'lifecycle');
  assert.equal(b1.patch.store.unifiedTier, false);
  assert.equal(b1.patch.store.groupSliderPos.__replace__['100001'], 75);
  assert.equal(b1.patch.timeControl.overrides.__replace__['group:100001'].mode, 'custom');
  assert.deepEqual(b1.patch.pixiv.chatRatings.__replace__['group:100001'], ['safe', 'r18']);
  assert.equal(b1.patch.pixiv.chatRatingsMigrated, true);
  assert.deepEqual(b1.patch.memory.crossChat.chats.__replace__['group:100001'], { allowSource: true, allowTarget: false, privacy: true });

  // 恢复跟随全局默认（带 __replace__ 清理旧键）
  cfg.conversation.groupModes = { '100001': 'lifecycle', '100002': 'threaded' };
  cfg.store.groupSliderPos = { '100001': 75 };
  cfg.timeControl.overrides = { 'group:100001': { mode: 'always', windows: [] } };
  cfg.pixiv.chatRatings = { 'group:100001': ['safe', 'r18'] };
  cfg.memory.crossChat.chats = { 'group:100001': { allowSource: true, allowTarget: false, privacy: true } };
  const b2 = planChatBehaviorPatch(cfg, 'group:100001', {
    conversationMode: 'inherit',
    sliderPos: 'inherit',
    timeControl: { mode: 'inherit' },
    pixivRatings: 'inherit',
    crossChat: 'inherit'
  });
  assert.equal('100001' in b2.patch.conversation.groupModes.__replace__, false);
  assert.equal(b2.patch.conversation.groupModes.__replace__['100002'], 'threaded');
  assert.equal('100001' in b2.patch.store.groupSliderPos.__replace__, false);
  assert.equal('group:100001' in b2.patch.timeControl.overrides.__replace__, false);
  assert.equal('group:100001' in b2.patch.pixiv.chatRatings.__replace__, false);
  assert.equal('group:100001' in b2.patch.memory.crossChat.chats.__replace__, false);

  // 单群 chat-feature 写入
  const cf1 = planChatFeaturePatch(cfg, 'group:100001', 'jm-rank-push', true);
  assert.deepEqual(cf1.patch.jm.rankPushChats, ['group:100001']);
  assert.throws(() => planChatFeaturePatch(cfg, 'private:200001', 'jm-rank-push', true), /仅支持群聊/);
});

test('HTTP /api/access-center/apply 鉴权、持久化、脱敏、不改 JM 旧名单并同步运行时', async () => {
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));

  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.server = { ...cfg.server, host: '127.0.0.1', port, token: 'access-center-secret-token' };
  cfg.runtime.mode = 'observe';
  cfg.admin.ownerUin = '123456';
  cfg.allow.groups = ['100001'];
  cfg.allow.private = ['123456'];
  cfg.onebot = { ...cfg.onebot, wsUrl: 'ws://127.0.0.1:1', httpUrl: 'http://127.0.0.1:1', accessToken: '' };
  cfg.api = { ...cfg.api, baseUrl: '', apiKey: 'super-secret-api-key', priceRemoteUrl: 'none' };
  cfg.pixiv = { ...cfg.pixiv, cookie: 'secret-pixiv-cookie', proxyUrl: 'http://127.0.0.1:9999' };
  updateConfig(cfg);

  const oldJmFile = path.join(dataDir, 'plugin-state', 'jm-suomingor', 'enabled-groups.json');
  fs.mkdirSync(path.dirname(oldJmFile), { recursive: true });
  const oldJmBytes = JSON.stringify({ groups: { '100001': { name: '老群' } } });
  fs.writeFileSync(oldJmFile, oldJmBytes);

  const app = createApp({ log: () => {} });
  try {
    await app.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    // 未鉴权拒绝
    assert.equal((await fetch(`${baseUrl}/api/access-center/apply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'global-toggle', featureId: 'bilibili', enabled: true })
    })).status, 401);

    const post = async (payload, expectStatus = 200) => {
      const res = await fetch(`${baseUrl}/api/access-center/apply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-console-token': 'access-center-secret-token' },
        body: JSON.stringify(payload)
      });
      assert.equal(res.status, expectStatus);
      return res.json();
    };

    // 1) 切换全局开关 + 检查响应脱敏
    const r1 = await post({ action: 'global-toggle', featureId: 'bilibili', enabled: true });
    assert.equal(r1.ok, true);
    assert.equal(getConfig().bilibili.enabled, true);
    assert.equal(r1.features.find((f) => f.id === 'bilibili').enabled, true);
    assert.doesNotMatch(JSON.stringify(r1), /super-secret-api-key|access-center-secret-token|secret-pixiv-cookie|127\.0\.0\.1:9999/);

    // 2) 拒绝拉黑全局管理员
    const rOwner = await post({ action: 'base-chat', target: 'private:123456', mode: 'deny' }, 400);
    assert.match(rOwner.error, /全局管理员/);

    // 3) 群级禁用 JM，不改动旧 enabled-groups.json
    const rJm = await post({ action: 'chat-feature', target: 'group:100001', featureId: 'jm', enabled: false });
    assert.equal(rJm.ok, true);
    assert.deepEqual(getConfig().jm.deniedChats, ['group:100001']);
    assert.equal(fs.readFileSync(oldJmFile, 'utf8'), oldJmBytes);

    // 4) B站单群排除
    const rBili = await post({ action: 'chat-feature', target: 'group:100001', featureId: 'bilibili', enabled: false });
    assert.equal(rBili.ok, true);
    assert.deepEqual(getConfig().bilibili.deniedGroups, ['100001']);

    // 5) 写入单群行为参数并恢复默认
    const rBeh = await post({
      action: 'chat-behavior',
      target: 'group:100001',
      behavior: {
        conversationMode: 'threaded',
        sliderPos: 65,
        timeControl: { mode: 'always', windows: [] },
        pixivRatings: ['safe', 'r18'],
        crossChat: { allowSource: false, allowTarget: true, privacy: true }
      }
    });
    assert.equal(rBeh.ok, true);
    assert.equal(getConfig().conversation.unifiedMode, false);
    assert.equal(getConfig().conversation.groupModes['100001'], 'threaded');
    assert.equal(getConfig().store.unifiedTier, false);
    assert.equal(getConfig().store.groupSliderPos['100001'], 65);
    assert.equal(getConfig().timeControl.overrides['group:100001'].mode, 'always');
    assert.deepEqual(getConfig().pixiv.chatRatings['group:100001'], ['safe', 'r18']);
    assert.equal(getConfig().memory.crossChat.chats['group:100001'].privacy, true);

    const rReset = await post({
      action: 'chat-behavior',
      target: 'group:100001',
      behavior: {
        conversationMode: 'inherit',
        sliderPos: 'inherit',
        timeControl: { mode: 'inherit' },
        pixivRatings: 'inherit',
        crossChat: 'inherit'
      }
    });
    assert.equal(rReset.ok, true);
    assert.equal('100001' in (getConfig().conversation.groupModes || {}), false);
    assert.equal('100001' in (getConfig().store.groupSliderPos || {}), false);
    assert.equal('group:100001' in (getConfig().timeControl.overrides || {}), false);
    assert.equal('group:100001' in (getConfig().pixiv.chatRatings || {}), false);
    assert.equal('group:100001' in (getConfig().memory.crossChat.chats || {}), false);
  } finally {
    await app.stop();
  }
});

test('JM 私聊默认放行不污染 allowedChats；jm-rank-push 联动父开关 jm.enabled；范围补丁拒绝漏传静默清空', () => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.admin.ownerUin = '123456';
  cfg.allow.groups = ['100001'];
  cfg.allow.private = ['123456', '200001'];
  cfg.jm.enabled = false;
  cfg.jm.rankPushEnabled = true;
  cfg.jm.rankPushChats = ['group:100001'];
  cfg.haiguiTang.allowedChats = ['group:100001', 'private:200001'];

  // 1) JM 大量好友 enabled=true 不会写入 allowedChats，仅保留被禁用的私聊
  const jmScope = planFeatureScopePatch(cfg, 'jm', {
    groupUpdates: [{ id: '100001', enabled: true }],
    privateUpdates: [
      ...Array.from({ length: 600 }, (_, i) => ({ id: String(1000000 + i), enabled: true })),
      { id: '200001', enabled: false }
    ]
  }, { jmLegacyGroups: ['100001'] });
  assert.deepEqual(jmScope.patch.jm.allowedChats, []);
  assert.deepEqual(jmScope.patch.jm.deniedChats, ['private:200001']);

  // 单私聊开启 JM 时仅清拒绝项，不向 allowedChats 写入冗余私聊
  cfg.jm.deniedChats = ['private:200001'];
  const jmPrivEnable = planChatFeaturePatch(cfg, 'private:200001', 'jm', true);
  assert.deepEqual(jmPrivEnable.patch.jm.allowedChats, []);
  assert.deepEqual(jmPrivEnable.patch.jm.deniedChats, []);

  // 2) jm-rank-push 依赖父开关 jm.enabled：父开关关时未生效且带 parent-disabled 原因与告警
  const rankStatus = evaluateChatFeature(cfg, 'group:100001', 'jm-rank-push');
  assert.equal(rankStatus.granted, true);
  assert.equal(rankStatus.globalEnabled, true);
  assert.equal(rankStatus.parentEnabled, false);
  assert.equal(rankStatus.parentFeatureId, 'jm');
  assert.equal(rankStatus.effective, false);
  assert.ok(rankStatus.reasons.includes('parent-disabled'));

  const inv = buildFeatureInventory(cfg);
  const rankCard = inv.find((f) => f.id === 'jm-rank-push');
  assert.ok(rankCard.warnings.some((w) => w.includes('JM 禁漫下载')));

  // 父开关开启后立即生效且告警消失
  cfg.jm.enabled = true;
  const rankStatusOn = evaluateChatFeature(cfg, 'group:100001', 'jm-rank-push');
  assert.equal(rankStatusOn.effective, true);
  assert.deepEqual(rankStatusOn.reasons, []);

  // 3) planFeatureScopePatch 拒绝漏传字段静默清空，allowlist-chats 部分更新保留另一半
  assert.throws(() => planFeatureScopePatch(cfg, 'group-digest', {}), /缺少群号列表/);
  assert.throws(() => planFeatureScopePatch(cfg, 'haigui-tang', {}), /缺少会话白名单/);
  assert.throws(() => planFeatureScopePatch(cfg, 'jm', {}), /缺少 JM 会话范围变更项/);
  assert.throws(() => planFeatureScopePatch(cfg, 'bilibili', {}), /没有需要保存的会话范围变更/);
  const partialHt = planFeatureScopePatch(cfg, 'haigui-tang', { allowedGroups: ['100002'] });
  assert.deepEqual(partialHt.patch.haiguiTang.allowedChats, ['group:100002', 'private:200001']);
});
