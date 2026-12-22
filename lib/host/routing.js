/**
 * dsh-pharos — host half: 每类事件开关（eventToggles）与路由规则（routingRules）。
 * 纯函数；首条命中的规则生效。路由只决定「桌面 / webhook」去向，不改帧内容。
 */

import { randomUUID } from 'node:crypto';

export const EVENT_TOGGLE_KINDS = ['done', 'error', 'interrupted', 'limit', 'needs-you', 'watchdog', 'job', 'remote', 'workflow'];
export const VALID_ROUTING_ACTIONS = new Set(['allow', 'mute', 'desktop-only', 'webhooks-only']);

const DEFAULT_DECISION = Object.freeze({ desktop: true, allowWebhooks: true, webhookIds: null, matchedRule: null });

/** 只保留已知 kind 的布尔值；缺省 = 开启。 */
export function normalizeEventToggles(raw) {
  const out = {};
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const kind of EVENT_TOGGLE_KINDS) {
    if (typeof raw[kind] === 'boolean') out[kind] = raw[kind];
  }
  return out;
}

const stringOf = (value) => (typeof value === 'string' ? value.trim() : '');
const stringList = (value) => (Array.isArray(value) ? value.filter((v) => typeof v === 'string' && v !== '') : []);

export function normalizeRoutingRules(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = typeof item.id === 'string' && item.id !== '' ? item.id : randomUUID();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: stringOf(item.name),
      enabled: item.enabled !== false,
      cwdPattern: stringOf(item.cwdPattern),
      keyword: stringOf(item.keyword),
      events: stringList(item.events).filter((k) => EVENT_TOGGLE_KINDS.includes(k)),
      action: VALID_ROUTING_ACTIONS.has(item.action) ? item.action : 'allow',
      webhookIds: stringList(item.webhookIds),
    });
  }
  return out;
}

const splitList = (value) => String(value ?? '').split(/[,\n]/).map((s) => s.trim()).filter(Boolean);

function cwdMatches(pattern, cwd) {
  const target = String(cwd ?? '').replaceAll('\\', '/').toLowerCase();
  if (target === '') return false;
  return splitList(pattern).some((raw) => {
    const p = raw.replaceAll('\\', '/').toLowerCase();
    if (!p.includes('*')) return target.includes(p);
    const re = new RegExp(p.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*'));
    return re.test(target);
  });
}

function keywordMatches(keyword, frame) {
  const haystack = [frame.sessionTitle, frame.note, frame.toolName, frame.branch].filter(Boolean).join(' ').toLowerCase();
  return splitList(keyword).some((k) => haystack.includes(k.toLowerCase()));
}

export function evaluateRouting(frame, config) {
  if (!frame || frame.kind === 'agents' || frame.kind === 'test') return { ...DEFAULT_DECISION };
  if (config?.eventToggles?.[frame.kind] === false) {
    return { desktop: false, allowWebhooks: false, webhookIds: null, matchedRule: null, reason: 'event-disabled' };
  }
  for (const rule of Array.isArray(config?.routingRules) ? config.routingRules : []) {
    if (!rule || rule.enabled === false) continue;
    const cwdPattern = stringOf(rule.cwdPattern);
    const keyword = stringOf(rule.keyword);
    const events = stringList(rule.events);
    if (cwdPattern === '' && keyword === '' && events.length === 0) continue;
    if (cwdPattern !== '' && !cwdMatches(cwdPattern, frame.cwd)) continue;
    if (keyword !== '' && !keywordMatches(keyword, frame)) continue;
    if (events.length > 0 && !events.includes(frame.kind)) continue;
    const ids = stringList(rule.webhookIds);
    const webhookIds = ids.length > 0 ? ids : null;
    switch (rule.action) {
      case 'mute': return { desktop: false, allowWebhooks: false, webhookIds: null, matchedRule: rule.id };
      case 'desktop-only': return { desktop: true, allowWebhooks: false, webhookIds: null, matchedRule: rule.id };
      case 'webhooks-only': return { desktop: false, allowWebhooks: true, webhookIds, matchedRule: rule.id };
      default: return { desktop: true, allowWebhooks: true, webhookIds, matchedRule: rule.id };
    }
  }
  return { ...DEFAULT_DECISION };
}
