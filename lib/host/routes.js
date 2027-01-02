/**
 * dsh-pharos — host half: webServer routes for `/pharos/api` (contract §3).
 *
 * 注册：webServer.register({ kind: 'prefix', path: '/pharos/api', handler })
 * 路由表：
 *   GET  /pharos/api/stream    — SSE 广播（事件名 `pharos`，data: <帧 JSON>，25s ': ping'）
 *   POST /pharos/api/trigger   — 远程触发 → kind:'remote' 帧入 bus（apiToken 非空时校验 x-pharos-token）
 *   GET  /pharos/api/config    — 配置（secret 打码）+ PUT 深合并落盘
 *   GET  /pharos/api/webhooks  — webhooks 列表（secret 打码）
 *   POST /pharos/api/desktop-focus — Windows 点击恢复窗口（固定 dsh://open，自定义头+来源校验）
 *
 * 全部先过 loopback 围栏：remoteAddress ∈ {127.0.0.1, ::1, ::ffff:127.0.0.1} 且
 * Host header 必须是 loopback 权威名（127.0.0.1/localhost/[::1]）或与 webServer
 * 同源（host:port 归一比较）。写接口另校验 content-type: application/json。
 *
 * 参考：dshmarket/lib/http.js（sendJson / readJsonBody / loopbackAuthority /
 * sameOrigin 的实装语义）与 dsh-my-notify parts/stream.ts（SSE 心跳模式）。
 */

/** node:http 风格 req/res，与 dsh-host-webserver handler(req, res) 一致。 */

import { isIP } from 'node:net';
import { randomUUID } from 'node:crypto';
import { maskConfig, SECRET_MASK } from './store.js';
import { restoreWindowsDesktop } from './desktop.js';
import { removeWindowsWorkflowHistory, validWorkflowTags } from './notification-history.js';
import { resolveHostLanguage } from './frames.js';
import { createWindowsNotificationBroker, validNativeNotification } from './windows-notifications.js';
import { renderRemoteActionHtml } from './remote-approval.js';

/** 快速静音最长 24 小时。 */
const MAX_SNOOZE_MS = 24 * 60 * 60 * 1000;

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1', '::ffff:0:0:127.0.0.1']);
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1']);
const ANONYMOUS_API_PATHS = new Set(['/pharos/api/trigger', '/pharos/api/native-activation']);
const REMOTE_ACTION_PATH_RE = /^\/pharos\/api\/remote\/action\/([A-Za-z0-9_-]{8,64})$/;
const REMOTE_ACTION_SUFFIX_RE = /^\/remote\/action\/([A-Za-z0-9_-]{8,64})$/;
const REMOTE_SEC_HEADERS = {
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};
const SSE_HEARTBEAT_MS = 25000;
const JSON_BODY_LIMIT = 16 * 1024;

function parseValidPort(raw) {
  if (raw === '') return null;
  if (!/^[1-9]\d{0,4}$/.test(raw)) return undefined;
  const port = Number(raw);
  return port <= 65535 ? raw : undefined;
}

/**
 * DSH webServer.register auth 判定（issue #41）：
 * 仅 /trigger（自有 x-pharos-token 鉴权）与 /native-activation（Windows COM helper
 * 一次性 ticket 回调）放行 anonymous；其余路由全部走宿主 required 鉴权。
 */
export function pharosRouteAuth(request) {
  const rawUrl = request && request.url;
  let pathname = '';
  if (rawUrl instanceof URL) {
    pathname = rawUrl.pathname;
  } else if (typeof rawUrl === 'string' && rawUrl !== '') {
    try {
      pathname = new URL(rawUrl, 'http://pharos.local').pathname;
    } catch {
      return 'required';
    }
  } else {
    return 'required';
  }
  return (ANONYMOUS_API_PATHS.has(pathname) || REMOTE_ACTION_PATH_RE.test(pathname)) ? 'anonymous' : 'required';
}

function isSameOriginIfPresent(req) {
  const source = req?.headers?.origin;
  if (!source) return true;
  if (source === 'dsh-app://app') return true;
  const host = req.headers.host;
  return typeof host === 'string' && host !== '' && (source === `http://${host}` || source === `https://${host}`);
}

function isTrustedDesktopRequest(req) {
  return req?.headers?.['x-pharos-desktop'] === '1' && isSameOriginIfPresent(req);
}

/** req.headers.host → { hostname, port|null }（IPv6 字面量带括号与端口校验处理）。 */
export function hostPortOf(hostHeader) {
  if (typeof hostHeader !== 'string') return null;
  const value = hostHeader.trim().toLowerCase();
  if (value === '') return null;
  if (value.startsWith('[')) {
    const close = value.indexOf(']');
    if (close === -1) return null;
    const hostname = value.slice(1, close);
    if (hostname === '') return null;
    const rest = value.slice(close + 1);
    if (rest === '') return { hostname, port: null };
    if (!rest.startsWith(':')) return null;
    const port = parseValidPort(rest.slice(1));
    if (port === undefined) return null;
    return { hostname, port };
  }
  const idx = value.lastIndexOf(':');
  if (idx === -1) return { hostname: value, port: null };
  if (idx !== value.indexOf(':')) {
    const head = value.slice(0, idx);
    const tail = value.slice(idx + 1);
    if (isIP(head) === 6) {
      const port = parseValidPort(tail);
      if (port !== undefined) return { hostname: head, port };
    }
    return isIP(value) === 6 ? { hostname: value, port: null } : null;
  }
  const hostname = value.slice(0, idx);
  if (hostname === '') return null;
  const port = parseValidPort(value.slice(idx + 1));
  if (port === undefined) return null;
  return { hostname, port };
}

