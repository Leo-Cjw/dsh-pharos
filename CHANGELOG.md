# Changelog

本文件记录 dsh-pharos 的版本变更。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## [0.9.0] — 2026-12-28

minor 版本：汇总 v0.8.0 之后合并的 8 个 PR（PR #99、#100、#101、#102、#103、#120、#121、#132）—— Webhook IP pinning/重试队列/长度截断、配置串行化与损坏保护、Host 全链路双语与可访问 Toast、收件箱分页与实时刷新、`hostNotify` 在场让位、Standard Webhooks 签名、默认配置优化、单源 `lib/client.js` 重构，以及第 3/4 轮共 18 项缺陷修复。

### 新增与体验升级

- **Webhook 安全与可靠性加固**（#73、#74、#77、#80，PR #99）：
  - DNS 预校验 IP pinning 防 DNS rebinding 并拦截组播/保留网段（`224.0.0.0/4`、`240.0.0.0/4`、`198.18.0.0/15`、`ff00::/8` 等）。
  - 重试遵循 `Retry-After` / Telegram `retry_after`、4xx 配置错立即失败免重试，引入指数退避 jitter 与钉钉 `msgUuid` 跨重试保持不变。
  - 每 Webhook FIFO 串行队列、全局并发上限（4）与 `dispose()` 取消在途重试。
  - 按渠道处理长度上限：企微 4096 字节 UTF-8、Telegram 4096 字符 HTML 安全截断、ntfy 标题字节上限、Discord 码点截断不切代理对。
- **配置存储串行化、损坏保护与真实送达语义**（#78、#79，PR #100）：
  - `lib/host/store.js` 为配置写入加 Promise 串行队列，消除并发 `PUT` 丢更新。
  - 区分 `ENOENT` 与损坏 JSON，自动另存 `.corrupt-<ts>` 备份并在用户显式确认前拦截自动覆盖（HTTP `409`）。
  - 区分「策略放行」与「真实渠道送达」：摘要与 `pharos_notify` 在无渠道或 Webhook 全部失败时返回 `delivered: false` 与原因，摘要保留未读不误标已读。
- **Host 全链路国际化、可访问 Toast 与收件箱状态**（#81–#85、#91–#95，PR #101）：
  - `noteFor`、工作流文案与离开摘要支持 `zh` / `en`（跟随 `language` 与 `auto`）。
  - 页内兜底 Toast 补齐 `role`/`aria-live`、键盘聚焦与 Enter/Space 跳转、聚焦暂停及显式关闭按钮。
  - 浏览器通知与 Toast 保留 `pharos_notify` 和离开摘要标题，摘要提供有效跳转目标。
  - 收件箱区分 `loading` / `ok` / `error` / `offline` / 空态，写操作失败可见并支持重试；`/trigger` 返回去重原因；健康卡双语化与 Slack/Discord 预设模板。
- **收件箱分页交互、`hostNotify` 在场让位与 Standard Webhooks 签名**（#86–#88、#96–#98，PR #102）：
  - `GET /pharos/api/inbox` 支持 `limit` / `offset` 分页，界面支持「加载更多」、单条标已读、点击跳转会话与 SSE 实时刷新（静默刷新防闪烁）。
  - 新增 `POST /pharos/api/presence` 浏览器可见/聚焦心跳，实现 `hostNotify` 在场让位与离场补位。
  - `generic` Webhook 在填写 `secret` 时附带 Standard Webhooks v1.0.0 标准头（`webhook-id` / `webhook-timestamp` / `webhook-signature`），跨重试复用 `webhook-id`。
  - SSE 广播增加背压断开与客户端集合上限；移除启动自动 `Notification.requestPermission()`。
- **默认配置优化**（PR #103）：默认 `subagentFilterMode: "done-only"`、`awayDigest: true`、`skipImManagedWebhooks: true`。

### 重构

- **单源 `lib/client.js` 与冗余清理**（PR #120）：移除重复的 `lib/settings-view.js` 与 `tools/sync-settings-view.mjs`，收归 `lib/client.js` 为浏览器端唯一源文件。

### 修复

- **第 3 轮 8 项缺陷**（#104–#111，PR #121）：补齐客户端 `log()`；修复设置页自动保存竞态、`writeLocalConfig` 密钥打码与 `pagehide`/卸载 flush；修复 `hostNotify` 在浏览器「可见未聚焦」时双侧跳过；修复 Slack/Discord/Telegram 模板预设回退；看门狗补齐 `approval/decided`、`tool/result`、`tool/end` 清除等待态；删除 Webhook 时自动清理/停用孤儿路由规则；补齐禁用/静默期子代理登记与 SSE 建连快照回放；端到端透传 `severity` 并清理英文态残留中文。
- **第 4 轮 10 项 P1 缺陷**（#122–#131，PR #132）：
  - 「撤销重置」：800ms 内撤销取消待发 `PUT` 并恢复本地快照（含 webhooks）；超过 800ms 通过新增 `POST /pharos/api/config/undo-reset` 从服务端内存快照恢复完整配置（含明文 `apiToken` 与 Webhook `secret`）；常规 `PUT` 未知 id 仍按既有契约丢弃掩码；后续编辑立即失效快照；失败分支不再误报成功或回写打码快照，并补齐 `saveSeq`/`saveEditSeq` 过期请求保护。
  - `store.dispose()` 保护排队写入（返回 `STORE_DISPOSED` / HTTP `503`），写入途中 `dispose()` 不将已落盘写入误报为 `503`。
  - Windows 原生通知：保持 `validNativeNotification` 拒绝空 `sessionId`，客户端发送层使用 `"non-navigable"` 占位并钳制 `sessionId`/`title`/`body` 长度（激活不跳会话）；JS 与 PS1 双端剥离 XML 1.0 非法控制字符、`U+FFFE`/`U+FFFF` 及未配对代理项（保留合法 emoji 与 `\t`/`\n`/`\r`）。
  - `language()` 改用 `||` 回退 `navigator.language`，避免空 `<html lang="">` 短路导致中文浏览器误落英文。
  - `apiToken` 切 `"set"` 不再 800ms 自动关框；`apiToken` 与 Webhook `secret` 聚焦期间推迟自动保存与草稿覆盖，失焦后保存；已存 Webhook secret 新增中英双语「清除 / Clear」按钮。
  - 本地 `ui-unread` / `ui-running` / `ui-pending` 边沿补齐跨标签去重（保留被抑制前台标签不占 key 语义）。
  - 修复旧版 `skipSubagents: false` 与 `doneHiddenOnly: false` 在磁盘加载、PUT 与客户端加载时的迁移。
  - `apply()` / `teardownAll()` 重置 `track` 追踪态与 `sseState = "closed"`。
  - `volume === 0` 时 `playChime()` 在 `new AudioCtx()` 前早退防 `RangeError` 与 `AudioContext` 泄漏，调度抛错时安全关闭 `ac`。
  - `package.json` `prepublishOnly` 恢复直调 `node test/smoke.mjs && node test/host.test.mjs && node test/windows-notifications.test.mjs`；更新 `CONTRIBUTING.md`、`docs/publish-npm.md` 与 `README.md` 过期口径。

