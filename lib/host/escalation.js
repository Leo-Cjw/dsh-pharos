/**
 * dsh-pharos — host half: 分级升级链（Escalation Policy，#144）。
 *
 * 当桌面通知通道（SSE 可送达浏览器 / 原生 hostNotify）在线时，对配置的事件
 * 在 delayMs 内未收到用户确认（打开会话、回消息、审批决策、turn/end、标记已读等）
 * 时自动升级推送到目标 Webhook。
 * - skipImmediateWebhooks=true（默认）：先暂缓立即 Webhook，仅超时后推送；
 * - skipImmediateWebhooks=false：立即发送 Webhook 后仍按 delayMs 调度升级。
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
  const pending = new Map(); // eventKey → { timer, frame, sessionId }
  let seq = 0;
  const cfgOf = () => normalizeEscalationConfig(getConfig?.());
  const eventEligible = (cfg, frame) => (
    cfg.enabled === true
    && Array.isArray(cfg.events)
    && cfg.events.includes(frame.kind)
  );

  return {
    shouldSchedule(frame) {
      if (!frame || typeof frame !== 'object') return false;
      return eventEligible(cfgOf(), frame);
    },

    shouldDefer(frame) {
      if (!frame || typeof frame !== 'object') return false;
      const cfg = cfgOf();
      return eventEligible(cfg, frame) && cfg.skipImmediateWebhooks !== false;
    },

    schedule(frame) {
      if (!frame || typeof frame !== 'object') return false;
      const cfg = cfgOf();
      if (!eventEligible(cfg, frame)) return false;
      const sessionId = typeof frame.sessionId === 'string' ? frame.sessionId : '';
      const key = (typeof frame.id === 'string' && frame.id !== '')
        ? frame.id
        : `${sessionId || 'anon'}:${String(frame.kind ?? '')}:${++seq}`;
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
        if (!eventEligible(latestCfg, frame)) return;
        try {
          if (typeof onEscalate === 'function') onEscalate(frame, latestCfg);
        } catch { /* contained */ }
      }, cfg.delayMs);
      timer.unref?.();
      pending.set(key, { timer, frame, sessionId });
      return true;
    },

    reconcile() {
      const latestCfg = cfgOf();
      let cancelled = 0;
      for (const [key, entry] of [...pending.entries()]) {
        if (!eventEligible(latestCfg, entry.frame)) {
          clearTimeout(entry.timer);
          pending.delete(key);
          cancelled++;
        }
      }
      return cancelled;
    },

    ackSession(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return false;
      let cancelled = 0;
      for (const [key, entry] of [...pending.entries()]) {
        if (entry.sessionId === sessionId) {
          clearTimeout(entry.timer);
          pending.delete(key);
          cancelled++;
        }
      }
      return cancelled > 0;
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