/**
 * loopback 围栏（契约 §3）。
 * @param req - node:http 请求。
 * @param expected - 可选的 "host:port" 权威（webServer.host + port）；null 时只做 loopback 主机名检查。
 */
export function isLoopback(req, expected = null) {
  const remote = req ? (req.remoteAddress ?? (req.socket && req.socket.remoteAddress)) ?? '' : '';
  if (!LOOPBACK_ADDRESSES.has(remote)) return false;
  const hp = hostPortOf(req && req.headers && req.headers.host);
  if (hp === null) return false; // Host 头缺失一律拒绝（防 DNS rebinding）
  const bare = hp.hostname.replace(/^\[|\]$/g, '');
  if (expected !== null) {
    const eh = hostPortOf(String(expected));
    if (eh !== null) {
      const hostBare = eh.hostname.replace(/^\[|\]$/g, '');
      // 通配绑定（0.0.0.0 / '::'）没有可比的 origin hostname：退化为
      // "Host 必须是 loopback 权威名"（remote 已限 loopback）。
      if (hostBare === '0.0.0.0' || hostBare === '::') {
        return LOOPBACK_HOSTNAMES.has(bare);
      }
      // host 同源：名字精确相等，或两侧都是 loopback 权威名（localhost↔127.0.0.1↔::1 属同源）
      const hostMatch = bare === hostBare
        || (LOOPBACK_HOSTNAMES.has(bare) && LOOPBACK_HOSTNAMES.has(hostBare));
      if (!hostMatch) return false;
      // 端口：两侧都带端口时必须相等（围栏按“当前 origin host”闭合）
      if (hp.port !== null && eh.port !== null && hp.port !== eh.port) return false;
      return true;
    }
  }
  return LOOPBACK_HOSTNAMES.has(bare);
}

export function sendJson(res, status, payload) {
  res.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
  });
  res.end(JSON.stringify(payload));
}

/** 读取 size-capped JSON body（照 dshmarket readJsonBody）。 */
export async function readJsonBody(request, maxBytes = JSON_BODY_LIMIT) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new Error('request body too large');
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const isJsonRequest = (req) => {
  const type = (req.headers && req.headers['content-type'] || '').toLowerCase();
  return type.includes('application/json');
};

/** Constant-time token comparison; lengths differ → false. */
export function safeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** 未命中路由 → 404。 */
function notFound(res) {
  res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: 'not found' }));
}

function forbidden(res, reason = 'forbidden') {
  sendJson(res, 403, { error: reason });
}

/**
 * 注册全部 /pharos/api 路由。
 * @param deps { webServer, store, bus, dispatch, log, origin? }
 *   - store: createStore 实例（getConfig/update）
 *   - bus:   帧总线（.subscribe(listener) 供 SSE 广播）
 *   - dispatch: (parts) => frame|null —— 构造并投递帧（trigger 用）
 *   - origin: 可选 "host:port"，围栏期望的权威
 * @returns disposer（含 SSE 客户端清理）。
 */
