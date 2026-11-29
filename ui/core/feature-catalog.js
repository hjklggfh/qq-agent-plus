// Public, dependency-free feature metadata shared by the console and server.
// Never put credentials, runtime configuration or executable hooks in this list.
const FEATURE_CATALOG = Object.freeze([
  { id: 'search', name: '搜索服务', shortName: '搜索', category: '检索与媒体', configKey: 'webSearch', defaultEnabled: true, hasGlobalToggle: true, scopeKind: 'global', description: '为模型提供联网搜索、百科与热点能力。' },
  { id: 'image-search', name: '以图搜图', shortName: '搜图', category: '检索与媒体', configKey: 'imageSearch', hasGlobalToggle: true, scopeKind: 'allowlist-groups-private-bool', description: '按图片查询来源与相似结果。' },
  { id: 'resource-search', name: '资源检索', shortName: '资源', category: '检索与媒体', configKey: 'resourceSearch', hasGlobalToggle: true, scopeKind: 'allowlist-groups-private-bool', description: '后台调用 DeepSeek 聚合多站检索游戏与资源卡片。' },
  { id: 'novel-search', name: '小说检索', shortName: '小说', category: '检索与媒体', configKey: 'novelSearch', hasGlobalToggle: true, scopeKind: 'allowlist-groups-private-bool', description: '聚合多站检索小说并投递群文件。' },
  { id: 'pixiv', name: 'PID 搜索', shortName: 'PID', category: '检索与媒体', configKey: 'pixiv', hasGlobalToggle: true, scopeKind: 'follow-groups-private-bool', description: '查询 Pixiv 作品并投递图片或 PDF。' },
  { id: 'pixiv-meitu', name: '/美图 随机图', shortName: '美图', section: 'pixiv', category: '检索与媒体', configKey: 'pixiv', hasGlobalToggle: false, scopeKind: 'allowlist-groups-private-bool', description: '发送 /美图 直接返回全年龄高清插画（按会话独立授权）。' },
  { id: 'bilibili', name: 'B 站媒体转发', shortName: 'B站', section: 'media', category: '检索与媒体', configKey: 'bilibili', hasGlobalToggle: true, scopeKind: 'follow-groups-private-bool', description: '识别 B 站视频、番剧单集、短链与分享卡片并自动转发。' },
  { id: 'douyin', name: '抖音媒体转发', shortName: '抖音', section: 'media', category: '检索与媒体', configKey: 'douyin', hasGlobalToggle: true, scopeKind: 'follow-groups-private-bool', description: '识别抖音短链、图文与分享卡片并自动无水印转发。' },
  { id: 'jm', name: 'JM 禁漫下载', shortName: 'JM', category: '检索与媒体', configKey: 'jm', hasGlobalToggle: true, scopeKind: 'jm-layered', description: '管理 JM 漫画下载与群/私聊文件投递。' },
  { id: 'jm-rank-push', name: 'JM 榜单推送', shortName: 'JM推', section: 'jm', category: '检索与媒体', configKey: 'jm', enabledKey: 'rankPushEnabled', hasGlobalToggle: true, scopeKind: 'allowlist-groups', description: '按计划每日向指定群推送 JM 热门榜单。' },
  { id: 'asr', name: '语音转文字', shortName: '语音识别', category: '语音与生图', configKey: 'asr', defaultEnabled: true, hasGlobalToggle: true, scopeKind: 'global', description: '将语音、音频与视频音轨转写为文字。' },
  { id: 'tts', name: '语音回复 (TTS)', shortName: '语音回复', section: 'asr', category: '语音与生图', configKey: 'tts', hasGlobalToggle: true, scopeKind: 'global', description: '允许机器人使用 send_voice 发送语音消息。' },
  { id: 'image-gen', name: '图片生成', shortName: '画图', section: 'asr', category: '语音与生图', configKey: 'imageGen', hasGlobalToggle: true, scopeKind: 'global', description: '允许模型按需调用生图接口画图并发送（按张计费）。' },
  { id: 'sticker', name: '表情包', shortName: '表情包', section: 'chat', area: 'settings', category: '语音与生图', configKey: 'sticker', defaultEnabled: true, hasGlobalToggle: true, scopeKind: 'global', description: '启用表情包收藏同步与发送工具。' },
  { id: 'trpg', name: '跑团 (TRPG)', shortName: '跑团', tab: 'trpg', area: 'games', category: '游戏与互动', configKey: 'trpg', hasGlobalToggle: true, scopeKind: 'trpg-split', description: '支持世界观建角、诡秘战术战役与真实骰点。' },
  { id: 'haigui-tang', name: '海龟汤', shortName: '海龟汤', section: 'haigui-tang', area: 'games', category: '游戏与互动', configKey: 'haiguiTang', hasGlobalToggle: true, scopeKind: 'allowlist-chats', description: '内置 112 道推理谜题及管理员自定义出题。' },
  { id: 'group-game', name: '群游戏', shortName: '群游戏', section: 'groupGame', area: 'games', category: '游戏与互动', configKey: 'groupGame', hasGlobalToggle: true, scopeKind: 'allowlist-groups', description: '数字炸弹、谁是卧底、狼人杀多人互动（与实验页开关同步）。' },
  { id: 'daily-report', name: '每晚汇报', shortName: '汇报', category: '定时与社交', configKey: 'dailyReport', hasGlobalToggle: true, scopeKind: 'admin-only', description: '定时向管理员汇报用量、费用和主机状态。' },
  { id: 'moments', name: '每日动态', shortName: '动态', category: '定时与社交', configKey: 'dailyMoments', hasGlobalToggle: true, scopeKind: 'qzone', description: '按计划生成和发布空间动态。' },
  { id: 'group-digest', name: '群日报', shortName: '群日报', section: 'moments', category: '定时与社交', configKey: 'groupDigest', hasGlobalToggle: true, scopeKind: 'allowlist-groups', description: '按计划整理群聊并发送群日报到指定群。' },
  { id: 'reminders', name: '定时提醒', shortName: '提醒', category: '定时与社交', configKey: 'reminders', defaultEnabled: true, hasGlobalToggle: true, scopeKind: 'global', description: '派发已有提醒，保留持久化记录。' },
  { id: 'qzone-interactions', name: '动态互动', shortName: '互动', category: '定时与社交', configKey: 'qzoneInteractions', hasGlobalToggle: true, scopeKind: 'qzone', description: '巡检好友动态和评论回复。' },
  { id: 'proactive', name: '主动发言', shortName: '主动发言', section: 'chat', area: 'settings', category: '对话与记忆', configKey: 'proactive', hasGlobalToggle: true, scopeKind: 'global', description: '按聊天规则寻找主动发言机会。' },
  { id: 'private-proactive', name: '主动私信', shortName: '主动私信', section: 'chat', area: 'settings', category: '对话与记忆', configKey: 'privateProactive', hasGlobalToggle: true, scopeKind: 'private-only', description: '按白名单与冷却规则管理主动私信。' },
  { id: 'time-control', name: '时间控制', shortName: '时间控制', category: '对话与记忆', configKey: 'timeControl', hasGlobalToggle: true, scopeKind: 'global', description: '统一或按会话限制各会话的活跃时段。' },
  { id: 'persona-switch', name: '第二人设', shortName: '第二人设', section: 'persona-switch', area: 'settings', category: '对话与记忆', configKey: 'personaSwitch', hasGlobalToggle: true, scopeKind: 'global', description: '允许群聊点名临时切换到第二人设与模型。' },
  { id: 'cross-chat-recall', name: '跨对话回忆', shortName: '跨聊回忆', section: 'memory', area: 'settings', category: '对话与记忆', configKey: 'memory', nestedKey: 'crossChat', hasGlobalToggle: true, scopeKind: 'global', description: '按 QQ 号跨会话回忆说话者在其他窗口的对话片段。' },
  { id: 'bailian-rag', name: '百炼记忆增强', shortName: '百炼增强', section: 'bailian', area: 'settings', category: '对话与记忆', configKey: 'memory', nestedKey: 'bailian', hasGlobalToggle: true, scopeKind: 'global', description: '接入阿里云百炼语义向量与 GTE 重排提升回忆准确率。' }
].map(item => Object.freeze(item)));

const FEATURE_CATEGORIES = Object.freeze(['检索与媒体', '语音与生图', '游戏与互动', '定时与社交', '对话与记忆']);

const SCOPED_FEATURE_IDS = Object.freeze([
  'image-search',
  'resource-search',
  'novel-search',
  'pixiv',
  'pixiv-meitu',
  'bilibili',
  'douyin',
  'jm',
  'jm-rank-push',
  'group-digest',
  'group-game',
  'haigui-tang',
  'trpg'
]);

const FEATURE_SECTIONS = Object.freeze([
  'feature-center',
  ...new Set(FEATURE_CATALOG.filter(item => !item.area && !item.tab).map(item => item.section || item.id))
]);

export { FEATURE_CATALOG, FEATURE_CATEGORIES, FEATURE_SECTIONS, SCOPED_FEATURE_IDS };
