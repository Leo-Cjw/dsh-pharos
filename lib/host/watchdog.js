/**
 * dsh-pharos — host half: 看门狗（只告警，绝不中止 / 终止任务）。
 *
 * 三类信号：
 *   stall           —— 回合进行中，超过 stallMs 没有任何会话事件（等待审批/提问期间暂停计时）
 *   tool-loop       —— 同一工具 + 同一参数连续调用达到阈值
 *   compaction-loop —— compactionWindowMs 内压缩次数达到阈值
 * 每个 (会话, subtype) 带 cooldownMs 冷却。默认关闭。
 */

import { createHash } from 'node:crypto';
import { mapTurnEndReason, sessionIdOf as sidOf } from './frames.js';

export const DEFAULT_WATCHDOG_CONFIG = Object.freeze({
  enabled: false,
  stallMs: 300000,
  toolLoopThreshold: 5,
  compactionLoopThreshold: 3,
  compactionWindowMs: 600000,
  cooldownMs: 300000,
});

const NUMERIC_KEYS = ['stallMs', 'toolLoopThreshold', 'compactionLoopThreshold', 'compactionWindowMs', 'cooldownMs'];
const TOOL_EVENT_TYPES = new Set(['tool/call', 'tool/start']);
const COMPACTION_EVENT_TYPES = new Set(['compaction', 'compaction/end', 'compaction/applied', 'context/compacted']);
const WAITING_START_EVENTS = new Set(['approval/asked', 'user-questions/asked']);
const WAITING_CLEAR_EVENTS = new Set([
  'user/message',
  'approval/decided',
  'approval/resolved',
  'user-questions/answered',
  'assistant/message',
  'tool/result',
  'tool/end',
]);

export function normalizeWatchdogConfig(raw, fallback = DEFAULT_WATCHDOG_CONFIG) {
  const input = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = { ...DEFAULT_WATCHDOG_CONFIG, ...fallback };
  if (typeof input.enabled === 'boolean') out.enabled = input.enabled;
  for (const key of NUMERIC_KEYS) {
    const value = input[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) out[key] = value;
  }
  return out;
}

function fingerprintOf(value) {
  try { return JSON.stringify(value) ?? ''; } catch { return String(value); }
}

export function createWatchdog({
  getConfig,
  onAlert,
  now = () => Date.now(),
  checkIntervalMs = 15000,
  maxActive = 200,
  maxEntryTtlMs = 24 * 60 * 60 * 1000,
  maxStallAlerts = 3,
} = {}) {
  const active = new Map(); // sid → entry
  const cfgOf = () => normalizeWatchdogConfig(getConfig?.()?.watchdog);
  const cooledDown = (entry, subtype, cfg, t) => {
    const last = entry.lastAlertAt[subtype];
    if (last !== undefined && t - last < cfg.cooldownMs) return false;
    entry.lastAlertAt[subtype] = t;
    return true;
  };
  const pruneExpired = (t) => {
    if (!(maxEntryTtlMs > 0)) return;
    for (const [sid, entry] of active) {
      if (t - entry.lastActivityAt >= maxEntryTtlMs) active.delete(sid);
    }
  };

  const api = {
    onSessionEvent(session, event) {
      if (!event || typeof event.type !== 'string') return;
      const sid = sidOf(session);
      if (sid === '') return;
      const t = now();
      if (event.type === 'turn/start') {
        active.delete(sid); // 刷新插入顺序以支持 LRU 淘汰
        active.set(sid, {
          session, startedAt: t, lastActivityAt: t, waitingForUser: false,
          lastToolSig: '', toolRepeatCount: 0, compactionTimestamps: [], lastAlertAt: {},
          stallAlertCount: 0,
        });
        if (maxActive > 0) {
          while (active.size > maxActive) {
            const oldest = active.keys().next().value;
            if (oldest === undefined) break;
            active.delete(oldest);
          }
        }
        return;
      }
      if (event.type === 'turn/end') {
        if (mapTurnEndReason(event.data?.reason?.kind) !== null) active.delete(sid);
        return;
      }
      const entry = active.get(sid);
      if (!entry) return;
      entry.session = session;
      if (WAITING_START_EVENTS.has(event.type)) {
        entry.waitingForUser = true;
        entry.lastActivityAt = t;
        entry.stallAlertCount = 0;
      } else if (WAITING_CLEAR_EVENTS.has(event.type) || TOOL_EVENT_TYPES.has(event.type) || COMPACTION_EVENT_TYPES.has(event.type)) {
        entry.waitingForUser = false;
        entry.lastActivityAt = t;
        entry.stallAlertCount = 0;
      } else if (event.type !== 'session/title') {
        entry.lastActivityAt = t;
        entry.stallAlertCount = 0;
      }
      const cfg = cfgOf();
      if (TOOL_EVENT_TYPES.has(event.type)) {
        const data = event.data ?? {};
        const toolName = String(data.toolName ?? data.name ?? '');
        const sig = createHash('sha256')
          .update(`${toolName}:${fingerprintOf(data.args ?? data.arguments ?? data.input ?? '')}`)
          .digest('hex');
        entry.toolRepeatCount = sig === entry.lastToolSig ? entry.toolRepeatCount + 1 : 1;
        entry.lastToolSig = sig;
        if (cfg.enabled && cfg.toolLoopThreshold > 0 && entry.toolRepeatCount >= cfg.toolLoopThreshold
          && cooledDown(entry, 'tool-loop', cfg, t)) {
          onAlert({ subtype: 'tool-loop', session, sid, toolName, count: entry.toolRepeatCount, durationMs: t - entry.startedAt });
        }
      } else if (COMPACTION_EVENT_TYPES.has(event.type)) {
        entry.compactionTimestamps.push(t);
        entry.compactionTimestamps = entry.compactionTimestamps.filter((ts) => t - ts <= cfg.compactionWindowMs);
        if (cfg.enabled && cfg.compactionLoopThreshold > 0 && entry.compactionTimestamps.length >= cfg.compactionLoopThreshold
          && cooledDown(entry, 'compaction-loop', cfg, t)) {
          onAlert({ subtype: 'compaction-loop', session, sid, count: entry.compactionTimestamps.length, windowMs: cfg.compactionWindowMs, durationMs: t - entry.startedAt });
        }
      }
    },
    onInteractionWaiting(sid) {
      const entry = active.get(sid);
      if (!entry) return;
      entry.waitingForUser = true;
      entry.lastActivityAt = now();
      entry.stallAlertCount = 0;
    },
    onTurnIdle(sid) { active.delete(sid); },
    scanStalls() {
      const t = now();
      pruneExpired(t);
      const cfg = cfgOf();
      if (!cfg.enabled || cfg.stallMs <= 0) return;
      for (const [sid, entry] of [...active.entries()]) {
        if (entry.waitingForUser) continue;
        const idleMs = t - entry.lastActivityAt;
        if (idleMs >= cfg.stallMs && cooledDown(entry, 'stall', cfg, t)) {
          entry.stallAlertCount = (entry.stallAlertCount || 0) + 1;
          onAlert({ subtype: 'stall', session: entry.session, sid, idleMs, durationMs: t - entry.startedAt });
          if (maxStallAlerts > 0 && entry.stallAlertCount >= maxStallAlerts) {
            active.delete(sid);
          }
        }
      }
    },
    size: () => active.size,
    dispose() {
      if (timer) clearInterval(timer);
      active.clear();
    },
  };
  const timer = checkIntervalMs > 0 ? setInterval(() => api.scanStalls(), checkIntervalMs) : null;
  if (timer && typeof timer.unref === 'function') timer.unref();
  return api;
}
