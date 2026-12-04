# 以图搜图：SerpApi（Google Lens）、Yandex、trace.moe、AnimeTrace

## 功能与实际限制

这是宿主内置功能，默认关闭，配置入口为 **功能 → 以图搜图**。明确搜图指令直接由程序处理，不调用聊天模型。

- **SerpApi（Google Lens）** 与 **Yandex**：用于综合图片来源与相似网页检索，经受鉴权的搜图中转执行。
- **trace.moe**：用于定位动画原片截图的番名、集数、精确时间段与匹配帧预览，经搜图中转执行。
- **AnimeTrace（2.0）**：用于识别动画、Galgame 与二次元游戏中的正面角色及出处作品（附带 AI 生成图检测），**由宿主直接请求 `https://api.animetrace.com`**，不依赖东京中转，默认动态拉取 `/v1/model/list`（2.0 默认模型 `animetrace-yuri-4.2`）。

原浏览器无头版 Google Lens 因持续触发人机验证已移除；历史配置中的 `platforms.google` 与 `defaultPlatform: "google"` 会在启动读取时自动平滑清理并映射，不影响升级。

中转可以与宿主同机运行，也可以放在另一台服务器；当前杭州 → 东京只是现有部署方式。**只使用 SerpApi 时，国内服务器能连通 `serpapi.com` 即可将中转部署在国内，无需国外服务器或 SSH 隧道。**图片会交给实际查询的外部平台处理，受对应平台的数据政策约束。本功能不把图片存入任务历史，不建立公共图床，也不把 QQ 图片网址作为公开搜索地址。

**有东京出口不等于免验证码。** Yandex 连续查询后仍可能要求验证码；AnimeTrace 公共接口存在共享池与每小时限流；页面改版、出口限制、验证码、无匹配和超时均可能影响结果。程序不会代解验证码或无限重试。

SerpApi 是可选的第三方 API，需要单独的账户与 Key，按其账户额度计量；默认关闭，不会自动产生查询。每张图片先查完全匹配；没有帖子结果或查询失败时再查相似图片；两者都为空时补查一次 Google Lens 自动裁剪，最多使用三次 Lens 查询。中转令牌用于宿主访问中转，和 SerpApi Key 不同，即使同机部署也必须配置。

## QQ 用法

- 回复本会话已记录的图片发送 **找鸡**：只查询 SerpApi，返回一条普通文字来源线索，列出平台、匹配类型、页面标题、链接账号和来源网址；不发送合并转发卡片。
- 回复图片发送 **找番剧**（或同一条消息附带图片发 **找番剧**；同义别名：`搜图 番剧`、`搜图 动画`、`搜图 trace`、`搜图 gal`、`搜图 角色`）：并行查询已开启的 **trace.moe**（定位原片集数/时间段/预览帧）与 **AnimeTrace**（识别番剧/Galgame 角色与作品）。当 `trace.moe` 命中且开启附图时，会将 AnimeTrace 角色结果一并放进同一张合并转发卡片；若仅 AnimeTrace 命中则直接发送普通文字。
- 回复图片发送 **搜图**，或同一条消息发送 **搜图** 和一张图片：只查询 SerpApi，沿用原有的结果列表；开启“返回匹配图片”时发送合并转发卡片。
- **搜图 SerpApi** / **搜图 谷歌API** / **搜图 Google** / **搜图 谷歌**：均映射到 SerpApi Google Lens。
- **搜图 Yandex**：只查询 Yandex。
- **搜图 trace.moe**：仅查询 trace.moe。
- **搜图 AnimeTrace**：仅查询 AnimeTrace（宿主直连）。
- **搜图 全部**：查询全部已开启的平台。

每次处理第一张图片，支持不超过 8MB 的 PNG、JPEG、GIF、WebP。SerpApi 上传限制为 500 KB、AnimeTrace 上传限制为 4 MB（且不直接接受 GIF）；必要时程序会自动转为 JPEG 压缩后上传，动画 GIF 取首帧。暂不支持从任意聊天读取被引用的图片：引用必须已记录在当前会话，避免跨群或跨私聊读取。

“找鸡”和不带平台参数的“搜图”固定查询 SerpApi，失败或无结果时不会自动请求其他平台，避免额外消耗额度。SerpApi 默认关闭；配置 Key 后仍需在网页中单独启用。

