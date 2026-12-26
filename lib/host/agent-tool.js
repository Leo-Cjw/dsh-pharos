/**
 * dsh-pharos — host half: 智能体主动通知工具 `pharos_notify`。
 * 复用现有 dispatch 链路（受总开关、安静时段、路由与按会话冷却限制）。
 */

import { dedupeKeyOf, resolveHostLanguage, sessionIdOf, sessionTitleOf } from './frames.js';

export const AGENT_NOTIFY_COOLDOWN_MS = 10_000;
export const AGENT_NOTIFY_DELIVERY_TIMEOUT_MS = 3_000;
const VALID_LEVELS = new Set(['info', 'warn', 'error']);
const MAX_MESSAGE_LEN = 1000;
const MAX_TITLE_LEN = 128;

export function createPharosNotifyTool({
  getConfig,
  dispatch,
  locationOf = () => ({ cwd: '', branch: '' }),
  now = () => Date.now(),
  cooldownMs = AGENT_NOTIFY_COOLDOWN_MS,
  deliveryTimeoutMs = AGENT_NOTIFY_DELIVERY_TIMEOUT_MS,
} = {}) {
  const lastSentAt = new Map(); // sessionId → ts (cap 500)

  return {
    name: 'pharos_notify',
    description: 'Send a proactive desktop/webhook notification to the user via dsh-pharos (rate-limited per session). Use only for meaningful milestones, blockers, or results worth interrupting the user for.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        message: { type: 'string', description: 'Notification message text (max 1000 chars).' },
        title: { type: 'string', description: 'Optional short title (max 128 chars).' },
        level: { type: 'string', enum: ['info', 'warn', 'error'], description: 'Severity level (default info).' },
      },
      required: ['message'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          delivered: { type: 'boolean' },
          id: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['ok', 'delivered'],
      },
      render: (_args, value) => {
        if (!value || value.delivered !== true) {
          return [{ type: 'text', text: `Notification skipped (${value?.reason || 'unknown'}).` }];
        }
        return [{ type: 'text', text: `Notification sent (id: ${value.id || 'ok'}).` }];
      },
    },
    async execute(args, exec) {
      if (getConfig?.()?.agentNotifyTool === false) {
        return { ok: true, delivered: false, reason: 'disabled' };
      }
      const rawMessage = typeof args?.message === 'string' ? args.message.trim() : '';
      if (rawMessage === '') return { ok: false, delivered: false, reason: 'invalid-message' };
      const message = rawMessage.slice(0, MAX_MESSAGE_LEN);
      const rawTitle = typeof args?.title === 'string' ? args.title.trim() : '';
      const level = VALID_LEVELS.has(args?.level) ? args.level : 'info';

      const session = exec?.agent?.session;
      const sid = sessionIdOf(session) || (typeof exec?.agent?.id === 'string' && exec.agent.id !== '' ? exec.agent.id : 'agent');
      const t = now();
      const prev = lastSentAt.get(sid);
      if (prev !== undefined && cooldownMs > 0 && t - prev < cooldownMs) {
        return { ok: true, delivered: false, reason: 'rate-limited' };
      }
      const lang = resolveHostLanguage(getConfig?.()?.language);
      const sessionTitle = rawTitle !== '' ? rawTitle.slice(0, MAX_TITLE_LEN) : sessionTitleOf(session, lang === 'en' ? 'Agent notice' : '智能体提醒');
      const result = dispatch({
        kind: 'remote',
        subtype: 'agent-tool',
        severity: level,
        sessionId: sid,
        sessionTitle,
        note: message,
        ...locationOf(session, sid),
        dedupeKey: dedupeKeyOf('remote', sid, `agent-tool:${t}`),
      });
      const isEnvelope = result && typeof result === 'object'
        && ('deliveryPromise' in result || 'accepted' in result || 'delivered' in result);
      const frame = isEnvelope ? result.frame : result;
      let delivered = isEnvelope
        ? (typeof result.delivered === 'boolean' ? result.delivered : result.accepted === true)
        : Boolean(frame);
      let reason = (isEnvelope && result.reason) || '';
      if (isEnvelope && result.deliveryPromise && typeof result.deliveryPromise.then === 'function') {
        let timer = null;
        try {
          const outcome = await Promise.race([
            result.deliveryPromise,
            new Promise((resolve) => {
              timer = setTimeout(() => resolve({ delivered: false, reason: 'delivery-timeout' }), deliveryTimeoutMs);
            }),
          ]);
          delivered = outcome?.delivered === true;
          reason = outcome?.reason || '';
        } finally {
          if (timer !== null) clearTimeout(timer);
        }
      }
      if (!delivered) {
        return { ok: true, delivered: false, reason: reason || 'deduped' };
      }
      lastSentAt.set(sid, t);
      while (lastSentAt.size > 500) lastSentAt.delete(lastSentAt.keys().next().value);
      return { ok: true, delivered: true, ...(frame?.id ? { id: frame.id } : {}) };
    },
  };
}
