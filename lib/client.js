// dsh-pharos — browser half (single-source bundle incl. settings view; zero build).
// Channels: uiSession pending/completion edges + host SSE (/pharos/api/stream) → Notification / DOM toast / WebAudio / ⏳ title blink.
// Cordis: inject must declare ["sessions", "uiSession", "slots"]; apply() uses 500ms retry and never throws.
// React is resolved lazily when the settings/icon/health slot renders.
window.__ModuleLoader__.load({
	id: "dsh-pharos",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;

		const API_KEY = "__dshPharos";
		const CONFIG_KEY = "dshPharos.config";
		const MARKER_ZH = "🔔 需要你 · ";
		const MARKER_EN = "🔔 Action needed · ";
		const BLINK_PREFIX = "⏳ ";
		const BLINK_TICKS = 12;        // 12 x 500ms = 6s
		const SSE_DEDUPE_MS = 2000;    // per-frame dedupe window（host 另有一层 3000ms）
		const TOAST_MAX = 4;
		const TOAST_LIFETIME_MS = 6000;
		function log(...args) {
			try {
				if (typeof console !== "undefined" && typeof console.warn === "function") {
					console.warn("[dsh-pharos]", ...args);
				}
			} catch { /* ignore */ }
		}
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
			snoozeUntil: 0,         // Quick Snooze：毫秒时间戳，> now 时视同免打扰（由 /pharos/api/snooze 设置，设置页不写）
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
			watchdog: { enabled: false, stallMs: 300000, toolLoopThreshold: 5, compactionLoopThreshold: 3, compactionWindowMs: 600000, cooldownMs: 300000, maxTurnTokens: 0, maxTurnDurationMs: 0 },
			escalation: { enabled: false, delayMs: 180000, events: ["needs-you", "error", "watchdog"], webhookIds: [], skipImmediateWebhooks: true },
			remoteApproval: { enabled: false, actions: ["approval", "question", "cancel"], ttlMs: 300000, blockedTools: [], webEnabled: false, remoteBaseUrl: "", telegramEnabled: false, telegramWebhookId: "", telegramAllowedUserIds: [] },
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
				const base = String((document.documentElement && document.documentElement.lang) || (typeof navigator !== "undefined" ? navigator.language : "") || "");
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
		const sessionOverrides = new Map();
		function overrideFor(sid) { return sid ? sessionOverrides.get(sid) : undefined; }
		function dispatchSessionOverridesUpdate() {
			try {
				const doc = typeof document !== "undefined" ? document : null;
				const Ctor = typeof CustomEvent === "function" ? CustomEvent : null;
				if (doc && typeof doc.dispatchEvent === "function" && Ctor) {
					doc.dispatchEvent(new Ctor("pharos:session-overrides-update", { detail: Object.fromEntries(sessionOverrides) }));
				}
			} catch { /* 宿主 DOM 不支持 CustomEvent 时静默 */ }
		}
		let sessionOverrideSeq = 0;
		const sessionOverrideStamps = new Map();
		function postSessionOverride(sessionId, mode, opts) {
			if (typeof sessionId !== "string" || sessionId === "" || sessionId.length > 128) return false;
			const hadPrev = sessionOverrides.has(sessionId);
			const prevEntry = hadPrev ? { ...sessionOverrides.get(sessionId) } : null;
			const stamp = ++sessionOverrideSeq;
			sessionOverrideStamps.set(sessionId, stamp);
			if (mode === "watch" || mode === "mute") {
				const entry = { mode, autoClearOnDone: !(opts && opts.autoClearOnDone === false), updatedAt: Date.now() };
				sessionOverrides.delete(sessionId);
				sessionOverrides.set(sessionId, entry);
				while (sessionOverrides.size > 200) {
					const oldest = sessionOverrides.keys().next().value;
					sessionOverrides.delete(oldest);
					sessionOverrideStamps.delete(oldest);
				}
			} else {
				sessionOverrides.delete(sessionId);
			}
			dispatchSessionOverridesUpdate();
			if (state.configSource === "server" && typeof fetch === "function") {
				const rollback = () => {
					if (sessionOverrideStamps.get(sessionId) !== stamp) return;
					sessionOverrideStamps.delete(sessionId);
					if (hadPrev && prevEntry) sessionOverrides.set(sessionId, prevEntry);
					else sessionOverrides.delete(sessionId);
					dispatchSessionOverridesUpdate();
				};
				try {
					const body = { sessionId, mode, ...(mode === "watch" ? { autoClearOnDone: !(opts && opts.autoClearOnDone === false) } : {}) };
					Promise.resolve(fetch(pharosApiUrl("session-override"), {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify(body),
					})).then((res) => { if (!res || res.ok === false) rollback(); }, rollback);
				} catch { rollback(); }
			}
			return true;
		}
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
		function normalizeDonePrefs(next, patch) {
			if (patch && (patch.doneNotifyMode === "off" || patch.doneNotifyMode === "hidden" || patch.doneNotifyMode === "always")) {
				next.doneNotifyMode = patch.doneNotifyMode;
				next.doneHiddenOnly = patch.doneNotifyMode !== "always";
			} else if (patch && typeof patch.doneHiddenOnly === "boolean") {
				next.doneHiddenOnly = patch.doneHiddenOnly;
				next.doneNotifyMode = patch.doneHiddenOnly ? "hidden" : "always";
			} else {
				const m = next && next.doneNotifyMode;
				const mode = (m === "off" || m === "hidden" || m === "always") ? m : (next && next.doneHiddenOnly === false ? "always" : "hidden");
				next.doneNotifyMode = mode;
				next.doneHiddenOnly = mode !== "always";
			}
			return next;
		}
		function loadConfig() {
			try {
				const raw = window.localStorage?.getItem(CONFIG_KEY);
				if (raw) {
					const parsed = JSON.parse(raw);
					state.config = normalizeDonePrefs(normalizeSubagentPrefs({ ...DEFAULT_CONFIG, ...parsed }, parsed), parsed);
				}
			} catch { /* defaults */ }
		}
		function saveConfig() {
			try { window.localStorage?.setItem(CONFIG_KEY, JSON.stringify(state.config)); } catch { /* non-persistent session */ }
		}
		function setConfig(partial) {
			const { desktopNativeNotifications: ignoredCapability, hostNotifySupported: ignoredHostNotify, hostPlatform: ignoredHostPlatform, ...preferences } = partial ?? {};
			state.config = normalizeDonePrefs(normalizeSubagentPrefs({ ...state.config, ...preferences }, preferences), preferences);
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
			const merged = normalizeDonePrefs(normalizeSubagentPrefs({ ...state.config, ...serverCfg }, serverCfg), serverCfg);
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
			if (typeof state.config.snoozeUntil === "number" && state.config.snoozeUntil > Date.now()) return true;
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
		function playChime(kind, severity) {
			const cfg = state.config;
			if (!cfg.sound) return;
			const vol = Math.max(0, Math.min(1, Number(cfg.volume) || 0));
			if (vol <= 0) return;
			const eff = (kind === "attention" || kind === "error" || kind === "interrupted" || kind === "limit" || kind === "watchdog")
				? kind
				: (severity === "error" ? "error" : (severity === "warn" ? "limit" : kind));
			let ac = null;
			try {
				const AudioCtx = window.AudioContext || window.webkitAudioContext;
				if (!AudioCtx) return;
				ac = new AudioCtx();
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
				if (eff === "attention") {
					note(988, 0, 0.14, 0.14);    // B5
					note(784, 0.13, 0.14, 0.14);  // G5
					note(659, 0.26, 0.26, 0.14);  // E5
				} else if (eff === "error") {
					note(220, 0, 0.22, 0.16);     // A3 重低音
					note(165, 0.2, 0.34, 0.16);   // E3
					note(131, 0.5, 0.40, 0.14);   // C3
				} else if (eff === "interrupted") {
					note(523, 0, 0.14, 0.13);     // C5 中音警示
					note(494, 0.13, 0.14, 0.13);  // B4
					note(440, 0.26, 0.3, 0.13);   // A4
				} else if (eff === "limit" || eff === "watchdog") {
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
			} catch {
				if (ac && typeof ac.close === "function") {
					try { Promise.resolve(ac.close()).catch(() => {}); } catch { /* ignore */ }
				}
			}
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
		function markerPrefix() { return language() === "en" ? MARKER_EN : MARKER_ZH; }
		function stripMarkerPrefix(t) {
			if (t.startsWith(MARKER_ZH)) return t.slice(MARKER_ZH.length);
			if (t.startsWith(MARKER_EN)) return t.slice(MARKER_EN.length);
			return t;
		}
		function baseTitleOf() {
			try {
				let t = document.title;
				if (t.startsWith(BLINK_PREFIX)) t = t.slice(BLINK_PREFIX.length);
				return stripMarkerPrefix(t);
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
				const m = markerPrefix();
				if (markerActive) {
					if (!title.startsWith(m) && !title.startsWith(BLINK_PREFIX)) {
						document.title = m + stripMarkerPrefix(title);
					}
				} else if (markerBase && (title === MARKER_ZH + markerBase || title === MARKER_EN + markerBase)) {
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
					document.title = markerPrefix() + cur;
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
				const sev = opts && typeof opts.severity === "string" ? opts.severity : "";
				const isUrgent = kind === "error" || kind === "limit" || kind === "watchdog" || kind === "attention" || kind === "needs-you" || sev === "error" || sev === "warn";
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
					background: (kind === "error" || sev === "error") ? "#7a1f1f" : (kind === "limit" || kind === "interrupted" || kind === "watchdog" || sev === "warn" ? "#7a5a1f" : "#1f3a5f"),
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

		// ---- 跳会话（uiWorkspace.openSession；session.open() 仅拉流不做导航）----
		// 判定轨迹环形记录（上限 20），随 debug() 暴露给设置页 Debug 区。
		const NAV_TRACE_MAX = 20;
		const pushRing = (arr, entry, max = NAV_TRACE_MAX) => {
			arr.push(entry);
			while (arr.length > max) arr.shift();
			return entry;
		};
		const navTrace = [];
		function navLog(entry) {
			try { pushRing(navTrace, { at: Date.now(), ...entry }); } catch { /* 观测失败不影响跳转 */ }
		}
		// 投递轨迹：每次 deliver 走哪条渠道发了什么（navLog 只覆盖点击后）。
		const deliverTrace = [];
		function deliverLog(entry) {
			try { pushRing(deliverTrace, { at: Date.now(), ...entry }); } catch { /* 观测失败不影响投递 */ }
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
			if (state.configSource === "server" && state.config.escalation?.enabled === true && typeof fetch === "function") {
				try {
					Promise.resolve(fetch(pharosApiUrl("escalation/ack"), {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ sessionId }),
					})).catch(() => {});
				} catch { /* host optional */ }
			}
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
		// ⚠️ workspaces 返回的是**服务**（只有 .list）；state / phase / archivedSessionIds 在**快照**上。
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
			return null;
		}
		function linkStateOk(sessionId) {
			return linkBlockReason(sessionId) === null;
		}
		// ⚠️ cordis strict 只过滤提供方 fiber 是否 ACTIVE（state === 2），与 inject 无关；
		// 优先 strict，non-strict 仅作探测且解析阶段不写缓存（防永久缓存半初始化实例）。
		function resolveService(name, isValid, cached) {
			if (cached && isValid(cached)) return cached;
			for (const strict of [true, false]) {
				try {
					const found = bindings?.ctx?.get?.(name, strict);
					if (found && isValid(found)) return found;
				} catch { /* 老宿主无此服务 */ }
			}
			return null;
		}
		function resolveWorkspaces() {
			return resolveService("workspaces", (s) => typeof s.list?.getSnapshot === "function", bindings?.workspaces);
		}
		function resolveUiWorkspace() {
			return resolveService("uiWorkspace", (s) => typeof s.openSession === "function", bindings?.uiWorkspace);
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
				const zhPrefixRe = new RegExp(`^(?:\\[定时任务\\]\\s*)?(?:任务完成|出错|被中断|已中断|达到上限|后台任务[^：]*|看门狗告警)：\\s*「${escapedTitle}」\\s*`);
				if (zhPrefixRe.test(out)) {
					out = out.replace(zhPrefixRe, (m) => (m.startsWith("[定时任务]") ? "[定时任务] " : ""));
				} else {
					const enPrefixRe = new RegExp(`^(?:\\[Scheduled\\]\\s*)?(?:Task completed|Error|Interrupted|Limit reached|Background job completed|Watchdog alert):\\s*"${escapedTitle}"\\s*`);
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
				notifBody = (opts.subtype === "digest" || opts.subtype === "agent-tool") && note
					? note
					: t.remoteBody(note);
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
				showDomToast(entry.sessionId, entry.kind, entry.title, entry.body, { autoFocus: state.config.autoFocus, clickable: entry.navigable, severity: entry.severity });
				if (state.config.blinkFallback && !pageFocused()) blinkStart();
			}
		}
		function deliverNative(kind, sessionId, title, body, opts, attempt) {
			const gen = lifecycleGeneration;
			const clientId = workflowTagPrefix;
			const key = clientId + "-" + (nativeSequence++).toString(36);
			const navigable = Boolean(sessionId && sessionId !== "digest");
			const wireSessionId = (typeof sessionId === "string" && sessionId !== "") ? sessionId.slice(0, 512) : "non-navigable";
			const wireTitle = (typeof title === "string" && title.length > 0 ? title : "DSH Pharos").slice(0, 256);
			const wireBody = (typeof body === "string" ? body : String(body ?? "")).slice(0, 8192);
			const entry = { key, kind, sessionId, wireSessionId, navigable, title: wireTitle, body: wireBody, attempt, bypassQuiet: opts.bypassQuiet === true, severity: opts.severity, gen, clientId };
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
						body: JSON.stringify({ clientId, key, kind, sessionId: wireSessionId, title: wireTitle, body: wireBody,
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
			deliverLog({ kind, sessionId, via: "windows-native", title: wireTitle });
		}
		function nativeEvent(frame) {
			if (frame.clientId !== workflowTagPrefix || nativeDisposed) return;
			const entry = nativeEntries.get(frame.key);
			if (!entry || (entry.wireSessionId !== frame.sessionId && entry.sessionId !== frame.sessionId)) return;
			if (frame.action !== "activated" && frame.action !== "failed" && frame.action !== "closed") return;
			nativeEntries.delete(frame.key);
			if (frame.action === "closed") return;
			if (frame.action === "failed") { nativeFailure(entry); return; }
			if (frame.autoFocus === true && state.config.autoFocus) {
				if (frame.focusHandled === true) { try { window.focus(); } catch {} }
				else focusWindow();
			}
			if (entry.navigable) openSession(entry.sessionId, "windows-native");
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
			return pushRing(recentNotifications, { kind, sessionId, source, result, reason, ts: Date.now(),
				permission: livePermission(), pageFocused: pageFocused(),
				visibilityState: typeof document !== "undefined" ? document.visibilityState : undefined });
		}
		function willYieldToHostNotify(opts) {
			const cfg = state.config;
			const o = opts ?? {};
			if (o.bypass === true || o.reAlert === true) return false;
			if (cfg.hostNotify !== true || hostNotifySupported !== true || isWindowsElectron()) return false;
			const browserCanNativeToast = cfg.toast === true && livePermission() === "granted";
			return isPageHidden() || !browserCanNativeToast;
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
			// #87 / #106：macOS / Linux 开启 hostNotify 时，仅当可见标签页具备系统通知能力（toast && permission=granted）Host 才会让位；
			// 隐藏页或浏览器无原生弹窗能力时由宿主接管，避免 DOM Toast 与 macOS 提示音叠加。
			// 排除 reAlert（纯客户端二次提醒，Host 不会重发）；Linux notify-send 无提示音，故保留浏览器 chime
			const linuxHostChimeKey = `chime:${opts.dedupeKey || `${kind}:${sessionId}`}`;
			if (willYieldToHostNotify(opts)) {
				attempt.result = "host-notify-yield";
				deliverLog({ kind, sessionId, via: "host-notify-yield", title });
				if (cfg.blinkFallback && !pageFocused()) blinkStart();
				if (cfg.sound && hostPlatform === "linux" && claimCrossTabDedupe(linuxHostChimeKey, Date.now())) playChime(kind, opts.severity);
				return;
			}
			// bypass 跳过 Notification 直发：测试时页面就在眼前，系统通知既不可见又可能
			// 被横幅/专注模式吞掉，页内 toast 才是可靠反馈。
			if (bypass) {
				showDomToast(sessionId, kind, title, body, { autoFocus: false, bypass: true, clickable: navigable, severity: opts.severity });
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
						showDomToast(sessionId, kind, title, body, { autoFocus: state.config.autoFocus, clickable: navigable, severity: opts.severity });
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
			if (!toasting && cfg.toast) { showDomToast(sessionId, kind, title, body, { autoFocus: cfg.autoFocus, clickable: navigable, severity: opts.severity }); deliverLog({ kind, sessionId, via: "dom-toast(fallback)", title }); }
			if (!toasting && cfg.blinkFallback && !pageFocused()) blinkStart();
			if (toasting || cfg.sound) {
				const shouldDedupeLinuxChime = !bypass && opts.reAlert !== true && hostPlatform === "linux" && cfg.hostNotify === true;
				if (!shouldDedupeLinuxChime || claimCrossTabDedupe(linuxHostChimeKey, Date.now())) {
					playChime(kind, opts.severity);
				}
			}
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
		function resetRuntimeTrack() {
			for (const key of [...track.reAlertTimers.keys()]) clearReAlert(key);
			track.prevRunning.clear();
			track.prevUnread.clear();
			track.prevPending.clear();
			track.pendingKeys.clear();
			track.runStarted.clear();
			track.lastDoneAt.clear();
			track.baseline = true;
			childAgentIds.clear();
			sseSeen.clear();
			lastAttentionBySession.clear();
			sessionLocations.clear();
		}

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
			if (resolveSubagentFilterMode(cfg) === "all" && childAgentIds.has(sessionId)) return;
			if (track.reAlertTimers.has(key)) return;
			const timerId = setTimeout(() => {
				track.reAlertTimers.delete(key);
				if (!track.pendingKeys.has(key)) return;
				const cur = state.config;
				if (!cur.enabled) return;
				if (overrideFor(sessionId)?.mode === "mute") return;
				if (cur.eventToggles && cur.eventToggles["needs-you"] === false) return;
				if (resolveSubagentFilterMode(cur) === "all" && childAgentIds.has(sessionId)) return;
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
			const ov = overrideFor(id);
			if (ov?.mode === "mute") return;
			const watching = ov?.mode === "watch";
			if (!cfg.enabled || (!watching && quietHoursActive())) return;
			if (cfg.eventToggles && cfg.eventToggles["needs-you"] === false) return;
			if (resolveSubagentFilterMode(cfg) === "all" && childAgentIds.has(id)) return;
			const detail = pendingDetail(interaction);
			if (isDesktopSuppressedByRouting("needs-you", id, detail, { toolName: interaction?.toolName })) return;
			boundedMapSet(lastAttentionBySession, id, Date.now());
			const pageActive = pageFocused();
			const current = currentSessionId();
			// 当前会话 + 前台：静默只留标记（审批卡片本来就在眼前；watch 覆盖除外）
			if (!watching && cfg.currentQuiet && id === current && pageActive) return;
			if (!watching && cfg.attentionHiddenOnly && pageActive) return;
			const key = interactionKey(id, interaction);
			const dOpts = { source: "ui-pending", dedupeKey: `needs-you:${key}`, ...(watching ? { bypassQuiet: true } : {}) };
			if (!willYieldToHostNotify(dOpts) && !claimCrossTabDedupe(`needs-you:${key}`, Date.now())) return;
			deliver("attention", id, detail, dOpts);
			scheduleReAlert(key, id, interaction);
		}
		function notifyDone(id, durationMs, note, source, opts) {
			const cfg = state.config;
			const ov = overrideFor(id);
			if (ov?.mode === "mute") return;
			const watching = ov?.mode === "watch";
			// 子代理过滤（all / done-only 均屏蔽普通完成）：id 来自 host 下发的 childId（workflow 子代理）。
			// 所有 done 触发路径都经 maybeNotifyDone；保留最内层子代理守卫。
			if (resolveSubagentFilterMode(cfg) !== "none" && childAgentIds.has(id)) return;
			const summary = durationMs >= 0 ? TEXT[language()].duration(durationMs) : "";
			const n = typeof note === "string" && note ? note : "";
			deliver("done", id, n, { summary, note: n, source, bypassQuiet: Boolean((opts && opts.bypassQuiet) || watching) });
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
			const ov = overrideFor(id);
			const watching = ov?.mode === "watch" || Boolean(opts && opts.watchOverride);
			const mode = doneNotifyModeOf(cfg);
			const bypassQuiet = Boolean((opts && opts.bypassQuiet) || watching);
			const minTurn = Number(cfg.minTurnDurationMs) || 0;
			let reason;
			if (!cfg.enabled) reason = "disabled";
			else if (ov?.mode === "mute") reason = "session-muted";
			else if (cfg.eventToggles && cfg.eventToggles.done === false) reason = "event-disabled";
			else if (isDesktopSuppressedByRouting("done", id, note)) reason = "routing";
			else if (!bypassQuiet && quietHoursActive()) reason = "quiet-hours";
			else if (resolveSubagentFilterMode(cfg) !== "none" && childAgentIds.has(id)) reason = "subagent";
			else if (mode === "off" && !watching) reason = "done-off";
			else if (mode === "hidden" && !watching && pageFocused()) reason = "done-focused";
			else if (!watching && minTurn > 0 && typeof durationMs === "number" && durationMs >= 0 && durationMs < minTurn) reason = "short-turn";
			if (reason) { recordNotification("done", id, source, "suppressed", reason); return; }
			const now = Date.now();
			const last = track.lastDoneAt.get(id) ?? 0;
			if (now - last < cfg.minIntervalMs) { recordNotification("done", id, source, "suppressed", "throttled"); return; }
			const sessionCrossKey = "done-session:" + id;
			const dNow = (opts && typeof opts.dedupeNow === "number") ? opts.dedupeNow : now;
			const crossKeys = (opts && opts.dedupeKey && opts.dedupeKey !== sessionCrossKey)
				? [opts.dedupeKey, sessionCrossKey]
				: [sessionCrossKey];
			if (!willYieldToHostNotify(opts) && !claimCrossTabDedupe(crossKeys, dNow)) {
				boundedMapSet(track.lastDoneAt, id, now);
				recordNotification("done", id, source, "suppressed", "cross-tab");
				return;
			}
			if (opts && opts.dedupeKey) sseSeen.set(opts.dedupeKey, dNow);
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
			pushRing(debugFrameRing, {
				kind: typeof frame.kind === "string" ? frame.kind : "",
				sessionId: typeof frame.sessionId === "string" ? frame.sessionId : undefined,
				subtype: typeof frame.subtype === "string" ? frame.subtype : undefined,
				silent: frame.silent === true ? true : undefined,
				sessionTitle: typeof frame.sessionTitle === "string" ? frame.sessionTitle : "",
				note: typeof frame.note === "string" ? frame.note.slice(0, 200) : "",
				ts: typeof frame.ts === "number" ? frame.ts : Date.now(),
			}, DEBUG_FRAME_RING);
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
			if (typeof stats.cacheHitRate === "number" && Number.isFinite(stats.cacheHitRate)) {
				const pct = Math.round(stats.cacheHitRate * 100);
				parts.push(language() === "en" ? `cache ${pct}%` : `缓存命中 ${pct}%`);
			}
			if (typeof stats.tps === "number" && Number.isFinite(stats.tps) && stats.tps > 0) parts.push(`${stats.tps.toFixed(1)} tok/s`);
			return parts.join(" · ");
		}
		function dispatchConfigUpdate() {
			try {
				const doc = typeof document !== "undefined" ? document : null;
				const Ctor = typeof CustomEvent === "function" ? CustomEvent : null;
				if (doc && typeof doc.dispatchEvent === "function" && Ctor) {
					doc.dispatchEvent(new Ctor("pharos:config-update", { detail: { ...state.config } }));
				}
			} catch { /* 宿主 DOM 不支持 CustomEvent 时静默 */ }
		}
		function onSseFrame(frame) {
			if (!frame || typeof frame !== "object" || typeof frame.kind !== "string") return;
			if (frame.kind === "native-notification") { nativeEvent(frame); return; }
			if (frame.kind === "config") {
				if (frame.config && typeof frame.config === "object") { mergeServerConfig(frame.config); dispatchConfigUpdate(); }
				return;
			}
			if (frame.kind === "session-overrides") {
				sessionOverrides.clear();
				sessionOverrideStamps.clear();
				if (frame.overrides && typeof frame.overrides === "object" && !Array.isArray(frame.overrides)) {
					for (const [k, v] of Object.entries(frame.overrides)) {
						if (k && v && (v.mode === "watch" || v.mode === "mute")) sessionOverrides.set(k, v);
					}
				}
				dispatchSessionOverridesUpdate();
				return;
			}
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
			// #110：子代理登记（childId / agents 元信息帧）必须先于 enabled/quietHours/routing 早退，
			// 否则禁用态、免打扰时段或静音规则期间派生的子代理会漏登记并在后续绕过过滤。
			if (typeof frame.childId === "string" && frame.childId !== "") boundedSetAdd(childAgentIds, frame.childId);
			if (frame.kind === "agents" && Array.isArray(frame.subagentSessionIds)) {
				for (const id of frame.subagentSessionIds) {
					if (typeof id === "string" && id !== "") boundedSetAdd(childAgentIds, id);
				}
			}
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
			const ov = overrideFor(frame.sessionId);
			if (ov?.mode === "mute") return;
			const watching = ov?.mode === "watch" || frame.watchOverride === true;
			const bypassQuiet = (frame.scheduled === true && cfg.scheduleBypassQuietHours === true) || watching;
			if (!bypassQuiet && quietHoursActive()) return;
			if (!Object.prototype.hasOwnProperty.call(SSE_KINDS, frame.kind)) return; // 未知 kind 静默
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
				maybeNotifyDone(sessionId, typeof frame.durationMs === "number" ? frame.durationMs : -1, note, "sse", { bypassQuiet, watchOverride: watching, dedupeKey: dk, dedupeNow: now });
				return;
			}
			// Issue #38：host 侧审批/提问产生的 needs-you 帧 —— 若浏览器 statusStore/pendingInteractions
			// 正在运行，或同会话 5s 内已触发过本地 attention，则跳过本地弹窗避免双弹；仅当浏览器状态源不可用时作兜底。
			if (frame.kind === "needs-you") {
				const lastAttn = lastAttentionBySession.get(sessionId) ?? 0;
				if (attachedKind !== "none" || (now - lastAttn < 5000)) return;
				const dOpts = { note, frameSessionTitle: frame.sessionTitle, source: "sse", bypassQuiet, severity: frame.severity, dedupeKey: dk };
				if (!willYieldToHostNotify(dOpts) && !claimCrossTabDedupe(dk, now)) return;
				sseSeen.set(dk, now);
				boundedMapSet(lastAttentionBySession, sessionId, now);
				deliver("attention", sessionId, note, dOpts);
				return;
			}
			// M2.5：把帧的 sessionTitle 透传，workflow 分支优先用它（host 填的是工作流名；
			// phase/log 的 sessionId 是 runId，查会话表会落裸 id）。
			const dOpts = { note, frameSessionTitle: frame.sessionTitle, subtype: frame.subtype, severity: frame.severity, source: "sse", bypassQuiet, dedupeKey: dk };
			if (!willYieldToHostNotify(dOpts) && !claimCrossTabDedupe(dk, now)) return;
			sseSeen.set(dk, now);
			deliver(frame.kind, sessionId, note, dOpts);
		}
		const CROSS_TAB_DEDUPE_KEY = "dshPharos.sseSeen";
		function claimCrossTabDedupe(dk, now) {
			try {
				if (typeof window === "undefined" || !window.localStorage) return true;
				const keys = (Array.isArray(dk) ? dk : [dk]).filter((k) => typeof k === "string" && k !== "");
				if (keys.length === 0) return true;
				const raw = window.localStorage.getItem(CROSS_TAB_DEDUPE_KEY);
				const parsed = raw ? JSON.parse(raw) : {};
				const seen = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
				for (const key of Object.keys(seen)) {
					if (typeof seen[key] !== "number" || now - seen[key] > SSE_DEDUPE_MS) delete seen[key];
				}
				if (keys.some((k) => typeof seen[k] === "number" && now - seen[k] < SSE_DEDUPE_MS)) return false;
				for (const k of keys) seen[k] = now;
				const allKeys = Object.keys(seen);
				if (allKeys.length > 64) {
					allKeys.sort((a, b) => seen[a] - seen[b]);
					for (let i = 0; i < allKeys.length - 64; i++) delete seen[allKeys[i]];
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
				watchSession: (id, opts) => postSessionOverride(id, "watch", opts),
				muteSession: (id) => postSessionOverride(id, "mute"),
				clearSessionOverride: (id) => postSessionOverride(id, "clear"),
				sessionOverrides: () => Object.fromEntries(sessionOverrides),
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
				resetRuntimeTrack();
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
					const shouldReportPresence = state.configSource === "server" || (hostNotifySupported && state.config.hostNotify === true);
					if (!unload && !shouldReportPresence) return;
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
								focused: pageFocused(),
								toastCapable: state.config.toast === true && (livePermission() === "granted" || (isWindowsElectron() && desktopNativeNotifications && livePermission() !== "denied")),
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
						try { window?.removeEventListener?.("focus", onVisibilityChange); } catch { /* ignore */ }
						try { window?.removeEventListener?.("blur", onVisibilityChange); } catch { /* ignore */ }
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
					const shouldReportPresence = state.configSource === "server" || (hostNotifySupported && state.config.hostNotify === true);
					if (disposed || !shouldReportPresence) {
						stopPresence(true);
						return;
					}
					if (!presenceListenersAttached) {
						try { document?.addEventListener?.("visibilitychange", onVisibilityChange); } catch { /* ignore */ }
						try { window?.addEventListener?.("focus", onVisibilityChange); } catch { /* ignore */ }
						try { window?.addEventListener?.("blur", onVisibilityChange); } catch { /* ignore */ }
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

				// #115：其它标签页写入同一 localStorage 配置时，本页运行时配置同步（storage 事件不在写入页触发）。
				const onConfigStorage = (ev) => {
					if (disposed || !ev || ev.key !== CONFIG_KEY) return;
					loadConfig();
					dispatchConfigUpdate();
				};
				try {
					window.addEventListener?.("storage", onConfigStorage);
					cleanups.push(() => { try { window.removeEventListener?.("storage", onConfigStorage); } catch { /* ignore */ } });
				} catch { /* no window */ }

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
						sseState = "closed";
						nativeDisposed = true; nativeEntries.clear();
						workflowCleanupDisposed = true;
						if (workflowCleanupTimer) clearTimeout(workflowCleanupTimer);
						workflowCleanupTimer = null; retiredWorkflowTags.clear();
						resetRuntimeTrack();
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
			noticeRuleDisabledOrphan: "已停用 {n} 条仅引用已删 Webhook 的路由规则，请检查并重新指派目标。",
			ruleOrphanWebhooks: "包含已删除的 Webhook ID：{ids}",
			ruleClearOrphans: "清理失效目标",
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
			whSecretClear: "清除",
			whSecretCleared: "保存后将清除原密钥",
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
			whTemplateVarsHint: "可用变量：{title}{note}{kind}{kindLabel}{summary}{duration}{tokens}{cache}{tps}{sessionId}{sessionTitle}{cwd}{branch}{workspace}{time}{isoTime}{ts}。{summary} 无统计时为空；{note} 会按你排过的内容自动去掉重复部分。",
			sectionInbox: "通知收件箱",
			inboxUnread: "未读",
			inboxRefresh: "刷新",
			inboxMarkAllRead: "全部已读",
			inboxDigest: "生成摘要",
			inboxClear: "清空",
			inboxEmpty: "暂无通知记录。收件箱已持久化到 pharos-inbox.json，重启 DSH 后保留。",
			inboxMemoryNote: "已持久化到 pharos-inbox.json，重启 DSH 后保留。",
			inboxSuppressedPrefix: "（已静默：",
			inboxSuppressedSuffix: "）",
			sectionAdvanced: "高级",
			apiTokenLabel: "apiToken ",
			tokenSetStatusPrefix: "已设置（",
			tokenSetStatusSuffix: "，仅显示掩码）",
			tokenUnsetStatus: "未设置",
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
			noticeUndoResetDone: "已撤销重置",
			noticeUndoResetExpired: "撤销快照已失效（可能因 host 重启或配置已更新），已重新同步当前配置；如需恢复请重新填写密钥。",
			noticeUndoResetFailed: "撤销重置失败（{error}），当前配置未改动，可稍后重试。",
			noticeDigestSent: "已生成并推送 {n} 条通知的摘要。",
			noticeDigestEmpty: "当前没有未读通知。",
			noticeDigestSuppressed: "摘要未发送，未读已保留（原因：{reason}）。",
			resetConfirm: "确定恢复默认设置？将清空当前 {n} 条 Webhook 与 API Token。",
			corruptBanner: "配置文件 pharos.json 已损坏，为防止覆盖原文件，已暂停自动保存。",
			corruptBackupPrefix: "原文件备份：",
			corruptOverwriteBtn: "覆盖损坏配置",
			corruptOverwriteConfirm: "确定用当前页面设置覆盖已损坏的 pharos.json？原文件已另存备份。",
			noticeCorruptBlocked: "配置文件已损坏，保存已拦截（409）；请先点击上方「覆盖损坏配置」或手动修复原文件。",
			tabAll: "全部",
			tabGeneral: "基础与静音",
			tabAutomation: "看门狗与路由",
			tabWebhooks: "Webhook 与升级",
			tabInbox: "收件箱",
			configConflictBanner: "检测到另一标签页已更新配置，当前有未保存修改。",
			applyRemoteConfig: "加载最新配置",
			quietStateSnoozed: "快速静音中（剩 {m} 分钟）",
			quietStateActive: "免打扰时段生效中",
			quietStateInactive: "当前未静音",
			snoozeLabel: "快速静音",
			snoozeCancel: "取消静音",
			snoozeCancelDigest: "取消并摘要",
			jobEventsRestartHint: "注：新开启后台任务提醒需重启 DSH 生效，关闭即时生效。",
			wdCollapsedHint: "开启看门狗后可配置卡住、循环与预算阈值。",
			wdMaxTurnTokens: "单轮 Token 预算上限（0=关闭）",
			wdMaxTurnDurationMs: "单轮有效运行时长上限（毫秒，0=关闭）",
			ruleMoveUp: "上移规则",
			ruleMoveDown: "下移规则",
			ruleEmptyCondWarn: "此规则未设置目录、关键词或事件条件，将不会匹配任何通知。",
			sectionEscalation: "分级升级链（Escalation）",
			escEnable: "启用桌面未响应自动升级 Webhook",
			escDelayMs: "等待确认超时（毫秒）",
			escSkipImmediate: "暂缓立即发送 Webhook（仅超时后升级推送）",
			escEvents: "参与升级的事件",
			escWebhooks: "升级目标 Webhook（不选=全部匹配项）",
			escHint: "桌面通道在线时，若超时内未打开会话、回复消息、决策审批或标已读，则自动升级推送；无桌面通道时仍立即推送。",
			inboxUnreadOnly: "仅未读",
			inboxAllKinds: "全部类型",
			inboxSearchPlaceholder: "搜索标题或内容…",
			inboxSearchBtn: "筛选",
			sessionWatch: "关注",
			sessionWatching: "已关注",
			sessionMute: "静音",
			sessionMuted: "已静音",
			reasonQuietHours: "免打扰时段",
			reasonSnooze: "快速静音",
			reasonEventDisabled: "事件已关闭",
			reasonRouting: "路由规则拦截",
			reasonSubagent: "子代理过滤",
			reasonDisabled: "总开关已关闭",
			reasonSessionMuted: "会话已静音",
			reasonNoChannel: "无可用通道",
			reasonDeliveryFailed: "送达失败",
			whTestBtn: "发送测试",
			whTesting: "测试中…",
			whTestOk: "测试成功（HTTP {status} · {ms}ms）",
			whTestFail: "测试失败：{error}（{ms}ms）",
			whIncludeLocation: "附带工作区路径与 Git 分支（cwd / branch）",
			whTemplatePreview: "实时预览（示例数据）",
			whPrivateUrlWarn: "检测到私网或本机地址：当前未开启「允许私网 Webhook」，发送将被拦截。",
			whMetadataUrlWarn: "云元数据 / 链路本地地址（如 169.254.x.x）出于安全原因始终被拦截。",
			whFailDrawerShow: "查看失败日志",
			whFailDrawerHide: "收起失败日志",
			whFailDrawerTitle: "Webhook 失败日志",
			whFailDrawerEmpty: "暂无失败记录。",
			whFailClear: "清空日志",
			sectionRemoteApproval: "双向远程审批与操作",
			raEnable: "启用远程审批 / 提问 / 中止回合",
			raCollapsedHint: "开启后可通过签名移动端确认页或 Telegram 内联按钮远程处理审批、提问与回合中止（默认关闭）。",
			raActions: "允许远程处理的动作",
			raActApproval: "工具审批",
			raActQuestion: "提问 / 方案确认",
			raActCancel: "中止回合（看门狗告警）",
			raTtlMs: "远程操作有效期（毫秒）",
			raBlockedTools: "禁止远程放行的工具（逗号分隔，支持 * 通配）",
			raBlockedToolsPlaceholder: "例如：rm_*, bash, delete_file",
			raWebEnable: "启用签名移动端确认页",
			raRemoteBaseUrl: "确认页外部访问基地址",
			raRemoteBaseUrlPlaceholder: "例如：https://my-host.tailnet.ts.net 或 https://my.ts.net/dsh",
			raWebUrlMissingWarn: "尚未填写外部访问基地址：消息中将不会附带确认页链接。",
			raWebUrlInvalidWarn: "地址无效：仅支持不含账号密码的 http:// 或 https:// 地址。",
			raWebUrlHttpWarn: "当前使用明文 HTTP：建议仅在 Tailscale/内网等可信链路下使用，外网请改用 HTTPS。",
			raTgEnable: "启用 Telegram 内联按钮（出站长轮询，无需公网穿透）",
			raTgWebhook: "绑定 Telegram Webhook",
			raTgWebhookAuto: "自动（全部已启用的 Telegram Webhook）",
			raTgWebhookMissing: "已选 Webhook 不存在（ID：{id}）",
			raTgNoWebhookWarn: "尚未配置 Telegram Webhook，请先在上方「Webhook」中添加并填写 Chat ID 与 Bot Token。",
			raTgWebhookDisabledWarn: "所选 Telegram Webhook 已禁用，内联按钮与轮询暂不会生效。",
			raTgAutoUnreadyWarn: "当前没有可用的 Telegram Webhook（需启用并填写有效的 URL、Chat ID 与 Bot Token），内联按钮与轮询暂不会生效。",
			raTgAllowedUsers: "允许点击按钮的 Telegram 用户 ID（逗号分隔）",
			raTgAllowedUsersPlaceholder: "例如：123456789, 987654321",
			raTgAllowedUsersHint: "留空时仅允许私聊本人（chatId 与用户 ID 相同）操作；群聊必须填写白名单，否则一律拒绝。",
			raHint: "默认关闭；高危工具禁止远程放行（仍可拒绝）。确认页 GET 只读、POST 验签防链接预览误操作；所有远程操作会写入收件箱审计。",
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
			noticeRuleDisabledOrphan: "Paused {n} routing rule(s) whose only target webhook was deleted; please review.",
			ruleOrphanWebhooks: "References deleted webhook ID(s): {ids}",
			ruleClearOrphans: "Remove missing",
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
			whSecretClear: "Clear",
			whSecretCleared: "Will clear existing secret on save",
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
			whTemplateVarsHint: "Variables: {title}{note}{kind}{kindLabel}{summary}{duration}{tokens}{cache}{tps}{sessionId}{sessionTitle}{cwd}{branch}{workspace}{time}{isoTime}{ts}. Empty {summary} is omitted.",
			sectionInbox: "Inbox",
			inboxUnread: "Unread",
			inboxRefresh: "Refresh",
			inboxMarkAllRead: "Mark all read",
			inboxDigest: "Send digest",
			inboxClear: "Clear",
			inboxEmpty: "No notifications yet. Persisted to pharos-inbox.json across DSH restarts.",
			inboxMemoryNote: "Persisted to pharos-inbox.json across DSH restarts.",
			inboxSuppressedPrefix: " (suppressed: ",
			inboxSuppressedSuffix: ")",
			sectionAdvanced: "Advanced",
			apiTokenLabel: "apiToken ",
			tokenSetStatusPrefix: "Set (",
			tokenSetStatusSuffix: ", masked)",
			tokenUnsetStatus: "Not set",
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
			noticeUndoResetDone: "Reset undone",
			noticeUndoResetExpired: "Reset undo snapshot expired (host restarted or config changed). Synced current config; re-enter secrets if needed.",
			noticeUndoResetFailed: "Failed to undo reset ({error}). Current config unchanged; please retry.",
			noticeDigestSent: "Generated and sent digest for {n} notification(s).",
			noticeDigestEmpty: "No unread notifications.",
			noticeDigestSuppressed: "Digest suppressed; unread kept (reason: {reason}).",
			resetConfirm: "Reset all settings to defaults? This will clear {n} webhook(s) and the API token.",
			corruptBanner: "Config file pharos.json is corrupt. Auto-save is paused to avoid overwriting the original file.",
			corruptBackupPrefix: "Backup saved at: ",
			corruptOverwriteBtn: "Overwrite corrupt config",
			corruptOverwriteConfirm: "Overwrite the corrupt pharos.json with current settings? A backup of the original file has been kept.",
			noticeCorruptBlocked: "Config file is corrupt; save was blocked (409). Click 'Overwrite corrupt config' above or fix the file manually.",
			tabAll: "All",
			tabGeneral: "General & Quiet",
			tabAutomation: "Watchdog & Routing",
			tabWebhooks: "Webhooks & Escalation",
			tabInbox: "Inbox",
			configConflictBanner: "Another tab updated the config while you have unsaved edits.",
			applyRemoteConfig: "Load latest",
			quietStateSnoozed: "Snoozed ({m}m left)",
			quietStateActive: "Quiet hours active",
			quietStateInactive: "Not muted",
			snoozeLabel: "Quick snooze",
			snoozeCancel: "Unsnooze",
			snoozeCancelDigest: "Unsnooze & digest",
			jobEventsRestartHint: "Note: enabling background job alerts requires restarting DSH; disabling takes effect immediately.",
			wdCollapsedHint: "Enable watchdog to configure stall, loop, and budget thresholds.",
			wdMaxTurnTokens: "Max turn tokens budget (0 = off)",
			wdMaxTurnDurationMs: "Max active turn duration (ms, 0 = off)",
			ruleMoveUp: "Move rule up",
			ruleMoveDown: "Move rule down",
			ruleEmptyCondWarn: "This rule has no directory, keyword, or event conditions and will never match.",
			sectionEscalation: "Escalation Policy",
			escEnable: "Escalate unacked desktop alerts to webhooks",
			escDelayMs: "Ack timeout (ms)",
			escSkipImmediate: "Defer immediate webhooks (send only on timeout)",
			escEvents: "Escalated events",
			escWebhooks: "Target webhooks (none = all matching)",
			escHint: "When a desktop channel is online, alerts not acknowledged via session open, reply, decision, or mark-read escalate after the timeout. Without a desktop channel, webhooks send immediately.",
			inboxUnreadOnly: "Unread only",
			inboxAllKinds: "All types",
			inboxSearchPlaceholder: "Search title or note…",
			inboxSearchBtn: "Filter",
			sessionWatch: "Watch",
			sessionWatching: "Watching",
			sessionMute: "Mute",
			sessionMuted: "Muted",
			reasonQuietHours: "Quiet hours",
			reasonSnooze: "Quick snooze",
			reasonEventDisabled: "Event disabled",
			reasonRouting: "Routing rule",
			reasonSubagent: "Subagent filtered",
			reasonDisabled: "Master switch off",
			reasonSessionMuted: "Session muted",
			reasonNoChannel: "No channel",
			reasonDeliveryFailed: "Delivery failed",
			whTestBtn: "Send test",
			whTesting: "Testing…",
			whTestOk: "Test succeeded (HTTP {status} · {ms}ms)",
			whTestFail: "Test failed: {error} ({ms}ms)",
			whIncludeLocation: "Include workspace path & git branch (cwd / branch)",
			whTemplatePreview: "Live preview (sample event)",
			whPrivateUrlWarn: "Private or local URL detected: sending will be blocked unless 'Allow private/LAN webhook URLs' is enabled.",
			whMetadataUrlWarn: "Cloud metadata / link-local addresses (e.g. 169.254.x.x) are always blocked for security.",
			whFailDrawerShow: "View failure log",
			whFailDrawerHide: "Hide failure log",
			whFailDrawerTitle: "Webhook failure log",
			whFailDrawerEmpty: "No failure records.",
			whFailClear: "Clear log",
			sectionRemoteApproval: "Remote Approval & Actions",
			raEnable: "Enable remote approval / questions / turn cancel",
			raCollapsedHint: "When enabled, handle approvals, questions, and turn cancellations remotely via a signed mobile page or Telegram inline buttons (off by default).",
			raActions: "Allowed remote actions",
			raActApproval: "Tool approvals",
			raActQuestion: "Questions / plan reviews",
			raActCancel: "Cancel active turn (watchdog alerts)",
			raTtlMs: "Action link TTL (ms)",
			raBlockedTools: "Blocked tools (comma-separated, * wildcard supported)",
			raBlockedToolsPlaceholder: "e.g. rm_*, bash, delete_file",
			raWebEnable: "Enable signed mobile confirmation page",
			raRemoteBaseUrl: "External base URL for confirmation page",
			raRemoteBaseUrlPlaceholder: "e.g. https://my-host.tailnet.ts.net or https://my.ts.net/dsh",
			raWebUrlMissingWarn: "External base URL is empty: notification messages will not include a confirmation link.",
			raWebUrlInvalidWarn: "Invalid URL: only http:// or https:// without embedded credentials is supported.",
			raWebUrlHttpWarn: "Using plain HTTP: recommended only on trusted Tailscale/LAN links; prefer HTTPS over the public internet.",
			raTgEnable: "Enable Telegram inline buttons (outbound long-polling, no tunnel needed)",
			raTgWebhook: "Bound Telegram webhook",
			raTgWebhookAuto: "Auto (all enabled Telegram webhooks)",
			raTgWebhookMissing: "Selected webhook not found (ID: {id})",
			raTgNoWebhookWarn: "No Telegram webhook configured yet. Add one under Webhooks above with Chat ID and Bot Token.",
			raTgWebhookDisabledWarn: "The selected Telegram webhook is disabled; inline buttons and polling are paused.",
			raTgAutoUnreadyWarn: "No ready Telegram webhook found (must be enabled with a valid URL, Chat ID, and Bot Token); inline buttons and polling are paused.",
			raTgAllowedUsers: "Allowed Telegram user IDs (comma-separated)",
			raTgAllowedUsersPlaceholder: "e.g. 123456789, 987654321",
			raTgAllowedUsersHint: "When empty, only direct messages matching chatId are allowed. Group chats require an explicit allowlist (fail-closed).",
			raHint: "Off by default. Blocked tools cannot be remotely approved (reject still works). Confirmation pages are read-only on GET and signature-verified on POST; all remote actions are audited in Inbox.",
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
	var PKG_VERSION = "0.9.0";
	var STORAGE_KEY = CONFIG_KEY;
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
	var TEMPLATE_PLAIN_CONCISE = "{note}\n{summary}\n{time}";
	var TEMPLATE_PLAIN_DETAIL = "{note}\n---\n⏱ {duration}\n🔢 {tokens}\n💾 {cache}\n⚡ {tps}\n🕐 {time}";
	var TEMPLATE_PLAIN_SEED = "{note}\n会话 {sessionTitle}（{sessionId}）\n类型 {kind} · {kindLabel}\n{summary}\n时间 {time}";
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
		plainConcise: normalizeTemplate(TEMPLATE_PLAIN_CONCISE),
		plainDetail: normalizeTemplate(TEMPLATE_PLAIN_DETAIL),
		plainSeed: normalizeTemplate(TEMPLATE_PLAIN_SEED),
	};
	var NORM_LEGACY = LEGACY_NORMS.map(function (l) { return { norm: normalizeTemplate(l.tpl), kind: l.kind }; });
	/** 归一化归类：concise / detail / seed（自定义起手式）/ custom（用户自己写的）。 */
	function presetKindOf(tpl) {
		var n = normalizeTemplate(tpl);
		if (n === "" || n === NORM_PRESET.concise || n === NORM_PRESET.slackConcise || n === NORM_PRESET.discordConcise || n === NORM_PRESET.plainConcise) return "concise";
		if (n === NORM_PRESET.detail || n === NORM_PRESET.slackDetail || n === NORM_PRESET.discordDetail || n === NORM_PRESET.plainDetail) return "detail";
		if (n === NORM_PRESET.seed || n === NORM_PRESET.slackSeed || n === NORM_PRESET.discordSeed || n === NORM_PRESET.plainSeed) return "seed";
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
	function isNoTitlePlainChannel(ch) { return ch === "bark" || ch === "ntfy" || ch === "telegram"; }
	function seedTemplateForChannel(channel) {
		if (channel === "slack") return TEMPLATE_SLACK_SEED;
		if (channel === "discord" || channel === "feishu") return TEMPLATE_DISCORD_SEED;
		if (isNoTitlePlainChannel(channel)) return TEMPLATE_PLAIN_SEED;
		return TEMPLATE_PRESET_CUSTOM_SEED;
	}
	/** 当前模板属于哪个预设：concise / detail / custom（空 → 默认 concise）。 */
	function templatePresetOf(tpl) {
		var k = presetKindOf(tpl);
		return k === "seed" ? "custom" : k;
	}
	function templateOfPreset(p, channel) {
		if (channel === "slack") return p === "detail" ? TEMPLATE_SLACK_DETAIL : (p === "custom" ? TEMPLATE_SLACK_SEED : TEMPLATE_SLACK_CONCISE);
		if (channel === "discord" || channel === "feishu") return p === "detail" ? TEMPLATE_DISCORD_DETAIL : (p === "custom" ? TEMPLATE_DISCORD_SEED : TEMPLATE_DISCORD_CONCISE);
		if (isNoTitlePlainChannel(channel)) return p === "detail" ? TEMPLATE_PLAIN_DETAIL : (p === "custom" ? TEMPLATE_PLAIN_SEED : TEMPLATE_PLAIN_CONCISE);
		if (p === "detail") return TEMPLATE_PRESET_DETAIL;
		if (p === "custom") return TEMPLATE_PRESET_CUSTOM_SEED;
		return TEMPLATE_PRESET_CONCISE;
	}
	var DEBUG_CAP = 200;
	// v0.6.2：自动保存的 debounce。改动停下 800ms 才落盘 —— 连续敲模板/URL 时
	// 只在最后写一次，避免每敲一个字符发一次 PUT。
	var AUTO_SAVE_MS = 800;
	const CHANNELS = ["wecom", "feishu", "dingtalk", "bark", "ntfy", "telegram", "slack", "discord", "generic"];
	// 对齐 host 的 HOST_KINDS（保留 needs-you 兼容既有配置）。
	const EVENTS = ["done", "error", "interrupted", "limit", "needs-you", "watchdog", "job", "remote", "test", "workflow"];
	const EVENT_TOGGLE_KINDS = ["done", "error", "interrupted", "limit", "needs-you", "watchdog", "job", "remote", "workflow"];
	const ROUTING_ACTIONS = ["allow", "desktop-only", "webhooks-only", "mute"];
	const TEST_KINDS = ["done", "attention", "error", "interrupted", "limit", "remote", "workflow"];

	const defaultWatchdogConfig = () => ({ ...DEFAULT_CONFIG.watchdog });
	const defaultEscalationConfig = () => ({ ...DEFAULT_CONFIG.escalation, events: [...DEFAULT_CONFIG.escalation.events], webhookIds: [...DEFAULT_CONFIG.escalation.webhookIds] });
	const defaultRemoteApprovalConfig = () => ({ ...DEFAULT_CONFIG.remoteApproval, actions: [...DEFAULT_CONFIG.remoteApproval.actions], blockedTools: [...DEFAULT_CONFIG.remoteApproval.blockedTools], telegramAllowedUserIds: [...DEFAULT_CONFIG.remoteApproval.telegramAllowedUserIds] });
	const defaultConfig = () => ({
		...DEFAULT_CONFIG,
		quietHours: { ...DEFAULT_CONFIG.quietHours },
		watchdog: defaultWatchdogConfig(),
		escalation: defaultEscalationConfig(),
		remoteApproval: defaultRemoteApprovalConfig(),
		eventToggles: {},
		routingRules: [],
		webhooks: []
	});

	// ---- React 获取（浏览器 bundle 经模块表 require('react')）----
	let reactSingleton = null;
	let reactTried = false;
	function getReact() {
		if (reactSingleton) return reactSingleton;
		if (!reactTried) {
			reactTried = true;
			try {
				if (typeof require === "function") reactSingleton = require("react");
			} catch { /* 模块表未命中 → 继续探测 */ }
			if (!reactSingleton) {
				reactSingleton = (typeof window !== "undefined" && window.React) ||
					(typeof globalThis !== "undefined" && globalThis.React) ||
					(globalScope && globalScope.React) ||
					null;
			}
		}
		if (!reactSingleton || typeof reactSingleton.createElement !== "function") {
			throw new Error("[pharos-settings] React 不可用：require('react') 未命中且无全局 React。");
		}
		return reactSingleton;
	}

	// ---- 工具 ----
	const uid = () => "r" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
	const asArray = (v) => (Array.isArray(v) ? v : []);
	const clampVolume = (v) => {
		const n = Number(v);
		return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.5;
	};
	const clampMs = (v) => {
		const n = Number(v);
		return !Number.isFinite(n) || n < 0 ? 0 : Math.round(n);
	};
	const posNum = (v, fallback) => (typeof v === "number" && isFinite(v) && v >= 0 ? v : fallback);
	// 深合并（偏好补丁 / PUT 响应回填用；quietHours、webhooks 为对象/数组整体替换）
	// snoozeUntil 只由 /pharos/api/snooze 与 SSE config 帧写入；设置页保存不携带，避免陈旧值覆盖。
	function omitSnooze(cfg) {
		const { snoozeUntil: ignoredSnooze, ...rest } = cfg;
		return rest;
	}
	function mergeConfig(base, patch) {
		const out = {};
		const defaults = defaultConfig();
		for (const k in defaults) {
			const b = base && typeof base[k] !== "undefined" ? base[k] : defaults[k];
			const p = patch && typeof patch[k] !== "undefined" ? patch[k] : undefined;
			out[k] = p !== undefined ? p : b;
		}
		if (patch && Array.isArray(patch.webhooks)) {
			out.webhooks = patch.webhooks.map((w) => ({
				// id 必须透传，否则服务端只能按顺序回填打码 secret（issue #10）
				id: (w && typeof w.id === "string" && w.id) ? w.id : undefined,
				name: (w && w.name) || "",
				channel: (w && w.channel) || "generic",
				url: (w && w.url) || "",
				chatId: (w && typeof w.chatId === "string") ? w.chatId : "",
				secret: (w && typeof w.secret === "string") ? w.secret : "",
				events: asArray(w && w.events),
				enabled: !(w && w.enabled === false),
				includeLocation: Boolean(w && w.includeLocation === true),
				template: migrateTemplate((w && typeof w.template === "string" && w.template) || DEFAULT_TEMPLATE, w && w.channel)
			}));
		} else {
			out.webhooks = asArray(base && Array.isArray(base.webhooks) ? base.webhooks : []);
		}
		const qhDef = DEFAULT_CONFIG.quietHours;
		const qhBase = base && base.quietHours && typeof base.quietHours === "object" && !Array.isArray(base.quietHours) ? base.quietHours : qhDef;
		const qhIn = out.quietHours && typeof out.quietHours === "object" && !Array.isArray(out.quietHours) ? out.quietHours : null;
		const qhSrc = qhIn || qhBase;
		out.quietHours = {
			enabled: typeof qhSrc.enabled === "boolean" ? qhSrc.enabled : !!qhBase.enabled,
			start: typeof qhSrc.start === "string" && qhSrc.start.trim() !== ""
				? qhSrc.start
				: (typeof qhBase.start === "string" && qhBase.start.trim() !== "" ? qhBase.start : qhDef.start),
			end: typeof qhSrc.end === "string" && qhSrc.end.trim() !== ""
				? qhSrc.end
				: (typeof qhBase.end === "string" && qhBase.end.trim() !== "" ? qhBase.end : qhDef.end)
		};
		const wdBase = defaultWatchdogConfig();
		const wdIn = out.watchdog && typeof out.watchdog === "object" && !Array.isArray(out.watchdog) ? out.watchdog : {};
		out.watchdog = {
			enabled: wdIn.enabled === true,
			stallMs: posNum(wdIn.stallMs, wdBase.stallMs),
			toolLoopThreshold: posNum(wdIn.toolLoopThreshold, wdBase.toolLoopThreshold),
			compactionLoopThreshold: posNum(wdIn.compactionLoopThreshold, wdBase.compactionLoopThreshold),
			compactionWindowMs: posNum(wdIn.compactionWindowMs, wdBase.compactionWindowMs),
			cooldownMs: posNum(wdIn.cooldownMs, wdBase.cooldownMs),
			maxTurnTokens: posNum(wdIn.maxTurnTokens, wdBase.maxTurnTokens),
			maxTurnDurationMs: posNum(wdIn.maxTurnDurationMs, wdBase.maxTurnDurationMs)
		};
		const escBase = defaultEscalationConfig();
		const escIn = out.escalation && typeof out.escalation === "object" && !Array.isArray(out.escalation) ? out.escalation : {};
		out.escalation = {
			enabled: escIn.enabled === true,
			delayMs: posNum(escIn.delayMs, escBase.delayMs),
			events: Array.isArray(escIn.events) ? escIn.events.filter((e) => typeof e === "string" && e !== "") : escBase.events,
			webhookIds: Array.isArray(escIn.webhookIds) ? escIn.webhookIds.filter((e) => typeof e === "string" && e !== "") : escBase.webhookIds,
			skipImmediateWebhooks: escIn.skipImmediateWebhooks !== false
		};
		const raBase = defaultRemoteApprovalConfig();
		const raIn = out.remoteApproval && typeof out.remoteApproval === "object" && !Array.isArray(out.remoteApproval) ? out.remoteApproval : {};
		out.remoteApproval = {
			enabled: raIn.enabled === true,
			actions: Array.isArray(raIn.actions) ? raIn.actions.filter((a) => a === "approval" || a === "question" || a === "cancel") : raBase.actions,
			ttlMs: posNum(raIn.ttlMs, raBase.ttlMs),
			blockedTools: Array.isArray(raIn.blockedTools) ? raIn.blockedTools.filter((x) => typeof x === "string" && x.trim() !== "") : raBase.blockedTools,
			webEnabled: raIn.webEnabled === true,
			remoteBaseUrl: typeof raIn.remoteBaseUrl === "string" ? raIn.remoteBaseUrl.trim() : "",
			telegramEnabled: raIn.telegramEnabled === true,
			telegramWebhookId: typeof raIn.telegramWebhookId === "string" ? raIn.telegramWebhookId.trim() : "",
			telegramAllowedUserIds: Array.isArray(raIn.telegramAllowedUserIds) ? raIn.telegramAllowedUserIds.map((x) => String(x).trim()).filter(Boolean) : raBase.telegramAllowedUserIds
		};
		const toggles = {};
		if (out.eventToggles && typeof out.eventToggles === "object" && !Array.isArray(out.eventToggles)) {
			for (const tk of EVENT_TOGGLE_KINDS) {
				if (typeof out.eventToggles[tk] === "boolean") toggles[tk] = out.eventToggles[tk];
			}
		}
		out.eventToggles = toggles;
		out.routingRules = asArray(out.routingRules).filter((r) => r && typeof r === "object" && !Array.isArray(r)).map((r) => ({
			id: typeof r.id === "string" && r.id ? r.id : uid(),
			name: typeof r.name === "string" ? r.name : "",
			enabled: r.enabled !== false,
			cwdPattern: typeof r.cwdPattern === "string" ? r.cwdPattern : "",
			keyword: typeof r.keyword === "string" ? r.keyword : "",
			events: asArray(r.events),
			action: ROUTING_ACTIONS.includes(r.action) ? r.action : "allow",
			webhookIds: asArray(r.webhookIds)
		}));
		if (patch && typeof patch === "object") {
			if (!(patch.subagentFilterMode === "all" || patch.subagentFilterMode === "done-only" || patch.subagentFilterMode === "none")
				&& typeof patch.skipSubagents === "boolean") {
				out.skipSubagents = patch.skipSubagents;
				out.subagentFilterMode = patch.skipSubagents ? "all" : "none";
			}
			if (!(patch.doneNotifyMode === "off" || patch.doneNotifyMode === "hidden" || patch.doneNotifyMode === "always")
				&& typeof patch.doneHiddenOnly === "boolean") {
				out.doneHiddenOnly = patch.doneHiddenOnly;
				out.doneNotifyMode = patch.doneHiddenOnly ? "hidden" : "always";
			}
		}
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
			var qh = (cfg.quietHours && typeof cfg.quietHours === "object" && !Array.isArray(cfg.quietHours))
				? cfg.quietHours
				: DEFAULT_CONFIG.quietHours;
			// snoozeUntil 不归设置页管：保存时沿用 localStorage 里现有值（SSE/snooze 接口写入）。
			var storedSnooze = 0;
			try {
				var storedRaw = JSON.parse(globalScope.localStorage.getItem(STORAGE_KEY) || "{}");
				if (storedRaw && typeof storedRaw.snoozeUntil === "number" && storedRaw.snoozeUntil >= 0) storedSnooze = Math.floor(storedRaw.snoozeUntil);
			} catch (e) { /* 无历史值 */ }
			var clean = {
				snoozeUntil: storedSnooze,
				enabled: cfg.enabled, toast: cfg.toast, sound: cfg.sound,
				volume: cfg.volume, autoFocus: cfg.autoFocus,
				attentionHiddenOnly: cfg.attentionHiddenOnly, doneHiddenOnly: cfg.doneHiddenOnly,
				doneNotifyMode: cfg.doneNotifyMode,
				currentQuiet: cfg.currentQuiet, minIntervalMs: cfg.minIntervalMs,
				minTurnDurationMs: clampMs(cfg.minTurnDurationMs),
				reAlertMs: cfg.reAlertMs, blinkFallback: cfg.blinkFallback,
				language: cfg.language, quietHours: {
					enabled: !!qh.enabled,
					start: typeof qh.start === "string" && qh.start.trim() !== "" ? qh.start : "23:00",
					end: typeof qh.end === "string" && qh.end.trim() !== "" ? qh.end : "08:00"
				},
				scheduleBypassQuietHours: !!cfg.scheduleBypassQuietHours,
				skipSubagents: cfg.skipSubagents,
				subagentFilterMode: cfg.subagentFilterMode || (cfg.skipSubagents === false ? "none" : (cfg.skipSubagents === true ? "all" : "done-only")),
				skipImManagedWebhooks: cfg.skipImManagedWebhooks !== false,
				jobEvents: cfg.jobEvents,
				accountAlerts: cfg.accountAlerts !== false,
				workflowEvents: !!cfg.workflowEvents,
				workflowLog: !!cfg.workflowLog,
				hostNotify: !!cfg.hostNotify,
				awayDigest: cfg.awayDigest !== false,
				allowPrivateWebhookUrls: !!cfg.allowPrivateWebhookUrls,
				agentNotifyTool: cfg.agentNotifyTool !== false,
				watchdog: cfg.watchdog || defaultWatchdogConfig(),
				escalation: cfg.escalation || defaultEscalationConfig(),
				remoteApproval: cfg.remoteApproval || defaultRemoteApprovalConfig(),
				eventToggles: cfg.eventToggles || {},
				routingRules: asArray(cfg.routingRules),
				apiToken: (typeof cfg.apiToken === "string" && cfg.apiToken !== "") ? MASK : "",
				webhooks: webhooksPayload(cfg.webhooks).map(function (w) {
					return w && typeof w.secret === "string" && w.secret !== ""
						? { ...w, secret: MASK }
						: w;
				})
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
				_secretCleared: false,
				_hasSecret: Boolean(w && typeof w.secret === "string" && w.secret !== ""),
				events: asArray(w && w.events),
				enabled: !(w && w.enabled === false),
				includeLocation: Boolean(w && w.includeLocation === true),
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
				secret: r._secretCleared ? "" : (r._secretDirty ? (r.secret || "") : (typeof r.secret === "string" ? r.secret : "")),
				events: asArray(r.events),
				enabled: !(r.enabled === false),
				template: (typeof r.template === "string" && r.template.trim() !== "") ? r.template : templateOfPreset("concise", r.channel)
			};
			if (typeof r.chatId === "string" && r.chatId.trim() !== "") {
				payload.chatId = r.chatId.trim();
			}
			if (r.includeLocation === true) {
				payload.includeLocation = true;
			}
			return payload;
		});
	}

	// ---- 同源 fetch（含 JSON content-type 与错误细节）----
	function jsonFetch(url, init) {
		const headers = { ...(init?.headers), Accept: "application/json" };
		if (init?.body) headers["Content-Type"] = "application/json";
		const opts = { ...init, headers };
		return (globalScope?.fetch ? globalScope.fetch(url, opts) : fetch(url, opts))
			.then((res) => {
				if (!res || !res.ok) {
					const err = new Error("HTTP " + (res ? res.status : 0));
					err.status = res ? res.status : 0;
					err.statusText = res ? res.statusText : "";
					return res?.json ? res.json().then((d) => { err.detail = d; throw err; }, () => { throw err; }) : Promise.reject(err);
				}
				return res.json();
			});
	}

	// ---- 样式（幂等注入 + 引用计数清理；DSH v0.2.3+ 卸载/HMR 不再代删插件 <style>）----
	const STYLE_TAG_ID = "dsh-pharos-settings-style";
	const findStyleTag = (doc) => (typeof doc.getElementById === "function" && doc.getElementById(STYLE_TAG_ID)) ||
		(typeof doc.querySelector === "function" && doc.querySelector('style[data-plugin-css="pharos-settings-view"]'));
	const SETTINGS_CSS = [
		".pharos-settings{max-width:760px;display:flex;flex-direction:column;gap:14px;color:var(--dsw-alias-label-primary,var(--dsh-text-primary,#24292f));color-scheme:light dark}",
		// 对齐 ui-settings-models / dshmarket 的标题行（16px / 500 / 24）
		".pharos-settings .pharos-title{margin:0;font-size:16px;font-weight:500;line-height:24px;color:var(--dsw-alias-label-primary,var(--dsh-text-primary,#24292f))}",
		".pharos-settings .pharos-titleRow{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
		".pharos-settings .pharos-pkg{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,var(--dsh-text-muted,#8c959f))}",
		".pharos-settings .pharos-ver{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,var(--dsh-text-muted,#8c959f));border:1px solid var(--dsw-alias-border-l2,var(--dsh-border-subtle,#d8dee4));border-radius:999px;padding:0 7px}",
		".pharos-settings .pharos-h{display:block;font-size:13px;font-weight:600;line-height:20px;margin:6px 0 8px;color:var(--dsw-alias-label-secondary,var(--dsh-text-secondary,#57606a))}",
		".pharos-settings .pharos-field{display:flex;align-items:center;gap:8px;min-height:30px;font-size:13px;line-height:20px}",
		".pharos-settings .pharos-field input[type=text],.pharos-settings .pharos-field input[type=number],.pharos-settings .pharos-field input[type=time],.pharos-settings .pharos-field input[type=password],.pharos-settings .pharos-field select,.pharos-settings .pharos-field textarea{background:var(--dsw-alias-field-bg,var(--dsh-surface-input,#fff));color:var(--dsw-alias-label-primary,var(--dsh-text-primary,#24292f));border:1px solid var(--dsw-alias-border-l1,var(--dsh-border-default,#d0d7de));border-radius:6px;padding:4px 8px;font:inherit}",
		".pharos-settings .pharos-field input[type=range]{flex:0 0 140px}",
		// flex 子项长 option 的 select 不能把标签压成竖排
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
		".pharos-settings .pharos-template-block{display:flex;flex-direction:column;gap:8px;flex:1 1 auto;min-width:0}",
		".pharos-settings .pharos-radio-row{display:flex;gap:10px;flex:0 0 auto;align-items:center}",
		".pharos-settings .pharos-radio{display:inline-flex;align-items:center;gap:4px;cursor:pointer;white-space:nowrap}",
		".pharos-settings .pharos-radio input{margin:0}",
		".pharos-settings .pharos-tests button.pharos-btn-sm{background:transparent;color:var(--dsw-alias-label-primary,var(--dsh-text-primary,#24292f));border:1px solid var(--dsw-alias-border-l2,var(--dsh-border-subtle,#d8dee4))}",
		".pharos-settings .pharos-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}",
		".pharos-health-card{border:1px solid var(--dsw-alias-border-l2,var(--dsh-border-subtle,#d8dee4));border-radius:8px;padding:10px 12px;display:flex;flex-direction:column;gap:8px;color:var(--dsw-alias-label-primary,var(--dsh-text-primary,#24292f));font-size:12px;line-height:18px}",
		".pharos-health-card .pharos-health-head{display:flex;align-items:center;justify-content:space-between;gap:8px}",
		".pharos-health-card .pharos-health-title{font-size:13px;font-weight:600;color:var(--dsw-alias-label-secondary,var(--dsh-text-secondary,#57606a))}",
		".pharos-health-card .pharos-health-grid{display:flex;flex-wrap:wrap;gap:6px 12px}",
		".pharos-health-card .pharos-health-item{display:inline-flex;align-items:center;gap:6px;padding:2px 8px;border-radius:999px;background:var(--dsw-alias-field-bg,var(--dsh-surface-subtle,rgba(127,127,127,.08)));border:1px solid var(--dsw-alias-border-l2,var(--dsh-border-subtle,#d8dee4))}",
		".pharos-health-card .pharos-health-k{color:var(--dsw-alias-label-tertiary,var(--dsh-text-muted,#8c959f))}",
		".pharos-health-card .pharos-health-v{font-weight:500;color:var(--dsw-alias-label-primary,var(--dsh-text-primary,#24292f))}",
		".pharos-health-card button.pharos-health-refresh{background:transparent;color:var(--dsw-alias-label-primary,var(--dsh-text-primary,#24292f));border:1px solid var(--dsw-alias-border-l2,var(--dsh-border-subtle,#d8dee4));border-radius:6px;padding:2px 8px;font-size:12px;cursor:pointer}",
		".pharos-settings[data-pharos-theme=\"dark\"]{color:var(--dsw-alias-label-primary,var(--dsh-text-primary,#e3e8ef))}",
		".pharos-settings[data-pharos-theme=\"dark\"] .pharos-card,.pharos-health-card[data-pharos-theme=\"dark\"]{border-color:var(--dsw-alias-border-l2,var(--dsh-border-subtle,#303846))}",
		".pharos-settings[data-pharos-theme=\"dark\"] .pharos-field input[type=text],.pharos-settings[data-pharos-theme=\"dark\"] .pharos-field input[type=number],.pharos-settings[data-pharos-theme=\"dark\"] .pharos-field input[type=time],.pharos-settings[data-pharos-theme=\"dark\"] .pharos-field input[type=password],.pharos-settings[data-pharos-theme=\"dark\"] .pharos-field select,.pharos-settings[data-pharos-theme=\"dark\"] .pharos-field textarea{background:var(--dsw-alias-field-bg,var(--dsh-surface-input,#1e2530));color:var(--dsw-alias-label-primary,var(--dsh-text-primary,#e3e8ef));border-color:var(--dsw-alias-border-l1,var(--dsh-border-default,#38404e))}",
		".pharos-settings[data-pharos-theme=\"dark\"] .pharos-field select option{background:var(--dsw-alias-field-bg,var(--dsh-surface-input,#1e2530));color:var(--dsw-alias-label-primary,var(--dsh-text-primary,#e3e8ef))}",
		".pharos-settings[data-pharos-theme=\"dark\"] pre.pharos-debug{background:var(--dsw-alias-field-bg,var(--dsh-surface-subtle,#171c26));border-color:var(--dsw-alias-border-l1,var(--dsh-border-default,#333c4a));color:var(--dsw-alias-label-secondary,var(--dsh-text-secondary,#cdd3db))}",
		".pharos-health-card[data-pharos-theme=\"dark\"]{color:var(--dsw-alias-label-primary,var(--dsh-text-primary,#e3e8ef))}",
		".pharos-health-card[data-pharos-theme=\"dark\"] .pharos-health-item{background:var(--dsw-alias-field-bg,var(--dsh-surface-subtle,#1e2530));border-color:var(--dsw-alias-border-l2,var(--dsh-border-subtle,#303846))}",
		".pharos-tabs{display:flex;flex-wrap:wrap;gap:6px;align-items:center}",
		".pharos-tab{border:1px solid var(--dsw-alias-border-l2,var(--dsh-border-subtle,#d8dee4));background:transparent;color:var(--dsw-alias-label-secondary,var(--dsh-text-secondary,#57606a));border-radius:999px;padding:3px 10px;font-size:12px;cursor:pointer}",
		".pharos-tab.active{background:var(--dsw-alias-brand-primary,var(--dsh-accent,#0969da));border-color:var(--dsw-alias-brand-primary,var(--dsh-accent,#0969da));color:#fff}",
		".pharos-ms-hint{font-size:12px;color:var(--dsw-alias-label-tertiary,var(--dsh-text-muted,#8c959f));margin-left:4px}",
		".pharos-stack{display:flex;flex-direction:column;gap:8px}",
		".pharos-preview{margin:0;padding:6px 8px;border:1px solid var(--dsw-alias-border-l1,var(--dsh-border-default,#d0d7de));border-radius:6px;background:var(--dsw-alias-field-bg,var(--dsh-surface-subtle,#f6f8fa));font-size:12px;line-height:17px;white-space:pre-wrap;word-break:break-word;max-height:140px;overflow:auto}",
		".pharos-fail-list{display:flex;flex-direction:column;gap:6px;border:1px solid var(--dsw-alias-border-l2,var(--dsh-border-subtle,#d8dee4));border-radius:6px;padding:8px;font-size:12px}",
		".pharos-settings[data-pharos-theme=\"dark\"] .pharos-preview{background:var(--dsw-alias-field-bg,var(--dsh-surface-subtle,#171c26));border-color:var(--dsw-alias-border-l1,var(--dsh-border-default,#333c4a));color:var(--dsw-alias-label-secondary,var(--dsh-text-secondary,#cdd3db))}",
		".pharos-warn-inline{margin:0;font-size:12px;color:#9a6700;background:#fff8c5;border:1px solid #d4a72c;border-radius:6px;padding:4px 8px}",
		".pharos-inbox-item{padding:4px 6px;border-left:3px solid transparent;border-radius:4px}",
		".pharos-inbox-item.sev-error{border-left-color:#cf222e;background:rgba(207,34,46,.05)}",
		".pharos-inbox-item.sev-warn{border-left-color:#bf8700;background:rgba(191,135,0,.06)}",
		".pharos-settings[data-pharos-theme=\"dark\"] .pharos-warn-inline{color:#f0c674;background:rgba(210,153,34,.15);border-color:#9e6a03}",
		".pharos-settings[data-pharos-theme=\"dark\"] .pharos-inbox-item.sev-error{border-left-color:#f85149;background:rgba(248,81,73,.08)}",
		".pharos-settings[data-pharos-theme=\"dark\"] .pharos-inbox-item.sev-warn{border-left-color:#d29922;background:rgba(210,153,34,.08)}",
		".pharos-settings[data-pharos-theme=\"dark\"] .pharos-tab{border-color:var(--dsw-alias-border-l2,var(--dsh-border-subtle,#303846));color:var(--dsw-alias-label-secondary,var(--dsh-text-secondary,#adbac7))}",
		"@media (prefers-color-scheme:dark){.pharos-settings .pharos-field input[type=text],.pharos-settings .pharos-field input[type=number],.pharos-settings .pharos-field input[type=time],.pharos-settings .pharos-field input[type=password],.pharos-settings .pharos-field select,.pharos-settings .pharos-field textarea{background:var(--dsw-alias-field-bg,#1e2530);color:var(--dsw-alias-label-primary,#e3e8ef);border-color:var(--dsw-alias-border-l1,#38404e)}.pharos-settings .pharos-field select option{background:var(--dsw-alias-field-bg,#1e2530);color:var(--dsw-alias-label-primary,#e3e8ef)}.pharos-settings pre.pharos-debug{background:var(--dsw-alias-field-bg,#171c26);border-color:var(--dsw-alias-border-l1,#333c4a);color:var(--dsw-alias-label-secondary,#cdd3db)}}"
	].join("");
	let styleMountCount = 0;
	function ensureStyle() {
		styleMountCount++;
		let released = false;
		const doc = typeof document !== "undefined" ? document : globalScope?.document;
		try {
			if (doc?.head && !findStyleTag(doc)) {
				const tag = doc.createElement("style");
				tag.id = STYLE_TAG_ID;
				if (typeof tag.setAttribute === "function") {
					tag.setAttribute("data-plugin", "dsh-pharos");
					tag.setAttribute("data-plugin-css", "pharos-settings-view");
				}
				tag.textContent = SETTINGS_CSS;
				doc.head.appendChild(tag);
			}
		} catch { /* 样式失败不阻塞表单 */ }
		return () => {
			if (released) return;
			released = true;
			styleMountCount = Math.max(0, styleMountCount - 1);
			if (styleMountCount > 0) return;
			try {
				const d = typeof document !== "undefined" ? document : globalScope?.document;
				const tag = d && findStyleTag(d);
				if (tag) {
					if (tag.parentNode?.removeChild) tag.parentNode.removeChild(tag);
					else tag.remove?.();
				}
			} catch { /* 清理失败不影响卸载 */ }
		};
	}

	function readColorScheme(props) {
		try {
			return typeof props?.useTheme === "function"
				? props.useTheme((s) => s?.active?.colorScheme || null)
				: null;
		} catch { return null; }
	}

	// ---- 视图组件（React 函数组件；renderSlot 渲染，hooks 可用）----
	function parseCommaList(raw) {
		if (typeof raw !== "string") return [];
		const out = [];
		const seen = new Set();
		for (const part of raw.split(/[,，\n]/)) {
			const s = part.trim();
			if (!s || seen.has(s)) continue;
			seen.add(s);
			out.push(s);
			if (out.length >= 100) break;
		}
		return out;
	}
	function classifyRemoteBaseUrl(raw) {
		if (typeof raw !== "string" || raw.trim() === "") return "empty";
		let parsed;
		try { parsed = new URL(raw.trim()); } catch { return "invalid"; }
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "invalid";
		if (parsed.username !== "" || parsed.password !== "") return "invalid";
		return parsed.protocol === "https:" ? "https" : "http";
	}
	function classifyWebhookUrlRisk(rawUrl) {
		if (typeof rawUrl !== "string" || rawUrl.trim() === "") return "";
		let parsed;
		try { parsed = new URL(rawUrl.trim()); } catch { return ""; }
		const h = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
		if (!h) return "";
		if (h === "metadata.google.internal" || h === "metadata.goog" || h === "169.254.169.254" || h === "100.100.100.200") return "metadata";
		if (/^169\.254\./.test(h)) return "metadata";
		if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local")) return "private";
		if (h === "::1" || h === "0.0.0.0" || h === "::") return "private";
		if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h)) return "private";
		const m172 = /^172\.(\d{1,3})\./.exec(h);
		if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return "private";
		if (/^(fc|fd)[0-9a-f]{2}:/i.test(h) || /^fe80:/i.test(h)) return "private";
		return "";
	}
	function renderTemplatePreview(template, lang) {
		const isEn = lang === "en";
		const tpl = typeof template === "string" && template.trim() !== "" ? template : templateOfPreset("concise", "generic");
		const hasSummary = tpl.includes("{summary}");
		const hasDetail = /\{duration\}|\{tokens\}|\{cache\}|\{tps\}/.test(tpl);
		const hasTitle = tpl.includes("{title}") || tpl.includes("{sessionTitle}");
		const sampleTitle = isEn ? "Refactor auth" : "重构认证模块";
		const sampleSummary = isEn ? "12.3s · 1280 tok · cache 72% · 42.5 tok/s" : "12.3s · 1280 tok · 缓存 72% · 42.5 tok/s";
		let note = isEn
			? ("Task completed: \"" + sampleTitle + "\" (" + sampleSummary + ")")
			: ("任务已完成：「" + sampleTitle + "」（" + sampleSummary + "）");
		if (hasSummary || hasDetail) note = note.replace(/\s*[（(][^）)]*[）)]$/, "");
		if (hasTitle) note = isEn ? "Task completed" : "任务已完成";
		const now = new Date();
		const pad = (v) => String(v).padStart(2, "0");
		const localTime = now.getFullYear() + "-" + pad(now.getMonth() + 1) + "-" + pad(now.getDate()) + " "
			+ pad(now.getHours()) + ":" + pad(now.getMinutes()) + ":" + pad(now.getSeconds());
		const tokens = {
			"{title}": sampleTitle,
			"{sessionTitle}": sampleTitle,
			"{note}": note,
			"{kind}": "done",
			"{kindLabel}": isEn ? "Done" : "完成",
			"{sessionId}": "demo-session",
			"{tokens}": "1280",
			"{duration}": "12.3s",
			"{cache}": "72%",
			"{tps}": "42.5 tok/s",
			"{summary}": sampleSummary,
			"{cwd}": "/workspace/demo-app",
			"{branch}": "main",
			"{workspace}": "demo-app",
			"{time}": localTime,
			"{isoTime}": now.toISOString(),
			"{ts}": String(now.getTime())
		};
		return tpl.replace(/\{(?:title|sessionTitle|note|kind|kindLabel|sessionId|tokens|duration|cache|tps|summary|cwd|branch|workspace|time|isoTime|ts)\}/g, (m) => tokens[m]);
	}
	function sameConfigIgnoringSnooze(a, b) {
		try {
			return JSON.stringify(omitSnooze(mergeConfig(null, a))) === JSON.stringify(omitSnooze(mergeConfig(null, b)));
		} catch { return false; }
	}
	function formatHumanMs(ms, lang, zeroMode) {
		const isEn = lang === "en";
		if (typeof ms !== "number" || !isFinite(ms) || ms <= 0) {
			if (zeroMode === "immediate") return isEn ? "Immediate" : "立即";
			return isEn ? "Off" : "已关闭";
		}
		if (ms < 1000) return Math.round(ms) + "ms";
		const totalSec = Math.round(ms / 1000);
		if (totalSec < 60) return totalSec + (isEn ? "s" : " 秒");
		const totalMin = Math.floor(totalSec / 60);
		const secRem = totalSec % 60;
		if (totalMin < 60) {
			return secRem > 0
				? (totalMin + (isEn ? "m " : " 分 ") + secRem + (isEn ? "s" : " 秒"))
				: (totalMin + (isEn ? "m" : " 分钟"));
		}
		const hrs = Math.floor(totalMin / 60);
		const minRem = totalMin % 60;
		return minRem > 0
			? (hrs + (isEn ? "h " : " 小时 ") + minRem + (isEn ? "m" : " 分"))
			: (hrs + (isEn ? "h" : " 小时"));
	}
	function localizedReason(reason, lang) {
		const map = {
			"quiet-hours": "reasonQuietHours",
			"snooze": "reasonSnooze",
			"event-disabled": "reasonEventDisabled",
			"routing": "reasonRouting",
			"subagent": "reasonSubagent",
			"disabled": "reasonDisabled",
			"session-muted": "reasonSessionMuted",
			"no-channel": "reasonNoChannel",
			"delivery-failed": "reasonDeliveryFailed"
		};
		const key = map[reason];
		return key ? t(lang, key) : String(reason || "");
	}
	function isQuietWindowActiveNow(qh) {
		if (!qh || !qh.enabled || !qh.start || !qh.end) return false;
		const parse = (v) => {
			if (typeof v !== "string") return null;
			const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(v.trim());
			return m ? Number(m[1]) * 60 + Number(m[2]) : null;
		};
		const st = parse(qh.start);
		const en = parse(qh.end);
		if (st === null || en === null || st === en) return false;
		const now = new Date();
		const cur = now.getHours() * 60 + now.getMinutes();
		return st < en ? (cur >= st && cur < en) : (cur >= st || cur < en);
	}
	function PharosSettingsView(props) {
		const React = getReact();
		const { useState, useEffect } = React;
		const useRef = React.useRef || ((init) => ({ current: init }));
		const colorScheme = readColorScheme(props);

		// ⚠️ useState 调用顺序不可增删改（smoke.mjs 按下标注入 mock 状态）
		const [cfg, setCfg] = useState(readLocalConfig() || defaultConfig());
		const [webhooks, setWebhooks] = useState([]);
		const [hostState, setHostState] = useState("loading"); // loading | ok | offline
		const [notice, setNotice] = useState({ text: "", kind: "" });
		const [saving, setSaving] = useState(false);
		const [debugLines, setDebugLines] = useState([]);
		const [tokenMode, setTokenMode] = useState("keep"); // keep | set | clear
		const [tokenDraft, setTokenDraft] = useState("");
		const [webhookFailures, setWebhookFailures] = useState([]);
		const [resetUndo, setResetUndo] = useState(null);
		const [notifPerm, setNotifPerm] = useState(() => {
			try {
				if (typeof globalScope?.Notification?.permission === "string") return globalScope.Notification.permission;
			} catch { /* ignore */ }
			return "unknown";
		});
		const [nativeCapable, setNativeCapable] = useState(false);
		const [hostNotifySupported, setHostNotifySupported] = useState(false);
		const [hostPlatform, setHostPlatform] = useState("");
		const [inboxItems, setInboxItems] = useState([]);
		const [inboxUnread, setInboxUnread] = useState(0);
		const isWindowsPlatform = (() => {
			if (nativeCapable) return true;
			try {
				const nav = globalScope?.navigator || (typeof navigator !== "undefined" ? navigator : null);
				return /win/i.test(String(nav?.platform || nav?.userAgent || ""));
			} catch { return false; }
		})();
		// UI 意图标记（防内容全等判定把刚点「自定义」的行弹回预设），不落盘
		const [customRows, setCustomRows] = useState({});
		var [customDraft, setCustomDraft] = useState({});
		const [stats, setStats] = useState(null);
		const [configLoadError, setConfigLoadError] = useState(null);
		const [inboxState, setInboxState] = useState("loading"); // loading | ok | error
		const [inboxBusy, setInboxBusy] = useState(false);
		const [inboxTotal, setInboxTotal] = useState(0);
		const [inboxHasMore, setInboxHasMore] = useState(false);
		const inboxLoadedRef = useRef(0);
		const inboxReqSeqRef = useRef(0);
		const inboxStateRef = useRef(inboxState);
		inboxStateRef.current = inboxState;
		const inboxBusyRef = useRef(inboxBusy);
		inboxBusyRef.current = inboxBusy;
		const hostStateRef = useRef(hostState);
		hostStateRef.current = hostState;

		const INBOX_PAGE_SIZE = 20;
		const NON_NAV_INBOX_SIDS = { digest: 1, account: 1, agents: 1, unknown: 1, job: 1, workflow: 1, console: 1, settings: 1 };
		const pad2 = (n) => String(n).padStart(2, "0");
		const formatInboxTime = (ts) => {
			if (typeof ts !== "number" || !isFinite(ts)) return "";
			const d = new Date(ts);
			return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
		};
		const inboxKindLabel = (kind, l) => {
			const raw = String(kind || "");
			if (!raw) return "";
			const dict = STR[l] || STR.zh;
			const key = "ev_" + raw.replace(/-/g, "_");
			return Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : raw;
		};
		const isNavigableInboxSession = (sid) =>
			typeof sid === "string" && sid !== "" && !Object.prototype.hasOwnProperty.call(NON_NAV_INBOX_SIDS, sid);
		const listenDocEvent = (eventName, handler) => {
			try { globalScope?.document?.addEventListener?.(eventName, handler); } catch { /* ignore */ }
			return () => {
				try { globalScope?.document?.removeEventListener?.(eventName, handler); } catch { /* ignore */ }
			};
		};

		function debugLog(line) {
			// 必须用本地时间（toISOString() 为 UTC，会差一个时区）
			const now = new Date();
			const ts = `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`;
			setDebugLines((prev) => {
				const next = prev.concat(`[${ts}] ${line}`);
				return next.length > DEBUG_CAP ? next.slice(next.length - DEBUG_CAP) : next;
			});
		}
		function traceError(where, err) {
			let msg = err?.message ? err.message : String(err);
			if (err?.detail && typeof err.detail === "object") msg += " " + JSON.stringify(err.detail);
			debugLog(`${where} 失败 → ${msg}`);
		}

		const fetchWebhookFailures = (checkAlive) => {
			if (!globalScope?.fetch) return Promise.resolve();
			return jsonFetch(pharosApiUrl("webhooks/failures")).then((data) => {
				if (checkAlive && !checkAlive()) return;
				setWebhookFailures(asArray(data?.failures));
			}, () => { /* 失败端点可选 */ });
		};

		const fetchInbox = (checkAlive, opts = {}) => {
			if (!globalScope?.fetch) {
				setInboxState("error");
				return Promise.resolve();
			}
			const append = opts.append === true;
			const silent = opts.silent === true;
			const seq = (inboxReqSeqRef.current = (inboxReqSeqRef.current || 0) + 1);
			const offset = typeof opts.offset === "number" && opts.offset >= 0 ? Math.floor(opts.offset) : 0;
			const baseLimit = inboxLoadedRef.current > INBOX_PAGE_SIZE ? Math.min(inboxLoadedRef.current, 100) : INBOX_PAGE_SIZE;
			const limit = typeof opts.limit === "number" && opts.limit > 0 ? Math.floor(opts.limit) : baseLimit;
			if (append) setInboxBusy(true);
			else if (!silent) setInboxState("loading");
			const qs = [`limit=${encodeURIComponent(String(limit))}`, `offset=${encodeURIComponent(String(offset))}`];
			const effUnread = opts.unreadOnly !== undefined ? !!opts.unreadOnly : !!inboxFilterRef.current.unreadOnly;
			const effKind = opts.kind !== undefined ? String(opts.kind || "") : String(inboxFilterRef.current.kind || "");
			const effQ = opts.q !== undefined ? String(opts.q || "").trim() : String(inboxFilterRef.current.q || "").trim();
			if (effUnread) qs.push("unreadOnly=1");
			if (effKind) qs.push(`kind=${encodeURIComponent(effKind)}`);
			if (effQ) qs.push(`q=${encodeURIComponent(effQ)}`);
			const url = `${pharosApiUrl("inbox")}?${qs.join("&")}`;
			return jsonFetch(url).then((data) => {
				if (checkAlive && !checkAlive()) return;
				if (seq !== inboxReqSeqRef.current) {
					if (append) setInboxBusy(false);
					return;
				}
				const incoming = asArray(data?.items);
				if (append) {
					setInboxItems((prev) => {
						const seen = new Set();
						const out = prev.slice();
						for (const x of out) if (x?.id) seen.add(x.id);
						for (const it of incoming) {
							if (!it?.id || !seen.has(it.id)) {
								if (it?.id) seen.add(it.id);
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
				setInboxUnread(typeof data?.unreadCount === "number" ? data.unreadCount : 0);
				setInboxTotal(typeof data?.total === "number" ? data.total : incoming.length);
				setInboxHasMore(typeof data?.hasMore === "boolean" ? data.hasMore : false);
				setInboxState("ok");
			}, (err) => {
				if (checkAlive && !checkAlive()) return;
				if (seq !== inboxReqSeqRef.current) {
					if (append) setInboxBusy(false);
					return;
				}
				traceError("GET inbox", err);
				if (append) {
					setInboxBusy(false);
					setNotice({ key: "noticeInboxActionFailed", vars: { error: err?.message ? err.message : String(err) }, kind: "err" });
				} else if (!silent || inboxStateRef.current !== "ok") {
					setInboxState("error");
				}
			});
		};

		const runInboxAction = (label, url, init, onSuccess) => {
			if (inboxBusy || !globalScope?.fetch) return;
			setInboxBusy(true);
			jsonFetch(url, init).then((res) => {
				setInboxBusy(false);
				return onSuccess(res);
			}, (err) => {
				setInboxBusy(false);
				traceError(label, err);
				setNotice({ key: "noticeInboxActionFailed", vars: { error: err?.message ? err.message : String(err) }, kind: "err" });
			});
		};
		const markInboxRead = (ids) => runInboxAction(
			"POST inbox/read",
			pharosApiUrl("inbox/read"),
			{ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: ids === undefined ? "all" : ids }) },
			() => fetchInbox(null, { silent: true })
		);
		const clearInbox = () => runInboxAction(
			"DELETE inbox",
			pharosApiUrl("inbox"),
			{ method: "DELETE" },
			() => {
				inboxReqSeqRef.current = (inboxReqSeqRef.current || 0) + 1;
				inboxLoadedRef.current = 0;
				setInboxItems([]);
				setInboxUnread(0);
				setInboxTotal(0);
				setInboxHasMore(false);
				setInboxState("ok");
			}
		);
		const runInboxDigest = () => runInboxAction(
			"POST inbox/digest",
			pharosApiUrl("inbox/digest"),
			{ method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
			(res) => {
				const count = typeof res?.count === "number" ? res.count : 0;
				if (res?.delivered === false && count > 0) {
					setNotice({ key: "noticeDigestSuppressed", vars: { reason: String(res.reason || "suppressed") }, kind: "err" });
				} else if (count > 0) {
					setNotice({ key: "noticeDigestSent", vars: { n: count }, kind: "ok" });
				} else {
					setNotice({ key: "noticeDigestEmpty", kind: "ok" });
				}
				return fetchInbox(null, { silent: true });
			}
		);

		// ---- 初载：GET /config（host 权威）→ 失败回退 localStorage 偏好层 ----
		useEffect(() => {
			let alive = true;
			const configUrl = pharosApiUrl("config");
			debugLog(`载入 ${configUrl} …`);
			jsonFetch(configUrl)
				.then((server) => {
					if (!alive) return;
					if (server?.desktopNativeNotifications === true) setNativeCapable(true);
					if (server?.hostNotifySupported === true) setHostNotifySupported(true);
					if (typeof server?.hostPlatform === "string") setHostPlatform(server.hostPlatform);
					setConfigLoadError(server?.configLoadError ? server.configLoadError : null);
					const merged = mergeConfig(null, server);
					saveBox.lastServerCfg = server;
					setCfg(merged);
					setWebhooks((prev) => draftRows(merged.webhooks, prev));
					setHostState("ok");
					debugLog(`host 在线：config 载入（apiToken=${merged.apiToken ? MASK : "(空)"}）`);
					if (!server?.configLoadError && hasLegacyTemplate(server?.webhooks)) {
						debugLog("检测到旧预设模板 → 自动升级并回写");
						scheduleSave();
					}
					fetchWebhookFailures(() => alive);
					fetchInbox(() => alive);
					return globalScope?.fetch
						? jsonFetch(pharosApiUrl("webhooks")).then((list) => {
							if (alive && saveBox.editSeq === 0) setWebhooks((prev) => draftRows(list, prev));
						}, () => { /* 独立端点可选 */ })
						: undefined;
				}, (err) => {
					if (!alive) return;
					traceError(`GET ${configUrl}`, err);
					setCfg(readLocalConfig() || defaultConfig());
					setWebhooks([]);
					setHostState("offline");
					setInboxState("error");
					setNotice({ key: "noticeHostOffline", kind: "err" });
					debugLog("host 离线 → 回退 localStorage 配置");
				})
				.catch(() => { /* 各分支已自行消费失败 */ });
			return () => { alive = false; };
		}, []);

		// ---- #98：收件箱实时刷新（300ms 防抖 + 静默刷新）----
		useEffect(() => {
			let alive = true;
			let timer = null;
			let deferCount = 0;
			const scheduleRefresh = () => {
				if (timer) clearTimeout(timer);
				timer = setTimeout(() => {
					timer = null;
					if (!alive || hostStateRef.current !== "ok") return;
					if (inboxBusyRef.current && deferCount < 10) {
						deferCount += 1;
						scheduleRefresh();
						return;
					}
					deferCount = 0;
					fetchInbox(() => alive, { silent: true });
				}, 300);
			};
			const unlisten = listenDocEvent("pharos:inbox-update", () => {
				if (!alive || hostStateRef.current !== "ok") return;
				deferCount = 0;
				scheduleRefresh();
			});
			return () => {
				alive = false;
				if (timer) clearTimeout(timer);
				unlisten();
			};
		}, []);

		// ---- #115：跨标签页/外部配置更新同步（仅在无本地未保存编辑时回填，不覆盖用户正在输入）----
		useEffect(() => {
			return listenDocEvent("pharos:config-update", (ev) => {
				const next = ev?.detail;
				if (!next || typeof next !== "object" || Array.isArray(next)) return;
				if (saveBox.resetPutInFlight || saveBox.undoInFlight) return;
				const baseCfg = saveBox.lastServerCfg || saveBox.latest?.cfg;
				if (baseCfg && sameConfigIgnoringSnooze(next, baseCfg)) {
					saveBox.lastServerCfg = next;
					if (typeof next.snoozeUntil === "number") {
						setCfg((prev) => (prev.snoozeUntil === next.snoozeUntil ? prev : { ...prev, snoozeUntil: next.snoozeUntil }));
					}
					return;
				}
				if (saveBox.dirty) {
					setRemoteConfigConflict(next);
					return;
				}
				saveBox.lastServerCfg = next;
				setRemoteConfigConflict(null);
				setCfg((prev) => mergeConfig(prev, next));
				if (Array.isArray(next.webhooks)) {
					setWebhooks((prev) => draftRows(next.webhooks, prev).map((row) => {
						if (saveBox.focusedSecretKey !== null && row._key === saveBox.focusedSecretKey) {
							const cur = prev.find((p) => p._key === row._key);
							if (cur && cur._secretDirty) {
								return { ...row, secret: cur.secret, _secretDirty: true, _secretCleared: !!cur._secretCleared, _hasSecret: !!cur._hasSecret };
							}
						}
						return row;
					}));
				}
			});
		}, []);

		// ---- #118：会话级 watch / mute 覆盖订阅 ----
		useEffect(() => {
			return listenDocEvent("pharos:session-overrides-update", (ev) => {
				if (ev?.detail && typeof ev.detail === "object" && !Array.isArray(ev.detail)) {
					setSessionOverridesMap(ev.detail);
				}
			});
		}, []);

		// ---- M2：当轮统计订阅 ----
		useEffect(() => {
			const applyStats = (next) => { if (next && typeof next === "object") setStats(next); };
			try {
				const api = globalScope?.__dshPharos;
				if (typeof api?.stats === "function") applyStats(api.stats());
			} catch { /* ignore */ }
			return listenDocEvent("pharos:stats", (ev) => { if (ev?.detail) applyStats(ev.detail); });
		}, []);

		function patchConfig(patch) {
			setCfg((prev) => mergeConfig(prev, patch));
			scheduleSave();
		}
		function updateRow(key, partial) {
			setWebhooks((rows) => rows.map((r) => {
				if (r._key !== key) return r;
				const next = { ...r, ...partial };
				const hadSecret = Boolean(r._hasSecret || (!r._secretDirty && typeof r.secret === "string" && r.secret !== ""));
				if (partial._secretCleared === true) {
					next.secret = "";
					next._secretDirty = true;
					next._secretCleared = true;
					next._hasSecret = hadSecret;
				} else if (Object.prototype.hasOwnProperty.call(partial, "secret")) {
					if (String(partial.secret || "") === "") {
						next.secret = hadSecret ? MASK : "";
						next._secretDirty = false;
						next._secretCleared = false;
						next._hasSecret = hadSecret;
					} else {
						next._secretDirty = true;
						next._secretCleared = false;
						next._hasSecret = hadSecret;
					}
				}
				return next;
			}));
			scheduleSave();
		}
		function pruneDeletedWebhookFromRules(rulesInput, removedId) {
			const rules = asArray(rulesInput);
			let changed = false;
			let disabledCount = 0;
			const nextRules = rules.map((r) => {
				const ids = asArray(r.webhookIds);
				if (!ids.includes(removedId)) return r;
				changed = true;
				const kept = ids.filter((id) => id !== removedId);
				if (kept.length === 0 && (r.action === "allow" || r.action === "webhooks-only") && r.enabled !== false) {
					disabledCount += 1;
					return { ...r, webhookIds: [], enabled: false };
				}
				return { ...r, webhookIds: kept };
			});
			return { rules: nextRules, changed, disabledCount };
		}
		function removeRow(key) {
			const target = (saveBox.latest?.webhooks || webhooks).find((r) => r._key === key);
			const removedId = target && typeof target.id === "string" ? target.id : "";
			setWebhooks((rows) => {
				debugLog("删除 webhook 行");
				return rows.filter((r) => r._key !== key);
			});
			if (removedId) {
				const preview = pruneDeletedWebhookFromRules((saveBox.latest?.cfg || cfg).routingRules, removedId);
				if (preview.changed) {
					setCfg((prev) => {
						const res = pruneDeletedWebhookFromRules(prev.routingRules, removedId);
						return res.changed ? mergeConfig(prev, { routingRules: res.rules }) : prev;
					});
				}
				if (preview.disabledCount > 0) setNotice({ key: "noticeRuleDisabledOrphan", vars: { n: preview.disabledCount }, kind: "err" });
			}
			scheduleSave();
		}
		function addRow() {
			setWebhooks((rows) => {
				debugLog("新增 webhook 行");
				const id = uid();
				return rows.concat([{
					_key: id, id, name: "", channel: "generic", url: "",
					secret: "", _secretDirty: false, _secretCleared: false, _hasSecret: false, events: [], enabled: true, includeLocation: false,
					template: DEFAULT_TEMPLATE
				}]);
			});
			scheduleSave();
		}

		// mode="set" 且 draft 为空时保持原 token（不静默清空）
		const tokenValueOf = (cfgV, mode, draft) => {
			if (mode === "clear") return "";
			if (mode === "set") return draft !== "" ? draft : (cfgV.apiToken || "");
			return cfgV.apiToken || "";
		};
		const payloadOf = (cfgV, rows, mode, draft) => omitSnooze(mergeConfig(cfgV, {
			apiToken: tokenValueOf(cfgV, mode, draft),
			webhooks: webhooksPayload(rows)
		}));

		// 显式 dirty 标记防回填死循环；saveBox.latest 避免 800ms 定时器捕获旧闭包
		const [saveBox] = useState(() => ({
			timer: null, dirty: false, unmounted: false, latest: null,
			editSeq: 0, saveSeq: 0, pendingResetUndo: false, inReset: false,
			resetPutInFlight: false, resetPutSeq: 0, resetPutUncertain: false, resetUndoId: "", undoInFlight: false, undoSeq: 0,
			tokenDraftFocused: false, focusedSecretKey: null, lastServerCfg: null
		}));
		saveBox.latest = { cfg, webhooks, tokenMode, tokenDraft, hostState };
		// PR2 新增 state 一律放在 saveBox 之后，避免破坏现有 useState 下标不变量（state[24] = saveBox）
		const [activeTab, setActiveTab] = useState("all");
		const [inboxUnreadOnly, setInboxUnreadOnly] = useState(false);
		const [inboxKind, setInboxKind] = useState("");
		const [inboxQuery, setInboxQuery] = useState("");
		const [snoozeBusy, setSnoozeBusy] = useState(false);
		const [sessionOverridesMap, setSessionOverridesMap] = useState(() => {
			try { return currentConfigApi()?.sessionOverrides?.() || {}; } catch { return {}; }
		});
		const [remoteConfigConflict, setRemoteConfigConflict] = useState(null);
		const [, setQuietTick] = useState(0);
		const [whTestState, setWhTestState] = useState({});
		const [whFailuresOpen, setWhFailuresOpen] = useState(false);
		const [whFailuresBusy, setWhFailuresBusy] = useState(false);
		const [raBlockedDraft, setRaBlockedDraft] = useState(null);
		const [raTgUsersDraft, setRaTgUsersDraft] = useState(null);
		const [raBaseUrlDraft, setRaBaseUrlDraft] = useState(null);
		useEffect(() => {
			const snoozeActive = typeof cfg.snoozeUntil === "number" && cfg.snoozeUntil > Date.now();
			if (!snoozeActive && cfg.quietHours?.enabled !== true) return;
			const timer = setInterval(() => setQuietTick((n) => n + 1), 30000);
			if (timer && typeof timer.unref === "function") timer.unref();
			return () => clearInterval(timer);
		}, [cfg.snoozeUntil, cfg.quietHours?.enabled, cfg.quietHours?.start, cfg.quietHours?.end]);
		const inboxFilterRef = useRef({ unreadOnly: false, kind: "", q: "" });
		inboxFilterRef.current = { unreadOnly: inboxUnreadOnly, kind: inboxKind, q: inboxQuery };

		const scheduleSave = () => {
			if (!saveBox.inReset) {
				saveBox.pendingResetUndo = false;
				saveBox.resetPutUncertain = false;
				saveBox.resetUndoId = "";
				if (resetUndo) setResetUndo(null);
			}
			saveBox.dirty = true;
			saveBox.editSeq += 1;
			if (saveBox.timer) clearTimeout(saveBox.timer);
			saveBox.timer = setTimeout(() => {
				saveBox.timer = null;
				if (!saveBox.dirty || saveBox.unmounted) return;
				if (saveBox.tokenDraftFocused || saveBox.focusedSecretKey !== null) return;
				saveBox.dirty = false;
				persist("auto");
			}, AUTO_SAVE_MS);
		};

		const persist = (trigger, extraPayload) => {
			const L = saveBox.latest;
			if (!L) return;
			// 初载未完成时表单还没渲染；保留 dirty 并重排计时器，避免改动被静默丢弃（#26）
			if (L.hostState === "loading") { saveBox.dirty = true; scheduleSave(); return; }
			const saveEditSeq = saveBox.editSeq;
			const saveSeq = ++saveBox.saveSeq;
			const payload = payloadOf(L.cfg, L.webhooks, L.tokenMode, L.tokenDraft);
			const markResetUndo = saveBox.pendingResetUndo === true;
			const resetUndoExtra = markResetUndo
				? { recordResetUndo: true, ...(saveBox.resetUndoId ? { resetUndoId: saveBox.resetUndoId } : {}) }
				: null;
			const mergedExtra = resetUndoExtra ? { ...(extraPayload || {}), ...resetUndoExtra } : extraPayload;
			const wirePayload = mergedExtra ? { ...payload, ...mergedExtra } : payload;
			setSaving(true);
			const saveLocal = (why, isError) => {
				const ok = writeLocalConfig(payload);
				debugLog(`${ok ? "已写入 localStorage" : "localStorage 写入失败"}（${why}）`);
				if (saveBox.unmounted) return;
				setSaving(false);
				if (isError) {
					setNotice({ key: ok ? "noticeServerSaveFallback" : "noticeSaveBothFailed", kind: "err" });
					return;
				}
				setNotice({ key: ok ? "noticeSavedLocal" : "noticeLocalSaveFailed", kind: ok ? "ok" : "err" });
			};
			if (L.hostState !== "ok") { saveLocal("host 离线分支", false); return; }
			const configUrl = pharosApiUrl("config");
			debugLog(`PUT ${configUrl} …`);
			const resetPutSeq = markResetUndo ? ++saveBox.resetPutSeq : 0;
			if (markResetUndo) saveBox.resetPutInFlight = true;
			jsonFetch(configUrl, { method: "PUT", body: JSON.stringify(wirePayload) })
				.then((resp) => {
					if (markResetUndo && saveBox.resetPutSeq === resetPutSeq) saveBox.resetPutInFlight = false;
					const stale = saveSeq !== saveBox.saveSeq || saveEditSeq !== saveBox.editSeq;
					if (markResetUndo && !stale) {
						saveBox.pendingResetUndo = false;
						saveBox.resetPutUncertain = false;
						saveBox.resetUndoId = "";
					}
					if (saveBox.unmounted) return;
					setConfigLoadError(null);
					if (!stale) {
						setRemoteConfigConflict(null);
						const merged = mergeConfig(L.cfg, resp);
						saveBox.lastServerCfg = resp;
						setCfg(merged);
						setWebhooks((prev) => draftRows(merged.webhooks, prev).map((row) => {
							if (saveBox.focusedSecretKey !== null && row._key === saveBox.focusedSecretKey) {
								const cur = prev.find((p) => p._key === row._key);
								if (cur && cur._secretDirty) {
									return { ...row, secret: cur.secret, _secretDirty: true, _secretCleared: !!cur._secretCleared, _hasSecret: !!cur._hasSecret };
								}
							}
							return row;
						}));
						writeLocalConfig(merged);
						if (!saveBox.tokenDraftFocused && !(L.tokenMode === "set" && L.tokenDraft === "")) {
							setTokenMode("keep");
							setTokenDraft("");
						}
						setSaving(false);
						const now = new Date();
						const hm = `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
						setNotice({ key: "noticeSavedAt", vars: { hm }, kind: "ok" });
						debugLog(`PUT ok → 配置已落盘（触发：${trigger}）`);
					} else if (saveSeq === saveBox.saveSeq && !saveBox.dirty) {
						setSaving(false);
					}
					if (globalScope?.fetch) {
						fetchWebhookFailures(() => !saveBox.unmounted);
					}
				}, (err) => {
					if (markResetUndo && saveBox.resetPutSeq === resetPutSeq) {
						saveBox.resetPutInFlight = false;
						const httpStatus = err && typeof err.status === "number" ? err.status : 0;
						saveBox.resetPutUncertain = !(httpStatus >= 400);
					}
					if (saveBox.unmounted) return;
					traceError(`PUT ${configUrl}`, err);
					if (saveSeq !== saveBox.saveSeq || saveEditSeq !== saveBox.editSeq) {
						if (saveSeq === saveBox.saveSeq && !saveBox.dirty) setSaving(false);
						return;
					}
					const errText = String(err?.message || err || "");
					if (errText.includes("409")) {
						setSaving(false);
						setNotice({ key: "noticeCorruptBlocked", kind: "err" });
						if (!configLoadError) setConfigLoadError({ error: errText });
						return;
					}
					// PUT 失败不能冒充绿色「已保存」（issue #26）
					saveLocal("PUT 失败退化", true);
				})
				.catch(() => { if (!saveBox.unmounted) setSaving(false); });
		};

		const onForceOverwriteCorrupt = () => {
			const confirmFn = typeof globalScope?.confirm === "function" ? globalScope.confirm : null;
			if (confirmFn && !confirmFn(tr("corruptOverwriteConfirm"))) return;
			persist("force-overwrite-corrupt", { forceOverwriteCorrupt: true });
		};

		useEffect(() => {
			const flushDirtyNow = () => {
				if (saveBox.timer) { clearTimeout(saveBox.timer); saveBox.timer = null; }
				if (!saveBox.dirty || !saveBox.latest || saveBox.latest.hostState === "loading") return;
				saveBox.dirty = false;
				const L = saveBox.latest;
				const payload = payloadOf(L.cfg, L.webhooks, L.tokenMode, L.tokenDraft);
				const markResetUndo = saveBox.pendingResetUndo === true;
				const resetUndoId = markResetUndo ? saveBox.resetUndoId : "";
				if (markResetUndo) {
					saveBox.pendingResetUndo = false;
					saveBox.resetUndoId = "";
				}
				const wirePayload = markResetUndo
					? { ...payload, recordResetUndo: true, ...(resetUndoId ? { resetUndoId } : {}) }
					: payload;
				writeLocalConfig(payload);
				if (L.hostState === "ok" && globalScope?.fetch) {
					try {
						Promise.resolve(globalScope.fetch(pharosApiUrl("config"), {
							method: "PUT",
							keepalive: true,
							headers: { Accept: "application/json", "Content-Type": "application/json" },
							body: JSON.stringify(wirePayload)
						})).catch(() => {});
					} catch { /* ignore unmount flush failure */ }
				}
			};
			try { globalScope?.addEventListener?.("pagehide", flushDirtyNow); } catch { /* ignore */ }
			return () => {
				saveBox.unmounted = true;
				try { globalScope?.removeEventListener?.("pagehide", flushDirtyNow); } catch { /* ignore */ }
				flushDirtyNow();
			};
		}, []);

		function onReset() {
			const confirmFn = globalScope?.confirm || (typeof confirm === "function" ? confirm : null);
			if (typeof confirmFn === "function" && !confirmFn(t(resolveLang(cfg), "resetConfirm", { n: webhooks.length }))) return;
			saveBox.pendingResetUndo = true;
			saveBox.resetPutUncertain = false;
			saveBox.resetUndoId = uid();
			saveBox.tokenDraftFocused = false;
			saveBox.focusedSecretKey = null;
			setResetUndo({ cfg: mergeConfig(null, cfg), webhooks: webhooks.slice() });
			setCfg(defaultConfig());
			setWebhooks([]);
			setTokenMode("keep");
			setTokenDraft("");
			setRaBlockedDraft(null);
			setRaTgUsersDraft(null); setRaBaseUrlDraft(null);
			setNotice({ key: "noticeResetDone", kind: "ok" });
			debugLog("已重置为默认配置（将自动保存）");
			saveBox.inReset = true;
			try { scheduleSave(); } finally { saveBox.inReset = false; }
		}

		const onUndoReset = () => {
			if (!resetUndo || saveBox.resetPutInFlight || saveBox.undoInFlight) return;
			if (saveBox.pendingResetUndo && !saveBox.resetPutUncertain) {
				if (saveBox.timer) { clearTimeout(saveBox.timer); saveBox.timer = null; }
				saveBox.dirty = false;
				saveBox.pendingResetUndo = false;
				saveBox.resetUndoId = "";
				saveBox.editSeq += 1;
				setCfg(resetUndo.cfg);
				setWebhooks(resetUndo.webhooks);
				writeLocalConfig({ ...resetUndo.cfg, webhooks: webhooksPayload(resetUndo.webhooks) });
				setTokenMode("keep");
				setTokenDraft("");
				setRaBlockedDraft(null);
				setRaTgUsersDraft(null); setRaBaseUrlDraft(null);
				setResetUndo(null);
				setSaving(false);
				setNotice({ key: "noticeUndoResetDone", kind: "ok" });
				debugLog("撤销重置 → 已取消待发送的重置");
				return;
			}
			if (saveBox.latest?.hostState === "ok" && globalScope?.fetch) {
				if (saveBox.timer) { clearTimeout(saveBox.timer); saveBox.timer = null; }
				saveBox.dirty = false;
				saveBox.pendingResetUndo = false;
				saveBox.resetPutUncertain = false;
				saveBox.resetUndoId = "";
				saveBox.editSeq += 1;
				const saveEditSeq = saveBox.editSeq;
				const saveSeq = ++saveBox.saveSeq;
				const undoSeq = ++saveBox.undoSeq;
				saveBox.undoInFlight = true;
				setSaving(true);
				jsonFetch(pharosApiUrl("config/undo-reset"), { method: "POST" })
					.then((resp) => {
						if (saveBox.undoSeq === undoSeq) saveBox.undoInFlight = false;
						if (saveBox.unmounted) return;
						if (saveSeq !== saveBox.saveSeq || saveEditSeq !== saveBox.editSeq) {
							if (saveSeq === saveBox.saveSeq && !saveBox.dirty) setSaving(false);
							return;
						}
						const merged = mergeConfig(null, resp);
						saveBox.lastServerCfg = resp;
						setCfg(merged);
						setWebhooks((prev) => draftRows(merged.webhooks, prev));
						writeLocalConfig(merged);
						setTokenMode("keep");
						setTokenDraft("");
						setRaBlockedDraft(null);
						setRaTgUsersDraft(null); setRaBaseUrlDraft(null);
						setResetUndo(null);
						setSaving(false);
						setNotice({ key: "noticeUndoResetDone", kind: "ok" });
						debugLog("撤销重置 → 服务端已恢复含密钥的完整配置");
					}, (err) => {
						if (saveBox.undoSeq === undoSeq) saveBox.undoInFlight = false;
						if (saveBox.unmounted) return;
						traceError("POST config/undo-reset", err);
						if (saveSeq !== saveBox.saveSeq || saveEditSeq !== saveBox.editSeq) {
							if (saveSeq === saveBox.saveSeq && !saveBox.dirty) setSaving(false);
							return;
						}
						setSaving(false);
						const status = err && typeof err.status === "number" ? err.status : 0;
						const errText = String(err?.message || err || "");
						if (status === 409 || errText.includes("409")) {
							setResetUndo(null);
							setNotice({ key: "noticeUndoResetExpired", kind: "err" });
							if (globalScope?.fetch) {
								jsonFetch(pharosApiUrl("config"), { method: "GET" }).then((latest) => {
									if (saveBox.unmounted || saveSeq !== saveBox.saveSeq || saveEditSeq !== saveBox.editSeq || saveBox.dirty) return;
									const synced = mergeConfig(null, latest);
									saveBox.lastServerCfg = latest;
									setCfg(synced);
									setWebhooks((prev) => draftRows(synced.webhooks, prev));
									writeLocalConfig(synced);
								}, () => {});
							}
							return;
						}
						setNotice({ key: "noticeUndoResetFailed", vars: { error: errText || "network error" }, kind: "err" });
					});
				return;
			}
			setCfg(resetUndo.cfg);
			setWebhooks(resetUndo.webhooks);
			setRaBlockedDraft(null);
			setRaTgUsersDraft(null); setRaBaseUrlDraft(null);
			setResetUndo(null);
			setNotice({ key: "noticeUndoReset", kind: "ok" });
			debugLog("撤销重置 → 恢复先前快照");
			scheduleSave();
		};

		const onRequestNotifPermission = () => {
			try {
				if (typeof globalScope?.Notification?.requestPermission !== "function") return;
				Promise.resolve(globalScope.Notification.requestPermission()).then((res) => {
					if (!saveBox.unmounted && typeof res === "string") setNotifPerm(res);
				}, () => {});
			} catch { /* ignore */ }
		};

		// ---- 测试按钮 ----
		function onTest(kind) {
			const api = currentConfigApi();
			debugLog("test(" + kind + ") …");
			if (typeof api?.test === "function") {
				try {
					const ret = api.test(kind);
					if (typeof ret?.then === "function") {
						debugLog(`configApi.test(${kind}) 已调用（等返回）`);
						ret.then(() => {}, (e) => traceError(`configApi.test(${kind})`, e));
					} else {
						debugLog(`configApi.test(${kind}) 已触发${ret ? "，实际 kind=" + ret : ""} → 看页面右下角页内提示（不走系统通知）`);
					}
				} catch (e) { traceError(`configApi.test(${kind})`, e); }
				return;
			}
			if (kind === "remote") {
				const triggerUrl = pharosApiUrl("trigger");
				debugLog(`configApi.test 不可用 → POST ${triggerUrl}`);
				jsonFetch(triggerUrl, {
					method: "POST",
					body: JSON.stringify({ title: "Pharos 测试", body: "来自设置页的远程测试", sessionId: "settings" })
				}).then(() => debugLog("remote 测试已推送"), (err) => traceError(`POST ${triggerUrl}`, err));
				return;
			}
			debugLog(`configApi.test 不可用，kind=${kind} 无法触发（浏览器半未挂载？尝试刷新 DSH 页面）`);
		}
		function onDebugRefresh() {
			const api = currentConfigApi();
			try {
				if (typeof api?.debug === "function") debugLog("configApi.debug() → " + JSON.stringify(api.debug()));
				else debugLog("configApi.debug 不可用，仅输出表单状态");
			} catch (e) { traceError("configApi.debug()", e); }
			debugLog(`hostState=${hostState} cfg.webhooks=${webhooks.length}`);
		}

		// ---- 渲染 ----
		const lang = resolveLang(cfg);
		const tr = (key) => t(lang, key);
		const evLabel = (ev) => tr("ev_" + ev.replace("-", "_"));
		const chLabel = (c) => tr("ch_" + c);
		const testLabel = (k) => tr("test_" + k.replace("-", "_"));
		const actLabel = (a) => tr("act_" + a.replace("-", "_"));
		function h(tag, props, ...children) {
			if (children.length === 0) return React.createElement(tag, props || null);
			return React.createElement(tag, props || null, children.length === 1 ? children[0] : children);
		}
		if (hostState === "loading") {
			return h("div", { className: "pharos-settings", "data-pharos-theme": colorScheme || undefined },
				h("h2", { className: "pharos-title" }, slotLabelOf(lang)),
				h("p", { className: "pharos-hint" }, tr("loadingConfig")));
		}
		const checkbox = (labelText, checked, onChange, extra) => h("label", extra || null,
			h("input", { type: "checkbox", checked: !!checked, onChange: (e) => onChange(e.target.checked) }),
			labelText);
		const field = (...children) => h("div", { className: "pharos-field" }, ...children);
		const textField = (labelText, value, onChange, placeholder, id) => {
			const fieldId = id || ("pharos-tf-" + String(labelText).replace(/[^a-zA-Z0-9_-]/g, ""));
			return field(
				h("label", { htmlFor: fieldId }, labelText),
				h("input", { id: fieldId, type: "text", value: value || "", onChange: (e) => onChange(e.target.value), placeholder: placeholder || "" }));
		};
		const numField = (id, labelText, step, value, onChange, dataField, msMode) => field(
			h("label", { htmlFor: id }, labelText),
			h("input", {
				id, type: "number", min: "0", step: String(step), value: String(value),
				...(dataField ? { "data-pharos-field": dataField } : {}),
				onChange: (e) => onChange(clampMs(e.target.value))
			}),
			msMode ? h("span", { className: "pharos-ms-hint", "data-pharos-ms-hint": dataField || id }, "(" + formatHumanMs(Number(value) || 0, lang, msMode === "immediate" ? "immediate" : "off") + ")") : null);
		const toggleItem = (arr, item) => (arr.includes(item) ? arr.filter((x) => x !== item) : arr.concat(item));
		const card = (title, ...children) => h("div", { className: "pharos-card" }, h("h3", { className: "pharos-h" }, title), ...children);

		const statusLabel = hostState === "ok" ? tr("hostOnline") : (hostState === "offline" ? tr("hostOffline") : tr("hostConnecting"));
		const statusClass = hostState === "ok" ? "ok" : (hostState === "offline" ? "offline" : "loading");

		const fmtDuration = (ms) => {
			if (typeof ms !== "number" || !isFinite(ms) || ms < 0) return null;
			const s = Math.round(ms / 1000);
			if (s < 60) return s + "s";
			const m = Math.floor(s / 60), r = s % 60;
			if (m < 60) return r > 0 ? m + "m " + r + "s" : m + "m";
			const hr = Math.floor(m / 60), mr = m % 60;
			return mr > 0 ? hr + "h " + mr + "m" : hr + "h";
		};
		const statRows = (() => {
			if (!stats || typeof stats !== "object") return [];
			const rows = [];
			if (typeof stats.sessionTitle === "string" && stats.sessionTitle !== "") rows.push([tr("statSession"), stats.sessionTitle]);
			if (typeof stats.durationMs === "number" && stats.durationMs >= 0) rows.push([tr("statDuration"), fmtDuration(stats.durationMs)]);
			if (typeof stats.tokens === "number" && stats.tokens > 0) rows.push([tr("statTokens"), String(stats.tokens)]);
			if (typeof stats.cacheHitRate === "number" && isFinite(stats.cacheHitRate)) rows.push([tr("statCache"), Math.round(stats.cacheHitRate * 100) + "%"]);
			if (typeof stats.tps === "number" && isFinite(stats.tps) && stats.tps > 0) rows.push([tr("statTps"), stats.tps.toFixed(1) + " tok/s"]);
			return rows;
		})();

		const noticeDisplayText = notice.key
			? t(lang, notice.key, notice.vars)
			: (notice.text || (notice.kind === "err" ? tr("saveFailed") : (notice.kind === "ok" ? tr("saved") : tr("autosaveFooter"))));

		const wd = cfg.watchdog || defaultWatchdogConfig();
		const patchWd = (patch) => patchConfig({ watchdog: { ...defaultWatchdogConfig(), ...wd, ...patch } });
		const esc = cfg.escalation || defaultEscalationConfig();
		const patchEsc = (patch) => patchConfig({ escalation: { ...defaultEscalationConfig(), ...esc, ...patch } });
		const ra = cfg.remoteApproval || defaultRemoteApprovalConfig();
		const patchRa = (patch) => patchConfig({ remoteApproval: { ...defaultRemoteApprovalConfig(), ...ra, ...patch } });
		const showTab = (group) => activeTab === "all" || activeTab === group;
		const applyRemoteConfig = () => {
			if (!remoteConfigConflict) return;
			if (saveBox.timer) { clearTimeout(saveBox.timer); saveBox.timer = null; }
			saveBox.dirty = false;
			const merged = mergeConfig(cfg, remoteConfigConflict);
			saveBox.lastServerCfg = remoteConfigConflict;
			setCfg(merged);
			setRaBlockedDraft(null);
			setRaTgUsersDraft(null); setRaBaseUrlDraft(null);
			if (Array.isArray(remoteConfigConflict.webhooks)) {
				setWebhooks((prev) => draftRows(remoteConfigConflict.webhooks, prev));
			}
			setRemoteConfigConflict(null);
		};
		const testSingleWebhook = (row) => {
			if (hostState !== "ok" || !globalScope?.fetch || !row || !String(row.url || "").trim()) return;
			const key = row._key;
			const wire = webhooksPayload([row])[0];
			setWhTestState((prev) => ({ ...prev, [key]: { busy: true } }));
			jsonFetch(pharosApiUrl("webhooks/test"), {
				method: "POST",
				body: JSON.stringify(wire)
			}).then((resp) => {
				setWhTestState((prev) => ({
					...prev,
					[key]: {
						busy: false, ok: resp?.ok === true,
						status: typeof resp?.status === "number" ? resp.status : 0,
						latencyMs: typeof resp?.latencyMs === "number" ? resp.latencyMs : 0,
						error: resp?.error ? String(resp.error) : ""
					}
				}));
			}, (err) => {
				const msg = err?.detail?.error ? String(err.detail.error) : (err?.message ? String(err.message) : String(err));
				setWhTestState((prev) => ({ ...prev, [key]: { busy: false, ok: false, status: err?.status || 0, latencyMs: 0, error: msg } }));
			});
		};
		const clearFailures = () => {
			if (whFailuresBusy || hostState !== "ok" || !globalScope?.fetch) return;
			setWhFailuresBusy(true);
			jsonFetch(pharosApiUrl("webhooks/failures"), { method: "DELETE" }).then(() => {
				setWhFailuresBusy(false);
				setWebhookFailures([]);
			}, (err) => {
				setWhFailuresBusy(false);
				traceError("DELETE webhooks/failures", err);
			});
		};
		const runSnooze = (durationMs, digest) => {
			if (snoozeBusy || hostState !== "ok" || !globalScope?.fetch) return;
			setSnoozeBusy(true);
			jsonFetch(pharosApiUrl("snooze"), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ durationMs, ...(digest ? { digest: true } : {}) })
			}).then((resp) => {
				setSnoozeBusy(false);
				const nextUntil = typeof resp?.snoozeUntil === "number" ? resp.snoozeUntil : 0;
				setCfg((prev) => ({ ...prev, snoozeUntil: nextUntil }));
			}, (err) => {
				setSnoozeBusy(false);
				traceError("POST snooze", err);
			});
		};

		return h("div", { className: "pharos-settings", "data-pharos-theme": colorScheme || undefined },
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
					? h("button", { className: "pharos-btn-sm", onClick: () => persist("retry"), "data-pharos-retry-save": "" }, tr("retrySave"))
					: null,
				resetUndo
					? h("button", { className: "pharos-btn-sm", disabled: saving, onClick: onUndoReset, "data-pharos-undo-reset": "" }, tr("undoReset"))
					: null,
				h("span", { className: "pharos-hint" }, tr("autosaveHint")),
				h("button", { className: "pharos-btn-sm pharos-btn-ghost", onClick: onReset }, tr("resetDefaults"))
			),
			hostState === "offline" ? h("div", { className: "pharos-banner", role: "alert", "aria-live": "assertive" }, tr("offlineBanner")) : null,
			configLoadError ? h("div", { className: "pharos-banner", "data-pharos-corrupt-banner": "1" },
				h("span", null, tr("corruptBanner")),
				configLoadError.backupPath ? h("span", { className: "pharos-hint" }, " " + tr("corruptBackupPrefix") + String(configLoadError.backupPath)) : null,
				" ",
				h("button", { className: "pharos-btn-sm", onClick: onForceOverwriteCorrupt, "data-pharos-overwrite-corrupt": "" }, tr("corruptOverwriteBtn")))
				: null,
			remoteConfigConflict ? h("div", { className: "pharos-banner pharos-warn-inline", "data-pharos-config-conflict": "1", role: "status" },
				h("span", null, tr("configConflictBanner") + " "),
				h("button", { type: "button", className: "pharos-btn-sm", onClick: applyRemoteConfig, "data-pharos-apply-remote": "" }, tr("applyRemoteConfig")))
				: null,
			h("div", { className: "pharos-tabs", "data-pharos-tabs": "", role: "tablist" },
				[["all", "tabAll"], ["general", "tabGeneral"], ["automation", "tabAutomation"], ["webhooks", "tabWebhooks"], ["inbox", "tabInbox"]].map(([id, key]) =>
					h("button", {
						key: id, type: "button", role: "tab", "aria-selected": activeTab === id,
						className: "pharos-tab" + (activeTab === id ? " active" : ""),
						"data-pharos-tab": id,
						onClick: () => setActiveTab(id)
					}, tr(key)))),

			// ⓪ M2：当轮统计卡片（有 stats 才渲染）
			showTab("general") && statRows.length > 0 ? h("div", { className: "pharos-card", "data-pharos-stats": "", "aria-live": "polite" },
				h("h3", { className: "pharos-h" }, tr("statsTitle")),
				statRows.map((row) => field(h("span", null, row[0] + " "), h("span", { className: "pharos-hint" }, row[1]))),
				h("p", { className: "pharos-hint" }, tr("statsHint")))
				: null,

			// ① 主开关 + 通知/音效/音量/自动聚焦/语言
			showTab("general") ? card(tr("sectionBasic"),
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
				field(checkbox(tr("enablePharos"), cfg.enabled, (v) => patchConfig({ enabled: v }))),
				field(checkbox(tr("systemToast"), cfg.toast, (v) => patchConfig({ toast: v }))),
				h("div", { className: "pharos-field", "data-pharos-field": "hostNotify" },
					checkbox(tr("hostNotify"), !!cfg.hostNotify, (v) => patchConfig({ hostNotify: v })),
					h("span", { className: "pharos-status " + (hostNotifySupported ? "ok" : "offline") },
						hostNotifySupported
							? (hostPlatform === "darwin" ? "macOS osascript" : "Linux notify-send")
							: tr("hostNotifyUnsupported"))),
				h("p", { className: "pharos-hint" }, tr("hostNotifyDupHint")),
				field(checkbox(tr("soundChime"), cfg.sound, (v) => patchConfig({ sound: v }))),
				field(
					h("label", { htmlFor: "pharos-volume" }, tr("volume")),
					h("input", {
						id: "pharos-volume", type: "range", min: "0", max: "1", step: "0.05",
						value: String(cfg.volume || 0),
						onChange: (e) => patchConfig({ volume: clampVolume(e.target.value) }),
						disabled: !cfg.sound
					}),
					h("span", null, Math.round((cfg.volume || 0) * 100) + "%")),
				field(checkbox(tr("autoFocus"), cfg.autoFocus, (v) => patchConfig({ autoFocus: v }))),
				h("p", { className: "pharos-hint" }, tr("autoFocusHint")),
				field(
					h("label", { htmlFor: "pharos-language" }, tr("language")),
					h("select", { id: "pharos-language", value: cfg.language || "auto", onChange: (e) => patchConfig({ language: e.target.value }) },
						h("option", { value: "auto" }, tr("langAuto")),
						h("option", { value: "zh" }, "中文"),
						h("option", { value: "en" }, "English")))
			) : null,

			// ② 提醒时机
			showTab("general") ? card(tr("sectionTiming"),
				field(checkbox(tr("attentionHiddenOnly"), cfg.attentionHiddenOnly, (v) => patchConfig({ attentionHiddenOnly: v }))),
				field(
					h("label", { htmlFor: "pharos-done-mode" }, tr("doneNotifyMode")),
					h("select", {
						id: "pharos-done-mode",
						value: doneNotifyModeOf(cfg),
						onChange: (e) => {
							const v = e.target.value;
							patchConfig({ doneNotifyMode: v, doneHiddenOnly: v !== "always" });
						}
					},
						h("option", { value: "off" }, tr("doneOff")),
						h("option", { value: "hidden" }, tr("doneHidden")),
						h("option", { value: "always" }, tr("doneAlways"))),
					h("span", { className: "pharos-hint" }, tr("doneHint"))),
				field(checkbox(tr("currentQuiet"), cfg.currentQuiet, (v) => patchConfig({ currentQuiet: v }))),
				numField("pharos-min-interval", tr("minIntervalMs"), 500, cfg.minIntervalMs, (v) => patchConfig({ minIntervalMs: v }), "minIntervalMs", true),
				numField("pharos-min-turn", tr("minTurnDurationMs"), 500, cfg.minTurnDurationMs || 0, (v) => patchConfig({ minTurnDurationMs: v }), "minTurnDurationMs", true),
				h("p", { className: "pharos-hint" }, tr("minTurnHint")),
				numField("pharos-realert", tr("reAlertMs"), 10000, cfg.reAlertMs, (v) => patchConfig({ reAlertMs: v }), "reAlertMs", true),
				h("p", { className: "pharos-hint" }, tr("reAlertHint"))
			) : null,

			// ③ quiet hours（跨午夜）+ #116 快速静音
			showTab("general") ? (() => {
				const qh = (cfg.quietHours && typeof cfg.quietHours === "object" && !Array.isArray(cfg.quietHours))
					? cfg.quietHours
					: defaultConfig().quietHours;
				const qStart = typeof qh.start === "string" && qh.start.trim() !== "" ? qh.start : "23:00";
				const qEnd = typeof qh.end === "string" && qh.end.trim() !== "" ? qh.end : "08:00";
				const snoozeRemMs = typeof cfg.snoozeUntil === "number" ? cfg.snoozeUntil - Date.now() : 0;
				const isSnoozed = snoozeRemMs > 0;
				const quietWinNow = isQuietWindowActiveNow(qh);
				const quietState = isSnoozed ? "snoozed" : (quietWinNow ? "quiet" : "inactive");
				const quietBadgeText = isSnoozed
					? t(lang, "quietStateSnoozed", { m: Math.max(1, Math.ceil(snoozeRemMs / 60000)) })
					: (quietWinNow ? tr("quietStateActive") : tr("quietStateInactive"));
				return card(tr("sectionQuiet"),
					h("div", { className: "pharos-row" },
						h("span", { className: "pharos-status " + (quietState === "inactive" ? "ok" : "loading"), "data-pharos-quiet-state": quietState }, quietBadgeText)),
					h("div", { className: "pharos-row", "data-pharos-snooze": "" },
						h("span", { className: "pharos-hint" }, tr("snoozeLabel")),
						[[900000, "15m"], [1800000, "30m"], [3600000, "1h"], [7200000, "2h"]].map(([ms, lbl]) =>
							h("button", { key: lbl, type: "button", className: "pharos-btn-sm", disabled: hostState !== "ok" || snoozeBusy, "data-pharos-snooze-ms": String(ms), onClick: () => runSnooze(ms, false) }, lbl)),
						isSnoozed ? h("button", { type: "button", className: "pharos-btn-sm pharos-btn-ghost", disabled: hostState !== "ok" || snoozeBusy, "data-pharos-snooze-clear": "", onClick: () => runSnooze(0, false) }, tr("snoozeCancel")) : null,
						isSnoozed ? h("button", { type: "button", className: "pharos-btn-sm pharos-btn-ghost", disabled: hostState !== "ok" || snoozeBusy, "data-pharos-snooze-digest": "", onClick: () => runSnooze(0, true) }, tr("snoozeCancelDigest")) : null),
					field(checkbox(tr("enable"), !!qh.enabled, (v) => patchConfig({ quietHours: { ...qh, enabled: v } }))),
					field(
						h("label", { htmlFor: "pharos-quiet-start" }, tr("quietStart")),
						h("input", {
							id: "pharos-quiet-start", type: "time", value: qStart, disabled: !qh.enabled,
							onChange: (e) => {
								const v = String(e?.target?.value ?? "").trim();
								if (!v || parseClockStrict(v) === null) return;
								patchConfig({ quietHours: { ...qh, start: v } });
							}
						}),
						h("label", { htmlFor: "pharos-quiet-end" }, tr("quietEnd")),
						h("input", {
							id: "pharos-quiet-end", type: "time", value: qEnd, disabled: !qh.enabled,
							onChange: (e) => {
								const v = String(e?.target?.value ?? "").trim();
								if (!v || parseClockStrict(v) === null) return;
								patchConfig({ quietHours: { ...qh, end: v } });
							}
						})),
					field(checkbox(tr("scheduleBypassQuiet"), cfg.scheduleBypassQuietHours, (v) => patchConfig({ scheduleBypassQuietHours: v }))),
					field(checkbox(tr("awayDigest"), cfg.awayDigest !== false, (v) => patchConfig({ awayDigest: v }))),
					h("p", { className: "pharos-hint" }, tr("quietHint"))
				);
			})() : null,

			// ④ 过滤
			showTab("general") ? card(tr("sectionFilter"),
				field(
					h("label", { htmlFor: "pharos-subagent-mode" }, tr("subagentFilter")),
					h("select", {
						id: "pharos-subagent-mode",
						value: resolveSubagentFilterMode(cfg),
						onChange: (e) => {
							const v = e.target.value;
							patchConfig({ subagentFilterMode: v, skipSubagents: v !== "none" });
						},
						"data-pharos-field": "subagentFilterMode"
					},
						h("option", { value: "all" }, tr("subagentAll")),
						h("option", { value: "done-only" }, tr("subagentDoneOnly")),
						h("option", { value: "none" }, tr("subagentNone")))),
				field(checkbox(tr("skipImWebhooks"), cfg.skipImManagedWebhooks !== false, (v) => patchConfig({ skipImManagedWebhooks: v }))),
				h("p", { className: "pharos-hint" }, tr("skipImHint")),
				field(checkbox(tr("jobEvents"), cfg.jobEvents, (v) => patchConfig({ jobEvents: v }))),
				h("p", { className: "pharos-hint", "data-pharos-job-restart-hint": "" }, tr("jobEventsRestartHint")),
				field(checkbox(tr("accountAlerts"), cfg.accountAlerts !== false, (v) => patchConfig({ accountAlerts: v }))),
				field(checkbox(tr("agentNotifyTool"), cfg.agentNotifyTool !== false, (v) => patchConfig({ agentNotifyTool: v }))),
				field(checkbox(tr("workflowEvents"), cfg.workflowEvents, (v) => patchConfig({ workflowEvents: v }))),
				field(checkbox(tr("workflowLog"), cfg.workflowLog, (v) => patchConfig({ workflowLog: v }))),
				h("p", { className: "pharos-hint" }, tr("workflowHint"))
			) : null,

			// ④-a 事件总开关
			showTab("general") ? h("div", { className: "pharos-card", "data-pharos-section": "eventToggles" },
				h("h3", { className: "pharos-h" }, tr("sectionEventToggles")),
				h("div", { className: "pharos-field pharos-events" },
					EVENT_TOGGLE_KINDS.map((ev) => {
						const toggles = cfg.eventToggles || {};
						return h("label", { key: ev },
							h("input", {
								type: "checkbox",
								checked: toggles[ev] !== false,
								"data-pharos-event-toggle": ev,
								onChange: (e) => {
									const next = { ...toggles };
									if (e.target.checked) delete next[ev];
									else next[ev] = false;
									patchConfig({ eventToggles: next });
								}
							}),
							evLabel(ev));
					})),
				h("p", { className: "pharos-hint" }, tr("eventTogglesHint"))
			) : null,

			// ④-b 看门狗告警 (Watchdog)
			showTab("automation") ? h("div", { className: "pharos-card", "data-pharos-section": "watchdog" },
				h("h3", { className: "pharos-h" }, tr("sectionWatchdog")),
				field(checkbox(tr("wdEnable"), !!wd.enabled, (v) => patchWd({ enabled: v }))),
				wd.enabled ? h("div", { className: "pharos-stack", "data-pharos-wd-fields": "" },
					numField("pharos-wd-stall", tr("wdStallMs"), 10000, wd.stallMs, (v) => patchWd({ stallMs: v }), "watchdog.stallMs", true),
					numField("pharos-wd-tool-loop", tr("wdToolLoop"), 1, wd.toolLoopThreshold, (v) => patchWd({ toolLoopThreshold: v }), "watchdog.toolLoopThreshold"),
					numField("pharos-wd-comp-loop", tr("wdCompLoop"), 1, wd.compactionLoopThreshold, (v) => patchWd({ compactionLoopThreshold: v }), "watchdog.compactionLoopThreshold"),
					numField("pharos-wd-comp-win", tr("wdCompWindow"), 10000, wd.compactionWindowMs, (v) => patchWd({ compactionWindowMs: v }), "watchdog.compactionWindowMs", true),
					numField("pharos-wd-cooldown", tr("wdCooldown"), 10000, wd.cooldownMs, (v) => patchWd({ cooldownMs: v }), "watchdog.cooldownMs", true),
					numField("pharos-wd-max-tokens", tr("wdMaxTurnTokens"), 1000, wd.maxTurnTokens || 0, (v) => patchWd({ maxTurnTokens: v }), "watchdog.maxTurnTokens"),
					numField("pharos-wd-max-duration", tr("wdMaxTurnDurationMs"), 10000, wd.maxTurnDurationMs || 0, (v) => patchWd({ maxTurnDurationMs: v }), "watchdog.maxTurnDurationMs", true)
				) : h("p", { className: "pharos-hint", "data-pharos-wd-collapsed": "" }, tr("wdCollapsedHint")),
				h("p", { className: "pharos-hint" }, tr("wdHint"))
			) : null,

			// ④-c 工作区 / 关键词路由规则
			showTab("automation") ? (() => {
				const rules = asArray(cfg.routingRules);
				const addRule = () => patchConfig({
					routingRules: rules.concat([{ id: uid(), name: "", enabled: true, cwdPattern: "", keyword: "", events: [], action: "allow", webhookIds: [] }])
				});
				const updateRule = (id, patch) => patchConfig({ routingRules: rules.map((r) => (r.id === id ? { ...r, ...patch } : r)) });
				const removeRule = (id) => patchConfig({ routingRules: rules.filter((r) => r.id !== id) });
				const moveRule = (idx, delta) => {
					const target = idx + delta;
					if (target < 0 || target >= rules.length) return;
					const next = rules.slice();
					const tmp = next[idx]; next[idx] = next[target]; next[target] = tmp;
					patchConfig({ routingRules: next });
				};
				return h("div", { className: "pharos-card", "data-pharos-section": "routingRules" },
					h("div", { className: "pharos-row" },
						h("h3", { className: "pharos-h" }, tr("sectionRouting") + " (" + rules.length + ")"),
						h("button", { className: "pharos-btn-sm", onClick: addRule, "data-pharos-add-rule": "" }, tr("addRule"))),
					rules.length === 0
						? h("p", { className: "pharos-hint" }, tr("routingEmpty"))
						: h("div", { className: "pharos-settings" }, rules.map((rule, idx) => {
							const ruleEvents = asArray(rule.events);
							const ruleWebhookIds = asArray(rule.webhookIds);
							const isEmptyCond = !(String(rule.cwdPattern || "").trim()) && !(String(rule.keyword || "").trim()) && ruleEvents.length === 0;
							return h("div", { key: rule.id, className: "pharos-card", "data-pharos-rule": rule.id },
								h("div", { className: "pharos-card-head" },
									h("label", { htmlFor: "pharos-rule-name-" + rule.id }, tr("ruleName") + " "),
									h("input", {
										id: "pharos-rule-name-" + rule.id, type: "text", placeholder: tr("ruleName"), value: rule.name || "",
										"data-pharos-rule-field": "name",
										onChange: (e) => updateRule(rule.id, { name: e.target.value })
									}),
									h("label", { htmlFor: "pharos-rule-action-" + rule.id }, tr("ruleAction") + " "),
									h("select", {
										id: "pharos-rule-action-" + rule.id, value: rule.action || "allow",
										"data-pharos-rule-field": "action",
										onChange: (e) => updateRule(rule.id, { action: e.target.value })
									}, ROUTING_ACTIONS.map((a) => h("option", { key: a, value: a }, actLabel(a)))),
									checkbox(tr("enable"), rule.enabled !== false, (v) => updateRule(rule.id, { enabled: v })),
									h("button", { type: "button", className: "pharos-btn-sm pharos-btn-ghost", "aria-label": tr("ruleMoveUp"), "data-pharos-rule-up": rule.id, disabled: idx === 0, onClick: () => moveRule(idx, -1) }, "↑"),
									h("button", { type: "button", className: "pharos-btn-sm pharos-btn-ghost", "aria-label": tr("ruleMoveDown"), "data-pharos-rule-down": rule.id, disabled: idx === rules.length - 1, onClick: () => moveRule(idx, 1) }, "↓"),
									h("button", { className: "pharos-btn-sm pharos-btn-ghost", onClick: () => removeRule(rule.id) }, tr("del"))),
								(isEmptyCond && rule.enabled !== false) ? h("p", { className: "pharos-warn-inline", "data-pharos-rule-empty-warn": rule.id }, tr("ruleEmptyCondWarn")) : null,
								textField(tr("ruleCwd"), rule.cwdPattern || "", (v) => updateRule(rule.id, { cwdPattern: v }), tr("ruleCwdPlaceholder"), "pharos-rule-cwd-" + rule.id),
								textField(tr("ruleKeyword"), rule.keyword || "", (v) => updateRule(rule.id, { keyword: v }), tr("ruleKeywordPlaceholder"), "pharos-rule-kw-" + rule.id),
								h("div", { className: "pharos-field pharos-events" },
									h("span", null, tr("ruleEvents")),
									EVENT_TOGGLE_KINDS.map((ev) => h("label", { key: ev },
										h("input", {
											type: "checkbox",
											checked: ruleEvents.includes(ev),
											onChange: () => updateRule(rule.id, { events: toggleItem(ruleEvents, ev) })
										}),
										evLabel(ev)))),
								webhooks.length > 0 || asArray(rule.webhookIds).some((id) => !webhooks.some((w) => w.id === id))
									? (() => {
										if (rule.action !== "allow" && rule.action !== "webhooks-only") return null;
										const validWhIds = new Set(webhooks.map((w) => w.id));
										const orphanIds = ruleWebhookIds.filter((id) => !validWhIds.has(id));
										return h("div", { className: "pharos-field pharos-events" },
											h("span", null, tr("ruleTargetWebhooks")),
											webhooks.map((wh) => h("label", { key: wh.id },
												h("input", {
													type: "checkbox",
													checked: ruleWebhookIds.includes(wh.id),
													onChange: () => updateRule(rule.id, { webhookIds: toggleItem(ruleWebhookIds, wh.id) })
												}),
												wh.name || wh.channel || wh.id)),
											orphanIds.length > 0
												? h("span", { className: "pharos-status offline", "data-pharos-orphan-webhooks": orphanIds.join(",") },
													t(lang, "ruleOrphanWebhooks", { ids: orphanIds.join(", ") }))
												: null,
											orphanIds.length > 0
												? h("button", {
													className: "pharos-btn-sm pharos-btn-ghost",
													"data-pharos-clear-orphans": rule.id,
													onClick: () => {
														const kept = ruleWebhookIds.filter((id) => validWhIds.has(id));
														updateRule(rule.id, kept.length === 0 && rule.enabled !== false ? { webhookIds: [], enabled: false } : { webhookIds: kept });
													}
												}, tr("ruleClearOrphans"))
												: null);
									})()
									: null
							);
						}))
				);
			})() : null,

			// ⑤ Webhook 列表（增删改）
			showTab("webhooks") ? h("div", { className: "pharos-card" },
				h("div", { className: "pharos-row" },
					h("h3", { className: "pharos-h" }, tr("sectionWebhook") + " (" + webhooks.length + ")"),
					webhookFailures.length > 0
						? h("span", { className: "pharos-status offline", "data-pharos-webhook-failures": String(webhookFailures.length) },
							tr("whFailCountPrefix") + webhookFailures.length + tr("whFailCountSuffix"))
						: null,
					(webhookFailures.length > 0 || whFailuresOpen)
						? h("button", {
							type: "button", className: "pharos-btn-sm pharos-btn-ghost",
							"data-pharos-wh-failures-toggle": "",
							"aria-expanded": whFailuresOpen,
							onClick: () => setWhFailuresOpen((v) => !v)
						}, whFailuresOpen ? tr("whFailDrawerHide") : tr("whFailDrawerShow"))
						: null,
					h("button", { className: "pharos-btn-sm", onClick: addRow }, tr("add")),
					h("button", {
						className: "pharos-btn-sm pharos-btn-ghost",
						onClick: () => {
							setWebhooks((rows) => rows.map((r) => ({ ...r, enabled: true })));
							debugLog("全部启用 webhook 行");
							scheduleSave();
						}
					}, tr("enableAll"))
				),
				webhookFailures.length > 0
					? h("p", { className: "pharos-notice err", "data-pharos-webhook-failure-detail": "", role: "alert", "aria-live": "assertive" },
						tr("whLastFailurePrefix") + String((webhookFailures[webhookFailures.length - 1] && webhookFailures[webhookFailures.length - 1].error) || tr("whSendFailedFallback")))
					: null,
				whFailuresOpen ? h("div", { className: "pharos-fail-list", "data-pharos-wh-failures-drawer": "" },
					h("div", { className: "pharos-row" },
						h("strong", null, tr("whFailDrawerTitle")),
						h("button", { type: "button", className: "pharos-btn-sm pharos-btn-ghost", "data-pharos-wh-failures-refresh": "", disabled: hostState !== "ok" || whFailuresBusy, onClick: () => fetchWebhookFailures() }, tr("refresh")),
						h("button", { type: "button", className: "pharos-btn-sm pharos-btn-ghost", "data-pharos-wh-failures-clear": "", disabled: hostState !== "ok" || whFailuresBusy || webhookFailures.length === 0, onClick: clearFailures }, tr("whFailClear"))),
					webhookFailures.length === 0
						? h("p", { className: "pharos-hint" }, tr("whFailDrawerEmpty"))
						: webhookFailures.slice().reverse().map((f, idx) => {
							const fTime = f && typeof f.ts === "number" ? formatInboxTime(f.ts) : "";
							return h("div", { key: String((f && f.ts) || idx) + "-" + idx, className: "pharos-row", "data-pharos-wh-failure-row": String(idx) },
								h("span", { className: "pharos-hint" }, (fTime ? fTime + " " : "") + "[" + String((f && f.channel) || "generic") + "]"),
								h("span", null, String((f && f.url) || "")),
								h("span", { className: "pharos-notice err" }, String((f && f.error) || tr("whSendFailedFallback"))));
						})) : null,
				field(checkbox(tr("allowPrivateWebhookUrls"), !!cfg.allowPrivateWebhookUrls, (v) => patchConfig({ allowPrivateWebhookUrls: v }))),
				webhooks.length === 0 ? h("p", { className: "pharos-hint" }, tr("whEmpty")) : null,
				h("div", { className: "pharos-settings" },
					webhooks.map((row) => {
						const ch = row.channel || "generic";
						const rowFailCount = webhookFailures.filter((f) => {
							if (!f) return false;
							if (f.webhookId && row.id && f.webhookId === row.id) return true;
							return !!(row.url && typeof f.url === "string" && f.url.indexOf(row.url) === 0);
						}).length;
						const urlPlaceholder = ch === "bark" ? "https://api.day.app/<device_key>"
							: ch === "ntfy" ? "https://ntfy.sh/<topic>"
								: ch === "telegram" ? "https://api.telegram.org"
									: ch === "slack" ? "https://hooks.slack.com/services/..."
										: ch === "discord" ? "https://discord.com/api/webhooks/..."
											: "https://…";
						const secretLabel = ch === "telegram" ? "Bot Token " : (ch === "ntfy" || ch === "bark" ? "Bearer Token " : tr("whSecret") + " ");
						const secretHint = row._secretCleared
							? tr("whSecretCleared")
							: (row._secretDirty
								? tr("whSecretDirty")
								: (row.secret
									? tr("whSecretSetPrefix") + MASK + tr("whSecretSetSuffix")
									: (ch === "telegram" ? tr("whSecretTgOptional") : (ch === "ntfy" || ch === "bark" ? tr("whSecretOptional") : tr("whSecretUnset")))));
						return h("div", { key: row._key, className: "pharos-card", "data-pharos-webhook": row._key },
							h("div", { className: "pharos-card-head" },
								h("label", { htmlFor: "pharos-wh-name-" + row._key }, tr("whName") + " "),
								h("input", {
									id: "pharos-wh-name-" + row._key, type: "text", placeholder: tr("whNamePlaceholder"), value: row.name || "",
									onChange: (e) => updateRow(row._key, { name: e.target.value }),
									"data-pharos-field": "name"
								}),
								h("label", { htmlFor: "pharos-wh-channel-" + row._key }, tr("whChannel") + " "),
								h("select", {
									id: "pharos-wh-channel-" + row._key, value: ch,
									onChange: (e) => {
										const nextCh = e.target.value;
										const patch = { channel: nextCh };
										if (customRows[row._key] !== "custom" && presetKindOf(row.template) !== "custom") {
											patch.template = templateOfPreset(templatePresetOf(row.template), nextCh);
										}
										updateRow(row._key, patch);
									},
									"data-pharos-field": "channel"
								}, CHANNELS.map((c) => h("option", { key: c, value: c }, chLabel(c)))),
								checkbox(tr("enable"), row.enabled, (v) => updateRow(row._key, { enabled: v })),
								rowFailCount > 0 ? h("span", { className: "pharos-status offline" }, tr("whRowFailPrefix") + rowFailCount) : null,
								h("button", {
									type: "button", className: "pharos-btn-sm",
									"data-pharos-wh-test": row._key,
									disabled: hostState !== "ok" || !String(row.url || "").trim() || Boolean(whTestState[row._key]?.busy),
									onClick: () => testSingleWebhook(row)
								}, whTestState[row._key]?.busy ? tr("whTesting") : tr("whTestBtn")),
								h("button", { className: "pharos-btn-sm pharos-btn-ghost", onClick: () => removeRow(row._key) }, tr("del"))
							),
							(whTestState[row._key] && !whTestState[row._key].busy)
								? h("p", {
									className: "pharos-notice " + (whTestState[row._key].ok ? "ok" : "err"),
									"data-pharos-wh-test-result": row._key,
									role: "status"
								}, whTestState[row._key].ok
									? t(lang, "whTestOk", { status: whTestState[row._key].status || 200, ms: whTestState[row._key].latencyMs || 0 })
									: t(lang, "whTestFail", { error: whTestState[row._key].error || tr("whSendFailedFallback"), ms: whTestState[row._key].latencyMs || 0 }))
								: null,
							field(
								h("label", { htmlFor: "pharos-wh-url-" + row._key }, tr("whUrl") + " "),
								h("input", {
									id: "pharos-wh-url-" + row._key, type: "url", placeholder: urlPlaceholder, value: row.url || "",
									onChange: (e) => updateRow(row._key, { url: e.target.value }),
									"data-pharos-field": "url"
								})),
							(() => {
								const risk = classifyWebhookUrlRisk(row.url);
								if (risk === "metadata") return h("p", { className: "pharos-warn-inline", "data-pharos-url-warn": "metadata" }, tr("whMetadataUrlWarn"));
								if (risk === "private" && !cfg.allowPrivateWebhookUrls) return h("p", { className: "pharos-warn-inline", "data-pharos-url-warn": "private" }, tr("whPrivateUrlWarn"));
								return null;
							})(),
							ch === "generic"
								? field(h("label", { "data-pharos-wh-include-location": row._key },
									h("input", { type: "checkbox", checked: row.includeLocation === true, onChange: (e) => updateRow(row._key, { includeLocation: e.target.checked }) }),
									tr("whIncludeLocation")))
								: null,
							ch === "telegram"
								? field(
									h("label", { htmlFor: "pharos-wh-chatid-" + row._key }, tr("whChatId") + " "),
									h("input", {
										id: "pharos-wh-chatid-" + row._key, type: "text", placeholder: tr("whChatIdPlaceholder"), value: row.chatId || "",
										onChange: (e) => updateRow(row._key, { chatId: e.target.value }),
										"data-pharos-field": "chatId"
									}))
								: null,
							ch === "discord"
								? null
								: field(
									h("label", { htmlFor: "pharos-wh-secret-" + row._key }, secretLabel),
									h("input", {
										id: "pharos-wh-secret-" + row._key, type: "password",
										placeholder: row._secretDirty ? "" : MASK,
										value: row._secretDirty ? (row.secret || "") : "",
										onFocus: () => { saveBox.focusedSecretKey = row._key; },
										onBlur: () => { if (saveBox.focusedSecretKey === row._key) { saveBox.focusedSecretKey = null; if (saveBox.dirty) scheduleSave(); } },
										onChange: (e) => updateRow(row._key, { secret: e.target.value }),
										"data-pharos-field": "secret"
									}),
									(!row._secretDirty && row.secret)
										? h("button", {
											type: "button", className: "pharos-btn-sm pharos-btn-ghost",
											"data-pharos-clear-secret": row._key,
											onClick: () => updateRow(row._key, { secret: "", _secretCleared: true })
										}, tr("whSecretClear"))
										: null,
									h("span", { className: "pharos-hint" }, secretHint)),
							h("div", { className: "pharos-field pharos-events" },
								h("span", null, tr("whEvents")),
								h("span", { className: "pharos-hint", "data-pharos-events-summary": "" },
									row.events.length === 0 ? tr("whEventsAll") : tr("whEventsSelectedPrefix") + row.events.length + tr("whEventsSelectedSuffix")),
								EVENTS.map((ev) => h("label", { key: ev },
									h("input", {
										type: "checkbox",
										checked: row.events.includes(ev),
										onChange: () => updateRow(row._key, { events: toggleItem(row.events, ev) })
									}),
									evLabel(ev)))),
							h("p", { className: "pharos-hint" }, tr("whEventsHint")),
							(() => {
								const preset = customRows[row._key] === "custom" ? "custom" : templatePresetOf(row.template);
								const PRESETS = [
									{ id: "concise", label: tr("presetConcise"), hint: tr("presetConciseHint") },
									{ id: "detail", label: tr("presetDetail"), hint: tr("presetDetailHint") },
									{ id: "custom", label: tr("presetCustom"), hint: tr("presetCustomHint") }
								];
								const markPreset = (id) => setCustomRows((m) => {
									const n = { ...m };
									if (id === "custom") n[row._key] = "custom"; else delete n[row._key];
									return n;
								});
								return h("div", { className: "pharos-template-block" },
									h("div", { className: "pharos-field", role: "radiogroup", "aria-label": tr("msgFormat") },
										h("span", null, tr("formatLabel")),
										h("div", { className: "pharos-radio-row" }, PRESETS.map((p) => h("label", {
											key: p.id, className: "pharos-radio", title: p.hint, "data-pharos-preset": p.id
										},
											h("input", {
												type: "radio", name: "pharos-tpl-" + row._key, checked: preset === p.id,
												onChange: () => {
													if (p.id === "custom") {
														const cur = String(row.template || "").trim();
														const isPresetText = cur === "" || presetKindOf(cur) !== "custom";
														const draft = customDraft[row._key];
														const seedTpl = seedTemplateForChannel(ch);
														const next = (typeof draft === "string" && draft !== "")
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
											h("span", null, p.label)))),
										h("span", { className: "pharos-hint" }, PRESETS.find((p) => p.id === preset).hint)),
									preset === "custom" ? field(
										h("label", { htmlFor: "pharos-wh-tpl-" + row._key }, tr("whTemplate") + " "),
										h("textarea", {
											id: "pharos-wh-tpl-" + row._key, className: "pharos-template", value: row.template || "",
											onChange: (e) => {
												const val = e.target.value;
												updateRow(row._key, { template: val });
												setCustomDraft((m) => (m[row._key] === val ? m : { ...m, [row._key]: val }));
											},
											placeholder: tr("whTemplatePlaceholder"),
											"data-pharos-field": "template"
										})) : null,
									preset === "custom" ? h("p", { className: "pharos-hint" }, tr("whTemplateVarsHint")) : null,
									h("div", { className: "pharos-stack" },
										h("span", { className: "pharos-hint" }, tr("whTemplatePreview")),
										h("pre", { className: "pharos-preview", "data-pharos-tpl-preview": row._key }, renderTemplatePreview(row.template || templateOfPreset("concise", ch), lang))));
							})()
						);
					})
				)
			) : null,

			// ⑤-a 分级升级链（Escalation Policy, #144）
			showTab("webhooks") ? h("div", { className: "pharos-card", "data-pharos-section": "escalation" },
				h("h3", { className: "pharos-h" }, tr("sectionEscalation")),
				field(checkbox(tr("escEnable"), !!esc.enabled, (v) => patchEsc({ enabled: v }))),
				esc.enabled ? h("div", { className: "pharos-stack", "data-pharos-esc-fields": "" },
					numField("pharos-esc-delay", tr("escDelayMs"), 10000, esc.delayMs, (v) => patchEsc({ delayMs: v }), "escalation.delayMs", "immediate"),
					field(checkbox(tr("escSkipImmediate"), esc.skipImmediateWebhooks !== false, (v) => patchEsc({ skipImmediateWebhooks: v }))),
					h("div", { className: "pharos-field pharos-events" },
						h("span", null, tr("escEvents")),
						EVENT_TOGGLE_KINDS.map((ev) => h("label", { key: ev },
							h("input", {
								type: "checkbox",
								"data-pharos-esc-event": ev,
								checked: asArray(esc.events).includes(ev),
								onChange: () => patchEsc({ events: toggleItem(asArray(esc.events), ev) })
							}), evLabel(ev)))),
					webhooks.length > 0 ? h("div", { className: "pharos-field pharos-events" },
						h("span", null, tr("escWebhooks")),
						webhooks.map((wh) => h("label", { key: wh.id },
							h("input", {
								type: "checkbox",
								"data-pharos-esc-wh": wh.id,
								checked: asArray(esc.webhookIds).includes(wh.id),
								onChange: () => patchEsc({ webhookIds: toggleItem(asArray(esc.webhookIds), wh.id) })
							}), wh.name || wh.channel || wh.id))) : null
				) : null,
				h("p", { className: "pharos-hint" }, tr("escHint"))
			) : null,

			// ⑤-a2 双向远程审批与操作（#148 PR 5）
			showTab("webhooks") ? (() => {
				const raActions = asArray(ra.actions);
				const raActionOpts = [["approval", "raActApproval"], ["question", "raActQuestion"], ["cancel", "raActCancel"]];
				const baseUrlValue = raBaseUrlDraft !== null ? raBaseUrlDraft : (ra.remoteBaseUrl || "");
				const urlClass = classifyRemoteBaseUrl(baseUrlValue);
				const effectiveTtl = Math.min(3600000, Math.max(5000, Number(ra.ttlMs) || 5000));
				const tgHooks = webhooks.filter((wh) => wh && wh.channel === "telegram");
				const isTgReady = (wh) => {
					if (!wh || wh.enabled === false) return false;
					const rawUrl = typeof wh.url === "string" ? wh.url.trim() : "";
					const chatId = typeof wh.chatId === "string" ? wh.chatId.trim() : "";
					if (!rawUrl || !chatId) return false;
					let parsed;
					try { parsed = new URL(rawUrl); } catch { return false; }
					if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
					const hasToken = /\/bot[^/?#]+/i.test(rawUrl)
						|| (typeof wh.secret === "string" && wh.secret.trim() !== "")
						|| (wh._hasSecret === true && !wh._secretCleared);
					return hasToken;
				};
				const selectedTgId = typeof ra.telegramWebhookId === "string" ? ra.telegramWebhookId : "";
				const selectedTgRow = selectedTgId ? tgHooks.find((wh) => wh.id === selectedTgId) : null;
				const missingTg = selectedTgId !== "" && !selectedTgRow;
				const disabledTg = Boolean(selectedTgRow && selectedTgRow.enabled === false);
				const unreadyTg = selectedTgId === ""
					? (tgHooks.length > 0 && !tgHooks.some(isTgReady))
					: Boolean(selectedTgRow && !disabledTg && !isTgReady(selectedTgRow));
				return h("div", { className: "pharos-card", "data-pharos-section": "remote-approval" },
					h("h3", { className: "pharos-h" }, tr("sectionRemoteApproval")),
					field(checkbox(tr("raEnable"), !!ra.enabled, (v) => patchRa({ enabled: v }))),
					ra.enabled ? h("div", { className: "pharos-stack", "data-pharos-ra-fields": "" },
						h("div", { className: "pharos-field pharos-events" },
							h("span", null, tr("raActions")),
							raActionOpts.map(([act, key]) => h("label", { key: act },
								h("input", {
									type: "checkbox",
									"data-pharos-ra-action": act,
									checked: raActions.includes(act),
									onChange: () => patchRa({ actions: toggleItem(raActions, act) })
								}), tr(key)))),
						field(
							h("label", { htmlFor: "pharos-ra-ttl" }, tr("raTtlMs")),
							h("input", {
								id: "pharos-ra-ttl", type: "number", min: "5000", max: "3600000", step: "10000",
								value: String(effectiveTtl),
								"data-pharos-field": "remoteApproval.ttlMs",
								onChange: (e) => patchRa({ ttlMs: Math.min(3600000, Math.max(5000, clampMs(e.target.value))) })
							}),
							h("span", { className: "pharos-ms-hint", "data-pharos-ms-hint": "remoteApproval.ttlMs" }, "(" + formatHumanMs(effectiveTtl, lang) + ")")
						),
						field(
							h("label", { htmlFor: "pharos-ra-blocked" }, tr("raBlockedTools")),
							h("input", {
								id: "pharos-ra-blocked", type: "text",
								"data-pharos-field": "remoteApproval.blockedTools",
								value: raBlockedDraft !== null ? raBlockedDraft : asArray(ra.blockedTools).join(", "),
								placeholder: tr("raBlockedToolsPlaceholder"),
								onChange: (e) => { const v = e.target.value; setRaBlockedDraft(v); patchRa({ blockedTools: parseCommaList(v) }); },
								onBlur: () => setRaBlockedDraft(null)
							})
						),
						field(checkbox(tr("raWebEnable"), !!ra.webEnabled, (v) => patchRa({ webEnabled: v }))),
						ra.webEnabled ? h("div", { className: "pharos-stack" },
							field(
								h("label", { htmlFor: "pharos-ra-base-url" }, tr("raRemoteBaseUrl")),
								h("input", {
									id: "pharos-ra-base-url", type: "text",
									"data-pharos-field": "remoteApproval.remoteBaseUrl",
									value: baseUrlValue,
									placeholder: tr("raRemoteBaseUrlPlaceholder"),
									onChange: (e) => {
										const v = e.target.value;
										setRaBaseUrlDraft(v);
										if (classifyRemoteBaseUrl(v) !== "invalid") patchRa({ remoteBaseUrl: v });
									},
									onBlur: () => {
										if (classifyRemoteBaseUrl(baseUrlValue) !== "invalid") setRaBaseUrlDraft(null);
									}
								})
							),
							urlClass === "empty"
								? h("p", { className: "pharos-hint pharos-warn-inline", "data-pharos-ra-url-warn": "empty" }, tr("raWebUrlMissingWarn"))
								: urlClass === "invalid"
									? h("p", { className: "pharos-hint pharos-warn-inline", "data-pharos-ra-url-warn": "invalid" }, tr("raWebUrlInvalidWarn"))
									: urlClass === "http"
										? h("p", { className: "pharos-hint pharos-warn-inline", "data-pharos-ra-url-warn": "http" }, tr("raWebUrlHttpWarn"))
										: null
						) : null,
						field(checkbox(tr("raTgEnable"), !!ra.telegramEnabled, (v) => patchRa({ telegramEnabled: v }))),
						ra.telegramEnabled ? h("div", { className: "pharos-stack" },
							field(
								h("label", { htmlFor: "pharos-ra-tg-webhook" }, tr("raTgWebhook")),
								h("select", {
									id: "pharos-ra-tg-webhook",
									"data-pharos-field": "remoteApproval.telegramWebhookId",
									value: selectedTgId,
									onChange: (e) => patchRa({ telegramWebhookId: e.target.value })
								},
									h("option", { value: "" }, tr("raTgWebhookAuto")),
									tgHooks.map((wh) => h("option", { key: wh.id, value: wh.id }, wh.name || wh.chatId || wh.id)),
									missingTg ? h("option", { value: selectedTgId }, t(lang, "raTgWebhookMissing", { id: selectedTgId })) : null)
							),
							tgHooks.length === 0
								? h("p", { className: "pharos-hint pharos-warn-inline", "data-pharos-ra-tg-warn": "empty" }, tr("raTgNoWebhookWarn"))
								: missingTg
									? h("p", { className: "pharos-hint pharos-warn-inline", "data-pharos-ra-tg-warn": "missing" }, t(lang, "raTgWebhookMissing", { id: selectedTgId }))
									: disabledTg
										? h("p", { className: "pharos-hint pharos-warn-inline", "data-pharos-ra-tg-warn": "disabled" }, tr("raTgWebhookDisabledWarn"))
										: unreadyTg
											? h("p", { className: "pharos-hint pharos-warn-inline", "data-pharos-ra-tg-warn": "unready" }, tr("raTgAutoUnreadyWarn"))
											: null,
							field(
								h("label", { htmlFor: "pharos-ra-tg-users" }, tr("raTgAllowedUsers")),
								h("input", {
									id: "pharos-ra-tg-users", type: "text",
									"data-pharos-field": "remoteApproval.telegramAllowedUserIds",
									value: raTgUsersDraft !== null ? raTgUsersDraft : asArray(ra.telegramAllowedUserIds).join(", "),
									placeholder: tr("raTgAllowedUsersPlaceholder"),
									onChange: (e) => { const v = e.target.value; setRaTgUsersDraft(v); patchRa({ telegramAllowedUserIds: parseCommaList(v) }); },
									onBlur: () => setRaTgUsersDraft(null)
								})
							),
							h("p", { className: "pharos-hint" }, tr("raTgAllowedUsersHint"))
						) : null
					) : h("p", { className: "pharos-hint", "data-pharos-ra-collapsed": "1" }, tr("raCollapsedHint")),
					h("p", { className: "pharos-hint" }, tr("raHint"))
				);
			})() : null,

			// ⑤-b 通知收件箱
			showTab("inbox") ? (() => {
				const inboxDisabled = inboxBusy || inboxState === "loading" || hostState === "offline";
				return h("div", { className: "pharos-card", "data-pharos-section": "inbox", "data-pharos-inbox-state": hostState === "offline" ? "offline" : inboxState },
					h("div", { className: "pharos-row" },
						h("h3", { className: "pharos-h" }, tr("sectionInbox")),
						inboxUnread > 0
							? h("span", { className: "pharos-status ok", "data-pharos-inbox-unread": String(inboxUnread) }, tr("inboxUnread") + " " + inboxUnread)
							: null,
						h("button", { className: "pharos-btn-sm pharos-btn-ghost", disabled: inboxDisabled, onClick: () => fetchInbox() }, tr("inboxRefresh")),
						h("button", { className: "pharos-btn-sm pharos-btn-ghost", disabled: inboxDisabled, onClick: () => markInboxRead("all") }, tr("inboxMarkAllRead")),
						h("button", { className: "pharos-btn-sm pharos-btn-ghost", disabled: inboxDisabled, onClick: runInboxDigest }, tr("inboxDigest")),
						h("button", { className: "pharos-btn-sm pharos-btn-ghost", disabled: inboxDisabled, onClick: clearInbox }, tr("inboxClear"))
					),
					hostState === "ok" ? h("div", { className: "pharos-row", "data-pharos-inbox-filters": "" },
						checkbox(tr("inboxUnreadOnly"), inboxUnreadOnly, (v) => { setInboxUnreadOnly(v); fetchInbox(null, { unreadOnly: v }); }),
						h("select", {
							value: inboxKind, "data-pharos-inbox-kind": "", "aria-label": tr("inboxAllKinds"),
							onChange: (e) => { const v = e.target.value; setInboxKind(v); fetchInbox(null, { kind: v }); }
						},
							h("option", { value: "" }, tr("inboxAllKinds")),
							EVENT_TOGGLE_KINDS.map((ev) => h("option", { key: ev, value: ev }, evLabel(ev)))),
						h("input", {
							type: "text", value: inboxQuery, placeholder: tr("inboxSearchPlaceholder"), "aria-label": tr("inboxSearchPlaceholder"), "data-pharos-inbox-q": "",
							onChange: (e) => setInboxQuery(e.target.value),
							onKeyDown: (e) => { if (e && e.key === "Enter") fetchInbox(null, { q: inboxQuery }); }
						}),
						h("button", { type: "button", className: "pharos-btn-sm pharos-btn-ghost", disabled: inboxDisabled, "data-pharos-inbox-search": "", onClick: () => fetchInbox(null, { q: inboxQuery }) }, tr("inboxSearchBtn"))
					) : null,
					hostState === "offline"
						? h("p", { className: "pharos-hint" }, tr("inboxOffline"))
						: inboxState === "loading"
							? h("p", { className: "pharos-hint" }, tr("inboxLoading"))
							: inboxState === "error"
								? h("div", { className: "pharos-row" },
									h("p", { className: "pharos-hint" }, tr("inboxLoadFailed")),
									h("button", { className: "pharos-btn-sm", disabled: inboxBusy, onClick: () => fetchInbox() }, tr("inboxRetry")))
								: inboxItems.length === 0
									? h("p", { className: "pharos-hint" }, tr("inboxEmpty"))
									: h("div", { className: "pharos-settings" },
										h("p", { key: "inbox-showing", className: "pharos-hint", "data-pharos-inbox-showing": "" },
											t(lang, "inboxShowing", { shown: inboxItems.length, total: Math.max(inboxTotal, inboxItems.length) })),
										inboxItems.map((it, idx) => {
											const ts = it && typeof it.ts === "number" ? formatInboxTime(it.ts) : "";
											const kindText = inboxKindLabel(it && it.kind, lang);
											const text = String((it && it.sessionTitle) || "") + (it && it.note ? " — " + String(it.note) : "");
											const canOpen = Boolean(it && isNavigableInboxSession(it.sessionId));
											const itemId = (it && it.id) || "";
											const sev = (it && (it.severity === "error" || it.severity === "warn")) ? it.severity : "info";
											const ovMode = canOpen && sessionOverridesMap[it.sessionId]?.mode;
											return h("div", { key: itemId || String(idx), className: "pharos-row pharos-inbox-item" + (sev === "error" ? " sev-error" : (sev === "warn" ? " sev-warn" : "")), "data-pharos-inbox-item": itemId, "data-pharos-severity": sev },
												h("span", { className: "pharos-hint" }, (it && !it.read ? "● " : "") + (ts ? ts + " " : "") + "[" + kindText + "]"),
												canOpen
													? h("button", {
														type: "button", className: "pharos-btn-sm pharos-btn-ghost",
														"data-pharos-inbox-open": it.sessionId, title: tr("inboxOpenSession"),
														onClick: () => {
															const api = currentConfigApi();
															if (api && typeof api.openSession === "function") api.openSession(it.sessionId);
															if (it && !it.read && itemId) markInboxRead([itemId]);
														}
													}, text || it.sessionId)
													: h("span", null, text),
												it && it.suppressedReason
													? h("span", { className: "pharos-hint", "data-pharos-suppressed-reason": String(it.suppressedReason) }, tr("inboxSuppressedPrefix") + localizedReason(it.suppressedReason, lang) + tr("inboxSuppressedSuffix"))
													: null,
												canOpen ? h("button", {
													type: "button", className: "pharos-btn-sm pharos-btn-ghost", disabled: inboxBusy,
													"data-pharos-session-watch": it.sessionId,
													onClick: () => {
														const api = currentConfigApi();
														if (ovMode === "watch") api?.clearSessionOverride?.(it.sessionId);
														else api?.watchSession?.(it.sessionId);
													}
												}, ovMode === "watch" ? tr("sessionWatching") : tr("sessionWatch")) : null,
												canOpen ? h("button", {
													type: "button", className: "pharos-btn-sm pharos-btn-ghost", disabled: inboxBusy,
													"data-pharos-session-mute": it.sessionId,
													onClick: () => {
														const api = currentConfigApi();
														if (ovMode === "mute") api?.clearSessionOverride?.(it.sessionId);
														else api?.muteSession?.(it.sessionId);
													}
												}, ovMode === "mute" ? tr("sessionMuted") : tr("sessionMute")) : null,
												it && !it.read && itemId
													? h("button", {
														type: "button", className: "pharos-btn-sm pharos-btn-ghost",
														"data-pharos-inbox-read": itemId, disabled: inboxBusy,
														onClick: () => markInboxRead([itemId])
													}, tr("inboxMarkOneRead"))
													: null
											);
										}),
										inboxHasMore
											? h("button", {
												key: "inbox-more", type: "button", className: "pharos-btn-sm",
												"data-pharos-inbox-more": "", disabled: inboxBusy,
												onClick: () => fetchInbox(null, { append: true, offset: inboxItems.length, limit: INBOX_PAGE_SIZE })
											}, tr("inboxLoadMore"))
											: null,
										h("p", { key: "inbox-note", className: "pharos-hint" }, tr("inboxMemoryNote")))
				);
			})() : null,

			// ⑥ 高级：apiToken
			showTab("webhooks") ? card(tr("sectionAdvanced"),
				field(
					h("label", { htmlFor: "pharos-token-mode" }, tr("apiTokenLabel")),
					h("span", { className: "pharos-hint" },
						cfg.apiToken ? (tr("tokenSetStatusPrefix") + MASK + tr("tokenSetStatusSuffix")) : tr("tokenUnsetStatus")),
					h("select", {
						id: "pharos-token-mode", value: tokenMode,
						onChange: (e) => { setTokenMode(e.target.value); if (e.target.value === "set") { setTokenDraft(""); return; } scheduleSave(); },
						"data-pharos-field": "tokenMode"
					},
						h("option", { value: "keep" }, tr("tokenKeep")),
						h("option", { value: "set" }, tr("tokenSet")),
						h("option", { value: "clear" }, tr("tokenClear")))
				),
				tokenMode === "set"
					? field(
						h("label", { htmlFor: "pharos-token-draft" }, tr("newToken")),
						h("input", {
							id: "pharos-token-draft", type: "password", value: tokenDraft || "",
							onFocus: () => { saveBox.tokenDraftFocused = true; },
							onBlur: () => { saveBox.tokenDraftFocused = false; if (saveBox.dirty) scheduleSave(); },
							onChange: (e) => { setTokenDraft(e.target.value); scheduleSave(); },
							placeholder: tr("tokenDraftPlaceholder"),
							"data-pharos-field": "tokenDraft"
						}))
					: null,
				tokenMode === "clear" ? h("p", { className: "pharos-hint" }, tr("tokenClearHint")) : null,
				h("p", { className: "pharos-hint" }, tr("tokenTriggerHint"))
			) : null,

			// ⑦ 测试 + debug
			showTab("general") ? card(tr("sectionTest"),
				h("div", { className: "pharos-tests" },
					TEST_KINDS.map((k) => h("button", {
						key: k, className: "pharos-btn-sm",
						onClick: () => onTest(k),
						"data-pharos-test": k
					}, testLabel(k)))),
				h("p", { className: "pharos-hint" }, isWindowsPlatform ? tr("testHintWin") : tr("testHintOther")),
				h("div", { className: "pharos-row" },
					h("h3", { className: "pharos-h" }, tr("debugTitle")),
					h("button", { className: "pharos-btn-sm pharos-btn-ghost", onClick: onDebugRefresh }, tr("refresh")),
					h("button", { className: "pharos-btn-sm pharos-btn-ghost", onClick: () => setDebugLines([]) }, tr("clear"))
				),
				statRows.length > 0 ? h("p", { className: "pharos-hint", "data-pharos-stats-debug": "" },
					tr("debugStatsPrefix") + statRows.map((row) => row[0] + " " + row[1]).join(" · "))
					: null,
				h("pre", { className: "pharos-debug", "data-pharos-debug": "" },
					debugLines.length ? debugLines.join("\n") : tr("debugEmpty"))
			) : null,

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

	// ---- 设置导航图标（老宿主 settings.section 无 icon 字段时的 DOM 兜底）----
	// 按宿主 16px 轮廓规范重画（fill:none / stroke:currentColor）；灯头实心防 16px 亚像素糊。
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
		const React = getReact();
		const size = props?.size || NAV_ICON_SIZE;
		return React.createElement("svg", {
			viewBox: PHAROS_MARK_VIEWBOX, width: size, height: size,
			fill: "none", stroke: "currentColor", strokeWidth: PHAROS_MARK_STROKE,
			strokeLinecap: "round", strokeLinejoin: "round",
			"aria-hidden": "true", focusable: "false", "data-pharos-mark": "1",
			style: { flex: "none" }
		},
			React.createElement("circle", { cx: PHAROS_MARK_LAMP.cx, cy: PHAROS_MARK_LAMP.cy, r: PHAROS_MARK_LAMP.r, fill: "currentColor", stroke: "none" }),
			React.createElement("path", { d: PHAROS_MARK_BALCONY, strokeWidth: PHAROS_MARK_STROKE_HEAVY }),
			React.createElement("path", { d: PHAROS_MARK_TOWER })
		);
	}

	// ---- 插件详情页运行态健康检查卡片（Issue #46：DSH v0.2.2+ plugins.detail.section 槽）----
	const isPharosPluginSubject = (subject) => {
		if (!subject || typeof subject !== "object") return false;
		if ((subject.kind === "bundle" || subject.kind === "row") && subject.pkg?.name === PKG_NAME) return true;
		return subject.kind === "item" && subject.id === PKG_NAME;
	};

	function PharosPluginHealthSection(props) {
		const React = getReact();
		const colorScheme = readColorScheme(props);
		const [, setTick] = typeof React.useState === "function" ? React.useState(0) : [0, () => {}];
		if (!isPharosPluginSubject(props?.subject)) return null;

		const api = currentConfigApi();
		let cfgSnap = null;
		try {
			cfgSnap = typeof api?.config === "function" ? api.config() : (api?.config || null);
		} catch { cfgSnap = null; }
		const lang = resolveLang(cfgSnap || readLocalConfig());
		const tr = (key) => t(lang, key);
		const mapEnum = (prefix, raw, fallbackKey) => {
			if (!raw) return tr(fallbackKey);
			const s = String(raw);
			const key = prefix + s;
			const dict = STR[lang] || STR.zh;
			return Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : s;
		};
		let dbg = null;
		try { dbg = typeof api?.debug === "function" ? api.debug() : null; } catch { dbg = null; }

		const items = [
			[tr("healthPerm"), mapEnum("healthPerm_", dbg?.permission, "healthUnmounted")],
			[tr("healthSse"), mapEnum("healthSse_", dbg?.sse, "healthUnmounted")],
			[tr("healthConfigSource"), mapEnum("healthSrc_", dbg?.configSource, "healthUnknown")],
			[tr("healthWinNative"), dbg ? (dbg.desktopNativeNotifications ? tr("healthWinEnabled") : tr("healthWinStandard")) : tr("healthUnknown")],
			[tr("healthFrames"), typeof dbg?.framesReceived === "number" ? String(dbg.framesReceived) : "0"]
		];
		return React.createElement("div", { className: "pharos-health-card", "data-pharos-health": "1", "data-pharos-theme": colorScheme || undefined },
			React.createElement("div", { className: "pharos-health-head" },
				React.createElement("span", { className: "pharos-health-title" }, tr("healthTitle")),
				React.createElement("button", { type: "button", className: "pharos-health-refresh", onClick: () => setTick((n) => n + 1) }, tr("healthRefresh"))),
			React.createElement("div", { className: "pharos-health-grid" },
				items.map((row) => React.createElement("span", { key: row[0], className: "pharos-health-item" },
					React.createElement("span", { className: "pharos-health-k" }, row[0]),
					React.createElement("span", { className: "pharos-health-v" }, row[1]))))
		);
	}

	/** 挂载「设置 → 消息通知」顶级设置分区（settings.section）。 */
	function mountSettingsSection(ctx, options = {}) {
		if (options.configApi) currentConfigApi_ = options.configApi;
		let slots;
		try {
			slots = typeof ctx?.get === "function" ? ctx.get("slots", false) : undefined;
			if (!slots && ctx) slots = ctx.slots;
		} catch { slots = undefined; }
		if (!slots || typeof slots.register !== "function") {
			console?.warn?.("[pharos-settings] slots 服务不可用，设置页跳过（通知核心不受影响）。");
			return () => undefined;
		}

		const disposers = [];
		let disposed = false;
		disposers.push(ensureStyle());
		let officialIconActive = false;
		let legacyIconCleanup = null;

		const injectSlot = (slotName, registerFn, onMissing) => {
			if (typeof slots.inject === "function") {
				try {
					const off = slots.inject(slotName, registerFn);
					if (typeof off === "function") disposers.push(off);
				} catch { onMissing?.(); }
			} else {
				onMissing?.();
			}
		};

		const registerIcon = () => {
			if (disposed) return;
			try {
				const off = slots.register({ name: SLOT_ICON_NAME, id: SLOT_ID, label: SLOT_LABEL }, PharosNavIcon);
				officialIconActive = true;
				if (legacyIconCleanup) {
					try { legacyIconCleanup(); } catch { /* 幂等 */ }
					legacyIconCleanup = null;
				}
				if (typeof off === "function") disposers.push(off);
			} catch (e) {
				console?.warn?.("[pharos-settings] settings.section.icon 注册失败：", e);
			}
		};
		injectSlot(SLOT_ICON_NAME, registerIcon);
		if (!officialIconActive && !disposed) legacyIconCleanup = installSettingsNavIcon();

		const registerView = () => {
			if (disposed) return;
			try {
				const off = slots.register({
					name: SLOT_NAME, id: SLOT_ID, order: SLOT_ORDER,
					label: () => {
						const api = currentConfigApi();
						const cur = typeof api?.config === "function" ? api.config() : readLocalConfig();
						return slotLabelOf(resolveLang(cur));
					}
				}, PharosSettingsView);
				if (typeof off === "function") disposers.push(off);
			} catch (e) {
				console?.warn?.("[pharos-settings] slots.register 失败：", e);
			}
		};
		injectSlot(SLOT_NAME, registerView, registerView);

		const registerHealth = () => {
			if (disposed) return;
			try {
				const off = slots.register({ name: SLOT_PLUGIN_DETAIL, id: SLOT_HEALTH_ID, order: SLOT_HEALTH_ORDER }, PharosPluginHealthSection);
				if (typeof off === "function") disposers.push(off);
			} catch { /* 宿主不支持 plugins.detail.section 时静默跳过 */ }
		};
		injectSlot(SLOT_PLUGIN_DETAIL, registerHealth);

		return () => {
			disposed = true;
			if (legacyIconCleanup) {
				try { legacyIconCleanup(); } catch { /* 幂等 */ }
				legacyIconCleanup = null;
			}
			for (let i = disposers.length - 1; i >= 0; i--) {
				try { disposers[i](); } catch { /* 幂等 */ }
			}
			disposers.length = 0;
		};
	}

	PharosSettingsView._internals = {
		defaultConfig,
		mergeConfig,
		draftRows,
		webhooksPayload,
		writeLocalConfig,
		pharosApiUrl,
		templatePresetOf,
		templateOfPreset,
		presetKindOf,
		normalizeTemplate,
		migrateTemplate,
		hasLegacyTemplate,
		PRESET_TEMPLATES: {
			concise: TEMPLATE_PRESET_CONCISE,
			detail: TEMPLATE_PRESET_DETAIL,
			seed: TEMPLATE_PRESET_CUSTOM_SEED,
			slackConcise: TEMPLATE_SLACK_CONCISE,
			slackDetail: TEMPLATE_SLACK_DETAIL,
			slackSeed: TEMPLATE_SLACK_SEED,
			discordConcise: TEMPLATE_DISCORD_CONCISE,
			discordDetail: TEMPLATE_DISCORD_DETAIL,
			discordSeed: TEMPLATE_DISCORD_SEED,
			plainConcise: TEMPLATE_PLAIN_CONCISE,
			plainDetail: TEMPLATE_PLAIN_DETAIL,
			plainSeed: TEMPLATE_PLAIN_SEED
		},
		STR,
		resolveLang,
		t,
		slotLabelOf,
		PharosSettingsView,
		mountSettingsSection
	};

	return { mountSettingsSection, _internals: PharosSettingsView._internals, version: PKG_VERSION };
	})(typeof window !== "undefined" ? window : (typeof globalThis !== "undefined" ? globalThis : this));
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
		Object.defineProperties(module.exports, {
			mountSettingsSection: { value: pharosSettingsView.mountSettingsSection },
			_internals: { value: pharosSettingsView._internals },
		});
		return module.exports;
	}
});
