/**
 * dsh-pharos — host half: 双向远程审批与操作内核（#148）。
 *
 * 对齐本机 DSH app.asar 核实契约：
 *   - approval/request waterfall → 字符串 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'
 *   - user-questions/request waterfall → { answers: [{ id, selected, custom? }] } 或抛 UserQuestionError(code='ASK_CANCELLED')
 *   - 回合中止 → agent.cancel({ kind: 'user' }, { keepInbox: true })
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const REMOTE_ACTION_KINDS = Object.freeze(['approval', 'question', 'cancel']);

export const DEFAULT_REMOTE_APPROVAL_CONFIG = Object.freeze({
  enabled: false,
  actions: ['approval', 'question', 'cancel'],
  ttlMs: 300000,
  blockedTools: [],
  webEnabled: false,
  remoteBaseUrl: '',
  telegramEnabled: false,
  telegramWebhookId: '',
  telegramAllowedUserIds: [],
});

const SETTLED_HISTORY_CAP = 100;

export function normalizeRemoteBaseUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  let parsed;
  try { parsed = new URL(trimmed); } catch { return ''; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (parsed.username !== '' || parsed.password !== '') return '';
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

function normalizeStringList(value, fallback, max = 100) {
  if (!Array.isArray(value)) return [...fallback];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    const str = typeof item === 'number' && Number.isFinite(item)
      ? String(item)
      : (typeof item === 'string' ? item.trim() : '');
    if (str === '' || seen.has(str)) continue;
    seen.add(str);
    out.push(str);
    if (out.length >= max) break;
  }
  return out;
}

export function normalizeRemoteApprovalConfig(raw, fallback = DEFAULT_REMOTE_APPROVAL_CONFIG) {
  const base = fallback && typeof fallback === 'object' ? fallback : DEFAULT_REMOTE_APPROVAL_CONFIG;
  const input = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const validActions = new Set(REMOTE_ACTION_KINDS);
  const actionsRaw = 'actions' in input ? input.actions : base.actions;
  const actions = Array.isArray(actionsRaw)
    ? [...new Set(actionsRaw.filter((a) => typeof a === 'string' && validActions.has(a)))]
    : [...DEFAULT_REMOTE_APPROVAL_CONFIG.actions];
  const ttlRaw = input.ttlMs;
  const baseTtl = typeof base.ttlMs === 'number' && Number.isFinite(base.ttlMs)
    ? base.ttlMs
    : DEFAULT_REMOTE_APPROVAL_CONFIG.ttlMs;
  const ttlMs = typeof ttlRaw === 'number' && Number.isFinite(ttlRaw)
    ? Math.min(3600000, Math.max(50, Math.floor(ttlRaw)))
    : Math.min(3600000, Math.max(50, Math.floor(baseTtl)));
  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : base.enabled === true,
    actions,
    ttlMs,
    blockedTools: 'blockedTools' in input
      ? normalizeStringList(input.blockedTools, [])
      : normalizeStringList(base.blockedTools, []),
    webEnabled: typeof input.webEnabled === 'boolean' ? input.webEnabled : base.webEnabled === true,
    remoteBaseUrl: 'remoteBaseUrl' in input
      ? normalizeRemoteBaseUrl(input.remoteBaseUrl)
      : normalizeRemoteBaseUrl(base.remoteBaseUrl),
    telegramEnabled: typeof input.telegramEnabled === 'boolean'
      ? input.telegramEnabled
      : base.telegramEnabled === true,
    telegramWebhookId: 'telegramWebhookId' in input
      ? (typeof input.telegramWebhookId === 'string' ? input.telegramWebhookId.trim() : '')
      : (typeof base.telegramWebhookId === 'string' ? base.telegramWebhookId.trim() : ''),
    telegramAllowedUserIds: 'telegramAllowedUserIds' in input
      ? normalizeStringList(input.telegramAllowedUserIds, [])
      : normalizeStringList(base.telegramAllowedUserIds, []),
  };
}

export function isToolBlocked(toolName, blockedTools) {
  if (typeof toolName !== 'string' || toolName.trim() === '') return false;
  if (!Array.isArray(blockedTools) || blockedTools.length === 0) return false;
  const target = toolName.trim().toLowerCase();
  for (const raw of blockedTools) {
    if (typeof raw !== 'string') continue;
    const pat = raw.trim().toLowerCase();
    if (pat === '') continue;
    if (pat.includes('*')) {
      const escaped = pat.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      if (new RegExp(`^${escaped}$`).test(target)) return true;
    } else if (pat === target) {
      return true;
    }
  }
  return false;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function snapshotOf(entry) {
  return {
    actionId: entry.actionId,
    kind: entry.kind,
    subtype: entry.subtype,
    state: entry.state,
    sessionId: entry.sessionId,
    sessionTitle: entry.sessionTitle,
    callId: entry.callId,
    toolName: entry.toolName,
    reason: entry.reason,
    questions: entry.questions,
    allowApprove: entry.allowApprove,
    createdAt: entry.createdAt,
    expiresAt: entry.expiresAt,
  };
}

function optionLabelOf(opt) {
  if (typeof opt === 'string') return opt;
  if (opt && typeof opt === 'object' && typeof opt.label === 'string') return opt.label;
  return '';
}

function normalizeQuestionPayload(entry, payload) {
  if (payload?.cancelled === true) {
    return { ok: true, cancelled: true, result: { cancelled: true } };
  }
  const questions = Array.isArray(entry.questions) ? entry.questions : [];
  if (questions.length === 0) {
    return { ok: false, code: 'INVALID_PAYLOAD', error: 'no questions registered for action' };
  }
  const firstQ = questions[0];
  const intent = firstQ?.intent;
  if (intent?.kind === 'approval' && questions.length === 1 && !Array.isArray(payload?.answers)) {
    const decision = payload?.decision;
    if (decision !== 'approve' && decision !== 'reject') {
      return { ok: false, code: 'INVALID_PAYLOAD', error: 'decision must be approve or reject' };
    }
    if (decision === 'approve' && entry.allowApprove === false) {
      return { ok: false, code: 'BLOCKED_TOOL', error: 'tool is blocked from remote approval' };
    }
    const label = decision === 'approve' ? intent.approve : intent.reject;
    return { ok: true, cancelled: false, result: { answers: [{ id: firstQ.id, selected: [label] }] } };
  }
  if (intent?.kind === 'plan-review' && !Array.isArray(payload?.answers)) {
    const decision = payload?.decision;
    if (decision !== 'approve' && decision !== 'revise') {
      return { ok: false, code: 'INVALID_PAYLOAD', error: 'decision must be approve or revise' };
    }
    if (decision === 'approve') {
      // plan-mode strictly requires selected=[approve] and custom===undefined
      return { ok: true, cancelled: false, result: { answers: [{ id: firstQ.id, selected: [intent.approve] }] } };
    }
    const opts = Array.isArray(firstQ.options) ? firstQ.options.map(optionLabelOf).filter(Boolean) : [];
    const reviseLabel = opts.find((l) => l !== intent.approve) || '';
    const custom = typeof payload?.custom === 'string' && payload.custom.trim() !== '' ? payload.custom.trim() : undefined;
    const item = { id: firstQ.id, selected: reviseLabel ? [reviseLabel] : [] };
    if (custom !== undefined) item.custom = custom;
    return { ok: true, cancelled: false, result: { answers: [item] } };
  }

  // General explicit answers array
  if (!Array.isArray(payload?.answers) || payload.answers.length !== questions.length) {
    return { ok: false, code: 'INVALID_PAYLOAD', error: 'answers must cover every question' };
  }
  const byId = new Map();
  for (const ans of payload.answers) {
    if (!ans || typeof ans !== 'object' || typeof ans.id !== 'string' || ans.id === '' || byId.has(ans.id)) {
      return { ok: false, code: 'INVALID_PAYLOAD', error: 'invalid or duplicate answer id' };
    }
    byId.set(ans.id, ans);
  }
  const normalizedAnswers = [];
  for (const q of questions) {
    const ans = byId.get(q.id);
    if (!ans) return { ok: false, code: 'INVALID_PAYLOAD', error: `missing answer for question ${q.id}` };
    const selected = Array.isArray(ans.selected)
      ? ans.selected.filter((s) => typeof s === 'string' && s !== '')
      : [];
    const custom = typeof ans.custom === 'string' && ans.custom.trim() !== '' ? ans.custom.trim() : undefined;
    const opts = Array.isArray(q.options) ? q.options.map(optionLabelOf).filter(Boolean) : [];
    if (opts.length > 0) {
      const optSet = new Set(opts);
      for (const s of selected) {
        if (!optSet.has(s)) return { ok: false, code: 'INVALID_PAYLOAD', error: `unknown option: ${s}` };
      }
    }
    if (!q.multiSelect && selected.length > 1) {
      return { ok: false, code: 'INVALID_PAYLOAD', error: `multiple selections not allowed for ${q.id}` };
    }
    if (selected.length === 0 && custom === undefined) {
      return { ok: false, code: 'INVALID_PAYLOAD', error: `empty answer for ${q.id}` };
    }
    if (q.intent?.kind === 'approval' && selected.includes(q.intent.approve) && entry.allowApprove === false) {
      return { ok: false, code: 'BLOCKED_TOOL', error: 'tool is blocked from remote approval' };
    }
    const item = { id: q.id, selected };
    if (custom !== undefined) item.custom = custom;
    normalizedAnswers.push(item);
  }
  return { ok: true, cancelled: false, result: { answers: normalizedAnswers } };
}

export function createRemoteApprovalManager({
  getConfig,
  onActionSettled,
  now = () => Date.now(),
  maxPending = 100,
  signingKey = randomBytes(32),
} = {}) {
  const pending = new Map(); // actionId → entry
  const settled = new Map(); // actionId → public snapshot
  const cfgOf = () => normalizeRemoteApprovalConfig(getConfig?.());

  const signAction = (actionId) => createHmac('sha256', signingKey).update(String(actionId)).digest('base64url');

  const verifySignature = (actionId, sig) => {
    if (typeof actionId !== 'string' || actionId === '' || typeof sig !== 'string' || sig === '') return false;
    const expected = Buffer.from(signAction(actionId), 'utf8');
    const actual = Buffer.from(sig, 'utf8');
    if (expected.length !== actual.length) return false;
    return timingSafeEqual(expected, actual);
  };

  const buildWebUrl = (actionId) => {
    const cfg = cfgOf();
    if (!cfg.enabled || !cfg.webEnabled || !cfg.remoteBaseUrl) return '';
    return `${cfg.remoteBaseUrl}/pharos/api/remote/action/${encodeURIComponent(actionId)}?sig=${encodeURIComponent(signAction(actionId))}`;
  };

  const archive = (entry) => {
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
    pending.delete(entry.actionId);
    settled.delete(entry.actionId);
    settled.set(entry.actionId, snapshotOf(entry));
    while (settled.size > SETTLED_HISTORY_CAP) {
      settled.delete(settled.keys().next().value);
    }
  };

  const finishLocal = (entry, reason) => {
    if (!pending.has(entry.actionId) || entry.state !== 'pending') return false;
    entry.state = reason;
    archive(entry);
    try { onActionSettled?.(snapshotOf(entry), { source: 'local', reason }); } catch { /* contained */ }
    if (reason === 'expired') {
      try { entry.onExpire?.(); } catch { /* contained */ }
    }
    return true;
  };

  return {
    signAction,
    verifySignature,
    buildWebUrl,

    register(spec) {
      const cfg = cfgOf();
      const createdAt = now();
      const ttlMs = typeof spec?.ttlMs === 'number' && Number.isFinite(spec.ttlMs) && spec.ttlMs > 0
        ? Math.floor(spec.ttlMs)
        : cfg.ttlMs;
      const expiresAt = createdAt + ttlMs;
      const actionId = randomBytes(12).toString('base64url'); // 16 chars (fits Telegram 64B callback_data)
      while (pending.size >= maxPending) {
        const oldest = pending.values().next().value;
        if (!oldest) break;
        finishLocal(oldest, 'expired');
      }
      const entry = {
        actionId,
        kind: spec.kind,
        subtype: typeof spec.subtype === 'string' ? spec.subtype : '',
        state: 'pending',
        sessionId: typeof spec.sessionId === 'string' ? spec.sessionId : '',
        sessionTitle: typeof spec.sessionTitle === 'string' ? spec.sessionTitle : '',
        callId: typeof spec.callId === 'string' ? spec.callId : '',
        toolName: typeof spec.toolName === 'string' ? spec.toolName : '',
        reason: typeof spec.reason === 'string' ? spec.reason : '',
        questions: Array.isArray(spec.questions) ? spec.questions : [],
        allowApprove: spec.allowApprove !== false,
        createdAt,
        expiresAt,
        onResolve: typeof spec.onResolve === 'function' ? spec.onResolve : null,
        onReject: typeof spec.onReject === 'function' ? spec.onReject : null,
        onExpire: typeof spec.onExpire === 'function' ? spec.onExpire : null,
        timer: null,
      };
      entry.timer = setTimeout(() => { finishLocal(entry, 'expired'); }, ttlMs);
      entry.timer.unref?.();
      pending.set(actionId, entry);
      return { actionId, sig: signAction(actionId), webUrl: buildWebUrl(actionId), expiresAt, entry: snapshotOf(entry) };
    },

    updateHandlers(actionId, { onResolve, onReject, onExpire } = {}) {
      const entry = pending.get(actionId);
      if (!entry || entry.state !== 'pending') return false;
      if (typeof onResolve === 'function') entry.onResolve = onResolve;
      if (typeof onReject === 'function') entry.onReject = onReject;
      if (typeof onExpire === 'function') entry.onExpire = onExpire;
      return true;
    },

    get(actionId) {
      const live = pending.get(actionId);
      if (live) return snapshotOf(live);
      return settled.get(actionId) || null;
    },

    listPending() {
      return [...pending.values()].map(snapshotOf);
    },

    resolveRemote(actionId, payload = {}, actor = { channel: 'web' }) {
      const live = pending.get(actionId);
      if (!live || live.state !== 'pending') {
        const prev = settled.get(actionId);
        return { ok: false, code: 'GONE', state: prev?.state || 'not-found' };
      }
      if (now() >= live.expiresAt) {
        finishLocal(live, 'expired');
        return { ok: false, code: 'GONE', state: 'expired' };
      }

      let normalizedResult;
      let cancelled = false;
      if (live.kind === 'approval') {
        const decision = payload?.decision;
        if (decision !== 'allowed-once' && decision !== 'rejected') {
          return { ok: false, code: 'INVALID_PAYLOAD', error: 'decision must be allowed-once or rejected' };
        }
        if (decision === 'allowed-once' && live.allowApprove === false) {
          return { ok: false, code: 'BLOCKED_TOOL', error: 'tool is blocked from remote approval' };
        }
        normalizedResult = decision;
      } else if (live.kind === 'question') {
        const checked = normalizeQuestionPayload(live, payload);
        if (!checked.ok) return checked;
        cancelled = checked.cancelled;
        normalizedResult = checked.result;
      } else if (live.kind === 'cancel') {
        if (payload?.decision !== 'cancel') {
          return { ok: false, code: 'INVALID_PAYLOAD', error: 'decision must be cancel' };
        }
        normalizedResult = 'cancel';
      } else {
        return { ok: false, code: 'INVALID_PAYLOAD', error: `unknown action kind: ${live.kind}` };
      }

      live.state = 'resolved_remote';
      const onResolve = live.onResolve;
      const onReject = live.onReject;
      archive(live);

      let callbackError = null;
      if (cancelled) {
        const err = Object.assign(new Error('Dismissed remotely'), { code: 'ASK_CANCELLED' });
        try { onReject?.(err); } catch (e) { callbackError = e; }
      } else {
        try {
          const ret = onResolve?.(normalizedResult);
          if (live.kind === 'cancel' && ret && ret.ok === false) {
            return { ok: false, code: 'CANCEL_FAILED', error: ret.error || 'cancel failed' };
          }
        } catch (e) {
          callbackError = e;
        }
      }
      const snap = snapshotOf(live);
      try { onActionSettled?.(snap, { source: 'remote', actor, result: normalizedResult, cancelled }); } catch { /* contained */ }
      if (callbackError) {
        return { ok: false, code: 'CALLBACK_ERROR', error: String(callbackError.message ?? callbackError) };
      }
      return { ok: true, result: normalizedResult, cancelled, entry: snap };
    },

    settleLocal(actionId, reason = 'resolved_local') {
      const entry = pending.get(actionId);
      if (!entry) return false;
      return finishLocal(entry, reason);
    },

    settleSession(sessionId, { kinds, reason = 'resolved_local' } = {}) {
      if (typeof sessionId !== 'string' || sessionId === '') return 0;
      const kindSet = Array.isArray(kinds) ? new Set(kinds) : null;
      let count = 0;
      for (const entry of [...pending.values()]) {
        if (entry.sessionId !== sessionId) continue;
        if (kindSet && !kindSet.has(entry.kind)) continue;
        if (finishLocal(entry, reason)) count++;
      }
      return count;
    },

    dispose() {
      for (const entry of pending.values()) {
        if (entry.timer) clearTimeout(entry.timer);
      }
      pending.clear();
      settled.clear();
    },
  };
}

