// dsh-pharos — browser half (v0.5.0 · M2 per-turn stats: cache-hit rate + TPS from official projections).
//
// 法罗斯灯塔 —— 你不在时替你守望 DSH：
//   1. "需要你操作" — approval / plan-review / question via uiSession
//      pending interactions -> toast + distinct chime + "🔔 需要你 ·" marker;
//      unanswered requests re-alert once after reAlertMs ("仍未处理").
//   2. "回复完成" — a session's run ends (running true->false, or
//      completionUnread) -> toast + chime + duration summary.
//   3. v0.4 (M1) 新增 — 消费 host 半的 PharosEvent 帧（SSE，同源
//      /pharos/api/stream）：done / error / interrupted / limit / job /
//      remote / test；error 用重低音与"出错"文案，interrupted/limit 用中音
//      警示；通知不可用时以页内 toast（#dsh-pharos-toast-box，上限 4 条）
//      兜底，外加 ⏳ 标题闪烁；quiet hours 跨午夜静默；skipSubagents 过滤
//      子代理帧；双源（uiSession + SSE）done 去重共享会话级节流；服务端
//      /pharos/api/config 优先、localStorage 回退；设置页挂在
//      settings.section（顶级「设置 → 消息通知」分区；视图来自
//      lib/settings-view.js，内联于本文件尾部的 region 块，规范源保持独立文件，
//      见 tools/sync-settings-view.mjs）。迁移依据见 settings-view.js 文件头 ②。
//
// Design notes (lessons from dsh-notify-me / dsh-turn-notify / dsh-my-notify /
// dsh-session-notify):
//   - cordis 上下文代理：未声明在插件 inject 里的服务，ctx.get 返回空、直接
//     属性读（ctx.sessions / ctx.uiSession / ctx.slots）会抛
//     "cannot get property X without inject"。插件必须把 apply 与设置页读取的
//     全部服务声明进 inject：["sessions", "uiSession", "slots"]。
//   - 服务按树序激活，uiSession 可能比本条目晚——apply 采用延迟接管 + 500ms
//     重试（照 dsh-notify-me），缺服务不炸、就绪即接管；apply 自身永不外抛
//     （cordis 会把失败条目上报为 web boot 失败，触发 fail-loud 恢复流程）。
//   - Error/interrupt/limit events live in the host turn stream; the browser
//     receives them as SSE frames (browser sessionStatus store alone cannot
//     derive them).
//   - Alert rendering stays hand-rolled (Notification / WebAudio / title);
//     zero dependency requires in this factory body — React is only needed by
//     the settings view and is resolved lazily when the tab renders.
window.__ModuleLoader__.load({
	id: "dsh-pharos",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;

		const API_KEY = "__dshPharos";
		const CONFIG_KEY = "dshPharos.config";
		const MARKER = "🔔 需要你 · ";
		const BLINK_PREFIX = "⏳ ";
		const BLINK_TICKS = 12;        // 12 x 500ms = 6s
		const SSE_DEDUPE_MS = 2000;    // per-frame dedupe window（host 另有一层 3000ms）
		const TOAST_MAX = 4;
		const TOAST_LIFETIME_MS = 6000;
		// 支持 DSH --public-url 反向代理路径前缀（如 https://app.example/ui/ → /ui/pharos/api/...）；
		// 根路径或非 http(s)（如 dsh-app://app/）保持原样 /pharos/api/...。
		function pharosApiUrl(subpath) {
			const clean = String(subpath || "").replace(/^\/+/, "");
			const fallback = "/pharos/api/" + clean;
			try {
				const baseURI = typeof document !== "undefined" && typeof document.baseURI === "string"
					? document.baseURI : "";
				if (!/^https?:\/\//i.test(baseURI)) return fallback;
				const pathname = new URL("pharos/api/" + clean, baseURI).pathname;
				return pathname && pathname.startsWith("/") ? pathname : fallback;
			} catch {
				return fallback;
			}
		}

		const DEFAULT_CONFIG = {
			enabled: true,          // master switch (kills toast, sound, marker)
			toast: true,            // system notification
			sound: true,            // WebAudio chime
			volume: 0.5,            // chime volume 0..1
			autoFocus: true,        // click on toast brings DSH to front
			attentionHiddenOnly: false, // "需要你": only when page hidden/background
			doneHiddenOnly: true, // 向后兼容（由 doneNotifyMode 取代）
			// v0.6.1：完成提醒三档 off | hidden(默认，同竞品) | always
			doneNotifyMode: "hidden",   // "回复完成": only when page hidden/background
			currentQuiet: true,     // "需要你" on the focused session: marker only
			minIntervalMs: 6000,    // per-session throttle for "完成"
			minTurnDurationMs: 0,   // short-turn suppression threshold in ms (0 = off)
			reAlertMs: 600000,      // unanswered "需要你" re-alert delay
			blinkFallback: true,    // ⏳ title blink when notifications unavailable
			language: "auto",       // 'auto' | 'zh' | 'en'
			quietHours: { enabled: false, start: "23:00", end: "08:00" },
			scheduleBypassQuietHours: false, // allow scheduled/cron alerts to bypass quiet hours
			skipSubagents: true,    // drop host frames with agentType==='subagent'
			subagentFilterMode: "done-only", // 'all' | 'done-only' | 'none'
			skipImManagedWebhooks: true, // skip outbound webhooks for DSH IM-managed sessions
			jobEvents: true,        // host may produce job frames (jobs service)
			accountAlerts: true,    // alert on DeepSeek account session-expired / sign-in-required
			workflowEvents: false,  // host workflow phase/agent alerts (restart to enable)
			workflowLog: false,     // host workflow/log sampled silent frames (restart to enable)
			hostNotify: false,      // macOS osascript / Linux notify-send (host half)
			awayDigest: true,       // summarize quiet-hours unread notifications when quiet hours end
			allowPrivateWebhookUrls: false, // allow private/loopback webhook targets (metadata always blocked)
			agentNotifyTool: true,  // register pharos_notify agent tool when tools service is present
			watchdog: { enabled: false, stallMs: 300000, toolLoopThreshold: 5, compactionLoopThreshold: 3, compactionWindowMs: 600000, cooldownMs: 300000 },
			eventToggles: {},
			routingRules: [],
			apiToken: "",           // token echoed from server config (masked)
			webhooks: []            // mirrored list (server is authoritative)
		};

		const TEXT = {
			zh: {
				attentionTitle: "需要你操作",
				attentionBody: (sessionTitle, detail, reAlert) =>
					`会话「${sessionTitle}」需要你操作${detail ? `：${detail}` : ""}${reAlert ? "（仍未处理）" : ""}。`,
				doneTitle: "任务已完成",
				doneBody: (sessionTitle, summary) =>
					`会话「${sessionTitle}」已完成${summary ? ` · ${summary}` : ""}，点击回到 DSH 查看。`,
				errorTitle: "运行出错",
				errorBody: (sessionTitle, note) =>
					`会话「${sessionTitle}」运行出错${note ? `：${note}` : ""}，点击回去看看。`,
				interruptedTitle: "已被中断",
				interruptedBody: (sessionTitle, note) =>
					`会话「${sessionTitle}」被中断${note ? `：${note}` : ""}。`,
				limitTitle: "已达上限",
				limitBody: (sessionTitle, note) =>
					`会话「${sessionTitle}」已触达上限${note ? `：${note}` : ""}，可能需要调整参数或等待冷却。`,
				jobTitle: "后台任务",
				jobBody: (sessionTitle, note) =>
					`后台任务变更「${sessionTitle}」${note ? `：${note}` : ""}。`,
				remoteTitle: "远程触发",
				remoteBody: (note) =>
					`收到远程通知${note ? `：${note}` : ""}。`,
				// M2.5 workflow：host 的 note 只产片段，「工作流『…』」前缀统一在这里加
				// （两边都加会渲染成「工作流『工作流…』」）。
				workflowTitle: "工作流进展",
				workflowBody: (sessionTitle, note) =>
					`工作流「${sessionTitle}」${note ? note : "有进展"}。`,
				watchdogTitle: "任务疑似卡住",
				watchdogBody: (sessionTitle, note) =>
					`会话「${sessionTitle}」看门狗告警${note ? `：${note}` : ""}。`,
				testTitle: "测试提醒",
				duration: (ms) => {
					if (ms >= 60000) return `耗时 ${Math.round(ms / 60000)} 分钟`;
					return `耗时 ${Math.max(0.1, Math.round(ms / 100) / 10)} 秒`;
				},
				testBody: "测试提醒"
			},
			en: {
				attentionTitle: "Action needed",
				attentionBody: (sessionTitle, detail, reAlert) =>
					`「${sessionTitle}」needs your input${detail ? `: ${detail}` : ""}${reAlert ? " (still pending)" : ""}.`,
				doneTitle: "Task done",
				doneBody: (sessionTitle, summary) =>
					`「${sessionTitle}」finished${summary ? ` · ${summary}` : ""} — click to go back to DSH.`,
				errorTitle: "Agent error",
				errorBody: (sessionTitle, note) =>
					`「${sessionTitle}」hit an error${note ? `: ${note}` : ""} — click to inspect.`,
				interruptedTitle: "Interrupted",
				interruptedBody: (sessionTitle, note) =>
					`「${sessionTitle}」was interrupted${note ? `: ${note}` : ""}.`,
				limitTitle: "Limit reached",
				limitBody: (sessionTitle, note) =>
					`「${sessionTitle}」hit a limit${note ? `: ${note}` : ""} — consider tuning parameters.`,
				jobTitle: "Background job",
				jobBody: (sessionTitle, note) =>
					`Background job «${sessionTitle}»${note ? `: ${note}` : ""}.`,
				remoteTitle: "Remote notice",
				remoteBody: (note) =>
					`Remote notice received${note ? `: ${note}` : ""}.`,
				workflowTitle: "Workflow progress",
				workflowBody: (sessionTitle, note) =>
					`Workflow «${sessionTitle}»${note ? ` ${note}` : " progressed"}.`,
				watchdogTitle: "Watchdog alert",
				watchdogBody: (sessionTitle, note) =>
					`Watchdog alert for «${sessionTitle}»${note ? `: ${note}` : ""}.`,
				testTitle: "Test alert",
				duration: (ms) => {
					if (ms >= 60000) return `${Math.round(ms / 60000)} min`;
					return `${Math.max(0.1, Math.round(ms / 100) / 10)} s`;
				},
				testBody: "test alert"
			}
		};

		function language() {
			const lang = state.config.language;
			if (lang === "zh") return "zh";
			if (lang === "en") return "en";
			try {
				const base = String(document.documentElement?.lang ?? (typeof navigator !== "undefined" ? navigator.language : "") ?? "");
				return base.toLowerCase().startsWith("zh") ? "zh" : "en";
			} catch {
				return "zh";
			}
		}

		function livePermission() {
			try { return typeof Notification === "undefined" ? "denied" : Notification.permission; }
			catch { return "denied"; }
		}
		function isPageHidden() {
			try { return typeof document !== "undefined" && document.visibilityState === "hidden"; }
			catch { return false; }
		}

		// ---- config ----
		const state = { config: { ...DEFAULT_CONFIG }, configSource: "local" };
		let desktopNativeNotifications = false;
		let hostNotifySupported = false;
		let hostPlatform = "";
		let syncPresenceHook = null;
		function resolveSubagentFilterMode(cfg) {
			const m = cfg && cfg.subagentFilterMode;
			if (m === "all" || m === "done-only" || m === "none") return m;
			if (cfg && cfg.skipSubagents === false) return "none";
			if (cfg && cfg.skipSubagents === true) return "all";
			return "done-only";
		}
		function normalizeSubagentPrefs(next, patch) {
			if (patch && (patch.subagentFilterMode === "all" || patch.subagentFilterMode === "done-only" || patch.subagentFilterMode === "none")) {
				next.subagentFilterMode = patch.subagentFilterMode;
				next.skipSubagents = patch.subagentFilterMode !== "none";
			} else if (patch && typeof patch.skipSubagents === "boolean") {
				next.skipSubagents = patch.skipSubagents;
				next.subagentFilterMode = patch.skipSubagents ? "all" : "none";
			} else {
				const mode = resolveSubagentFilterMode(next);
				next.subagentFilterMode = mode;
				next.skipSubagents = mode !== "none";
			}
			return next;
		}
		function loadConfig() {
			try {
				const raw = window.localStorage?.getItem(CONFIG_KEY);
				if (raw) {
					const parsed = JSON.parse(raw);
					state.config = normalizeSubagentPrefs({ ...DEFAULT_CONFIG, ...parsed }, parsed);
				}
			} catch { /* defaults */ }
		}
		function saveConfig() {
			try { window.localStorage?.setItem(CONFIG_KEY, JSON.stringify(state.config)); } catch { /* non-persistent session */ }
		}
		function setConfig(partial) {
			const { desktopNativeNotifications: ignoredCapability, hostNotifySupported: ignoredHostNotify, hostPlatform: ignoredHostPlatform, ...preferences } = partial ?? {};
			state.config = normalizeSubagentPrefs({ ...state.config, ...preferences }, preferences);
			saveConfig();
			if (typeof syncPresenceHook === "function") syncPresenceHook();
			return state.config;
		}
		function resetConfig() {
			state.config = { ...DEFAULT_CONFIG };
			saveConfig();
			if (typeof syncPresenceHook === "function") syncPresenceHook();
			return state.config;
		}
		// 服务端配置优先：GET /pharos/api/config 成功时深合并覆盖 localStorage 偏好。
		// （密钥字段打码视图会原样缓存——浏览器侧不使用 token/secret。）
		function mergeServerConfig(serverCfg) {
			if (!serverCfg || typeof serverCfg !== "object") return;
			if (Object.prototype.hasOwnProperty.call(serverCfg, "desktopNativeNotifications")) {
				desktopNativeNotifications = serverCfg.desktopNativeNotifications === true;
				const { desktopNativeNotifications: capability, ...preferences } = serverCfg; serverCfg = preferences;
			}
			if (Object.prototype.hasOwnProperty.call(serverCfg, "hostNotifySupported")) {
				hostNotifySupported = serverCfg.hostNotifySupported === true;
				const { hostNotifySupported: hostCap, ...preferences } = serverCfg; serverCfg = preferences;
			}
			if (Object.prototype.hasOwnProperty.call(serverCfg, "hostPlatform")) {
				hostPlatform = typeof serverCfg.hostPlatform === "string" ? serverCfg.hostPlatform : "";
				const { hostPlatform: hp, ...preferences } = serverCfg; serverCfg = preferences;
			}
			const merged = normalizeSubagentPrefs({ ...state.config, ...serverCfg }, serverCfg);
			if (serverCfg.quietHours && typeof serverCfg.quietHours === "object") {
				merged.quietHours = { ...(state.config.quietHours ?? {}), ...serverCfg.quietHours };
			}
			if (Array.isArray(serverCfg.webhooks)) merged.webhooks = serverCfg.webhooks;
			state.config = merged;
			state.configSource = "server";
			saveConfig();
			if (typeof syncPresenceHook === "function") syncPresenceHook();
		}

		// ---- quiet hours（跨午夜；严格 HH:mm，与 lib/host/frames.js isQuietNow 同口径）----
		function parseClockStrict(value) {
			if (typeof value !== "string") return null;
			const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
			if (!m) return null;
			return Number(m[1]) * 60 + Number(m[2]);
		}
		function quietHoursActive() {
			const qh = state.config.quietHours;
			if (!qh || !qh.enabled || !qh.start || !qh.end) return false;
			const start = parseClockStrict(qh.start);
			const end = parseClockStrict(qh.end);
			if (start === null || end === null || start === end) return false;
			let now;
			try { now = new Date(); } catch { return false; }
			const cur = now.getHours() * 60 + now.getMinutes();
			return start < end ? (cur >= start && cur < end) : (cur >= start || cur < end);
		}

		// ---- chime: WebAudio, per-kind patterns ----
		function playChime(kind) {
			const cfg = state.config;
			if (!cfg.sound) return;
			try {
				const AudioCtx = window.AudioContext || window.webkitAudioContext;
				if (!AudioCtx) return;
				const vol = Math.max(0, Math.min(1, cfg.volume));
				const ac = new AudioCtx();
				const note = (freq, at, dur, v) => {
					const osc = ac.createOscillator();
					const gain = ac.createGain();
					osc.type = "sine";
					osc.frequency.value = freq;
					const t0 = ac.currentTime + at;
					gain.gain.setValueAtTime(0.0001, t0);
					gain.gain.exponentialRampToValueAtTime(v * vol, t0 + 0.03);
					gain.gain.setValueAtTime(v * vol, t0 + dur - 0.05);
					gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
					osc.connect(gain);
					gain.connect(ac.destination);
					osc.start(t0);
					osc.stop(t0 + dur + 0.06);
				};
				if (ac.state === "suspended") ac.resume();
				if (kind === "attention") {
					note(988, 0, 0.14, 0.14);    // B5
					note(784, 0.13, 0.14, 0.14);  // G5
					note(659, 0.26, 0.26, 0.14);  // E5
				} else if (kind === "error") {
					note(220, 0, 0.22, 0.16);     // A3 重低音
					note(165, 0.2, 0.34, 0.16);   // E3
					note(131, 0.5, 0.40, 0.14);   // C3
				} else if (kind === "interrupted") {
					note(523, 0, 0.14, 0.13);     // C5 中音警示
					note(494, 0.13, 0.14, 0.13);  // B4
					note(440, 0.26, 0.3, 0.13);   // A4
				} else if (kind === "limit" || kind === "watchdog") {
					note(587, 0, 0.16, 0.14);     // D5
					note(440, 0.15, 0.16, 0.14);  // A4
					note(349, 0.3, 0.34, 0.14);   // F4
				} else {
					// 默认/兜底音（含 M2.5 的 workflow 与 job）——M2.5 刻意不给 workflow
					// 专属音型：工作流事件语义是「进度」，与 done 的完成音同属常规提示，
					// 复用上行二音即可；真要区分可复用 limit 的下行三音。
					note(880, 0, 0.16, 0.12);     // A5
					note(1318.51, 0.14, 0.26, 0.12); // E6
				}
				setTimeout(() => ac.close().catch(() => {}), 1000);
			} catch { /* audio unavailable */ }
		}

		// ---- helpers bound per apply ----
		let bindings = null; // { ctx, uiSession, statusStore, sessions }
		function sessionTitle(sessionId) {
			try {
				const row = bindings.sessions.list.getSnapshot().byId[sessionId];
				return row && row.displayTitle ? row.displayTitle : sessionId;
			} catch { return sessionId; }
		}
		function currentSessionId() {
			try { return bindings.uiSession.current.value?.key; } catch { return void 0; }
		}
		function pendingDetail(interaction) {
			try {
				if (!interaction) return "";
				if (interaction.kind === "approval") {
					const parts = [];
					if (interaction.toolName) parts.push(interaction.toolName);
					if (interaction.reason) parts.push(interaction.reason);
					else if (interaction.displayReason) parts.push(interaction.displayReason);
					return parts.join(" · ");
				}
				if (interaction.questions && interaction.questions.length > 0) {
					const q = interaction.questions[0];
					return typeof q === "string" ? q : (q?.question ?? "");
				}
				if (interaction.reason) return interaction.reason;
				return "";
			} catch { return ""; }
		}
		function interactionKey(sessionId, interaction) {
			try { return String(interaction?.key ?? `${sessionId}:${interaction?.kind ?? "pending"}`); }
			catch { return `${sessionId}:pending`; }
		}
		function baseTitleOf() {
			try {
				let t = document.title;
				if (t.startsWith(BLINK_PREFIX)) t = t.slice(BLINK_PREFIX.length);
				if (t.startsWith(MARKER)) t = t.slice(MARKER.length);
				return t;
			} catch { return ""; }
		}

		function prefersReducedMotion() {
			try {
				return typeof window !== "undefined"
					&& typeof window.matchMedia === "function"
					&& window.matchMedia("(prefers-reduced-motion: reduce)").matches === true;
			} catch { return false; }
		}

		// ---- title marker (🔔) ----
		let markerActive = false;
		let markerBase = "";
		let markerTimer = null;
		function paintTitle() {
			try {
				const title = document.title;
				if (markerActive) {
					if (!title.startsWith(MARKER) && !title.startsWith(BLINK_PREFIX)) document.title = MARKER + title;
				} else if (markerBase && title === MARKER + markerBase) {
					document.title = markerBase;
				}
			} catch { /* ignore */ }
		}
		function ensureMarkerTimer() {
			if (markerTimer !== null) return;
			markerTimer = setInterval(paintTitle, 800);
		}
		function stopMarkerTimer() {
			if (markerTimer !== null) { clearInterval(markerTimer); markerTimer = null; }
		}
		function setMarker(on) {
			const cfg = state.config;
			on = on && cfg.enabled;
			if (on === markerActive) return;
			markerActive = on;
			try {
				if (on) {
					const cur = baseTitleOf();
					markerBase = cur;
					document.title = MARKER + cur;
					if (!prefersReducedMotion()) ensureMarkerTimer();
				} else {
					if (markerBase) document.title = markerBase;
					markerBase = "";
					stopMarkerTimer();
				}
			} catch { /* ignore */ }
		}

		// ---- blink fallback (⏳), 6s ----
		let blink = null;
		function stopBlink() {
			if (blink === null) return;
			if (blink.timer !== null) clearInterval(blink.timer);
			if (blink.on) { try { document.title = blink.base; } catch { /* ignore */ } }
			blink = null;
		}
		function blinkStart() {
			if (blink !== null) return;
			try {
				const base = baseTitleOf();
				if (prefersReducedMotion()) {
					blink = { ticks: 0, on: true, base, timer: null };
					document.title = BLINK_PREFIX + base;
					return;
				}
				blink = { ticks: 0, on: false, base, timer: null };
				blink.timer = setInterval(() => {
					if (blink === null) return;
					blink.ticks++;
					if (blink.ticks >= BLINK_TICKS) { stopBlink(); return; }
					blink.on = !blink.on;
					document.title = blink.on ? BLINK_PREFIX + blink.base : blink.base;
				}, 500);
			} catch { blink = null; }
		}

		// ---- DOM toast fallback（系统通知不可用/被拒时）----
		let toastBox = null;
		/**
		 * 把 style 对象应用到元素。
		 * ⚠️ 不能写 `el.style = { ... }` —— 真实 DOM 里 `el.style` 是只读的
		 * CSSStyleDeclaration（没有 setter），赋值在非严格模式下**静默失败**：
		 * 元素被创建、append 了，却没有任何样式（透明、无固定定位），
		 * 表现为「点了测试按钮什么都没出现」。v0.4 引入、一直没被发现。
		 * 测试桩的 DOM 元素是普通对象（style 可写），故测试通过而真机失败。
		 */
		function applyStyle(el, obj) {
			if (!el) return;
			try {
				if (el.style && typeof el.style.setProperty === "function") {
					// 真实 CSSStyleDeclaration：el.style 只读，只能逐条 setProperty
					for (const [k, v] of Object.entries(obj)) {
						el.style.setProperty(k.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase()), String(v));
					}
					return;
				}
				// 测试桩的普通对象：style 可写，直接合并
				el.style = { ...(el.style || {}), ...obj };
			} catch { /* 样式失败不应影响通知本身 */ }
		}

		function toastBoxEl() {
			try {
				if (toastBox && (toastBox.parentNode || toastBox.parent)) return toastBox;
				toastBox = document.getElementById("dsh-pharos-toast-box");
				if (!toastBox) {
					toastBox = document.createElement("div");
					toastBox.id = "dsh-pharos-toast-box";
					toastBox.className = "dsh-pharos-toast-box";
					if (typeof toastBox.setAttribute === "function") {
						toastBox.setAttribute("role", "region");
						toastBox.setAttribute("aria-label", language() === "en" ? "Notifications" : "消息通知");
					}
					applyStyle(toastBox, { position: "fixed", right: "16px", bottom: "16px", zIndex: 2147483647 });
					document.body.appendChild(toastBox);
				}
				return toastBox;
			} catch { return null; }
		}
		function showDomToast(sessionId, kind, title, body, opts) {
			const box = toastBoxEl();
			if (!box) return;
			try {
				const els = box.children ?? [];
				while (els.length >= TOAST_MAX && els.length > 0) {
					const oldest = els[0];
					if (oldest && typeof oldest.remove === "function") oldest.remove();
					else els.shift();
				}
				const isUrgent = kind === "error" || kind === "limit" || kind === "watchdog" || kind === "attention" || kind === "needs-you";
				const clickable = !(opts && opts.clickable === false) && Boolean(sessionId && sessionId !== "digest");
				const didFocus = (opts && opts.autoFocus) !== false;
				const el = document.createElement("div");
				el.className = "dsh-pharos-toast";
				if (typeof el.setAttribute === "function") {
					el.setAttribute("role", isUrgent ? "alert" : "status");
					el.setAttribute("aria-live", isUrgent ? "assertive" : "polite");
					el.setAttribute("aria-atomic", "true");
					el.setAttribute("tabindex", "0");
				}
				el.tabIndex = 0;
				applyStyle(el, {
					position: "relative",
					padding: "10px 30px 10px 14px",
					margin: "8px 0",
					background: kind === "error" ? "#7a1f1f" : (kind === "limit" || kind === "interrupted" || kind === "watchdog" ? "#7a5a1f" : "#1f3a5f"),
					color: "#fff",
					borderRadius: "8px",
					boxShadow: "0 2px 10px rgba(0,0,0,.3)",
					cursor: clickable ? "pointer" : "default",
					maxWidth: "320px",
					font: "13px/1.5 system-ui, sans-serif",
				});
				const titleEl = document.createElement("div");
				titleEl.textContent = title;
				applyStyle(titleEl, { fontWeight: 600, marginBottom: "2px" });
				const bodyEl = document.createElement("div");
				bodyEl.textContent = body;
				applyStyle(bodyEl, { opacity: 0.9 });
				const closeBtn = document.createElement("button");
				closeBtn.type = "button";
				closeBtn.className = "dsh-pharos-toast-close";
				closeBtn.textContent = "×";
				if (typeof closeBtn.setAttribute === "function") {
					closeBtn.setAttribute("type", "button");
					closeBtn.setAttribute("aria-label", language() === "en" ? "Close" : "关闭");
				}
				applyStyle(closeBtn, {
					position: "absolute",
					top: "6px",
					right: "6px",
					background: "transparent",
					border: "none",
					color: "inherit",
					cursor: "pointer",
					fontSize: "16px",
					lineHeight: "1",
					padding: "2px 4px",
					opacity: 0.85,
				});
				el.appendChild(titleEl);
				el.appendChild(bodyEl);
				el.appendChild(closeBtn);
				let timer = null;
				let dismissed = false;
				let hovered = false;
				let focused = false;
				const clearTimer = () => {
					if (timer !== null) {
						try { clearTimeout(timer); } catch { /* ignore */ }
						timer = null;
					}
				};
				const dismiss = () => {
					if (dismissed) return;
					dismissed = true;
					clearTimer();
					try { el.remove(); } catch { /* ignore */ }
				};
				const startTimer = () => {
					if (dismissed || hovered || focused) return;
					clearTimer();
					timer = setTimeout(() => { dismiss(); }, TOAST_LIFETIME_MS);
				};
				const activate = () => {
					if (didFocus) focusWindow();
					if (clickable) openSession(sessionId, "dom-toast");   // via: 点的是页内 toast 而非系统通知
					dismiss();
				};
				closeBtn.addEventListener("click", (ev) => {
					if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
					dismiss();
				});
				el.addEventListener("click", () => { activate(); });
				el.addEventListener("keydown", (ev) => {
					const key = ev && ev.key;
					if (key === "Escape") {
						if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
						dismiss();
					} else if (key === "Enter" || key === " " || key === "Spacebar") {
						if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
						activate();
					}
				});
				el.addEventListener("mouseenter", () => { hovered = true; clearTimer(); });
				el.addEventListener("mouseleave", () => { hovered = false; startTimer(); });
				el.addEventListener("focusin", () => { focused = true; clearTimer(); });
				el.addEventListener("focusout", () => { focused = false; startTimer(); });
				el.addEventListener("focus", () => { focused = true; clearTimer(); });
				el.addEventListener("blur", () => { focused = false; startTimer(); });
				box.appendChild(el);
				startTimer();
			} catch { /* DOM 不可用时静默 */ }
		}

		// ---- deliver ----
		function pageFocused() {
			try { return typeof document !== "undefined" && document.visibilityState !== "hidden" && document.hasFocus(); } catch { return true; }
		}
		function isWindowsElectron() {
			const ua = typeof navigator !== "undefined" ? navigator.userAgent ?? "" : "";
			return /Windows NT/i.test(ua) && /Electron\//i.test(ua);
		}
		function focusWindow() {
			try { window.focus(); } catch { /* ignore */ }
			// Web focus alone does not restore a minimized BrowserWindow on Windows.
			// Ask the local host to open DSH's fixed protocol; the single-instance owner restores it.
			if (isWindowsElectron() && typeof fetch === "function") {
				try {
					Promise.resolve(fetch(pharosApiUrl("desktop-focus"), {
						method: "POST", headers: { "content-type": "application/json", "x-pharos-desktop": "1" }, body: "{}",
					})).then((res) => {
						navLog({ outcome: res.ok ? "focus-requested" : "focus-request-failed", via: "desktop-protocol", status: res.status });
					}, () => navLog({ outcome: "focus-request-failed", via: "desktop-protocol" }));
				} catch { navLog({ outcome: "focus-request-failed", via: "desktop-protocol" }); }
			}
		}

		// ---- 跳会话（点击通知 / 点击页内 toast） ----
		//
		// 语义澄清（v0.6.3 修复）：**`session.open()` 不是「切换会话」**。
		// 它是「首次打开该会话的事件流 + 拉历史尾页」（api-session-controller
		// client.js:1856 `doOpen()` → `new SessionEventStream(...)`），
		// 一行 UI 导航都不碰；主区渲染哪个会话由 `uiSession.current` 决定，
		// 而它的取值按 **retain 计数**挑（ui-session client.js:283 / :340
		// `retainedBy.mainView > 0`）。故旧写法
		// `sessions.binding(id)?.session.open()` 对**非主视图会话**必然空转：
		// `binding(id)` = `scopes.get(id)?.binding`，而 `scopes` 只在
		// `retain()` 时 materialize（:3473），未 retain 的会话返回 undefined。
		//
		// 真正的导航入口是 `uiWorkspace.openSession(id)`
		// （client-ui-workspace client.js:821 → `replaceMain(target, signal,
		// "reveal")`）：它做 retain(mainView) → selection.set({sessionId}) →
		// layout.selectPanel(null)。官方插件同款调用见 client-ui-chat
		// （`ctx.uiWorkspace.openSession(childId)` 跳子会话）。
		//
		// 对标：社区通知插件（notify-me v1.1.8 / session-notify / turn-notify /
		// my-notify）在当前运行时**全军覆没**——notify-me 调的 `sessions.open(id)`
		// 连方法都不存在（守卫 `typeof svc.open !== "function"` 直接 return，只剩
		// window.focus()）；turn-notify 靠模拟点击侧边栏会话行的 DOM hack 绕过；
		// session-notify 压根不尝试跳。根因是当年 GUI 无路由抽象（无 hash、无
		// /session/ 路径、无自定义 scheme），故 `{sessionUrl}` 深链被删除。
		// pharos 是这几家里**唯一手里握着可用 API 却仍走老 workaround** 的。
		// ---- 跳会话判定轨迹（v0.6.3 可观测性） ----
		//
		// 「点了通知没跳」是本功能**唯一无法自证成败**的失败模式：失败即静默，
		// 用户看不到任何提示，历史版本里我们因此反复误判（先怪 API、再怪 mock）。
		// 这里把每次点击的判定结果落成环形记录，随 debug() 暴露给设置页 Debug 区。
		// 纯观测、不参与判定；开销为每次点击一次 push + 固定 20 条上限。
		const NAV_TRACE_MAX = 20;
		const navTrace = [];
		function navLog(entry) {
			try {
				navTrace.push({ at: Date.now(), ...entry });
				while (navTrace.length > NAV_TRACE_MAX) navTrace.shift();
			} catch { /* 观测失败不影响跳转 */ }
		}
		// 投递轨迹：每次 deliver 走**哪条渠道**发了什么。真机排查「点了横幅没反应」时
		// 需要区分「通知根本没发」与「发了但点击没回来」——navLog 只覆盖后者。
		const deliverTrace = [];
		function deliverLog(entry) {
			try {
				deliverTrace.push({ at: Date.now(), ...entry });
				while (deliverTrace.length > NAV_TRACE_MAX) deliverTrace.shift();
			} catch { /* 观测失败不影响投递 */ }
		}
		function navServiceState() {
			const s = bindings?.sessions?.list?.getSnapshot?.();
			const wSvc = resolveWorkspaces();
			const w = wSvc?.list?.getSnapshot?.();
			const nav = resolveUiWorkspace();
			return {
				uiWorkspace: nav ? "ok" : "missing",
				uiWorkspaceCached: !!bindings?.uiWorkspace,
				workspaces: !!wSvc,
				// 采样时的主视图会话 —— 与 navLog 里的 currentAtClick 对照，
				// 即可判断「点击时读到的当前会话」是否陈旧。
				currentSessionId: currentSessionId() ?? null,
				sessionsIds: Array.isArray(s?.ids) ? s.ids.length : null,
				sessionsPhase: s?.phase ?? null,
				workspacesState: w?.state ?? null,
				workspacesPhase: w?.phase ?? null
			};
		}
		function openSession(sessionId, from) {
			if (!sessionId) { navLog({ sessionId: sessionId ?? null, outcome: "no-sessionId", from: from ?? null }); return; }
			if (!bindings) { navLog({ sessionId, outcome: "not-bound", from: from ?? null }); return; }
			// ① 可达性闸门：对齐官方 `sessionLinkState`（client-ui-schedule，
			//    lib/types/client/session-link.js）。三条口径与官方一致，且
			//    **加载中一律不跳**（宁可少跳，也不要跳进归档）：
			//      - workspaces.state === 'error' → 不跳（投影出错，不能信）
			//      - sessions/workspaces.phase === 'pending' → 不跳（列表未就绪，
			//        此时 archivedSessionIds 往往还是空数组，会漏判归档）
			//      - archivedSessionIds 含该 id → 不跳
			//      - **不在 sessions.ids → 不跳**。刻意用 `ids` 而非 `byId`：
			//        官方注释写明 byId 另含「live Client generations 的本地兜底行」，
			//        即 byId ⊋ ids；宿主列表已丢弃的会话在 byId 里仍可能有行。
			//    workflow 帧的 sessionId 是 **runId**，同样落在这里被拦下。
			if (!linkStateOk(sessionId)) { navLog({ sessionId, outcome: "gate-blocked", from: from ?? null, detail: linkBlockReason(sessionId) }); return; }
			// ② 主路径：uiWorkspace.openSession（真正切视图）。
			//    惰性解析且**只在调用成功后缓存** —— 见 resolveUiWorkspace 注释。
			const nav = resolveUiWorkspace();
			// 点了「本来就停着的那个会话」是最容易被误判成 bug 的情形：
			// 导航**成功**了，但界面当然不会变化。真机排查「完成通知不跳转」时
			// 在此卡了数轮 —— 轨迹里 navigated 与「无变化」无法区分，只能靠推理。
			// 故显式记录，让这种情况一眼可辨。
			//
			// ⚠️ currentAtClick 记录的是**调用那一刻**读到的当前会话；
			//    alreadyCurrent 是它与目标 id 的比较结果。两者分开记，才能区分
			//    「确实停在这」与「读到了陈旧值」——后者会让 alreadyCurrent 误报 true。
			const currentAtClick = currentSessionId() ?? null;
			const alreadyCurrent = currentAtClick === sessionId;
			if (nav) {
				try {
					nav.openSession(sessionId);
					bindings.uiWorkspace = nav; // 成功后才回填缓存
					navLog({ sessionId, outcome: "navigated", from: from ?? null, via: "uiWorkspace", alreadyCurrent, currentAtClick });
					return;
				} catch (error) { navLog({ sessionId, outcome: "nav-threw", from: from ?? null, via: "uiWorkspace", alreadyCurrent, currentAtClick, error: String(error && error.message || error) }); }
			} else {
				navLog({ sessionId, outcome: "no-uiWorkspace", from: from ?? null, alreadyCurrent, currentAtClick });
			}
			// ③ 兜底：老宿主只有 binding().session.open()（拉历史，不切视图）。
			//    保留是为不回归，但**不再期待它切会话**。
			try {
				const session = bindings.sessions.binding?.(sessionId)?.session;
				if (session && typeof session.open === "function") { session.open(); navLog({ sessionId, outcome: "fallback-open", from: from ?? null, via: "binding", alreadyCurrent, currentAtClick }); }
				else navLog({ sessionId, outcome: "fallback-unavailable", from: from ?? null, via: "binding", alreadyCurrent, currentAtClick });
			} catch (error) { navLog({ sessionId, outcome: "fallback-threw", from: from ?? null, alreadyCurrent, currentAtClick, error: String(error && error.message || error) }); }
		}
		// 官方 `sessionLinkState` 的本地等价（语义同源，宿主不存在同名导出）。
		function linkStateOk(sessionId) {
			const sessions = bindings?.sessions?.list?.getSnapshot?.();
			const workspacesSvc = resolveWorkspaces();
			// ⚠️ resolveWorkspaces 返回的是**服务**（只有 .list）；官方 sessionLinkState
			//    读的是**快照** —— state / phase / archivedSessionIds 都在快照上，
			//    不在服务对象上。两者搞混会让三道闸门全部静默失效。
			const workspaces = workspacesSvc?.list?.getSnapshot?.();
			// 投影不可读时**不跳**：宁可漏跳，也不冒险跳进未知状态。
			if (!sessions || !workspaces) return false;
			if (workspaces.state === "error") return false;
			if (sessions.phase === "pending" || workspaces.phase === "pending") return false;
			if (Array.isArray(workspaces.archivedSessionIds) && workspaces.archivedSessionIds.includes(sessionId)) return false;
			return Array.isArray(sessions.ids) && sessions.ids.includes(sessionId);
		}
		// 与 linkStateOk 同序的判定，但**返回被哪一条拦住**（仅用于 navTrace 观测）。
		function linkBlockReason(sessionId) {
			const sessions = bindings?.sessions?.list?.getSnapshot?.();
			const workspaces = resolveWorkspaces()?.list?.getSnapshot?.();
			if (!sessions) return "sessions-snapshot-unreadable";
			if (!workspaces) return "workspaces-service-missing";
			if (workspaces.state === "error") return `workspaces-error(${workspaces.state})`;
			if (sessions.phase === "pending") return "sessions-phase-pending";
			if (workspaces.phase === "pending") return "workspaces-phase-pending";
			if (Array.isArray(workspaces.archivedSessionIds) && workspaces.archivedSessionIds.includes(sessionId)) return "archived";
			if (!Array.isArray(sessions.ids)) return "sessions-ids-unreadable";
			if (!sessions.ids.includes(sessionId)) return "not-in-sessions-ids";
			return "unknown";
		}
		// 惰性解析 workspaces（同 resolveUiWorkspace：strict 优先、不在解析阶段缓存）。
		// workspaces 只用于读归档投影，是纯数据源，缓存半初始化实例的代价远低于
		// uiWorkspace，但仍按同一原则处理 —— 取不到就「不跳」，不冒险。
		function resolveWorkspaces() {
			const cached = bindings?.workspaces;
			if (cached && typeof cached.list?.getSnapshot === "function") return cached;
			for (const strict of [true, false]) {
				try {
					const found = bindings?.ctx?.get?.("workspaces", strict);
					if (found && typeof found.list?.getSnapshot === "function") return found;
				} catch { /* 老宿主无此服务 */ }
			}
			return null;
		}
		// 惰性解析 uiWorkspace。
		//
		// ⚠️ 关于 ctx.get 的 strict 参数（**上一版注释在此判断错误，已更正**）：
		// `strict` **与 inject 声明无关**。ReflectService.get 的 docstring 是
		// "Read a service from the store **without the inject requirement**"，strict
		// 只做一件事：`if (strict && impl.fiber.state !== 2) return`
		// （cordis/lib/index.js:756/766-771）—— 过滤的是**提供方 fiber 是否 ACTIVE**。
		//
		// 因此 `ctx.get(name, false)` 有个反直觉风险：它会把**已注册但尚未 ACTIVE**
		// 的实例也端上来。服务是在自己 fiber 的 apply/effect 里 provide 的，而 state
		// 置 2 发生在 _reload() → _execute() 之后的 _updateState()
		// （cordis/lib/index.js:1349-1370），故存在「可见但半初始化」的窗口。
		// 本插件 bootWhenReady 只等 uiSession.sessionStatus、不等 uiWorkspace，两者
		// 按树序激活，错开是常态。
		//
		// 若把这种实例缓存下来（上一版就踩了），后续每次点击都复用它，调用抛错被
		// 上面的 catch 吞掉 → **永久**退回兜底路径，且静默无日志。故：**优先 strict**
		// （天然只给 ACTIVE 的），non-strict 仅作补充探测；且**解析阶段一律不写缓存**
		// —— 只有 openSession 调用成功才由调用方回填。
		function resolveUiWorkspace() {
			const cached = bindings?.uiWorkspace;
			if (cached && typeof cached.openSession === "function") return cached;
			for (const strict of [true, false]) {
				try {
					const found = bindings?.ctx?.get?.("uiWorkspace", strict);
					if (found && typeof found.openSession === "function") return found;
				} catch { /* 老宿主无此服务 */ }
			}
			return null;
		}
		/** Issue #18：剥离 host note 里已由外层文案展示的会话名前缀与末尾统计括号。 */
		function cleanNoteForDisplay(rawNote, title, hasSummary) {
			if (typeof rawNote !== "string" || rawNote === "") return "";
			let out = rawNote;
			if (hasSummary) {
				out = out
					.replace(/（[^（）]*）\s*$/, "")
					.replace(/\s*\([^()]*\b(?:duration|tokens|cache|tok\/s)\b[^()]*\)\s*$/, "")
					.trimEnd();
			}
			if (title) {
				const escapedTitle = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
				const zhPrefixRe = new RegExp(`^(?:\\[定时任务\\]\\s*)?(?:任务完成|出错|被中断|已中断|达到上限|后台任务[^：]*)：\\s*「${escapedTitle}」\\s*`);
				if (zhPrefixRe.test(out)) {
					out = out.replace(zhPrefixRe, (m) => (m.startsWith("[定时任务]") ? "[定时任务] " : ""));
				} else {
					const enPrefixRe = new RegExp(`^(?:\\[Scheduled\\]\\s*)?(?:Task completed|Error|Interrupted|Limit reached|Background job completed):\\s*"${escapedTitle}"\\s*`);
					if (enPrefixRe.test(out)) {
						out = out.replace(enPrefixRe, (m) => (m.startsWith("[Scheduled]") ? "[Scheduled] " : ""));
					}
				}
			}
			out = out.replace(/^[：:\s]+/, "").trim();
			return (out === "[定时任务]" || out === "[Scheduled]") ? "" : out;
		}
		function notificationFor(kind, sessionId, note, opts) {
			const t = TEXT[language()];
			const title = sessionTitle(sessionId);
			opts = opts ?? {};
			let notifTitle, notifBody;
			if (kind === "attention") {
				notifTitle = t.attentionTitle;
				notifBody = t.attentionBody(title, note, opts.reAlert === true);
			} else if (kind === "done") {
				const cleaned = cleanNoteForDisplay(note, title, Boolean(opts.summary));
				notifTitle = t.doneTitle;
				notifBody = t.doneBody(title, opts.summary) + (cleaned ? `\n${cleaned}` : "");
			} else if (kind === "error") {
				const cleaned = cleanNoteForDisplay(note, title, false);
				notifTitle = t.errorTitle;
				notifBody = t.errorBody(title, cleaned);
			} else if (kind === "interrupted") {
				const cleaned = cleanNoteForDisplay(note, title, false);
				notifTitle = t.interruptedTitle;
				notifBody = t.interruptedBody(title, cleaned);
			} else if (kind === "limit") {
				const cleaned = cleanNoteForDisplay(note, title, false);
				notifTitle = t.limitTitle;
				notifBody = t.limitBody(title, cleaned);
			} else if (kind === "job") {
				notifTitle = t.jobTitle;
				notifBody = t.jobBody(title, note);
			} else if (kind === "remote") {
				const frameTitle = typeof opts.frameSessionTitle === "string" ? opts.frameSessionTitle.trim() : "";
				notifTitle = frameTitle !== "" ? frameTitle : t.remoteTitle;
				notifBody = t.remoteBody(note);
			} else if (kind === "test") {
				notifTitle = t.testTitle;
				notifBody = t.testBody + (note ? `\n${note}` : "");
			} else if (kind === "workflow") {
				// M2.5：优先用帧里的 sessionTitle（host 填的是工作流名），
				// 否则回退查会话表 —— phase/log 的 sessionId 是 runId，查不到会显示裸 id。
				const wfTitle = opts.frameSessionTitle || title;
				notifTitle = t.workflowTitle;
				notifBody = t.workflowBody(wfTitle, note);
			} else if (kind === "watchdog") {
				const wdTitle = opts.frameSessionTitle || title;
				const cleaned = cleanNoteForDisplay(note, wdTitle, false);
				notifTitle = t.watchdogTitle;
				notifBody = t.watchdogBody(wdTitle, cleaned);
			} else {
				notifTitle = t.attentionTitle;
				notifBody = note;
			}
			return { title: notifTitle, body: notifBody };
		}
		// 只记录渠道结果和策略，不记录正文/密钥。构造成功仅表示 requested。
		const recentNotifications = [];
		// Windows 的 Web close 可能只隐藏横幅，通知中心条目仍在。
		// 用 3 个固定短 tag 让系统替换工作流进展，不能再拼入会话 ID。
		const WINDOWS_WORKFLOW_NOTIFICATION_MAX = 3;
		let workflowNotificationSequence = 0;
		const workflowSlots = new Map();
		function makeWorkflowTagPrefix() {
			return "pharos-wf-" + Date.now().toString(36) + "-" + (Math.random().toString(36).slice(2, 10) || "0");
		}
		let workflowTagPrefix = makeWorkflowTagPrefix();
		let lifecycleGeneration = 0;
		const nativeEntries = new Map();
		let nativeSequence = 0, nativeDeliveryChain = Promise.resolve(), nativeDisposed = false;
		function nativeFailure(entry) {
			if (entry.attempt.result === "error" || nativeDisposed || entry.gen !== lifecycleGeneration) return;
			entry.attempt.result = "error";
			if (state.config.enabled && state.config.toast && (entry.bypassQuiet || !quietHoursActive())) {
				showDomToast(entry.sessionId, entry.kind, entry.title, entry.body, { autoFocus: state.config.autoFocus });
				if (state.config.blinkFallback && !pageFocused()) blinkStart();
			}
		}
		function deliverNative(kind, sessionId, title, body, opts, attempt) {
			const gen = lifecycleGeneration;
			const clientId = workflowTagPrefix;
			const key = clientId + "-" + (nativeSequence++).toString(36);
			const entry = { key, kind, sessionId, title, body, attempt, bypassQuiet: opts.bypassQuiet === true, gen, clientId };
			const isStale = () => nativeDisposed || gen !== lifecycleGeneration;
			nativeEntries.set(key, entry); attempt.result = "requested"; attempt.nativeKey = key;
			// Preserve event ordering while the helper compiles/starts. Never duplicate an ambiguous native request.
			nativeDeliveryChain = nativeDeliveryChain.then(async () => {
				if (isStale()) { nativeEntries.delete(key); return; }
				if (!state.config.enabled || !state.config.toast || (!entry.bypassQuiet && quietHoursActive())) {
					attempt.result = "suppressed"; nativeEntries.delete(key); return;
				}
				try {
					const res = await fetch(pharosApiUrl("native-notifications"), {
						method: "POST", headers: { "content-type": "application/json", "x-pharos-desktop": "1" },
						body: JSON.stringify({ clientId, key, kind, sessionId, title, body,
							autoFocus: opts.autoFocus !== false && state.config.autoFocus }),
					});
					if (!res.ok) throw new Error("native notification request failed");
					const result = await res.json();
					if (isStale()) { nativeEntries.delete(key); return; }
					if (!result.requested) { attempt.result = "suppressed"; nativeEntries.delete(key); return; }
					attempt.nativeId = result.id; // accepted by WinRT; not proof of a visible banner
					if (kind === "workflow") {
						const workflows = [...nativeEntries.values()].filter(e => e.kind === "workflow" && e.attempt.nativeId);
						while (workflows.length > WINDOWS_WORKFLOW_NOTIFICATION_MAX) nativeEntries.delete(workflows.shift().key);
					}
				} catch {
					nativeEntries.delete(key);
					if (!isStale()) nativeFailure(entry);
				}
			}).catch((error) => {
				// Issue #3：结构性兜底，确保意外异常不会毒化后续串行投递链
				try { nativeEntries.delete(key); } catch { /* contained */ }
				try { log("native delivery chain error:", String(error)); } catch { /* contained */ }
				try { if (!isStale()) nativeFailure(entry); } catch { /* contained */ }
			});
			deliverLog({ kind, sessionId, via: "windows-native", title });
		}
		function nativeEvent(frame) {
			if (frame.clientId !== workflowTagPrefix || nativeDisposed) return;
			const entry = nativeEntries.get(frame.key);
			if (!entry || entry.sessionId !== frame.sessionId) return;
			if (frame.action !== "activated" && frame.action !== "failed" && frame.action !== "closed") return;
			nativeEntries.delete(frame.key);
			if (frame.action === "closed") return;
			if (frame.action === "failed") { nativeFailure(entry); return; }
			if (frame.autoFocus === true && state.config.autoFocus) {
				if (frame.focusHandled === true) { try { window.focus(); } catch {} }
				else focusWindow();
			}
			openSession(entry.sessionId, "windows-native");
		}
		const retiredWorkflowTags = new Map();
		let workflowCleanupRevision = 0, workflowCleanupTimer = null, workflowCleanupRunning = false;
		let workflowCleanupFailures = 0, workflowCleanupError = null, workflowCleanupDisposed = false;
		function queueWorkflowHistoryRemoval(tag) {
			if (workflowCleanupDisposed) return;
			retiredWorkflowTags.set(tag, ++workflowCleanupRevision);
			workflowCleanupFailures = 0;
			scheduleWorkflowHistoryCleanup();
		}
		function scheduleWorkflowHistoryCleanup(delay = 100) {
			if (workflowCleanupDisposed || workflowCleanupTimer || workflowCleanupRunning || !retiredWorkflowTags.size) return;
			const gen = lifecycleGeneration;
			workflowCleanupTimer = setTimeout(async () => {
				workflowCleanupTimer = null;
				if (workflowCleanupDisposed || gen !== lifecycleGeneration) return;
				workflowCleanupRunning = true;
				const batch = [...retiredWorkflowTags].slice(0, 128);
				try {
					const response = await fetch(pharosApiUrl("workflow-history"), { method: "POST",
						headers: { "content-type": "application/json", "x-pharos-desktop": "1" },
						body: JSON.stringify({ tags: batch.map(([tag]) => tag) }) });
					if (!response.ok || (await response.json()).removed !== true) throw new Error("native history cleanup failed");
					if (workflowCleanupDisposed || gen !== lifecycleGeneration) return;
					for (const [tag, revision] of batch) {
						if (retiredWorkflowTags.get(tag) === revision) retiredWorkflowTags.delete(tag);
					}
					workflowCleanupFailures = 0; workflowCleanupError = null;
				} catch {
					if (!workflowCleanupDisposed && gen === lifecycleGeneration) {
						workflowCleanupFailures++; workflowCleanupError = "native history cleanup failed";
					}
				} finally {
					if (gen === lifecycleGeneration) {
						workflowCleanupRunning = false;
						if (!workflowCleanupDisposed && workflowCleanupFailures < 3) {
							scheduleWorkflowHistoryCleanup(workflowCleanupFailures ? 500 * workflowCleanupFailures : 100);
						}
					}
				}
			}, delay);
		}
		function recordNotification(kind, sessionId, source, result, reason) {
			const entry = { kind, sessionId, source, result, reason, ts: Date.now(),
				permission: livePermission(), pageFocused: pageFocused(),
				visibilityState: typeof document !== "undefined" ? document.visibilityState : undefined };
			recentNotifications.push(entry);
			while (recentNotifications.length > 20) recentNotifications.shift();
			return entry;
		}
		function deliver(kind, sessionId, detail, opts) {
			const cfg = state.config;
			opts = opts ?? {};
			// bypass（仅设置页「测试」按钮走）：测试就是测试，不该被真实策略静默 ——
			// 否则用户点「完成」却什么都没发生，无法分辨是坏了还是被 quietHours/doneHiddenOnly 拦了。
			const bypass = opts.bypass === true;
			const bypassQuiet = opts.bypassQuiet === true;
			if (!bypass) {
				if (!cfg.enabled) { recordNotification(kind, sessionId, opts.source, "suppressed", "disabled"); return; }
				if (!bypassQuiet && quietHoursActive()) { recordNotification(kind, sessionId, opts.source, "suppressed", "quiet-hours"); return; }
			}
			const note = opts.note ?? detail ?? "";
			const { title, body } = notificationFor(kind, sessionId, note, opts);
			const navigable = Boolean(sessionId && sessionId !== "digest");
			let toasting = false;
			const attempt = recordNotification(kind, sessionId, opts.source, "unavailable");
			// #87：macOS / Linux 开启 hostNotify 且当前标签页隐藏时，由宿主原生通知接管，避免双弹
			// 排除 reAlert（纯客户端二次提醒，Host 不会重发）；Linux notify-send 无提示音，故保留浏览器 chime
			if (!bypass && opts.reAlert !== true && cfg.hostNotify === true && hostNotifySupported === true && !isWindowsElectron() && isPageHidden()) {
				attempt.result = "host-notify-yield";
				deliverLog({ kind, sessionId, via: "host-notify-yield", title });
				if (cfg.blinkFallback && !pageFocused()) blinkStart();
				if (cfg.sound && hostPlatform === "linux") playChime(kind);
				return;
			}
			// bypass 跳过 Notification 直发：测试时页面就在眼前，系统通知既不可见又可能
			// 被横幅/专注模式吞掉，页内 toast 才是可靠反馈。
			if (bypass) {
				showDomToast(sessionId, kind, title, body, { autoFocus: false, bypass: true, clickable: navigable });
				deliverLog({ kind, sessionId, via: "dom-toast(bypass)", title });
				toasting = true; // 已走页内 toast —— 必须置位，否则下方 !toasting 兜底分支会**再弹一条**
				attempt.result = "dom-test";
			} else if (cfg.toast && livePermission() !== "denied" && isWindowsElectron() && desktopNativeNotifications && typeof fetch === "function") {
				deliverNative(kind, sessionId, title, body, opts, attempt);
				toasting = true;
			} else if (cfg.toast && livePermission() !== "denied" && typeof Notification !== "undefined") {
				try {
					// 去重在策略层做。不要把会话 ID 塞进 tag：Electron 在 Windows
					// 用它生成原生标识，长会话 ID 可能超过系统允许的 tag 长度。
					// Windows Electron 的横幅超时会触发 Web close，Chromium 随即删除
					// 点击监听；通知中心虽保留条目，点击已无法到达 onclick。
					// requireInteraction 映射为 reminder，避免这次自动超时关闭。
					// Reusing a tag also reuses Chromium's listener ID: the old native close
					// can remove the replacement's listener. Every entry needs a unique short ID.
					const workflowTag = kind === "workflow" && isWindowsElectron()
						? workflowTagPrefix + "-" + workflowNotificationSequence.toString(36) : undefined;
					const n = new Notification(title, { body, silent: true,
						...(isWindowsElectron() ? { requireInteraction: true } : {}),
						...(workflowTag ? { tag: workflowTag } : {}) });
					if (workflowTag) {
						workflowNotificationSequence++;
						attempt.workflowTag = workflowTag;
						workflowSlots.set(workflowTag, { notification: n, sessionId });
						while (workflowSlots.size > WINDOWS_WORKFLOW_NOTIFICATION_MAX) {
							const [tag, entry] = workflowSlots.entries().next().value;
							workflowSlots.delete(tag);
							try { entry.notification.close(); } catch { /* hide is best-effort; history removal is separate */ }
							queueWorkflowHistoryRemoval(tag);
						}
					}
					attempt.result = "requested";
					const isReplaced = () => workflowTag && workflowSlots.get(workflowTag)?.notification !== n;
					n.onshow = () => {
						// A retired notification can finish native display after an earlier cleanup.
						if (isReplaced()) { queueWorkflowHistoryRemoval(workflowTag); return; }
						if (attempt.result !== "requested") return;
						attempt.result = "shown";
					};
					n.onerror = () => {
						if (isReplaced()) return;
						if (attempt.result === "error") return;
						attempt.result = "error";
						// 异步失败不在构造器 try/catch 内；只补一次，不重复响铃。
						if (!state.config.enabled || !state.config.toast || (!bypassQuiet && quietHoursActive())) return;
						showDomToast(sessionId, kind, title, body, { autoFocus: state.config.autoFocus, clickable: navigable });
						if (state.config.blinkFallback && !pageFocused()) blinkStart();
					};
					const onActivate = () => {
						if (isReplaced()) return;
						if (opts.autoFocus !== false && cfg.autoFocus) focusWindow();
						// 去掉旧的 `kind === "attention"` 限制：页内 toast 对所有 kind 都跳，
						// 系统通知却只对 attention 跳，两者行为不一致（点「回复完成」连尝试都没有）。
						if (navigable) openSession(sessionId, "system-notification");
						try { n.close(); } catch { /* ignore */ }
					};
					// ⚠️ 两条路都挂，且**都必须在真机上验证过哪条会触发**：
					//   · Web Notifications API（浏览器 / contextIsolation 渲染进程）：onclick 属性
					//   · Electron EventEmitter 形态：`on("click")` + 必须显式 `show()`
					// 渲染进程实测是 contextIsolation:true + nodeIntegration:false + sandbox:true
					// （app.asar lib/main.js 的 webPreferences），即**纯 Web API** —— onclick 是主路；
					// EventEmitter 那路是防御性兼容（万一宿主形态不同）。两路并存无害：
					// 单个环境只有其中一条真会触发，navLog 的 via 字段可分辨实际走了哪条。
					n.onclick = onActivate;
					if (typeof n.on === "function") n.on("click", onActivate);
					if (typeof n.show === "function") n.show();
					deliverLog({ kind, sessionId, via: "system-notification", title, hasOnclick: true, hasOn: typeof n.on === "function" });
					toasting = true;
				} catch { toasting = false; attempt.result = "constructor-error"; }
			} else {
				attempt.result = !cfg.toast ? "toast-disabled" : livePermission() === "denied" ? "denied" : "unavailable";
			}
			if (!toasting && cfg.toast) { showDomToast(sessionId, kind, title, body, { autoFocus: cfg.autoFocus, clickable: navigable }); deliverLog({ kind, sessionId, via: "dom-toast(fallback)", title }); }
			if (!toasting && cfg.blinkFallback && !pageFocused()) blinkStart();
			if (toasting || cfg.sound) playChime(kind);
		}

		// ---- tracking state ----
		const track = {
			prevRunning: new Map(),
			prevUnread: new Set(),
			prevPending: new Map(),       // sessionId -> interaction key
			pendingKeys: new Set(),       // active interaction keys
			runStarted: new Map(),        // sessionId -> epoch ms when run began
			reAlertTimers: new Map(),     // interaction key -> timeout id
			baseline: true,
			lastDoneAt: new Map()
		};
		// M2.5/v0.6.1：**子代理** sessionId 集合，用于过滤「本地 done 路径」。
		// 该路径由 uiSession 的 running→false 边沿驱动，而 uiSession 只有 3 字段、
		// sessions.list 行也没有 origin/parentSession → 浏览器半判不出子代理，只能靠 host 下发。
		// 两个来源（写进同一个 Set）：
		//   ① workflow/agent-start 帧的 childId（M2.5）—— 工作流的子 agent
		//   ② agents 元信息帧的 subagentSessionIds（v0.6.1）—— **普通** subagent 委派
		//      （agent/* 工具派生的子会话；不经 workflow，无 childId 可捎带，v0.6.0 识别不了）
		const CLIENT_TRACK_CAP = 500;
		function boundedMapSet(map, key, val, cap = CLIENT_TRACK_CAP) {
			map.delete(key);
			map.set(key, val);
			while (map.size > cap) {
				const oldest = map.keys().next().value;
				if (oldest === void 0) break;
				map.delete(oldest);
			}
		}
		function boundedSetAdd(set, val, cap = CLIENT_TRACK_CAP) {
			set.delete(val);
			set.add(val);
			while (set.size > cap) {
				const oldest = set.values().next().value;
				if (oldest === void 0) break;
				set.delete(oldest);
			}
		}
		const childAgentIds = new Set();
		const sessionLocations = new Map(); // sessionId -> { cwd, branch } (cap 500)
		const sseSeen = new Map();        // dedupeKey -> ts（SSE 帧级去重 2s）
		const lastAttentionBySession = new Map(); // sessionId -> ts（Issue #38：防浏览器+SSE 双弹 needs-you）
		let attachedKind = "none";        // "none" | "pending" | "status"（由 apply 内 attachStatusStore/detachStatusStore 维护）

		function rememberSessionLocation(frame) {
			if (!frame || typeof frame.sessionId !== "string" || frame.sessionId === "") return;
			const hasCwd = typeof frame.cwd === "string" && frame.cwd !== "";
			const hasBranch = typeof frame.branch === "string" && frame.branch !== "";
			if (!hasCwd && !hasBranch) return;
			const prev = sessionLocations.get(frame.sessionId) || { cwd: "", branch: "" };
			sessionLocations.set(frame.sessionId, {
				cwd: hasCwd ? frame.cwd : prev.cwd,
				branch: hasBranch ? frame.branch : prev.branch
			});
			while (sessionLocations.size > 500) {
				const oldest = sessionLocations.keys().next().value;
				if (oldest !== void 0) sessionLocations.delete(oldest);
			}
		}
		function sessionLocation(sessionId) {
			const cached = sessionLocations.get(sessionId);
			let rowCwd = "";
			try {
				const row = bindings?.sessions?.list?.getSnapshot?.()?.byId?.[sessionId];
				if (row && typeof row.cwd === "string") rowCwd = row.cwd;
			} catch { /* sessions list optional */ }
			return { cwd: rowCwd || (cached ? cached.cwd : ""), branch: cached ? cached.branch : "" };
		}
		function splitRoutingList(value) {
			return String(value ?? "").split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
		}
		function isDesktopSuppressedByRouting(kind, sessionId, note, extra) {
			if (kind === "agents" || kind === "test") return false;
			const rules = state.config.routingRules;
			if (!Array.isArray(rules) || rules.length === 0) return false;
			const loc = sessionLocation(sessionId);
			const normCwd = String(loc.cwd ?? "").replaceAll("\\", "/").toLowerCase();
			const haystack = [sessionTitle(sessionId), note, extra && extra.toolName, loc.branch].filter(Boolean).join(" ").toLowerCase();
			for (const rule of rules) {
				if (!rule || rule.enabled === false) continue;
				const cwdPattern = typeof rule.cwdPattern === "string" ? rule.cwdPattern.trim() : "";
				const keyword = typeof rule.keyword === "string" ? rule.keyword.trim() : "";
				const events = Array.isArray(rule.events) ? rule.events.filter((k) => typeof k === "string" && k !== "") : [];
				if (cwdPattern === "" && keyword === "" && events.length === 0) continue;
				if (cwdPattern !== "") {
					if (normCwd === "") continue;
					const matchedCwd = splitRoutingList(cwdPattern).some((raw) => {
						const p = raw.replaceAll("\\", "/").toLowerCase();
						if (!p.includes("*")) return normCwd.includes(p);
						const re = new RegExp(p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*"));
						return re.test(normCwd);
					});
					if (!matchedCwd) continue;
				}
				if (keyword !== "" && !splitRoutingList(keyword).some((k) => haystack.includes(k.toLowerCase()))) continue;
				if (events.length > 0 && !events.includes(kind)) continue;
				return rule.action === "mute" || rule.action === "webhooks-only";
			}
			return false;
		}

		function scheduleReAlert(key, sessionId, interaction) {
			const cfg = state.config;
			if (!cfg.enabled || cfg.reAlertMs <= 0) return;
			if (track.reAlertTimers.has(key)) return;
			const timerId = setTimeout(() => {
				track.reAlertTimers.delete(key);
				if (!track.pendingKeys.has(key)) return;
				const cur = state.config;
				if (!cur.enabled) return;
				if (cur.eventToggles && cur.eventToggles["needs-you"] === false) return;
				const detail = pendingDetail(interaction);
				if (isDesktopSuppressedByRouting("needs-you", sessionId, detail, { toolName: interaction?.toolName })) return;
				deliver("attention", sessionId, detail, { reAlert: true, source: "ui-realert" });
			}, cfg.reAlertMs);
			track.reAlertTimers.set(key, timerId);
		}
		function clearReAlert(key) {
			const timerId = track.reAlertTimers.get(key);
			if (timerId !== void 0) { clearTimeout(timerId); track.reAlertTimers.delete(key); }
		}
		function notifyAttention(id, interaction) {
			const cfg = state.config;
			if (cfg.eventToggles && cfg.eventToggles["needs-you"] === false) return;
			const detail = pendingDetail(interaction);
			if (isDesktopSuppressedByRouting("needs-you", id, detail, { toolName: interaction?.toolName })) return;
			boundedMapSet(lastAttentionBySession, id, Date.now());
			const pageActive = pageFocused();
			const current = currentSessionId();
			// 当前会话 + 前台：静默只留标记（审批卡片本来就在眼前）
			if (cfg.currentQuiet && id === current && pageActive) return;
			if (cfg.attentionHiddenOnly && pageActive) return;
			const key = interactionKey(id, interaction);
			deliver("attention", id, detail, { source: "ui-pending" });
			scheduleReAlert(key, id, interaction);
		}
		function notifyDone(id, durationMs, note, source, opts) {
			const cfg = state.config;
			// 子代理过滤（all / done-only 均屏蔽普通完成）：id 来自 host 下发的 childId（workflow 子代理）。
			// 所有 done 触发路径都经 maybeNotifyDone；保留最内层子代理守卫。
			if (resolveSubagentFilterMode(cfg) !== "none" && childAgentIds.has(id)) return;
			const summary = durationMs >= 0 ? TEXT[language()].duration(durationMs) : "";
			const n = typeof note === "string" && note ? note : "";
			deliver("done", id, n, { summary, note: n, source, bypassQuiet: Boolean(opts && opts.bypassQuiet) });
		}
		// uiSession 边沿与 SSE done 共用：session 级节流 + doneHiddenOnly 门（双源去重）
		/**
		 * 「任务完成」的提醒时机（v0.6.1 三档，对齐竞品 VS Code / Codex / ChatGPT 的语义）：
		 *   'off'    —— 从不提醒
		 *   'hidden' —— 仅页面隐藏/未聚焦时（默认）
		 *   'always' —— 始终提醒（含正盯着页面时）
		 * 兼容：`doneNotifyMode` 缺失时按旧的 `doneHiddenOnly` 布尔映射
		 *   （true→hidden、false→always），使 0.6.0 之前的老配置行为不变。
		 */
		function doneNotifyModeOf(cfg) {
			const m = cfg.doneNotifyMode;
			if (m === "off" || m === "hidden" || m === "always") return m;
			// 老配置：只有 doneHiddenOnly
			return cfg.doneHiddenOnly === false ? "always" : "hidden";
		}

		function maybeNotifyDone(id, durationMs, note, source, opts) {
			const cfg = state.config;
			const mode = doneNotifyModeOf(cfg);
			const bypassQuiet = Boolean(opts && opts.bypassQuiet);
			const minTurn = Number(cfg.minTurnDurationMs) || 0;
			let reason;
			if (!cfg.enabled) reason = "disabled";
			else if (cfg.eventToggles && cfg.eventToggles.done === false) reason = "event-disabled";
			else if (isDesktopSuppressedByRouting("done", id, note)) reason = "routing";
			else if (!bypassQuiet && quietHoursActive()) reason = "quiet-hours";
			else if (resolveSubagentFilterMode(cfg) !== "none" && childAgentIds.has(id)) reason = "subagent";
			else if (mode === "off") reason = "done-off";
			else if (mode === "hidden" && pageFocused()) reason = "done-focused";
			else if (minTurn > 0 && typeof durationMs === "number" && durationMs >= 0 && durationMs < minTurn) reason = "short-turn";
			if (reason) { recordNotification("done", id, source, "suppressed", reason); return; }
			const now = Date.now();
			const last = track.lastDoneAt.get(id) ?? 0;
			if (now - last < cfg.minIntervalMs) { recordNotification("done", id, source, "suppressed", "throttled"); return; }
			if (opts && opts.dedupeKey) {
				const dNow = typeof opts.dedupeNow === "number" ? opts.dedupeNow : now;
				if (!claimCrossTabDedupe(opts.dedupeKey, dNow)) {
					recordNotification("done", id, source, "suppressed", "cross-tab");
					return;
				}
				sseSeen.set(opts.dedupeKey, dNow);
			}
			boundedMapSet(track.lastDoneAt, id, now);
			notifyDone(id, durationMs, note, source, opts);
		}

		// ---- SSE: host 半帧消费 ----
		// agents = v0.6.1 元信息帧（host 下发子代理 sessionId 列表），silent 不打扰用户
		const SSE_KINDS = { done: 1, error: 1, interrupted: 1, limit: 1, "needs-you": 1, job: 1, remote: 1, test: 1, workflow: 1, agents: 1, watchdog: 1 };
		// M2.5：SSE 帧内容环形队列，供 debug() 观察「到底收到了什么帧」。
		// ⚠️ 记录**所有**帧（含非静默帧），且入队点在 onSseFrame 的各类过滤**之前** ——
		//   否则「提醒没来」这类最该排查的场景（enabled 关 / 静默期 / kind 未登记）
		//   恰好什么都看不到。只存摘要字段、不存整帧（避免体积与敏感信息）；容量 20 条。
		const DEBUG_FRAME_RING = 20;
		const debugFrameRing = [];
		function pushDebugFrame(frame) {
			debugFrameRing.push({
				kind: typeof frame.kind === "string" ? frame.kind : "",
				// ⚠️ sessionId 必须记：它决定通知「点开该跳哪」，是归属问题的
				//   第一手证据。此前摘要里漏了它，真机排查「完成通知不跳转」时
				//   因此无法判断帧归属，只能靠猜（已因此误判数次）。
				sessionId: typeof frame.sessionId === "string" ? frame.sessionId : undefined,
				subtype: typeof frame.subtype === "string" ? frame.subtype : undefined,
				silent: frame.silent === true ? true : undefined,
				sessionTitle: typeof frame.sessionTitle === "string" ? frame.sessionTitle : "",
				note: typeof frame.note === "string" ? frame.note.slice(0, 200) : "",
				ts: typeof frame.ts === "number" ? frame.ts : Date.now(),
			});
			while (debugFrameRing.length > DEBUG_FRAME_RING) debugFrameRing.shift();
		}
		let sse = null;
		let sseState = "closed";
		let sseFramesReceived = 0; // 可观测性：解析成功的 SSE 帧数（sse open 但恒 0 = R1 信号）
		let sseLastFrameAt = null; // 最近一帧毫秒时间戳（无帧则 null）
		// M2：最近一轮当轮统计（host 半投影 delta），供 stats() 访问器 + 设置页卡片读取。
		let lastStats = null;
		function publishStats(stats) {
			if (!stats || typeof stats !== "object") return;
			lastStats = stats;
			try {
				if (typeof window !== "undefined" && window.localStorage) {
					window.localStorage.setItem("dshPharos.stats", JSON.stringify(stats));
				}
			} catch { /* storage unavailable */ }
			try {
				const doc = typeof document !== "undefined" ? document : null;
				if (doc && typeof doc.dispatchEvent === "function") {
					const Ctor = typeof CustomEvent === "function" ? CustomEvent : Event;
					doc.dispatchEvent(new Ctor("pharos:stats", { detail: stats }));
				}
			} catch { /* CustomEvent unavailable */ }
		}
		function readStoredStats() {
			if (lastStats) return lastStats;
			try {
				if (typeof window !== "undefined" && window.localStorage) {
					const raw = window.localStorage.getItem("dshPharos.stats");
					if (raw) { const parsed = JSON.parse(raw); if (parsed && typeof parsed === "object") return parsed; }
				}
			} catch { /* ignore */ }
			return null;
		}
		function statsFromFrame(frame) {
			// 仅当帧带任一统计字段时才算「有统计」；否则返回 null（不覆盖已有 lastStats）。
			if (!frame || typeof frame !== "object") return null;
			const hasTokens = typeof frame.tokens === "number" && frame.tokens > 0;
			const hasDuration = typeof frame.durationMs === "number" && frame.durationMs >= 0;
			const hasCache = typeof frame.cacheHitRate === "number" && Number.isFinite(frame.cacheHitRate);
			const hasTps = typeof frame.tps === "number" && Number.isFinite(frame.tps);
			if (!hasTokens && !hasDuration && !hasCache && !hasTps) return null;
			return {
				kind: frame.kind,
				sessionId: frame.sessionId ?? "",
				sessionTitle: frame.sessionTitle ?? "",
				durationMs: hasDuration ? frame.durationMs : undefined,
				tokens: hasTokens ? frame.tokens : undefined,
				cacheHitRate: hasCache ? frame.cacheHitRate : undefined,
				tps: hasTps ? frame.tps : undefined,
				ts: typeof frame.ts === "number" ? frame.ts : Date.now(),
			};
		}
		// M2：把 stats 对象拼成「耗时 X · N tokens · 缓存命中 X% · X tok/s」文本，
		// 供 test(kind, stats) 的 done 分支织进通知正文（与 host 侧 noteFor 语义对齐）。
		function statsSummaryOf(stats) {
			if (!stats || typeof stats !== "object") return "";
			const parts = [];
			if (typeof stats.durationMs === "number" && stats.durationMs >= 0) parts.push(TEXT[language()].duration(stats.durationMs));
			if (typeof stats.tokens === "number" && stats.tokens > 0) parts.push(`${stats.tokens} tokens`);
			if (typeof stats.cacheHitRate === "number" && Number.isFinite(stats.cacheHitRate)) parts.push(`缓存命中 ${Math.round(stats.cacheHitRate * 100)}%`);
			if (typeof stats.tps === "number" && Number.isFinite(stats.tps) && stats.tps > 0) parts.push(`${stats.tps.toFixed(1)} tok/s`);
			return parts.join(" · ");
		}
		function onSseFrame(frame) {
			if (!frame || typeof frame !== "object" || typeof frame.kind !== "string") return;
			if (frame.kind === "native-notification") { nativeEvent(frame); return; }
			sseFramesReceived += 1; // 可观测性：帧已到达（解析成功之后、各类过滤之前；区分 R1 与"被 enabled/quietHours/kind 吞掉"）
			sseLastFrameAt = Date.now();
			// M2：帧带统计字段即发布当轮统计（先于各类过滤，保证统计可见；不受 enabled 静默影响）
			const stats = statsFromFrame(frame);
			if (stats) publishStats(stats);
			// M2.5 可观测性：**任何**帧都入 debug 队列，且必须早于 enabled/quietHours/kind
			// 早退 —— 否则「提醒没来」这类最该排查的场景恰好什么都看不到。
			// recentFrames 含非静默帧，故名不叫 recentSilentFrames。
			pushDebugFrame(frame);
			rememberSessionLocation(frame);
			// #98：通知收件箱实时刷新信号（对齐 Host inbox.record：被静默的帧同样入箱，故必须先于各类早退）
			if (frame.silent !== true && frame.kind !== "agents" && frame.subtype !== "digest") {
				try {
					const doc = typeof document !== "undefined" ? document : null;
					const Ctor = typeof CustomEvent === "function" ? CustomEvent : null;
					if (doc && typeof doc.dispatchEvent === "function" && Ctor) {
						doc.dispatchEvent(new Ctor("pharos:inbox-update", { detail: { id: frame.id, kind: frame.kind, ts: frame.ts } }));
					}
				} catch { /* 宿主 DOM 不支持 CustomEvent 时静默 */ }
			}
			if (frame.desktopSuppressed === true) return;
			const cfg = state.config;
			if (!cfg.enabled) return;
			if (cfg.eventToggles && cfg.eventToggles[frame.kind] === false) return;
			if (isDesktopSuppressedByRouting(frame.kind, frame.sessionId ?? "console", typeof frame.note === "string" ? frame.note : "", { toolName: frame.toolName })) return;
			const bypassQuiet = frame.scheduled === true && cfg.scheduleBypassQuietHours === true;
			if (!bypassQuiet && quietHoursActive()) return;
			if (!Object.prototype.hasOwnProperty.call(SSE_KINDS, frame.kind)) return; // 未知 kind 静默
			// M2.5 登记子代理 sessionId（agent-start 帧捎带 childId）→ 供 notifyDone 过滤。
			if (typeof frame.childId === "string" && frame.childId !== "") boundedSetAdd(childAgentIds, frame.childId);
			// v0.6.1 消费 agents 元信息帧：host 下发已判定的子代理 sessionId 列表
			//（覆盖**普通** subagent 委派 —— 不经 workflow、无 childId 可捎带的那一类）。
			if (frame.kind === "agents" && Array.isArray(frame.subagentSessionIds)) {
				for (const id of frame.subagentSessionIds) {
					if (typeof id === "string" && id !== "") boundedSetAdd(childAgentIds, id);
				}
			}
			// M2.5 silent 帧：不弹通知/音效/标题/Toast。
			// （host 侧 emitWebhooks 也已按 silent 早退，故这里 return 即全渠道静默。）
			if (frame.silent === true) return;
			// 子代理过滤（all 全拦 / done-only 仅拦完成，放行出错与需要你 / none 全放）
			if (frame.agentType === "subagent") {
				const subMode = resolveSubagentFilterMode(cfg);
				if (subMode === "all" || (subMode === "done-only" && frame.kind === "done")) return;
			}
			const sessionId = frame.sessionId ?? "console";
			const note = typeof frame.note === "string" ? frame.note : "";
			const dk = typeof frame.dedupeKey === "string" && frame.dedupeKey
				? frame.dedupeKey
				: `${frame.kind}:${sessionId}`;
			const now = Date.now();
			// sseSeen 只写不删（原缺陷）：按 SSE_DEDUPE_MS 窗口修剪过期键，防长会话无界增长
			for (const [k, ts] of sseSeen) { if (now - ts > SSE_DEDUPE_MS) sseSeen.delete(k); }
			const last = sseSeen.get(dk);
			if (last !== void 0 && now - last < SSE_DEDUPE_MS) return;
			if (frame.kind === "done") {
				maybeNotifyDone(sessionId, typeof frame.durationMs === "number" ? frame.durationMs : -1, note, "sse", { bypassQuiet, dedupeKey: dk, dedupeNow: now });
				return;
			}
			// Issue #38：host 侧审批/提问产生的 needs-you 帧 —— 若浏览器 statusStore/pendingInteractions
			// 正在运行，或同会话 5s 内已触发过本地 attention，则跳过本地弹窗避免双弹；仅当浏览器状态源不可用时作兜底。
			if (frame.kind === "needs-you") {
				const lastAttn = lastAttentionBySession.get(sessionId) ?? 0;
				if (attachedKind !== "none" || (now - lastAttn < 5000)) return;
				if (!claimCrossTabDedupe(dk, now)) return;
				sseSeen.set(dk, now);
				boundedMapSet(lastAttentionBySession, sessionId, now);
				deliver("attention", sessionId, note, { note, frameSessionTitle: frame.sessionTitle, source: "sse", bypassQuiet });
				return;
			}
			if (!claimCrossTabDedupe(dk, now)) return;
			sseSeen.set(dk, now);
			// M2.5：把帧的 sessionTitle 透传，workflow 分支优先用它（host 填的是工作流名；
			// phase/log 的 sessionId 是 runId，查会话表会落裸 id）。
			deliver(frame.kind, sessionId, note, { note, frameSessionTitle: frame.sessionTitle, subtype: frame.subtype, source: "sse", bypassQuiet });
		}
		const CROSS_TAB_DEDUPE_KEY = "dshPharos.sseSeen";
		function claimCrossTabDedupe(dk, now) {
			try {
				if (typeof window === "undefined" || !window.localStorage) return true;
				const raw = window.localStorage.getItem(CROSS_TAB_DEDUPE_KEY);
				const parsed = raw ? JSON.parse(raw) : {};
				const seen = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
				for (const key of Object.keys(seen)) {
					if (typeof seen[key] !== "number" || now - seen[key] > SSE_DEDUPE_MS) delete seen[key];
				}
				if (typeof seen[dk] === "number" && now - seen[dk] < SSE_DEDUPE_MS) return false;
				seen[dk] = now;
				const keys = Object.keys(seen);
				if (keys.length > 64) {
					keys.sort((a, b) => seen[a] - seen[b]);
					for (let i = 0; i < keys.length - 64; i++) delete seen[keys[i]];
				}
				window.localStorage.setItem(CROSS_TAB_DEDUPE_KEY, JSON.stringify(seen));
				return true;
			} catch {
				return true;
			}
		}
		function connectSse() {
			if (typeof EventSource === "undefined") return;
			try {
				sse = new EventSource(pharosApiUrl("stream"));
				sseState = "connecting";
				sse.onopen = () => { sseState = "open"; };
				sse.onerror = () => { sseState = sse && sse.readyState === 0 ? "connecting" : "error"; }; // EventSource 内建自动重连
				// host 只发命名事件（routes.js:146 `event: pharos`）；按 WHATWG SSE 规范，
				// 命名帧只派发给 addEventListener 监听器、绝不进 onmessage。两条路都挂：
				// 命名 = host 真实输出；onmessage = 防宿主未来发无名帧的兼容路。
				const onFrame = (ev) => {
					if (!ev || !ev.data) return;
					let frame;
					try { frame = JSON.parse(ev.data); } catch { return; }
					withCrossTabLock(() => onSseFrame(frame));
				};
				sse.onmessage = onFrame;
				sse.addEventListener("pharos", onFrame);
			} catch { sse = null; sseState = "closed"; }
		}
		function withCrossTabLock(fn) {
			let entered = false;
			try {
				if (typeof navigator !== "undefined" && navigator.locks && typeof navigator.locks.request === "function") {
					Promise.resolve(navigator.locks.request("dshPharos", async () => {
						entered = true;
						try { fn(); } catch (error) { log("cross-tab lock callback error:", String(error)); }
					})).catch(() => {
						if (!entered) {
							try { fn(); } catch (error) { log("cross-tab fallback error:", String(error)); }
						}
					});
					return;
				}
			} catch { /* fallthrough */ }
			if (!entered) {
				try { fn(); } catch (error) { log("cross-tab direct error:", String(error)); }
			}
		}

		// ---- 服务端配置优先 ----
		function fetchServerConfig() {
			if (typeof fetch !== "function") return;
			try {
				fetch(pharosApiUrl("config"), { headers: { accept: "application/json" } })
					.then((res) => (res && res.ok ? res.json() : null))
					.then((cfg) => { if (cfg) mergeServerConfig(cfg); })
					.catch(() => { /* host 半不在线：保持 localStorage */ });
			} catch { /* fetch unavailable */ }
		}

		// ---- tick（uiSession 状态机，v0.3 语义保留）----
		function tick() {
			const cfg = state.config;
			let snap;
			try { snap = bindings.statusStore.getSnapshot(); } catch { return; }
			const pageActive = pageFocused();
			const current = currentSessionId();
			let markerWanted = false;

			if (track.baseline) {
				track.baseline = false;
				for (const [id, st] of snap) {
					track.prevRunning.set(id, st.running);
					if (st.running) track.runStarted.set(id, Date.now());
					if (st.completionUnread) track.prevUnread.add(id);
					if (st.pendingInteraction) {
						const key = interactionKey(id, st.pendingInteraction);
						track.prevPending.set(id, key);
						track.pendingKeys.add(key);
						markerWanted = true;
						// 挂载时已存在的等待也提醒一次（并安排二次提醒）
						if (cfg.enabled) notifyAttention(id, st.pendingInteraction);
					}
				}
				setMarker(markerWanted);
				return;
			}

			const nextPending = new Map();
			for (const [id, st] of snap) {
				// --- 需要你：pending interaction 出现 ---
				const interaction = st.pendingInteraction;
				if (interaction) {
					const key = interactionKey(id, interaction);
					nextPending.set(id, key);
					markerWanted = true;
					if (!track.prevPending.has(id) || track.prevPending.get(id) !== key) {
						track.pendingKeys.add(key);
						notifyAttention(id, interaction);
					}
				}

				// --- 运行计时 ---
				if (st.running && !track.runStarted.has(id)) track.runStarted.set(id, Date.now());

				// --- 完成：unread 边沿 或 running 翻转 ---
				const wasUnread = track.prevUnread.has(id);
				const prevRun = track.prevRunning.get(id);
				const wasRunning = prevRun === true;
				const durationMs = track.runStarted.has(id) ? Date.now() - track.runStarted.get(id) : -1;
				if (st.completionUnread && !wasUnread) {
					track.prevUnread.add(id);
					track.prevRunning.set(id, st.running);
					track.runStarted.delete(id);
					// DSH v0.2.3+：失败轮次也会置 completionUnread=true 并带 completionFailed=true；
					// 失败提醒由 host SSE error 帧负责，不能再发矛盾的「任务已完成」。
					if (st.completionFailed === true) continue;
					// DSH v0.2.3+：侧边栏支持对已空闲会话手动「标记为未读」（prevRun===false 且未运行），
					// 不应误报「任务已完成」；老宿主无 completionFailed 字段，保持原行为兼容。
					if (typeof st.completionFailed === "boolean" && prevRun === false && !st.running) continue;
					// ⚠️ 必须走 maybeNotifyDone 而非 notifyDone：后者**不检查**
					//    minIntervalMs 节流。SSE done 帧与这条 completionUnread 边沿
					//    会在同一轮各触发一次（实测两次投递仅相差 ~120ms），
					//    于是同一次完成弹**两条**系统通知。走 maybeNotifyDone 后
					//    共用会话级节流 + lastDoneAt，双源只剩一条。
					//    （notifyDone 保留为唯一出口：needs-you 等其它路径不受影响。）
					maybeNotifyDone(id, durationMs, undefined, "ui-unread");
					continue;
				}
				if (!st.completionUnread && wasUnread) track.prevUnread.delete(id);

				if (wasRunning && !st.running) {
					track.runStarted.delete(id);
					if (st.completionFailed !== true) maybeNotifyDone(id, durationMs, undefined, "ui-running");
				} else if (!wasRunning && st.running) {
					track.runStarted.set(id, Date.now());
				}
				track.prevRunning.set(id, st.running);
			}

			// 采纳本次快照的 pending 基线，清理消失的 key 与定时器
			track.prevPending = nextPending;
			const activePendingKeys = new Set(nextPending.values());
			for (const key of [...track.pendingKeys]) {
				if (!activePendingKeys.has(key)) { track.pendingKeys.delete(key); clearReAlert(key); }
			}
			for (const id of [...track.prevUnread]) if (!snap.has(id)) track.prevUnread.delete(id);
			for (const id of [...track.prevRunning.keys()]) if (!snap.has(id)) track.prevRunning.delete(id);
			for (const id of [...track.runStarted.keys()]) if (!snap.has(id)) track.runStarted.delete(id);

			if (!cfg.enabled) markerWanted = false;
			setMarker(markerWanted);
			if (pageActive) stopBlink();
		}

		// ---- console API ----
		// M2.5：ALL_TEST_KINDS 必须覆盖设置页 TEST_KINDS 的全部取值，
		// 否则设置页「测试通知」选到未登记的 kind 会落 else 分支、弹出别的文案（按钮骗人）。
		const ALL_TEST_KINDS = { attention: 1, done: 1, error: 1, interrupted: 1, limit: 1, remote: 1, job: 1, test: 1, workflow: 1 };
		function installApi() {
			window[API_KEY] = {
				version: pharosSettingsView.version,
				config: () => ({ ...state.config }),
				setConfig: (partial) => setConfig(partial),
				resetConfig: () => resetConfig(),
				stats: () => readStoredStats(),
				openSession: (sessionId) => openSession(sessionId, "inbox"),
				test: (kind, stats) => {
					const k = String(kind ?? "done");
					const sid = currentSessionId() ?? "console";
					// M2：test(kind, stats) 支持可选统计参——把 stats 派发出去并写进 lastStats，
					// 供设置页统计卡片与 smoke 确定性验证使用。
					if (stats && typeof stats === "object") publishStats(statsFromFrame({
						kind: k, sessionId: sid, sessionTitle: "", ...stats,
					}) || { kind: k, sessionId: sid, sessionTitle: "", ...stats });
					const summary = stats ? statsSummaryOf(stats) : TEXT[language()].duration(12345);
					// bypass: true —— 设置页「测试」按钮要的是**看得见的即时反馈**：
					//   ① 无视 quietHours（测试不受静默期策略影响）
					//   ② 强制页内 toast（系统通知不在页面上、还可能被横幅/专注模式吞掉）
					//   ③ 无视 doneHiddenOnly（「完成」类本在页面前台不弹，测试要弹）
					// ⚠️ 仍保留 sound 开关 —— 用户主动关掉音效时测试不该强制出声。
					const o = { bypass: true, autoFocus: false, source: "test" };
					if (k === "attention") deliver("attention", sid, TEXT[language()].testBody, o);
					else if (k === "done") deliver("done", sid, "", { ...o, summary });
					else if (Object.prototype.hasOwnProperty.call(ALL_TEST_KINDS, k)) {
						deliver(k, sid, "", { ...o, note: TEXT[language()].testBody });
					} else {
						deliver("done", sid, "", { ...o, summary });
					}
					return k; // 便于设置页 Debug 区回显「实际触发的 kind」
				},
				debug: () => ({
					config: { ...state.config },
					configSource: state.configSource,
					desktopNativeNotifications,
					hostNotifySupported,
					hostPlatform,
					nativeNotifications: [...nativeEntries.values()].map(e => ({ key: e.key, kind: e.kind, sessionId: e.sessionId, id: e.attempt.nativeId })),
					sse: sseState,
					framesReceived: sseFramesReceived,
					lastFrameAt: sseLastFrameAt,
					stats: readStoredStats(),
					recentFrames: [...debugFrameRing],
					recentNotifications: recentNotifications.map((entry) => ({ ...entry })),
					workflowNotificationSlots: [...workflowSlots].map(([tag, entry]) => ({ tag, sessionId: entry.sessionId })),
					workflowHistoryCleanup: { pending: retiredWorkflowTags.size, running: workflowCleanupRunning, failures: workflowCleanupFailures, error: workflowCleanupError },
					permission: livePermission(),
					pageFocused: pageFocused(),
					currentSessionId: currentSessionId(),
					baseline: track.baseline,
					pendingKeys: [...track.pendingKeys],
					runningTracked: [...track.runStarted.keys()],
					reAlertScheduled: [...track.reAlertTimers.keys()],
					collectionSizes: {
						lastDoneAt: track.lastDoneAt.size,
						childAgentIds: childAgentIds.size,
						lastAttentionBySession: lastAttentionBySession.size,
					},
					titleMarker: markerActive,
					blinking: blink !== null,
					// v0.6.3：最近若干次「点通知跳会话」的判定轨迹（环形）。
					// 「点了没跳」是本功能唯一无法自证成败的失败模式（失败=静默），
					// 没有任何可见反馈；这里把每一步判定落成可读记录，
					// 供设置页 Debug 区与控制台直接排查。
					navLog: [...navTrace],
					deliverLog: [...deliverTrace],
					navService: navServiceState()
				})
			};
		}

		// ---- apply ----
		let mounting = null; // settings tab disposer
		let resumeTimer = null; // uiSession 未就绪时的 500ms 重试（照 dsh-notify-me：服务延迟就绪则延迟接管）
		function isStatusStore(s) {
			return Boolean(s && typeof s.getSnapshot === "function" && typeof s.subscribe === "function");
		}
		function wrapPendingInteractionsStore(pendingStore) {
			return {
				getSnapshot() {
					const raw = pendingStore.getSnapshot();
					const out = new Map();
					if (raw && typeof raw[Symbol.iterator] === "function") {
						for (const [id, pendingInteraction] of raw) {
							out.set(id, { running: false, pendingInteraction, completionUnread: false });
						}
					}
					return out;
				},
				subscribe: (fn) => pendingStore.subscribe(fn),
			};
		}
		function apply(ctx) {
			try {
				lifecycleGeneration += 1;
				const applyGen = lifecycleGeneration;
				workflowTagPrefix = makeWorkflowTagPrefix();
				const applyClientId = workflowTagPrefix;
				nativeSequence = 0;
				nativeEntries.clear();
				nativeDisposed = false;
				workflowCleanupDisposed = false;
				workflowCleanupRunning = false;
				desktopNativeNotifications = false;
				hostNotifySupported = false;
				hostPlatform = "";
				loadConfig();
				installApi();

				const sessions = ctx.get?.("sessions") ?? ctx.sessions;
				const cleanups = [];
				let disposed = false;
				let statusUnsub = null;
				let attachedStore = null;
				attachedKind = "none"; // "none" | "pending" | "status"

				// #87：浏览器在场心跳（仅 hostNotifySupported && state.config.hostNotify 开启时运行）
				let presenceTimer = null;
				let presenceActive = false;
				let presenceListenersAttached = false;
				const sendPresence = (unload = false) => {
					if (typeof fetch !== "function") return;
					if (!unload && !(hostNotifySupported && state.config.hostNotify === true)) return;
					if (unload && !presenceActive) return;
					if (!unload) presenceActive = true;
					try {
						Promise.resolve(fetch(pharosApiUrl("presence"), {
							method: "POST",
							...(unload ? { keepalive: true } : {}),
							headers: { "content-type": "application/json" },
							body: JSON.stringify({
								clientId: applyClientId,
								visible: !isPageHidden(),
								toastCapable: state.config.toast === true && livePermission() === "granted",
								...(unload ? { unload: true } : {}),
							}),
						})).catch(() => {});
					} catch { /* host optional */ }
				};
				const onVisibilityChange = () => { if (!disposed) sendPresence(false); };
				const onPageHide = () => { sendPresence(true); };
				const stopPresence = (sendUnload) => {
					if (presenceTimer) { try { clearInterval(presenceTimer); } catch { /* ignore */ } presenceTimer = null; }
					if (presenceListenersAttached) {
						try { document?.removeEventListener?.("visibilitychange", onVisibilityChange); } catch { /* ignore */ }
						try { window?.removeEventListener?.("pagehide", onPageHide); } catch { /* ignore */ }
						try { window?.removeEventListener?.("beforeunload", onPageHide); } catch { /* ignore */ }
						presenceListenersAttached = false;
					}
					if (sendUnload && presenceActive) {
						sendPresence(true);
						presenceActive = false;
					}
				};
				const syncPresence = () => {
					if (disposed || !(hostNotifySupported && state.config.hostNotify === true)) {
						stopPresence(true);
						return;
					}
					if (!presenceListenersAttached) {
						try { document?.addEventListener?.("visibilitychange", onVisibilityChange); } catch { /* ignore */ }
						try { window?.addEventListener?.("pagehide", onPageHide); } catch { /* ignore */ }
						try { window?.addEventListener?.("beforeunload", onPageHide); } catch { /* ignore */ }
						presenceListenersAttached = true;
					}
					sendPresence(false);
					if (!presenceTimer) {
						presenceTimer = setInterval(() => { if (!disposed) sendPresence(false); }, 8000);
						if (presenceTimer && typeof presenceTimer.unref === "function") presenceTimer.unref();
					}
				};
				syncPresenceHook = syncPresence;
				fetchServerConfig();

				const detachStatusStore = () => {
					const unsub = statusUnsub;
					statusUnsub = null;
					attachedStore = null;
					attachedKind = "none";
					if (typeof unsub === "function") { try { unsub(); } catch { /* ignore */ } }
				};
				cleanups.push(detachStatusStore);

				// 一次性注册整体清理（unsub / sse / 设置页 / 标题挂件）
				const teardownAll = () => {
					disposed = true;
					stopPresence(true);
					if (syncPresenceHook === syncPresence) syncPresenceHook = null;
					if (resumeTimer) { try { clearTimeout(resumeTimer); } catch { /* ignore */ } resumeTimer = null; }
					// statusStore 订阅等运行时清理（倒序执行；splice 取出即清空，重复调用安全）
					for (const fn of cleanups.splice(0).reverse()) { try { fn(); } catch { /* ignore */ } }
					if (sse) { try { sse.close(); } catch { /* ignore */ } sse = null; }
					if (applyGen === lifecycleGeneration) {
						nativeDisposed = true; nativeEntries.clear();
						workflowCleanupDisposed = true;
						if (workflowCleanupTimer) clearTimeout(workflowCleanupTimer);
						workflowCleanupTimer = null; retiredWorkflowTags.clear();
						lastAttentionBySession.clear();
					}
					if (desktopNativeNotifications && isWindowsElectron() && typeof fetch === "function") {
						nativeDeliveryChain.then(() => fetch(pharosApiUrl("native-notifications"), {
							method: "DELETE", keepalive: true, headers: { "content-type": "application/json", "x-pharos-desktop": "1" },
							body: JSON.stringify({ clientId: applyClientId }),
						})).catch(() => {});
					}
					for (const entry of workflowSlots.values()) {
						try { entry.notification.close(); } catch { /* ignore */ }
					}
					workflowSlots.clear();
					if (mounting) { try { mounting(); } catch { /* ignore */ } mounting = null; }
					// Issue #45：卸载/HMR 时清理页内 toast 容器，确保 DOM 零残留。
					if (toastBox) {
						try {
							if (toastBox.parentNode && typeof toastBox.parentNode.removeChild === "function") toastBox.parentNode.removeChild(toastBox);
							else if (typeof toastBox.remove === "function") toastBox.remove();
						} catch { /* ignore */ }
						toastBox = null;
					}
					stopMarkerTimer();
					stopBlink();
					for (const key of [...track.reAlertTimers.keys()]) clearReAlert(key);
					if (markerActive) {
						markerActive = false;
						if (markerBase) document.title = markerBase;
					}
				};
				try { ctx.effect(() => teardownAll); } catch { /* root effect may not exist in all hosts */ }

				// 设置页挂载（slots 已声明在 inject；服务未就绪先探测、随重试循环补挂）
				const mountSettingsIfReady = () => {
					if (mounting) return; // 已尝试过
					let slots = null;
					try { slots = ctx.get?.("slots") ?? ctx.slots; } catch { /* guard 兜底 */ }
					if (!slots || typeof slots.register !== "function") return; // 未就绪
					try {
						mounting = pharosSettingsView.mountSettingsSection(ctx, { configApi: window[API_KEY] });
					} catch { mounting = null; }
				};
				mountSettingsIfReady();

				const resolveUiSession = (scopeCtx) => {
					let uiSession = null;
					try { uiSession = scopeCtx?.get?.("uiSession") ?? ctx.get?.("uiSession") ?? ctx.uiSession; } catch { /* guard 兜底 */ }
					return uiSession;
				};
				const resolveStatusStore = (uiSession) => {
					// 1. DSH v0.2.3+：独立服务 'uiSession.sessionStatus'（优先 strict、次之 non-strict）
					for (const strict of [true, false]) {
						try {
							const svc = ctx.get?.("uiSession.sessionStatus", strict);
							if (isStatusStore(svc)) return svc;
						} catch { /* guard 兜底 */ }
					}
					// 2. 老宿主 DSH v0.2.0~v0.2.2：挂在 uiSession.sessionStatus 上；
					//    v0.2.3+ 未 inject 时直读会抛 Cordis guard 错误，必须兜住不中断轮询。
					if (uiSession && typeof uiSession === "object") {
						try {
							const legacy = uiSession.sessionStatus;
							if (isStatusStore(legacy)) return legacy;
						} catch { /* cannot get property "uiSession.sessionStatus" without inject */ }
					}
					return null;
				};
				const resolvePendingStore = (uiSession) => {
					if (!uiSession || typeof uiSession !== "object") return null;
					try {
						const pending = uiSession.pendingInteractions;
						if (isStatusStore(pending)) return pending;
					} catch { /* guard 兜底 */ }
					return null;
				};

				// uiWorkspace / workspaces：跳会话所需，**此处不做任何探测与缓存**。
				//
				// ① 为什么不写进 package.json 的 dsh.client.inject：inject 是硬门，
				//    宿主缺包会直接 pending 并触发 web boot 审计失败
				//    （dsh-notify-me 1.1.5 即因此哑火，见 docs/research/
				//    notify-me-analysis.md:197）。
				// ② 为什么连 boot 期探测都不做：bootWhenReady 只等
				//    uiSession.sessionStatus 就绪就结束轮询，**不等** uiWorkspace /
				//    workspaces；两者按树序激活，此刻大概率还没 ACTIVE。
				//    而 ctx.get(name, false) 会把「已注册但尚未 ACTIVE」的半初始化
				//    实例一起端上来（cordis `_getImpl` 的 strict 只过滤 fiber 活跃
				//    状态，与 inject 声明无关 —— 详见 resolveUiWorkspace 注释）。
				//    在此缓存它 = 永久缓存一个坏实例，导航能力从此再也不会恢复。
				//    故两者一律交给 openSession 点击时惰性解析（strict 优先、
				//    成功后回填）。
				bindings = { ctx, uiSession: resolveUiSession(ctx), statusStore: null, sessions };

				const attachStatusStore = (uiSession, rawStore, kind) => {
					if (disposed || !isStatusStore(rawStore)) return false;
					if (kind === "pending" && attachedKind === "status") return false;
					if (attachedKind === kind && attachedStore === rawStore) {
						if (uiSession && bindings) bindings.uiSession = uiSession;
						return true;
					}
					const prevKind = attachedKind;
					detachStatusStore();
					const effectiveStore = kind === "pending" ? wrapPendingInteractionsStore(rawStore) : rawStore;
					bindings = {
						...(bindings || {}),
						ctx,
						uiSession: uiSession || resolveUiSession(ctx),
						statusStore: effectiveStore,
						sessions,
					};
					// 从 pendingInteractions 降级兜底平滑升级到完整 statusStore：
					// 补齐 running/unread 基线，不重复触发已有待办提醒、不误报历史未读。
					if (prevKind === "pending" && kind === "status") {
						try {
							const snap = effectiveStore.getSnapshot();
							for (const [id, st] of snap) {
								track.prevRunning.set(id, st.running);
								if (st.running && !track.runStarted.has(id)) track.runStarted.set(id, Date.now());
								if (st.completionUnread) track.prevUnread.add(id);
							}
						} catch { /* ignore */ }
					}
					try {
						const unsub = effectiveStore.subscribe(tick);
						statusUnsub = typeof unsub === "function" ? unsub : null;
						attachedStore = rawStore;
						attachedKind = kind;
					} catch {
						statusUnsub = null;
						attachedStore = null;
						attachedKind = "none";
						return false;
					}
					if (kind === "status" && resumeTimer) {
						try { clearTimeout(resumeTimer); } catch { /* ignore */ }
						resumeTimer = null;
					}
					tick();
					return true;
				};

				// SSE 独立于 uiSession，立即连接（帧消费不依赖状态机）
				connectSse();

				// DSH v0.2.3+：uiSession.sessionStatus 独立为 Cordis 服务；不写进顶层 inject
				// （否则老宿主 v0.2.0~v0.2.2 缺包会挂起），通过可选子作用域按需绑定。
				if (typeof ctx.inject === "function") {
					try {
						const scope = ctx.inject(["uiSession.sessionStatus"], (subCtx) => {
							if (disposed) return;
							let store = null;
							for (const strict of [true, false]) {
								try {
									const found = subCtx?.get?.("uiSession.sessionStatus", strict);
									if (isStatusStore(found)) { store = found; break; }
								} catch { /* ignore */ }
							}
							if (!store) {
								try {
									const direct = subCtx?.uiSession?.sessionStatus;
									if (isStatusStore(direct)) store = direct;
								} catch { /* ignore */ }
							}
							if (!store) return;
							mountSettingsIfReady();
							attachStatusStore(resolveUiSession(subCtx), store, "status");
							try {
								subCtx?.effect?.(() => () => {
									if (attachedStore === store) detachStatusStore();
								});
							} catch { /* ignore */ }
						});
						if (typeof scope === "function") cleanups.push(scope);
						else if (scope && typeof scope.dispose === "function") cleanups.push(() => scope.dispose());
					} catch { /* host without child ctx.inject support */ }
				}

				// 核心监视器：等服务就绪再接管（启动期服务按树序激活，uiSession 可能
				// 比本条目晚；缺了不炸、延迟接管——cordis 守卫对未声明直读会抛，
				// 见导出注释；inject 已声明 sessions/uiSession/slots 全部读取面）。
				let attempts = 0;
				const bootWhenReady = () => {
					mountSettingsIfReady();
					if (disposed || attachedKind === "status") {
						resumeTimer = null;
						return;
					}
					const uiSession = resolveUiSession(ctx);
					if (uiSession && bindings) bindings.uiSession = uiSession;
					const statusStore = resolveStatusStore(uiSession);
					if (statusStore) {
						resumeTimer = null;
						attachStatusStore(uiSession, statusStore, "status");
						return;
					}
					// 若宿主未装 ui-session-status 但有 uiSession.pendingInteractions，先挂上兜底
					// 以保障「需要你」提醒，同时继续等待完整 statusStore 就绪。
					if (attachedKind === "none") {
						const pendingStore = resolvePendingStore(uiSession);
						if (pendingStore) attachStatusStore(uiSession, pendingStore, "pending");
					}
					if (attempts++ >= 60) { resumeTimer = null; return; } // 30s 后放弃，保持静默运行
					resumeTimer = setTimeout(bootWhenReady, 500);
				};
				bootWhenReady();
			} catch (err) {
				// 永不外抛：apply 抛错会让 cordis 把条目标记 failed，触发应用 fail-loud
				// 恢复流程（会重写 profile 补丁）。任何子步失败都保持条目存活、核心降级。
				try { console.warn("[dsh-pharos] apply 内部错误：", err); } catch { /* ignore */ }
			}
		}

		//=====================================================================
//#region settings-view
	// 规范源：lib/settings-view.js —— 修改视图请改独立文件，然后运行
	// `node tools/sync-settings-view.mjs` 重新生成本 region（保证同步；pretest 自动执行）。
	var pharosSettingsView = (function (globalScope) { // eslint-disable-line no-unused-vars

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
	return { mountSettingsSection: mountSettingsSection, version: PKG_VERSION };
	})(typeof window !== "undefined" ? window : (typeof globalThis !== "undefined" ? globalThis : this));
	//#endregion settings-view
		//=====================================================================

		module.exports = {
			name: "dsh-pharos",
			// cordis 上下文代理：服务未声明在 inject 时 ctx.get 返回空、直接属性读
			// （ctx.uiSession / ctx.slots）抛 "cannot get property X without
			// inject"。v0.3 只走 ctx.get 所以没炸；M1 加了 ?? ctx.X 回退后触发
			// 守卫。apply 与设置页读取的服务必须全部声明。
			inject: ["sessions", "uiSession", "slots"],
			apply
		};
		return module.exports;
	}
});
