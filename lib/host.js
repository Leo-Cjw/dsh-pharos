/**
 * dsh-pharos — host half apply(): event subscriptions → frame bus → SSE/webhook/hostNotify.
 * Primary: session/event; fallback: agent/*, approval/user-questions, account, jobs, workflow.
 * Cordis gating: top-level inject stays []; webServer/tools use ctx.inject, optional services use ctx.get(name, false).
 */

import { randomUUID } from 'node:crypto';
import { createStore, pharosInboxPath } from './host/store.js';
import { createWebhookSender } from './host/webhook.js';
import { registerRoutes } from './host/routes.js';
import { createWatchdog } from './host/watchdog.js';
import { createEscalationManager } from './host/escalation.js';
import { createRemoteApprovalManager, isToolBlocked } from './host/remote-approval.js';
import { buildTelegramReplyMarkup, createTelegramPoller } from './host/telegram-poller.js';
import { evaluateRouting } from './host/routing.js';
import { createHostNotifier } from './host/host-notify.js';
import { createInbox } from './host/inbox.js';
import { createPharosNotifyTool } from './host/agent-tool.js';
import { sessionCwdOf, resolveGitBranch } from './host/workspace.js';
import {
  formatDuration, agentTypeOf, isQuietNow, quietReasonOf, mapTurnEndReason, makeFrame, noteFor,
  resolveHostLanguage, sessionTitleOf, sessionIdOf, usageTokensOf, isLimitFailureCode, dedupeKeyOf,
  shouldFilterSubagentFrame,
} from './host/frames.js';
import {
  readProjectionSnapshot, diffProjection, cacheHitRateOf, tpsOf, totalTokensOf,
} from './host/stats.js';

export const HOST_DEDUPE_MS = 3000;
export const ACCOUNT_ALERT_COOLDOWN_MS = 60_000;
const TURN_STATE_STALE_MS = 60 * 60 * 1000;

/** M2.5：workflow/log 是脚本旁白，密度极高 —— 开启后按 run 限流采样（5s 一帧）。 */
const WORKFLOW_LOG_SAMPLE_MS = 5000;
/** lastLogAt 修剪阈值（与 TURN_STATE_STALE_MS 同量级）。 */
const WORKFLOW_LOG_STALE_MS = 60 * 60 * 1000;

function noop() {}