export function renderRemoteActionHtml(entry, { actionId = '', sig = '', lang = 'zh', result = null, error = '' } = {}) {
  const isEn = lang === 'en';
  const title = isEn ? 'dsh-pharos Remote Action' : 'dsh-pharos 远程操作';
  const style = [
    ':root{color-scheme:light dark;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}',
    'body{margin:0;padding:16px;background:#f6f8fa;color:#24292f}',
    '@media(prefers-color-scheme:dark){body{background:#0d1117;color:#e6edf3}.card{background:#161b22;border-color:#30363d}.detail{background:#0d1117;border-color:#30363d}}',
    '.card{max-width:520px;margin:16px auto;background:#fff;border:1px solid #d0d7de;border-radius:12px;padding:18px;box-shadow:0 2px 8px rgba(0,0,0,.06)}',
    'h1{font-size:18px;margin:0 0 8px}h2{font-size:15px;margin:12px 0 6px}',
    '.meta{font-size:13px;color:#57606a;margin:4px 0}@media(prefers-color-scheme:dark){.meta{color:#8b949e}}',
    '.detail{white-space:pre-wrap;word-break:break-word;background:#f6f8fa;border:1px solid #d8dee4;border-radius:8px;padding:10px;font-size:13px;margin:10px 0;max-height:240px;overflow:auto}',
    '.actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:16px}',
    'button{flex:1;min-width:120px;padding:10px 14px;border-radius:8px;border:1px solid transparent;font-size:14px;font-weight:600;cursor:pointer}',
    '.ok{background:#1a7f37;color:#fff}.danger{background:#cf222e;color:#fff}.sec{background:#e6edf3;color:#24292f;border-color:#d0d7de}',
    '.err{background:#ffebe9;color:#cf222e;border:1px solid #ff8182;border-radius:8px;padding:8px 10px;font-size:13px;margin:10px 0}',
    '.done{background:#dafbe1;color:#1a7f37;border:1px solid #4ac26b;border-radius:8px;padding:10px 12px;font-size:14px;margin:10px 0}',
    'textarea,input[type=text]{width:100%;box-sizing:border-box;padding:8px;border:1px solid #d0d7de;border-radius:8px;font:inherit;margin-top:6px}',
    'label.opt{display:flex;align-items:center;gap:8px;padding:6px 0;font-size:14px}',
  ].join('');

  const parts = [];
  if (error) parts.push(`<div class="err">${escapeHtml(error)}</div>`);

  if (result) {
    parts.push(`<div class="done">${escapeHtml(result)}</div>`);
  } else if (!entry) {
    parts.push(`<div class="err">${escapeHtml(isEn ? 'Action expired or not found.' : '该操作已过期或不存在。')}</div>`);
  } else if (entry.state !== 'pending') {
    const stateMap = {
      resolved_remote: isEn ? 'Already handled remotely.' : '已在远程处理。',
      resolved_local: isEn ? 'Already handled on desktop.' : '已在桌面端处理。',
      expired: isEn ? 'This action link has expired.' : '该操作链接已过期。',
      cancelled: isEn ? 'This action was cancelled.' : '该操作已取消。',
    };
    parts.push(`<div class="meta">${escapeHtml(stateMap[entry.state] || entry.state)}</div>`);
  } else {
    parts.push(`<div class="meta">${escapeHtml((isEn ? 'Session: ' : '会话：') + (entry.sessionTitle || entry.sessionId))}</div>`);
    if (entry.toolName) parts.push(`<div class="meta">${escapeHtml((isEn ? 'Tool: ' : '工具：') + entry.toolName)}</div>`);
    if (entry.reason) parts.push(`<div class="detail">${escapeHtml(entry.reason)}</div>`);
    const actionUrl = `/pharos/api/remote/action/${encodeURIComponent(actionId)}`;
    parts.push(`<form method="POST" action="${escapeHtml(actionUrl)}">`);
    parts.push(`<input type="hidden" name="sig" value="${escapeHtml(sig)}">`);

    if (entry.kind === 'approval') {
      if (entry.allowApprove === false) {
        parts.push(`<div class="err">${escapeHtml(isEn ? 'This tool is blocked from remote approval. Approve on desktop or reject here.' : '该工具被设为禁止远程放行，请回到桌面端确认或在此拒绝。')}</div>`);
      }
      parts.push('<div class="actions">');
      if (entry.allowApprove !== false) {
        parts.push(`<button class="ok" type="submit" name="decision" value="allowed-once">${escapeHtml(isEn ? 'Allow once' : '允许一次')}</button>`);
      }
      parts.push(`<button class="danger" type="submit" name="decision" value="rejected">${escapeHtml(isEn ? 'Reject' : '拒绝')}</button>`);
      parts.push('</div>');
    } else if (entry.kind === 'cancel') {
      parts.push('<div class="actions">');
      parts.push(`<button class="danger" type="submit" name="decision" value="cancel">${escapeHtml(isEn ? 'Cancel active turn' : '中止当前回合')}</button>`);
      parts.push('</div>');
    } else if (entry.kind === 'question') {
      const qs = Array.isArray(entry.questions) ? entry.questions : [];
      const firstQ = qs[0];
      const intent = firstQ?.intent;
      if (intent?.kind === 'approval' && qs.length === 1) {
        if (firstQ.detail) parts.push(`<div class="detail">${escapeHtml(firstQ.detail)}</div>`);
        if (entry.allowApprove === false) {
          parts.push(`<div class="err">${escapeHtml(isEn ? 'Blocked from remote approval.' : '该请求被设为禁止远程放行。')}</div>`);
        }
        parts.push('<div class="actions">');
        if (entry.allowApprove !== false) {
          parts.push(`<button class="ok" type="submit" name="decision" value="approve">${escapeHtml(isEn ? 'Allow' : '允许')}</button>`);
        }
        parts.push(`<button class="danger" type="submit" name="decision" value="reject">${escapeHtml(isEn ? 'Reject' : '拒绝')}</button>`);
        parts.push('</div>');
      } else if (intent?.kind === 'plan-review') {
        if (firstQ.question) parts.push(`<h2>${escapeHtml(firstQ.question)}</h2>`);
        if (firstQ.detail) parts.push(`<div class="detail">${escapeHtml(firstQ.detail)}</div>`);
        parts.push(`<textarea name="custom" rows="3" placeholder="${escapeHtml(isEn ? 'Revision feedback (optional)' : '修改意见（可选）')}"></textarea>`);
        parts.push('<div class="actions">');
        parts.push(`<button class="ok" type="submit" name="decision" value="approve">${escapeHtml(isEn ? 'Approve plan' : '批准方案')}</button>`);
        parts.push(`<button class="sec" type="submit" name="decision" value="revise">${escapeHtml(isEn ? 'Request revision' : '要求修改')}</button>`);
        parts.push(`<button class="danger" type="submit" name="cancelled" value="true">${escapeHtml(isEn ? 'Dismiss' : '取消')}</button>`);
        parts.push('</div>');
      } else {
        for (const q of qs) {
          parts.push(`<h2>${escapeHtml(q.question || '')}</h2>`);
          if (q.detail) parts.push(`<div class="detail">${escapeHtml(q.detail)}</div>`);
          const inputType = q.multiSelect ? 'checkbox' : 'radio';
          const opts = Array.isArray(q.options) ? q.options : [];
          for (const opt of opts) {
            const label = optionLabelOf(opt);
            if (!label) continue;
            parts.push(`<label class="opt"><input type="${inputType}" name="q:${escapeHtml(q.id)}" value="${escapeHtml(label)}"><span>${escapeHtml(label)}</span></label>`);
          }
          parts.push(`<input type="text" name="c:${escapeHtml(q.id)}" placeholder="${escapeHtml(isEn ? 'Custom answer (optional)' : '自定义回答（可选）')}">`);
        }
        parts.push('<div class="actions">');
        parts.push(`<button class="ok" type="submit" name="submitAnswer" value="1">${escapeHtml(isEn ? 'Submit answer' : '提交回答')}</button>`);
        parts.push(`<button class="danger" type="submit" name="cancelled" value="true">${escapeHtml(isEn ? 'Dismiss' : '取消')}</button>`);
        parts.push('</div>');
      }
    }
    parts.push('</form>');
  }

  return `<!doctype html><html lang="${isEn ? 'en' : 'zh'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${style}</style></head><body><main class="card"><h1>${escapeHtml(title)}</h1>${parts.join('')}</main></body></html>`;
}