### 验证

- 本地 3 套环境（`TZ=UTC`、`TZ=Asia/Shanghai`、`LANG=en_US.UTF-8`）：smoke v0.3 10 条通知 / M1 **599 项** + host **917 项** + windows-notifications 全部通过（Linux 按设计跳过 win32 专有 C#/PowerShell 检查）。
- **未验证**：未在真实 Windows 桌面端实测 WinRT Toast 弹窗与 COM 激活跳转；未用真实第三方机器人凭据做线上端到端发送。

## [0.8.0] — 2026-12-24

minor 版本：汇总 v0.7.0 之后合并的三批改动（PR #68、#69、#90）—— 通知收件箱与离开摘要、Slack/Discord 渠道与 SSRF 防护、`pharos_notify` Agent 主动通知工具、完整中英双语设置页与无障碍改进，以及 P0/高危 Webhook 安全可靠性修复。

### 新增

- **通知收件箱与离开摘要**（#65，PR #68）：
  - 新增 `lib/host/inbox.js` 内存态环形收件箱（上限 100 条，重启清空）及 `GET /pharos/api/inbox`、`POST /pharos/api/inbox/read`、`POST /pharos/api/inbox/digest`、`DELETE /pharos/api/inbox` 路由；写接口校验 `Content-Type: application/json` 与同源 `Origin`。
  - 新增 `awayDigest` 配置（默认关闭）：安静时段结束时自动汇总未读抑制记录并推送摘要。
  - 被抑制的摘要返回 `delivered: false` 与 `reason`，保留未读状态不误标已读。
- **Slack / Discord Webhook 与 SSRF 默认防护**（#66，PR #68）：
  - 新增 Slack（`mrkdwn` 转义 + 可选 Bearer 头）与 Discord（中和 `@everyone`/`@here`、禁用 `allowed_mentions`、截断至 ≤2000 字符）出站适配器。
  - 新增 `allowPrivateWebhookUrls`（默认 `false`）：默认拦截回环/私网地址并经 DNS 预校验阻断解析到私网的域名，恒拦云元数据与 link-local 地址；`fetch` 显式 `redirect: 'error'`；`sanitizeWebhookUrl` 脱敏失败缓冲中的 token。
- **`pharos_notify` Agent 主动通知工具**（#67，PR #68）：
  - 通过 `ctx.inject(['tools'])` 注册 `pharos_notify` 工具（`agentNotifyTool` 默认开启），支持 `message` / `title` / `level`，同会话 10s 冷却（被抑制的调用不消耗冷却）。
  - 卸载时自动注销工具；`agentNotifyTool: false` 时不注册。
- **设置页完整中英双语与无障碍改进**（#30、#31，PR #69）：
  - 设置页全部文案、动态 notice 与重置确认框接入 `STR.zh`/`STR.en` 结构化翻译与占位符插值；`language: 'auto'` 下 Webhook `{kindLabel}` 跟随系统 locale。
  - 表单控件补齐 `<label htmlFor>` 与可访问名称，移除重复 `aria-live`，尊重 `prefers-reduced-motion`。
- **测试与工程文档**（#23、#7、#37，PR #69）：
  - 补充 `frames.js` / `settings-view.js` 纯函数单测、真实 `node:http` 路由与错误码（400/403/404/405）测试及 React 渲染树 UI 断言。
  - 格式化 `windows-notifications.js` 与 `notification-activation.js`；补齐 `docs/contract-m1.md` 运行时事实引注与 `CONTRIBUTING.md`。

### 修复（P0 / 高危安全可靠性包，PR #90）

- **主开关 `enabled=false` 泄漏 Webhook**（#70）：`emitWebhooks` 开头增加 `if (!cfg || cfg.enabled !== true) return;`，确保主开关关闭时全渠道静默。
- **飞书自定义机器人加签算法错误**（#71）：改为官方规范 `HMAC-SHA256(key = timestamp + "\n" + secret, message = "")` Base64，钉钉加签保持不变。
- **Webhook 2xx 业务错误静默吞掉**（#72）：对 `wecom` / `dingtalk` / `feishu` / `telegram` 读取有上限的 2xx 响应体并严格校验成功字段（`errcode === 0` / `code === 0` / `StatusCode === 0` / `ok === true`，兼容字符串 `"0"`）；截断、空响应、HTML/非 JSON、缺字段及流读取错误均判失败；配置类错误（企微 `93000`、钉钉 `310000`、飞书 `19021`/`19024`、Telegram HTTP/业务 `400`/`401`/`403`/`404`）立即失败不重试。
- **失败响应整包 `res.text()` 内存放大**（#75）：改为 `readResponseTextBounded`（16KB 上限、精确边界 `buf.length > remaining` 避免误判 16384B、`reader.cancel()` 及时取消大流），非业务校验渠道 2xx 与 3xx 重定向路径取消无用 body。
- **失败记录 URL 脱敏遗漏**（#76）：`sanitizeWebhookUrl(rawUrl, channel)` 补齐飞书 `/open-apis/bot/v2/hook/***`、Bark `/***`、ntfy `/***` 脱敏；无法解析的非法 URL 返回固定值 `'invalid-url'`。

