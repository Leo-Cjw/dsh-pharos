// dsh-pharos — settings view (browser half · M1).
//
// 本文件是「设置 → 消息通知」顶级分区的独立视图模块（scope: pharos-notifications）。
//
// ============================================================================
// ① React 获取方式冲刺定案（契约 docs/contract-m1.md §7.1，2026-09-30 源码级核实）
// ============================================================================
// 结论：(a) require('react') ——浏览器 bundle 的模块表内直接可用，**采用此方案**。
//       (b) runner 全局 React ——只对「动态包」（harness 路径）以闭包符号注入，
//           对标准 bundle（dshmarket / dsh-pharos 这类 __ModuleLoader__ 包）不成立，
//           故不作为取法；(c) 纯 DOM / register 收非 React 产物 ——不需要：槽合约
//           要求 React 组件（见下），(a) 已满足，无需降级。设置页**不降级 M1.5**。
//
// 证据（全部在目标运行时 0.2.0-rc.2 源码）：
//   - dshmarket/client/client.js:29   `let react = require("react");`
//     —— 已安装到 desktop profile 的 dshmarket 在其 __ModuleLoader__ factory 顶部
//        经模块表取 react，全包用 react.createElement 建视图（:14605/:14618/:14632）；
//        :14588-14590 注释原文 "this package's bundle resolves react through the
//        host's module table, so an element returned here mounts anywhere in that tree"。
//   - dsh-cordis-client-runner/lib/client.js:29   `let react = require("react");`
//     —— runner 自身同样经模块表取 react，并把它作为闭包符号传给动态包（:171）；
//        :55 动态包重定向文案 "React arrives as the `React` closure symbol"
//        ——注意这仅适用于动态包路径，标准 bundle 仍走 require("react")。
//   - dsh-client-ui-settings-plugins/lib/client.js:7-9
//     —— 官方设置页外壳 require("react") + require("react/jsx-runtime")。
//   - dsh-client-ui-settings-general/lib/client.js:338
//     —— 设置外壳用 renderSlot("settings.section", { close }, { only: active })
//        渲染本插件所注册槽位的分区组件（React 组件）。原引用的
//        renderSlot("settings.plugins.tab", {}, {only:id})
//        （settings-plugins/lib/client.js:68/:124）是标签页形态的渲染方，
//        槽位已于 2026-10-05 迁移，见文件头 ②。
//   - @deepseek-ai/dsh-client-modules/lib/client.js:697-706
//     —— 模块表 require(spec) 解析链：seed word（staticModules，含 react）→ 已
//        物化模块 → 已注册 factory；:548 this.seed = new Map(Object.entries(staticModules))。
//   - dsh-client-ui-slots/lib/index.js:163-243
//     —— slots.register(options, component) 槽合约：list 槽必须带 options.id
//        （:182 "list slot ... requires options.id"）；component 存于 entry 交渲染
//        机制以 React 组件方式渲染（hooks 可用，settings-plugins 的
//        PluginsSettingsSection 即用 useState/useEffect/useId/useRef）；
//        label 可为字符串或 thunk（resolveSlotLabel :27-29）。
//   - docs/research/notify-me-analysis.md:156 —— 第三方惯例同款：
//        "react 从 shell 模块表 require('react') 拿"。
//
// 取法实现：getReact()（本文件内）——模块表 require("react") 优先，window.React /
// globalThis.React 兜底；均不可用则抛带契约引用的错误（此时设置页降级为不可用，
// 通知核心不受影响）。require 只在函数体内延迟调用，保证本文件零执行副作用。
//
// ============================================================================
// ② 槽位挂载契约（pharos-client 接线用）
// ============================================================================
//   export mountSettingsSection(ctx, { configApi })
//     - ctx.get('slots', false) 惰性取 slots 服务（slots/uiSession/sessions 均已
//       声明在插件 inject 里——cordis 上下文代理对未声明的直接属性读
//       （ctx.slots / ctx.uiSession）会抛 "cannot get property X without inject"，
//       见 lib/client.js 导出注释；v0.3 只走 ctx.get 是没炸的原因）。
//     - slots.inject('settings.section', () =>
//         slots.register({ name:'settings.section', id:'pharos-notifications',
//                          order:30, label:'消息通知' }, PharosSettingsView))
//       （异步于声明期注册，照 dshmarket client/client.js / dsh-better-sidebar）
//
//   —— 为什么是 settings.section（0.2.0-rc.2 运行时源码核实，2026-10-05）——
//   M1 曾判定「settings.section 不存在」，据此选了 settings.plugins.tab。该判定
//   有误：当时查的是 @deepseek-ai/dsh-client-ui-settings（该包只提供底座与配置
//   表单），而槽位声明方是 @deepseek-ai/dsh-client-ui-settings-general：
//     - 声明  settings-general/lib/client.js:1137-1140
//             "settings.section": { kind: "list", scope: "root" }
//     - 导航  settings-general/lib/client.js:1017-1040
//             slots.entries("settings.section") → sort(order) → 左侧导航行
//     - 渲染  settings-general/lib/client.js:338
//             renderSlot("settings.section", { close }, { only: active })
//   → 本地 0.2.0-rc.2 上该槽一直可用。分区 ownerProps 会带 { close }，而本视图
//     签名不收 props，故无影响。
//
//   层级选择依据：settings.section = 功能/产品域设置（账号 · 通用 · 模型 · Agent
//   预设 · 插件市场 · 侧边卡片）；plugins.* = 插件管理域。本页配置的是通知行为
//   （音效 · 免打扰 · 过滤 · 推送渠道），属前者 —— 故不再占用「内置插件」分区的
//   settings.plugins.tab（该分区官方定位是「设置里只保留只读的插件列表」）。
//   同域先例：dsh-better-sidebar（第三方功能型插件，order 100）只用 settings.section。
//   dshmarket 之所以多占座位，是因为它的配置卡内容是「包自身运维」（版本 · 更新
//   通道 · 下载区域 · 卸载），那属于 plugins.bundle.config 的语义域；pharos 没有
//   这类内容，故不注册第二个座位。
//
//   自绘标题：顶级分区的壳不画标题（对照官方 PluginsSettingsSection 自绘 <h2>），
//   而标签页里标题由分区壳 + 标签标签提供 —— 所以本视图自己渲染 .pharos-title
//   （16px / weight 500 / line-height 24，对齐 ui-settings-models 的 .title 与
//   dshmarket 的 .title）。
//
//   order 取 30：本机实测既有分区为 general 0 / models 10 / plugins(内置插件) 15 /
//   agent-presets 20 / market(插件市场) 40 / better-sidebar(侧边卡片) 100 ——
//   20 与 40 之间为空窗。（原 settings.plugins.tab 用 order 60，与 dshmarket 同位，
//   而 slots 排序是 Array.sort(order)，同值退化为注册先后、契约未规定 tie-break。）
//
//   —— 图标（2026-10-05 起）——
//   两处，均已落地：
//   ① 插件卡片 / 组件行 / 组合包详情页：宿主读 `package.json` 的 `icon` 字段
//      （同机 dsh-better-sidebar / dsh-context / dsh-client-ui-skill-explorer 均如此），
//      以 `<img>` 渲染，CARD_ARTWORK_SIZE 36 / ROW_ARTWORK_SIZE 30，
//      `object-fit: contain` 不裁切 → 根目录 `icon.svg` 即我们的标记（彩色）。
//   ② 设置导航那一行：`settings.section` 只有 id/order/label，**没有 icon 字段**，
//      外壳的 navIcon(id) 只认 account/models/agent-presets/plugins，其余 fallback
//      齿轮 → 由本文件的 installSettingsNavIcon() 按标签文本认领该行并换节点。
//   形状语言必须与宿主一致：ui-primitives 的 artwork 统一是 16 网格 + fill:none +
//   stroke:currentColor + ICON_MEDIUM_STROKE 1.3 + round cap/join。故标记也按 16
//   网格描边绘制，灯头实心（16px 下描边圆心孔会塌成亚像素）。不画光束：发丝细条在
//   16px 下会糊成脏点。图标尺寸已用栅格化数值验证（/tmp/raster*.mjs 的做法）。
//   两处形状必须一致，唯一真源是 icon.svg，PHAROS_MARK_* 是其副本，由 smoke.mjs 断言。
//     - 返回清理函数（dispose inject effect + register disposer）；在宿主卸载时调用。
//     - configApi：浏览器半的既有全局 API（v0.3 window.__dshPharos →
//       { config, setConfig, resetConfig, test(kind), debug }），测试按钮与
//       debug 刷新用它；不传则回退 window.__dshPharos，再没有则测试仅记 debug。
//   viewFactory = PharosSettingsView：React 函数组件（React.createElement 手写，
//   无 JSX），经 renderSlot 渲染，hooks（useState/useEffect）可用。
//
// ============================================================================
// ③ 数据流与安全（与 pharos-host 契约 docs/contract-m1.md §3/§4 对齐）
// ============================================================================
//   - GET  /pharos/api/config   载入（服务端合并 DEFAULT_CONFIG；secret 打码 "***"）
//   - PUT  /pharos/api/config   保存（完整配置深合并；响应为打码视图，直接回填）
//   - GET  /pharos/api/webhooks 载入 webhook 行（secret 打码）
//   - POST /pharos/api/trigger  remote 测试兜底（configApi.test 不可用时）
//   - 全为同源 fetch；host 不可达（离线/未挂载）→ 顶部横幅"主机半未激活"，
//     回退 localStorage(dshPharos.config) 偏好层（仅本地生效，webhook 需 host）。
//   - 打码语义（host 侧必须实现，见报告）：GET 返回的 apiToken/webhook.secret 为
//     "***"；PUT 载荷里值为 "***" → host 保留原值（不覆盖），"" → 清除，其它 → 设置。
//
// ============================================================================
// ④ 内联/加载约束（pharos-client 任务 3 内联进 lib/client.js 时）
// ============================================================================
//   - 纯 factory 片段：无 import/export/JSX；顶层只定义常量与函数，绝不执行
//     DOM/fetch/网络（唯一"副作用"是文件尾部的导出赋值，幂等无害）。
//   - 内联进 client.js 的 __ModuleLoader__.load factory 后，`require` 即模块表
//     require（见①），getReact() 直接命中 react。
//   - 文件尾部 export Tail 向内联场景安全：只向 module.exports **追加**属性；
//     client.js 末尾会整体重绑 module.exports，故不影响其 {name, inject, apply}。
//   - 自检（/tmp/settings-view-check.mjs）以 vm 方式读取本文件文本 + stub
//     require/module/window/document/fetch 运行，与 smoke.mjs 手法一致。
// ============================================================================

