/**
 * dsh-pharos — host half: Telegram Bot 内联按钮与出站 getUpdates 长轮询（#148 PR 5）。
 *
 * 零穿透、零外部依赖；复用 webhook.js 的 SSRF 校验、DNS 固定传输与有界响应读取。
 */

import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import {
  pinnedHttpRequest,
  readResponseTextBounded,
  validateWebhookIp,
  validateWebhookUrl,
} from './webhook.js';

const CALLBACK_DATA_RE = /^ph:([A-Za-z0-9_-]{8,64}):(a|r|c|qa|qr|pa|pr|x|o:(\d{1,2}))$/;
const BOT_API_EMBEDDED_RE = /^(https?:\/\/.+?\/bot[^/?#]+)(?:\/[^?#]*)?/i;
const TRACKED_ACTIONS_CAP = 200;
const EDITED_MESSAGES_CAP = 500;
const BOT_OFFSETS_CAP = 50;
const BOT_RESPONSE_MAX_BYTES = 256 * 1024;
const DEFAULT_API_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_LIMIT = 10;
const MAX_RETRY_AFTER_MS = 60_000;

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function rawOptionLabelOf(opt) {
  if (typeof opt === 'string') return opt;
  if (opt && typeof opt === 'object' && typeof opt.label === 'string') return opt.label;
  return '';
}

function truncateButtonLabel(label, maxChars = 40) {
  const chars = Array.from(String(label ?? ''));
  if (chars.length <= maxChars) return chars.join('');
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

export function sanitizeTelegramError(text) {
  return String(text ?? '').replace(/\/bot[^/\s?#]+/gi, '/bot***');
}

export function resolveTelegramBotApi(webhook) {
  if (!webhook || webhook.channel !== 'telegram' || webhook.enabled === false) return null;
  const rawUrl = typeof webhook.url === 'string' ? webhook.url.trim() : '';
  const chatId = typeof webhook.chatId === 'string' ? webhook.chatId.trim() : '';
  if (rawUrl === '' || chatId === '') return null;
  let parsedUrl;
  try { parsedUrl = new URL(rawUrl); } catch { return null; }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') return null;
  let apiBase = '';
  const embedded = BOT_API_EMBEDDED_RE.exec(rawUrl);
  if (embedded) {
    apiBase = embedded[1];
  } else if (typeof webhook.secret === 'string' && webhook.secret.trim() !== '') {
    apiBase = `${rawUrl.replace(/\/+$/, '')}/bot${webhook.secret.trim()}`;
  } else {
    return null;
  }
  return {
    webhookId: typeof webhook.id === 'string' ? webhook.id : '',
    apiBase,
    chatId,
  };
}

export function parseTelegramCallbackData(data) {
  if (typeof data !== 'string' || data === '') return null;
  const m = CALLBACK_DATA_RE.exec(data);
  if (!m) return null;
  const actionId = m[1];
  const rawOp = m[2];
  if (rawOp.startsWith('o:')) {
    return { actionId, op: 'o', optionIndex: Number(m[3]) };
  }
  return { actionId, op: rawOp, optionIndex: null };
}

function isSingleApprovalQuestion(qs) {
  if (!Array.isArray(qs) || qs.length !== 1) return false;
  const intent = qs[0]?.intent;
  return intent?.kind === 'approval'
    && typeof intent.approve === 'string' && intent.approve !== ''
    && typeof intent.reject === 'string' && intent.reject !== '';
}

function isSinglePlanReviewQuestion(qs) {
  if (!Array.isArray(qs) || qs.length !== 1) return false;
  const intent = qs[0]?.intent;
  return intent?.kind === 'plan-review'
    && typeof intent.approve === 'string' && intent.approve !== '';
}

export function buildTelegramReplyMarkup(entry, lang = 'zh') {
  if (!entry || entry.state !== 'pending' || typeof entry.actionId !== 'string' || entry.actionId === '') {
    return null;
  }
  const isEn = lang === 'en';
  const id = entry.actionId;

  if (entry.kind === 'approval') {
    const row = [];
    if (entry.allowApprove !== false) {
      row.push({ text: isEn ? '✅ Allow once' : '✅ 允许一次', callback_data: `ph:${id}:a` });
    }
    row.push({ text: isEn ? '❌ Reject' : '❌ 拒绝', callback_data: `ph:${id}:r` });
    return { inline_keyboard: [row] };
  }

  if (entry.kind === 'cancel') {
    return {
      inline_keyboard: [[
        { text: isEn ? '🛑 Cancel turn' : '🛑 中止回合', callback_data: `ph:${id}:c` },
      ]],
    };
  }

  if (entry.kind === 'question') {
    const qs = Array.isArray(entry.questions) ? entry.questions : [];
    const firstQ = qs[0];
    const dismissBtn = { text: isEn ? '❌ Dismiss' : '❌ 取消', callback_data: `ph:${id}:x` };

    if (isSingleApprovalQuestion(qs)) {
      const row = [];
      if (entry.allowApprove !== false) {
        row.push({ text: isEn ? '✅ Allow' : '✅ 允许', callback_data: `ph:${id}:qa` });
      }
      row.push({ text: isEn ? '❌ Reject' : '❌ 拒绝', callback_data: `ph:${id}:qr` });
      return { inline_keyboard: [row] };
    }

    if (isSinglePlanReviewQuestion(qs)) {
      return {
        inline_keyboard: [
          [
            { text: isEn ? '✅ Approve plan' : '✅ 批准方案', callback_data: `ph:${id}:pa` },
            { text: isEn ? '✏️ Revise' : '✏️ 要求修改', callback_data: `ph:${id}:pr` },
          ],
          [dismissBtn],
        ],
      };
    }

    if (qs.length === 1 && !firstQ?.multiSelect && Array.isArray(firstQ?.options)) {
      const opts = [];
      for (let i = 0; i < firstQ.options.length; i++) {
        const rawLabel = rawOptionLabelOf(firstQ.options[i]);
        const display = rawLabel.trim();
        if (!rawLabel || !display) continue;
        opts.push({ index: i, text: truncateButtonLabel(display, 40) });
      }
      if (opts.length >= 1 && opts.length <= 6) {
        const rows = [];
        for (let i = 0; i < opts.length;) {
          const cur = opts[i];
          const next = opts[i + 1];
          const curBtn = { text: cur.text, callback_data: `ph:${id}:o:${cur.index}` };
          if (next && Array.from(cur.text).length <= 16 && Array.from(next.text).length <= 16) {
            rows.push([curBtn, { text: next.text, callback_data: `ph:${id}:o:${next.index}` }]);
            i += 2;
          } else {
            rows.push([curBtn]);
            i += 1;
          }
        }
        rows.push([dismissBtn]);
        return { inline_keyboard: rows };
      }
    }

    return { inline_keyboard: [[dismissBtn]] };
  }

  return null;
}

function statusTextForState(state, lang = 'zh') {
  const isEn = lang === 'en';
  switch (state) {
    case 'resolved_remote': return isEn ? 'Already handled remotely.' : '已在远程处理。';
    case 'resolved_local': return isEn ? 'Handled on desktop.' : '已在桌面端处理。';
    case 'expired': return isEn ? 'This action has expired.' : '该操作已过期。';
    case 'failed': return isEn ? 'Action failed to execute.' : '该操作执行失败。';
    case 'resolving': return isEn ? 'Action is being processed.' : '该操作正在处理中。';
    case 'cancelled': return isEn ? 'This action was cancelled.' : '该操作已取消。';
    default: return isEn ? 'Action is no longer available.' : '该操作已失效。';
  }
}

function statusTextForSettled(entry, meta, lang = 'zh') {
  const isEn = lang === 'en';
  if (meta?.source === 'remote') {
    if (meta.failed === true) {
      return isEn
        ? `Failed: ${meta.error || meta.code || 'unknown error'}`
        : `执行失败：${meta.error || meta.code || '未知错误'}`;
    }
    const ch = meta?.actor?.channel || 'remote';
    if (meta.cancelled === true) {
      return isEn ? `Dismissed remotely (${ch}).` : `已通过远程（${ch}）取消。`;
    }
    if (entry?.kind === 'approval') {
      return meta.result === 'allowed-once'
        ? (isEn ? `Allowed once (${ch}).` : `已通过远程（${ch}）允许一次。`)
        : (isEn ? `Rejected (${ch}).` : `已通过远程（${ch}）拒绝。`);
    }
    if (entry?.kind === 'cancel') {
      return isEn ? `Turn cancelled (${ch}).` : `已通过远程（${ch}）中止回合。`;
    }
    return isEn ? `Handled remotely (${ch}).` : `已通过远程（${ch}）处理。`;
  }
  if (meta?.reason === 'resolved_local') {
    return isEn ? 'Handled on desktop.' : '已在桌面端处理。';
  }
  if (meta?.reason === 'expired') {
    return isEn ? 'Expired.' : '已过期。';
  }
  return isEn ? 'Cancelled.' : '已取消。';
}

function toastForSuccess(entry, outcome, lang = 'zh') {
  const isEn = lang === 'en';
  if (outcome.cancelled) return isEn ? 'Dismissed' : '已取消';
  if (entry.kind === 'approval') {
    return outcome.result === 'allowed-once'
      ? (isEn ? 'Allowed once' : '已允许一次')
      : (isEn ? 'Rejected' : '已拒绝');
  }
  if (entry.kind === 'cancel') return isEn ? 'Turn cancelled' : '已中止回合';
  return isEn ? 'Submitted' : '已提交';
}

function mapCallbackToPayload(entry, parsed) {
  if (entry.kind === 'approval') {
    if (parsed.op === 'a') return { decision: 'allowed-once' };
    if (parsed.op === 'r') return { decision: 'rejected' };
    return null;
  }
  if (entry.kind === 'cancel') {
    if (parsed.op === 'c') return { decision: 'cancel' };
    return null;
  }
  if (entry.kind === 'question') {
    if (parsed.op === 'x') return { cancelled: true };
    const qs = Array.isArray(entry.questions) ? entry.questions : [];
    if (parsed.op === 'qa' || parsed.op === 'qr') {
      if (!isSingleApprovalQuestion(qs)) return null;
      return { decision: parsed.op === 'qa' ? 'approve' : 'reject' };
    }
    if (parsed.op === 'pa' || parsed.op === 'pr') {
      if (!isSinglePlanReviewQuestion(qs)) return null;
      return { decision: parsed.op === 'pa' ? 'approve' : 'revise' };
    }
    if (parsed.op === 'o') {
      if (qs.length !== 1 || qs[0]?.multiSelect || !Array.isArray(qs[0]?.options)) return null;
      const rawLabel = rawOptionLabelOf(qs[0].options[parsed.optionIndex]);
      if (!rawLabel || rawLabel.trim() === '') return null;
      return { answers: [{ id: qs[0].id, selected: [rawLabel] }] };
    }
  }
  return null;
}

export function createTelegramPoller({
  getConfig,
  remoteApproval,
  getLanguage = () => 'zh',
  lookupImpl = (host) => dnsLookup(host, { all: true }),
  fetchImpl,
  log = () => {},
  pollTimeoutSec = 25,
  minLoopGapMs = 100,
  retryBaseMs = 1500,
  maxBackoffMs = 30_000,
} = {}) {
  const hasCustomFetch = typeof fetchImpl === 'function';
  let disposed = false;
  const activePollers = new Map(); // apiBase → botState
  const botOffsets = new Map(); // apiBase → last acknowledged update_id + 1
  const trackedMessages = new Map(); // actionId → Array<{ apiBase, allowPrivate, chatId, messageId, text, isHtml }>
  const editedMessages = new Set(); // `${chatId}:${messageId}` bounded to EDITED_MESSAGES_CAP
  const activeControllers = new Set();
  const activeTimers = new Set();

  const rememberOffset = (apiBase, offset) => {
    botOffsets.delete(apiBase);
    botOffsets.set(apiBase, offset);
    while (botOffsets.size > BOT_OFFSETS_CAP) {
      botOffsets.delete(botOffsets.keys().next().value);
    }
  };

  const markMessageEdited = (chatId, messageId) => {
    const key = `${chatId}:${messageId}`;
    if (editedMessages.has(key)) return false;
    editedMessages.add(key);
    while (editedMessages.size > EDITED_MESSAGES_CAP) {
      editedMessages.delete(editedMessages.keys().next().value);
    }
    return true;
  };

  const waitCancelable = (ms, botState) => {
    if (disposed || botState?.stopped || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const cancel = () => {
        clearTimeout(timer);
        activeTimers.delete(cancel);
        botState?.timers?.delete(cancel);
        resolve();
      };
      const timer = setTimeout(cancel, ms);
      timer.unref?.();
      activeTimers.add(cancel);
      botState?.timers?.add(cancel);
    });
  };

  const matchingBots = (cfg) => {
    const out = new Map();
    const raCfg = cfg?.remoteApproval;
    if (cfg?.enabled !== true || raCfg?.enabled !== true || raCfg?.telegramEnabled !== true) {
      return out;
    }
    const pinnedId = typeof raCfg.telegramWebhookId === 'string' ? raCfg.telegramWebhookId.trim() : '';
    const allowPrivate = cfg.allowPrivateWebhookUrls === true;
    for (const wh of Array.isArray(cfg.webhooks) ? cfg.webhooks : []) {
      if (pinnedId !== '' && wh?.id !== pinnedId) continue;
      const resolved = resolveTelegramBotApi(wh);
      if (!resolved) continue;
      let group = out.get(resolved.apiBase);
      if (!group) {
        group = { apiBase: resolved.apiBase, allowPrivate, chatIds: new Set(), webhookIds: new Set() };
        out.set(resolved.apiBase, group);
      }
      group.chatIds.add(resolved.chatId);
      if (resolved.webhookId) group.webhookIds.add(resolved.webhookId);
    }
    return out;
  };

  const callBotApi = async (apiBase, method, body, { allowPrivate = false, timeoutMs = DEFAULT_API_TIMEOUT_MS, signal } = {}) => {
    const url = `${apiBase}/${method}`;
    const urlCheck = validateWebhookUrl(url, { allowPrivate });
    if (!urlCheck.ok) {
      return { ok: false, status: 0, data: null, error: sanitizeTelegramError(urlCheck.reason) };
    }
    let pinnedAddrs = urlCheck.isIp
      ? [{ address: urlCheck.hostname, family: isIP(urlCheck.hostname) || 4 }]
      : [];
    if (!urlCheck.isIp) {
      let records;
      try {
        records = await lookupImpl(urlCheck.hostname, { all: true });
      } catch (err) {
        return { ok: false, status: 0, data: null, error: sanitizeTelegramError(`DNS lookup failed: ${err?.message ?? err}`) };
      }
      const addrs = Array.isArray(records)
        ? records.map((r) => (typeof r === 'string' ? r : r?.address)).filter((a) => typeof a === 'string' && a !== '')
        : [];
      if (addrs.length === 0) {
        return { ok: false, status: 0, data: null, error: 'DNS lookup returned no addresses' };
      }
      for (const addr of addrs) {
        const ipCheck = validateWebhookIp(addr, { allowPrivate });
        if (!ipCheck.ok) {
          return { ok: false, status: 0, data: null, error: sanitizeTelegramError(ipCheck.reason) };
        }
      }
      pinnedAddrs = addrs.map((addr) => ({ address: addr, family: isIP(addr) || 4 }));
    }

    const ctrl = new AbortController();
    activeControllers.add(ctrl);
    const onParentAbort = () => ctrl.abort();
    if (signal) {
      if (signal.aborted) {
        activeControllers.delete(ctrl);
        return { ok: false, status: 0, data: null, error: 'aborted' };
      }
      signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    timer.unref?.();

    try {
      const init = {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: ctrl.signal,
      };
      const res = hasCustomFetch
        ? await fetchImpl(url, init)
        : await pinnedHttpRequest(url, init, pinnedAddrs);
      const status = typeof res?.status === 'number' ? res.status : 0;
      const { text, truncated, readError } = await readResponseTextBounded(res, BOT_RESPONSE_MAX_BYTES);
      if (readError) {
        return { ok: false, status, data: null, error: sanitizeTelegramError(readError.message) };
      }
      if (truncated) {
        return { ok: false, status, data: null, truncated: true, error: 'response body exceeded limit' };
      }
      let parsed = null;
      if (text.trim() !== '') {
        try { parsed = JSON.parse(text); } catch {
          return { ok: false, status, data: null, error: `invalid JSON (HTTP ${status})` };
        }
      }
      if (res?.ok === true && parsed?.ok === true) {
        return { ok: true, status, data: parsed, error: '' };
      }
      const errCode = parsed?.error_code ?? status;
      const errDesc = parsed?.description || `HTTP ${status}`;
      return {
        ok: false,
        status: typeof parsed?.error_code === 'number' ? parsed.error_code : status,
        data: parsed,
        error: sanitizeTelegramError(`Telegram ${method} ${errCode}: ${errDesc}`),
      };
    } catch (err) {
      return { ok: false, status: 0, data: null, error: sanitizeTelegramError(err?.message ?? err) };
    } finally {
      clearTimeout(timer);
      if (signal) {
        try { signal.removeEventListener('abort', onParentAbort); } catch { /* ignore */ }
      }
      activeControllers.delete(ctrl);
    }
  };

  const answerCallback = async (apiBase, allowPrivate, callbackQueryId, text, { showAlert = false } = {}) => {
    const res = await callBotApi(apiBase, 'answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      text: String(text ?? '').slice(0, 200),
      show_alert: showAlert === true,
    }, { allowPrivate });
    if (!res.ok && !disposed) {
      log(`telegram answerCallbackQuery failed: ${res.error}`);
    }
  };

  const editSettledMessage = async (item, statusLine) => {
    if (disposed || !item) return;
    const baseHtml = item.text ? (item.isHtml ? String(item.text) : escapeHtml(item.text)) : '';
    const footer = `\n\n<i>${escapeHtml(statusLine)}</i>`;
    const clearMarkup = { inline_keyboard: [] };
    if (baseHtml !== '' && Array.from(baseHtml + footer).length <= 4096) {
      const res = await callBotApi(item.apiBase, 'editMessageText', {
        chat_id: item.chatId,
        message_id: item.messageId,
        text: `${baseHtml}${footer}`,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: clearMarkup,
      }, { allowPrivate: item.allowPrivate });
      if (res.ok || disposed) return;
    }
    const fallback = await callBotApi(item.apiBase, 'editMessageReplyMarkup', {
      chat_id: item.chatId,
      message_id: item.messageId,
      reply_markup: clearMarkup,
    }, { allowPrivate: item.allowPrivate });
    if (!fallback.ok && !disposed) {
      log(`telegram edit message failed: ${fallback.error}`);
    }
  };

  const clearButtonsSafely = (item, statusLine) => {
    if (disposed || !item || !markMessageEdited(item.chatId, item.messageId)) return;
    Promise.resolve(editSettledMessage(item, statusLine)).catch((err) => {
      if (!disposed) log(`telegram edit message rejected: ${sanitizeTelegramError(err?.message ?? err)}`);
    });
  };

  const shouldAttachKeyboard = (webhook) => {
    const cfg = getConfig?.();
    const raCfg = cfg?.remoteApproval;
    if (cfg?.enabled !== true || raCfg?.enabled !== true || raCfg?.telegramEnabled !== true) return false;
    const pinnedId = typeof raCfg.telegramWebhookId === 'string' ? raCfg.telegramWebhookId.trim() : '';
    if (pinnedId !== '' && webhook?.id !== pinnedId) return false;
    return resolveTelegramBotApi(webhook) !== null;
  };

  const trackMessage = (actionId, webhook, telegramMessage) => {
    if (disposed || !actionId || !telegramMessage?.messageId) return;
    const bot = resolveTelegramBotApi(webhook);
    if (!bot) return;
    const cfg = getConfig?.();
    const record = {
      apiBase: bot.apiBase,
      allowPrivate: cfg?.allowPrivateWebhookUrls === true,
      chatId: String(telegramMessage.chatId ?? bot.chatId),
      messageId: telegramMessage.messageId,
      text: String(telegramMessage.text || ''),
      isHtml: true,
    };
    const cur = remoteApproval?.get?.(actionId);
    if (!cur || cur.state !== 'pending') {
      clearButtonsSafely(record, statusTextForState(cur?.state || 'expired', getLanguage()));
      return;
    }
    let list = trackedMessages.get(actionId);
    if (!list) {
      list = [];
      trackedMessages.set(actionId, list);
      while (trackedMessages.size > TRACKED_ACTIONS_CAP) {
        trackedMessages.delete(trackedMessages.keys().next().value);
      }
    }
    list.push(record);
  };

  const onActionSettled = (entry, meta) => {
    if (disposed || !entry?.actionId) return;
    const list = trackedMessages.get(entry.actionId);
    if (!list || list.length === 0) return;
    trackedMessages.delete(entry.actionId);
    const statusLine = statusTextForSettled(entry, meta, getLanguage());
    for (const item of list) {
      clearButtonsSafely(item, statusLine);
    }
  };

  const handleCallbackQuery = async (botState, cb) => {
    if (disposed || botState.stopped) return;
    const cbId = typeof cb?.id === 'string' ? cb.id : '';
    const cbData = typeof cb?.data === 'string' ? cb.data : '';
    const fromIdRaw = cb?.from?.id;
    const msgChatIdRaw = cb?.message?.chat?.id;
    const msgId = cb?.message?.message_id;
    if (!cbId || !cbData || fromIdRaw === undefined || fromIdRaw === null || msgChatIdRaw === undefined || msgChatIdRaw === null || typeof msgId !== 'number') {
      return;
    }
    const parsed = parseTelegramCallbackData(cbData);
    if (!parsed) return; // Non-pharos callback_data on a shared bot — ignore silently.

    const lang = getLanguage();
    const msgChatId = String(msgChatIdRaw);
    const fromId = String(fromIdRaw);
    const unauthorizedMsg = lang === 'en' ? 'Not authorized to act on this request.' : '无权操作此请求。';

    if (!botState.chatIds.has(msgChatId)) {
      await answerCallback(botState.apiBase, botState.allowPrivate, cbId, unauthorizedMsg, { showAlert: true });
      return;
    }

    const cfg = getConfig?.();
    const raCfg = cfg?.remoteApproval;
    if (cfg?.enabled !== true || raCfg?.enabled !== true || raCfg?.telegramEnabled !== true) {
      const disabledMsg = lang === 'en' ? 'Remote approval is disabled.' : '远程审批已关闭。';
      await answerCallback(botState.apiBase, botState.allowPrivate, cbId, disabledMsg, { showAlert: true });
      return;
    }

    const allowedUsers = Array.isArray(raCfg.telegramAllowedUserIds)
      ? raCfg.telegramAllowedUserIds.map((x) => String(x).trim()).filter(Boolean)
      : [];
    // Fail-closed for group chats: require explicit allowlist unless it's a 1-on-1 DM (chatId === fromId).
    const isPrivateChat = !cb.message.chat.type || cb.message.chat.type === 'private';
    const authorized = allowedUsers.length > 0 ? allowedUsers.includes(fromId) : (isPrivateChat && msgChatId === fromId);
    if (!authorized) {
      await answerCallback(botState.apiBase, botState.allowPrivate, cbId, unauthorizedMsg, { showAlert: true });
      return;
    }

    const msgItem = {
      apiBase: botState.apiBase,
      allowPrivate: botState.allowPrivate,
      chatId: msgChatId,
      messageId: msgId,
      text: typeof cb.message.text === 'string' ? cb.message.text : '',
      isHtml: false,
    };

    const entry = remoteApproval?.get?.(parsed.actionId);
    if (!entry || entry.state !== 'pending') {
      const statusText = statusTextForState(entry?.state || 'expired', lang);
      await answerCallback(botState.apiBase, botState.allowPrivate, cbId, statusText);
      if (entry?.state !== 'resolving') {
        clearButtonsSafely(msgItem, statusText);
      }
      return;
    }

    const payload = mapCallbackToPayload(entry, parsed);
    if (!payload) {
      const invalidMsg = lang === 'en' ? 'Invalid action button.' : '无效的操作按钮。';
      await answerCallback(botState.apiBase, botState.allowPrivate, cbId, invalidMsg, { showAlert: true });
      return;
    }

    const trackedList = trackedMessages.get(parsed.actionId);
    const wasTracked = Boolean(trackedList?.some((m) => m.chatId === msgChatId && m.messageId === msgId));
    const actor = {
      channel: 'telegram',
      userId: fromId,
      ...(cb.from.username ? { username: String(cb.from.username) } : {}),
    };
    const outcome = await remoteApproval.resolveRemote(parsed.actionId, payload, actor);
    if (outcome.ok) {
      await answerCallback(botState.apiBase, botState.allowPrivate, cbId, toastForSuccess(entry, outcome, lang));
      if (!wasTracked) {
        clearButtonsSafely(msgItem, statusTextForSettled(entry, { source: 'remote', actor, result: outcome.result, cancelled: outcome.cancelled }, lang));
      }
      return;
    }
    if (outcome.code === 'GONE') {
      const statusText = statusTextForState(outcome.state, lang);
      await answerCallback(botState.apiBase, botState.allowPrivate, cbId, statusText);
      if (outcome.state !== 'resolving') {
        clearButtonsSafely(msgItem, statusText);
      }
      return;
    }
    if (outcome.code === 'BLOCKED_TOOL') {
      const blockedMsg = lang === 'en' ? 'This tool is blocked from remote approval.' : '该工具被设为禁止远程放行。';
      await answerCallback(botState.apiBase, botState.allowPrivate, cbId, blockedMsg, { showAlert: true });
      return;
    }
    if (outcome.entry?.state === 'failed') {
      const errText = lang === 'en'
        ? `Failed: ${outcome.error || outcome.code}`
        : `执行失败：${outcome.error || outcome.code}`;
      await answerCallback(botState.apiBase, botState.allowPrivate, cbId, errText, { showAlert: true });
      if (!wasTracked) {
        clearButtonsSafely(msgItem, errText);
      }
      return;
    }
    const fallbackMsg = lang === 'en' ? `Action rejected: ${outcome.error || outcome.code}` : `操作无效：${outcome.error || outcome.code}`;
    await answerCallback(botState.apiBase, botState.allowPrivate, cbId, fallbackMsg, { showAlert: true });
  };

  const stopPoller = (botState) => {
    botState.stopped = true;
    try { botState.abortController.abort(); } catch { /* ignore */ }
    for (const cancel of [...botState.timers]) cancel();
    botState.timers.clear();
  };

  const startPoller = (group) => {
    const botState = {
      apiBase: group.apiBase,
      allowPrivate: group.allowPrivate,
      chatIds: new Set(group.chatIds),
      stopped: false,
      offset: botOffsets.get(group.apiBase) || 0,
      pollLimit: DEFAULT_POLL_LIMIT,
      abortController: new AbortController(),
      timers: new Set(),
    };
    activePollers.set(group.apiBase, botState);

    const loop = async () => {
      let failures = 0;
      const httpTimeoutMs = Math.max(5000, pollTimeoutSec * 1000 + 10_000);
      while (!disposed && !botState.stopped) {
        const startedAt = Date.now();
        const res = await callBotApi(botState.apiBase, 'getUpdates', {
          offset: botState.offset,
          limit: botState.pollLimit,
          timeout: pollTimeoutSec,
          allowed_updates: ['callback_query'],
        }, {
          allowPrivate: botState.allowPrivate,
          timeoutMs: httpTimeoutMs,
          signal: botState.abortController.signal,
        });
        if (disposed || botState.stopped) break;

        if (res.ok && Array.isArray(res.data?.result)) {
          failures = 0;
          botState.pollLimit = DEFAULT_POLL_LIMIT;
          const updates = res.data.result;
          let maxId = -1;
          for (const u of updates) {
            if (typeof u?.update_id === 'number' && u.update_id > maxId) maxId = u.update_id;
          }
          if (maxId >= 0) {
            botState.offset = Math.max(botState.offset, maxId + 1);
            rememberOffset(botState.apiBase, botState.offset);
          }
          for (const u of updates) {
            if (disposed || botState.stopped) break;
            if (u?.callback_query) {
              try {
                await handleCallbackQuery(botState, u.callback_query);
              } catch (err) {
                log(`telegram callback handler error: ${sanitizeTelegramError(err?.message ?? err)}`);
              }
            }
          }
          if (updates.length === 0) {
            const elapsed = Date.now() - startedAt;
            if (elapsed < minLoopGapMs) {
              await waitCancelable(minLoopGapMs - elapsed, botState);
            }
          }
          continue;
        }

        if (res.truncated === true && botState.pollLimit > 1) {
          botState.pollLimit = 1;
          log('telegram getUpdates exceeded 256KB; retrying with limit=1');
          continue;
        }

        failures++;
        let waitMs = Math.min(maxBackoffMs, retryBaseMs * (2 ** Math.min(failures - 1, 10)));
        if (res.status === 429) {
          const retryAfterSec = Number(res.data?.parameters?.retry_after);
          if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
            waitMs = Math.min(Math.max(maxBackoffMs, MAX_RETRY_AFTER_MS), Math.max(1000, Math.ceil(retryAfterSec * 1000)));
          }
        } else if (res.status === 401 || res.status === 404) {
          waitMs = maxBackoffMs;
        }
        log(`telegram getUpdates failed (backoff ${waitMs}ms): ${res.error || 'unexpected response'}`);
        await waitCancelable(waitMs, botState);
      }
    };

    loop().catch((err) => {
      if (!disposed && !botState.stopped) {
        log(`telegram poller crashed: ${sanitizeTelegramError(err?.message ?? err)}`);
      }
    });
  };

  const reconcile = () => {
    if (disposed) return;
    const desired = matchingBots(getConfig?.());
    for (const [apiBase, botState] of [...activePollers]) {
      const target = desired.get(apiBase);
      if (!target || target.allowPrivate !== botState.allowPrivate) {
        stopPoller(botState);
        activePollers.delete(apiBase);
      } else {
        botState.chatIds = new Set(target.chatIds);
      }
    }
    for (const [apiBase, group] of desired) {
      if (!activePollers.has(apiBase)) {
        startPoller(group);
      }
    }
  };

  const dispose = () => {
    disposed = true;
    for (const botState of activePollers.values()) {
      stopPoller(botState);
    }
    activePollers.clear();
    for (const ctrl of activeControllers) {
      try { ctrl.abort(); } catch { /* ignore */ }
    }
    activeControllers.clear();
    for (const cancel of [...activeTimers]) cancel();
    activeTimers.clear();
    trackedMessages.clear();
    editedMessages.clear();
    botOffsets.clear();
  };

  return {
    shouldAttachKeyboard,
    trackMessage,
    onActionSettled,
    reconcile,
    dispose,
  };
}