### 验证

- `npm test`：smoke v0.3 10 条通知 / M1 **494 项** + host **795 项** + Windows 原生通道套件，本地 `TZ=UTC`、`TZ=Asia/Shanghai`、`LANG=en_US.UTF-8` 全通过；`sync-settings-view.mjs` 幂等检查通过。
- **未验证**：真实飞书/企微/钉钉/Slack/Discord/Telegram 线上机器人端到端发送（无凭据）；真实 DSH 桌面端手工走查收件箱、双语设置页与 `pharos_notify`；`#73` DNS rebinding pin、`#74` 重试 `Retry-After` 与队列等剩余 issue 留在后续版本。

## [0.7.0] — 2026-12-22

minor 里程碑版：汇总 v0.6.5 之后落地的四批改动（PR #57、#58、#62、#63）—— DSH 0.3.0 适配、看门狗告警、工作区/关键词路由、macOS/Linux 原生通知、Bark/ntfy/Telegram Webhook、子代理分级过滤、IM 去重以及 17 项 UX 与工程债清理。

### DSH 0.3.0 适配

- `lib/host/stats.js` 的 `readProjectionSnapshot` 优先调用 `getProjections()`，缺失时回退 `snapshot()`（兼容 DSH 0.3.0 投影 API 演进）。
- `user-questions/request` 识别 CUA `intent.kind === 'approval'` 与 `timeout.id`，输出「限时审批」文案并使用 `timeout.id` 作为去重键。

### 新增

- **看门狗告警**（#59）：新增 `lib/host/watchdog.js`（只提醒、不终止任务，默认关闭），支持检测任务停滞（`stall`，等待审批/提问时自动暂停计时）、工具连续同参循环（`tool-loop`）、窗口内压缩循环（`compaction-loop`），按 `(session, subtype)` 冷却。客户端支持 `watchdog` 文案、中音警示音与琥珀色 Toast；设置页新增 Watchdog 配置卡（含 `compactionWindowMs`）。
- **工作区 / 关键词路由、全局事件开关与模板变量**（#60）：
  - 新增 `lib/host/workspace.js` 提取会话 `cwd` 并直读 `.git/HEAD`（支持 worktree `.git` 文件与 detached HEAD，零子进程）。
  - 新增 `lib/host/routing.js` 支持 `eventToggles` 全局每类事件开关与有序 `routingRules`（`cwdPattern` / `keyword` / `events` / `action` / `webhookIds`），覆盖 Host 与浏览器本地 `statusStore` 边沿及 `reAlert`。
  - Webhook 模板新增 `{cwd}` / `{branch}` / `{workspace}` 与 `watchdog` 优先级/标签；`generic` 载荷无条件剥离内部 `desktopSuppressed`，默认剔除 `cwd`/`branch`（仅模板引用或 `includeLocation: true` 时保留）。
- **macOS / Linux 主机原生通知 `hostNotify`**（#61）：新增 `lib/host/host-notify.js`，macOS 经 `osascript`（`argv` 传参防注入）、Linux 经 `notify-send`（`--` 分隔，探测桌面会话环境变量与 `PATH` 可执行性），遵守免打扰、子代理过滤与路由规则。`GET /pharos/api/config` 暴露 `hostNotifySupported` 与 `hostPlatform`。
- **子代理分级过滤**（#49）：`subagentFilterMode` 三档（`all` / `done-only` / `none`），与旧 `skipSubagents` 双向兼容。
- **IM 托管会话 Webhook 去重**（#50）：`skipImManagedWebhooks`（默认关闭）识别 `im/session/created`、`im/session/reset`、`source.kind === 'im'` 及 `ctx.im.sessions`，跳过 Webhook 外发但不影响本地桌面提醒。
- **新增 Webhook 渠道**（#51）：支持 Bark（iOS）、ntfy（纯文本正文 + RFC 2047 标题编码）、Telegram Bot（`chatId` + HTML 转义 + 自动拼接 `/bot<secret>/sendMessage`）。

### 修复与工程债清理

- **设置页 UX 与可靠性**（#3、#15、#16、#18、#20、#26–#29、#33）：
  - 顶栏新增保存态胶囊、PUT 失败提示与「重试保存」，初载窗口期改动重排 `scheduleSave`。
  - 「恢复默认」增加二次确认与「撤销重置」；`draftRows` 保留既有 `_key` 并展示事件摘要。
  - 新增通知权限状态与请求按钮、`workflow*` 标注「需重启 DSH 生效」、按平台门控 Windows 文案。
  - 新增 `GET /pharos/api/webhooks/failures` 并在设置页展示最近失败记录（`GET /webhooks` 仍保持返回数组）。
  - `usageTokensOf` 优先使用 `totalTokens` 并计入 `reasoningTokens`；异步 `ctx.inject(['webServer'])` 增加 `disposed` 竞态守卫；`quietHoursActive` 严格校验时间；通知正文去重；`nativeDeliveryChain` 增加结构性 `.catch` 兜底。
