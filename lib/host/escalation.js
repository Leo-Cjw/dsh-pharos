/**
 * dsh-pharos — host half: 分级升级链（Escalation Policy，#144）。
 *
 * 当桌面通知通道（SSE 可送达浏览器 / 原生 hostNotify）在线时，对配置的事件
 * 暂缓立即外发 Webhook；若在 delayMs 内未收到用户确认（打开会话、回消息、
 * 审批决策、标记已读等），则自动升级推送到目标 Webhook。
 * 无桌面通道时保持立即推送 Webhook。
 */

export const DEFAULT_ESCALATION_CONFIG = Object.freeze({
  enabled: false,
  delayMs: 180000,
  events: ['needs-you', 'error', 'watchdog'],
  webhookIds: [],
  skipImmediateWebhooks: true,
});

function stringListOf(value, fallback) {
  if (!Array.isArray(value)) return [...fallback];
  return value.filter((item) => typeof item === 'string' && item !== '');
}

export function normalizeEscalationConfig(raw, fallback = DEFAULT_ESCALATION_CONFIG) {
  const base = fallback && typeof fallback === 'object' ? fallback : DEFAULT_ESCALATION_CONFIG;
  const input = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const delayRaw = input.delayMs;
  const delayMs = typeof delayRaw === 'number' && Number.isFinite(delayRaw) && delayRaw >= 0
    ? Math.floor(delayRaw)
    : (typeof base.delayMs === 'number' && Number.isFinite(base.delayMs) && base.delayMs >= 0
      ? Math.floor(base.delayMs)
      : DEFAULT_ESCALATION_CONFIG.delayMs);
  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : base.enabled === true,
    delayMs,
    events: 'events' in input ? stringListOf(input.events, DEFAULT_ESCALATION_CONFIG.events) : stringListOf(base.events, DEFAULT_ESCALATION_CONFIG.events),
    webhookIds: 'webhookIds' in input ? stringListOf(input.webhookIds, []) : stringListOf(base.webhookIds, []),
    skipImmediateWebhooks: typeof input.skipImmediateWebhooks === 'boolean'
      ? input.skipImmediateWebhooks
      : base.skipImmediateWebhooks !== false,
  };
}

export function createEscalationManager({ getConfig, onEscalate, maxPending = 100 } = {}) {
  const pending = new Map(); // key (sessionId || frame.id) → { timer, frame }
  const cfgOf = () => normalizeEscalationConfig(getConfig?.());

  return {
    shouldDefer(frame) {
      if (!frame || typeof frame !== 'object') return false;
      const cfg = cfgOf();
      return cfg.enabled === true
        && cfg.skipImmediateWebhooks !== false
        && Array.isArray(cfg.events)
        && cfg.events.includes(frame.kind);
    },

    schedule(frame) {
      if (!frame || typeof frame !== 'object') return false;
      const cfg = cfgOf();
      if (!cfg.enabled) return false;
      const key = (typeof frame.sessionId === 'string' && frame.sessionId !== '')
        ? frame.sessionId
        : String(frame.id ?? '');
      if (key === '') return false;
      const prev = pending.get(key);
      if (prev) {
        clearTimeout(prev.timer);
        pending.delete(key);
      }
      while (pending.size >= maxPending) {
        const oldestKey = pending.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = pending.get(oldestKey);
        if (oldest) clearTimeout(oldest.timer);
        pending.delete(oldestKey);
      }
      const timer = setTimeout(() => {
        pending.delete(key);
        const latestCfg = cfgOf();
        try {
          if (typeof onEscalate === 'function') onEscalate(frame, latestCfg);
        } catch { /* contained */ }
      }, cfg.delayMs);
      timer.unref?.();
      pending.set(key, { timer, frame });
      return true;
    },

    ackSession(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return false;
      const entry = pending.get(sessionId);
      if (!entry) return false;
      clearTimeout(entry.timer);
      pending.delete(sessionId);
      return true;
    },

    ackAll() {
      const count = pending.size;
      for (const entry of pending.values()) clearTimeout(entry.timer);
      pending.clear();
      return count;
    },

    pendingCount: () => pending.size,

    dispose() {
      for (const entry of pending.values()) clearTimeout(entry.timer);
      pending.clear();
    },
  };
}