(function (globalScope) {
	"use strict";

	// ---- 槽位与常量（契约 §4 / §7.3）----
	// 槽位：顶级设置分区。原为「内置插件」分区内的 settings.plugins.tab，迁移依据见文件头 ②。
	var SLOT_NAME = "settings.section";
	var SLOT_ICON_NAME = "settings.section.icon";
	var SLOT_PLUGIN_DETAIL = "plugins.detail.section";
	var SLOT_ID = "pharos-notifications";
	var SLOT_HEALTH_ID = "dsh-pharos-health";
	var SLOT_HEALTH_ORDER = 50;
	var SLOT_ORDER = 30;
	var SLOT_LABEL = "消息通知";
	var SLOT_LABEL_EN = "Notifications";

	// Issue #30: 设置页中英双语字典（zh / en key 集合须完全一致，smoke.mjs 有断言锁）。
	var STR = {
		zh: {
			navLabel: "消息通知",
			loadingConfig: "正在载入 Pharos 配置…",
			hostOnline: "host 在线",
			hostOffline: "主机半未激活",
			hostConnecting: "连接中…",
			autosaveHint: "改动自动保存；host 离线时回退本地偏好层。",
			resetDefaults: "恢复默认",
			undoReset: "撤销重置",
			retrySave: "重试保存",
			saving: "保存中…",
			saveFailed: "保存失败",
			saved: "已保存",
			offlineBanner: "主机半未激活：无法访问 /pharos/api。以下改动仅保存在本机（localStorage 偏好层），webhook 与 apiToken 需 host 在线后才能持久化。",
			statsTitle: "当轮统计",
			statsHint: "来自 host 半官方投影（当轮 delta 口径）；未完成一轮或无统计时隐藏。",
			statSession: "会话",
			statDuration: "耗时",
			statTokens: "tokens",
			statCache: "缓存命中",
			statTps: "TPS",
			sectionBasic: "基本设置",
			notifPerm: "通知权限 ",
			permGranted: "已授权",
			permDenied: "已拒绝",
			permDefault: "未授权",
			permUnknown: "未知",
			reqPerm: "请求通知权限",
			channelPrefix: "当前通道：",
			channelWinToast: "Windows 原生 Toast",
			channelSystem: "系统通知",
			channelInPage: "页内弹窗兜底",
			permDeniedHint: "（请在浏览器或系统设置中允许通知）",
			enablePharos: "启用 Pharos 提醒",
			systemToast: "系统通知 (toast)",
			hostNotify: "主机原生通知 (macOS osascript / Linux notify-send)",
			hostNotifyUnsupported: "当前平台不支持，Windows 请使用系统通知",
			hostNotifyDupHint: "同时开启时，浏览器标签可见期间主机原生通知自动让位；标签隐藏或关闭后由主机通知补位。",
			soundChime: "提示音 (chime)",
			volume: "音量 ",
			autoFocus: "点击通知自动聚焦 DSH",
			autoFocusHint: "Windows 桌面通知会保留到点击或关闭；工作流仅保留最近 3 条进展，便于稍后返回会话。退出或重启 DSH 后，旧通知无法跳转。",
			language: "语言 ",
			langAuto: "跟随系统 (auto)",
			sectionTiming: "提醒时机",
			attentionHiddenOnly: "「需要你」仅页面隐藏时提醒",
			doneNotifyMode: "「完成」提醒时机 ",
			doneOff: "关闭",
			doneHidden: "仅页面隐藏时提醒（默认）",
			doneAlways: "始终提醒",
			doneHint: "默认「仅页面隐藏时」与 VS Code / Codex / ChatGPT 一致：你在盯着这个页面时不必再被打断，切走或最小化才提醒。",
			currentQuiet: "当前会话 + 页面前台时静默「需要你」（只留标题标记）",
			minIntervalMs: "完成节流 minIntervalMs ",
			minTurnDurationMs: "碎轮静默（毫秒） ",
			minTurnHint: "低于该时长的完成回合不提醒（推荐 5000，0 = 关闭）；出错与「需要你」不受影响。",
			reAlertMs: "二次提醒 reAlertMs ",
			reAlertHint: "minIntervalMs：同一会话「完成」类提醒的最小间隔（默认 6s）。reAlertMs：未处理的「需要你」补发一次（默认 10min）。",
			sectionQuiet: "免打扰时段 (quiet hours)",
			enable: "启用",
			quietStart: "开始 ",
			quietEnd: "结束 ",
			scheduleBypassQuiet: "自动化定时任务穿透安静时段",
			awayDigest: "安静时段结束时自动汇总未读通知（离开摘要）",
			quietHint: "区间 [开始, 结束)。支持跨午夜：如 23:00 → 08:00 表示夜间静默。生效期静默屏幕渠道与 webhook 推送。",
			sectionFilter: "过滤",
			subagentFilter: "子代理过滤 ",
			subagentAll: "忽略全部子代理",
			subagentDoneOnly: "仅忽略子代理完成（放行出错与需要你）",
			subagentNone: "全部提醒",
			skipImWebhooks: "跳过 IM 托管会话的 Webhook 外发",
			skipImHint: "避免与 DSH 官方 IM 插件（飞书 / QQ / Telegram 等）重复推送到同一频道，不影响本地桌面提醒。",
			jobEvents: "后台任务事件提醒 (jobEvents)",
			accountAlerts: "账号 / 登录态失效告警（DeepSeek 账号过期或需重登时提醒）",
			agentNotifyTool: "允许智能体主动发送通知 (pharos_notify 工具)（需重启 DSH 生效）",
			workflowEvents: "工作流提醒 (workflowEvents)（需重启 DSH 生效）",
			workflowLog: "工作流日志 (workflowLog，高频·仅调试)（需重启 DSH 生效）",
			workflowHint: "两个开关互相独立：开启需重启 DSH 生效，关闭即时生效。「工作流日志」只进调试队列（不弹通知），可单独开启。仅多 agent 工作流任务会产生此类事件，普通对话不触发。详见 docs/sop-workflow-events.md。",
			sectionEventToggles: "事件总开关",
			eventTogglesHint: "关闭某类事件后，桌面提醒、主机原生通知与 Webhook 推送均会静默。",
			sectionWatchdog: "看门狗告警 (Watchdog)",
			wdEnable: "启用看门狗告警（即时生效）",
			wdStallMs: "卡顿阈值 stallMs（毫秒） ",
			wdToolLoop: "工具循环阈值（次） ",
			wdCompLoop: "压缩循环阈值（次） ",
			wdCompWindow: "压缩窗口 compactionWindowMs（毫秒） ",
			wdCooldown: "冷却时间 cooldownMs（毫秒） ",
			wdHint: "只提醒不终止任务；等待审批或提问时自动暂停卡顿计时。",
			sectionRouting: "工作区 / 关键词路由规则",
			addRule: "+ 添加规则",
			routingEmpty: "暂无路由规则。按顺序匹配第一条命中的规则，可按工作区路径、关键词或事件类型控制去向。",
			ruleName: "规则名称",
			ruleAction: "动作",
			ruleCwd: "路径匹配",
			ruleCwdPlaceholder: "如 /work/app 或 *prod*，逗号分隔",
			ruleKeyword: "关键词",
			ruleKeywordPlaceholder: "匹配标题/正文/工具名/分支，逗号分隔",
			ruleEvents: "限定事件 ",
			ruleTargetWebhooks: "目标 Webhook ",
			act_allow: "正常提醒",
			act_mute: "静音",
			act_desktop_only: "仅桌面提醒",
			act_webhooks_only: "仅 Webhook 推送",
			sectionWebhook: "Webhook 推送",
			whFailCountPrefix: "最近失败 ",
			whFailCountSuffix: " 次",
			whLastFailurePrefix: "最近一次失败：",
			whSendFailedFallback: "发送失败",
			whRowFailPrefix: "失败 ",
			add: "+ 添加",
			enableAll: "全部启用",
			del: "删除",
			allowPrivateWebhookUrls: "允许内网 / 回环 Webhook 地址（自建 Bark / ntfy；云元数据地址仍拦截）",
			whEmpty: "未配置 webhook。添加后事件将同时推送到该渠道（自动保存）。",
			whName: "名称",
			whNamePlaceholder: "名称，如 团队群",
			whChannel: "渠道",
			whUrl: "URL",
			whChatId: "Chat ID",
			whChatIdPlaceholder: "如 123456789 或 -100…",
			whSecret: "Secret",
			whSecretDirty: "将替换原值",
			whSecretSetPrefix: "已设置（",
			whSecretSetSuffix: "，输入新值以更换）",
			whSecretTgOptional: "可选（若 URL 已含 /bot... 则可留空）",
			whSecretOptional: "可选",
			whSecretUnset: "未设置",
			whEvents: "事件 ",
			whEventsAll: "（当前：全部事件）",
			whEventsSelectedPrefix: "（当前：已选 ",
			whEventsSelectedSuffix: " 项）",
			whEventsHint: "事件留空 = 全部事件。可选：done / error / interrupted / limit / needs-you / watchdog / job / remote / test / workflow。模板可用变量：{title}{note}{kind}{kindLabel}{sessionId}{sessionTitle}{cwd}{branch}{workspace}{tokens}{duration}{cache}{tps}{time}{isoTime}{ts}。",
			msgFormat: "消息格式",
			formatLabel: "格式 ",
			presetConcise: "简洁",
			presetConciseHint: "标题 + 结论 + 统计摘要（推荐）",
			presetDetail: "详细",
			presetDetailHint: "耗时 / tokens / 缓存 / 速度逐项成行",
			presetCustom: "自定义",
			presetCustomHint: "自己写模板（下方高级模式）",
			whTemplate: "模板",
			whTemplatePlaceholder: "### {title}\n\n**{note}**\n\n会话 {sessionTitle}（{sessionId}）\n类型 {kind} · {kindLabel}\n{summary}\n时间 {time}",
			whTemplateVarsHint: "可用变量：{title}{note}{kind}{kindLabel}{summary}{duration}{tokens}{cache}{tps}{sessionId}{sessionTitle}{time}{isoTime}{ts}。{summary} 无统计时为空；{note} 会按你排过的内容自动去掉重复部分。",
			sectionInbox: "通知收件箱",
			inboxUnread: "未读",
			inboxRefresh: "刷新",
			inboxMarkAllRead: "全部已读",
			inboxDigest: "生成摘要",
			inboxClear: "清空",
			inboxEmpty: "暂无通知记录。仅保留本次运行记录，重启 DSH 后清空。",
			inboxMemoryNote: "仅保留本次运行记录，重启 DSH 后清空。",
			inboxSuppressedPrefix: "（已静默：",
			inboxSuppressedSuffix: "）",
			sectionAdvanced: "高级",
			apiTokenLabel: "apiToken ",
			tokenSetStatusPrefix: "已设置（",
			tokenSetStatusSuffix: "，仅显示掩码）",
			tokenUnsetStatus: "未设置",
			apiTokenMode: "Token 操作",
			tokenKeep: "保持不变",
			tokenSet: "设置新 Token",
			tokenClear: "清除 Token",
			newToken: "新 Token ",
			tokenDraftPlaceholder: "输入新值（自动保存；留空 = 保持原值）",
			tokenClearHint: "自动保存后将清除 apiToken，远程触发接口不再校验 x-pharos-token。",
			tokenTriggerHint: "apiToken 非空时，POST /pharos/api/trigger 须携带 x-pharos-token 请求头。",
			sectionTest: "测试",
			testHintWin: "这些按钮测试页内提示和声音，不验证 Windows 系统通知。系统通知请用真实事件或 POST /pharos/api/trigger 验证，再点击 Debug 刷新查看 recentNotifications：requested 表示已请求，shown 表示宿主已报告显示；一直 requested 不算显示成功。",
			testHintOther: "这些按钮测试页内提示和声音。系统通知请用真实事件或 POST /pharos/api/trigger 验证，再点击 Debug 刷新查看 recentNotifications：requested 表示已请求，shown 表示宿主已报告显示。",
			debugTitle: "Debug",
			refresh: "刷新",
			clear: "清空",
			debugStatsPrefix: "当轮统计：",
			debugEmpty: "（空）",
			autosaveLabel: "自动保存",
			autosaveFooter: "改动会在大约 1 秒后自动写入，无需手动保存。",
			ch_wecom: "企业微信",
			ch_feishu: "飞书",
			ch_dingtalk: "钉钉",
			ch_bark: "Bark（iOS）",
			ch_ntfy: "ntfy",
			ch_telegram: "Telegram Bot",
			ch_slack: "Slack",
			ch_discord: "Discord",
			ch_generic: "通用 Webhook",
			ev_done: "完成",
			ev_error: "出错",
			ev_interrupted: "中断",
			ev_limit: "上限",
			ev_needs_you: "需要你",
			ev_watchdog: "看门狗",
			ev_job: "后台任务",
			ev_remote: "远程",
			ev_test: "测试",
			ev_workflow: "工作流",
			test_done: "测试：完成",
			test_attention: "测试：需要你",
			test_error: "测试：出错",
			test_interrupted: "测试：中断",
			test_limit: "测试：上限",
			test_needs_you: "测试：需要你",
			test_job: "测试：后台任务",
			test_remote: "测试：远程",
			test_workflow: "测试：工作流",
			noticeSavedAt: "已保存 {hm}",
			noticeServerSaveFallback: "服务端保存失败，已暂存本地（webhook / Token 未同步至 host）",
			noticeSaveBothFailed: "保存失败（服务端与本地均未写入）",
			noticeSavedLocal: "已保存到本地偏好层（webhook / Token 需 host 在线才生效）",
			noticeLocalSaveFailed: "本地保存失败",
			noticeHostOffline: "主机半未激活：/pharos/api 不可达，改动仅保存在本地（localStorage 偏好层）；webhook 与 Token 需 host 在线生效。",
			noticeResetDone: "已重置为默认配置（点击「撤销重置」可还原）",
			noticeUndoReset: "已撤销重置，正在保存…",
			noticeDigestSent: "已生成并推送 {n} 条通知的摘要。",
			noticeDigestEmpty: "当前没有未读通知。",
			noticeDigestSuppressed: "摘要未发送，未读已保留（原因：{reason}）。",
			resetConfirm: "确定恢复默认设置？将清空当前 {n} 条 Webhook 与 API Token。",
			corruptBanner: "配置文件 pharos.json 已损坏，为防止覆盖原文件，已暂停自动保存。",
			corruptBackupPrefix: "原文件备份：",
			corruptOverwriteBtn: "覆盖损坏配置",
			corruptOverwriteConfirm: "确定用当前页面设置覆盖已损坏的 pharos.json？原文件已另存备份。",
			noticeCorruptBlocked: "配置文件已损坏，保存已拦截（409）；请先点击上方「覆盖损坏配置」或手动修复原文件。",
			inboxLoading: "正在载入收件箱…",
			inboxLoadFailed: "收件箱加载失败，请重试。",
			inboxOffline: "host 离线，收件箱不可用。",
			inboxRetry: "重试",
			noticeInboxActionFailed: "收件箱操作失败：{error}",
			healthTitle: "Pharos 运行态健康检查",
			healthRefresh: "刷新",
			healthPerm: "浏览器通知权限",
			healthSse: "Host SSE",
			healthConfigSource: "配置来源",
			healthWinNative: "Windows 原生通道",
			healthFrames: "已收帧数",
			healthUnmounted: "未挂载",
			healthUnknown: "未知",
			healthWinEnabled: "已启用",
			healthWinStandard: "标准通道",
			healthPerm_granted: "已授权",
			healthPerm_denied: "已拒绝",
			healthPerm_default: "未决定",
			healthPerm_unsupported: "不支持",
			healthSse_open: "已连接",
			healthSse_connecting: "连接中",
			healthSse_closed: "已断开",
			healthSse_offline: "离线",
			healthSrc_server: "主机配置",
			healthSrc_local: "本地缓存",
			inboxLoadMore: "加载更多",
			inboxShowing: "已显示 {shown} / 共 {total} 条",
			inboxMarkOneRead: "标为已读",
			inboxOpenSession: "打开会话"
		},
		en: {
			navLabel: "Notifications",
			loadingConfig: "Loading Pharos configuration…",
			hostOnline: "Host online",
			hostOffline: "Host inactive",
			hostConnecting: "Connecting…",
			autosaveHint: "Changes auto-save; falls back to localStorage when host is offline.",
			resetDefaults: "Reset defaults",
			undoReset: "Undo reset",
			retrySave: "Retry save",
			saving: "Saving…",
			saveFailed: "Save failed",
			saved: "Saved",
			offlineBanner: "Host half inactive: /pharos/api is unreachable. Changes stay in localStorage only; webhooks and apiToken require the host.",
			statsTitle: "Last turn stats",
			statsHint: "From official host projection (turn delta). Hidden when no turn has completed.",
			statSession: "Session",
			statDuration: "Duration",
			statTokens: "tokens",
			statCache: "Cache hit",
			statTps: "TPS",
			sectionBasic: "General",
			notifPerm: "Permission ",
			permGranted: "Granted",
			permDenied: "Denied",
			permDefault: "Not requested",
			permUnknown: "Unknown",
			reqPerm: "Request permission",
			channelPrefix: "Active channel: ",
			channelWinToast: "Windows native toast",
			channelSystem: "System notification",
			channelInPage: "In-page fallback",
			permDeniedHint: " (allow notifications in browser or OS settings)",
			enablePharos: "Enable Pharos notifications",
			systemToast: "System notification (toast)",
			hostNotify: "Host native notification (macOS osascript / Linux notify-send)",
			hostNotifyUnsupported: "Not supported on this platform; use system notifications on Windows",
			hostNotifyDupHint: "When both are enabled, host native notifications yield while a browser tab is visible and automatically take over when hidden or closed.",
			soundChime: "Chime sound",
			volume: "Volume ",
			autoFocus: "Focus DSH on notification click",
			autoFocusHint: "Windows notifications stay until clicked or dismissed; workflows keep the latest 3 updates. Old notifications cannot jump after restart.",
			language: "Language ",
			langAuto: "System default (auto)",
			sectionTiming: "Timing",
			attentionHiddenOnly: "Only notify \"Needs you\" when page is hidden",
			doneNotifyMode: "\"Done\" notify mode ",
			doneOff: "Off",
			doneHidden: "Only when page hidden (default)",
			doneAlways: "Always",
			doneHint: "Default \"only when hidden\" matches VS Code / Codex / ChatGPT: avoid interrupting you while viewing the page.",
			currentQuiet: "Mute \"Needs you\" for focused active session (title marker only)",
			minIntervalMs: "Done throttle (minIntervalMs) ",
			minTurnDurationMs: "Ignore short turns (ms) ",
			minTurnHint: "Completed turns shorter than this are silenced (recommended 5000, 0 = off). Errors and \"Needs you\" are unaffected.",
			reAlertMs: "Re-alert delay (reAlertMs) ",
			reAlertHint: "minIntervalMs: minimum gap between \"Done\" alerts per session (default 6s). reAlertMs: repeat unanswered \"Needs you\" once (default 10min).",
			sectionQuiet: "Quiet hours",
			enable: "Enable",
			quietStart: "Start ",
			quietEnd: "End ",
			scheduleBypassQuiet: "Let scheduled tasks bypass quiet hours",
			awayDigest: "Send unread digest when quiet hours end",
			quietHint: "Range [start, end). Supports crossing midnight (e.g. 23:00 to 08:00). Silences on-screen alerts and webhooks.",
			sectionFilter: "Filters",
			subagentFilter: "Subagent filter ",
			subagentAll: "Ignore all subagents",
			subagentDoneOnly: "Ignore subagent done only (allow error & needs-you)",
			subagentNone: "Notify all",
			skipImWebhooks: "Skip outbound webhooks for IM-managed sessions",
			skipImHint: "Avoids duplicate pushes to channels managed by DSH IM plugins. Local desktop alerts are unaffected.",
			jobEvents: "Background job alerts (jobEvents)",
			accountAlerts: "DeepSeek account expiry / sign-in alerts",
			agentNotifyTool: "Allow agent proactive notify tool (pharos_notify, restart required)",
			workflowEvents: "Workflow alerts (workflowEvents, restart required)",
			workflowLog: "Workflow log (workflowLog, high volume debug, restart required)",
			workflowHint: "Both toggles are independent: enabling requires restarting DSH; disabling takes effect immediately. Workflow log only writes to the debug queue.",
			sectionEventToggles: "Event toggles",
			eventTogglesHint: "Disabling an event silences desktop alerts, host native notifications, and outbound webhooks.",
			sectionWatchdog: "Watchdog alerts",
			wdEnable: "Enable watchdog alerts (immediate)",
			wdStallMs: "Stall threshold stallMs (ms) ",
			wdToolLoop: "Tool loop threshold (count) ",
			wdCompLoop: "Compaction loop threshold (count) ",
			wdCompWindow: "Compaction window compactionWindowMs (ms) ",
			wdCooldown: "Cooldown cooldownMs (ms) ",
			wdHint: "Alerts only and never aborts tasks. Stall timer pauses while waiting for approval or user input.",
			sectionRouting: "Workspace / keyword routing rules",
			addRule: "+ Add rule",
			routingEmpty: "No routing rules yet. The first matching rule controls delivery by workspace path, keyword, or event kind.",
			ruleName: "Rule name",
			ruleAction: "Action",
			ruleCwd: "Path pattern",
			ruleCwdPlaceholder: "e.g. /work/app or *prod*, comma-separated",
			ruleKeyword: "Keyword",
			ruleKeywordPlaceholder: "Match title/body/tool/branch, comma-separated",
			ruleEvents: "Events ",
			ruleTargetWebhooks: "Target webhooks ",
			act_allow: "Allow",
			act_mute: "Mute",
			act_desktop_only: "Desktop only",
			act_webhooks_only: "Webhooks only",
			sectionWebhook: "Webhooks",
			whFailCountPrefix: "Recent failures: ",
			whFailCountSuffix: "",
			whLastFailurePrefix: "Last failure: ",
			whSendFailedFallback: "Send failed",
			whRowFailPrefix: "Failed ",
			add: "+ Add",
			enableAll: "Enable all",
			del: "Delete",
			allowPrivateWebhookUrls: "Allow private / loopback webhook URLs (cloud metadata always blocked)",
			whEmpty: "No webhooks configured. Added channels receive events alongside desktop alerts (auto-saved).",
			whName: "Name",
			whNamePlaceholder: "e.g. Team channel",
			whChannel: "Channel",
			whUrl: "URL",
			whChatId: "Chat ID",
			whChatIdPlaceholder: "e.g. 123456789 or -100…",
			whSecret: "Secret",
			whSecretDirty: "Will replace existing value",
			whSecretSetPrefix: "Set (",
			whSecretSetSuffix: ", enter new value to replace)",
			whSecretTgOptional: "Optional if URL already includes /bot...",
			whSecretOptional: "Optional",
			whSecretUnset: "Not set",
			whEvents: "Events ",
			whEventsAll: "(all events)",
			whEventsSelectedPrefix: "(selected: ",
			whEventsSelectedSuffix: ")",
			whEventsHint: "Leave empty for all events. Available: done / error / interrupted / limit / needs-you / watchdog / job / remote / test / workflow. Variables: {title}{note}{kind}{kindLabel}{sessionId}{sessionTitle}{cwd}{branch}{workspace}{tokens}{duration}{cache}{tps}{time}{isoTime}{ts}.",
			msgFormat: "Message format",
			formatLabel: "Format ",
			presetConcise: "Concise",
			presetConciseHint: "Title + conclusion + summary (recommended)",
			presetDetail: "Detailed",
			presetDetailHint: "Duration / tokens / cache / TPS on separate lines",
			presetCustom: "Custom",
			presetCustomHint: "Write your own template below",
			whTemplate: "Template",
			whTemplatePlaceholder: "### {title}\n\n**{note}**\n\nSession {sessionTitle} ({sessionId})\nKind {kind} · {kindLabel}\n{summary}\nTime {time}",
			whTemplateVarsHint: "Variables: {title}{note}{kind}{kindLabel}{summary}{duration}{tokens}{cache}{tps}{sessionId}{sessionTitle}{time}{isoTime}{ts}. Empty {summary} is omitted.",
			sectionInbox: "Inbox",
			inboxUnread: "Unread",
			inboxRefresh: "Refresh",
			inboxMarkAllRead: "Mark all read",
			inboxDigest: "Send digest",
			inboxClear: "Clear",
			inboxEmpty: "No notifications yet. Stored in memory only; cleared on DSH restart.",
			inboxMemoryNote: "Stored in memory only; cleared on DSH restart.",
			inboxSuppressedPrefix: " (suppressed: ",
			inboxSuppressedSuffix: ")",
			sectionAdvanced: "Advanced",
			apiTokenLabel: "apiToken ",
			tokenSetStatusPrefix: "Set (",
			tokenSetStatusSuffix: ", masked)",
			tokenUnsetStatus: "Not set",
			apiTokenMode: "Token action",
			tokenKeep: "Keep unchanged",
			tokenSet: "Set new token",
			tokenClear: "Clear token",
			newToken: "New token ",
			tokenDraftPlaceholder: "Enter new value (auto-saved; empty keeps current)",
			tokenClearHint: "Saving will clear apiToken and disable x-pharos-token verification on /trigger.",
			tokenTriggerHint: "When apiToken is set, POST /pharos/api/trigger requires the x-pharos-token header.",
			sectionTest: "Test",
			testHintWin: "These buttons test in-page alerts and sound only, not Windows native toasts. Verify system notifications with real events or POST /pharos/api/trigger.",
			testHintOther: "These buttons test in-page alerts and sound. Verify system notifications with real events or POST /pharos/api/trigger.",
			debugTitle: "Debug",
			refresh: "Refresh",
			clear: "Clear",
			debugStatsPrefix: "Last turn stats: ",
			debugEmpty: "(empty)",
			autosaveLabel: "Auto-save",
			autosaveFooter: "Changes are saved automatically in ~1s.",
			ch_wecom: "WeCom",
			ch_feishu: "Feishu",
			ch_dingtalk: "DingTalk",
			ch_bark: "Bark (iOS)",
			ch_ntfy: "ntfy",
			ch_telegram: "Telegram Bot",
			ch_slack: "Slack",
			ch_discord: "Discord",
			ch_generic: "Generic Webhook",
			ev_done: "Done",
			ev_error: "Error",
			ev_interrupted: "Interrupted",
			ev_limit: "Limit",
			ev_needs_you: "Needs you",
			ev_watchdog: "Watchdog",
			ev_job: "Job",
			ev_remote: "Remote",
			ev_test: "Test",
			ev_workflow: "Workflow",
			test_done: "Test: Done",
			test_attention: "Test: Needs you",
			test_error: "Test: Error",
			test_interrupted: "Test: Interrupted",
			test_limit: "Test: Limit",
			test_needs_you: "Test: Needs you",
			test_job: "Test: Job",
			test_remote: "Test: Remote",
			test_workflow: "Test: Workflow",
			noticeSavedAt: "Saved at {hm}",
			noticeServerSaveFallback: "Server save failed; stored locally (webhooks & token not synced to host)",
			noticeSaveBothFailed: "Save failed (neither server nor local storage written)",
			noticeSavedLocal: "Saved to local preferences (webhooks & token require host online)",
			noticeLocalSaveFailed: "Local save failed",
			noticeHostOffline: "Host inactive: /pharos/api unreachable. Changes saved locally only; webhooks and token require host online.",
			noticeResetDone: "Reset to defaults (click \"Undo reset\" to restore)",
			noticeUndoReset: "Reset undone, saving…",
			noticeDigestSent: "Generated and sent digest for {n} notification(s).",
			noticeDigestEmpty: "No unread notifications.",
			noticeDigestSuppressed: "Digest suppressed; unread kept (reason: {reason}).",
			resetConfirm: "Reset all settings to defaults? This will clear {n} webhook(s) and the API token.",
			corruptBanner: "Config file pharos.json is corrupt. Auto-save is paused to avoid overwriting the original file.",
			corruptBackupPrefix: "Backup saved at: ",
			corruptOverwriteBtn: "Overwrite corrupt config",
			corruptOverwriteConfirm: "Overwrite the corrupt pharos.json with current settings? A backup of the original file has been kept.",
			noticeCorruptBlocked: "Config file is corrupt; save was blocked (409). Click 'Overwrite corrupt config' above or fix the file manually.",
			inboxLoading: "Loading inbox…",
			inboxLoadFailed: "Failed to load inbox. Please retry.",
			inboxOffline: "Host offline; inbox unavailable.",
			inboxRetry: "Retry",
			noticeInboxActionFailed: "Inbox action failed: {error}",
			healthTitle: "Pharos Runtime Health",
			healthRefresh: "Refresh",
			healthPerm: "Browser notification permission",
			healthSse: "Host SSE",
			healthConfigSource: "Config source",
			healthWinNative: "Windows native channel",
			healthFrames: "Frames received",
			healthUnmounted: "Not mounted",
			healthUnknown: "Unknown",
			healthWinEnabled: "Enabled",
			healthWinStandard: "Standard",
			healthPerm_granted: "Granted",
			healthPerm_denied: "Denied",
			healthPerm_default: "Default",
			healthPerm_unsupported: "Unsupported",
			healthSse_open: "Connected",
			healthSse_connecting: "Connecting",
			healthSse_closed: "Disconnected",
			healthSse_offline: "Offline",
			healthSrc_server: "Host config",
			healthSrc_local: "Local cache",
			inboxLoadMore: "Load more",
			inboxShowing: "Showing {shown} of {total}",
			inboxMarkOneRead: "Mark read",
			inboxOpenSession: "Open session"
		}
	};

	function resolveLang(cfg) {
		var pref = cfg && typeof cfg.language === "string" ? cfg.language : "auto";
		if (pref === "zh") return "zh";
		if (pref === "en") return "en";
		try {
			var docLang = globalScope && globalScope.document && globalScope.document.documentElement
				? String(globalScope.document.documentElement.lang || "")
				: "";
			var navLang = globalScope && globalScope.navigator ? String(globalScope.navigator.language || "") : "";
			var chosen = docLang || navLang;
			return chosen.toLowerCase().indexOf("zh") === 0 ? "zh" : "en";
		} catch (e) {
			return "zh";
		}
	}

	function t(lang, key, vars) {
		var dict = lang === "en" ? STR.en : STR.zh;
		var raw = (dict && Object.prototype.hasOwnProperty.call(dict, key))
			? dict[key]
			: (Object.prototype.hasOwnProperty.call(STR.zh, key) ? STR.zh[key] : key);
		if (vars && typeof vars === "object") {
			return String(raw).replace(/\{(\w+)\}/g, function (m, k) {
				return Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m;
			});
		}
		return raw;
	}

	function slotLabelOf(lang) {
		return lang === "en" ? SLOT_LABEL_EN : SLOT_LABEL;
	}
	// 标题行上显示的包名与版本（对标 dshmarket「插件市场 dsh-market v1.66.8」与
	// dsh-better-sidebar「DSH-better-sidebar v0.24.1」两家的标题行写法）。
	//
	// 版本是**编译期常量**而非运行时读 manifest —— 与 better-sidebar 同款做法
	//（其 bundle 内有字面量 VERSION = "0.24.1"）。DSH 没有任何 slot 把包版本传给
	// 浏览器半，settings.section 只投影 id/order/label，所以只能这样带。
	// 代价是可能与 package.json 漂移 → smoke.mjs 的 M1-J 段断言两者一致。
	var PKG_NAME = "dsh-pharos";
	var PKG_VERSION = "0.8.0";
	function pharosApiUrl(subpath) {
		var clean = String(subpath || "").replace(/^\/+/, "");
		var fallback = "/pharos/api/" + clean;
		try {
			var doc = typeof document !== "undefined" ? document : (globalScope && globalScope.document);
			var baseURI = doc && typeof doc.baseURI === "string" ? doc.baseURI : "";
			if (!/^https?:\/\//i.test(baseURI)) return fallback;
			var URLCtor = typeof URL === "function" ? URL : (globalScope && globalScope.URL);
			if (typeof URLCtor !== "function") return fallback;
			var pathname = new URLCtor("pharos/api/" + clean, baseURI).pathname;
			return pathname && pathname.charAt(0) === "/" ? pathname : fallback;
		} catch (e) {
			return fallback;
		}
	}
	var STORAGE_KEY = "dshPharos.config";      // 与浏览器半 client.js CONFIG_KEY 一致
	var MASK = "***";
	// v0.6.2：内置两个预设（简洁 / 详细）。判定方式：**template 归一化后全等**
	// —— 不新增字段，故零落盘风险，且老配置（自定义模板）自然被判为「自定义」。
	//
	// ⚠️ 钉钉 markdown 的换行规则（官方 FAQ）：「换行格式： \n 重要 \n前后两个空格」。
	//    行尾没有两个空格时，单换行会被折叠成空格 —— 裸行、`> ` 引用块逐行都救不了
	//    （真机三轮实测）。**硬换行的补齐在 lib/host/webhook.js 的 renderTemplate 里自动做**，
	//    所以这里写紧凑的单换行即可，不必在模板里手写尾随空格。
	// 简洁档**不放 {kindLabel}**：{note} 本身已是「任务完成 / 出错：xxx」这类结论，
	// 再叠一行「完成」在钉钉里会显示成两行重复（真机截图确认）。
	var TEMPLATE_PRESET_CONCISE = "### {title}\n\n**{note}**\n\n{summary}\n{time}";
	var TEMPLATE_PRESET_DETAIL = "### {title}\n\n**{note}**\n\n---\n\n⏱ {duration}\n🔢 {tokens}\n💾 {cache}\n⚡ {tps}\n🕐 {time}";
	var TEMPLATE_PRESET_CUSTOM_SEED = "### {title}\n\n**{note}**\n\n会话 {sessionTitle}（{sessionId}）\n类型 {kind} · {kindLabel}\n{summary}\n时间 {time}";
	var TEMPLATE_SLACK_CONCISE = "*{title}*\n{note}\n{summary}\n{time}";
	var TEMPLATE_SLACK_DETAIL = "*{title}*\n{note}\n---\n⏱ {duration}\n🔢 {tokens}\n💾 {cache}\n⚡ {tps}\n🕐 {time}";
	var TEMPLATE_SLACK_SEED = "*{title}*\n{note}\n会话 {sessionTitle}（{sessionId}）\n类型 {kind} · {kindLabel}\n{summary}\n时间 {time}";
	var TEMPLATE_DISCORD_CONCISE = "{title}\n{note}\n{summary}\n{time}";
	var TEMPLATE_DISCORD_DETAIL = "{title}\n{note}\n---\n⏱ {duration}\n🔢 {tokens}\n💾 {cache}\n⚡ {tps}\n🕐 {time}";
	var TEMPLATE_DISCORD_SEED = "{title}\n{note}\n会话 {sessionTitle}（{sessionId}）\n类型 {kind} · {kindLabel}\n{summary}\n时间 {time}";
	/**
	 * 模板归一化：消掉「换行写法」与「引用前缀」的差异后比对。
	 * 目的是**不再逐个列举历史版本**——改预设时只要内容不变、只是换行/前缀写法变了，
	 * 老配置就能被自动认出来并升级（列清单的办法每改一次就要补一条，已漏过一次）。
	 */
	function normalizeTemplate(tpl) {
		return String(tpl == null ? "" : tpl)
			.split("\n")
			.map(function (line) { return line.replace(/^\s*>\s?/, "").replace(/\s+$/, ""); })
			.join("\n")
			.replace(/\n{2,}/g, "\n")   // 空行折叠：`a\n\nb` 与 `a\nb` 视为同一内容
			.trim();
	}
	// 内容本身就变过的历史版本（归一化也认不出），只能显式列；kind 用 "seed" 表示自定义起手式
	var LEGACY_NORMS = [
		{ tpl: "### {title}\n\n**{kindLabel}**\n\n{note}\n\n{summary}\n{time}", kind: "concise" },
		{ tpl: "### {title}\n\n{note}\n\n会话 {sessionTitle}（{sessionId}）\n类型 {kind} / {kindLabel}\n耗时 {duration} · {tokens} tokens · 缓存 {cache} · {tps}\n时间 {time}", kind: "seed" },
		{ tpl: "### {title}\n\n**{note}**\n\n会话 {sessionTitle}\n会话 ID {sessionId}\n类型 {kind} · {kindLabel}\n耗时 {duration} · {tokens} tokens\n缓存 {cache} · {tps}\n时间 {time}", kind: "seed" },
	];
	var NORM_PRESET = {
		concise: normalizeTemplate(TEMPLATE_PRESET_CONCISE),
		detail: normalizeTemplate(TEMPLATE_PRESET_DETAIL),
		seed: normalizeTemplate(TEMPLATE_PRESET_CUSTOM_SEED),
		slackConcise: normalizeTemplate(TEMPLATE_SLACK_CONCISE),
		slackDetail: normalizeTemplate(TEMPLATE_SLACK_DETAIL),
		slackSeed: normalizeTemplate(TEMPLATE_SLACK_SEED),
		discordConcise: normalizeTemplate(TEMPLATE_DISCORD_CONCISE),
		discordDetail: normalizeTemplate(TEMPLATE_DISCORD_DETAIL),
		discordSeed: normalizeTemplate(TEMPLATE_DISCORD_SEED),
	};
	var NORM_LEGACY = LEGACY_NORMS.map(function (l) { return { norm: normalizeTemplate(l.tpl), kind: l.kind }; });
	/** 归一化归类：concise / detail / seed（自定义起手式）/ custom（用户自己写的）。 */
	function presetKindOf(tpl) {
		var n = normalizeTemplate(tpl);
		if (n === "" || n === NORM_PRESET.concise || n === NORM_PRESET.slackConcise || n === NORM_PRESET.discordConcise) return "concise";
		if (n === NORM_PRESET.detail || n === NORM_PRESET.slackDetail || n === NORM_PRESET.discordDetail) return "detail";
		if (n === NORM_PRESET.seed || n === NORM_PRESET.slackSeed || n === NORM_PRESET.discordSeed) return "seed";
		for (var i = 0; i < NORM_LEGACY.length; i++) {
			if (n === NORM_LEGACY[i].norm) return NORM_LEGACY[i].kind;
		}
		return "custom";
	}
	/**
	 * 旧版预设原文 → 当前预设原文。**只动「本插件写过的预设」，绝不动用户自己写的内容**。
	 * 为什么必须升级：模板是插件维护的；不升级既会让 radio 显示错档，又会继续按旧格式推送。
	 */
	function migrateTemplate(tpl, channel) {
		if (typeof tpl !== "string" || tpl.trim() === "") return tpl;
		var kind = presetKindOf(tpl);
		if (kind === "custom") return tpl;               // 用户内容：原样保留
		var cur = kind === "seed" ? seedTemplateForChannel(channel) : templateOfPreset(kind, channel);
		return tpl.trim() === cur ? tpl : cur;
	}
	/** 列表里是否有需要升级的旧预设原文（决定初载后要不要回写一次）。 */
	function hasLegacyTemplate(list) {
		return asArray(list).some(function (w) {
			var t = typeof (w && w.template) === "string" ? w.template : "";
			return t.trim() !== "" && t.trim() !== migrateTemplate(t, w && w.channel);
		});
	}
	// 保持旧名可用（多处引用 DEFAULT_TEMPLATE）
	var DEFAULT_TEMPLATE = TEMPLATE_PRESET_CONCISE;
	function seedTemplateForChannel(channel) {
		if (channel === "slack") return TEMPLATE_SLACK_SEED;
		if (channel === "discord") return TEMPLATE_DISCORD_SEED;
		return TEMPLATE_PRESET_CUSTOM_SEED;
	}
	/** 当前模板属于哪个预设：concise / detail / custom（空 → 默认 concise）。 */
	function templatePresetOf(tpl) {
		var k = presetKindOf(tpl);
		return k === "seed" ? "custom" : k;
	}
	function templateOfPreset(p, channel) {
		if (channel === "slack") {
			if (p === "detail") return TEMPLATE_SLACK_DETAIL;
			if (p === "custom") return TEMPLATE_SLACK_SEED;
			return TEMPLATE_SLACK_CONCISE;
		}
		if (channel === "discord") {
			if (p === "detail") return TEMPLATE_DISCORD_DETAIL;
			if (p === "custom") return TEMPLATE_DISCORD_SEED;
			return TEMPLATE_DISCORD_CONCISE;
		}
		if (p === "detail") return TEMPLATE_PRESET_DETAIL;
		if (p === "custom") return TEMPLATE_PRESET_CUSTOM_SEED;
		return TEMPLATE_PRESET_CONCISE;
	}
	var DEBUG_CAP = 200;
	// v0.6.2：自动保存的 debounce。改动停下 800ms 才落盘 —— 连续敲模板/URL 时
	// 只在最后写一次，避免每敲一个字符发一次 PUT。
	var AUTO_SAVE_MS = 800;
	var CHANNELS = [
		{ value: "wecom", label: "企业微信" },
		{ value: "feishu", label: "飞书" },
		{ value: "dingtalk", label: "钉钉" },
		{ value: "bark", label: "Bark（iOS）" },
		{ value: "ntfy", label: "ntfy" },
		{ value: "telegram", label: "Telegram Bot" },
		{ value: "slack", label: "Slack" },
		{ value: "discord", label: "Discord" },
		{ value: "generic", label: "通用 Webhook" }
	];
	// M2.5：对齐 host 的 HOST_KINDS（补 job/test/workflow；保留 needs-you 以兼容既有
	// 用户配置——它在 host 侧产不出帧，选了不会误匹配，只是无效项）。
	var EVENTS = [
		{ value: "done", label: "完成" },
		{ value: "error", label: "出错" },
		{ value: "interrupted", label: "中断" },
		{ value: "limit", label: "上限" },
		{ value: "needs-you", label: "需要你" },
		{ value: "watchdog", label: "看门狗告警" },
		{ value: "job", label: "后台任务" },
		{ value: "remote", label: "远程" },
		{ value: "test", label: "测试" },
		{ value: "workflow", label: "工作流" }
	];
	var EVENT_TOGGLE_KINDS = [
		{ value: "done", label: "完成" },
		{ value: "error", label: "出错" },
		{ value: "interrupted", label: "中断" },
		{ value: "limit", label: "上限" },
		{ value: "needs-you", label: "需要你" },
		{ value: "watchdog", label: "看门狗告警" },
		{ value: "job", label: "后台任务" },
		{ value: "remote", label: "远程" },
		{ value: "workflow", label: "工作流" }
	];
	var ROUTING_ACTIONS = [
		{ value: "allow", label: "正常提醒（可限定 Webhook）" },
		{ value: "desktop-only", label: "仅桌面提醒" },
		{ value: "webhooks-only", label: "仅 Webhook 推送" },
		{ value: "mute", label: "完全静音" }
	];
	var TEST_KINDS = [
		{ value: "done", label: "完成" },
		{ value: "attention", label: "需要你" },
		{ value: "error", label: "出错" },
		{ value: "interrupted", label: "中断" },
		{ value: "limit", label: "上限" },
		{ value: "remote", label: "远程" },
		{ value: "workflow", label: "工作流" }
	];

	function defaultWatchdogConfig() {
		return {
			enabled: false,
			stallMs: 300000,
			toolLoopThreshold: 5,
			compactionLoopThreshold: 3,
			compactionWindowMs: 600000,
			cooldownMs: 300000
		};
	}

	// 契约 §4 DEFAULT_CONFIG（缺省合并）
	function defaultConfig() {
		return {
			enabled: true,
			toast: true,
			sound: true,
			volume: 0.5,
			autoFocus: true,
			attentionHiddenOnly: false,
			doneHiddenOnly: true, // 向后兼容（由 doneNotifyMode 取代）
			// v0.6.1：完成提醒三档 off | hidden(默认，同竞品) | always
			doneNotifyMode: "hidden",
			currentQuiet: true,
			minIntervalMs: 6000,
			minTurnDurationMs: 0,
			reAlertMs: 600000,
			blinkFallback: true,
			language: "auto",
			quietHours: { enabled: false, start: "23:00", end: "08:00" },
			scheduleBypassQuietHours: false,
			skipSubagents: true,
			subagentFilterMode: "done-only",
			skipImManagedWebhooks: true,
			jobEvents: true,
			accountAlerts: true,
			// M2.5 workflow（默认关；订阅在启动时建立 → 开启需重启 DSH，关闭即时生效）
			workflowEvents: false,
			workflowLog: false,
			hostNotify: false,
			awayDigest: true,
			allowPrivateWebhookUrls: false,
			agentNotifyTool: true,
			watchdog: defaultWatchdogConfig(),
			eventToggles: {},
			routingRules: [],
			apiToken: "",
			webhooks: []
		};
	}

	// ---- React 获取（任务 1 定案 (a)）----
	var reactSingleton = null;
	var reactTried = false;
	function getReact() {
		if (reactSingleton) return reactSingleton;
		if (!reactTried) {
			reactTried = true;
			try {
				if (typeof require === "function") reactSingleton = require("react");
			} catch (e) { /* 模块表未命中 → 继续探测 */ }
			if (!reactSingleton) {
				reactSingleton = (typeof window !== "undefined" && window.React) ||
					(typeof globalThis !== "undefined" && globalThis.React) ||
					(globalScope && globalScope.React) ||
					null;
			}
		}
		if (!reactSingleton || typeof reactSingleton.createElement !== "function") {
			throw new Error(
				"[pharos-settings] React 不可用：require('react') 未命中且无全局 React。" +
				"（契约 §7.1 定案 (a)：浏览器 bundle 应经模块表 require('react')，证据见文件头注释。）"
			);
		}
		return reactSingleton;
	}

	// ---- 工具 ----
	function uid() {
		return "r" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
	}
	function asArray(v) {
		return Array.isArray(v) ? v : [];
	}
	function clampVolume(v) {
		var n = Number(v);
		if (!Number.isFinite(n)) return 0.5;
		return Math.min(1, Math.max(0, n));
	}
	function clampMs(v) {
		var n = Number(v);
		if (!Number.isFinite(n) || n < 0) return 0;
		return Math.round(n);
	}
	// 深合并（偏好补丁 / PUT 响应回填用；quietHours、webhooks 为对象/数组整体替换）
	function mergeConfig(base, patch) {
		var out = {};
		var defaults = defaultConfig();
		for (var k in defaults) {
			var b = base && typeof base[k] !== "undefined" ? base[k] : defaults[k];
			var p = patch && typeof patch[k] !== "undefined" ? patch[k] : undefined;
			out[k] = p !== undefined ? p : b;
		}
		// webhooks 数组逐个合并，保证行内默认字段齐全
		if (patch && Array.isArray(patch.webhooks)) {
			out.webhooks = patch.webhooks.map(function (w) {
				return {
					// ⚠️ id 必须透传：服务端靠它把被打码的 secret 回填到**正确的那一行**。
					// 早期版本这里漏了 id，于是 PUT 载荷永不含 id、服务端只能退回下标匹配，
					// 删/重排行后密钥会串台（issue #10 复现 A）。任何重建 webhook 行的
					// 路径都必须保留 id —— mergeConfig / draftRows 两处要同时成立。
					id: (w && typeof w.id === "string" && w.id) ? w.id : undefined,
					name: (w && w.name) || "",
					channel: (w && w.channel) || "generic",
					url: (w && w.url) || "",
					chatId: (w && typeof w.chatId === "string") ? w.chatId : "",
					secret: (w && typeof w.secret === "string") ? w.secret : "",
					events: asArray(w && w.events),
					enabled: !(w && w.enabled === false),
					// 与 draftRows 保持一致：任何构造 webhook 行的路径都做旧预设升级，
					// 避免「某条路径漏迁移 → 又按旧折叠格式推送」。
					template: migrateTemplate((w && typeof w.template === "string" && w.template) || DEFAULT_TEMPLATE, w && w.channel)
				};
			});
		} else {
			out.webhooks = asArray((patch && Array.isArray(patch.webhooks)) ? patch.webhooks : (base && Array.isArray(base.webhooks) ? base.webhooks : []));
		}
		var wdBase = defaultWatchdogConfig();
		var wdIn = out.watchdog && typeof out.watchdog === "object" && !Array.isArray(out.watchdog) ? out.watchdog : {};
		out.watchdog = {
			enabled: wdIn.enabled === true,
			stallMs: typeof wdIn.stallMs === "number" && isFinite(wdIn.stallMs) && wdIn.stallMs >= 0 ? wdIn.stallMs : wdBase.stallMs,
			toolLoopThreshold: typeof wdIn.toolLoopThreshold === "number" && isFinite(wdIn.toolLoopThreshold) && wdIn.toolLoopThreshold >= 0 ? wdIn.toolLoopThreshold : wdBase.toolLoopThreshold,
			compactionLoopThreshold: typeof wdIn.compactionLoopThreshold === "number" && isFinite(wdIn.compactionLoopThreshold) && wdIn.compactionLoopThreshold >= 0 ? wdIn.compactionLoopThreshold : wdBase.compactionLoopThreshold,
			compactionWindowMs: typeof wdIn.compactionWindowMs === "number" && isFinite(wdIn.compactionWindowMs) && wdIn.compactionWindowMs >= 0 ? wdIn.compactionWindowMs : wdBase.compactionWindowMs,
			cooldownMs: typeof wdIn.cooldownMs === "number" && isFinite(wdIn.cooldownMs) && wdIn.cooldownMs >= 0 ? wdIn.cooldownMs : wdBase.cooldownMs
		};
		var toggles = {};
		if (out.eventToggles && typeof out.eventToggles === "object" && !Array.isArray(out.eventToggles)) {
			for (var ti = 0; ti < EVENT_TOGGLE_KINDS.length; ti++) {
				var tk = EVENT_TOGGLE_KINDS[ti].value;
				if (typeof out.eventToggles[tk] === "boolean") toggles[tk] = out.eventToggles[tk];
			}
		}
		out.eventToggles = toggles;
		out.routingRules = asArray(out.routingRules).filter(function (r) {
			return r && typeof r === "object" && !Array.isArray(r);
		}).map(function (r) {
			return {
				id: typeof r.id === "string" && r.id ? r.id : uid(),
				name: typeof r.name === "string" ? r.name : "",
				enabled: r.enabled !== false,
				cwdPattern: typeof r.cwdPattern === "string" ? r.cwdPattern : "",
				keyword: typeof r.keyword === "string" ? r.keyword : "",
				events: asArray(r.events),
				action: (r.action === "allow" || r.action === "mute" || r.action === "desktop-only" || r.action === "webhooks-only") ? r.action : "allow",
				webhookIds: asArray(r.webhookIds)
			};
		});
		return out;
	}
	function readLocalConfig() {
		try {
			var raw = (typeof globalScope !== "undefined" && globalScope.localStorage) ?
				globalScope.localStorage.getItem(STORAGE_KEY) : null;
			return raw ? mergeConfig(null, JSON.parse(raw)) : null;
		} catch (e) { return null; }
	}
	function writeLocalConfig(cfg) {
		try {
			if (typeof globalScope === "undefined" || !globalScope.localStorage) return false;
			var clean = {
				enabled: cfg.enabled, toast: cfg.toast, sound: cfg.sound,
				volume: cfg.volume, autoFocus: cfg.autoFocus,
				attentionHiddenOnly: cfg.attentionHiddenOnly, doneHiddenOnly: cfg.doneHiddenOnly,
				doneNotifyMode: cfg.doneNotifyMode,
				currentQuiet: cfg.currentQuiet, minIntervalMs: cfg.minIntervalMs,
				minTurnDurationMs: clampMs(cfg.minTurnDurationMs),
				reAlertMs: cfg.reAlertMs, blinkFallback: cfg.blinkFallback,
				language: cfg.language, quietHours: {
					enabled: !!cfg.quietHours.enabled,
					start: cfg.quietHours.start || "23:00",
					end: cfg.quietHours.end || "08:00"
				},
				scheduleBypassQuietHours: !!cfg.scheduleBypassQuietHours,
				skipSubagents: cfg.skipSubagents,
				subagentFilterMode: cfg.subagentFilterMode || (cfg.skipSubagents === false ? "none" : (cfg.skipSubagents === true ? "all" : "done-only")),
				skipImManagedWebhooks: cfg.skipImManagedWebhooks !== false,
				jobEvents: cfg.jobEvents,
				accountAlerts: cfg.accountAlerts !== false,
				hostNotify: !!cfg.hostNotify,
				awayDigest: cfg.awayDigest !== false,
				allowPrivateWebhookUrls: !!cfg.allowPrivateWebhookUrls,
				agentNotifyTool: cfg.agentNotifyTool !== false,
				watchdog: cfg.watchdog || defaultWatchdogConfig(),
				eventToggles: cfg.eventToggles || {},
				routingRules: asArray(cfg.routingRules),
				apiToken: cfg.apiToken,
				webhooks: webhooksPayload(cfg.webhooks)
			};
			globalScope.localStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
			// localStorage writes do not dispatch storage events to the same window.
			// Keep the running notification client in sync with successfully saved preferences.
			var api = currentConfigApi();
			if (api && typeof api.setConfig === "function") api.setConfig(clean);
			return true;
		} catch (e) { return false; }
	}

	// ---- Webhook 行草案（带 _ 前缀的内部字段，保存时剔除）----
	// 稳定行标识：host 用它把被打码的 secret 回填到**正确的那一行**（issue #10）。
	// 服务端已给 id 就沿用；没有（新增行 / 旧数据）才生成，随后随保存一并落盘。
	function draftRows(list, prevRows) {
		var prev = asArray(prevRows);
		var keyById = {};
		for (var i = 0; i < prev.length; i++) {
			if (prev[i] && typeof prev[i].id === "string" && prev[i].id && prev[i]._key) {
				keyById[prev[i].id] = prev[i]._key;
			}
		}
		return asArray(list).map(function (w, idx) {
			var id = (w && typeof w.id === "string" && w.id) ? w.id : uid();
			var key = keyById[id] || (prev[idx] && prev[idx]._key && (!prev[idx].id || prev[idx].id === id) ? prev[idx]._key : id);
			return {
				_key: key,
				id: id,
				name: (w && w.name) || "",
				channel: (w && w.channel) || "generic",
				url: (w && w.url) || "",
				chatId: (w && typeof w.chatId === "string") ? w.chatId : "",
				secret: (w && typeof w.secret === "string") ? w.secret : "",
				_secretDirty: false,
				events: asArray(w && w.events),
				enabled: !(w && w.enabled === false),
				// 旧预设原文自动升级到当前版（模板由插件维护，不是用户内容；见 LEGACY_PRESETS）
				template: migrateTemplate((w && typeof w.template === "string" && w.template) || DEFAULT_TEMPLATE, w && w.channel)
			};
		});
	}
	function webhooksPayload(rows) {
		return asArray(rows).map(function (r) {
			var payload = {
				id: r.id || r._key || uid(),
				name: r.name || "",
				channel: r.channel || "generic",
				url: r.url || "",
				secret: r._secretDirty ? (r.secret || "") : (typeof r.secret === "string" ? r.secret : ""),
				events: asArray(r.events),
				enabled: !(r.enabled === false),
				template: (typeof r.template === "string" && r.template) || DEFAULT_TEMPLATE
			};
			if (typeof r.chatId === "string" && r.chatId.trim() !== "") {
				payload.chatId = r.chatId.trim();
			}
			return payload;
		});
	}

	// ---- 同源 fetch（含 JSON content-type 与错误细节）----
	function jsonFetch(url, init) {
		var headers = { Accept: "application/json" };
		if (init && init.body) headers["Content-Type"] = "application/json";
		var opts = Object.assign({}, init, { headers: Object.assign({}, init && init.headers, headers) });
		return (typeof globalScope !== "undefined" && globalScope.fetch ? globalScope.fetch(url, opts) : fetch(url, opts))
			.then(function (res) {
				if (!res || !res.ok) {
					var err = new Error("HTTP " + (res ? res.status : 0));
					err.status = res ? res.status : 0;
					err.statusText = res ? res.statusText : "";
					return res && res.json ? res.json().then(function (d) {
						err.detail = d;
						throw err;
					}, function () { throw err; }) : Promise.reject(err);
				}
				return res.json();
			});
	}

	// ---- 样式（幂等注入 + 引用计数清理；DSH v0.2.3+ 卸载/HMR 不再代删插件 <style>）----
	var STYLE_TAG_ID = "dsh-pharos-settings-style";
	var SETTINGS_CSS = [
		".pharos-settings{max-width:760px;display:flex;flex-direction:column;gap:14px;color:var(--dsw-alias-label-primary,var(--dsh-text-primary,#24292f));color-scheme:light dark}",
		// 顶级分区自绘页面标题（壳不画标题）；字号/字重/行高对齐 ui-settings-models 的 .title
		// 与 dshmarket 的 .title（16px / 500 / 24），使本页在设置里不显得是外来者。
		".pharos-settings .pharos-title{margin:0;font-size:16px;font-weight:500;line-height:24px;color:var(--dsw-alias-label-primary,var(--dsh-text-primary,#24292f))}",
		// 标题行：标题 + 包名 + 版本徽章（对标 dshmarket / dsh-better-sidebar 的标题行）
		".pharos-settings .pharos-titleRow{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
		".pharos-settings .pharos-pkg{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,var(--dsh-text-muted,#8c959f))}",
		".pharos-settings .pharos-ver{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,var(--dsh-text-muted,#8c959f));border:1px solid var(--dsw-alias-border-l2,var(--dsh-border-subtle,#d8dee4));border-radius:999px;padding:0 7px}",
		".pharos-settings .pharos-h{display:block;font-size:13px;font-weight:600;line-height:20px;margin:6px 0 8px;color:var(--dsw-alias-label-secondary,var(--dsh-text-secondary,#57606a))}",
		".pharos-settings .pharos-field{display:flex;align-items:center;gap:8px;min-height:30px;font-size:13px;line-height:20px}",
		".pharos-settings .pharos-field input[type=text],.pharos-settings .pharos-field input[type=number],.pharos-settings .pharos-field input[type=time],.pharos-settings .pharos-field input[type=password],.pharos-settings .pharos-field select,.pharos-settings .pharos-field textarea{background:var(--dsw-alias-field-bg,var(--dsh-surface-input,#fff));color:var(--dsw-alias-label-primary,var(--dsh-text-primary,#24292f));border:1px solid var(--dsw-alias-border-l1,var(--dsh-border-default,#d0d7de));border-radius:6px;padding:4px 8px;font:inherit}",
		".pharos-settings .pharos-field input[type=range]{flex:0 0 140px}",
		// 标签不得被控件挤压：.pharos-field 是 flex，控件（尤其 option 文案长的 select）
		// 会撑大并把标签压成逐字竖排。v0.6.1 的「完成」提醒时机三档下拉即栽在此处。
		".pharos-settings .pharos-field>span:first-child{flex:0 0 auto}",
		".pharos-settings .pharos-field select{flex:0 0 auto;max-width:100%}",
		".pharos-settings .pharos-field label{display:inline-flex;align-items:center;gap:6px;cursor:pointer}",
		".pharos-settings .pharos-hint{color:var(--dsw-alias-label-tertiary,var(--dsh-text-muted,#8c959f));font-size:12px;line-height:18px;margin:2px 0 0}",
		".pharos-settings .pharos-card{border:1px solid var(--dsw-alias-border-l2,var(--dsh-border-subtle,#d8dee4));border-radius:8px;padding:10px 12px;display:flex;flex-direction:column;gap:8px}",
		".pharos-settings .pharos-card-head{display:flex;align-items:center;gap:10px}",
		".pharos-settings .pharos-card-head input[type=text]{flex:1}",
		".pharos-settings .pharos-events{display:flex;flex-wrap:wrap;gap:4px 12px}",
		".pharos-settings .pharos-events label{display:inline-flex;align-items:center;gap:4px;cursor:pointer}",
		".pharos-settings button.pharos-btn,.pharos-settings button.pharos-btn-sm{background:var(--dsw-alias-button-primary-bg,var(--dsw-alias-state-business-primary,var(--dsh-accent,#0969da)));color:#fff;border:0;border-radius:6px;padding:5px 12px;font-size:13px;cursor:pointer}",
		".pharos-settings button.pharos-btn:hover,.pharos-settings button.pharos-btn-sm:hover{opacity:.9}",
		".pharos-settings button.pharos-btn[disabled],.pharos-settings button.pharos-btn-sm[disabled]{opacity:.5;cursor:default}",
		".pharos-settings button.pharos-btn-ghost,.pharos-settings button.pharos-btn-sm.pharos-btn-ghost{background:transparent;color:var(--dsw-alias-label-primary,var(--dsh-text-primary,#24292f))}",
		".pharos-settings .pharos-status{display:inline-flex;align-items:center;gap:6px;font-size:12px;padding:3px 10px;border-radius:999px}",
		".pharos-settings .pharos-status.ok{background:rgba(46,160,67,.15);color:var(--dsw-alias-state-success,#1a7f37)}",
		".pharos-settings .pharos-status.offline{background:rgba(248,81,73,.15);color:var(--dsw-alias-state-danger,#cf222e)}",
		".pharos-settings .pharos-status.loading{background:rgba(9,105,218,.12);color:var(--dsw-alias-state-business-primary,#0969da)}",
		".pharos-settings .pharos-banner{border:1px solid rgba(248,81,73,.4);background:rgba(248,81,73,.08);color:var(--dsw-alias-state-danger,#cf222e);border-radius:8px;padding:8px 12px;font-size:13px}",
		".pharos-settings .pharos-notice{font-size:13px;min-height:20px}",
		".pharos-settings .pharos-notice.ok{color:var(--dsw-alias-state-success,#1a7f37)}",
		".pharos-settings .pharos-notice.err{color:var(--dsw-alias-state-danger,#cf222e)}",
		".pharos-settings textarea.pharos-template{width:100%;min-height:56px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;resize:vertical}",
		".pharos-settings pre.pharos-debug{background:var(--dsw-alias-field-bg,var(--dsh-surface-subtle,#f6f8fa));border:1px solid var(--dsw-alias-border-l1,var(--dsh-border-default,#d0d7de));border-radius:6px;padding:8px;font-size:11px;line-height:16px;max-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-all;margin:0}",
		".pharos-settings .pharos-tests{display:flex;flex-wrap:wrap;gap:8px}",
		// v0.6.2 模板预设单选：三档横排 + 仅「自定义」才展开编辑区
		".pharos-settings .pharos-template-block{display:flex;flex-direction:column;gap:8px;flex:1 1 auto;min-width:0}",
		".pharos-settings .pharos-radio-row{display:flex;gap:10px;flex:0 0 auto;align-items:center}",
		".pharos-settings .pharos-radio{display:inline-flex;align-items:center;gap:4px;cursor:pointer;white-space:nowrap}",
		".pharos-settings .pharos-radio input{margin:0}",
		".pharos-settings .pharos-tests button.pharos-btn-sm{background:transparent;color:var(--dsw-alias-label-primary,var(--dsh-text-primary,#24292f));border:1px solid var(--dsw-alias-border-l2,var(--dsh-border-subtle,#d8dee4))}",
		".pharos-settings .pharos-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}",
		// Issue #46: plugins.detail.section 运行态健康检查卡片
		".pharos-health-card{border:1px solid var(--dsw-alias-border-l2,var(--dsh-border-subtle,#d8dee4));border-radius:8px;padding:10px 12px;display:flex;flex-direction:column;gap:8px;color:var(--dsw-alias-label-primary,var(--dsh-text-primary,#24292f));font-size:12px;line-height:18px}",
		".pharos-health-card .pharos-health-head{display:flex;align-items:center;justify-content:space-between;gap:8px}",
		".pharos-health-card .pharos-health-title{font-size:13px;font-weight:600;color:var(--dsw-alias-label-secondary,var(--dsh-text-secondary,#57606a))}",
		".pharos-health-card .pharos-health-grid{display:flex;flex-wrap:wrap;gap:6px 12px}",
		".pharos-health-card .pharos-health-item{display:inline-flex;align-items:center;gap:6px;padding:2px 8px;border-radius:999px;background:var(--dsw-alias-field-bg,var(--dsh-surface-subtle,rgba(127,127,127,.08)));border:1px solid var(--dsw-alias-border-l2,var(--dsh-border-subtle,#d8dee4))}",
		".pharos-health-card .pharos-health-k{color:var(--dsw-alias-label-tertiary,var(--dsh-text-muted,#8c959f))}",
		".pharos-health-card .pharos-health-v{font-weight:500;color:var(--dsw-alias-label-primary,var(--dsh-text-primary,#24292f))}",
		".pharos-health-card button.pharos-health-refresh{background:transparent;color:var(--dsw-alias-label-primary,var(--dsh-text-primary,#24292f));border:1px solid var(--dsw-alias-border-l2,var(--dsh-border-subtle,#d8dee4));border-radius:6px;padding:2px 8px;font-size:12px;cursor:pointer}",
		// Issue #45: 显式暗色主题（来自宿主 useTheme().active.colorScheme === 'dark'）对比度微调
		".pharos-settings[data-pharos-theme=\"dark\"]{color:var(--dsw-alias-label-primary,var(--dsh-text-primary,#e3e8ef))}",
		".pharos-settings[data-pharos-theme=\"dark\"] .pharos-card,.pharos-health-card[data-pharos-theme=\"dark\"]{border-color:var(--dsw-alias-border-l2,var(--dsh-border-subtle,#303846))}",
		".pharos-settings[data-pharos-theme=\"dark\"] .pharos-field input[type=text],.pharos-settings[data-pharos-theme=\"dark\"] .pharos-field input[type=number],.pharos-settings[data-pharos-theme=\"dark\"] .pharos-field input[type=time],.pharos-settings[data-pharos-theme=\"dark\"] .pharos-field input[type=password],.pharos-settings[data-pharos-theme=\"dark\"] .pharos-field select,.pharos-settings[data-pharos-theme=\"dark\"] .pharos-field textarea{background:var(--dsw-alias-field-bg,var(--dsh-surface-input,#1e2530));color:var(--dsw-alias-label-primary,var(--dsh-text-primary,#e3e8ef));border-color:var(--dsw-alias-border-l1,var(--dsh-border-default,#38404e))}",
		".pharos-settings[data-pharos-theme=\"dark\"] .pharos-field select option{background:var(--dsw-alias-field-bg,var(--dsh-surface-input,#1e2530));color:var(--dsw-alias-label-primary,var(--dsh-text-primary,#e3e8ef))}",
		".pharos-settings[data-pharos-theme=\"dark\"] pre.pharos-debug{background:var(--dsw-alias-field-bg,var(--dsh-surface-subtle,#171c26));border-color:var(--dsw-alias-border-l1,var(--dsh-border-default,#333c4a));color:var(--dsw-alias-label-secondary,var(--dsh-text-secondary,#cdd3db))}",
		".pharos-health-card[data-pharos-theme=\"dark\"]{color:var(--dsw-alias-label-primary,var(--dsh-text-primary,#e3e8ef))}",
		".pharos-health-card[data-pharos-theme=\"dark\"] .pharos-health-item{background:var(--dsw-alias-field-bg,var(--dsh-surface-subtle,#1e2530));border-color:var(--dsw-alias-border-l2,var(--dsh-border-subtle,#303846))}",
		// 深色模式：--dsw-alias-* 缺省时表单控件不再回退白底（原回退 #fff/#24292f 导致
		// 深色下 select 白底、option 弹层无法辨识）；沿用变量名、换深色回退值。
		"@media (prefers-color-scheme:dark){.pharos-settings .pharos-field input[type=text],.pharos-settings .pharos-field input[type=number],.pharos-settings .pharos-field input[type=time],.pharos-settings .pharos-field input[type=password],.pharos-settings .pharos-field select,.pharos-settings .pharos-field textarea{background:var(--dsw-alias-field-bg,#1e2530);color:var(--dsw-alias-label-primary,#e3e8ef);border-color:var(--dsw-alias-border-l1,#38404e)}.pharos-settings .pharos-field select option{background:var(--dsw-alias-field-bg,#1e2530);color:var(--dsw-alias-label-primary,#e3e8ef)}.pharos-settings pre.pharos-debug{background:var(--dsw-alias-field-bg,#171c26);border-color:var(--dsw-alias-border-l1,#333c4a);color:var(--dsw-alias-label-secondary,#cdd3db)}}"
	].join("");
	var styleMountCount = 0;
	function ensureStyle() {
		styleMountCount++;
		var released = false;
		try {
			var doc = typeof document !== "undefined" ? document : (globalScope && globalScope.document);
			if (doc && doc.head) {
				var existing = (typeof doc.getElementById === "function" && doc.getElementById(STYLE_TAG_ID)) ||
					(typeof doc.querySelector === "function" && doc.querySelector("style[data-plugin-css=\"pharos-settings-view\"]"));
				if (!existing) {
					var tag = doc.createElement("style");
					tag.id = STYLE_TAG_ID;
					if (typeof tag.setAttribute === "function") {
						tag.setAttribute("data-plugin", "dsh-pharos");
						tag.setAttribute("data-plugin-css", "pharos-settings-view");
					}
					tag.textContent = SETTINGS_CSS;
					doc.head.appendChild(tag);
				}
			}
		} catch (e) { /* 样式失败不阻塞表单 */ }
		return function disposeStyle() {
			if (released) return;
			released = true;
			styleMountCount = Math.max(0, styleMountCount - 1);
			if (styleMountCount > 0) return;
			try {
				var doc = typeof document !== "undefined" ? document : (globalScope && globalScope.document);
				if (!doc) return;
				var tag = (typeof doc.getElementById === "function" && doc.getElementById(STYLE_TAG_ID)) ||
					(typeof doc.querySelector === "function" && doc.querySelector("style[data-plugin-css=\"pharos-settings-view\"]"));
				if (tag) {
					if (tag.parentNode && typeof tag.parentNode.removeChild === "function") tag.parentNode.removeChild(tag);
					else if (typeof tag.remove === "function") tag.remove();
				}
			} catch (e) { /* 清理失败不影响卸载 */ }
		};
	}

	function readColorScheme(props) {
		var colorScheme = null;
		try {
			if (props && typeof props.useTheme === "function") {
				colorScheme = props.useTheme(function (s) {
					return s && s.active && s.active.colorScheme ? s.active.colorScheme : null;
				});
			}
		} catch (e) { colorScheme = null; }
		return colorScheme;
	}

	// ---- 视图组件（React 函数组件；renderSlot 渲染，hooks 可用）----
	function PharosSettingsView(props) {
		var React = getReact();
		var useState = React.useState;
		var useEffect = React.useEffect;
		var useRef = React.useRef || function (init) { return { current: init }; };
		var colorScheme = readColorScheme(props);

		var initial = readLocalConfig() || defaultConfig();
		var [cfg, setCfg] = useState(initial);
		var [webhooks, setWebhooks] = useState([]);
		var [hostState, setHostState] = useState("loading"); // loading | ok | offline
		var [notice, setNotice] = useState({ text: "", kind: "" });
		var [saving, setSaving] = useState(false);
		var [debugLines, setDebugLines] = useState([]);
		var [tokenMode, setTokenMode] = useState("keep"); // keep | set | clear
		var [tokenDraft, setTokenDraft] = useState("");
		var [webhookFailures, setWebhookFailures] = useState([]);
		var [resetUndo, setResetUndo] = useState(null);
		var [notifPerm, setNotifPerm] = useState(function () {
			try {
				if (globalScope && globalScope.Notification && typeof globalScope.Notification.permission === "string") {
					return globalScope.Notification.permission;
				}
			} catch (e) { /* ignore */ }
			return "unknown";
		});
		var [nativeCapable, setNativeCapable] = useState(false);
		var [hostNotifySupported, setHostNotifySupported] = useState(false);
		var [hostPlatform, setHostPlatform] = useState("");
		var [inboxItems, setInboxItems] = useState([]);
		var [inboxUnread, setInboxUnread] = useState(0);
		var isWindowsPlatform = (function () {
			if (nativeCapable) return true;
			try {
				var nav = (globalScope && globalScope.navigator) || (typeof navigator !== "undefined" ? navigator : null);
				var ua = String((nav && (nav.platform || nav.userAgent)) || "");
				return /win/i.test(ua);
			} catch (e) { return false; }
		})();
		// v0.6.2：显式点过「自定义」的 webhook 行 key 集合。
		// 为什么需要它：templatePresetOf 按**内容全等**判档，而「切到自定义」那一刻
		// row.template 内容仍等于某个预设 → 立刻被判回该预设 → 界面弹回简洁/详细，
		// 用户永远进不去自定义（真机 bug）。这里只记 UI 意图、不落盘；
		// 一旦用户真改了模板，内容不再是预设，判定自然接管。
		var [customRows, setCustomRows] = useState({});
		// v0.6.2：自定义模板草稿（行 key → 最后一次编辑的内容），仅存内存。
		// 为什么需要：切到「简洁/详细」会把 template 覆写成预设原文，若不留草稿，
		// 用户切去预设看一眼再切回来，自己写的模板就没了（与「配置丢失」同类体验问题）。
		var [customDraft, setCustomDraft] = useState({});
		var [stats, setStats] = useState(null); // M2：最近一轮当轮统计（{durationMs,tokens,cacheHitRate,tps,...}）
		var [configLoadError, setConfigLoadError] = useState(null); // #79：坏 JSON 启动时暴露的错误与备份路径
		var [inboxState, setInboxState] = useState("loading"); // #85: loading | ok | error
		var [inboxBusy, setInboxBusy] = useState(false);
		var [inboxTotal, setInboxTotal] = useState(0); // #86: 总条数
		var [inboxHasMore, setInboxHasMore] = useState(false);
		var inboxLoadedRef = useRef(0);
		var inboxReqSeqRef = useRef(0);
		var inboxStateRef = useRef(inboxState);
		inboxStateRef.current = inboxState;
		var inboxBusyRef = useRef(inboxBusy);
		inboxBusyRef.current = inboxBusy;
		var hostStateRef = useRef(hostState);
		hostStateRef.current = hostState;

		var INBOX_PAGE_SIZE = 20;
		var NON_NAV_INBOX_SIDS = { digest: 1, account: 1, agents: 1, unknown: 1, job: 1, workflow: 1, console: 1, settings: 1 };
		function pad2(n) { return String(n).padStart(2, "0"); }
		function formatInboxTime(ts) {
			if (typeof ts !== "number" || !isFinite(ts)) return "";
			var d = new Date(ts);
			return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate())
				+ " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
		}
		function inboxKindLabel(kind, l) {
			var raw = String(kind || "");
			if (!raw) return "";
			var dict = STR[l] || STR.zh;
			var key = "ev_" + raw.replace(/-/g, "_");
			return Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : raw;
		}
		function isNavigableInboxSession(sid) {
			return typeof sid === "string" && sid !== "" && !Object.prototype.hasOwnProperty.call(NON_NAV_INBOX_SIDS, sid);
		}

		function debugLog(line) {
			// ⚠️ 必须用**本地**时间：toISOString() 给的是 UTC，会比本地时间差一个时区
			// （东八区就差 8 小时）——用户看到 08:45 而实际是 16:45，误以为日志有问题。
			var now = new Date();
			var ts = String(now.getHours()).padStart(2, "0") + ":" +
				String(now.getMinutes()).padStart(2, "0") + ":" +
				String(now.getSeconds()).padStart(2, "0");
			setDebugLines(function (prev) {
				var next = prev.concat("[" + ts + "] " + line);
				return next.length > DEBUG_CAP ? next.slice(next.length - DEBUG_CAP) : next;
			});
		}
		function traceError(where, err) {
			var msg = err && err.message ? err.message : String(err);
			if (err && err.detail && typeof err.detail === "object") msg += " " + JSON.stringify(err.detail);
			debugLog(where + " 失败 → " + msg);
		}

		function fetchWebhookFailures(checkAlive) {
			if (!globalScope || !globalScope.fetch) return Promise.resolve();
			return jsonFetch(pharosApiUrl("webhooks/failures")).then(function (data) {
				if (checkAlive && !checkAlive()) return;
				setWebhookFailures(asArray(data && data.failures));
			}, function () { /* 失败端点可选 */ });
		}

		function fetchInbox(checkAlive, opts) {
			if (!globalScope || !globalScope.fetch) {
				setInboxState("error");
				return Promise.resolve();
			}
			opts = opts || {};
			var append = opts.append === true;
			var silent = opts.silent === true;
			var seq = (inboxReqSeqRef.current = (inboxReqSeqRef.current || 0) + 1);
			var offset = typeof opts.offset === "number" && opts.offset >= 0 ? Math.floor(opts.offset) : 0;
			var baseLimit = inboxLoadedRef.current > INBOX_PAGE_SIZE ? Math.min(inboxLoadedRef.current, 100) : INBOX_PAGE_SIZE;
			var limit = typeof opts.limit === "number" && opts.limit > 0 ? Math.floor(opts.limit) : baseLimit;
			if (append) setInboxBusy(true);
			else if (!silent) setInboxState("loading");
			var url = pharosApiUrl("inbox") + "?limit=" + encodeURIComponent(String(limit)) + "&offset=" + encodeURIComponent(String(offset));
			return jsonFetch(url).then(function (data) {
				if (checkAlive && !checkAlive()) return;
				if (seq !== inboxReqSeqRef.current) {
					if (append) setInboxBusy(false);
					return;
				}
				var incoming = asArray(data && data.items);
				if (append) {
					setInboxItems(function (prev) {
						var seen = {};
						var out = prev.slice();
						for (var i = 0; i < out.length; i++) if (out[i] && out[i].id) seen[out[i].id] = true;
						for (var j = 0; j < incoming.length; j++) {
							var it = incoming[j];
							if (!it || !it.id || !seen[it.id]) {
								if (it && it.id) seen[it.id] = true;
								out.push(it);
							}
						}
						inboxLoadedRef.current = out.length;
						return out;
					});
					setInboxBusy(false);
				} else {
					inboxLoadedRef.current = incoming.length;
					setInboxItems(incoming);
				}
				setInboxUnread(typeof (data && data.unreadCount) === "number" ? data.unreadCount : 0);
				setInboxTotal(typeof (data && data.total) === "number" ? data.total : incoming.length);
				setInboxHasMore(data && typeof data.hasMore === "boolean" ? data.hasMore : false);
				setInboxState("ok");
			}, function (err) {
				if (checkAlive && !checkAlive()) return;
				if (seq !== inboxReqSeqRef.current) {
					if (append) setInboxBusy(false);
					return;
				}
				traceError("GET inbox", err);
				if (append) {
					setInboxBusy(false);
					setNotice({ key: "noticeInboxActionFailed", vars: { error: (err && err.message) ? err.message : String(err) }, kind: "err" });
				} else if (!silent || inboxStateRef.current !== "ok") {
					setInboxState("error");
				}
			});
		}

		function markInboxRead(ids) {
			if (inboxBusy || !globalScope || !globalScope.fetch) return;
			setInboxBusy(true);
			jsonFetch(pharosApiUrl("inbox/read"), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ ids: ids === undefined ? "all" : ids })
			}).then(function () {
				setInboxBusy(false);
				return fetchInbox(null, { silent: true });
			}, function (err) {
				setInboxBusy(false);
				traceError("POST inbox/read", err);
				setNotice({ key: "noticeInboxActionFailed", vars: { error: (err && err.message) ? err.message : String(err) }, kind: "err" });
			});
		}

		function clearInbox() {
			if (inboxBusy || !globalScope || !globalScope.fetch) return;
			setInboxBusy(true);
			jsonFetch(pharosApiUrl("inbox"), { method: "DELETE" }).then(function () {
				inboxReqSeqRef.current = (inboxReqSeqRef.current || 0) + 1;
				inboxLoadedRef.current = 0;
				setInboxItems([]);
				setInboxUnread(0);
				setInboxTotal(0);
				setInboxHasMore(false);
				setInboxState("ok");
				setInboxBusy(false);
			}, function (err) {
				setInboxBusy(false);
				traceError("DELETE inbox", err);
				setNotice({ key: "noticeInboxActionFailed", vars: { error: (err && err.message) ? err.message : String(err) }, kind: "err" });
			});
		}

		function runInboxDigest() {
			if (inboxBusy || !globalScope || !globalScope.fetch) return;
			setInboxBusy(true);
			jsonFetch(pharosApiUrl("inbox/digest"), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}"
			}).then(function (res) {
				setInboxBusy(false);
				var count = res && typeof res.count === "number" ? res.count : 0;
				if (res && res.delivered === false && count > 0) {
					setNotice({ key: "noticeDigestSuppressed", vars: { reason: String(res.reason || "suppressed") }, kind: "err" });
				} else if (count > 0) {
					setNotice({ key: "noticeDigestSent", vars: { n: count }, kind: "ok" });
				} else {
					setNotice({ key: "noticeDigestEmpty", kind: "ok" });
				}
				return fetchInbox(null, { silent: true });
			}, function (err) {
				setInboxBusy(false);
				traceError("POST inbox/digest", err);
				setNotice({ key: "noticeInboxActionFailed", vars: { error: (err && err.message) ? err.message : String(err) }, kind: "err" });
			});
		}

		// ---- 初载：GET /config（host 权威）→ 失败回退 localStorage 偏好层 ----
		useEffect(function () {
			var alive = true;
			var configUrl = pharosApiUrl("config");
			debugLog("载入 " + configUrl + " …");
			jsonFetch(configUrl)
				.then(function (server) {
					if (!alive) return;
					if (server && server.desktopNativeNotifications === true) setNativeCapable(true);
					if (server && server.hostNotifySupported === true) setHostNotifySupported(true);
					if (server && typeof server.hostPlatform === "string") setHostPlatform(server.hostPlatform);
					setConfigLoadError(server && server.configLoadError ? server.configLoadError : null);
					var merged = mergeConfig(null, server);
					setCfg(merged);
					setWebhooks(function (prev) { return draftRows(merged.webhooks, prev); });
					setHostState("ok");
					debugLog("host 在线：config 载入（apiToken=" + (merged.apiToken ? MASK : "(空)") + "）");
					// 旧预设原文需回写一次：draftRows 只在内存里升级，而**实际推送用的是
					// host 落盘的那份**，不回写则仍按旧格式推送（用户会以为没修好）。
					if (hasLegacyTemplate(merged.webhooks)) {
						debugLog("检测到旧预设模板 → 自动升级并回写");
						scheduleSave();
					}
					fetchWebhookFailures(function () { return alive; });
					fetchInbox(function () { return alive; });
					// 刷新 webhook 独立端点（失败不影响表单）
					return globalScope && globalScope.fetch
						? jsonFetch(pharosApiUrl("webhooks")).then(function (list) {
							if (!alive) return;
							setWebhooks(function (prev) { return draftRows(list, prev); });
						}, function () { /* 独立端点可选 */ })
						: undefined;
				}, function (err) {
					if (!alive) return;
					traceError("GET " + configUrl, err);
					var local = readLocalConfig();
					setCfg(local || defaultConfig());
					setWebhooks([]);
					setHostState("offline");
					setInboxState("error");
					setNotice({ key: "noticeHostOffline", kind: "err" });
					debugLog("host 离线 → 回退 localStorage 配置");
				})
				.catch(function () { /* 各分支已自行消费失败 */ });
			return function () { alive = false; };
		}, []);

		// ---- #98：收件箱实时刷新（监听 SSE 分发的 pharos:inbox-update，300ms 防抖，静默刷新避免闪烁）----
		useEffect(function () {
			var alive = true;
			var timer = null;
			var deferCount = 0;
			var scheduleRefresh = function () {
				if (timer) clearTimeout(timer);
				timer = setTimeout(function () {
					timer = null;
					if (!alive || hostStateRef.current !== "ok") return;
					if (inboxBusyRef.current && deferCount < 10) {
						deferCount += 1;
						scheduleRefresh();
						return;
					}
					deferCount = 0;
					fetchInbox(function () { return alive; }, { silent: true });
				}, 300);
			};
			var onInboxUpdate = function () {
				if (!alive || hostStateRef.current !== "ok") return;
				deferCount = 0;
				scheduleRefresh();
			};
			try {
				if (globalScope && globalScope.document && globalScope.document.addEventListener) {
					globalScope.document.addEventListener("pharos:inbox-update", onInboxUpdate);
				}
			} catch (e) { /* ignore */ }
			return function () {
				alive = false;
				if (timer) clearTimeout(timer);
				try {
					if (globalScope && globalScope.document && globalScope.document.removeEventListener) {
						globalScope.document.removeEventListener("pharos:inbox-update", onInboxUpdate);
					}
				} catch (e) { /* ignore */ }
			};
		}, []);

		// ---- M2：当轮统计订阅（stats() 初读 + pharos:stats 事件 + localStorage 兜底）----
		useEffect(function () {
			function applyStats(next) {
				if (next && typeof next === "object") setStats(next);
			}
			// 初读：configApi.stats() 或 localStorage 兜底
			try {
				var api = globalScope && globalScope.__dshPharos;
				if (api && typeof api.stats === "function") applyStats(api.stats());
			} catch { /* ignore */ }
			var onStats = function (ev) { if (ev && ev.detail) applyStats(ev.detail); };
			try {
				if (globalScope && globalScope.document && globalScope.document.addEventListener) {
					globalScope.document.addEventListener("pharos:stats", onStats);
				}
			} catch { /* ignore */ }
			return function () {
				try {
					if (globalScope && globalScope.document && globalScope.document.removeEventListener) {
						globalScope.document.removeEventListener("pharos:stats", onStats);
					}
				} catch { /* ignore */ }
			};
		}, []);

		function patchConfig(patch) {
			setCfg(function (prev) { return mergeConfig(prev, patch); });
			scheduleSave();
		}

		function updateRow(key, partial) {
			setWebhooks(function (rows) {
				return rows.map(function (r) {
					if (r._key !== key) return r;
					var next = Object.assign({}, r, partial);
					if (Object.prototype.hasOwnProperty.call(partial, "secret")) next._secretDirty = true;
					return next;
				});
			});
			scheduleSave();
		}
		function removeRow(key) {
			setWebhooks(function (rows) {
				var next = rows.filter(function (r) { return r._key !== key; });
				debugLog("删除 webhook 行");
				return next;
			});
			scheduleSave();
		}
		function addRow() {
			setWebhooks(function (rows) {
				debugLog("新增 webhook 行");
				var id = uid();
				return rows.concat([{
					_key: id, id: id, name: "", channel: "generic", url: "",
					secret: "", _secretDirty: true, events: [], enabled: true,
					template: DEFAULT_TEMPLATE
				}]);
			});
			scheduleSave();
		}

		// ---- 令牌取值（v0.6.2 修隐患）----
		// 旧实现 `mode === "set" → return tokenDraft`：选中「设为新值」但还没输入时
		// draft 为空 → 载荷 apiToken="" → 把已存的 token **静默清空**。
		// 字段提示一直写的是「留空 = 保持原值」，此处对齐该语义。
		function tokenValueOf(cfgV, mode, draft) {
			if (mode === "clear") return "";
			if (mode === "set") return draft !== "" ? draft : (cfgV.apiToken || "");
			return cfgV.apiToken || "";
		}
		function tokenPayload() {
			return tokenValueOf(cfg, tokenMode, tokenDraft);
		}
		/** 一次保存的完整载荷（cfg + 令牌 + webhook 行）。纯函数，便于自动保存复用。 */
		function payloadOf(cfgV, rows, mode, draft) {
			return mergeConfig(cfgV, {
				apiToken: tokenValueOf(cfgV, mode, draft),
				webhooks: webhooksPayload(rows)
			});
		}

		// ---- v0.6.2：自动保存（底部「保存设置」按钮已移除）----
		// 改动的唯一出口是 scheduleSave()：用户每改一处就重置 800ms 计时器，
		// 停止操作后落盘一次。
		//
		// ⚠️ 为什么不用「监听 cfg/webhooks 变化就保存」：保存成功后服务端会回填
		//    setCfg/setWebhooks，那本身就是一次状态变化 → 又会触发保存 → **无限循环**。
		//    改为显式 dirty 标记后，只有**用户动作**才置脏；回填不置脏，循环从根上不存在。
		//
		// ⚠️ saveBox.latest 是「最新状态快照」：计时器回调在 800ms 后才跑，
		//    若闭包捕获旧 cfg 会写回过期数据（用户刚点的勾又被取消）。故每次渲染刷新它。
		var [saveBox] = useState(function () {
			return { timer: null, dirty: false, unmounted: false, latest: null };
		});
		saveBox.latest = { cfg: cfg, webhooks: webhooks, tokenMode: tokenMode, tokenDraft: tokenDraft, hostState: hostState };

		function scheduleSave() {
			saveBox.dirty = true;
			if (saveBox.timer) clearTimeout(saveBox.timer);
			saveBox.timer = setTimeout(function () {
				saveBox.timer = null;
				if (!saveBox.dirty || saveBox.unmounted) return;
				saveBox.dirty = false;
				persist("auto");
			}, AUTO_SAVE_MS);
		}

		/** 落盘：host 在线走 PUT，否则只写本地偏好层。 */
		function persist(trigger, extraPayload) {
			var L = saveBox.latest;
			if (!L) return;
			// 初载未完成时表单还没渲染；保留 dirty 并重排计时器，避免改动被静默丢弃（#26）
			if (L.hostState === "loading") { saveBox.dirty = true; scheduleSave(); return; }
			var payload = payloadOf(L.cfg, L.webhooks, L.tokenMode, L.tokenDraft);
			var wirePayload = extraPayload ? Object.assign({}, payload, extraPayload) : payload;
			setSaving(true);
			function saveLocal(why, isError) {
				var ok = writeLocalConfig(payload);
				debugLog((ok ? "已写入 localStorage" : "localStorage 写入失败") + "（" + why + "）");
				if (saveBox.unmounted) return;
				setSaving(false);
				if (isError) {
					setNotice({
						key: ok ? "noticeServerSaveFallback" : "noticeSaveBothFailed",
						kind: "err"
					});
					return;
				}
				setNotice({
					key: ok ? "noticeSavedLocal" : "noticeLocalSaveFailed",
					kind: ok ? "ok" : "err"
				});
			}
			if (L.hostState !== "ok") { saveLocal("host 离线分支", false); return; }
			var configUrl = pharosApiUrl("config");
			debugLog("PUT " + configUrl + " …");
			jsonFetch(configUrl, { method: "PUT", body: JSON.stringify(wirePayload) })
				.then(function (resp) {
					if (saveBox.unmounted) return;
					setConfigLoadError(null);
					var merged = mergeConfig(L.cfg, resp);
					setCfg(merged);
					setWebhooks(function (prev) { return draftRows(merged.webhooks, prev); });
					writeLocalConfig(merged);
					setTokenMode("keep");
					setTokenDraft("");
					setSaving(false);
					var now = new Date();
					var hm = String(now.getHours()).padStart(2, "0") + ":" + String(now.getMinutes()).padStart(2, "0");
					setNotice({ key: "noticeSavedAt", vars: { hm: hm }, kind: "ok" });
					debugLog("PUT ok → 配置已落盘（触发：" + trigger + "）");
					// 刷新独立 webhooks 端点与失败列表（best-effort，失败不影响表单）
					if (globalScope && globalScope.fetch) {
						jsonFetch(pharosApiUrl("webhooks")).then(function (list) {
							if (!saveBox.unmounted) setWebhooks(function (prev) { return draftRows(list, prev); });
						}, function () { /* 可选 */ });
						fetchWebhookFailures(function () { return !saveBox.unmounted; });
					}
				}, function (err) {
					if (saveBox.unmounted) return;
					traceError("PUT " + configUrl, err);
					var errText = String((err && err.message) || err || "");
					if (errText.indexOf("409") !== -1) {
						setSaving(false);
						setNotice({ key: "noticeCorruptBlocked", kind: "err" });
						if (!configLoadError) setConfigLoadError({ error: errText });
						return;
					}
					// PUT 失败不能冒充绿色「已保存」（issue #26）
					saveLocal("PUT 失败退化", true);
				})
				.catch(function () { if (!saveBox.unmounted) setSaving(false); });
		}

		function onForceOverwriteCorrupt() {
			var confirmFn = globalScope && typeof globalScope.confirm === "function" ? globalScope.confirm : null;
			if (confirmFn && !confirmFn(tr("corruptOverwriteConfirm"))) return;
			persist("force-overwrite-corrupt", { forceOverwriteCorrupt: true });
		}

		// 卸载时清掉待落盘计时器，避免对已卸载组件 setState
		useEffect(function () {
			return function () {
				saveBox.unmounted = true;
				if (saveBox.timer) clearTimeout(saveBox.timer);
			};
		}, []);

		function onReset() {
			var confirmFn = (globalScope && globalScope.confirm) || (typeof confirm === "function" ? confirm : null);
			if (typeof confirmFn === "function") {
				var ok = confirmFn(t(resolveLang(cfg), "resetConfirm", { n: webhooks.length }));
				if (!ok) return;
			}
			setResetUndo({ cfg: mergeConfig(null, cfg), webhooks: webhooks.slice() });
			var defaults = defaultConfig();
			setCfg(defaults);
			setWebhooks([]);
			setTokenMode("keep");
			setTokenDraft("");
			setNotice({ key: "noticeResetDone", kind: "ok" });
			debugLog("已重置为默认配置（将自动保存）");
			scheduleSave();
		}

		function onUndoReset() {
			if (!resetUndo) return;
			setCfg(resetUndo.cfg);
			setWebhooks(resetUndo.webhooks);
			setResetUndo(null);
			setNotice({ key: "noticeUndoReset", kind: "ok" });
			debugLog("撤销重置 → 恢复先前快照");
			scheduleSave();
		}

		function onRequestNotifPermission() {
			try {
				if (!globalScope || !globalScope.Notification || typeof globalScope.Notification.requestPermission !== "function") return;
				Promise.resolve(globalScope.Notification.requestPermission()).then(function (res) {
					if (!saveBox.unmounted && typeof res === "string") setNotifPerm(res);
				}, function () {});
			} catch (e) { /* ignore */ }
		}

		// ---- 测试按钮 ----
		function onTest(kind) {
			var api = currentConfigApi();
			debugLog("test(" + kind + ") …");
			if (api && typeof api.test === "function") {
				try {
					var ret = api.test(kind);
					if (ret && typeof ret.then === "function") {
						debugLog("configApi.test(" + kind + ") 已调用（等返回）");
						ret.then(function () {}, function (e) { traceError("configApi.test(" + kind + ")", e); });
					} else {
						// v0.6.1：test() 走 bypass（强制页内 toast + 无视静默策略），
						// 并回显实际触发的 kind —— 这行是「点到底有没有生效」的直接证据。
						debugLog("configApi.test(" + kind + ") 已触发" + (ret ? "，实际 kind=" + ret : "") + " → 看页面右下角页内提示（不走系统通知）");
					}
				} catch (e) { traceError("configApi.test(" + kind + ")", e); }
				return;
			}
			if (kind === "remote") {
				var triggerUrl = pharosApiUrl("trigger");
				debugLog("configApi.test 不可用 → POST " + triggerUrl);
				jsonFetch(triggerUrl, {
					method: "POST",
					body: JSON.stringify({ title: "Pharos 测试", body: "来自设置页的远程测试", sessionId: "settings" })
				}).then(function () { debugLog("remote 测试已推送"); }, function (err) { traceError("POST " + triggerUrl, err); });
				return;
			}
			debugLog("configApi.test 不可用，kind=" + kind + " 无法触发（浏览器半未挂载？尝试刷新 DSH 页面）");
		}
		function onDebugRefresh() {
			var api = currentConfigApi();
			try {
				if (api && typeof api.debug === "function") {
					debugLog("configApi.debug() → " + JSON.stringify(api.debug()));
				} else {
					debugLog("configApi.debug 不可用，仅输出表单状态");
				}
			} catch (e) { traceError("configApi.debug()", e); }
			debugLog("hostState=" + hostState + " cfg.webhooks=" + webhooks.length);
		}

		// ---- 渲染 ----
		var lang = resolveLang(cfg);
		var tr = function (key) { return t(lang, key); };
		var evLabel = function (ev) { return tr("ev_" + ev.value.replace("-", "_")); };
		var chLabel = function (c) { return tr("ch_" + c.value); };
		var testLabel = function (k) { return tr("test_" + k.value.replace("-", "_")); };
		var actLabel = function (a) { return tr("act_" + a.value.replace("-", "_")); };
		if (hostState === "loading") {
			return React.createElement("div", { className: "pharos-settings", "data-pharos-theme": colorScheme || undefined },
				React.createElement("h2", { className: "pharos-title" }, slotLabelOf(lang)),
				React.createElement("p", { className: "pharos-hint" }, tr("loadingConfig")));
		}

		function h(tag, props) {
			var children = Array.prototype.slice.call(arguments, 2);
			if (children.length === 0) return React.createElement(tag, props || null);
			return React.createElement(tag, props || null, children.length === 1 ? children[0] : children);
		}
		function checkbox(labelText, checked, onChange, extra) {
			return h("label", extra || null,
				React.createElement("input", {
					type: "checkbox",
					checked: !!checked,
					onChange: function (e) { onChange(e.target.checked); }
				}),
				labelText);
		}
		function textField(labelText, value, onChange, placeholder, id) {
			var fieldId = id || ("pharos-tf-" + String(labelText).replace(/[^a-zA-Z0-9_-]/g, ""));
			return h("div", { className: "pharos-field" },
				React.createElement("label", { htmlFor: fieldId }, labelText),
				React.createElement("input", {
					id: fieldId,
					type: "text", value: value || "",
					onChange: function (e) { onChange(e.target.value); },
					placeholder: placeholder || ""
				}));
		}

		var statusLabel = hostState === "ok" ? tr("hostOnline") : (hostState === "offline" ? tr("hostOffline") : tr("hostConnecting"));
		var statusClass = hostState === "ok" ? "ok" : (hostState === "offline" ? "offline" : "loading");

		// M2：当轮统计卡片（有 stats 才渲染；各字段按需显示）
		function fmtDuration(ms) {
			if (typeof ms !== "number" || !isFinite(ms) || ms < 0) return null;
			var s = Math.round(ms / 1000);
			if (s < 60) return s + "s";
			var m = Math.floor(s / 60), r = s % 60;
			if (m < 60) return r > 0 ? m + "m " + r + "s" : m + "m";
			var hr = Math.floor(m / 60), mr = m % 60;
			return mr > 0 ? hr + "h " + mr + "m" : hr + "h";
		}
		function statsRows() {
			if (!stats || typeof stats !== "object") return [];
			var rows = [];
			if (typeof stats.sessionTitle === "string" && stats.sessionTitle !== "") rows.push([tr("statSession"), stats.sessionTitle]);
			if (typeof stats.durationMs === "number" && stats.durationMs >= 0) rows.push([tr("statDuration"), fmtDuration(stats.durationMs)]);
			if (typeof stats.tokens === "number" && stats.tokens > 0) rows.push([tr("statTokens"), String(stats.tokens)]);
			if (typeof stats.cacheHitRate === "number" && isFinite(stats.cacheHitRate)) rows.push([tr("statCache"), Math.round(stats.cacheHitRate * 100) + "%"]);
			if (typeof stats.tps === "number" && isFinite(stats.tps) && stats.tps > 0) rows.push([tr("statTps"), stats.tps.toFixed(1) + " tok/s"]);
			return rows;
		}
		var statRows = statsRows();

		var noticeDisplayText = notice.key
			? t(lang, notice.key, notice.vars)
			: (notice.text || (notice.kind === "err" ? tr("saveFailed") : (notice.kind === "ok" ? tr("saved") : tr("autosaveFooter"))));

		return React.createElement("div", { className: "pharos-settings", "data-pharos-theme": colorScheme || undefined },
			h("div", { className: "pharos-titleRow" },
				h("h2", { className: "pharos-title" }, slotLabelOf(lang)),
				h("span", { className: "pharos-pkg" }, PKG_NAME),
				h("span", { className: "pharos-ver" }, "v" + PKG_VERSION)),

			// 顶部状态 + 保存态 + 横幅（仅底部 notice 保留 aria-live，避免读屏重复播报）
			h("div", { className: "pharos-row" },
				h("span", { className: "pharos-status " + statusClass }, statusLabel),
				(saving || notice.kind) ? h("span", {
					className: "pharos-status " + (saving ? "loading" : (notice.kind === "err" ? "offline" : "ok")),
					"data-pharos-save-pill": ""
				}, saving ? tr("saving") : (notice.kind === "err" ? tr("saveFailed") : (notice.key ? noticeDisplayText : tr("saved")))) : null,
				notice.kind === "err" && hostState === "ok"
					? h("button", { className: "pharos-btn-sm", onClick: function () { persist("retry"); }, "data-pharos-retry-save": "" }, tr("retrySave"))
					: null,
				resetUndo
					? h("button", { className: "pharos-btn-sm", onClick: onUndoReset, "data-pharos-undo-reset": "" }, tr("undoReset"))
					: null,
				h("span", { className: "pharos-hint" }, tr("autosaveHint")),
				h("button", { className: "pharos-btn-sm pharos-btn-ghost", onClick: onReset }, tr("resetDefaults"))
			),
			hostState === "offline" ? h("div", { className: "pharos-banner", role: "alert", "aria-live": "assertive" },
				tr("offlineBanner"))
				: null,
			configLoadError ? h("div", { className: "pharos-banner", "data-pharos-corrupt-banner": "1" },
				h("span", null, tr("corruptBanner")),
				configLoadError.backupPath ? h("span", { className: "pharos-hint" }, " " + tr("corruptBackupPrefix") + String(configLoadError.backupPath)) : null,
				" ",
				h("button", { className: "pharos-btn-sm", onClick: onForceOverwriteCorrupt, "data-pharos-overwrite-corrupt": "" }, tr("corruptOverwriteBtn")))
				: null,

			// ⓪ M2：当轮统计卡片（有 stats 才渲染）
			statRows.length > 0 ? h("div", { className: "pharos-card", "data-pharos-stats": "", "aria-live": "polite" },
				h("h3", { className: "pharos-h" }, tr("statsTitle")),
				statRows.map(function (row) {
					return h("div", { key: row[0], className: "pharos-field" },
						h("span", null, row[0] + " "),
						h("span", { className: "pharos-hint" }, row[1]));
				}),
				h("p", { className: "pharos-hint" }, tr("statsHint")))
				: null,

			// ① 主开关 + 通知/音效/音量/自动聚焦/语言
			h("div", { className: "pharos-card" },
				h("h3", { className: "pharos-h" }, tr("sectionBasic")),
				h("div", { className: "pharos-field", "data-pharos-perm": notifPerm },
					h("span", null, tr("notifPerm")),
					h("span", { className: "pharos-status " + (notifPerm === "granted" ? "ok" : (notifPerm === "denied" ? "offline" : "loading")) },
						notifPerm === "granted" ? tr("permGranted") : (notifPerm === "denied" ? tr("permDenied") : (notifPerm === "default" ? tr("permDefault") : tr("permUnknown")))),
					notifPerm === "default"
						? h("button", { className: "pharos-btn-sm", onClick: onRequestNotifPermission, "data-pharos-req-perm": "" }, tr("reqPerm"))
						: null,
					h("span", { className: "pharos-hint" },
						tr("channelPrefix") + (nativeCapable ? tr("channelWinToast") : (notifPerm === "granted" ? tr("channelSystem") : tr("channelInPage")))
						+ (notifPerm === "denied" ? tr("permDeniedHint") : ""))),
				h("div", { className: "pharos-field" }, checkbox(tr("enablePharos"), cfg.enabled, function (v) { patchConfig({ enabled: v }); })),
				h("div", { className: "pharos-field" }, checkbox(tr("systemToast"), cfg.toast, function (v) { patchConfig({ toast: v }); })),
				h("div", { className: "pharos-field", "data-pharos-field": "hostNotify" },
					checkbox(tr("hostNotify"), !!cfg.hostNotify, function (v) { patchConfig({ hostNotify: v }); }),
					h("span", { className: "pharos-status " + (hostNotifySupported ? "ok" : "offline") },
						hostNotifySupported
							? (hostPlatform === "darwin" ? "macOS osascript" : "Linux notify-send")
							: tr("hostNotifyUnsupported"))),
				h("p", { className: "pharos-hint" }, tr("hostNotifyDupHint")),
				h("div", { className: "pharos-field" }, checkbox(tr("soundChime"), cfg.sound, function (v) { patchConfig({ sound: v }); })),
				h("div", { className: "pharos-field" },
					h("label", { htmlFor: "pharos-volume" }, tr("volume")),
					React.createElement("input", {
						id: "pharos-volume",
						type: "range", min: "0", max: "1", step: "0.05",
						value: String(cfg.volume || 0),
						onChange: function (e) { patchConfig({ volume: clampVolume(e.target.value) }); },
						disabled: !cfg.sound
					}),
					h("span", null, Math.round((cfg.volume || 0) * 100) + "%")),
				h("div", { className: "pharos-field" }, checkbox(tr("autoFocus"), cfg.autoFocus, function (v) { patchConfig({ autoFocus: v }); })),
				h("p", { className: "pharos-hint" }, tr("autoFocusHint")),
				h("div", { className: "pharos-field" },
					h("label", { htmlFor: "pharos-language" }, tr("language")),
					React.createElement("select", {
						id: "pharos-language",
						value: cfg.language || "auto",
						onChange: function (e) { patchConfig({ language: e.target.value }); }
					},
						React.createElement("option", { value: "auto" }, tr("langAuto")),
						React.createElement("option", { value: "zh" }, "中文"),
						React.createElement("option", { value: "en" }, "English"))
				)
			),

			// ② 提醒时机
			h("div", { className: "pharos-card" },
				h("h3", { className: "pharos-h" }, tr("sectionTiming")),
				h("div", { className: "pharos-field" }, checkbox(tr("attentionHiddenOnly"), cfg.attentionHiddenOnly, function (v) { patchConfig({ attentionHiddenOnly: v }); })),
				h("div", { className: "pharos-field" },
				h("label", { htmlFor: "pharos-done-mode" }, tr("doneNotifyMode")),
				h("select", {
						id: "pharos-done-mode",
						value: (function () {
							var m = cfg.doneNotifyMode;
							if (m === "off" || m === "hidden" || m === "always") return m;
							return cfg.doneHiddenOnly === false ? "always" : "hidden";
						})(),
						onChange: function (e) {
							var v = e.target.value;
							patchConfig({ doneNotifyMode: v, doneHiddenOnly: v !== "always" });
						}
					},
					h("option", { value: "off" }, tr("doneOff")),
					h("option", { value: "hidden" }, tr("doneHidden")),
					h("option", { value: "always" }, tr("doneAlways"))),
				h("span", { className: "pharos-hint" }, tr("doneHint"))),
				h("div", { className: "pharos-field" }, checkbox(tr("currentQuiet"), cfg.currentQuiet, function (v) { patchConfig({ currentQuiet: v }); })),
				h("div", { className: "pharos-field" },
					h("label", { htmlFor: "pharos-min-interval" }, tr("minIntervalMs")),
					React.createElement("input", {
						id: "pharos-min-interval",
						type: "number", min: "0", step: "500", value: String(cfg.minIntervalMs),
						onChange: function (e) { patchConfig({ minIntervalMs: clampMs(e.target.value) }); }
					})),
				h("div", { className: "pharos-field" },
					h("label", { htmlFor: "pharos-min-turn" }, tr("minTurnDurationMs")),
					React.createElement("input", {
						id: "pharos-min-turn",
						type: "number", min: "0", step: "500", value: String(cfg.minTurnDurationMs || 0),
						onChange: function (e) { patchConfig({ minTurnDurationMs: clampMs(e.target.value) }); },
						"data-pharos-field": "minTurnDurationMs"
					})),
				h("p", { className: "pharos-hint" }, tr("minTurnHint")),
				h("div", { className: "pharos-field" },
					h("label", { htmlFor: "pharos-realert" }, tr("reAlertMs")),
					React.createElement("input", {
						id: "pharos-realert",
						type: "number", min: "0", step: "10000", value: String(cfg.reAlertMs),
						onChange: function (e) { patchConfig({ reAlertMs: clampMs(e.target.value) }); }
					})),
				h("p", { className: "pharos-hint" }, tr("reAlertHint"))
			),

			// ③ quiet hours（跨午夜）
			h("div", { className: "pharos-card" },
				h("h3", { className: "pharos-h" }, tr("sectionQuiet")),
				h("div", { className: "pharos-field" }, checkbox(tr("enable"), cfg.quietHours.enabled, function (v) { patchConfig({ quietHours: Object.assign({}, cfg.quietHours, { enabled: v }) }); })),
				h("div", { className: "pharos-field" },
					h("label", { htmlFor: "pharos-quiet-start" }, tr("quietStart")),
					React.createElement("input", {
						id: "pharos-quiet-start",
						type: "time", value: cfg.quietHours.start || "23:00", disabled: !cfg.quietHours.enabled,
						onChange: function (e) { patchConfig({ quietHours: Object.assign({}, cfg.quietHours, { start: e.target.value }) }); }
					}),
					h("label", { htmlFor: "pharos-quiet-end" }, tr("quietEnd")),
					React.createElement("input", {
						id: "pharos-quiet-end",
						type: "time", value: cfg.quietHours.end || "08:00", disabled: !cfg.quietHours.enabled,
						onChange: function (e) { patchConfig({ quietHours: Object.assign({}, cfg.quietHours, { end: e.target.value }) }); }
					})),
				h("div", { className: "pharos-field" }, checkbox(tr("scheduleBypassQuiet"), cfg.scheduleBypassQuietHours, function (v) { patchConfig({ scheduleBypassQuietHours: v }); })),
				h("div", { className: "pharos-field" }, checkbox(tr("awayDigest"), cfg.awayDigest !== false, function (v) { patchConfig({ awayDigest: v }); })),
				h("p", { className: "pharos-hint" }, tr("quietHint"))
			),

			// ④ 过滤
			h("div", { className: "pharos-card" },
				h("h3", { className: "pharos-h" }, tr("sectionFilter")),
				h("div", { className: "pharos-field" },
					h("label", { htmlFor: "pharos-subagent-mode" }, tr("subagentFilter")),
					React.createElement("select", {
						id: "pharos-subagent-mode",
						value: (cfg.subagentFilterMode === "all" || cfg.subagentFilterMode === "done-only" || cfg.subagentFilterMode === "none")
							? cfg.subagentFilterMode
							: (cfg.skipSubagents === false ? "none" : (cfg.skipSubagents === true ? "all" : "done-only")),
						onChange: function (e) {
							var v = e.target.value;
							patchConfig({ subagentFilterMode: v, skipSubagents: v !== "none" });
						},
						"data-pharos-field": "subagentFilterMode"
					},
						React.createElement("option", { value: "all" }, tr("subagentAll")),
						React.createElement("option", { value: "done-only" }, tr("subagentDoneOnly")),
						React.createElement("option", { value: "none" }, tr("subagentNone"))
					)),
				h("div", { className: "pharos-field" }, checkbox(tr("skipImWebhooks"), cfg.skipImManagedWebhooks !== false, function (v) { patchConfig({ skipImManagedWebhooks: v }); })),
				h("p", { className: "pharos-hint" }, tr("skipImHint")),
				h("div", { className: "pharos-field" }, checkbox(tr("jobEvents"), cfg.jobEvents, function (v) { patchConfig({ jobEvents: v }); })),
				h("div", { className: "pharos-field" }, checkbox(tr("accountAlerts"), cfg.accountAlerts !== false, function (v) { patchConfig({ accountAlerts: v }); })),
				h("div", { className: "pharos-field" }, checkbox(tr("agentNotifyTool"), cfg.agentNotifyTool !== false, function (v) { patchConfig({ agentNotifyTool: v }); })),
				h("div", { className: "pharos-field" }, checkbox(tr("workflowEvents"), cfg.workflowEvents, function (v) { patchConfig({ workflowEvents: v }); })),
				h("div", { className: "pharos-field" }, checkbox(tr("workflowLog"), cfg.workflowLog, function (v) { patchConfig({ workflowLog: v }); })),
				h("p", { className: "pharos-hint" }, tr("workflowHint"))
			),

			// ④-a 事件总开关
			h("div", { className: "pharos-card", "data-pharos-section": "eventToggles" },
				h("h3", { className: "pharos-h" }, tr("sectionEventToggles")),
				h("div", { className: "pharos-field pharos-events" },
					EVENT_TOGGLE_KINDS.map(function (ev) {
						var toggles = cfg.eventToggles || {};
						var checked = toggles[ev.value] !== false;
						return h("label", { key: ev.value },
							React.createElement("input", {
								type: "checkbox",
								checked: checked,
								"data-pharos-event-toggle": ev.value,
								onChange: function (e) {
									var next = Object.assign({}, toggles);
									if (e.target.checked) delete next[ev.value];
									else next[ev.value] = false;
									patchConfig({ eventToggles: next });
								}
							}),
							evLabel(ev));
					})),
				h("p", { className: "pharos-hint" }, tr("eventTogglesHint"))
			),

			// ④-b 看门狗告警 (Watchdog)
			(function () {
				var wd = cfg.watchdog || defaultWatchdogConfig();
				function patchWd(patch) {
					patchConfig({ watchdog: Object.assign({}, defaultWatchdogConfig(), wd, patch) });
				}
				return h("div", { className: "pharos-card", "data-pharos-section": "watchdog" },
					h("h3", { className: "pharos-h" }, tr("sectionWatchdog")),
					h("div", { className: "pharos-field" }, checkbox(tr("wdEnable"), !!wd.enabled, function (v) { patchWd({ enabled: v }); })),
					h("div", { className: "pharos-field" },
						h("label", { htmlFor: "pharos-wd-stall" }, tr("wdStallMs")),
						React.createElement("input", {
							id: "pharos-wd-stall",
							type: "number", min: "0", step: "10000", value: String(wd.stallMs),
							"data-pharos-field": "watchdog.stallMs",
							onChange: function (e) { patchWd({ stallMs: clampMs(e.target.value) }); }
						})),
					h("div", { className: "pharos-field" },
						h("label", { htmlFor: "pharos-wd-tool-loop" }, tr("wdToolLoop")),
						React.createElement("input", {
							id: "pharos-wd-tool-loop",
							type: "number", min: "0", step: "1", value: String(wd.toolLoopThreshold),
							"data-pharos-field": "watchdog.toolLoopThreshold",
							onChange: function (e) { patchWd({ toolLoopThreshold: clampMs(e.target.value) }); }
						})),
					h("div", { className: "pharos-field" },
						h("label", { htmlFor: "pharos-wd-comp-loop" }, tr("wdCompLoop")),
						React.createElement("input", {
							id: "pharos-wd-comp-loop",
							type: "number", min: "0", step: "1", value: String(wd.compactionLoopThreshold),
							"data-pharos-field": "watchdog.compactionLoopThreshold",
							onChange: function (e) { patchWd({ compactionLoopThreshold: clampMs(e.target.value) }); }
						})),
					h("div", { className: "pharos-field" },
						h("label", { htmlFor: "pharos-wd-comp-win" }, tr("wdCompWindow")),
						React.createElement("input", {
							id: "pharos-wd-comp-win",
							type: "number", min: "0", step: "10000", value: String(wd.compactionWindowMs),
							"data-pharos-field": "watchdog.compactionWindowMs",
							onChange: function (e) { patchWd({ compactionWindowMs: clampMs(e.target.value) }); }
						})),
					h("div", { className: "pharos-field" },
						h("label", { htmlFor: "pharos-wd-cooldown" }, tr("wdCooldown")),
						React.createElement("input", {
							id: "pharos-wd-cooldown",
							type: "number", min: "0", step: "10000", value: String(wd.cooldownMs),
							"data-pharos-field": "watchdog.cooldownMs",
							onChange: function (e) { patchWd({ cooldownMs: clampMs(e.target.value) }); }
						})),
					h("p", { className: "pharos-hint" }, tr("wdHint"))
				);
			})(),

			// ④-c 工作区 / 关键词路由规则
			(function () {
				var rules = asArray(cfg.routingRules);
				function addRule() {
					var next = rules.concat([{
						id: uid(), name: "", enabled: true, cwdPattern: "", keyword: "",
						events: [], action: "allow", webhookIds: []
					}]);
					patchConfig({ routingRules: next });
				}
				function updateRule(id, patch) {
					patchConfig({
						routingRules: rules.map(function (r) {
							return r.id === id ? Object.assign({}, r, patch) : r;
						})
					});
				}
				function removeRule(id) {
					patchConfig({
						routingRules: rules.filter(function (r) { return r.id !== id; })
					});
				}
				return h("div", { className: "pharos-card", "data-pharos-section": "routingRules" },
					h("div", { className: "pharos-row" },
						h("h3", { className: "pharos-h" }, tr("sectionRouting") + " (" + rules.length + ")"),
						h("button", { className: "pharos-btn-sm", onClick: addRule, "data-pharos-add-rule": "" }, tr("addRule"))),
					rules.length === 0
						? h("p", { className: "pharos-hint" }, tr("routingEmpty"))
						: h("div", { className: "pharos-settings" }, rules.map(function (rule) {
							var ruleEvents = asArray(rule.events);
							var ruleWebhookIds = asArray(rule.webhookIds);
							return h("div", { key: rule.id, className: "pharos-card", "data-pharos-rule": rule.id },
								h("div", { className: "pharos-card-head" },
									h("label", { htmlFor: "pharos-rule-name-" + rule.id }, tr("ruleName") + " "),
									React.createElement("input", {
										id: "pharos-rule-name-" + rule.id,
										type: "text", placeholder: tr("ruleName"), value: rule.name || "",
										"data-pharos-rule-field": "name",
										onChange: function (e) { updateRule(rule.id, { name: e.target.value }); }
									}),
									h("label", { htmlFor: "pharos-rule-action-" + rule.id }, tr("ruleAction") + " "),
									React.createElement("select", {
										id: "pharos-rule-action-" + rule.id,
										value: rule.action || "allow",
										"data-pharos-rule-field": "action",
										onChange: function (e) { updateRule(rule.id, { action: e.target.value }); }
									}, ROUTING_ACTIONS.map(function (a) {
										return React.createElement("option", { key: a.value, value: a.value }, actLabel(a));
									})),
									checkbox(tr("enable"), rule.enabled !== false, function (v) { updateRule(rule.id, { enabled: v }); }),
									h("button", { className: "pharos-btn-sm pharos-btn-ghost", onClick: function () { removeRule(rule.id); } }, tr("del"))),
								textField(tr("ruleCwd"), rule.cwdPattern || "", function (v) { updateRule(rule.id, { cwdPattern: v }); }, tr("ruleCwdPlaceholder"), "pharos-rule-cwd-" + rule.id),
								textField(tr("ruleKeyword"), rule.keyword || "", function (v) { updateRule(rule.id, { keyword: v }); }, tr("ruleKeywordPlaceholder"), "pharos-rule-kw-" + rule.id),
								h("div", { className: "pharos-field pharos-events" },
									h("span", null, tr("ruleEvents")),
									EVENT_TOGGLE_KINDS.map(function (ev) {
										return h("label", { key: ev.value },
											React.createElement("input", {
												type: "checkbox",
												checked: ruleEvents.indexOf(ev.value) !== -1,
												onChange: function () {
													var has = ruleEvents.indexOf(ev.value) !== -1;
													updateRule(rule.id, {
														events: has
															? ruleEvents.filter(function (x) { return x !== ev.value; })
															: ruleEvents.concat(ev.value)
													});
												}
											}),
											evLabel(ev));
									})),
								webhooks.length > 0 && (rule.action === "allow" || rule.action === "webhooks-only")
									? h("div", { className: "pharos-field pharos-events" },
										h("span", null, tr("ruleTargetWebhooks")),
										webhooks.map(function (wh) {
											return h("label", { key: wh.id },
												React.createElement("input", {
													type: "checkbox",
													checked: ruleWebhookIds.indexOf(wh.id) !== -1,
													onChange: function () {
														var has = ruleWebhookIds.indexOf(wh.id) !== -1;
														updateRule(rule.id, {
															webhookIds: has
																? ruleWebhookIds.filter(function (x) { return x !== wh.id; })
																: ruleWebhookIds.concat(wh.id)
														});
													}
												}),
												wh.name || wh.channel || wh.id);
										}))
									: null
							);
						}))
				);
			})(),

			// ⑤ Webhook 列表（增删改）
			h("div", { className: "pharos-card" },
				h("div", { className: "pharos-row" },
					h("h3", { className: "pharos-h" }, tr("sectionWebhook") + " (" + webhooks.length + ")"),
					webhookFailures.length > 0
						? h("span", { className: "pharos-status offline", "data-pharos-webhook-failures": String(webhookFailures.length) },
							tr("whFailCountPrefix") + webhookFailures.length + tr("whFailCountSuffix"))
						: null,
					h("button", { className: "pharos-btn-sm", onClick: addRow }, tr("add")),
					h("button", {
						className: "pharos-btn-sm pharos-btn-ghost",
						onClick: function () {
							setWebhooks(function (rows) { return rows.map(function (r) { return Object.assign({}, r, { enabled: true }); }); });
							debugLog("全部启用 webhook 行");
							scheduleSave();
						}
					}, tr("enableAll"))
				),
				webhookFailures.length > 0
					? h("p", { className: "pharos-notice err", "data-pharos-webhook-failure-detail": "", role: "alert", "aria-live": "assertive" },
						tr("whLastFailurePrefix") + String((webhookFailures[webhookFailures.length - 1] && webhookFailures[webhookFailures.length - 1].error) || tr("whSendFailedFallback")))
					: null,
				h("div", { className: "pharos-field" }, checkbox(tr("allowPrivateWebhookUrls"), !!cfg.allowPrivateWebhookUrls, function (v) { patchConfig({ allowPrivateWebhookUrls: v }); })),
				webhooks.length === 0 ?
					h("p", { className: "pharos-hint" }, tr("whEmpty"))
					: null,
				h("div", { className: "pharos-settings" },
					webhooks.map(function (row) {
						var ch = row.channel || "generic";
						var rowFailCount = webhookFailures.filter(function (f) {
							if (!f) return false;
							if (f.webhookId && row.id && f.webhookId === row.id) return true;
							return !!(row.url && typeof f.url === "string" && f.url.indexOf(row.url) === 0);
						}).length;
						var urlPlaceholder = ch === "bark"
							? "https://api.day.app/<device_key>"
							: (ch === "ntfy"
								? "https://ntfy.sh/<topic>"
								: (ch === "telegram"
									? "https://api.telegram.org"
									: (ch === "slack"
										? "https://hooks.slack.com/services/..."
										: (ch === "discord"
											? "https://discord.com/api/webhooks/..."
											: "https://…"))));
						var secretLabel = ch === "telegram" ? "Bot Token " : (ch === "ntfy" || ch === "bark" ? "Bearer Token " : tr("whSecret") + " ");
						var secretHint = row._secretDirty
							? tr("whSecretDirty")
							: (row.secret
								? tr("whSecretSetPrefix") + MASK + tr("whSecretSetSuffix")
								: (ch === "telegram" ? tr("whSecretTgOptional") : (ch === "ntfy" || ch === "bark" ? tr("whSecretOptional") : tr("whSecretUnset"))));
						return h("div", { key: row._key, className: "pharos-card", "data-pharos-webhook": row._key },
							h("div", { className: "pharos-card-head" },
								h("label", { htmlFor: "pharos-wh-name-" + row._key }, tr("whName") + " "),
								React.createElement("input", {
									id: "pharos-wh-name-" + row._key,
									type: "text", placeholder: tr("whNamePlaceholder"), value: row.name || "",
									onChange: function (e) { updateRow(row._key, { name: e.target.value }); },
									"data-pharos-field": "name"
								}),
								h("label", { htmlFor: "pharos-wh-channel-" + row._key }, tr("whChannel") + " "),
								React.createElement("select", {
									id: "pharos-wh-channel-" + row._key,
									value: ch,
									onChange: function (e) {
										var nextCh = e.target.value;
										var patch = { channel: nextCh };
										if (customRows[row._key] !== "custom" && presetKindOf(row.template) !== "custom") {
											patch.template = templateOfPreset(templatePresetOf(row.template), nextCh);
										}
										updateRow(row._key, patch);
									},
									"data-pharos-field": "channel"
								}, CHANNELS.map(function (c) {
									return React.createElement("option", { key: c.value, value: c.value }, chLabel(c));
								})),
								checkbox(tr("enable"), row.enabled, function (v) { updateRow(row._key, { enabled: v }); }),
								rowFailCount > 0
									? h("span", { className: "pharos-status offline" }, tr("whRowFailPrefix") + rowFailCount)
									: null,
								h("button", { className: "pharos-btn-sm pharos-btn-ghost", onClick: function () { removeRow(row._key); } }, tr("del"))
							),
							h("div", { className: "pharos-field" },
								h("label", { htmlFor: "pharos-wh-url-" + row._key }, tr("whUrl") + " "),
								React.createElement("input", {
									id: "pharos-wh-url-" + row._key,
									type: "url",
									placeholder: urlPlaceholder,
									value: row.url || "",
									onChange: function (e) { updateRow(row._key, { url: e.target.value }); },
									"data-pharos-field": "url"
								})),
							ch === "telegram"
								? h("div", { className: "pharos-field" },
									h("label", { htmlFor: "pharos-wh-chatid-" + row._key }, tr("whChatId") + " "),
									React.createElement("input", {
										id: "pharos-wh-chatid-" + row._key,
										type: "text",
										placeholder: tr("whChatIdPlaceholder"),
										value: row.chatId || "",
										onChange: function (e) { updateRow(row._key, { chatId: e.target.value }); },
										"data-pharos-field": "chatId"
									}))
								: null,
							ch === "discord"
								? null
								: h("div", { className: "pharos-field" },
									h("label", { htmlFor: "pharos-wh-secret-" + row._key }, secretLabel),
									React.createElement("input", {
										id: "pharos-wh-secret-" + row._key,
										type: "password",
										placeholder: row._secretDirty ? "" : MASK,
										value: row._secretDirty ? (row.secret || "") : "",
										onChange: function (e) { updateRow(row._key, { secret: e.target.value }); },
										"data-pharos-field": "secret"
									}),
									h("span", { className: "pharos-hint" }, secretHint)),
							h("div", { className: "pharos-field pharos-events" },
								h("span", null, tr("whEvents")),
								h("span", { className: "pharos-hint", "data-pharos-events-summary": "" },
									row.events.length === 0 ? tr("whEventsAll") : tr("whEventsSelectedPrefix") + row.events.length + tr("whEventsSelectedSuffix")),
								EVENTS.map(function (ev) {
									return h("label", { key: ev.value },
										React.createElement("input", {
											type: "checkbox",
											checked: row.events.indexOf(ev.value) !== -1,
											onChange: function () {
												var has = row.events.indexOf(ev.value) !== -1;
												var next = has
													? row.events.filter(function (x) { return x !== ev.value; })
													: row.events.concat(ev.value);
												updateRow(row._key, { events: next });
											}
										}),
										evLabel(ev));
								})),
							h("p", { className: "pharos-hint" }, tr("whEventsHint")),
						(function () {
							var preset = customRows[row._key] === "custom" ? "custom" : templatePresetOf(row.template);
							var PRESETS = [
								{ id: "concise", label: tr("presetConcise"), hint: tr("presetConciseHint") },
								{ id: "detail", label: tr("presetDetail"), hint: tr("presetDetailHint") },
								{ id: "custom", label: tr("presetCustom"), hint: tr("presetCustomHint") }
							];
							function markPreset(id) {
								setCustomRows(function (m) {
									var n = {};
									for (var k in m) n[k] = m[k];
									if (id === "custom") n[row._key] = "custom"; else delete n[row._key];
									return n;
								});
							}
							return h("div", { className: "pharos-template-block" },
								h("div", { className: "pharos-field", role: "radiogroup", "aria-label": tr("msgFormat") },
									h("span", null, tr("formatLabel")),
									h("div", { className: "pharos-radio-row" }, PRESETS.map(function (p) {
										return h("label", {
											key: p.id,
											className: "pharos-radio",
											title: p.hint,
											"data-pharos-preset": p.id
										},
											React.createElement("input", {
												type: "radio",
												name: "pharos-tpl-" + row._key,
												checked: preset === p.id,
												onChange: function () {
													if (p.id === "custom") {
														var cur = String(row.template || "").trim();
														var isPresetText = cur === "" || presetKindOf(cur) !== "custom";
														var draft = customDraft[row._key];
														var seedTpl = seedTemplateForChannel(ch);
														var next = (typeof draft === "string" && draft !== "")
															? draft
															: (isPresetText ? seedTpl : row.template);
														updateRow(row._key, { template: next });
														markPreset("custom");
														debugLog("切换到自定义模板" + (next === seedTpl ? "（已填入起手式）" : "（恢复已有内容）"));
													} else {
														updateRow(row._key, { template: templateOfPreset(p.id, ch) });
														markPreset(p.id);
														debugLog("模板预设 → " + p.id);
													}
												}
											}),
											h("span", null, p.label));
									})),
								h("span", { className: "pharos-hint" }, PRESETS.filter(function (p) { return p.id === preset; })[0].hint)),
								preset === "custom" ? h("div", { className: "pharos-field" },
									h("label", { htmlFor: "pharos-wh-tpl-" + row._key }, tr("whTemplate") + " "),
									h("textarea", {
										id: "pharos-wh-tpl-" + row._key,
										className: "pharos-template",
										value: row.template || "",
										onChange: function (e) {
											updateRow(row._key, { template: e.target.value });
											(function (key, val) {
												setCustomDraft(function (m) {
													if (m[key] === val) return m;
													var n = {};
													for (var k in m) n[k] = m[k];
													n[key] = val;
													return n;
												});
											})(row._key, e.target.value);
										},
										placeholder: tr("whTemplatePlaceholder"),
										"data-pharos-field": "template"
									})) : null,
								preset === "custom" ? h("p", { className: "pharos-hint" }, tr("whTemplateVarsHint")) : null);
						})()
						)
					})
				)
			),

			// ⑤-b 通知收件箱
			(function () {
				var inboxDisabled = inboxBusy || inboxState === "loading" || hostState === "offline";
				return h("div", { className: "pharos-card", "data-pharos-section": "inbox", "data-pharos-inbox-state": hostState === "offline" ? "offline" : inboxState },
					h("div", { className: "pharos-row" },
						h("h3", { className: "pharos-h" }, tr("sectionInbox")),
						inboxUnread > 0
							? h("span", { className: "pharos-status ok", "data-pharos-inbox-unread": String(inboxUnread) }, tr("inboxUnread") + " " + inboxUnread)
							: null,
						h("button", { className: "pharos-btn-sm pharos-btn-ghost", disabled: inboxDisabled, onClick: function () { fetchInbox(); } }, tr("inboxRefresh")),
						h("button", { className: "pharos-btn-sm pharos-btn-ghost", disabled: inboxDisabled, onClick: function () { markInboxRead("all"); } }, tr("inboxMarkAllRead")),
						h("button", { className: "pharos-btn-sm pharos-btn-ghost", disabled: inboxDisabled, onClick: runInboxDigest }, tr("inboxDigest")),
						h("button", { className: "pharos-btn-sm pharos-btn-ghost", disabled: inboxDisabled, onClick: clearInbox }, tr("inboxClear"))
					),
					hostState === "offline"
						? h("p", { className: "pharos-hint" }, tr("inboxOffline"))
						: inboxState === "loading"
							? h("p", { className: "pharos-hint" }, tr("inboxLoading"))
							: inboxState === "error"
								? h("div", { className: "pharos-row" },
									h("p", { className: "pharos-hint" }, tr("inboxLoadFailed")),
									h("button", { className: "pharos-btn-sm", disabled: inboxBusy, onClick: function () { fetchInbox(); } }, tr("inboxRetry"))
								)
								: inboxItems.length === 0
									? h("p", { className: "pharos-hint" }, tr("inboxEmpty"))
									: h("div", { className: "pharos-settings" },
										[h("p", { key: "inbox-showing", className: "pharos-hint", "data-pharos-inbox-showing": "" },
											t(lang, "inboxShowing", { shown: inboxItems.length, total: Math.max(inboxTotal, inboxItems.length) }))]
										.concat(inboxItems.map(function (it, idx) {
											var ts = it && typeof it.ts === "number" ? formatInboxTime(it.ts) : "";
											var kindText = inboxKindLabel(it && it.kind, lang);
											var text = String((it && it.sessionTitle) || "") + (it && it.note ? " — " + String(it.note) : "");
											var canOpen = Boolean(it && isNavigableInboxSession(it.sessionId));
											var itemId = (it && it.id) || "";
											return h("div", { key: itemId || String(idx), className: "pharos-row", "data-pharos-inbox-item": itemId },
												h("span", { className: "pharos-hint" }, (it && !it.read ? "● " : "") + (ts ? ts + " " : "") + "[" + kindText + "]"),
												canOpen
													? h("button", {
														type: "button",
														className: "pharos-btn-sm pharos-btn-ghost",
														"data-pharos-inbox-open": it.sessionId,
														title: tr("inboxOpenSession"),
														onClick: function () {
															var api = currentConfigApi();
															if (api && typeof api.openSession === "function") api.openSession(it.sessionId);
															if (it && !it.read && itemId) markInboxRead([itemId]);
														}
													}, text || it.sessionId)
													: h("span", null, text),
												it && it.suppressedReason
													? h("span", { className: "pharos-hint" }, tr("inboxSuppressedPrefix") + String(it.suppressedReason) + tr("inboxSuppressedSuffix"))
													: null,
												it && !it.read && itemId
													? h("button", {
														type: "button",
														className: "pharos-btn-sm pharos-btn-ghost",
														"data-pharos-inbox-read": itemId,
														disabled: inboxBusy,
														onClick: function () { markInboxRead([itemId]); }
													}, tr("inboxMarkOneRead"))
													: null
											);
										}))
										.concat(inboxHasMore
											? [h("button", {
												key: "inbox-more",
												type: "button",
												className: "pharos-btn-sm",
												"data-pharos-inbox-more": "",
												disabled: inboxBusy,
												onClick: function () { fetchInbox(null, { append: true, offset: inboxItems.length, limit: INBOX_PAGE_SIZE }); }
											}, tr("inboxLoadMore"))]
											: [])
										.concat([h("p", { key: "inbox-note", className: "pharos-hint" }, tr("inboxMemoryNote"))]))
				);
			})(),

			// ⑥ 高级：apiToken
			h("div", { className: "pharos-card" },
				h("h3", { className: "pharos-h" }, tr("sectionAdvanced")),
				h("div", { className: "pharos-field" },
					h("label", { htmlFor: "pharos-token-mode" }, tr("apiTokenLabel")),
					h("span", { className: "pharos-hint" },
						cfg.apiToken ? (tr("tokenSetStatusPrefix") + MASK + tr("tokenSetStatusSuffix")) : tr("tokenUnsetStatus")),
					h("select", {
						id: "pharos-token-mode",
						value: tokenMode,
						onChange: function (e) { setTokenMode(e.target.value); if (e.target.value === "set") setTokenDraft(""); scheduleSave(); },
						"data-pharos-field": "tokenMode"
					},
						React.createElement("option", { value: "keep" }, tr("tokenKeep")),
						React.createElement("option", { value: "set" }, tr("tokenSet")),
						React.createElement("option", { value: "clear" }, tr("tokenClear")))
				),
				tokenMode === "set" ?
					h("div", { className: "pharos-field" },
						h("label", { htmlFor: "pharos-token-draft" }, tr("newToken")),
						React.createElement("input", {
							id: "pharos-token-draft",
							type: "password", value: tokenDraft || "",
							onChange: function (e) { setTokenDraft(e.target.value); scheduleSave(); },
							placeholder: tr("tokenDraftPlaceholder"),
							"data-pharos-field": "tokenDraft"
						}))
					: null,
				tokenMode === "clear" ?
					h("p", { className: "pharos-hint" }, tr("tokenClearHint"))
					: null,
				h("p", { className: "pharos-hint" }, tr("tokenTriggerHint"))
			),

			// ⑦ 测试 + debug
			h("div", { className: "pharos-card" },
				h("h3", { className: "pharos-h" }, tr("sectionTest")),
				h("div", { className: "pharos-tests" },
					TEST_KINDS.map(function (k) {
						return h("button", {
							key: k.value, className: "pharos-btn-sm",
							onClick: function () { onTest(k.value); },
							"data-pharos-test": k.value
						}, testLabel(k));
					})
				),
				h("p", { className: "pharos-hint" }, isWindowsPlatform ? tr("testHintWin") : tr("testHintOther")),
				h("div", { className: "pharos-row" },
					h("h3", { className: "pharos-h" }, tr("debugTitle")),
					h("button", { className: "pharos-btn-sm pharos-btn-ghost", onClick: onDebugRefresh }, tr("refresh")),
					h("button", { className: "pharos-btn-sm pharos-btn-ghost", onClick: function () { setDebugLines([]); } }, tr("clear"))
				),
				statRows.length > 0 ? h("p", { className: "pharos-hint", "data-pharos-stats-debug": "" },
					tr("debugStatsPrefix") + statRows.map(function (row) { return row[0] + " " + row[1]; }).join(" · "))
					: null,
				h("pre", { className: "pharos-debug", "data-pharos-debug": "" },
					debugLines.length ? debugLines.join("\n") : tr("debugEmpty"))
			),

			// 底部：自动保存状态（唯一 live region）
			h("div", { className: "pharos-row", "data-pharos-autosave": "" },
				h("span", { className: "pharos-status " + (saving ? "loading" : (notice.kind === "err" ? "offline" : "ok")) },
					saving ? tr("saving") : tr("autosaveLabel")),
				h("span", {
					className: "pharos-notice " + (notice.kind === "err" ? "err" : (notice.kind === "ok" ? "ok" : "")),
					role: notice.kind === "err" ? "alert" : "status",
					"aria-live": notice.kind === "err" ? "assertive" : "polite"
				}, noticeDisplayText)
			)
		);
	}

	// ---- configApi 访问（mount 时注入，供测试按钮 / debug 使用）----
	var currentConfigApi_ = null;
	function currentConfigApi() {
		if (currentConfigApi_) return currentConfigApi_;
		if (typeof globalScope !== "undefined" && globalScope.__dshPharos) return globalScope.__dshPharos;
		return null;
	}

	// ---- 设置导航图标（settings.section 没有 icon 字段）----
	//
	// 宿主设置外壳只给三个 id 配了专用导航字形（account / models / agent-presets /
	// plugins），其余一律 fallback 到设置齿轮（见 ui-settings-general 的 navIcon(id)），
	// 而 settings.section 只投影 id / order / label —— 没有图标位可传。故自己认领
	// 那一行：按标签文本找到它，藏起齿轮、插入同形状的灯塔标记。
	//
	// 与 dshmarket 的差异：它注一张 CSS 样式表、用 ::before + mask 画标记；这里直接
	// 换节点 —— currentColor 由外壳的 .navCell color 继承而来，插入的 svg 无需自带
	// 颜色，少一个 <style> 注入点。副作用：React 仍持有原齿轮的引用，重渲染时更新
	// 的是已脱离的节点，视觉不变；行被卸载重挂时 observer 会重新认领。
	//
	// 形状按宿主图标契约重画（第一版栽在这两条上）：16 网格 + fill:none +
	// stroke:currentColor + 1.3 描边 + round cap/join，与 ui-primitives 的 artwork
	// 同语言。第一版用 36 网格填色剪影：① 没设 fill，SVG 默认填黑，深色下几乎不可见；
	// ② 缩到 16px 后灯头/灯台/塔身糊成一条竖线，且填色与邻座轮廓图标不搭。
	// 灯头仍用实心：16px 下 1.3 描边圆的心孔会塌成亚像素、糊成一坨。
	var NAV_MARK_ATTR = "data-pharos-nav-icon";
	var NAV_MARK_SVG_ATTR = "data-pharos-mark";
	var NAV_ICON_SIZE = 16;              // 与外壳 navIcon({ size: 16 }) 一致
	var PHAROS_MARK_VIEWBOX = "0 0 16 16";
	var PHAROS_MARK_STROKE = 1.3;        // = 宿主的 ICON_MEDIUM_STROKE
	var PHAROS_MARK_STROKE_HEAVY = 1.5;  // 灯台横条略重，16px 下才压得住
	// 下面三个形状是 icon.svg 的副本（唯一真源在 icon.svg；smoke.mjs M1-I 段有断言锁一致）。
	var PHAROS_MARK_LAMP = { cx: 8, cy: 3.1, r: 1.75 };
	var PHAROS_MARK_BALCONY = "M4.8 6.4H11.2";
	var PHAROS_MARK_TOWER = "M6.4 6.4L5 14H11L9.6 6.4";

	function navLabelText(button) {
		var spans = button.querySelectorAll("span");
		for (var i = 0; i < spans.length; i++) {
			var text = (spans[i].textContent || "").trim();
			if (text) return text;
		}
		return "";
	}

	function buildNavMark() {
		var ns = "http://www.w3.org/2000/svg";
		var svg = document.createElementNS(ns, "svg");
		svg.setAttribute("viewBox", PHAROS_MARK_VIEWBOX);
		svg.setAttribute("width", String(NAV_ICON_SIZE));
		svg.setAttribute("height", String(NAV_ICON_SIZE));
		svg.setAttribute("fill", "none");
		svg.setAttribute("stroke", "currentColor");
		svg.setAttribute("stroke-width", String(PHAROS_MARK_STROKE));
		svg.setAttribute("stroke-linecap", "round");
		svg.setAttribute("stroke-linejoin", "round");
		svg.setAttribute("aria-hidden", "true");
		svg.setAttribute("focusable", "false");
		svg.setAttribute(NAV_MARK_SVG_ATTR, "1");
		svg.style.flex = "none";          // 对齐外壳 .navIcon { flex: none }
		var lamp = document.createElementNS(ns, "circle");
		lamp.setAttribute("cx", String(PHAROS_MARK_LAMP.cx));
		lamp.setAttribute("cy", String(PHAROS_MARK_LAMP.cy));
		lamp.setAttribute("r", String(PHAROS_MARK_LAMP.r));
		lamp.setAttribute("fill", "currentColor");
		lamp.setAttribute("stroke", "none");
		svg.appendChild(lamp);
		var balcony = document.createElementNS(ns, "path");
		balcony.setAttribute("d", PHAROS_MARK_BALCONY);
		balcony.setAttribute("stroke-width", String(PHAROS_MARK_STROKE_HEAVY));
		svg.appendChild(balcony);
		var tower = document.createElementNS(ns, "path");
		tower.setAttribute("d", PHAROS_MARK_TOWER);
		svg.appendChild(tower);
		return svg;
	}

	/** 认领导航里属于本插件的行；返回本次新认领的行数。 */
	function claimNavRow() {
		if (typeof document === "undefined" || !document.querySelectorAll) return 0;
		var navs = document.querySelectorAll('[role="dialog"] nav');
		var claimed = 0;
		for (var i = 0; i < navs.length; i++) {
			var buttons = navs[i].querySelectorAll("button");
			for (var j = 0; j < buttons.length; j++) {
				var button = buttons[j];
				if (button.getAttribute(NAV_MARK_ATTR)) continue;   // 已认领
				var navLbl = navLabelText(button);
				if (navLbl !== SLOT_LABEL && navLbl !== SLOT_LABEL_EN) continue;   // 别人的行，不碰
				var gear = button.querySelector("svg");
				if (!gear || !gear.parentNode) continue;             // 结构不符，宁可不换
				try {
					gear.parentNode.insertBefore(buildNavMark(), gear);
					gear.style.display = "none";
					button.setAttribute(NAV_MARK_ATTR, "1");
					claimed++;
				} catch (e) { /* 标记失败只影响外观，不影响设置页可用性 */ }
			}
		}
		return claimed;
	}

	/**
	 * 认领设置导航中属于本插件的那一行。
	 * @returns {Function} 清理函数：摘掉标记、恢复齿轮。
	 */
	function installSettingsNavIcon() {
		if (typeof document === "undefined" || typeof MutationObserver !== "function") {
			return function () { return undefined; };
		}
		claimNavRow();
		// 设置对话框按需挂载，初次认领多半扑空，之后靠 observer 补。只订阅 childList
		// （不订阅 characterData）：SLOT_LABEL 是常量，标签文字不会变。
		var observer = new MutationObserver(function () {
			if (!document.querySelector('[role="dialog"] nav')) return;  // 对话框没开，不扫
			claimNavRow();
		});
		observer.observe(document.body || document.documentElement, { childList: true, subtree: true });
		return function cleanup() {
			observer.disconnect();
			var rows = document.querySelectorAll("[" + NAV_MARK_ATTR + "]");
			for (var i = 0; i < rows.length; i++) {
				var svgs = rows[i].querySelectorAll("svg");
				for (var k = 0; k < svgs.length; k++) {
					if (svgs[k].getAttribute(NAV_MARK_SVG_ATTR)) {
						if (svgs[k].parentNode) svgs[k].parentNode.removeChild(svgs[k]);
					} else {
						svgs[k].style.display = "";   // 恢复齿轮
					}
				}
				rows[i].removeAttribute(NAV_MARK_ATTR);
			}
		};
	}

	// ---- 官方设置导航图标组件（Issue #44：DSH v0.2.2-rc.1+ settings.section.icon 槽）----
	function PharosNavIcon(props) {
		var React = getReact();
		var size = (props && props.size) || NAV_ICON_SIZE;
		return React.createElement("svg", {
			viewBox: PHAROS_MARK_VIEWBOX,
			width: size,
			height: size,
			fill: "none",
			stroke: "currentColor",
			strokeWidth: PHAROS_MARK_STROKE,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			"aria-hidden": "true",
			focusable: "false",
			"data-pharos-mark": "1",
			style: { flex: "none" }
		},
			React.createElement("circle", {
				cx: PHAROS_MARK_LAMP.cx,
				cy: PHAROS_MARK_LAMP.cy,
				r: PHAROS_MARK_LAMP.r,
				fill: "currentColor",
				stroke: "none"
			}),
			React.createElement("path", {
				d: PHAROS_MARK_BALCONY,
				strokeWidth: PHAROS_MARK_STROKE_HEAVY
			}),
			React.createElement("path", {
				d: PHAROS_MARK_TOWER
			})
		);
	}

	// ---- 插件详情页运行态健康检查卡片（Issue #46：DSH v0.2.2+ plugins.detail.section 槽）----
	function isPharosPluginSubject(subject) {
		if (!subject || typeof subject !== "object") return false;
		if ((subject.kind === "bundle" || subject.kind === "row") && subject.pkg && subject.pkg.name === PKG_NAME) return true;
		if (subject.kind === "item" && subject.id === PKG_NAME) return true;
		return false;
	}

	function PharosPluginHealthSection(props) {
		var React = getReact();
		var colorScheme = readColorScheme(props);
		var tickState = typeof React.useState === "function" ? React.useState(0) : [0, function () {}];
		var setTick = tickState[1];
		var subject = props && props.subject;
		if (!isPharosPluginSubject(subject)) return null;

		var api = currentConfigApi();
		var cfgSnap = null;
		try {
			cfgSnap = api && typeof api.config === "function" ? api.config() : (api && api.config ? api.config : null);
		} catch (e) { cfgSnap = null; }
		var lang = resolveLang(cfgSnap || readLocalConfig());
		var tr = function (key) { return t(lang, key); };
		var mapEnum = function (prefix, raw, fallbackKey) {
			if (!raw) return tr(fallbackKey);
			var s = String(raw);
			var key = prefix + s;
			var dict = STR[lang] || STR.zh;
			return Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : s;
		};

		var dbg = null;
		try {
			dbg = api && typeof api.debug === "function" ? api.debug() : null;
		} catch (e) { dbg = null; }

		var items = [
			[tr("healthPerm"), mapEnum("healthPerm_", dbg && dbg.permission, "healthUnmounted")],
			[tr("healthSse"), mapEnum("healthSse_", dbg && dbg.sse, "healthUnmounted")],
			[tr("healthConfigSource"), mapEnum("healthSrc_", dbg && dbg.configSource, "healthUnknown")],
			[tr("healthWinNative"), dbg ? (dbg.desktopNativeNotifications ? tr("healthWinEnabled") : tr("healthWinStandard")) : tr("healthUnknown")],
			[tr("healthFrames"), dbg && typeof dbg.framesReceived === "number" ? String(dbg.framesReceived) : "0"]
		];

		return React.createElement("div", {
			className: "pharos-health-card",
			"data-pharos-health": "1",
			"data-pharos-theme": colorScheme || undefined
		},
			React.createElement("div", { className: "pharos-health-head" },
				React.createElement("span", { className: "pharos-health-title" }, tr("healthTitle")),
				React.createElement("button", {
					type: "button",
					className: "pharos-health-refresh",
					onClick: function () { setTick(function (n) { return n + 1; }); }
				}, tr("healthRefresh"))
			),
			React.createElement("div", { className: "pharos-health-grid" },
				items.map(function (row) {
					return React.createElement("span", { key: row[0], className: "pharos-health-item" },
						React.createElement("span", { className: "pharos-health-k" }, row[0]),
						React.createElement("span", { className: "pharos-health-v" }, row[1])
					);
				})
			)
		);
	}

	/**
	 * 挂载「设置 → 消息通知」顶级设置分区（槽位 settings.section）。
	 *
	 * @param {object} ctx - 浏览器半插件上下文（cordis）。
	 * @param {object} [options] - 可选。
	 * @param {object} [options.configApi] - 浏览器半全局 API
	 *   ({ config, setConfig, resetConfig, test(kind), debug })；缺省取
	 *   window.__dshPharos。
	 * @returns {Function} 清理函数：卸载槽位注册、样式标签与 inject effect。
	 *
	 * 幂等性：slots.inject 按槽位声明期只执行一次注册（runner 文档语义），
	 * 重复调用 mountSettingsSection 会各自持有 disposer，清理互不干扰。
	 */
	function mountSettingsSection(ctx, options) {
		options = options || {};
		if (options.configApi) currentConfigApi_ = options.configApi;

		var slots = null;
		try {
			slots = (ctx && typeof ctx.get === "function" ? ctx.get("slots", false) : undefined);
			if (!slots && ctx) slots = ctx.slots;
		} catch (e) { slots = undefined; }
		if (!slots || typeof slots.register !== "function") {
			if (typeof console !== "undefined" && console.warn) console.warn("[pharos-settings] slots 服务不可用，设置页跳过（通知核心不受影响）。");
			return function () { return undefined; };
		}

		var disposers = [];
		var disposed = false;
		disposers.push(ensureStyle());

		// Issue #44：优先注册官方 settings.section.icon 槽位；仅在老宿主（v0.2.0~v0.2.1）
		// 未声明该槽位时才回退到 DOM MutationObserver 认领。
		var officialIconActive = false;
		var legacyIconCleanup = null;

		function registerIcon() {
			if (disposed) return;
			try {
				var off = slots.register({
					name: SLOT_ICON_NAME,
					id: SLOT_ID,
					label: SLOT_LABEL
				}, PharosNavIcon);
				officialIconActive = true;
				if (legacyIconCleanup) {
					try { legacyIconCleanup(); } catch (e) { /* 幂等 */ }
					legacyIconCleanup = null;
				}
				if (typeof off === "function") disposers.push(off);
			} catch (e) {
				if (typeof console !== "undefined" && console.warn) console.warn("[pharos-settings] settings.section.icon 注册失败：", e);
			}
		}

		if (typeof slots.inject === "function") {
			try {
				var offIconInject = slots.inject(SLOT_ICON_NAME, registerIcon);
				if (typeof offIconInject === "function") disposers.push(offIconInject);
			} catch (e) { /* 老宿主未声明 settings.section.icon，走下方 legacy fallback */ }
		}
		if (!officialIconActive && !disposed) {
			legacyIconCleanup = installSettingsNavIcon();
		}

		function registerView() {
			if (disposed) return;
			try {
				var off = slots.register({
					name: SLOT_NAME,
					id: SLOT_ID,
					order: SLOT_ORDER,
					label: function () {
						var api = currentConfigApi();
						var cur = api && typeof api.config === "function" ? api.config() : readLocalConfig();
						return slotLabelOf(resolveLang(cur));
					}
				}, PharosSettingsView);
				if (typeof off === "function") disposers.push(off);
			} catch (e) {
				if (typeof console !== "undefined" && console.warn) console.warn("[pharos-settings] slots.register 失败：", e);
			}
		}

		if (typeof slots.inject === "function") {
			try {
				var offInject = slots.inject(SLOT_NAME, registerView);
				if (typeof offInject === "function") disposers.push(offInject);
			} catch (e) {
				// inject 不可用时退回直接注册（槽位已由 settings-plugins 声明）
				registerView();
			}
		} else {
			registerView();
		}

		// Issue #46：插件管理器详情页健康检查卡片（DSH v0.2.2+ plugins.detail.section）
		function registerHealth() {
			if (disposed) return;
			try {
				var off = slots.register({
					name: SLOT_PLUGIN_DETAIL,
					id: SLOT_HEALTH_ID,
					order: SLOT_HEALTH_ORDER
				}, PharosPluginHealthSection);
				if (typeof off === "function") disposers.push(off);
			} catch (e) { /* 宿主不支持 plugins.detail.section 时静默跳过 */ }
		}
		if (typeof slots.inject === "function") {
			try {
				var offHealthInject = slots.inject(SLOT_PLUGIN_DETAIL, registerHealth);
				if (typeof offHealthInject === "function") disposers.push(offHealthInject);
			} catch (e) { /* 老宿主未声明 plugins.detail.section，静默跳过 */ }
		}

		return function cleanup() {
			disposed = true;
			if (legacyIconCleanup) {
				try { legacyIconCleanup(); } catch (e) { /* 幂等 */ }
				legacyIconCleanup = null;
			}
			for (var i = disposers.length - 1; i >= 0; i--) {
				try { disposers[i](); } catch (e) { /* 幂等 */ }
			}
			disposers.length = 0;
		};
	}

	PharosSettingsView._internals = {
		defaultConfig: defaultConfig,
		mergeConfig: mergeConfig,
		templatePresetOf: templatePresetOf,
		migrateTemplate: migrateTemplate,
		STR: STR,
		resolveLang: resolveLang,
		t: t,
		slotLabelOf: slotLabelOf,
		PharosSettingsView: PharosSettingsView
	};

	// ---- 导出尾部（内联安全：仅追加属性，见文件头 ④）----
	// [settings-view:tail] pharos-client 内联进 client.js 时可整段移除本尾部；
	// 保留亦安全：只向 module.exports 追加 mountSettingsSection，client.js 末尾
	// 会整体重绑 module.exports，故不影响 {name, inject, apply}。
	var mod = typeof module === "object" && module !== null ? module : null;
	var exp = mod && mod.exports ? mod.exports : (typeof exports === "object" && exports !== null ? exports : null);
	if (exp && typeof exp === "object") {
		exp.mountSettingsSection = mountSettingsSection;
		exp._internals = PharosSettingsView._internals;
	}
})(typeof window !== "undefined" ? window : (typeof globalThis !== "undefined" ? globalThis : this));