- **工程与契约债**（#6、#14、#17、#21、#24、#25、#36）：
  - `apply → teardown → apply` 引入每轮自增 `lifecycleGeneration` 与轮换 `workflowTagPrefix`（`clientId`），避免旧周期在途投递复活或旧 `DELETE` 误删新通知。
  - 基于 Web Locks + `localStorage`（`dshPharos.sseSeen`）实现跨标签 SSE 去重：延迟到确认本标签真正投递后再占位，避免默认 `hidden` 模式漏提醒；`withCrossTabLock` 区分锁失败与回调抛错，不重放有副作用的回调。
  - `tools/sync-settings-view.mjs` 导出纯函数 `renderClientWithSettingsView()` 并在 `test/smoke.mjs` 守护双向同步；补齐 `client.js` 顶层 `DEFAULT_CONFIG` 缺失的 `workflowEvents` / `workflowLog`，与 `store.DEFAULT_CONFIG` key 集合完全对齐。
  - `renderTemplate` 改为单趟正则替换，避免 `$` 转义与 `{note}` 二次展开。
  - 删除零引用死代码与 `agentContextOf` 恒假分支；兜底事件无归属时统一收敛（`agent/status idle` 与 `agent/turn-stopping` 静默，`agent/error` / `agent/request-error` 用递增 `dedupeKey`），同步 `docs/contract-m1.md`。
  - `README.md` 相对 `assets/` 与 `docs/` 链接改为 GitHub 绝对 URL；修正 v0.6.4 Windows 测试断言口径（193 行 → 84 项断言，其中 11 项仅在 Windows 执行）。

### 验证

- `npm test`：smoke v0.3 10 条通知 / M1 **460 项** + host **660 项** + Windows 原生通道套件，本地 `TZ=UTC` 与 `TZ=Asia/Shanghai` 通过；`sync-settings-view.mjs` 幂等检查通过。
- **未验证**：未在真实 DSH 0.3.0 桌面端 UI 手工验证新设置卡片、确认弹窗、权限申请、失败提示与多标签页去重；未在真实 macOS（`osascript`）与 Linux（`notify-send`）桌面环境做端到端弹窗测试；未连接真实 Bark / ntfy / Telegram / `dsh-im` 网关。

## [0.6.5] — 2026-12-21