/** 帧总线：同 dedupeKey 在 dedupeMs 窗口内静默丢弃第二次（契约 §6）。 */
export function createFrameBus({ dedupeMs = HOST_DEDUPE_MS } = {}) {
  const seen = new Map();   // dedupeKey → last ts
  const listeners = new Set();
  const prune = (now) => {
    if (seen.size <= 500) return;
    for (const [key, ts] of seen) if (now - ts > dedupeMs * 10) seen.delete(key);
  };
  return {
    emit(frame) {
      const now = Date.now();
      const key = frame.dedupeKey;
      const previous = seen.get(key);
      if (previous !== undefined && now - previous < dedupeMs) return false;
      seen.set(key, now);
      prune(now);
      for (const listener of [...listeners]) {
        try { listener(frame); } catch { /* contained */ }
      }
      return true;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    size: () => seen.size,
  };
}

function loggerOf(ctx) {
  const target = ctx && ctx.logger;
  if (target && typeof target.warn === 'function') return (message) => target.warn(`[dsh-pharos] ${message}`);
  return noop;
}

/** 取可选服务；不存在/已死返回 undefined（strict=false 免硬门）。 */
function getService(ctx, name) {
  try {
    if (ctx && typeof ctx.get === 'function') return ctx.get(name, false);
  } catch { /* service unavailable */ }
  return undefined;
}

const JOB_STATUS_TEXT = {
  failed: '失败',
  killed: '被终止',
  completed: '完成',
};

const JOB_STATUS_TEXT_EN = {
  failed: 'Failed',
  killed: 'Stopped',
  completed: 'Completed',
};

const NON_NAVIGABLE_SESSION_IDS = new Set([
  'digest', 'account', 'agents', 'unknown', 'job', 'workflow', 'console', 'settings',
]);

/**
 * Host 半入口。返回 disposer；apply() 由 lib/index.js 转发。
 */
export function apply(ctx, pluginConfig = {}) {
  const log = loggerOf(ctx);
  const store = createStore(ctx);
  const webhookSender = createWebhookSender({
    log,
    ...(typeof pluginConfig.webhookLookup === 'function' ? { lookupImpl: pluginConfig.webhookLookup } : {}),
    ...(typeof pluginConfig.webhookFetch === 'function' ? { fetchImpl: pluginConfig.webhookFetch } : {}),
  });
  const bus = createFrameBus({ dedupeMs: pluginConfig.dedupeMs ?? HOST_DEDUPE_MS });
  const inboxPersistPath = pluginConfig.persistInbox === false ? null
    : typeof pluginConfig.inboxPersistPath === 'string' && pluginConfig.inboxPersistPath !== ''
      ? pluginConfig.inboxPersistPath
      : pharosInboxPath(ctx, pluginConfig.env);
  const inbox = createInbox({ persistPath: inboxPersistPath, log });
  const escalation = createEscalationManager({
    getConfig: () => store.getConfig()?.escalation,
    onEscalate: (frame, escCfg) => {
      const cfg = store.getConfig();
      if (!cfg || cfg.enabled !== true || isQuietNow(cfg, new Date())) return;
      if (!escCfg || escCfg.enabled !== true || !Array.isArray(escCfg.events) || !escCfg.events.includes(frame.kind)) return;
      if (frame.sessionId && sessionOverrides.get(frame.sessionId)?.mode === 'mute') return;
      const lang = resolveHostLanguage(cfg.language, pluginConfig.env);
      const prefix = lang === 'en' ? '[Escalated] ' : '【升级提醒】';
      const escalatedFrame = { ...frame, subtype: 'escalated', note: `${prefix}${frame.note || ''}` };
      if (escalatedFrame.remoteAction?.actionId) {
        const current = remoteApproval.get(escalatedFrame.remoteAction.actionId);
        if (!current || current.state !== 'pending') {
          delete escalatedFrame.remoteAction;
        }
      }
      const escDecision = evaluateRouting(escalatedFrame, cfg);
      if (Array.isArray(escCfg?.webhookIds) && escCfg.webhookIds.length > 0) {
        escDecision.webhookIds = escCfg.webhookIds;
      }
      emitWebhooks(escalatedFrame, cfg, escDecision).catch((err) => log(`escalation webhook failed: ${String(err)}`));
    },
  });
  const hostNotifier = pluginConfig.hostNotifier ?? createHostNotifier({ log });
  const activeAgents = new Map(); // sid → agent (bounded 200)
  const rememberAgent = (sid, agent) => {
    if (!sid || !agent || typeof agent.cancel !== 'function') return;
    activeAgents.delete(sid);
    activeAgents.set(sid, agent);
    while (activeAgents.size > 200) activeAgents.delete(activeAgents.keys().next().value);
  };
  const cancelSessionTurn = (sid) => {
    const agentsSvc = getService(ctx, 'agents');
    const agent = (agentsSvc && typeof agentsSvc.get === 'function' ? agentsSvc.get(sid) : undefined) || activeAgents.get(sid);
    if (!agent || typeof agent.cancel !== 'function') {
      return { ok: false, error: 'active agent not found for session' };
    }
    agent.cancel({ kind: 'user' }, { keepInbox: true });
    return { ok: true };
  };
  const langOf = () => resolveHostLanguage(store.getConfig().language, pluginConfig.env);
  let telegramPoller = null;
  const remoteApproval = createRemoteApprovalManager({
    getConfig: () => store.getConfig()?.remoteApproval,
    onActionSettled: (entry, meta) => {
      try { telegramPoller?.onActionSettled(entry, meta); } catch (err) { log(`telegramPoller settle: ${String(err)}`); }
      if (meta?.source !== 'remote' || meta?.failed === true) return;
      escalation.ackSession(entry.sessionId);
      const lang = langOf();
      const ch = meta?.actor?.channel || 'web';
      const detail = entry.kind === 'approval'
        ? (meta.result === 'allowed-once'
          ? (lang === 'en' ? `Remotely allowed ${entry.toolName || 'tool'} (${ch})` : `已通过远程（${ch}）允许一次 ${entry.toolName || '工具'}`)
          : (lang === 'en' ? `Remotely rejected ${entry.toolName || 'tool'} (${ch})` : `已通过远程（${ch}）拒绝 ${entry.toolName || '工具'}`))
        : entry.kind === 'cancel'
          ? (lang === 'en' ? `Remotely cancelled active turn (${ch})` : `已通过远程（${ch}）中止当前回合`)
          : (meta.cancelled
            ? (lang === 'en' ? `Remotely dismissed question (${ch})` : `已通过远程（${ch}）取消提问`)
            : (lang === 'en' ? `Remotely answered question (${ch})` : `已通过远程（${ch}）回复提问`));
      inbox.record({
        id: randomUUID(),
        kind: 'remote',
        severity: 'info',
        sessionId: entry.sessionId,
        sessionTitle: entry.sessionTitle || entry.sessionId,
        note: detail,
        ts: Date.now(),
      }, { suppressedReason: '' });
    },
  });
  telegramPoller = createTelegramPoller({
    getConfig: () => store.getConfig(),
    remoteApproval,
    getLanguage: () => langOf(),
    ...(typeof pluginConfig.webhookLookup === 'function' ? { lookupImpl: pluginConfig.webhookLookup } : {}),
    ...(typeof (pluginConfig.telegramFetch ?? pluginConfig.webhookFetch) === 'function'
      ? { fetchImpl: pluginConfig.telegramFetch ?? pluginConfig.webhookFetch }
      : {}),
    ...(pluginConfig.telegramPollTimeoutSec !== undefined ? { pollTimeoutSec: pluginConfig.telegramPollTimeoutSec } : {}),
    ...(pluginConfig.telegramPollGapMs !== undefined ? { minLoopGapMs: pluginConfig.telegramPollGapMs } : {}),
    ...(pluginConfig.telegramRetryBaseMs !== undefined ? { retryBaseMs: pluginConfig.telegramRetryBaseMs } : {}),
    log,
  });
  telegramPoller.reconcile();
  const disposers = [() => inbox.dispose(), () => escalation.dispose(), () => remoteApproval.dispose(), () => telegramPoller.dispose(), () => activeAgents.clear()];
  let getSseClientCount = () => 0;

  /** 会话位置：cwd + git 分支（读 .git/HEAD，带短缓存）。 */
  const locationOf = (session, sid) => {
    const cwd = sessionCwdOf(session) || (sid ? turnState.get(sid)?.cwd : '') || '';
    return { cwd, branch: cwd ? resolveGitBranch(cwd) : '' };
  };

  const doneNotifyModeOf = (cfg) => {
    const m = cfg?.doneNotifyMode;
    if (m === 'off' || m === 'hidden' || m === 'always') return m;
    return cfg?.doneHiddenOnly === false ? 'always' : 'hidden';
  };

  // ---- #118 会话级 watch / mute 覆盖（内存，上限 200）----
  const sessionOverrides = new Map(); // sid → { mode, autoClearOnDone, updatedAt }
  const SESSION_OVERRIDE_CAP = 200;
  const getSessionOverrides = () => Object.fromEntries(sessionOverrides);
  const broadcastControl = (kind, payload) => {
    bus.emit({ id: randomUUID(), kind, silent: true, ts: Date.now(), dedupeKey: `${kind}:${randomUUID()}`, ...payload });
  };
  const setSessionOverride = (sid, mode, { autoClearOnDone = true } = {}) => {
    if (typeof sid !== 'string' || sid === '' || sid.length > 128) return false;
    if (mode === 'watch' || mode === 'mute') {
      sessionOverrides.delete(sid);
      sessionOverrides.set(sid, { mode, autoClearOnDone: autoClearOnDone !== false, updatedAt: Date.now() });
      while (sessionOverrides.size > SESSION_OVERRIDE_CAP) sessionOverrides.delete(sessionOverrides.keys().next().value);
      if (mode === 'mute') escalation.ackSession(sid);
    } else if (!sessionOverrides.delete(sid)) {
      return true;
    }
    broadcastControl('session-overrides', { overrides: getSessionOverrides() });
    return true;
  };

  /** 主事件 → 帧总线 → webhook 出口。返回 { frame, accepted, delivered, reason?, deliveryPromise }。 */
  const dispatchWithResult = (parts) => {
    const cfg = store.getConfig();
    const frame = makeFrame({ source: 'host', language: resolveHostLanguage(cfg.language, pluginConfig.env), ...parts });
    const decision = evaluateRouting(frame, cfg);
    if (!decision.desktop) frame.desktopSuppressed = true;
    const override = frame.sessionId ? sessionOverrides.get(frame.sessionId) : undefined;
    if (override?.mode === 'watch') frame.watchOverride = true;
    const bypassQuiet = (frame?.scheduled === true && cfg.scheduleBypassQuietHours === true) || frame.watchOverride === true;
    const suppressedReason = cfg.enabled === false
      ? 'disabled'
      : decision.reason === 'event-disabled'
        ? 'event-disabled'
        : override?.mode === 'mute'
          ? 'session-muted'
          : !decision.desktop && decision.allowWebhooks === false
            ? 'routing'
            : shouldFilterSubagentFrame(frame, cfg)
              ? 'subagent'
              : (bypassQuiet ? '' : quietReasonOf(cfg, new Date()));
    if (frame.kind === 'done' && override?.mode === 'watch' && override.autoClearOnDone !== false) {
      setSessionOverride(frame.sessionId, 'clear');
    }
    if (!bus.emit(frame)) {
      return {
        frame: null,
        accepted: false,
        reason: 'deduped',
        deliveryPromise: Promise.resolve({ delivered: false, reason: 'deduped' }),
      };
    }
    if (frame.subtype !== 'digest') inbox.record(frame, { suppressedReason });
    const browserCanAlert = hasDeliverableBrowserClient(cfg);
    const doneOffForBrowser = frame.kind === 'done' && doneNotifyModeOf(cfg) === 'off';
    const sseDelivered = suppressedReason === '' && !frame.desktopSuppressed && browserCanAlert && !doneOffForBrowser && getSseClientCount() > 0;
    const hasDesktopChannel = sseDelivered || (cfg.hostNotify === true && hostNotifier.supported && !frame.desktopSuppressed);
    const canEscalate = suppressedReason === '' && frame.silent !== true && frame.subtype !== 'escalated' && hasDesktopChannel;
    const shouldScheduleEsc = canEscalate && escalation.shouldSchedule(frame);
    const deferWebhook = canEscalate && escalation.shouldDefer(frame);
    if (shouldScheduleEsc) escalation.schedule(frame);
    const webhooksPromise = deferWebhook
      ? Promise.resolve({ attempted: 0, succeeded: 0, failed: 0 })
      : emitWebhooks(frame, cfg, decision);
    const hostNotifyPromise = emitHostNotify(frame, cfg);
    const deliveryPromise = suppressedReason !== ''
      ? Promise.resolve({ delivered: false, reason: suppressedReason })
      : Promise.all([webhooksPromise, hostNotifyPromise]).then(([wh, hn]) => {
        if (sseDelivered || wh.succeeded > 0 || hn.ok) {
          return { delivered: true };
        }
        if (wh.attempted > 0 || hn.attempted) {
          return { delivered: false, reason: 'delivery-failed' };
        }
        return { delivered: false, reason: 'no-channel' };
      });
    return {
      frame,
      accepted: suppressedReason === '',
      ...(suppressedReason ? { reason: suppressedReason } : {}),
      deliveryPromise,
    };
  };

  /** 主事件 → 帧总线 → webhook 出口。返回帧（去重丢弃时为 null）。 */
  const dispatch = (parts) => dispatchWithResult(parts).frame;

  const triggerDigest = async ({ onlyQuiet = false, now = Date.now() } = {}) => {
    const lang = langOf();
    const digest = inbox.buildDigest({
      unreadOnly: true,
      language: lang,
      ...(onlyQuiet ? { suppressedReason: ['quiet-hours', 'snooze'] } : {}),
    });
    if (digest.count === 0) return { count: 0, summary: '', id: null, delivered: false, reason: 'empty' };
    let targetSessionId = '';
    for (let i = digest.items.length - 1; i >= 0; i--) {
      const candidate = digest.items[i]?.sessionId;
      if (typeof candidate === 'string' && candidate !== '' && !NON_NAVIGABLE_SESSION_IDS.has(candidate)) {
        targetSessionId = candidate;
        break;
      }
    }
    const res = dispatchWithResult({
      kind: 'remote',
      subtype: 'digest',
      sessionId: targetSessionId,
      sessionTitle: lang === 'en' ? 'Away digest' : '离开期间摘要',
      agentType: 'root',
      note: digest.summary,
      dedupeKey: dedupeKeyOf('remote', 'digest', Math.floor(now / 60000)),
    });
    const outcome = res.deliveryPromise
      ? await res.deliveryPromise
      : { delivered: res.delivered, reason: res.reason };
    if (outcome.delivered) {
      inbox.markRead(digest.items.map((it) => it.id));
    }
    return {
      count: digest.count,
      summary: digest.summary,
      id: outcome.delivered && res.frame ? res.frame.id : null,
      delivered: outcome.delivered,
      ...(outcome.reason ? { reason: outcome.reason } : {}),
    };
  };

  const digestCheckIntervalMs = pluginConfig.digestCheckIntervalMs ?? 60_000;
  let wasQuiet = isQuietNow(store.getConfig(), new Date());
  if (typeof digestCheckIntervalMs === 'number' && Number.isFinite(digestCheckIntervalMs) && digestCheckIntervalMs > 0) {
    const digestTimer = setInterval(() => {
      const cfg = store.getConfig();
      const quiet = isQuietNow(cfg, new Date());
      if (wasQuiet && !quiet && cfg.awayDigest === true) {
        Promise.resolve(triggerDigest({ onlyQuiet: true })).catch((error) => log(`away digest failed: ${String(error)}`));
      }
      wasQuiet = quiet;
    }, digestCheckIntervalMs);
    if (typeof digestTimer.unref === 'function') digestTimer.unref();
    disposers.push(() => clearInterval(digestTimer));
  }

  // ---- Issue #50: 官方实验性 IM 插件托管会话跟踪（上限 500）----
  const boundedAdd = (set, value, cap = 500) => {
    set.add(value);
    if (set.size > cap) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
  };
  const imManagedSessions = new Set();
  const markImManaged = (sid) => {
    if (typeof sid !== 'string' || sid === '') return;
    boundedAdd(imManagedSessions, sid);
  };
  const isImManagedSession = (sid) => {
    if (typeof sid !== 'string' || sid === '') return false;
    if (imManagedSessions.has(sid)) return true;
    try {
      const imSessions = getService(ctx, 'im')?.sessions;
      if (imSessions && (imSessions.of?.(sid) || imSessions.hosted?.(sid))) return true;
    } catch { /* im plugin optional */ }
    return false;
  };

  const emitWebhooks = (frame, config, decision) => {
    const empty = { attempted: 0, succeeded: 0, failed: 0 };
    const cfg = config;
    if (!cfg || cfg.enabled !== true) return Promise.resolve(empty);
    // M2.5：silent 帧进 SSE 供调试，但不打扰任何渠道 —— 含 webhook 外发。
    // 放在最前早退：否则 log 帧虽不弹通知，仍会刷屏企微/飞书/钉钉（generic 还透传整帧）。
    if (frame && frame.silent === true) return Promise.resolve(empty);
    if (frame?.sessionId && sessionOverrides.get(frame.sessionId)?.mode === 'mute') return Promise.resolve(empty);
    if (decision && decision.allowWebhooks === false) return Promise.resolve(empty);
    if (shouldFilterSubagentFrame(frame, cfg)) return Promise.resolve(empty);
    if (cfg.skipImManagedWebhooks === true && isImManagedSession(frame?.sessionId)) return Promise.resolve(empty);
    const bypassQuiet = (frame?.scheduled === true && cfg.scheduleBypassQuietHours === true) || frame?.watchOverride === true;
    if (!bypassQuiet && isQuietNow(cfg, new Date())) return Promise.resolve(empty);
    const tasks = [];
    for (const webhook of cfg.webhooks ?? []) {
      if (webhook && webhook.enabled === false) continue;
      if (!webhook || typeof webhook.url !== 'string' || webhook.url === '') continue;
      if (Array.isArray(decision?.webhookIds) && decision.webhookIds.length > 0 && !decision.webhookIds.includes(webhook.id)) continue;
      const events = webhook.events;
      if (Array.isArray(events) && events.length > 0 && !events.includes(frame.kind)) continue;
      const actionId = typeof frame?.remoteAction?.actionId === 'string' ? frame.remoteAction.actionId : '';
      let telegramReplyMarkup;
      if (webhook.channel === 'telegram' && actionId !== '' && telegramPoller.shouldAttachKeyboard(webhook)) {
        const entry = remoteApproval.get(actionId);
        if (entry && entry.state === 'pending') {
          telegramReplyMarkup = buildTelegramReplyMarkup(entry, resolveHostLanguage(cfg.language, pluginConfig.env));
        }
      }
      tasks.push(webhookSender.send(webhook, frame, {
        config: cfg,
        ...(telegramReplyMarkup ? { telegramReplyMarkup } : {}),
      }).then((res) => {
        if (actionId !== '' && telegramReplyMarkup && res?.status === 'sent' && res.telegramMessage) {
          telegramPoller.trackMessage(actionId, webhook, res.telegramMessage);
        }
        return res;
      }).catch((error) => {
        log(`webhook sender rejected: ${String(error)}`);
        return { status: 'failed' };
      }));
    }
    if (tasks.length === 0) return Promise.resolve(empty);
    return Promise.all(tasks).then((results) => {
      let succeeded = 0;
      let failed = 0;
      for (const r of results) {
        if (r && r.status === 'sent') succeeded++;
        else if (r && r.status === 'failed') failed++;
      }
      return { attempted: tasks.length, succeeded, failed };
    });
  };

  // ---- Issue #87: 浏览器在场让位（visible + toastCapable 且未过 TTL 时跳过 hostNotify）----
  const presenceTtlMs = typeof pluginConfig.presenceTtlMs === 'number' && Number.isFinite(pluginConfig.presenceTtlMs) && pluginConfig.presenceTtlMs > 0
    ? pluginConfig.presenceTtlMs
    : 15_000;
  const presenceNow = typeof pluginConfig.presenceNow === 'function' ? pluginConfig.presenceNow : () => Date.now();
  const browserClients = new Map(); // clientId → { visible, toastCapable, lastSeenAt }
  const prunePresence = (t = presenceNow()) => {
    for (const [id, entry] of browserClients) {
      if (t - entry.lastSeenAt > presenceTtlMs) browserClients.delete(id);
    }
  };
  const hasVisibleBrowserNotifier = () => {
    prunePresence();
    for (const entry of browserClients.values()) {
      if (entry.visible && entry.toastCapable) return true;
    }
    return false;
  };
  const hasAnyFocusedBrowser = () => {
    prunePresence();
    for (const entry of browserClients.values()) {
      if (entry.focused) return true;
    }
    return false;
  };
  const hasDeliverableBrowserClient = (cfg) => {
    if (cfg.sound === true || cfg.blinkFallback === true) return true;
    if (cfg.toast !== true) return false;
    prunePresence();
    if (browserClients.size === 0) return true;
    for (const entry of browserClients.values()) {
      if (entry.toastCapable || entry.visible) return true;
    }
    return false;
  };
  const reportPresence = (payload) => {
    const id = typeof payload?.clientId === 'string' ? payload.clientId.trim() : '';
    if (id === '') return hasVisibleBrowserNotifier();
    if (payload?.unload === true) {
      browserClients.delete(id);
      return hasVisibleBrowserNotifier();
    }
    browserClients.delete(id);
    const visible = payload?.visible === true;
    const focused = typeof payload?.focused === 'boolean' ? payload.focused : visible;
    browserClients.set(id, {
      visible,
      focused,
      toastCapable: payload?.toastCapable !== false,
      lastSeenAt: presenceNow(),
    });
    while (browserClients.size > 64) {
      const oldest = browserClients.keys().next().value;
      if (oldest === undefined) break;
      browserClients.delete(oldest);
    }
    return hasVisibleBrowserNotifier();
  };
  disposers.push(() => browserClients.clear());

  /** macOS / Linux 原生通知（hostNotify=true 才发；与桌面端一致遵守免打扰与子代理过滤；可见浏览器在场时让位）。 */
  const emitHostNotify = (frame, cfg) => {
    if (!cfg || cfg.enabled !== true || cfg.hostNotify !== true || !hostNotifier.supported) {
      return Promise.resolve({ attempted: false, ok: false });
    }
    if (frame.silent === true || frame.desktopSuppressed === true || frame.kind === 'agents') {
      return Promise.resolve({ attempted: false, ok: false });
    }
    if (frame.sessionId && sessionOverrides.get(frame.sessionId)?.mode === 'mute') {
      return Promise.resolve({ attempted: false, ok: false });
    }
    if (shouldFilterSubagentFrame(frame, cfg)) {
      return Promise.resolve({ attempted: false, ok: false });
    }
    const bypassQuiet = (frame.scheduled === true && cfg.scheduleBypassQuietHours === true) || frame.watchOverride === true;
    if (!bypassQuiet && isQuietNow(cfg, new Date())) {
      return Promise.resolve({ attempted: false, ok: false });
    }
    const watching = frame.watchOverride === true;
    if (frame.kind === 'done' && !watching) {
      const doneMode = doneNotifyModeOf(cfg);
      if (doneMode === 'off') {
        return Promise.resolve({ attempted: false, ok: false, skipped: true, reason: 'done-off' });
      }
      if (doneMode === 'hidden' && hasAnyFocusedBrowser()) {
        return Promise.resolve({ attempted: false, ok: false, skipped: true, reason: 'done-focused' });
      }
    }
    if (frame.kind === 'needs-you' && !watching && cfg.attentionHiddenOnly === true && hasAnyFocusedBrowser()) {
      return Promise.resolve({ attempted: false, ok: false, skipped: true, reason: 'attention-focused' });
    }
    if (cfg.toast === true && hasVisibleBrowserNotifier()) {
      return Promise.resolve({ attempted: false, ok: false, skipped: true, reason: 'browser-present' });
    }
    return hostNotifier.notify(frame, { sound: cfg.sound === true, language: resolveHostLanguage(cfg.language, pluginConfig.env) })
      .then((res) => ({ attempted: true, ok: res?.ok === true }))
      .catch((error) => {
        log(`host notify rejected: ${String(error)}`);
        return { attempted: true, ok: false };
      });
  };

  // ---- turn 计量状态（sessionId → { startedAt, tokens, baseline, scheduled }）----
  const turnState = new Map();
  const pendingScheduledSessions = new Map(); // sessionId → ts（user/message 先于 turn/start 到达时暂存）
  const consumePendingScheduled = (sid) => {
    const key = sid || 'unknown';
    if (!pendingScheduledSessions.has(key)) return false;
    pendingScheduledSessions.delete(key);
    return true;
  };
  const takeTurn = (sid) => {
    const record = turnState.get(sid);
    turnState.delete(sid);
    return record;
  };
  const pruneTurns = () => {
    const now = Date.now();
    for (const [sid, record] of turnState) {
      if (now - record.startedAt > TURN_STATE_STALE_MS) turnState.delete(sid);
    }
    for (const [sid, ts] of pendingScheduledSessions) {
      if (now - ts > TURN_STATE_STALE_MS) pendingScheduledSessions.delete(sid);
    }
  };

  /**
   * 当轮统计：投影 delta 优先、turnState 累加兜底（契约 M2）。
   * record.baseline 为 turn/start 时的投影快照；turn/end 时读 current 做差。
   * 基线缺失（插件中途启用 / 投影不可用）→ 返回 null，静默降级 v0.4（仅耗时+tokens）。
   */
  const deriveTurnStats = (session, record) => {
    if (!record || !record.baseline || !session) return null;
    const current = readProjectionSnapshot(ctx, session);
    const delta = diffProjection(record.baseline, current);
    if (!delta) return null;
    const hitRate = cacheHitRateOf(delta.tokenUsage);
    const tps = tpsOf(delta.sessionStats);
    const projectionTokens = totalTokensOf(delta.tokenUsage);
    return {
      cacheHitRate: hitRate,           // null 时 noteFor 不追加该段
      tps,                             // null 时 noteFor 不追加该段
      // tokens：投影 delta 优先，0 时回退 turnState 累加（兜底 + 交叉验证）
      tokens: projectionTokens > 0 ? projectionTokens : (record.tokens || 0),
    };
  };

  const emitTurnFrame = (kind, { session, sid, reason, record, stats, scheduled }) => {
    const now = Date.now();
    const durationMs = record ? now - record.startedAt : undefined;
    if (kind === 'done' && record) {
      const watching = sid ? sessionOverrides.get(sid)?.mode === 'watch' : false;
      const minTurnDurationMs = Math.max(0, Number(store.getConfig().minTurnDurationMs) || 0);
      if (!watching && minTurnDurationMs > 0 && durationMs < minTurnDurationMs) return null;
    }
    const rawMessage = failureMessageOf(reason);
    const tokens = stats && typeof stats.tokens === 'number' && stats.tokens > 0
      ? stats.tokens
      : (record ? record.tokens : undefined);
    const cacheHitRate = stats ? stats.cacheHitRate : undefined;
    const tps = stats ? stats.tps : undefined;
    const isScheduled = scheduled === true || record?.scheduled === true;
    const lang = langOf();
    const title = sessionTitleOf(session, lang === 'en' ? 'Session' : '会话');
    return dispatch({
      kind,
      sessionId: sid,
      sessionTitle: title,
      agentType: agentTypeOf(session),
      ...locationOf(session, sid),
      durationMs,
      tokens,
      cacheHitRate,
      tps,
      scheduled: isScheduled,
      failure: kind === 'error' || kind === 'limit'
        ? { ...(reason && reason.kind ? { code: String(reason.kind) } : {}), message: rawMessage }
        : undefined,
      note: noteFor(kind, {
        sessionTitle: title,
        durationMs,
        tokens,
        cacheHitRate,
        tps,
        message: rawMessage,
        scheduled: isScheduled,
        language: lang,
      }),
    });
  };

  /** 主信号：session/event。 */
  // ---- v0.6.1：子代理 sessionId 登记（覆盖**普通** subagent 委派）----
  //
  // 背景：浏览器半的「本地 done 路径」由 uiSession 边沿驱动，而 uiSession 只有
  // {running, pendingInteraction, completionUnread} 三字段、sessions.list 行也没有
  // origin/parentSession —— 浏览器半**判不出子代理**。host 侧能判：
  // session/event 传的是真实 session 对象，agentTypeOf 读其 header 即可。
  // 故 host 维护一份 id 集合，通过 agents 元信息帧下发（silent，不打扰任何渠道）。
  //
  // workflow 场景已由 agent-start 帧的 childId 覆盖；这里补的是**不经 workflow** 的
  // 普通 subagent 委派（agent/* 工具派生的子会话）。
  const subagentIds = new Set();
  /** 首次见到新的子代理 → 下发一次全量列表（去重后通常只有 1-3 个 id，体积可忽略）。 */
  const publishSubagentIds = () => {
    if (subagentIds.size === 0) return;
    const ids = [...subagentIds];
    // ⚠️ dedupeKey 必须随**内容**变化：makeFrame 的默认 key 是 `agents:agents`，
    // 而 bus 有 dedupeMs(3s) 去重 —— 固定 key 会让第二次新增子代理的帧被静默丢弃，
    // 浏览器半就永远收不到扩充后的列表。用列表长度 + 末位 id 参与 key。
    const stamp = `${ids.length}:${ids[ids.length - 1]}`;
    dispatch({ kind: 'agents', silent: true, sessionId: 'agents', sessionTitle: 'agents',
      agentType: 'root', note: '子代理登记', subagentSessionIds: ids,
      dedupeKey: `agents:registry:${stamp}` });
  };
  /** 见到 session 就登记（只对子代理，且只广播新增）。返回是否新增。 */
  const noteSessionAgent = (session) => {
    if (agentTypeOf(session) !== 'subagent') return false;
    const sid = sessionIdOf(session);
    if (sid === '' || subagentIds.has(sid)) return false;
    boundedAdd(subagentIds, sid);
    publishSubagentIds();
    return true;
  };

  // ---- 看门狗：只告警，不中止任务 ----
  const watchdog = createWatchdog({
    getConfig: () => store.getConfig(),
    checkIntervalMs: pluginConfig.watchdogIntervalMs ?? 15000,
    onAlert: ({ subtype, session, sid, toolName, count, idleMs, windowMs, durationMs, tokens, threshold }) => {
      const lang = langOf();
      const detail = lang === 'en'
        ? (subtype === 'stall'
          ? `No progress for ${formatDuration(idleMs)}, may be stalled`
          : subtype === 'tool-loop'
            ? `Tool ${toolName || 'unknown'} called ${count} times with identical arguments, possible loop`
            : subtype === 'token-budget'
              ? `Turn used ${tokens} tokens (threshold ${threshold})`
              : subtype === 'long-turn'
                ? `Turn has been running for ${formatDuration(durationMs)} (threshold ${formatDuration(threshold)})`
                : `Context compacted ${count} times within ${formatDuration(windowMs)}, possible compaction loop`)
        : (subtype === 'stall'
          ? `已 ${formatDuration(idleMs)} 没有任何进展，可能卡住了`
          : subtype === 'tool-loop'
            ? `工具 ${toolName || '未知'} 以相同参数连续调用 ${count} 次，可能陷入循环`
            : subtype === 'token-budget'
              ? `单轮已消耗 ${tokens} tokens（阈值 ${threshold}）`
              : subtype === 'long-turn'
                ? `单轮已持续运行 ${formatDuration(durationMs)}（阈值 ${formatDuration(threshold)}）`
                : `${formatDuration(windowMs)} 内已压缩上下文 ${count} 次，可能陷入压缩循环`);
      const sessionTitle = sessionTitleOf(session, lang === 'en' ? 'Session' : '会话');
      const raCfg = store.getConfig()?.remoteApproval;
      const agentType = agentTypeOf(session);
      let remoteAction;
      if (raCfg?.enabled === true && Array.isArray(raCfg.actions) && raCfg.actions.includes('cancel') && agentType === 'root' && sid) {
        const reg = remoteApproval.register({
          kind: 'cancel',
          subtype,
          sessionId: sid,
          sessionTitle,
          reason: detail,
          onResolve: () => cancelSessionTurn(sid),
        });
        remoteAction = { actionId: reg.actionId, kind: 'cancel', ...(reg.webUrl ? { webUrl: reg.webUrl } : {}), expiresAt: reg.expiresAt };
      }
      dispatch({
        kind: 'watchdog',
        subtype,
        sessionId: sid,
        sessionTitle,
        agentType,
        ...locationOf(session, sid),
        toolName: toolName || undefined,
        durationMs,
        ...(typeof tokens === 'number' && tokens > 0 ? { tokens } : {}),
        ...(remoteAction ? { remoteAction } : {}),
        dedupeKey: dedupeKeyOf('watchdog', sid, subtype),
        note: noteFor('watchdog', { sessionTitle, detail, language: lang }),
      });
    },
  });
  disposers.push(() => watchdog.dispose());

  const onSessionEvent = (session, event) => {
    if (!event || typeof event.type !== 'string') return;
    const sid = sessionIdOf(session);
    try { watchdog.onSessionEvent(session, event); } catch (error) { log(`watchdog: ${String(error)}`); }
    // 任何事件都尝试登记（子代理的 turn/start 往往早于其它信号，漏了就再也认不出）
    try { noteSessionAgent(session); } catch (error) { log(`noteSessionAgent: ${String(error)}`); }
    switch (event.type) {
      case 'user/message': {
        if (sid) escalation.ackSession(sid);
        const key = sid || 'unknown';
        if (event.data?.source?.kind === 'im' && sid) {
          markImManaged(sid);
        }
        if (event.data?.source?.kind === 'schedule') {
          const record = turnState.get(key);
          if (record) record.scheduled = true;
          else pendingScheduledSessions.set(key, Date.now());
        } else {
          pendingScheduledSessions.delete(key);
        }
        break;
      }
      case 'turn/start': {
        if (sid) escalation.ackSession(sid);
        const key = sid || 'unknown';
        turnState.set(key, {
          startedAt: Date.now(),
          tokens: 0,
          baseline: readProjectionSnapshot(ctx, session),
          cwd: sessionCwdOf(session),
          scheduled: consumePendingScheduled(key),
        });
        break;
      }
      case 'assistant/message': {
        const delta = usageTokensOf(event.data && event.data.usage);
        const record = turnState.get(sid);
        if (record) record.tokens += delta;
        if (delta > 0 && sid) {
          try { watchdog.onTurnTokens(sid, delta); } catch (error) { log(`watchdog: ${String(error)}`); }
        }
        break;
      }
      case 'approval/decided':
      case 'approval/resolved': {
        if (sid) {
          escalation.ackSession(sid);
          const evCallId = typeof event.data?.callId === 'string' ? event.data.callId : '';
          if (evCallId !== '') {
            remoteApproval.settleSession(sid, { kinds: ['approval'], callId: evCallId, reason: 'resolved_local' });
          }
        }
        break;
      }
      case 'user-questions/answered': {
        if (sid) {
          escalation.ackSession(sid);
          const evCallId = typeof event.data?.callId === 'string' ? event.data.callId : '';
          if (evCallId !== '') {
            remoteApproval.settleSession(sid, { kinds: ['question'], callId: evCallId, reason: 'resolved_local' });
          } else {
            remoteApproval.settleSession(sid, { kinds: ['question'], onlyLateReply: true, reason: 'resolved_local' });
          }
        }
        break;
      }
      case 'turn/end': {
        if (sid) {
          escalation.ackSession(sid);
          remoteApproval.settleSession(sid, { kinds: ['approval', 'question', 'cancel'], reason: 'cancelled' });
          activeAgents.delete(sid);
        }
        pruneTurns();
        const reason = event.data && event.data.reason;
        const kind = mapTurnEndReason(reason && reason.kind);
        // ⚠️ 未知 kind 时**先返回、不消费 turn 记录**：takeTurn() 会删除记录，而
        // agent/status idle 的完成兜底正是以「记录还在」为判据（见 onAgentStatus）。
        // 先删再返回会让兜底永远失效 —— 例如遇到未知 reason.kind（0.2.1-rc.1
        // dsh-session buildForkSeed() 写入 seed 的 'forked' 非 live 事件，但对未来
        // 新增的未知 kind 仍保留 turn 记录交由 agent/status idle 兜底，issue #12）。
        if (kind === null) return; // 未知 kind → 静默不产帧，但保留记录交给兜底
        const record = takeTurn(sid);
        const scheduled = record ? record.scheduled === true : consumePendingScheduled(sid);
        const stats = deriveTurnStats(session, record);
        emitTurnFrame(kind, { session, sid, reason, record, stats, scheduled });
        break;
      }
      default: break;
    }
  };

  let unknownFallbackSeq = 0;

  const agentContextOf = (payload, meta) => {
    // 运行时事实（0.2.1-rc.1 dsh-agent-loop，asar 实据）：**所有** agent/* 事件都由
    // agentEvents() 的 `fused = (payload) => ({...payload, agent})` 统一注入 agent，
    // 而 `interface Agent { readonly id: SessionId; readonly session: Session }`
    // —— 兜底事件**能归属会话**（agent/status 的原始载荷虽只有 {status}，注入后仍带 agent）。
    // 注意 agent/turn-stopping 的 `turn` 是回合序号（数字），不是会话载体。
    const agent = payload && payload.agent;
    const session =
      (agent && agent.session) ||
      (payload && payload.session) ||
      (meta && typeof meta === 'object' && meta.session) ||
      undefined;
    const sid = sessionIdOf(session) || (agent && typeof agent.id === 'string' ? agent.id : '');
    if (sid && agent) rememberAgent(sid, agent);
    return { agent, session, sid };
  };

  /** 兜底：agent/error → error（turn/end 缺失 reason 时）。 */
  const onAgentError = (payload, meta) => {
    const { session, sid } = agentContextOf(payload, meta);
    const error = payload && payload.error;
    const message = error && (error.message || String(error));
    const record = turnState.get(sid);
    dispatch({
      kind: 'error',
      sessionId: sid || 'unknown',
      ...(sid === '' ? { dedupeKey: dedupeKeyOf('error', 'unknown', ++unknownFallbackSeq) } : {}),
      sessionTitle: sessionTitleOf(session, langOf() === 'en' ? 'Session' : '会话'),
      agentType: agentTypeOf(session),
      ...locationOf(session, sid),
      failure: { code: error && error.code ? String(error.code) : 'UNKNOWN', message: message || 'agent error' },
      durationMs: record ? Date.now() - record.startedAt : undefined,
      tokens: record ? record.tokens : undefined,
      scheduled: record?.scheduled === true,
    });
  };

  /**
   * 兜底：agent/turn-stopping → interrupted。
   *
   * 顺序事实（0.2.1-rc.1 dsh-agent-loop turn()，asar 实据）：本事件在循环内 `await dispatch.serial`
   * 派发，**早于** finally 里那次无条件的
   * `session.append('turn/end', {reason:{kind:'aborted'}})`。所以它不是「turn/end
   * 丢了才顶上」的兜底，而是**同一次中断的先到信号**。
   *
   * 为什么不会再双弹（issue #11）：turn/end 的 aborted 已归一为 interrupted
   * （见 frames.js 的 mapTurnEndReason），两个信号的 dedupeKey 都是 `interrupted:<sid>`，
   * 3000ms 窗口内后到的被丢弃 —— 用户只收到一条。
   *
   * 先到者占住去重位，turn/end 那条富帧反而被丢。所以这里必须产出**能独立承担提醒**的帧：
   * 用与 turn/end 相同的口径（deriveTurnStats）补算 cacheHitRate/tps，否则停止提醒
   * 永远缺「缓存命中 / tok/s」（实测：只带 durationMs+tokens 的兜底帧会顶掉富帧）。
   *
   * `sid === ''` 是**防御分支**（agent 恒被注入，正常运行时不可达）：硬发只能退化成
   * sessionId 'unknown'，去重键 `interrupted:unknown` 与主信号的 `interrupted:<sid>`
   * 撞不上，反而会造成两条。
   * `signal.aborted === true` 守卫保留：正常收尾（completed/max-tokens）不得误报为中断。
   */
  const onTurnStopping = (payload, meta) => {
    if (!payload || payload.signal === undefined || payload.signal === null || payload.signal.aborted !== true) return;
    const { session, sid } = agentContextOf(payload, meta);
    if (sid === '') return; // 防御分支：无法归属 → 硬发只会与主信号撞不上去重键
    // ⚠️ 不 takeTurn：记录留给 turn/end 主信号（它的统计与去重仍要这份基线）。
    const record = turnState.get(sid);
    emitTurnFrame('interrupted', { session, sid, record, stats: deriveTurnStats(session, record) });
  };

  /** 兜底：agent/request-error → limit/error（failure.code 判定）。 */
  const onRequestError = (payload, meta) => {
    const failure = payload && payload.failure;
    const code = failure && typeof failure.code === 'string' ? failure.code : '';
    const { session, sid } = agentContextOf(payload, meta);
    const kind = isLimitFailureCode(code) ? 'limit' : 'error';
    const record = turnState.get(sid);
    dispatch({
      kind,
      sessionId: sid || 'unknown',
      ...(sid === '' ? { dedupeKey: dedupeKeyOf(kind, 'unknown', ++unknownFallbackSeq) } : {}),
      sessionTitle: sessionTitleOf(session, langOf() === 'en' ? 'Session' : '会话'),
      agentType: agentTypeOf(session),
      ...locationOf(session, sid),
      failure: {
        ...(code !== '' ? { code } : {}),
        message: failure && failure.message ? String(failure.message) : 'request failed',
      },
      durationMs: record ? Date.now() - record.startedAt : undefined,
      tokens: record ? record.tokens : undefined,
      scheduled: record?.scheduled === true,
    });
  };

  /** 兜底：agent/status idle → done（仅当 turn 记录仍在：turn/end 被错过时）。 */
  const onAgentStatus = (payload, meta) => {
    if (!payload || payload.status !== 'idle') return;
    const { session, sid } = agentContextOf(payload, meta);
    if (sid === '') return; // 防御分支：与 onTurnStopping 一致，无会话归属不产 done 帧
    watchdog.onTurnIdle(sid);
    const record = turnState.get(sid);
    if (!record) return; // turn/end 已正常处理
    escalation.ackSession(sid);
    remoteApproval.settleSession(sid, { kinds: ['approval', 'question', 'cancel'], reason: 'cancelled' });
    activeAgents.delete(sid);
    turnState.delete(sid);
    const durationMs = Date.now() - record.startedAt;
    const watching = sessionOverrides.get(sid)?.mode === 'watch';
    const minTurnDurationMs = Math.max(0, Number(store.getConfig().minTurnDurationMs) || 0);
    if (!watching && minTurnDurationMs > 0 && durationMs < minTurnDurationMs) return;
    const lang = langOf();
    dispatch({
      kind: 'done',
      sessionId: sid,
      sessionTitle: sessionTitleOf(session, lang === 'en' ? 'Session' : '会话'),
      agentType: agentTypeOf(session),
      ...locationOf(session, sid),
      durationMs,
      tokens: record.tokens,
      scheduled: record.scheduled === true,
    });
  };

  /** jobs settled（jobEvents=true 时；subscribe 存在才订阅）。 */
  const onJobEvent = (event) => {
    if (store.getConfig().jobEvents !== true) return;
    if (!event || event.type !== 'settled') return;
    if (event.awaited === true) return;
    if (event.cause === 'teardown') return;
    const job = event.job && typeof event.job === 'object' ? event.job : {};
    const status = job.status;
    let kind;
    if (status === 'failed') kind = 'error';
    else if (status === 'killed') kind = 'interrupted';
    else if (status === 'completed') kind = 'job';
    else return;
    const lang = langOf();
    const label = typeof job.label === 'string' && job.label !== '' ? job.label : String(job.id ?? 'job');
    const sid = typeof job.sessionId === 'string' ? job.sessionId : (typeof job.owner === 'string' ? job.owner : 'job');
    const statusTable = lang === 'en' ? JOB_STATUS_TEXT_EN : JOB_STATUS_TEXT;
    dispatch({
      kind,
      sessionId: sid,
      sessionTitle: label,
      agentType: 'root', // job.owner 可指向子代理但无会话头可查；保守取 root
      note: noteFor(kind, {
        sessionTitle: label,
        durationMs: typeof job.startedAt === 'number' && typeof job.finishedAt === 'number'
          ? job.finishedAt - job.startedAt
          : undefined,
        message: statusTable[status] || status,
        language: lang,
      }),
      tokens: undefined,
      ts: typeof job.finishedAt === 'number' ? job.finishedAt : Date.now(),
    });
  };

  // ---- M2.5 workflow 提醒（workflow/* 是 ctx.on 顶层 emit 事件，签名二元）----
  //
  // ⚠️ 签名与 agent/* 的 (payload, meta, next) **完全不同**：
  //   workflow/phase(info: WorkflowRunInfo, title: string)
  //   workflow/log(info: WorkflowRunInfo, message: string)
  //   workflow/agent-start(info: WorkflowRunInfo, agent: WorkflowAgentInfo)
  //   workflow/agent-end(info: WorkflowRunInfo, agent: WorkflowAgentEndInfo)
  // 类型（app.asar 内 TS 声明原文）：
  //   WorkflowRunInfo = { id: WorkflowRunId; meta: WorkflowMeta }
  //   WorkflowMeta = { name; description; whenToUse?; phases? }
  //   WorkflowAgentInfo = { seq; label; phase?; childId: SessionId }
  //   WorkflowAgentEndInfo extends WorkflowAgentInfo + { outcome }
  // ⚠️ 双门不对称（同 jobEvents）：订阅门在 apply() 时读配置 → 「开」需重启才生效；
  //   回调门每次事件判 → 「关」即时生效。设置页提示须写明这个方向差异。

  /** workflow/* 的 emit 包装：异常隔离（不能因一个 handler 抛错打断事件链）。 */
  const onWorkflowEvent = (handler) => (info, arg) => {
    try { handler(info, arg); } catch (error) { log(`workflow event: ${String(error)}`); }
  };

  /**
   * 工作流名（人类可读）→ 帧的 sessionTitle。
   * ⚠️ 兜底返回空串而非「工作流」：浏览器半 notificationFor 的 workflowBody 会加
   * 「工作流『…』」前缀，兜底若也填「工作流」会渲染成「工作流『工作流』进入阶段：x」。
   * 空串时前缀退化为「工作流」单层，语义仍正确。
   */
  const workflowNameOf = (info) => {
    const name = info && info.meta && typeof info.meta.name === 'string' ? info.meta.name : '';
    return name;
  };

  // ⚠️ agentType 恒 'root'（本组四个 handler）：workflow/agent-* 语义上就是子 agent，
  //   若标 'subagent'，浏览器半 skipSubagents（默认 true）会把这组帧**整体吞掉**，
  //   导致「开了 workflowEvents 却什么都收不到」。标 'root' 是刻意取舍：
  //   ① 组能提醒（默认配置下）② 已有 workflowEvents 开关承担用户意图 ③ 再加一层
  //   「工作流子代理」过滤属新功能面，不在本轮范围。
  //   代价：设置页「跳过子代理事件」对 workflow 帧**无效**（口子已写进 README 已知限制）。
  //
  //   注：WorkflowAgentInfo.childId 是子 agent 的真实 SessionId，但 agentType 表达的是
  //   「这条通知算不算子代理打扰」，与 sessionId 语义无关，故仍取 root。

  /** workflow/phase → 'workflow' 帧（进入阶段）。 */
  const onWorkflowPhase = (info, title) => {
    if (store.getConfig().workflowEvents !== true) return;
    const lang = langOf();
    const sid = String(info?.id ?? 'workflow');
    const stage = typeof title === 'string' ? title : '';
    const detail = lang === 'en'
      ? (stage !== '' ? `Entered phase: ${stage}` : 'Entered new phase')
      : (stage !== '' ? `进入阶段：${stage}` : '进入新阶段');
    dispatch({
      kind: 'workflow',
      subtype: 'phase',
      sessionId: sid,
      sessionTitle: workflowNameOf(info),
      agentType: 'root',
      note: noteFor('workflow', { detail, language: lang }),
      // ⚠️ interactionKey 只是 dedupeKeyOf 的第三参，**不是** makeFrame 入参 ——
      //    必须先算好再作为 dedupeKey 字段传（传错名字会被解构丢弃、回落默认 key）。
      dedupeKey: dedupeKeyOf('workflow', sid, `phase:${stage}`),
    });
  };

  /** workflow/agent-start → 'workflow' 帧（启动子 agent）。 */
  const onWorkflowAgentStart = (info, agent) => {
    if (store.getConfig().workflowEvents !== true) return;
    const lang = langOf();
    const sid = agent && typeof agent.childId === 'string' ? agent.childId : String(info?.id ?? 'workflow');
    const label = agent && typeof agent.label === 'string' ? agent.label : '';
    const seq = agent && typeof agent.seq === 'number' ? agent.seq : 0;
    const detail = lang === 'en'
      ? (label !== '' ? `Started agent ${label} (#${seq})` : `Started agent #${seq}`)
      : (label !== '' ? `启动 agent ${label}（第 ${seq} 个）` : `启动第 ${seq} 个 agent`);
    dispatch({
      kind: 'workflow',
      subtype: 'agent-start',
      sessionId: sid,
      sessionTitle: workflowNameOf(info),
      agentType: 'root',
      // childId 随帧下发：浏览器半的「本地 done 路径」（uiSession running→false 边沿）
      // 拿不到子代理信息（uiSession 仅 3 字段、sessions.list 行无 origin/parentSession），
      // 故由 host 在此捎带子代理 sessionId，浏览器半存进 Set 后用于过滤。
      // ⚠️ 这是「workflow 场景的子代理」判据；普通 subagent 委派（不经 workflow）
      //    仍无法识别 —— 见 docs/sop-workflow-events.md「已知限制」（v0.6.1 再补该判据）。
      ...(typeof agent?.childId === 'string' && agent.childId !== '' ? { childId: agent.childId } : {}),
      note: noteFor('workflow', { detail, language: lang }),
      dedupeKey: dedupeKeyOf('workflow', sid, `agent-start:${seq}`),
    });
  };

  /** workflow/agent-end → 'workflow' 帧（子 agent 结束，带 outcome）。 */
  const onWorkflowAgentEnd = (info, agent) => {
    if (store.getConfig().workflowEvents !== true) return;
    const lang = langOf();
    const sid = agent && typeof agent.childId === 'string' ? agent.childId : String(info?.id ?? 'workflow');
    const label = agent && typeof agent.label === 'string' ? agent.label : '';
    const seq = agent && typeof agent.seq === 'number' ? agent.seq : 0;
    const outcome = agent && typeof agent.outcome === 'string' ? agent.outcome : '';
    const detail = lang === 'en'
      ? (label !== ''
        ? `Agent ${label} finished (${outcome || 'done'})`
        : `Agent finished (${outcome || 'done'})`)
      : (label !== ''
        ? `agent ${label} 结束（${outcome || '已结束'}）`
        : `agent 结束（${outcome || '已结束'}）`);
    dispatch({
      kind: 'workflow',
      subtype: 'agent-end',
      sessionId: sid,
      sessionTitle: workflowNameOf(info),
      agentType: 'root',
      note: noteFor('workflow', { detail, language: lang }),
      dedupeKey: dedupeKeyOf('workflow', sid, `agent-end:${seq}`),
    });
  };

  /**
   * workflow/log → 'workflow' 帧 + silent。
   * 三层防护（§3.9）：① 默认不订阅（零开销，见下方 subscribe 门）② 开启时 5s/rund 限流
   * ③ silent 标记兜底（不弹通知、不外发 webhook）。
   */
  const lastLogAt = new Map(); // runId → ts
  const pruneLog = () => {
    const now = Date.now();
    for (const [runId, ts] of lastLogAt) {
      if (now - ts > WORKFLOW_LOG_STALE_MS) lastLogAt.delete(runId);
    }
  };
  const onWorkflowLog = (info, message) => {
    if (store.getConfig().workflowLog !== true) return;
    const sid = String(info?.id ?? 'workflow');
    const now = Date.now();
    pruneLog();
    if (now - (lastLogAt.get(sid) ?? 0) < WORKFLOW_LOG_SAMPLE_MS) return;
    lastLogAt.set(sid, now);
    const text = typeof message === 'string' ? message : '';
    dispatch({
      kind: 'workflow',
      subtype: 'log',
      silent: true,
      sessionId: sid,
      sessionTitle: workflowNameOf(info),
      agentType: 'root',
      note: noteFor('workflow', { detail: text, language: langOf() }),
      dedupeKey: dedupeKeyOf('workflow', sid, 'log'),
    });
  };

  // ---- Issue #38: Host-side needs-you 帧（approval/request & user-questions/request）----
  const onApprovalRequest = (req, meta) => {
    const lang = langOf();
    const { session, sid } = agentContextOf(req, meta);
    const sessionTitle = sessionTitleOf(session, lang === 'en' ? 'Session' : '会话');
    const agentType = agentTypeOf(session);
    const toolName = typeof req?.toolName === 'string' ? req.toolName : '';
    const dispPrimary = lang === 'en' ? req?.displayReason?.en : req?.displayReason?.zh;
    const dispFallback = lang === 'en' ? req?.displayReason?.zh : req?.displayReason?.en;
    const reason = typeof req?.reason === 'string' && req.reason !== ''
      ? req.reason
      : (typeof dispPrimary === 'string' && dispPrimary !== ''
        ? dispPrimary
        : (typeof dispFallback === 'string' ? dispFallback : ''));
    watchdog.onInteractionWaiting(sid);
    const callId = typeof req?.callId === 'string' && req.callId !== '' ? req.callId : '';
    const interactionKey = callId ? `approval:${callId}` : `approval:${toolName || 'tool'}`;
    const detail = lang === 'en'
      ? (toolName
        ? `Approve ${toolName}${reason ? ` (${reason})` : ''}`
        : (reason ? `Approval request (${reason})` : 'Approval request'))
      : (toolName
        ? `审批 ${toolName}${reason ? `（${reason}）` : ''}`
        : (reason ? `审批请求（${reason}）` : '审批请求'));
    const record = sid ? turnState.get(sid) : undefined;
    const scheduled = record?.scheduled === true;
    const extra = meta?.__pharosRemoteAction ? { remoteAction: meta.__pharosRemoteAction } : {};
    dispatch({
      kind: 'needs-you',
      subtype: 'approval',
      sessionId: sid || 'unknown',
      sessionTitle,
      agentType,
      ...locationOf(session, sid),
      toolName: toolName || undefined,
      reason: reason || undefined,
      scheduled,
      ...extra,
      dedupeKey: dedupeKeyOf('needs-you', sid, interactionKey),
      note: noteFor('needs-you', { sessionTitle, detail, scheduled, language: lang }),
    });
    return { sid, sessionTitle, callId, toolName, reason };
  };

  const onUserQuestionsRequest = (request, meta) => {
    const lang = langOf();
    const { session, sid } = agentContextOf(request, meta);
    const sessionTitle = sessionTitleOf(session, lang === 'en' ? 'Session' : '会话');
    const agentType = agentTypeOf(session);
    watchdog.onInteractionWaiting(sid);
    const questions = Array.isArray(request?.questions) ? request.questions : [];
    const isPlanReview = questions.some((q) => q?.intent?.kind === 'plan-review');
    const approvalQuestion = !isPlanReview ? questions.find((q) => q?.intent?.kind === 'approval') : undefined;
    const isApprovalIntent = Boolean(approvalQuestion);
    const hasBlockingTimeout = Boolean(request?.timeout?.id);
    const qTexts = questions
      .map((q) => (typeof q?.question === 'string' ? q.question.trim() : ''))
      .filter(Boolean);
    const firstQ = qTexts[0] || '';
    const callId = request?.wait?.callId || request?.timeout?.id || questions[0]?.id || '';
    const subtype = isPlanReview ? 'plan-review' : (isApprovalIntent ? 'approval' : 'question');
    const interactionKey = callId
      ? `${subtype}:${callId}`
      : `${subtype}:${firstQ.slice(0, 40) || 'ask'}`;
    let detail;
    if (isPlanReview) {
      detail = lang === 'en'
        ? (firstQ ? `Plan review: ${firstQ}` : 'Plan review')
        : (firstQ ? `方案确认：${firstQ}` : '方案确认');
    } else if (isApprovalIntent) {
      const intent = approvalQuestion.intent;
      const subject = typeof intent?.subject?.name === 'string' ? intent.subject.name.trim() : '';
      const disp = intent?.display?.question;
      const dispPrimary = lang === 'en' ? disp?.en : disp?.zh;
      const dispFallback = lang === 'en' ? disp?.zh : disp?.en;
      const approvalText = (typeof dispPrimary === 'string' && dispPrimary.trim() !== ''
        ? dispPrimary.trim()
        : (typeof dispFallback === 'string' && dispFallback.trim() !== ''
          ? dispFallback.trim()
          : (typeof approvalQuestion?.question === 'string' ? approvalQuestion.question.trim() : '')));
      if (lang === 'en') {
        const label = hasBlockingTimeout ? 'Timed approval' : 'Approval';
        detail = `${label}${subject ? ` ${subject}` : ''}${approvalText ? `: ${approvalText}` : ''}`;
      } else {
        const label = hasBlockingTimeout ? '限时审批' : '审批';
        detail = `${label}${subject ? ` ${subject}` : ''}${approvalText ? `：${approvalText}` : ''}`;
      }
    } else {
      detail = lang === 'en'
        ? (firstQ ? `Question: ${firstQ}` : 'Model asked a question')
        : (firstQ ? `提问：${firstQ}` : '模型向你提问');
    }
    const record = sid ? turnState.get(sid) : undefined;
    const scheduled = record?.scheduled === true;
    const extra = meta?.__pharosRemoteAction ? { remoteAction: meta.__pharosRemoteAction } : {};
    dispatch({
      kind: 'needs-you',
      subtype,
      sessionId: sid || 'unknown',
      sessionTitle,
      agentType,
      ...locationOf(session, sid),
      question: firstQ || undefined,
      questions: qTexts.length > 0 ? qTexts : undefined,
      scheduled,
      ...extra,
      dedupeKey: dedupeKeyOf('needs-you', sid, interactionKey),
      note: noteFor('needs-you', { sessionTitle, detail, scheduled, language: lang }),
    });
    return { agent, sid, sessionTitle, callId, subtype, questions, detail };
  };

  // ---- Issue #47: DeepSeek 账号登录过期 / 需要登录告警 ----
  const accountAlertCooldownMs =
    typeof pluginConfig.accountAlertCooldownMs === 'number'
    && Number.isFinite(pluginConfig.accountAlertCooldownMs)
    && pluginConfig.accountAlertCooldownMs >= 0
      ? pluginConfig.accountAlertCooldownMs
      : ACCOUNT_ALERT_COOLDOWN_MS;
  const lastAccountAlertAt = new Map();
  const emitAccountAlert = (eventKey, parts) => {
    if (store.getConfig().accountAlerts === false) return;
    const now = Date.now();
    const prev = lastAccountAlertAt.get(eventKey);
    if (prev !== undefined && now - prev < accountAlertCooldownMs) return;
    const frame = dispatch(parts);
    if (frame) lastAccountAlertAt.set(eventKey, now);
  };
  const emitAccountKind = (eventKey, subtype, code, msgEn, msgZh, noteEn = msgEn, noteZh = msgZh) => {
    const isEn = langOf() === 'en';
    emitAccountAlert(eventKey, {
      kind: 'error',
      subtype,
      sessionId: 'account',
      sessionTitle: isEn ? 'DeepSeek Account' : 'DeepSeek 账号',
      agentType: 'root',
      dedupeKey: `error:account:${eventKey}`,
      failure: { code, message: isEn ? msgEn : msgZh },
      note: isEn ? noteEn : noteZh,
    });
  };
  const onAccountSessionExpired = () => emitAccountKind(
    'session-expired',
    'account-expired',
    'ACCOUNT_SESSION_EXPIRED',
    'DeepSeek account session expired. Please sign in again.',
    'DeepSeek 账号登录已过期，请重新登录',
    'DeepSeek account session expired. Please sign in again to resume.',
    'DeepSeek 账号登录已过期，请重新登录以恢复任务',
  );
  const onAccountSignInRequired = () => emitAccountKind(
    'sign-in-required',
    'account-sign-in',
    'ACCOUNT_SIGN_IN_REQUIRED',
    'Sign in to DeepSeek account to continue model requests.',
    '当前模型请求需要登录 DeepSeek 账号',
  );

  const subscribe = (name, listener) => {
    try {
      const dispose = ctx.on(name, listener);
      if (typeof dispose === 'function') disposers.push(dispose);
    } catch (error) {
      log(`subscribe ${name} failed: ${String(error)}`);
    }
  };

  const subscribeSafe = (name, handler, label = name) => {
    subscribe(name, (arg) => {
      try { handler(arg); } catch (error) { log(`${label}: ${String(error)}`); }
    });
  };
  subscribe('session/event', (session, event) => {
    try { onSessionEvent(session, event); } catch (error) { log(`session/event: ${String(error)}`); }
  });
  // 兼容 2 参 (req, next) 与 3 参 (payload, meta, next)；waterfall 永不拦截 next()
  const onWaterfallEvent = (handler, label = 'interaction event') => (payload, meta, next) => {
    const nextFn = typeof next === 'function' ? next : (typeof meta === 'function' ? meta : undefined);
    const metaObj = typeof meta === 'function' ? undefined : meta;
    try { handler(payload, metaObj); } catch (error) { log(`${label}: ${String(error)}`); }
    return typeof nextFn === 'function' ? nextFn() : undefined;
  };
  subscribe('agent/error', onWaterfallEvent(onAgentError, 'agent event'));
  subscribe('agent/turn-stopping', onWaterfallEvent(onTurnStopping, 'agent event'));
  // Issue #54: agent/request-error 是 2 参 waterfall (payload, next)
  // → Promise<{kind:'retry'}|undefined>；必须先 await next()，若返回 retry 不再通知，
  // 并原样返回 action。next() 的拒绝不吞，直接向上传播。
  subscribe('agent/request-error', (payload, meta, next) => {
    const nextFn = typeof next === 'function' ? next : (typeof meta === 'function' ? meta : undefined);
    const metaObj = typeof meta === 'function' ? undefined : meta;
    const notify = () => {
      try { onRequestError(payload, metaObj); } catch (error) { log(`agent event: ${String(error)}`); }
    };
    if (!nextFn) { notify(); return undefined; }
    return Promise.resolve(nextFn()).then((action) => {
      if (action?.kind !== 'retry') notify();
      return action;
    });
  });
  subscribe('agent/status', onWaterfallEvent(onAgentStatus, 'agent event'));
  const APPROVAL_FINAL = new Set(['allowed-once', 'rejected', 'cancelled']);
  subscribe('approval/request', (payload, meta, next) => {
    const nextFn = typeof next === 'function' ? next : (typeof meta === 'function' ? meta : undefined);
    const metaObj = typeof meta === 'function' ? undefined : meta;
    const raCfg = store.getConfig()?.remoteApproval;
    if (raCfg?.enabled !== true || !Array.isArray(raCfg.actions) || !raCfg.actions.includes('approval')) {
      try { onApprovalRequest(payload, metaObj); } catch (error) { log(`interaction event: ${String(error)}`); }
      return typeof nextFn === 'function' ? nextFn() : undefined;
    }
    const lang = langOf();
    const { session, sid } = agentContextOf(payload, metaObj);
    const sessionTitle = sessionTitleOf(session, lang === 'en' ? 'Session' : '会话');
    const toolName = typeof payload?.toolName === 'string' ? payload.toolName : '';
    const callId = typeof payload?.callId === 'string' ? payload.callId : '';
    const dispPrimary = lang === 'en' ? payload?.displayReason?.en : payload?.displayReason?.zh;
    const dispFallback = lang === 'en' ? payload?.displayReason?.zh : payload?.displayReason?.en;
    const reason = typeof payload?.reason === 'string' && payload.reason !== '' ? payload.reason : (dispPrimary || dispFallback || '');
    const allowApprove = !isToolBlocked(toolName, raCfg.blockedTools);
    const signal = payload?.signal;
    if (signal?.aborted) return 'cancelled';
    return new Promise((resolve) => {
      let settled = false;
      let downstreamUnavailable = false;
      let localSettleReason = null;
      let onAbort = null;
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        if (signal && onAbort) { try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ } }
        resolve(outcome);
      };
      const settleIfNoDownstream = () => {
        if (!downstreamUnavailable || !localSettleReason) return;
        finish(localSettleReason === 'cancelled' ? 'cancelled' : 'unavailable');
      };
      const reg = remoteApproval.register({
        kind: 'approval',
        subtype: 'approval',
        sessionId: sid || 'unknown',
        sessionTitle,
        callId,
        toolName,
        reason,
        allowApprove,
        onResolve: (outcome) => finish(outcome),
        onLocalSettle: (reason) => {
          localSettleReason = reason;
          settleIfNoDownstream();
        },
      });
      const remoteAction = { actionId: reg.actionId, kind: 'approval', allowApprove, ...(reg.webUrl ? { webUrl: reg.webUrl } : {}), expiresAt: reg.expiresAt };
      try { onApprovalRequest(payload, { ...(metaObj || {}), __pharosRemoteAction: remoteAction }); } catch (error) { log(`interaction event: ${String(error)}`); }
      if (signal && typeof signal.addEventListener === 'function') {
        onAbort = () => {
          finish('cancelled');
          remoteApproval.settleLocal(reg.actionId, 'cancelled');
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (typeof nextFn !== 'function') {
        downstreamUnavailable = true;
        settleIfNoDownstream();
        return;
      }
      Promise.resolve().then(() => nextFn()).then((outcome) => {
        if (APPROVAL_FINAL.has(outcome)) {
          finish(outcome);
          remoteApproval.settleLocal(reg.actionId, outcome === 'cancelled' ? 'cancelled' : 'resolved_local');
        } else {
          downstreamUnavailable = true;
          settleIfNoDownstream();
        }
      }, () => {
        downstreamUnavailable = true;
        settleIfNoDownstream();
      });
    });
  });
  subscribe('user-questions/request', (payload, meta, next) => {
    const nextFn = typeof next === 'function' ? next : (typeof meta === 'function' ? meta : undefined);
    const metaObj = typeof meta === 'function' ? undefined : meta;
    const raCfg = store.getConfig()?.remoteApproval;
    if (raCfg?.enabled !== true || !Array.isArray(raCfg.actions) || !raCfg.actions.includes('question')) {
      try { onUserQuestionsRequest(payload, metaObj); } catch (error) { log(`interaction event: ${String(error)}`); }
      return typeof nextFn === 'function' ? nextFn() : undefined;
    }
    const lang = langOf();
    const { agent, session, sid } = agentContextOf(payload, metaObj);
    const sessionTitle = sessionTitleOf(session, lang === 'en' ? 'Session' : '会话');
    const questions = Array.isArray(payload?.questions) ? payload.questions : [];
    const isPlanReview = questions.some((q) => q?.intent?.kind === 'plan-review');
    const approvalQuestions = !isPlanReview ? questions.filter((q) => q?.intent?.kind === 'approval') : [];
    const approvalQ = approvalQuestions[0];
    const subtype = isPlanReview ? 'plan-review' : (approvalQ ? 'approval' : 'question');
    const subject = typeof approvalQ?.intent?.subject?.name === 'string' ? approvalQ.intent.subject.name.trim() : '';
    const allowApprove = approvalQuestions.every((q) => {
      const name = typeof q?.intent?.subject?.name === 'string' ? q.intent.subject.name.trim() : '';
      return !isToolBlocked(name, raCfg.blockedTools);
    });
    const callId = payload?.wait?.callId || payload?.timeout?.id || questions[0]?.id || '';
    const signal = payload?.signal;
    if (signal?.aborted) return Promise.reject(Object.assign(new Error('Aborted'), { code: 'ASK_ABORTED' }));
    return new Promise((resolve, reject) => {
      let settled = false;
      let noProviderError = null;
      let localSettleReason = null;
      let onAbort = null;
      const finishOk = (val) => {
        if (settled) return;
        settled = true;
        if (signal && onAbort) { try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ } }
        resolve(val);
      };
      const finishErr = (err) => {
        if (settled) return;
        settled = true;
        if (signal && onAbort) { try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ } }
        reject(err);
      };
      const settleIfNoDownstream = () => {
        if (!noProviderError || !localSettleReason) return;
        if (localSettleReason === 'cancelled') {
          finishErr(Object.assign(new Error('Aborted'), { code: 'ASK_ABORTED' }));
        } else {
          finishErr(noProviderError);
        }
      };
      const reg = remoteApproval.register({
        kind: 'question',
        subtype,
        sessionId: sid || 'unknown',
        sessionTitle,
        callId: String(callId || ''),
        toolName: subject,
        questions,
        allowApprove,
        onResolve: (ans) => finishOk(ans),
        onReject: (err) => finishErr(err),
        onLocalSettle: (reason) => {
          localSettleReason = reason;
          settleIfNoDownstream();
        },
      });
      const remoteAction = { actionId: reg.actionId, kind: 'question', subtype, allowApprove, ...(reg.webUrl ? { webUrl: reg.webUrl } : {}), expiresAt: reg.expiresAt };
      try { onUserQuestionsRequest(payload, { ...(metaObj || {}), __pharosRemoteAction: remoteAction }); } catch (error) { log(`interaction event: ${String(error)}`); }
      if (signal && typeof signal.addEventListener === 'function') {
        onAbort = () => {
          finishErr(Object.assign(new Error('Aborted'), { code: 'ASK_ABORTED' }));
          remoteApproval.settleLocal(reg.actionId, 'cancelled');
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (typeof nextFn !== 'function') {
        noProviderError = Object.assign(new Error('No user-questions provider'), { code: 'NO_PROVIDER' });
        settleIfNoDownstream();
        return;
      }
      Promise.resolve().then(() => nextFn()).then((ans) => {
        finishOk(ans);
        remoteApproval.settleLocal(reg.actionId, 'resolved_local');
      }, (err) => {
        if (err && err.code === 'NO_PROVIDER') {
          noProviderError = err;
          settleIfNoDownstream();
          return;
        }
        const uqSvc = getService(ctx, 'userQuestions');
        const waitCallId = payload?.wait?.callId;
        if (err && err.code === 'ASK_TIMED_OUT' && waitCallId && uqSvc && typeof uqSvc.answer === 'function' && agent) {
          remoteApproval.updateHandlers(reg.actionId, {
            onResolve: (lateAnswer) => uqSvc.answer(agent, waitCallId, lateAnswer),
            onReject: null,
            onLocalSettle: null,
            lateReply: true,
          });
          finishErr(err);
          return;
        }
        finishErr(err);
        remoteApproval.settleLocal(reg.actionId, 'cancelled');
      });
    });
  });

  // Issue #47: DeepSeek 账号事件（0 参 emit）
  subscribeSafe('deepseek-account/session-expired', onAccountSessionExpired, 'account event');
  subscribeSafe('deepseek-account/model-sign-in-required', onAccountSignInRequired, 'account event');

  // Issue #50: 官方实验性 IM 插件托管会话事件（未装 dsh-im 时零开销、不报错）
  subscribeSafe('im/session/created', (record) => { if (record?.sessionId) markImManaged(record.sessionId); });
  subscribeSafe('im/session/reset', (oldRecord) => { if (oldRecord?.sessionId) imManagedSessions.delete(oldRecord.sessionId); });

  // jobs 事件：可选服务，subscribe 存在 + jobEvents=true 才订。
  const jobsService = getService(ctx, 'jobs');
  if (jobsService && jobsService.events && typeof jobsService.events.subscribe === 'function') {
    if (store.getConfig().jobEvents === true) {
      try {
        const dispose = jobsService.events.subscribe({ owners: 'scope' }, (event) => {
          try { onJobEvent(event); } catch (error) { log(`jobs event: ${String(error)}`); }
        });
        if (typeof dispose === 'function') disposers.push(dispose);
      } catch (error) {
        log(`jobs subscribe failed: ${String(error)}`);
      }
    }
  }

  // M2.5 workflow 事件：双门（对齐 jobEvents 范式）。
  //   订阅门（此处，启动时读配置）→ 「开」需重启 DSH 才生效
  //   回调门（各 handler 开头）  → 「关」即时生效
  // ⚠️ workflowLog **独立于** workflowEvents 订阅（不嵌套）：两个 checkbox 视觉独立，
  //   若嵌套则「只勾日志」会静默无效果、零提示。log 帧带 silent=true，即只进 SSE/Debug
  //   供观察，不打扰任何渠道 —— 这是「独立开启」仍然安全的原因。
  if (store.getConfig().workflowEvents === true) {
    subscribe('workflow/agent-start', onWorkflowEvent(onWorkflowAgentStart));
    subscribe('workflow/agent-end', onWorkflowEvent(onWorkflowAgentEnd));
    subscribe('workflow/phase', onWorkflowEvent(onWorkflowPhase));
  }
  // log 密度极高，单独一门：默认不订阅 = 零开销
  if (store.getConfig().workflowLog === true) {
    subscribe('workflow/log', onWorkflowEvent(onWorkflowLog));
  }

  let disposed = false;

  // webServer 路由（优雅降级：注入不可用则仅保留 bus + webhook）。
  if (ctx && typeof ctx.inject === 'function') {
    try {
      ctx.inject(['webServer'], (hostCtx) => {
        const webServer = hostCtx && hostCtx.webServer;
        if (!webServer || typeof webServer.register !== 'function') return;
        const hostText = typeof webServer.host === 'string' ? webServer.host.trim() : '';
        const origin = hostText !== '' && typeof webServer.port === 'number'
          ? `${hostText.includes(':') && !hostText.startsWith('[') ? `[${hostText}]` : hostText}:${webServer.port}`
          : null;
        try {
          const dispose = registerRoutes({
            webServer,
            store,
            bus,
            dispatch,
            dispatchWithResult,
            log,
            origin,
            listWebhookFailures: () => webhookSender.listFailures(),
            clearWebhookFailures: () => webhookSender.clearFailures(),
            testWebhook: async (candidate) => {
              const cfg = store.getConfig();
              const lang = resolveHostLanguage(cfg.language, pluginConfig.env);
              const sample = makeFrame({
                kind: 'test',
                sessionId: 'test',
                sessionTitle: lang === 'en' ? 'Webhook test' : 'Webhook 测试',
                note: lang === 'en' ? 'Test notification from dsh-pharos' : '来自 dsh-pharos 的测试通知',
                durationMs: 12300,
                tokens: 1280,
                cacheHitRate: 0.72,
                tps: 42.5,
                cwd: '/workspace/demo-app',
                branch: 'main',
                language: lang,
              });
              return webhookSender.test(candidate, sample, { config: cfg });
            },
            inbox,
            triggerDigest,
            hostNotifySupported: hostNotifier.supported,
            hostPlatform: hostNotifier.platform,
            reportPresence,
            getSubagentIds: () => [...subagentIds],
            getSessionOverrides,
            setSessionOverride,
            remoteApproval,
            ackEscalation: (sid) => (sid ? escalation.ackSession(sid) : escalation.ackAll()),
            onConfigUpdated: () => { escalation.reconcile(); telegramPoller.reconcile(); },
          });
          if (disposed) {
            if (typeof dispose === 'function') {
              try { dispose(); } catch { /* already disposed */ }
            }
          } else {
            if (typeof dispose?.sseClientCount === 'function') {
              getSseClientCount = dispose.sseClientCount;
            }
            disposers.push(dispose);
          }
        } catch (error) {
          log(`routes register failed: ${String(error)}`);
        }
      });
    } catch (error) {
      log(`webServer inject failed: ${String(error)}`);
    }
  }

  // 智能体主动通知工具 pharos_notify（可选服务，惰性注入）
  if (store.getConfig().agentNotifyTool !== false && ctx && typeof ctx.inject === 'function') {
    try {
      ctx.inject(['tools'], (hostCtx) => {
        if (disposed) return;
        const tools = hostCtx && hostCtx.tools;
        if (!tools || typeof tools.register !== 'function') return;
        try {
          const tool = createPharosNotifyTool({
            getConfig: () => store.getConfig(),
            dispatch: dispatchWithResult,
            locationOf,
          });
          const dispose = tools.register(tool);
          if (disposed) {
            if (typeof dispose === 'function') {
              try { dispose(); } catch { /* already disposed */ }
            }
          } else if (typeof dispose === 'function') {
            disposers.push(dispose);
          }
        } catch (error) {
          log(`pharos_notify register failed: ${String(error)}`);
        }
      });
    } catch (error) {
      log(`tools inject failed: ${String(error)}`);
    }
  }

  return () => {
    disposed = true;
    try { webhookSender.dispose(); } catch { /* already disposed */ }
    for (const dispose of [...disposers].reverse()) {
      try { dispose(); } catch { /* already disposed */ }
    }
    store.dispose();
  };
}

/** guest appearance: session/event reason 里的 error 详情文本化（尽力而为），
 *  仅取真实错误文本；reason.kind 本身不算消息。 */
function failureMessageOf(reason) {
  if (!reason) return '';
  if (typeof reason === 'string') return reason;
  const error = reason && (reason.error ?? reason.reason);
  if (typeof error === 'string' && error !== '') return error;
  const message = error && error.message;
  if (typeof message === 'string' && message !== '') return message;
  if (typeof reason.message === 'string' && reason.message !== '') return reason.message;
  return '';
}