export function registerRoutes({ webServer, store, bus, dispatch, dispatchWithResult, triggerTimeoutMs = 3000, log = () => {}, origin, listWebhookFailures = () => [], clearWebhookFailures = () => ({ cleared: 0, failures: [] }), testWebhook = null, inbox = null, triggerDigest = () => ({ count: 0, summary: '', id: null }), hostNotifySupported = false, hostPlatform = process.platform, restoreDesktop = restoreWindowsDesktop, removeWorkflowHistory = removeWindowsWorkflowHistory, nativeBrokerFactory = createWindowsNotificationBroker, reportPresence = null, getSubagentIds = () => [], getSessionOverrides = () => ({}), setSessionOverride = null, ackEscalation = () => 0, onConfigUpdated = () => {}, remoteApproval = null, maxSseBackpressureDrops = 32 }) {
  /** 活动 SSE 客户端。 */
  const clients = new Set();
  const nativeActivations = new Map();
  let stopped = false;

  const removeClient = (client) => {
    if (!clients.has(client)) return;
    clients.delete(client);
    clearInterval(client.heartbeat);
    try { client.res.end(); } catch { /* already closed */ }
  };

  const writeChunk = (client, chunk) => {
    if (!clients.has(client)) return;
    if (client.backpressure) {
      client.dropped += 1;
      if (client.dropped >= maxSseBackpressureDrops) {
        log(`stream client dropped after ${client.dropped} backpressure drops`);
        removeClient(client);
      }
      return;
    }
    try {
      const ok = client.res.write(chunk);
      if (ok === false) client.backpressure = true;
    } catch (error) {
      log(`stream write failed: ${String(error)}`);
      removeClient(client);
    }
  };

  const writeFrame = (client, frame) => {
    writeChunk(client, `event: pharos\ndata: ${JSON.stringify(frame)}\n\n`);
  };

  const nativeEvent = async (event) => {
    if(stopped)return;
    const config=store.getConfig();
    if(event.event==='activated' && !config.enabled)return;
    let focusHandled=false;
    if(event.event==='activated' && event.autoFocus && config.autoFocus) {
      try{focusHandled=await restoreDesktop();}catch{log('native activation window restore failed');}
    }
    if(stopped)return;
    // Activation goes straight to the originating renderer, not to the reminder/webhook bus.
    const frame={kind:'native-notification',action:event.event,clientId:event.clientId,key:event.key,
      sessionId:event.sessionId,autoFocus:event.autoFocus && config.autoFocus,focusHandled,
      foregroundGranted:event.foregroundGranted===true};
    if(event.event==='activated') {
      nativeActivations.set(event.key,frame);
      while(nativeActivations.size>128)nativeActivations.delete(nativeActivations.keys().next().value);
    }
    for(const client of [...clients])writeFrame(client,frame);
  };
  const rawActivationPort = hostPortOf(origin)?.port;
  const parsedActivationPort = rawActivationPort !== null && rawActivationPort !== undefined ? Number(rawActivationPort) : NaN;
  const activationPort = Number.isInteger(parsedActivationPort) && parsedActivationPort >= 1 && parsedActivationPort <= 65535
    ? parsedActivationPort
    : undefined;
  if (origin != null && origin !== '' && activationPort === undefined) {
    log(`invalid origin port for native notifications: ${String(origin)}`);
  }
  const nativeBroker = nativeBrokerFactory({activationPort,onEvent: event=>{nativeEvent(event).catch(()=>log('native activation dispatch failed'));}});

  const unsubscribe = bus.subscribe((frame) => {
    if (stopped) return;
    for (const client of [...clients]) writeFrame(client, frame);
  });

  const handleStream = (req, res) => {
    if (!isLoopback(req, origin)) return forbidden(res, 'untrusted origin');
    if (req.method !== 'GET') {
      res.writeHead(405, { allow: 'GET' });
      res.end();
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const client = { res, heartbeat: null, backpressure: false, dropped: 0 };
    if (typeof res.on === 'function') {
      res.on('drain', () => { client.backpressure = false; client.dropped = 0; });
    }
    try {
      const ok = res.write(': connected\n\n');
      if (ok === false) client.backpressure = true;
    } catch (error) {
      log(`stream init write failed: ${String(error)}`);
      try { res.end(); } catch { /* already closed */ }
      return;
    }
    client.heartbeat = setInterval(() => {
      if (stopped || !clients.has(client)) return;
      writeChunk(client, ': ping\n\n');
    }, SSE_HEARTBEAT_MS);
    if (typeof client.heartbeat.unref === 'function') client.heartbeat.unref();
    clients.add(client);
    for(const frame of nativeActivations.values())writeFrame(client,frame);
    const subagentIds = typeof getSubagentIds === 'function' ? getSubagentIds() : [];
    if (Array.isArray(subagentIds) && subagentIds.length > 0) {
      writeFrame(client, {
        kind: 'agents',
        silent: true,
        sessionId: 'agents',
        sessionTitle: 'agents',
        agentType: 'root',
        note: '子代理登记',
        subagentSessionIds: subagentIds,
        ts: Date.now(),
      });
    }
    const overrides = getSessionOverrides();
    if (Object.keys(overrides).length > 0) {
      writeFrame(client, { kind: 'session-overrides', silent: true, overrides, ts: Date.now() });
    }
    req.on('close', () => removeClient(client));
    req.on('error', () => removeClient(client));
    res.on('close', () => removeClient(client));
  };

  const handleTrigger = async (req, res) => {
    if (!isLoopback(req, origin)) return forbidden(res, 'untrusted origin');
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' });
      res.end();
      return;
    }
    if (!isJsonRequest(req)) return sendJson(res, 400, { error: 'content-type must be application/json' });
    const config = store.getConfig();
    // 三态判定，避免任何一态被"混进"另一态：
    //   - 空串 / 未设置 → 不要求 token（默认关闭，保持既有语义）
    //   - 非空字符串   → 必须带匹配的 x-pharos-token
    //   - 其它任何类型（手改配置文件 / 旧畸形数据）→ **拒绝**（fail closed）。
    // 早期写法是负向判断（typeof !== 'string' 就跳过），非字符串值会让校验整段失效；
    // 后来把畸形值归一成 '' 又等于把「已配置」降级为「无需鉴权」——两者都是绕过路径
    // （issue #9 / PR #34 评审 D3）。这里显式区分，畸形一律 401。
    const configured = config.apiToken;
    if (configured !== undefined && configured !== null && configured !== '' && typeof configured !== 'string') {
      return sendJson(res, 401, { error: 'invalid or missing x-pharos-token' });
    }
    if (typeof configured === 'string' && configured !== '') {
      const token = req.headers && req.headers['x-pharos-token'];
      if (!safeTokenEqual(token, configured)) return sendJson(res, 401, { error: 'invalid or missing x-pharos-token' });
    }
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      return sendJson(res, 400, { error: `invalid JSON body: ${String(error.message ?? error)}` });
    }
    if (!body || typeof body !== 'object' || typeof body.body !== 'string' || body.body === '') {
      return sendJson(res, 400, { error: 'body.payload required: {"body": string, "title"?, "sessionId"?}' });
    }
    const lang = resolveHostLanguage(config.language);
    const parts = {
      kind: 'remote',
      source: 'remote',
      sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
      sessionTitle: typeof body.title === 'string' && body.title !== '' ? body.title : (lang === 'en' ? 'Remote notice' : '远程通知'),
      note: body.body,
    };
    if (typeof dispatchWithResult === 'function') {
      const result = dispatchWithResult(parts);
      const frame = result?.frame ?? null;
      let outcome = {
        delivered: typeof result?.delivered === 'boolean' ? result.delivered : result?.accepted === true,
        reason: result?.reason || '',
      };
      if (result?.deliveryPromise && typeof result.deliveryPromise.then === 'function') {
        let timer = null;
        try {
          outcome = await Promise.race([
            result.deliveryPromise,
            new Promise((resolve) => {
              timer = setTimeout(() => resolve({ delivered: false, reason: 'delivery-timeout' }), triggerTimeoutMs);
            }),
          ]);
        } finally {
          if (timer !== null) clearTimeout(timer);
        }
      }
      const delivered = outcome?.delivered === true;
      const reason = typeof outcome?.reason === 'string' ? outcome.reason : '';
      sendJson(res, 200, {
        ok: true,
        id: frame ? frame.id : null,
        delivered,
        ...(reason ? { reason } : {}),
      });
      return;
    }
    const frame = dispatch(parts);
    sendJson(res, 200, {
      ok: true,
      id: frame ? frame.id : null,
      delivered: Boolean(frame),
      ...(!frame ? { reason: 'deduped' } : {}),
    });
  };

  const handleConfig = async (req, res) => {
    if (!isLoopback(req, origin)) return forbidden(res, 'untrusted origin');
    if (req.method === 'GET') {
      const config = store.getConfig();
      const loadErr = typeof store.getLoadError === 'function' ? store.getLoadError() : null;
      return sendJson(res, 200, {
        ...maskConfig(config),
        desktopNativeNotifications: nativeBroker.supported,
        hostNotifySupported,
        hostPlatform,
        ...(loadErr ? { configLoadError: loadErr } : {}),
      });
    }
    if (req.method === 'PUT') {
      if (!isJsonRequest(req)) return sendJson(res, 400, { error: 'content-type must be application/json' });
      let body;
      try {
        body = await readJsonBody(req);
      } catch (error) {
        return sendJson(res, 400, { error: `invalid JSON body: ${String(error.message ?? error)}` });
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return sendJson(res, 400, { error: 'config body must be an object' });
      }
      try {
        const next = await store.update(body);
        onConfigUpdated(next);
        broadcastConfig(next);
        return sendJson(res, 200, maskConfig(next));
      } catch (error) {
        if (error && error.code === 'CORRUPT_CONFIG') {
          const loadErr = typeof store.getLoadError === 'function' ? store.getLoadError() : null;
          return sendJson(res, 409, { error: String(error.message ?? error), ...(loadErr ? { configLoadError: loadErr } : {}) });
        }
        if (error && error.code === 'STORE_DISPOSED') {
          return sendJson(res, 503, { error: String(error.message ?? error) });
        }
        throw error;
      }
    }
    res.writeHead(405, { allow: 'GET, PUT' });
    res.end();
  };

  const guard = (req, res, methods, { sameOrigin = false, desktop = false } = {}) => {
    if (!isLoopback(req, origin)) { forbidden(res, 'untrusted origin'); return false; }
    if (!methods.includes(req.method)) { res.writeHead(405, { allow: methods.join(', ') }); res.end(); return false; }
    if (desktop && !isTrustedDesktopRequest(req)) { forbidden(res, 'untrusted desktop request'); return false; }
    if (sameOrigin && !isSameOriginIfPresent(req)) { forbidden(res, 'untrusted origin'); return false; }
    return true;
  };
  const parseJsonOr400 = async (req, res, errMsg = (e) => `invalid JSON body: ${String(e.message ?? e)}`) => {
    if (!isJsonRequest(req)) { sendJson(res, 400, { error: 'content-type must be application/json' }); return undefined; }
    try { return await readJsonBody(req); } catch (error) {
      sendJson(res, 400, { error: typeof errMsg === 'function' ? errMsg(error) : errMsg });
      return undefined;
    }
  };

  /** 配置变更 → 静默 SSE 帧，供其它标签页/窗口同步（不进收件箱、不外发 webhook）。 */
  const broadcastConfig = (config) => {
    bus.emit({
      id: randomUUID(), kind: 'config', silent: true, ts: Date.now(),
      dedupeKey: `config:${randomUUID()}`, config: maskConfig(config),
    });
  };

  const handleWebhooks = async (req, res) => {
    if (!guard(req, res, ['GET'])) return;
    return sendJson(res, 200, maskConfig(store.getConfig()).webhooks);
  };

  const handleDesktopFocus = async (req, res) => {
    if (!guard(req, res, ['POST'], { desktop: true })) return;
    if (!isJsonRequest(req)) return sendJson(res, 400, { error: 'content-type must be application/json' });
    const config = store.getConfig();
    if (!config.enabled || !config.autoFocus) return sendJson(res, 200, { requested: false });
    // Only the fixed dsh://open URI is launched; request body is ignored.
    const requested = await restoreDesktop();
    return sendJson(res, requested ? 200 : 503, { requested });
  };

  const routeTable = {
    '/stream': handleStream,
    '/trigger': handleTrigger,
    '/config': handleConfig,
    '/config/undo-reset': async (req, res) => {
      if (!guard(req, res, ['POST'], { sameOrigin: true })) return;
      if (typeof store.undoReset !== 'function') return sendJson(res, 409, { error: 'undo reset unavailable' });
      try {
        const next = await store.undoReset();
        onConfigUpdated(next);
        broadcastConfig(next);
        return sendJson(res, 200, maskConfig(next));
      } catch (error) {
        if (error && error.code === 'NO_UNDO_SNAPSHOT') {
          return sendJson(res, 409, { error: String(error.message ?? error) });
        }
        if (error && error.code === 'STORE_DISPOSED') {
          return sendJson(res, 503, { error: String(error.message ?? error) });
        }
        throw error;
      }
    },
    '/remote/pending': (req, res) => {
      if (!guard(req, res, ['GET'])) return;
      return sendJson(res, 200, { pending: remoteApproval ? remoteApproval.listPending() : [] });
    },
    '/session-overrides': (req, res) => {
      if (!guard(req, res, ['GET'])) return;
      return sendJson(res, 200, { overrides: getSessionOverrides() });
    },
    '/session-override': async (req, res) => {
      if (!guard(req, res, ['POST'], { sameOrigin: true })) return;
      const body = await parseJsonOr400(req, res);
      if (body === undefined) return;
      if (!body || typeof body !== 'object' || Array.isArray(body)
        || typeof body.sessionId !== 'string' || body.sessionId === '' || body.sessionId.length > 128
        || !['watch', 'mute', 'clear'].includes(body.mode)) {
        return sendJson(res, 400, { error: 'sessionId and mode (watch|mute|clear) required' });
      }
      if (typeof setSessionOverride !== 'function') return sendJson(res, 409, { error: 'session overrides unavailable' });
      setSessionOverride(body.sessionId, body.mode, { autoClearOnDone: body.autoClearOnDone !== false });
      return sendJson(res, 200, { ok: true, overrides: getSessionOverrides() });
    },
    '/escalation/ack': async (req, res) => {
      if (!guard(req, res, ['POST'], { sameOrigin: true })) return;
      const body = await parseJsonOr400(req, res);
      if (body === undefined) return;
      const sid = body && typeof body === 'object' && typeof body.sessionId === 'string' && body.sessionId !== '' ? body.sessionId : '';
      const cleared = typeof ackEscalation === 'function' ? ackEscalation(sid) : 0;
      return sendJson(res, 200, { ok: true, cleared });
    },
    '/snooze': async (req, res) => {
      if (!guard(req, res, ['POST'], { sameOrigin: true })) return;
      const body = await parseJsonOr400(req, res);
      if (body === undefined) return;
      if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 400, { error: 'snooze body must be an object' });
      const now = Date.now();
      let until = 0;
      if (body.until !== undefined && body.until !== 0) {
        if (typeof body.until !== 'number' || !Number.isFinite(body.until) || body.until < 0) {
          return sendJson(res, 400, { error: 'until must be a non-negative number' });
        }
        until = body.until <= now ? 0 : Math.min(Math.floor(body.until), now + MAX_SNOOZE_MS);
      } else if (body.durationMs !== undefined && body.durationMs !== 0) {
        if (typeof body.durationMs !== 'number' || !Number.isFinite(body.durationMs) || body.durationMs < 0) {
          return sendJson(res, 400, { error: 'durationMs must be a non-negative number' });
        }
        until = Math.min(now + Math.floor(body.durationMs), now + MAX_SNOOZE_MS);
      }
      const wasSnoozed = (store.getConfig().snoozeUntil ?? 0) > now;
      try {
        const next = await store.update({ snoozeUntil: until });
        broadcastConfig(next);
        const digest = until === 0 && wasSnoozed && body.digest === true && next.awayDigest === true
          ? await triggerDigest({ onlyQuiet: true })
          : null;
        return sendJson(res, 200, { ok: true, snoozeUntil: until, active: until > now, ...(digest ? { digest } : {}) });
      } catch (error) {
        if (error && error.code === 'CORRUPT_CONFIG') return sendJson(res, 409, { error: String(error.message ?? error) });
        if (error && error.code === 'STORE_DISPOSED') return sendJson(res, 503, { error: String(error.message ?? error) });
        throw error;
      }
    },
    '/webhooks': handleWebhooks,
    '/webhooks/test': async (req, res) => {
      if (!guard(req, res, ['POST'], { sameOrigin: true })) return;
      const body = await parseJsonOr400(req, res);
      if (body === undefined) return;
      if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.url !== 'string' || body.url.trim() === '') {
        return sendJson(res, 400, { ok: false, status: 0, latencyMs: 0, error: 'webhook url is required' });
      }
      const channel = typeof body.channel === 'string' && body.channel.trim() !== '' ? body.channel.trim() : 'generic';
      const chatId = typeof body.chatId === 'string' ? body.chatId.trim() : '';
      if (channel === 'telegram' && chatId === '') {
        return sendJson(res, 400, { ok: false, status: 0, latencyMs: 0, error: 'telegram chatId is required' });
      }
      let secret = typeof body.secret === 'string' ? body.secret : '';
      if (secret === SECRET_MASK) {
        const id = typeof body.id === 'string' ? body.id : '';
        const savedRows = Array.isArray(store.getConfig()?.webhooks) ? store.getConfig().webhooks : [];
        const saved = id ? savedRows.find((w) => w && w.id === id) : undefined;
        if (saved && typeof saved.secret === 'string' && saved.secret !== '') {
          if (saved.url !== body.url || (saved.channel || 'generic') !== channel) {
            return sendJson(res, 400, { ok: false, status: 0, latencyMs: 0, error: 'URL or channel changed; save or re-enter secret before testing' });
          }
          secret = saved.secret;
        } else {
          secret = '';
        }
      }
      if (typeof testWebhook !== 'function') return sendJson(res, 409, { ok: false, status: 0, latencyMs: 0, error: 'webhook test unavailable' });
      const candidate = {
        id: typeof body.id === 'string' ? body.id : '',
        name: typeof body.name === 'string' ? body.name : '',
        channel,
        url: body.url.trim(),
        secret,
        ...(chatId !== '' ? { chatId } : {}),
        ...(typeof body.template === 'string' ? { template: body.template } : {}),
        ...(body.includeLocation === true ? { includeLocation: true } : {}),
      };
      const result = await testWebhook(candidate);
      return sendJson(res, 200, result);
    },
    '/webhooks/failures': (req, res) => {
      if (!guard(req, res, ['GET', 'DELETE'])) return;
      if (req.method === 'DELETE') {
        if (!isSameOriginIfPresent(req)) return forbidden(res, 'untrusted origin');
        const result = typeof clearWebhookFailures === 'function' ? clearWebhookFailures() : { cleared: 0, failures: [] };
        return sendJson(res, 200, { ok: true, ...result });
      }
      const failures = typeof listWebhookFailures === 'function' ? listWebhookFailures() : [];
      return sendJson(res, 200, { failures: Array.isArray(failures) ? failures : [] });
    },
    '/inbox': (req, res) => {
      if (!guard(req, res, ['GET', 'DELETE'])) return;
      if (req.method === 'GET') {
        if (!inbox) return sendJson(res, 200, { items: [], total: 0, limit: 50, offset: 0, hasMore: false, maxSize: 100, unreadCount: 0 });
        const opts = {};
        try {
          const parsed = new URL(req.url || '/inbox', 'http://localhost');
          const rawLimit = parsed.searchParams.get('limit');
          const rawOffset = parsed.searchParams.get('offset');
          const rawUnread = parsed.searchParams.get('unreadOnly');
          if (rawLimit !== null && rawLimit !== '' && Number.isFinite(Number(rawLimit)) && Number(rawLimit) > 0) opts.limit = Math.floor(Number(rawLimit));
          if (rawOffset !== null && rawOffset !== '' && Number.isFinite(Number(rawOffset)) && Number(rawOffset) >= 0) opts.offset = Math.floor(Number(rawOffset));
          if (rawUnread === '1' || rawUnread === 'true') opts.unreadOnly = true;
          const rawKind = parsed.searchParams.get('kind');
          const rawQ = parsed.searchParams.get('q');
          if (rawKind) opts.kind = rawKind.slice(0, 32);
          if (rawQ) opts.q = rawQ.slice(0, 100);
        } catch { /* fallback to default pagination */ }
        return sendJson(res, 200, inbox.list(opts));
      }
      if (!isSameOriginIfPresent(req)) return forbidden(res, 'untrusted origin');
      return sendJson(res, 200, inbox ? inbox.clear() : { unreadCount: 0 });
    },
    '/presence': async (req, res) => {
      if (!guard(req, res, ['POST'], { sameOrigin: true })) return;
      const body = await parseJsonOr400(req, res);
      if (body === undefined) return;
      if (!body || typeof body !== 'object' || typeof body.clientId !== 'string' || body.clientId.trim() === '' || body.clientId.length > 64) {
        return sendJson(res, 400, { error: 'invalid presence clientId' });
      }
      return sendJson(res, 200, { ok: true, active: Boolean(typeof reportPresence === 'function' ? reportPresence(body) : false) });
    },
    '/inbox/read': async (req, res) => {
      if (!guard(req, res, ['POST'], { sameOrigin: true })) return;
      const body = await parseJsonOr400(req, res);
      if (body === undefined) return;
      const ids = body && typeof body === 'object' ? (body.ids ?? 'all') : 'all';
      if (typeof ackEscalation === 'function') {
        if (ids === 'all' || ids === undefined || ids === null) {
          ackEscalation('');
        } else if (Array.isArray(ids) && inbox && typeof inbox.sessionIdsFor === 'function') {
          for (const sid of inbox.sessionIdsFor(ids)) ackEscalation(sid);
        }
      }
      return sendJson(res, 200, inbox ? inbox.markRead(ids) : { unreadCount: 0 });
    },
    '/inbox/digest': async (req, res) => {
      if (!guard(req, res, ['POST'], { sameOrigin: true })) return;
      if (!isJsonRequest(req)) return sendJson(res, 400, { error: 'content-type must be application/json' });
      const result = typeof triggerDigest === 'function' ? await triggerDigest() : { count: 0, summary: '', id: null, delivered: false };
      return sendJson(res, 200, { ok: true, ...result });
    },
    '/desktop-focus': handleDesktopFocus,
    '/native-activation': async (req, res) => {
      if (!guard(req, res, ['POST'], { desktop: true })) return;
      const body = await parseJsonOr400(req, res, 'invalid activation body');
      if (body === undefined) return;
      if (typeof body?.ticket !== 'string' || !/^[0-9a-f]{48}$/.test(body.ticket)) return sendJson(res, 400, { error: 'invalid activation ticket' });
      if (body.phase === 'prepare') {
        const entry = nativeBroker.peek(body.ticket);
        if (!entry) return sendJson(res, 410, { activated: false });
        const config = store.getConfig();
        return sendJson(res, 200, { autoFocus: config.enabled && config.autoFocus && entry.autoFocus });
      }
      if (body.phase !== undefined) return sendJson(res, 400, { error: 'invalid activation phase' });
      const entry = nativeBroker.activate(body.ticket, { foregroundGranted: body.foregroundGranted === true });
      if (!entry) return sendJson(res, 410, { activated: false });
      await nativeEvent({ event: 'activated', ...entry, foregroundGranted: body.foregroundGranted === true });
      return sendJson(res, 200, { activated: true });
    },
    '/native-notifications': async (req, res) => {
      if (!guard(req, res, ['GET', 'POST', 'DELETE'], { desktop: true })) return;
      if (req.method === 'GET') return sendJson(res, 200, nativeBroker.debug?.() ?? { supported: nativeBroker.supported });
      const body = await parseJsonOr400(req, res, 'invalid native body');
      if (body === undefined) return;
      if (!nativeBroker.supported) return sendJson(res, 503, { error: 'native notifications unavailable' });
      if (req.method === 'DELETE') {
        if (typeof body?.clientId !== 'string' || body.clientId.length > 48 || !/^pharos-wf-[a-z0-9]+-[a-z0-9]+$/.test(body.clientId)) {
          return sendJson(res, 400, { error: 'invalid native client' });
        }
        await nativeBroker.release(body.clientId);
        for (const [key, frame] of nativeActivations) if (frame.clientId === body.clientId) nativeActivations.delete(key);
        return sendJson(res, 200, { released: true });
      }
      if (!validNativeNotification(body)) return sendJson(res, 400, { error: 'invalid native notification' });
      const config = store.getConfig();
      if (!config.enabled || !config.toast) return sendJson(res, 200, { requested: false });
      return sendJson(res, 200, await nativeBroker.show(body));
    },
    '/workflow-history': async (req, res) => {
      if (!guard(req, res, ['POST'], { desktop: true })) return;
      const body = await parseJsonOr400(req, res, 'invalid history body');
      if (body === undefined) return;
      if (!validWorkflowTags(body?.tags)) return sendJson(res, 400, { error: 'invalid workflow notification identifiers' });
      const removed = await removeWorkflowHistory(body.tags);
      return sendJson(res, removed ? 200 : 503, { removed });
    },
  };

  const sendRemoteHtml = (res, status, html) => {
    res.writeHead(status, { ...REMOTE_SEC_HEADERS, 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  };
  const sendRemoteJson = (res, status, payload) => {
    res.writeHead(status, { ...REMOTE_SEC_HEADERS, 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  };
  const readRawBody = async (req, limit = JSON_BODY_LIMIT) => {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > limit) throw new Error('request body too large');
      chunks.push(buf);
    }
    return Buffer.concat(chunks).toString('utf8');
  };
  const handleRemoteAction = async (req, res, actionId, urlObj) => {
    const cfg = store.getConfig();
    if (!remoteApproval || cfg?.remoteApproval?.enabled !== true || cfg?.remoteApproval?.webEnabled !== true) {
      return notFound(res);
    }
    const lang = resolveHostLanguage(cfg.language);
    const wantsJson = String(req?.headers?.accept || '').includes('application/json')
      && !String(req?.headers?.accept || '').includes('text/html');
    const reply = (status, entry, opts, jsonBody) => (
      wantsJson
        ? sendRemoteJson(res, status, jsonBody)
        : sendRemoteHtml(res, status, renderRemoteActionHtml(entry, { actionId, lang, ...opts }))
    );

    if (req.method === 'GET') {
      const sig = urlObj.searchParams.get('sig') || '';
      if (!remoteApproval.verifySignature(actionId, sig)) {
        return reply(403, null, { error: lang === 'en' ? 'Invalid signature.' : '签名无效。' }, { ok: false, error: 'invalid signature' });
      }
      const entry = remoteApproval.get(actionId);
      if (!entry) return reply(410, null, {}, { ok: false, code: 'GONE', state: 'not-found' });
      if (entry.state !== 'pending') return reply(410, entry, { sig }, { ok: false, code: 'GONE', state: entry.state });
      return reply(200, entry, { sig }, { ok: true, entry });
    }

    if (req.method === 'POST') {
      const ctype = String(req?.headers?.['content-type'] || '').toLowerCase();
      let raw;
      try { raw = await readRawBody(req); } catch (err) {
        return reply(400, null, { error: String(err.message ?? err) }, { ok: false, error: String(err.message ?? err) });
      }
      let data = {};
      let isForm = false;
      if (ctype.includes('application/json')) {
        try {
          const parsed = raw ? JSON.parse(raw) : {};
          data = (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
        } catch {
          return reply(400, null, { error: 'invalid JSON body' }, { ok: false, error: 'invalid JSON body' });
        }
      } else if (ctype.includes('application/x-www-form-urlencoded')) {
        isForm = true;
        const params = new URLSearchParams(raw);
        for (const [k, v] of params.entries()) {
          if (Object.prototype.hasOwnProperty.call(data, k)) {
            data[k] = Array.isArray(data[k]) ? [...data[k], v] : [data[k], v];
          } else {
            data[k] = v;
          }
        }
      } else {
        return reply(400, null, { error: 'unsupported content-type' }, { ok: false, error: 'unsupported content-type' });
      }
      const sig = typeof data.sig === 'string' ? data.sig : '';
      if (!remoteApproval.verifySignature(actionId, sig)) {
        return reply(403, null, { error: lang === 'en' ? 'Invalid signature.' : '签名无效。' }, { ok: false, error: 'invalid signature' });
      }
      const entryBefore = remoteApproval.get(actionId);
      let payload;
      if (data.cancelled === true || data.cancelled === 'true') {
        payload = { cancelled: true };
      } else if (isForm && entryBefore?.kind === 'question' && !data.decision && Array.isArray(entryBefore.questions)) {
        payload = {
          answers: entryBefore.questions.map((q) => {
            const rawSel = data[`q:${q.id}`];
            const selected = Array.isArray(rawSel) ? rawSel : (typeof rawSel === 'string' && rawSel !== '' ? [rawSel] : []);
            const rawCustom = data[`c:${q.id}`];
            const custom = typeof rawCustom === 'string' && rawCustom.trim() !== '' ? rawCustom.trim() : undefined;
            return { id: q.id, selected, ...(custom !== undefined ? { custom } : {}) };
          }),
        };
      } else {
        payload = {
          ...(typeof data.decision === 'string' ? { decision: data.decision } : {}),
          ...(typeof data.custom === 'string' ? { custom: data.custom } : {}),
          ...(Array.isArray(data.answers) ? { answers: data.answers } : {}),
        };
      }
      const outcome = await remoteApproval.resolveRemote(actionId, payload, { channel: 'web' });
      if (!outcome.ok) {
        if (outcome.code === 'GONE') {
          return reply(410, remoteApproval.get(actionId), { sig }, { ok: false, code: 'GONE', state: outcome.state });
        }
        const currentEntry = outcome.entry || remoteApproval.get(actionId) || entryBefore;
        return reply(400, currentEntry, { sig, error: outcome.error || outcome.code }, outcome);
      }
      const doneText = lang === 'en' ? 'Action recorded. You can close this page.' : '操作已提交，你可以关闭此页面。';
      return reply(200, outcome.entry, { result: doneText }, outcome);
    }

    res.writeHead(405, { ...REMOTE_SEC_HEADERS, allow: 'GET, POST' });
    res.end();
  };

  const handler = (req, res) => {
    let pathname = '/';
    let urlObj = new URL('http://pharos.local/');
    try {
      urlObj = new URL(req.url ?? '/', 'http://pharos.local');
      pathname = urlObj.pathname;
    } catch { /* fall through to 404 */ }
    const suffix = pathname.replace(/^\/pharos\/api/, '') || '/';
    const remoteMatch = REMOTE_ACTION_SUFFIX_RE.exec(suffix);
    if (remoteMatch) {
      Promise.resolve(handleRemoteAction(req, res, remoteMatch[1], urlObj)).catch((error) => {
        log(`remote action failed: ${String(error)}`);
        try {
          if (res.headersSent) res.destroy();
          else sendRemoteJson(res, 500, { ok: false, error: 'internal error' });
        } catch { /* already closed */ }
      });
      return;
    }
    const handle = routeTable[suffix];
    if (!handle) return notFound(res);
    Promise.resolve(handle(req, res)).catch((error) => {
      log(`route ${suffix} failed: ${String(error)}`);
      try {
        if (res.headersSent) res.destroy();
        else sendJson(res, 500, { error: 'internal error' });
      } catch { /* already closed */ }
    });
  };

  const dispose = webServer.register({ kind: 'prefix', path: '/pharos/api', auth: pharosRouteAuth, handler });
  const disposeRoutes = () => {
    stopped = true;
    nativeActivations.clear();
    nativeBroker.dispose();
    unsubscribe();
    for (const client of [...clients]) removeClient(client);
    if (typeof dispose === 'function') {
      try { dispose(); } catch { /* already removed */ }
    }
  };
  disposeRoutes.sseClientCount = () => clients.size;
  return disposeRoutes;
}