来源网页不等于原创作者或最早发布者。“找鸡”会检查前八条候选并优先展示社交平台帖子；具体帖子或资料页能从链接提取账号时，“名字”默认填账号名（不带 @），并不代表真实姓名或原创作者。商品标题只作为页面标题，不当作人物名字；链接里的账号可能是转载者。自动裁剪只产生相似图片线索，不能据此确认身份，所以不提取账号。trace.moe 的最低相似度默认 0.90，低于门槛只提示无可靠结果；不同片源有片头、剪辑和时间差，时间段仅对应返回的匹配片源。同一动画同一集的多片源候选去重。

### trace 截图匹配、成人条目与 AnimeTrace 角色识别

trace 查询同时搜索原图和自动去黑边图（`cutBorders=2`），由平台合并候选，再按相似度从高到低去重、取设置数量。带左右黑边的截图只搜索原图可能命中颜色相近的其他动画；相似度仍是候选线索，请对照匹配帧确认。检测到黑边时会消耗两份 trace 搜索额度，否则一份，见 [trace 官方 API 文档](https://soruly.github.io/trace.moe-api/#/docs?id=cut-black-borders)。

机器人直接调用 API，不依赖网页的 NSFW 显示开关，也不按 AniList 的 `isAdult` 删除匹配：成人条目和普通条目使用同样的相似度门槛及排序，保留标题、集数、时间段和匹配帧，并标注 `NSFW（成人条目）`。这不会增加 trace 本身尚未收录的片源。没有动画元数据但 ID 有效时保留 AniList 链接，避免因为标题缺失丢掉候选。

AnimeTrace 依赖画面中**正向、清晰的角色脸部**进行多人物检测与角色/作品匹配（空镜、背影、遮挡脸部无法识别），默认结果多为日文作品名与角色名；低置信候选会标注 `（置信度较低）`，疑似 AI 绘图会给出提示。

## 部署位置与分工

```text
国内同机：QQ → 宿主（权限、去重、安全下载、任务记录、AnimeTrace 直连、QQ回复）
                 → 本机 127.0.0.1:3220 搜图中转 → SerpApi / Yandex / trace.moe → 结构化结果

现有两地：QQ → 杭州宿主（直连 AnimeTrace）→ 杭州本机 SSH 隧道端口
                 → 东京 127.0.0.1:3220 搜图中转 → SerpApi / Yandex / trace.moe
```

中转是独立 Node 进程，不加载宿主配置、QQ、记忆或模型。默认仅监听 `127.0.0.1:3220`，所有接口（含健康检查）需要令牌。同机部署时宿主直接连接本机端口，不需要 SSH 隧道或开放 3220 公网端口。宿主源码、运行目录和数据目录保持原有部署方式，不使用插件同步脚本更新宿主。

## 国内服务器同机使用 SerpApi

在运行宿主的国内 Linux 服务器上，以普通服务用户从源码目录执行 `bash deploy-image-search-relay.sh` 安装中转。按需执行 `sudo loginctl enable-linger "$(whoami)"`，保证退出登录后用户服务继续运行。编辑 `~/.config/qq-image-search-relay/env`（权限保持 0600），添加自己的 `IMAGE_SEARCH_SERPAPI_API_KEY=...`，再执行 `systemctl --user restart qq-image-search-relay.service`。在控制台填本机中转地址 `http://127.0.0.1:3220` 与该环境文件中的 `IMAGE_SEARCH_RELAY_TOKEN`，测试连接并启用 SerpApi 平台。宿主更新仍使用原有 `deploy.sh`，不要用中转安装器替代宿主部署。

## 一、可选：在东京安装中转

以下由普通用户（例如 ubuntu）执行，不要用 root 运行安装脚本。需要 git、curl、tar、xz、sha256sum 和可用的 systemd 用户会话。若本机没有 Node ≥22.19，安装脚本会从 Node 官方下载独立运行时并校验 SHA256，不替换系统 Node。

```bash
git clone https://github.com/hjklggfh/qq-agent-plus.git ~/qq-image-search-relay
cd ~/qq-image-search-relay
bash deploy-image-search-relay.sh
sudo loginctl enable-linger "$(whoami)"
```

这个命令安装搜图中转，不再需要安装 Chrome 或配置浏览器沙箱。安装目录不要包含空格和特殊字符。安装脚本保留已有令牌，重新运行不会清空配置。

### 中转状态和配置（国内同机、东京通用）

```bash
systemctl --user status qq-image-search-relay.service
journalctl --user -u qq-image-search-relay.service -n 50 --no-pager
```

配置文件：`~/.config/qq-image-search-relay/env`（权限 0600）。包含 `IMAGE_SEARCH_RELAY_TOKEN` 和可选 `IMAGE_SEARCH_SERPAPI_API_KEY`。可以设置 `IMAGE_SEARCH_RELAY_PORT` 更改监听端口，默认 3220。修改后重启中转服务。

要启用 SerpApi，在中转所在服务器的服务用户环境文件中另起一行设置 `IMAGE_SEARCH_SERPAPI_API_KEY=你的Key`，保持文件权限 0600，然后执行 `systemctl --user restart qq-image-search-relay.service`。不要把 Key 写进 Git、QQ 消息、宿主网页或中转令牌字段。重新运行中转安装器会保留环境文件内的 Key。控制台的中转健康检查只返回“是否已配置”，不会返回 Key。

## 二、可选：建立杭州到东京的 SSH 隧道

仅中转部署在东京等另一台服务器时需要本节；国内同机方案直接连接 `127.0.0.1:3220`，跳过 SSH 隧道。

```bash
ssh -NT -o BatchMode=yes -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -L 127.0.0.1:3220:127.0.0.1:3220 image-search-tokyo
```

正式使用可配置用户服务 `~/.config/systemd/user/qq-image-search-tunnel.service` 并启用 `systemctl --user enable --now qq-image-search-tunnel.service`。

## 三、更新宿主并填写控制台

按现有流程从 GitHub main 拉取并运行原宿主 `deploy.sh`，保持原有源码、安装目录和数据目录参数。**无论中转部署在国内还是东京，中转使用独立安装器，宿主继续使用原部署流程，两者不要混用。**

打开 **设置 → 以图搜图**：

1. 中转地址填 `http://127.0.0.1:3220`。
2. 从中转所在服务器的配置文件读取中转令牌，填入密码框保存；留空保留原值，勾选清除才删除。
3. 点击“测试已保存的中转连接”。检查 SerpApi 是否已配置；连通正常不代表平台当前一定返回结果。
4. 在中转服务器配置 Key 后，开启 SerpApi 平台开关；“找鸡”和“搜图”将使用它。开启 `trace.moe` 和 `AnimeTrace` 后，“找番剧”将并行调用两者。
5. 填入允许搜图的群号。**空群白名单表示全部群禁止**；还需满足宿主聊天白名单。私聊默认禁止，开启后仍受宿主私聊白名单约束。
6. 保存并启用后，在测试群发送图片和“搜图”或“找番剧”。

需要图片时，勾选“返回匹配图片及来源链接”。结果以合并转发卡片发送，每条对应来源链接和图片；优先下载平台提供的匹配图原文件，失败时尝试缩略图并标注。trace.moe 返回动画匹配帧预览；仅 AnimeTrace 命中时不组装无图合并转发，直接发送普通文字。

每次最多尝试前 N 条结果附图（“搜图”最多附图，默认6张，可设1—9），图片串行下载，总计最多8MB，附图阶段最多35秒。下载失败、过大、防盗链或超过数量上限，仍返回来源链接和原因。本次发送若未确认，不再自动补发文字或重试卡片。

匹配图片由中转下载，宿主通过同机端口或 SSH 隧道取回。中转只接受搜索时生成的五分钟短期图片凭证，不能提交任意下载地址；下载及每次重定向均检查公网地址并固定已校验的IP，不沿用宿主的内网图片例外。图片及凭证不写入任务历史。

每个平台默认超时45秒（可设10—90），默认最多3条结果（1—10），同会话冷却15秒。宿主及中转各限一个并发任务；忙碌时明确拒绝，不积压大型图片队列。“搜图 全部”可能耗时数个平台的时间。

## 历史、错误和停用

任务历史位于宿主独立数据目录的 `image-search/history.json`，最多50项，保存会话、时间、状态、平台和结果数量，不保存图片、令牌、完整查询页面或原图地址。

- **验证码/访问限制**：换其他平台或稍后手动重试；不要密集点击或配置无限重试。
- **SerpApi 不可用**：检查中转所在服务器到 SerpApi 的网络、环境文件中的 Key、账户额度及健康检查状态。
- **AnimeTrace 限流或无结果**：公共池或每小时额度用尽时稍后再试；无正脸角色图无法识别。
- **动画无可靠结果**：可能不是动画原片截图、裁剪过重、数据库无收录或相似度不足；此时可优先看同次“找番剧”返回的 AnimeTrace 角色识别结果。
- **引用未找到**：请直接发送图片与指令，或引用当前会话已入库的图片。
- **中转连接失败**：检查本机端口、中转用户服务、令牌和 SSH 隧道。

## 开发验证

```bash
node --test --test-isolation=none --test-concurrency=1 test/image-search.test.mjs test/image-search-ingest.test.mjs test/image-search-ui.test.mjs
npm run lint
node src/ops.js scan --strict
node src/ops.js scan plugins --strict
```