patch 版：紧急修复 [#54](https://github.com/Leo-Cjw/dsh-pharos/issues/54)（插件会让 DSH 的图片 offload / 重试 / 压缩失效），并汇总 v0.6.4 之后适配 DSH v0.2.3 与新增的能力。

### 紧急修复

- **`agent/request-error` 误拦官方恢复链（#54）**：该钩子是 2 参 waterfall `(payload, next) → Promise<{kind:'retry'}|undefined>`（上游 `runtime-types.ts:390`）。旧实现用 3 参包装，`next` 落到 `meta` 位、实际为 `undefined`，返回 `undefined` 等于 veto 了后续监听，导致 `compaction-image-offload`（超出 `maxRequestImages` 时的图片 offload，`IMAGE_OFFLOAD_REQUIRED`）、`llm-retry`、`compaction-basic` 全部失效。
  - 现兼容 2/3 参取 `next`，先 `await next()` 并原样返回其结果。
  - 仅当结果不是 `{kind:'retry'}` 时才发 error / limit 通知与 Webhook，自动 offload、429 重试、自动压缩成功时不再误报。
  - `next()` 拒绝时错误原样向上传播，不吞。

### 修复与兼容

- 适配 DSH v0.2.3（#39–#43、#19、#22）：`uiSession.sessionStatus` 双轨绑定；`completionFailed` 与手动标未读守卫；`pharosRouteAuth` 仅对 `/trigger`、`/native-activation` 返回 `'anonymous'`；`origin:'side'` 归为 `root`；`pharosApiUrl()` 基于 `document.baseURI`，兼容 `--public-url` 前缀；修复 IPv6 `hostPortOf` 解析。
- 修复 `/trigger` 鉴权绕过与 Webhook 密钥串台（#9、#10）。
- 修复停止键双弹通知、fork 回合丢失完成提醒（#11、#12）。
- 新增 GitHub Actions 三平台 CI（Ubuntu / macOS / Windows，Node 22）。

### 新增

- **Host 侧「需要你」**（#38）：订阅 `approval/request`、`user-questions/request`，审批 / 提问 / 方案确认可进入 SSE 与 Webhook。
- **碎轮静默** `minTurnDurationMs`（#32，默认 0 关闭）：仅过滤过短的普通完成提醒，不抑制 error / interrupted / limit / needs-you。
- **DeepSeek 账号告警** `accountAlerts`（#47，默认开启，60 秒冷却）。
- **定时任务**（#48）：识别 `source.kind === 'schedule'`，通知带 `[定时任务]` 前缀；`scheduleBypassQuietHours`（默认关闭）可让定时任务穿透安静时段。
- 设置页适配官方 `settings.section.icon`，新增 `plugins.detail.section` 插件健康卡，接入 `useTheme` 并在卸载时清理样式与 toast（#44–#46）。

### 验证

- `npm test`：smoke M1 **423 项** + host **566 项** + Windows 原生通道套件，本地 UTC / Asia/Shanghai / America/Los_Angeles 通过；GitHub Actions 三平台通过。
- #54 的回归测试用真实 2 参 waterfall 调用，覆盖 retry 静默、未恢复照常通知、拒绝传播、3 参兼容。
- **未验证**：未在真实 DSH 0.3.0-rc.4 + `maxRequestImages: 10` 环境端到端复现与复验，仅有模拟 waterfall 的单测。

## [0.6.4] — 2026-10-13

minor 版：修 [issue #1](https://github.com/Leo-Cjw/dsh-pharos/issues/1) —— Windows 上真实事件只有提示音、没有系统通知（而 `POST /trigger` 测试却能弹）。含 Windows 原生通知通道与点击跳转的落地。

### 修复

- **Windows 真实事件无系统通知（issue #1 根因）**：旧实现把完整会话 ID 写进 Web Notification 的 `tag`：

  ```js
  new Notification(title, { body, tag: `dsh-pharos:${sessionId}:${kind}`, silent: true })
  ```

  Electron 在 Windows 会把 Chromium 生成的 `n#<origin>#<token>` 整串传给 WinRT `ToastNotification.Tag`，而该字段在 Creators Update 后有 **64 字符上限**。本机来源前缀 `n#dsh-app://app#` 占 16 字符，典型会话 ID 占 44 字符 → done 的 tag 长 **76**、error 77、attention 81、remote 78，**全部超限**，通知被系统静默丢弃。这解释了「手动触发（短 ID）能弹、真实事件（长 ID）不能弹」的表面矛盾。现改为不传 `tag`，由 Chromium 生成独立随机 token；去重仍在事件策略层生效。
  - 长度由本地 Node 计算，上限来自 Microsoft 文档；未读取到原生 HRESULT，判断依据是「实现链 + 长度计算 + 去 tag 前后实机对照」。
  - 另注：Electron 的 Web 通知委托**不实现**原生失败到 Web Notification `error` 的回传，故旧代码「没抛异常」不能作为显示成功的依据。

- `completionUnread` 完成信号不再绕过 `notifyDone`，与 running/SSE 共用完成时机、子代理过滤与节流 —— 防止绕过 off/hidden 策略或重复提醒。隐藏判断同时考虑 `document.visibilityState` 与 `hasFocus`。
- 接住 Web Notification 的异步 `error`：只补一次页内提示，不重复响铃；诊断区分「请求 / 显示回调 / 失败 / 静默」。设置页明确测试按钮**只验证页内提示与声音**，不能作为 Windows 通知验收依据。
- 设置保存后同步**当前窗口运行中**的通知配置 —— 修复自动聚焦开关已落盘、通知却仍用旧值的问题（原先需重启才生效）。
- 修正 host 测试的 Windows file URL 转换与根路径预期，使完整测试可在 Windows 运行。

### 新增：Windows 原生通知与点击跳转

- Windows Electron 在 host 支持时使用**隐藏的原生 Toast 助手**，以独立 AUMID `LeoCjw.DshPharos` 显示，并保持 COM 激活监听。当前用户仅注册 Pharos 自有 AUMID/CLSID、独立开始菜单快捷方式并缓存激活程序 —— **不修改共享注册表键、DSH 原快捷方式，也不注册新 URI 协议**。
- **点击跳转链路**：通知携带一次性随机票据 → 点击经本机 host/SSE 返回原始会话 ID → 调用 `uiWorkspace.openSession` 导航。COM 回调先核验存活票据与当前自动聚焦开关，再向经**名称/会话/启动时间**校验的宿主父进程按次移交前台权限，随后经固定 `dsh://open` 恢复窗口。关闭自动聚焦或票据过期则**不授权**，仅在后台切换会话；不修改系统前台锁、不向所有进程授权。断线重连补交，重复消费拒绝。
- **工作流容量**：Windows 保留当前客户端最近 **3 条**入口，每条随机短 tag，原始会话 ID 留在 host 映射；淘汰时删除本应用 Pharos 组指定历史并读回，删除失败则停止新发送。
- macOS 与普通浏览器继续使用原通道；无新 host 时保留 Web `requireInteraction` 兼容路径。
- 不支持「退出后冷启动恢复旧会话」。

### 验证

- `npm test` 现含三个套件：smoke **349 项** + host **352 项** + Windows 原生助手/安装/前台交接（**84 项断言**，其中 11 项仅在 Windows 执行），全部通过。
- 新增 Windows 模型按上述 ID 规则与 64 字符上限，模拟「构造成功但原生不显示」，校准短 ID 成功、旧长 tag 失败；覆盖 done/error/interrupted/limit/job/remote/workflow 与「需要你」都能收到 show。**该模型是源码契约回归，不替代 Windows 实机。**
- 反向检查：只把生产通知构造行改回旧 tag → smoke 出现 17 项失败；恢复后全套通过。
- 实机（Windows 本机，2026-10-10 ~ 10-13）：真实完成与 remote 均已验证；第 19 轮 C→A→B 三条通知连续点击，每次从 Sourcetree 自动恢复 DSH 并进入正确主/子会话，用户验收通过。

### 已知限制（不推广为通用结论）

- 未验证其他 Windows / Electron 版本或系统通知模式；本机注册表实验的完整恢复仍无法确认。
- `shown` 表示宿主显示回调、通知历史表示原生条目存在；**未保存系统横幅截图**，故不据此声称「用户实际看到横幅」或覆盖所有免打扰场景。
- 未逐类制造真实错误、审批、中断与工作流任务；它们走同一 deliver 通道且有自动化覆盖。
- 完整证据链与逐轮记录见 [Windows 验收记录](docs/issue-1-windows-notifications.md)。

## [0.6.3] — 2026-10-09

patch 版：修「点击系统通知只把 DSH 拉到前台、不跳到该会话页」。此前该能力从 v0.3 起就从未真正生效。

### ~~根因二：Electron 里 `Notification` 不是 Web API 对象~~（**该结论已被真机数据推翻，勿信**）

> **撤回说明**：本节结论**错误**，保留仅为记录教训。真机 `debug().deliverLog` 显示
> `hasOnclick: true, hasOn: false` —— 渲染进程的 `Notification` **没有** `on`/`show`，
> 即**标准 Web Notifications API**，`onclick` 是正确且唯一的写法。
> 渲染进程配置也印证：`contextIsolation: true` + `nodeIntegration: false` + `sandbox: true`
> （app.asar `lib/main.js` 的 webPreferences）。错因：我拿**主进程**（Node 侧）的用法
> `new Notification({…}).once("click").show()` 去推断**渲染进程**，两者是完全不同的类。
>
> `on("click")` / `show()` 的能力探测**保留在代码里**（无害，且宿主若换形态仍可用），
> 但它们**不是**本次修复的原因。真正原因是下节「根因一」。

### 排查过程中确认的一个附带缺陷：同一次完成弹两条通知

真机 `deliverLog` 实测两条 `done` 投递仅相差 ~118ms。原因：`completionUnread` 边沿那条路径
（`lib/client.js` 的 `tick()`）**直连 `notifyDone()`，绕过 `maybeNotifyDone()` 的
`minIntervalMs` 节流**，于是与 SSE done 帧各弹一次。已改为统一走 `maybeNotifyDone`，
双源共用会话级节流 + `lastDoneAt`，同一次完成只剩一条。

### 根因一：导航 API 语义用错

- **点击通知/页内 toast 现在会真正切到对应会话**。
  - 旧实现调 `sessions.binding(id)?.session.open()`，
    但 `session.open()` 不是「切换会话」，只是「首次打开该会话的事件流 + 拉历史尾页」
    （`doOpen()` → `new SessionEventStream(...)`）；而且 `binding(id)` = `scopes.get(id)?.binding`，
    `scopes` 仅在 `retain()` 时 materialize —— **未 retain 的后台会话返回 `undefined`**。
    两者叠加，导致点来自非当前会话的通知时必然空转；外面那层 `try {} catch {}` 把症状彻底掩盖了。
  - **改走 `uiWorkspace.openSession(id)`**（`replaceMain(target, signal, "reveal")`：
    retain mainView + `selection.set({sessionId})` + `layout.selectPanel(null)`），这才是宿主的
    正规导航入口，官方插件同款调用见 dsh-client-ui-chat。
  - 保留 `binding().session.open()` 作为**老宿主兜底**（行为退化为 v0.6.2，不会更差）。
  - **前置闸门对齐官方 `sessionLinkState`**（`dsh-client-ui-schedule/.../session-link.js`）：
    `workspaces.state==='error'` / `sessions.phase==='pending'` / `workspaces.phase==='pending'` /
    `archivedSessionIds` 命中 / **不在 `sessions.ids`** —— 任一命中即不跳。投影不可读（服务缺失）
    同样不跳：宁可漏跳，也不冒险跳进归档。成员判定刻意用 `ids` 而非 `byId` —— 官方注释写明
    byId 另含 live Client generation 的本地兜底行（byId ⊋ ids），宿主列表已丢弃的会话在
    byId 里仍可能有行。workflow 帧的 `sessionId` 是 runId，同样落在这里被拦下。
- **所有 kind 的系统通知都跳会话**。此前只有「需要你」跳，「回复完成/出错/上限」等点开只聚焦窗口
  ——与页内 toast（所有 kind 都跳）行为不一致。
- `uiWorkspace` / `workspaces` **不写进** `dsh.client.inject`（inject 是硬门，宿主缺包会直接 pending
  并触发 web boot 审计失败，notify-me 1.1.5 即因此哑火），改为点击时惰性解析，且
  **strict 优先 + 仅调用成功后回填缓存**。
  - ⚠️ 这里修正了 0.6.3 初版的一处错误推理：cordis `ctx.get` 的 `strict` **与 inject 声明无关**，
    只过滤提供方 fiber 是否 ACTIVE（`_getImpl`：`if (strict && impl.fiber.state !== 2) return`）。
    因此 `strict=false` 会把**已注册但尚未 ACTIVE** 的半初始化实例一起端上来；若在解析阶段就把它
    缓存住，此后每次点击都复用坏实例、抛错被吞 → **永久**退回兜底，正好废掉本次修复。
    服务在 apply/effect 里 provide、state 置 ACTIVE 在其之后的 `_updateState()`，二者之间存在窗口。
- **新增跳转判定轨迹 `debug().navLog` / `debug().navService`**。「点了通知没跳」是本功能**唯一无法自证成败**的失败模式 —— 失败即静默，用户看不到任何提示。本次排查中我们先后误判了三次（先怪 API 缺失、再怪自己插入的诊断代码、再怀疑 done 路径被单独限制），根源都是手里没有可观测数据。现在每次点击都会留痕：被哪条闸门拦住（`gate-blocked` + 具体原因：`not-in-sessions-ids` / `workspaces-phase-pending` / `archived` / `workspaces-service-missing` …）、走了哪条路径（`navigated` / `fallback-open` / `nav-threw`），外加 `navService` 里 `uiWorkspace` / `workspaces` 的可用性与两个投影的 phase。设置页 Debug 区与控制台 `window.__dshPharos.debug()` 均可直接读取。
  - 轨迹含 **`alreadyCurrent`** 标记。**真机结论：完成通知一直是好的** —— 用户在自己的会话里让 agent 干活，跑完触发「完成」通知，点它 → 正确导航到 `session-9b37f68e…` → 而那正是当前会话，界面当然不动；「需要你」「出错」能跳是因为它们来自**另一个**后台会话。此前轨迹里 `navigated` 与「界面无变化」无法区分，只能靠推理，在真机上为此绕了数轮弯路。现已一眼可辨。

### 测试

- mock 对齐真实运行时语义：`binding()` 只对已 retain 会话有值；`open()` 不是导航；
  **`ctx.get` 忠实还原 strict 只看 fiber ACTIVE**（上一版 mock 声明了 strict 却从不使用，
  把错误前提固化成了假象）。
- M1-G 组扩到 10 项：真路径 / 老宿主兜底正反两面 / runId 拦截 / 归档拦截 / phase 拦截 /
  state 拦截 / byId-ids 分歧 / done 也跳 / 晚激活 / 半初始化实例不被永久缓存 / workspaces 缺失不跳。
- 变异验证 8 处，每处都由对应断言抓住（见下）。其中「半初始化实例」用例最初**测不出缺陷** ——
  它改的是同一实例的方法，缓存下来的旧引用后来照样能用；改为让 cordis 语义下**新实例**接手
  才真正暴露问题。
- 变异验证 8 处全部被对应断言抓住：还原 v0.6.2 的 `openSession` / 还原 `kind === "attention"`
  限制 / 解析阶段即缓存 / 去掉惰性重取 / 读服务而非快照 / byId 取代 ids / 去掉 phase 闸门 /
  去掉 state 闸门 / 去掉归档闸门 / 去掉 binding 兜底。

## [0.6.2] — 2026-10-08

minor 版：重做设置页的「消息格式」与「保存」两处交互，并修一个导致设置页整页打不开的渲染崩溃。

### 新增

- **消息格式三档**（设置页 → 消息通知 → Webhook 行）：**简洁（默认）/ 详细 / 自定义**。
  - 简洁：标题 + 结论 + 统计摘要 + 时间（四行，信息密度最低）
  - 详细：耗时 / tokens / 缓存命中 / 速度**逐项成行**
  - 自定义：展开模板编辑区（即原来的高级模式），可自由排版
  - 档位按**模板内容全等**判定，不新增落盘字段；老配置的自定义模板自然落在「自定义」档。
- **自动保存**：移除底部「保存设置」按钮 —— 按钮在最底下，改完没滚到底就切走会以为
  没生效、配置白改。现在任何改动停止约 **0.8 秒后自动落盘**（连续输入合并为一次写入），
  底部只显示保存状态。host 离线时写入本地偏好层。
- Webhook 模板新增 `{kindLabel}`（kind 的中文标签）与 `{summary}`（统计摘要，无值时为空串，
  可整行隐藏）两个变量。

### 变更

- **Webhook 输出自动去重**：模板里已排了 `{summary}` 或各统计 token 时，`note` 里的统计括号
  会被自动剥掉；已排 `{title}` 时剥掉 `note` 里的会话名。避免同一信息在一条消息里出现两次。
- **渲染时自动补齐硬换行**：钉钉 markdown 的换行规则是「`\n` 前后各两个空格」
  （官方 FAQ 原文：「换行格式： \n 重要 \n前后两个空格」），单换行会被折叠成空格 ——
  裸行、`> ` 引用块逐行都无效，真机三轮才定位到。现由 `renderTemplate` 自动在相邻行
  之间补两尾随空格，**「写了独立一行」就等于「显示为独立一行」**，预设与用户自定义模板
  都不必知道这个隐晦约定。
- **空壳行清理**：模板变量无值时留下的「只剩图标/符号」的行会被移除（`⏱ `、`**`、`> ` 等），
  但 markdown 分段空行与 `---` 分隔线**保留**（它们是有效内容）；连续空行折叠成单个。

### 修复

- **设置页整页打不开**（真机 `slot entry crashed in 'settings.section'`，React #137）：
  视图的 `h()` 辅助函数无子节点时仍把 children 作为第三参传给 `createElement`，传的是**空数组**，
  而 React 判定「第三参存在 = 有 children」→ `input` 是 void 元素，直接抛
  「input is a void element tag and must neither have children」。此前所有 `input` 都走显式两参
  `createElement`，本次新增的模板预设 radio 是首个走 `h()` 的无子节点 `input`，故首次触发。
- **简洁档出现两行重复**（真机钉钉截图）：「完成」（`{kindLabel}`）与「任务完成」（`{note}`）
  语义重叠。简洁档不再排 `{kindLabel}`（`note` 本身已是结论）；该变量保留给自定义模板使用。
- **「自定义」档切不回去**：档位按内容全等判定，而点「自定义」那一刻内容仍等于某个预设 →
  立刻被判回该档 → 界面弹回，永远进不去。新增只记 UI 意图的 `customRows` 标记（不落盘），
  切回简洁/详细时清除。
- **「详细」与「自定义」看不出区别**：切到自定义时沿用当前模板当种子，从详细切过去就与详细
  逐字相同。改为填入**专属起手式**（字段更全、结构明显不同）；若用户本次会话里写过自定义模板，
  则优先恢复该草稿（切去预设看一眼再切回来不丢稿）。
- **apiToken 可能被静默清空**：令牌模式选「设置新 Token」但尚未输入时，载荷 `apiToken=""`
  会被 host 理解为**清除**。改为留空即保持原值（对齐字段一直以来的提示文案）。
- **旧预设模板不会自动升级**：模板是插件维护的，改了预设后老配置仍持有旧原文 ——
  既会被判成「自定义」（radio 显示错档），又继续按旧的折叠写法推送。现按**归一化比对**
  （去掉引用前缀、折叠空行）识别历代写法并自动升级；用户自己写的内容绝不改动。
  迁移只在内存发生后由初载**回写一次**（否则 host 落盘的仍是旧模板）。

### 测试

smoke M1 133 → **210**，host 241 → **317**。新增覆盖：模板预设三档与内容裁剪、
空壳行清理（含分隔线/空行豁免）、**硬换行自动补齐**（渲染结果里每个相邻行都必须有尾随两空格，
并含「去掉尾随空格必须被判缺」的非空自检）、旧预设的**归一化识别与自动升级**（历代写法
逐个验证 + 「用户自定义内容不得被改写」的反向断言）、**void 元素 children 契约**
（用模拟 React 语义的桩实跑 `client.js` 里真实的 `h()` 源码，含桩自检）、
自定义档可进可退与草稿还原的状态机、自动保存的入口完整性（**按花括号配平精确截函数体**，
不用字符窗口）与 debounce 合并语义。
另新增两层「测试自身失效」门禁：`client.js` 语法错误时必须显式报错退出，以及
`m1Ready` 为假时不得静默跳过整段 M1（此前会把「代码坏了」伪装成「全部通过」）。
预设常量与判定逻辑改为**整块提取源码后执行真实实现**，不再在测试里另抄副本
（抄本会与实现漂移，本轮实测踩到）。
所有新断言均经反向验证（破坏实现后对应断言必须失败：6 / 8 / 12 处命中）。

[0.6.2]: https://github.com/Leo-Cjw/dsh-pharos/compare/v0.6.1...v0.6.2

## [0.6.1] — 2026-10-07

patch 版：修三个真机暴露的缺陷（自动化测试全绿但真机不可用），并把「完成」提醒从二档扩为三档。

### 修复

- **Webhook 模板 `{time}` 返回 UTC**（实测钉钉收到「2026-10-07T13:01:33.217Z」，本地实为 21:01，
  东八区差 8 小时）。改为 `YYYY-MM-DD HH:mm:ss` **本地时间**；另新增 `{isoTime}` token 给
  确需 UTC 的场景（如与外部系统对时）。
- **设置页 Debug 区时间戳是 UTC**（同源问题）——改用 `getHours()/getMinutes()` 本地时间。
- **页内 toast 完全不显示**（v0.4 起潜伏）：`el.style = {...}` 在真实 DOM 中静默失败
  （`el.style` 是只读的 `CSSStyleDeclaration`），toast 被创建、append 但**毫无样式** →
  透明、无固定定位，表现为「点了测试按钮什么都没出现」。新增 `applyStyle()` 逐条
  `setProperty`。⚠️ 该缺陷使**通知权限被拒的用户**页内兜底通道也完全失效。
- **设置页「测试」按钮点了没反应**：`test()` 原复用真实投递链路，会被 `quietHours` /
  `doneHiddenOnly` 静默，且反馈走系统通知（不在页面上）。现 `deliver()` 支持 `bypass`：
  无视静默策略 + 强制页内 toast，并回显实际触发的 kind。

### 新增

- **「完成」提醒时机三档**（对齐竞品 VS Code `windowNotFocused` / Codex `unfocused` /
  ChatGPT `only while in background`）：`关闭` / `仅页面隐藏时提醒（默认）` / `始终提醒`。
  旧字段 `doneHiddenOnly` 保留并自动映射（`true`→hidden、`false`→always），老配置行为不变。
- 新增 webhook token `{isoTime}`；设置页补全模板变量与事件类型清单。

### 测试

smoke M1 124 → **133**（新增 M1-P 本地时间/无 `el.style` 赋值契约锁、M1-Q 三档与向后兼容
含后台对照组）、host 234 → **241**（新增 `{time}` 本地格式 7 条）。三处新改动均经反向验证。

[0.6.1]: https://github.com/Leo-Cjw/dsh-pharos/compare/v0.6.0...v0.6.1

## [0.6.0] — 2026-10-06

工作流提醒（M2.5 里程碑）。经 5 轮方案评审（draft-3 → draft-7）共 29 条修订 / 19 条风险，
实施期又抓出并修复 3 个「方案写了但门禁没覆盖」的缺陷。

### 新增

- **工作流提醒**（`workflowEvents`，**默认关闭**）：订阅 `workflow/phase` · `agent-start` · `agent-end`，
  在多 agent 工作流进入新阶段、子 agent 启动/结束时弹系统通知（标题统一「工作流进展」，
  正文带工作流名）。开启需重启 DSH（订阅在插件加载时建立），关闭即时生效。
- **工作流日志**（`workflowLog`，**默认关闭**，与上一项**互相独立**）：订阅高频的 `workflow/log`，
  5s/run 限流采样后进 `debug().recentFrames` 环形队列，**不弹通知、不外发 webhook**。
- **Webhook 模板** 新增 `{cache}`（缓存命中率 ×100 取整）与 `{tps}`（1 位小数）两个 token，
  语义与既有 token 一致：有值才填、无值空串。
- `debug().recentFrames` 环形队列（20 条）：记录**所有** SSE 帧，入队点早于
  enabled/quietHours/kind 三道早退 —— 「提醒没来」这类最该排查的场景也能看到帧。
- 文档：`docs/sop-workflow-events.md`（效果与排查 SOP）、
  `docs/sop-verify-workflow-prompt.md`（验证用多 agent 工作流 prompt）、
  `docs/workflow-log-analyzer.js`（控制台分析器）、`docs/m2.5-plan.md`（完整方案与评审记录）。

### 修复

- **`skipSubagents` 对「本地 done 路径」无效**（v0.3 起存在的既有缺口，多 agent 场景首次暴露）：
  该判定原先只在 SSE 路径生效，而由 `uiSession` 边沿驱动的本地 done 路径无判定，
  导致子代理完成通知混进「任务已完成」。现由 host 在 `agent-start` 帧捎带 `childId`、
  浏览器半登记后据此过滤。
- **工作流阶段名显示裸 id**：`onSseFrame` 现在把 `frame.sessionTitle` 透传给
  `notificationFor`，复用已有字段而非新增 `title`。
- `client.js` 内嵌版本号长期与 `package.json` 不同步（徽章可能显示错版本）——现四处统一。

### 决策：`hostNotify` 不实现

`hostNotify`（v0.4 起预留）需要 `child_process` 调起 `osascript` 发 macOS 原生通知，
但本插件向 awesome-dsh-plugin 投稿的评审清单明确要求「**无 install 脚本 / 无 child_process·eval·vm**」。
二者直接冲突，故**确认不实现**，配置项保留仅为向后兼容（读得到、不生效）。
跨设备接收请用 Webhook（企微/飞书/钉钉/通用）。

### 已知限制

- 「跳过子代理事件」对**工作流帧本身**无效（`agentType` 恒为 `root`，否则默认开关会吞掉整组）；
  子代理会话自己的完成通知会被正确过滤。
- 该过滤判据覆盖 workflow 子 agent 与普通 subagent 委派（v0.6.1 起两类都覆盖）。
- 点击工作流通知只聚焦窗口，不跳转会话。
- 同名阶段 3 秒内去重；工作流提醒复用默认提示音型。
- 实时提醒依赖 DSH 页面保持打开（与其它提醒类型一致）。

[0.6.0]: https://github.com/Leo-Cjw/dsh-pharos/releases/tag/v0.6.0
