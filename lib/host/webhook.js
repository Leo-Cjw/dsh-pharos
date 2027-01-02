/**
 * dsh-pharos — host half: outbound webhook sender (9 channels) with signing,
 * SSRF IP pinning, bounded response reading, retry/backoff, and failure ring.
 * Zero runtime dependencies.
 */

import { createHash, createHmac, randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Readable } from 'node:stream';
import { isQuietNow, formatDuration, resolveHostLanguage } from './frames.js';
import { workspaceNameOf } from './workspace.js';

export const WEBHOOK_TIMEOUT_MS = 5000;
export const WEBHOOK_MAX_RETRIES = 3; // retries AFTER the first attempt
export const WEBHOOK_BACKOFF_BASE_MS = 1000;
export const WEBHOOK_MAX_RETRY_DELAY_MS = 60_000;
export const WEBHOOK_FAILURE_RING_SIZE = 50;

const METADATA_HOSTS = new Set(['metadata.google.internal', 'metadata.goog', 'fd00:ec2::254']);

const ALWAYS_BLOCKED_LIST = new BlockList();
ALWAYS_BLOCKED_LIST.addSubnet('169.254.0.0', 16, 'ipv4');
ALWAYS_BLOCKED_LIST.addAddress('100.100.100.200', 'ipv4');
ALWAYS_BLOCKED_LIST.addSubnet('fe80::', 10, 'ipv6');
ALWAYS_BLOCKED_LIST.addAddress('fd00:ec2::254', 'ipv6');

const PRIVATE_OR_SPECIAL_LIST = new BlockList();
PRIVATE_OR_SPECIAL_LIST.addSubnet('0.0.0.0', 8, 'ipv4');
PRIVATE_OR_SPECIAL_LIST.addSubnet('10.0.0.0', 8, 'ipv4');
PRIVATE_OR_SPECIAL_LIST.addSubnet('100.64.0.0', 10, 'ipv4');
PRIVATE_OR_SPECIAL_LIST.addSubnet('127.0.0.0', 8, 'ipv4');
PRIVATE_OR_SPECIAL_LIST.addSubnet('172.16.0.0', 12, 'ipv4');
PRIVATE_OR_SPECIAL_LIST.addSubnet('192.0.0.0', 24, 'ipv4');
PRIVATE_OR_SPECIAL_LIST.addSubnet('192.0.2.0', 24, 'ipv4');
PRIVATE_OR_SPECIAL_LIST.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE_OR_SPECIAL_LIST.addSubnet('198.18.0.0', 15, 'ipv4');
PRIVATE_OR_SPECIAL_LIST.addSubnet('198.51.100.0', 24, 'ipv4');
PRIVATE_OR_SPECIAL_LIST.addSubnet('203.0.113.0', 24, 'ipv4');
PRIVATE_OR_SPECIAL_LIST.addSubnet('224.0.0.0', 4, 'ipv4');
PRIVATE_OR_SPECIAL_LIST.addSubnet('240.0.0.0', 4, 'ipv4');
PRIVATE_OR_SPECIAL_LIST.addAddress('::', 'ipv6');
PRIVATE_OR_SPECIAL_LIST.addAddress('::1', 'ipv6');
PRIVATE_OR_SPECIAL_LIST.addSubnet('::', 96, 'ipv6');
PRIVATE_OR_SPECIAL_LIST.addSubnet('::ffff:0:0:0', 96, 'ipv6');
PRIVATE_OR_SPECIAL_LIST.addSubnet('64:ff9b::', 96, 'ipv6');
PRIVATE_OR_SPECIAL_LIST.addSubnet('64:ff9b:1::', 48, 'ipv6');
PRIVATE_OR_SPECIAL_LIST.addSubnet('100::', 64, 'ipv6');
PRIVATE_OR_SPECIAL_LIST.addSubnet('2001::', 32, 'ipv6');
PRIVATE_OR_SPECIAL_LIST.addSubnet('2002::', 16, 'ipv6');
PRIVATE_OR_SPECIAL_LIST.addSubnet('fc00::', 7, 'ipv6');
PRIVATE_OR_SPECIAL_LIST.addSubnet('fec0::', 10, 'ipv6');
PRIVATE_OR_SPECIAL_LIST.addSubnet('ff00::', 8, 'ipv6');

function parseIpv4Octets(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  return nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? nums : null;
}

function expandIpv6Groups(host) {
  const bare = String(host ?? '').split('%')[0].toLowerCase();
  const parts = bare.split('::');
  if (parts.length > 2) return null;
  const parseSide = (side) => {
    if (side === '') return [];
    const tokens = side.split(':');
    const groups = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const octets = parseIpv4Octets(tok);
        if (!octets) return null;
        groups.push(((octets[0] << 8) | octets[1]) >>> 0, ((octets[2] << 8) | octets[3]) >>> 0);
      } else if (/^[0-9a-f]{1,4}$/.test(tok)) {
        groups.push(parseInt(tok, 16));
      } else {
        return null;
      }
    }
    return groups;
  };
  const left = parseSide(parts[0]);
  if (!left) return null;
  if (parts.length === 1) return left.length === 8 ? left : null;
  const right = parseSide(parts[1]);
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

function ipv4FromGroups(hi, lo) {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function extractEmbeddedIpv4s(host) {
  const groups = expandIpv6Groups(host);
  if (!groups) return [];
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return [ipv4FromGroups(g6, g7)];
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return [ipv4FromGroups(g6, g7)];
  }
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return [ipv4FromGroups(g6, g7)];
  }
  // 本地 NAT64 前缀 64:ff9b:1::/48：无法获知路由器实际使用的 RFC 6052 前缀长度（/48、/56、/64、/96），
  // 故采用多布局 fail-closed 恒拦元数据/link-local；共享 /48 下中间位命中 169.254.0.0/16 的更具体 /96 前缀
  // （如 64:ff9b:1:a9fe::/96）在 allowPrivate=true 时也会按安全优先被拒。
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 1) {
    const b = [];
    for (let i = 0; i < 8; i++) {
      b.push((groups[i] >> 8) & 0xff, groups[i] & 0xff);
    }
    return [
      `${b[12]}.${b[13]}.${b[14]}.${b[15]}`, // /96
      `${b[9]}.${b[10]}.${b[11]}.${b[12]}`,  // /64
      `${b[7]}.${b[9]}.${b[10]}.${b[11]}`,   // /56
      `${b[6]}.${b[7]}.${b[9]}.${b[10]}`,    // /48
    ];
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && (g6 !== 0 || g7 > 1)) {
    return [ipv4FromGroups(g6, g7)];
  }
  if (g0 === 0x2002) {
    return [ipv4FromGroups(g1, g2)];
  }
  if (g0 === 0x2001 && g1 === 0) {
    return [ipv4FromGroups(g6 ^ 0xffff, g7 ^ 0xffff)];
  }
  return [];
}

/** 校验单个 IP 地址：恒拦云元数据与 link-local（IPv4/IPv6 及内嵌 IPv4），默认拦内网/回环/组播/保留段。 */
export function validateWebhookIp(ip, { allowPrivate = false } = {}) {
  const host = String(ip ?? '').replace(/^\[|\]$/g, '').toLowerCase();
  if (METADATA_HOSTS.has(host)) return { ok: false, reason: `blocked metadata host: ${host}` };
  const ipVer = isIP(host);
  if (ipVer === 4) {
    if (ALWAYS_BLOCKED_LIST.check(host, 'ipv4')) return { ok: false, reason: `blocked metadata/link-local address: ${host}` };
    if (!allowPrivate && PRIVATE_OR_SPECIAL_LIST.check(host, 'ipv4')) {
      return { ok: false, reason: `blocked private/loopback/reserved address: ${host}` };
    }
  } else if (ipVer === 6) {
    if (ALWAYS_BLOCKED_LIST.check(host, 'ipv6')) {
      return { ok: false, reason: `blocked link-local IPv6 address: ${host}` };
    }
    for (const embedded of extractEmbeddedIpv4s(host)) {
      if (ALWAYS_BLOCKED_LIST.check(embedded, 'ipv4')) {
        return { ok: false, reason: `blocked metadata/link-local address: ${host}` };
      }
      if (!allowPrivate && PRIVATE_OR_SPECIAL_LIST.check(embedded, 'ipv4')) {
        return { ok: false, reason: `blocked private/loopback/reserved address: ${host}` };
      }
    }
    if (!allowPrivate && PRIVATE_OR_SPECIAL_LIST.check(host, 'ipv6')) {
      return { ok: false, reason: `blocked private/loopback/reserved IPv6 address: ${host}` };
    }
  }
  return { ok: true };
}

/**
 * 零依赖固定 IP 的 HTTP/HTTPS 请求（消除 DNS 预校验与 fetch 二次解析之间的 TOCTOU 窗口）。
 * 保留原始 Host 头与 TLS SNI servername，支持多个已校验地址回退，返回 fetch 兼容的最小 Response 对象。
 */
export function pinnedHttpRequest(rawUrl, { method = 'POST', headers = {}, body, signal } = {}, pinnedAddrs) {
  const parsed = new URL(rawUrl);
  const isHttps = parsed.protocol === 'https:';
  const transport = isHttps ? https : http;
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  const payload = body === undefined || body === null ? null : Buffer.from(body);
  const reqHeaders = { ...headers, host: parsed.host };
  if (payload && reqHeaders['content-length'] === undefined && reqHeaders['Content-Length'] === undefined) {
    reqHeaders['content-length'] = String(payload.length);
  }
  const addrList = Array.isArray(pinnedAddrs) ? pinnedAddrs : [pinnedAddrs];
  const reqOpts = {
    hostname,
    port: parsed.port || undefined,
    path: `${parsed.pathname}${parsed.search}`,
    method,
    headers: reqHeaders,
    signal,
    lookup: (_host, opts, cb) => {
      const callback = typeof opts === 'function' ? opts : cb;
      const all = typeof opts === 'object' && opts !== null && opts.all === true;
      if (all) callback(null, addrList);
      else callback(null, addrList[0].address, addrList[0].family);
    },
    ...(isHttps && !isIP(hostname) ? { servername: hostname } : {}),
  };
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      fn(val);
    };
    const req = transport.request(reqOpts, (res) => {
      const status = res.statusCode ?? 0;
      const webBody = Readable.toWeb(res);
      done(resolve, {
        ok: status >= 200 && status < 300,
        status,
        headers: {
          get(name) {
            const v = res.headers[String(name).toLowerCase()];
            return Array.isArray(v) ? v.join(', ') : (v ?? null);
          },
        },
        body: webBody,
        text: async () => {
          const chunks = [];
          for await (const c of res) chunks.push(c);
          return Buffer.concat(chunks).toString('utf8');
        },
      });
    });
    req.on('error', (err) => done(reject, err));
    if (payload) req.write(payload);
    req.end();
  });
}

/** 校验 Webhook URL：仅允许 http/https，恒拦云元数据/link-local，默认拦内网/回环。 */
export function validateWebhookUrl(rawUrl, { allowPrivate = false } = {}) {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') return { ok: false, reason: 'webhook URL is empty' };
  let parsed;
  try { parsed = new URL(rawUrl.trim()); } catch { return { ok: false, reason: 'invalid webhook URL' }; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `unsupported webhook protocol: ${parsed.protocol}` };
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (host === '') return { ok: false, reason: 'webhook host is empty' };
  if (METADATA_HOSTS.has(host)) return { ok: false, reason: `blocked metadata host: ${host}` };

  const ipVer = isIP(host);
  if (ipVer !== 0) {
    const ipCheck = validateWebhookIp(host, { allowPrivate });
    if (!ipCheck.ok) return ipCheck;
  } else if (!allowPrivate) {
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
      return { ok: false, reason: `blocked local hostname: ${host}` };
    }
  }
  return { ok: true, url: parsed.toString(), hostname: host, isIp: ipVer !== 0 };
}

/** 脱敏 Webhook URL，避免在失败缓冲与 API 响应中泄漏 token / 签名。 */
export function sanitizeWebhookUrl(rawUrl, channel) {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') return '';
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return 'invalid-url';
  }
  const ch = typeof channel === 'string' ? channel.toLowerCase() : '';
  const host = parsed.hostname.toLowerCase();
  let pathname = parsed.pathname
    .replace(/\/bot[^/]+/i, '/bot***')
    .replace(/\/services\/.+$/i, '/services/***')
    .replace(/(\/api\/webhooks\/[^/]+)\/[^/]+/i, '$1/***')
    .replace(/(\/open-apis\/bot\/v2\/hook)\/[^/]+/i, '$1/***');
  if (
    ch === 'bark' || host === 'api.day.app'
    || ch === 'ntfy' || host === 'ntfy.sh'
  ) {
    if (/^\/[^/]+/.test(pathname)) {
      pathname = pathname.replace(/^\/[^/]+.*$/, '/***');
    }
  }
  const search = parsed.search ? '?***' : '';
  return `${parsed.origin}${pathname}${search}`;
}

/** Template tokens: {title}/{note}/{kind}/{kindLabel}/{sessionId}/{sessionTitle}/{tokens}/{duration}/{cache}/{tps}/{summary}/{time}(本地)/{isoTime}(UTC)/{ts}. */
/** kind → 中文标签（{kindLabel}）。未知 kind 原样输出，避免静默丢信息。 */
const KIND_LABELS = {
  done: '完成', error: '出错', interrupted: '中断', limit: '达到上限',
  job: '后台任务', remote: '远程', test: '测试', workflow: '工作流进展',
  'needs-you': '需要你', needs_you: '需要你', attention: '需要你', agents: '子代理登记', watchdog: '看门狗告警',
};

const KIND_LABELS_EN = {
  done: 'Done', error: 'Error', interrupted: 'Interrupted', limit: 'Limit reached',
  job: 'Background job', remote: 'Remote', test: 'Test', workflow: 'Workflow',
  'needs-you': 'Needs you', needs_you: 'Needs you', attention: 'Needs you', agents: 'Subagents', watchdog: 'Watchdog alert',
};

/**
 * 该行是否是「空壳行」—— 只有空白 / markdown 标记 / 图标 / 装饰符，没有任何实义字符。
 * 例：`"> "`、`"⏱ "`、`"🔢 "`、`"**"`、`"--- "` 都算；`"💾 缓存 "` 不算（含「缓存」二字）。
 */
function isResidualLine(line) {
  const t = String(line).trim();
  if (t === '') return false;              // 纯空行保留（markdown 分段）
  // 分隔线 / 标题线是**有效内容**，不能当空壳删掉
  if (/^(?:[-*_]\s*){3,}$/.test(t) || /^#{1,6}\s*$/.test(t)) return false;
  // 去掉 markdown 标记、emoji/符号、几何字符、空白后若为空 → 空壳行
  return /^[\s>*#\-–—_~`|$\[\](){}!?.:;,'"^=+*\/·•—…「」【】《》\u2000-\u2BFF\uFE0F\u{1F000}-\u{1FAFF}]*$/u.test(t);
}

/** 从 note 里剥掉末尾的「（耗时 …，…）」或英文统计括号（note 已带统计且模板另行排版时用）。 */
function stripNoteStats(note, frame, lang = 'zh') {
  const stats = summaryOf(frame, lang);
  if (stats === '') return note;
  // noteFor 产出的形态：`（耗时 24s，10505 tokens，缓存命中 99%，7.9 tok/s）` 或 ` (duration 24s, 10505 tokens, cache 99%, 7.9 tok/s)`
  return note
    .replace(/（[^（）]*）\s*$/, '')
    .replace(/\s*\([^()]*\b(?:duration|tokens|cache|tok\/s)\b[^()]*\)\s*$/, '')
    .trimEnd();
}

/**
 * 从 note 里剥掉「「会话名」」或 `"会话名"`（首行已由 {title} 列出时用）。
 * ⚠️ 剥完必须收掉悬空的冒号/空格 —— 否则留下「任务完成：」这种半截句。
 */
function stripNoteTitle(note, frame) {
  const title = frame && typeof frame.sessionTitle === 'string' ? frame.sessionTitle : '';
  if (title === '') return note;
  return note
    .replace(`「${title}」`, '')
    .replace(`"${title}"`, '')
    .replace(/[：:]\s*\n\s*$/, '')   // 行尾只剩冒号 → 去掉（含换行）
    .replace(/[：:]\s+/g, ' ')       // 冒号后多空格 → 单空格（出错： + Connection）
    .replace(/[：:]\s*$/, '')        // 行尾只剩冒号 → 去掉
    .trim();
}

/** 帧的统计摘要（{summary}）——仅含存在的项，无值则整段为空（不留「··」残渣）。 */
function summaryOf(frame, lang = 'zh') {
  const parts = [];
  if (typeof frame?.durationMs === 'number' && Number.isFinite(frame.durationMs) && frame.durationMs > 0) {
    parts.push(formatDuration(frame.durationMs));
  }
  if (typeof frame?.tokens === 'number' && Number.isFinite(frame.tokens) && frame.tokens > 0) {
    parts.push(`${frame.tokens} tokens`);
  }
  if (typeof frame?.cacheHitRate === 'number' && Number.isFinite(frame.cacheHitRate)) {
    const pct = Math.round(frame.cacheHitRate * 100);
    parts.push(lang === 'en' ? `cache ${pct}%` : `缓存命中 ${pct}%`);
  }
  if (typeof frame?.tps === 'number' && Number.isFinite(frame.tps) && frame.tps > 0) {
    parts.push(`${frame.tps.toFixed(1)} tok/s`);
  }
  return parts.join(' · ');
}

/** 解析 webhook 语言：'zh'/'en' 直接生效，'auto' 读取 env/系统 locale，缺省回退 'zh'。 */
export function resolveWebhookLanguage(lang, env = process.env) {
  return resolveHostLanguage(lang, env);
}

export function renderTemplate(template, frame, opts = {}) {
  if (typeof template !== 'string' || template === '') return frame && frame.note ? frame.note : '';
  const lang = resolveWebhookLanguage(opts?.language, opts?.env);
  const kindLabels = lang === 'en' ? KIND_LABELS_EN : KIND_LABELS;
  // 防重复：模板里既排了统计（{summary} 或各统计 token）、又用 {note} 时，
  // note 里的「会话名 + 统计括号」会与之重复两份。故按模板内容自动裁剪 note：
  //   · 含 {summary}          → note 去掉统计括号（omitStats）
  //   · 含 {title}           → note 去掉「会话名」（omitTitle，否则首行已列会话名）
  // 两者都默认 false，故未用这些 token 的既有模板行为完全不变。
  const hasSummary = template.includes('{summary}');
  const hasDetail = /\{duration\}|\{tokens\}|\{cache\}|\{tps\}/.test(template);
  const hasTitle = template.includes('{title}') || template.includes('{sessionTitle}');
  let note = frame && typeof frame.note === 'string' ? frame.note : '';
  if (note !== '' && (hasSummary || hasDetail)) {
    note = stripNoteStats(note, frame, lang);
  }
  if (note !== '' && hasTitle) {
    note = stripNoteTitle(note, frame);
  }
  // ⚠️ {time} 必须是**本地**时间。toISOString() 返回 UTC（东八区差 8 小时），
  // 用户看到「时间：2026-10-07T13:01:33.217Z」而实际是 21:01 —— 无法用来核对事件。
  // 保留一个 {isoTime} token 给确实需要 UTC 的场景（如与外部系统对时）。
  const d = new Date(frame && frame.ts ? frame.ts : Date.now());
  const pad = (v) => String(v).padStart(2, '0');
  const localTime = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const tokens = {
    '{title}': String(frame?.sessionTitle ?? ''),
    '{sessionTitle}': String(frame?.sessionTitle ?? ''),
    '{note}': note,   // 已按模板内容裁剪过（见上方防重复逻辑）
    '{kind}': String(frame?.kind ?? ''),
    '{sessionId}': String(frame?.sessionId ?? ''),
    '{tokens}': frame?.tokens !== undefined && frame.tokens !== null ? String(frame.tokens) : '',
    '{duration}': frame?.durationMs !== undefined ? formatDuration(frame.durationMs) : '',
    // {cache} 缓存命中率：0~1 小数 → 百分数取整（展示口径对齐 noteFor）。
    // {tps} 每秒 token：1 位小数。两者均「有值才填」，无值空串（不出现 undefined/NaN）。
    '{cache}': typeof frame?.cacheHitRate === 'number' && Number.isFinite(frame.cacheHitRate)
      ? `${Math.round(frame.cacheHitRate * 100)}%` : '',
    '{tps}': typeof frame?.tps === 'number' && Number.isFinite(frame.tps)
      ? `${frame.tps.toFixed(1)} tok/s` : '',
    // v0.6.1：{summary} 统计摘要（无任何统计时为空串，可整行隐藏）；{kindLabel} kind 的中/英文标签
    '{summary}': summaryOf(frame, lang),
    '{kindLabel}': kindLabels[String(frame?.kind ?? '')] ?? String(frame?.kind ?? ''),
    '{cwd}': String(frame?.cwd ?? ''),
    '{branch}': String(frame?.branch ?? ''),
    '{workspace}': workspaceNameOf(frame?.cwd),
    '{time}': localTime,
    '{isoTime}': d.toISOString(),
    '{ts}': frame?.ts !== undefined ? String(frame.ts) : '',
  };
  const hardLineBreaks = opts?.channel === undefined || opts.channel === 'dingtalk' || opts.channel === 'wecom';
  return template
    .replace(/\{(?:title|sessionTitle|note|kind|kindLabel|sessionId|tokens|duration|cache|tps|summary|cwd|branch|workspace|time|isoTime|ts)\}/g, (match) => tokens[match])
    // 清理「残留空壳行」：token 无值时会留下裸的 "> "、"⏱ "、"🔢 " 之类，markdown 里
    // 渲染成空引用块 / 空列表项。判定：该行去掉 markdown 标记后只剩空白/图标/常见装饰符。
    // ⚠️ **不做整行 trim、不动纯空行** —— markdown 靠空行分段，误删会让整块挤成一段。
    .split('\n')
    .filter((line) => !isResidualLine(line))
    // 🔑 钉钉 markdown 的换行规则（官方 FAQ 原文）：
    //    「换行格式： \n 重要 \n前后两个空格」——即**行尾必须有两个空格**才是硬换行；
    //    否则单个 \n 会被折叠成空格。真机三轮实测：裸行、`> ` 引用块逐行都救不了，
    //    只有行尾两空格有效。
    //    这里**自动补齐**，让「写了独立一行」就等于「显示为独立一行」，
    //    预设与用户自定义模板都不必知道这个隐晦约定（用户也记不住）。
    .map((line, i, arr) => {
      if (!hardLineBreaks) return line;
      const next = arr[i + 1];
      if (next === undefined || line.trim() === '' || next.trim() === '') return line;
      return / {2}$/.test(line) ? line : `${line}  `;
    })
    .join('\n')
    // 空壳行被删后会留下连续空行（如某档 4 个统计项全空）。markdown 本就会把它们合并成
    // 一个段落分隔，故视觉无差异；这里折叠成单个空行，让载荷与测试断言都更好读。
    .replace(/\n{3,}/g, '\n\n');
}

function hmacBase64(secret, content) {
  return createHmac('sha256', String(secret)).update(content).digest('base64');
}

function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function encodeRfc2047(text) {
  const s = String(text ?? '');
  if (!/[^\x20-\x7E]/.test(s)) return s;
  return `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
}

function truncateUtf8Bytes(text, maxBytes, suffix = '…') {
  const s = String(text ?? '');
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const budget = Math.max(0, maxBytes - suffixBytes);
  let out = '';
  let used = 0;
  for (const ch of s) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (used + chBytes > budget) break;
    out += ch;
    used += chBytes;
  }
  return maxBytes >= suffixBytes ? out + suffix : out;
}

function truncateCodePoints(text, maxChars, suffix = '…') {
  const s = String(text ?? '');
  if (s.length <= maxChars) return s;
  const chars = Array.from(s);
  if (chars.length <= maxChars) return s;
  if (maxChars <= 0) return '';
  const suffixChars = Array.from(suffix);
  if (maxChars <= suffixChars.length) return chars.slice(0, maxChars).join('');
  return chars.slice(0, maxChars - suffixChars.length).join('') + suffix;
}

function appendWithUtf8Budget(base, suffix, maxBytes) {
  if (!suffix) return truncateUtf8Bytes(base, maxBytes);
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  if (suffixBytes >= maxBytes) return truncateUtf8Bytes(`${base}${suffix}`, maxBytes);
  return `${truncateUtf8Bytes(base, maxBytes - suffixBytes)}${suffix}`;
}

function appendWithCodePointBudget(base, suffix, maxChars) {
  if (!suffix) return truncateCodePoints(base, maxChars);
  const suffixChars = Array.from(suffix).length;
  if (suffixChars >= maxChars) return truncateCodePoints(`${base}${suffix}`, maxChars);
  return `${truncateCodePoints(base, maxChars - suffixChars)}${suffix}`;
}

/**
 * Pure adapter: decide the outbound HTTP request for one webhook × frame.
 * Returns { url, method, headers, body } — fully inspectable by tests.
 */
export function buildWebhookRequest(webhook, frame, { now = Date.now(), language, env, telegramReplyMarkup } = {}) {
  const channel = typeof webhook?.channel === 'string' ? webhook.channel : 'generic';
  const baseContent = renderTemplate(webhook?.template, frame, { language, env, channel });
  const remoteWebUrl = typeof frame?.remoteAction?.webUrl === 'string' && frame.remoteAction.webUrl !== ''
    ? frame.remoteAction.webUrl
    : '';
  const remoteLang = resolveWebhookLanguage(language, env);
  const remoteLabel = remoteLang === 'en' ? 'Handle remotely' : '远程处理';
  const remoteSuffix = remoteWebUrl
    ? (channel === 'wecom' || channel === 'dingtalk' || channel === 'discord'
      ? `\n\n[${remoteLabel}](${remoteWebUrl})`
      : (channel === 'slack' || channel === 'generic'
        ? ''
        : `\n${remoteLabel}: ${remoteWebUrl}`))
    : '';
  const content = remoteSuffix ? `${baseContent}${remoteSuffix}` : baseContent;
  const tplHasTitle = typeof webhook?.template === 'string' && /\{(?:title|sessionTitle)\}/.test(webhook.template);
  const isUrgent = frame?.kind === 'error' || frame?.kind === 'limit' || frame?.kind === 'needs-you' || frame?.kind === 'watchdog' || frame?.severity === 'error' || frame?.severity === 'warn';
  const contentType = { 'content-type': 'application/json; charset=utf-8' };
  const nonEmptyTitle = (typeof frame?.sessionTitle === 'string' && frame.sessionTitle.trim() !== '')
    ? frame.sessionTitle
    : 'dsh-pharos';

  const bearerHeaders = (base = contentType) => (webhook.secret ? { ...base, authorization: `Bearer ${webhook.secret}` } : base);

  switch (channel) {
    case 'wecom': {
      const timestamp = Math.floor(now / 1000);
      const sign = createHash('sha256').update(`${timestamp}\n${webhook.secret ?? ''}`).digest('hex');
      const separator = webhook.url.includes('?') ? '&' : '?';
      return {
        url: `${webhook.url}${separator}timestamp=${timestamp}&sign=${sign}`,
        method: 'POST',
        headers: contentType,
        body: { msgtype: 'markdown', markdown: { content: appendWithUtf8Budget(baseContent, remoteSuffix, 4096) } },
      };
    }
    case 'feishu': {
      const timestamp = Math.floor(now / 1000);
      const secret = String(webhook.secret ?? '');
      const sign = createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64');
      return {
        url: webhook.url,
        method: 'POST',
        headers: contentType,
        body: {
          msg_type: 'text',
          content: { text: content },
          timestamp: String(timestamp),
          sign,
        },
      };
    }
    case 'dingtalk': {
      const timestamp = Math.floor(now); // DingTalk uses milliseconds
      const sign = hmacBase64(webhook.secret ?? '', `${timestamp}\n${webhook.secret ?? ''}`);
      const separator = webhook.url.includes('?') ? '&' : '?';
      return {
        url: `${webhook.url}${separator}timestamp=${timestamp}&sign=${encodeURIComponent(sign)}`,
        method: 'POST',
        headers: contentType,
        body: { msgtype: 'markdown', markdown: { title: nonEmptyTitle, text: content } },
      };
    }
    case 'bark': {
      const title = nonEmptyTitle;
      const level = isUrgent ? 'timeSensitive' : 'active';
      return {
        url: webhook.url,
        method: 'POST',
        headers: bearerHeaders(),
        body: { title, body: content, group: 'dsh-pharos', level, ...(remoteWebUrl ? { url: remoteWebUrl } : {}) },
      };
    }
    case 'ntfy': {
      const title = truncateUtf8Bytes(nonEmptyTitle, 700);
      const priority = isUrgent ? '4' : '3';
      const tagMap = {
        done: 'white_check_mark',
        error: 'x',
        'needs-you': 'bell',
        limit: 'warning',
        interrupted: 'scissors',
        watchdog: 'rotating_light',
      };
      return {
        url: webhook.url,
        method: 'POST',
        headers: bearerHeaders({
          'content-type': 'text/plain; charset=utf-8',
          'X-Title': encodeRfc2047(title),
          'X-Priority': priority,
          'X-Tags': tagMap[frame?.kind] || (frame?.severity === 'error' ? 'x' : (frame?.severity === 'warn' ? 'warning' : 'lighthouse')),
          ...(remoteWebUrl ? { Click: remoteWebUrl } : {}),
        }),
        body: content,
      };
    }
    case 'telegram': {
      const rawUrl = typeof webhook.url === 'string' ? webhook.url : '';
      const url = !rawUrl.includes('/bot') && webhook.secret
        ? `${rawUrl.replace(/\/+$/, '')}/bot${webhook.secret}/sendMessage`
        : rawUrl;
      let text;
      if (tplHasTitle) {
        text = escapeHtml(appendWithCodePointBudget(baseContent, remoteSuffix, 4096));
      } else {
        const safeTitle = truncateCodePoints(nonEmptyTitle, 256);
        const contentBudget = Math.max(0, 4096 - Array.from(safeTitle).length - 1);
        const safeContent = appendWithCodePointBudget(baseContent, remoteSuffix, contentBudget);
        text = `<b>${escapeHtml(safeTitle)}</b>\n${escapeHtml(safeContent)}`;
      }
      const chatId = typeof webhook.chatId === 'string' && webhook.chatId.trim() !== ''
        ? webhook.chatId.trim()
        : '';
      return {
        url,
        method: 'POST',
        headers: contentType,
        body: {
          ...(chatId ? { chat_id: chatId } : {}),
          text,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          ...(telegramReplyMarkup && typeof telegramReplyMarkup === 'object' ? { reply_markup: telegramReplyMarkup } : {}),
        },
      };
    }
    case 'slack': {
      const title = frame?.sessionTitle ? escapeHtml(frame.sessionTitle) : '';
      const safeContent = escapeHtml(content) + (remoteWebUrl ? `\n<${remoteWebUrl}|${escapeHtml(remoteLabel)}>` : '');
      const text = (!tplHasTitle && title) ? `*${title}*\n${safeContent}` : safeContent;
      return {
        url: webhook.url,
        method: 'POST',
        headers: bearerHeaders(),
        body: { text },
      };
    }
    case 'discord': {
      const neutralizeDiscordMentions = (text) => String(text ?? '').replace(/@(everyone|here)/gi, '@\u200b$1');
      const title = frame?.sessionTitle ? neutralizeDiscordMentions(frame.sessionTitle) : '';
      const safeBase = neutralizeDiscordMentions(baseContent);
      const baseText = (!tplHasTitle && title) ? `**${title}**\n${safeBase}` : safeBase;
      return {
        url: webhook.url,
        method: 'POST',
        headers: bearerHeaders(),
        body: { content: appendWithCodePointBudget(baseText, remoteSuffix, 2000), allowed_mentions: { parse: [] } },
      };
    }
    case 'generic':
    default: {
      const body = { ...frame };
      delete body.desktopSuppressed;
      const includeLoc = webhook?.includeLocation === true
        || (typeof webhook?.template === 'string' && /\{(cwd|branch|workspace)\}/.test(webhook.template));
      if (!includeLoc) {
        delete body.cwd;
        delete body.branch;
      }
      const headers = { ...contentType };
      if (typeof webhook?.secret === 'string' && webhook.secret !== '') {
        const msgId = typeof frame?.id === 'string' && frame.id !== '' ? frame.id : randomUUID();
        const tsSec = String(Math.floor(now / 1000));
        Object.assign(headers, signStandardWebhook(webhook.secret, msgId, tsSec, JSON.stringify(body)));
      }
      return {
        url: webhook.url,
        method: 'POST',
        headers,
        body,
      };
    }
  }
}

/**
 * Standard Webhooks v1.0.0 HMAC-SHA256 签名（仅 generic + 非空 secret 使用）。
 * 兼容 `whsec_<base64>` 前缀密钥与普通 UTF-8 密钥。
 */
export function signStandardWebhook(secret, msgId, timestampSec, rawPayload) {
  const keyBytes = secret.startsWith('whsec_')
    ? Buffer.from(secret.slice(6), 'base64')
    : Buffer.from(secret, 'utf8');
  const sig = createHmac('sha256', keyBytes)
    .update(`${msgId}.${timestampSec}.${rawPayload}`, 'utf8')
    .digest('base64');
  return {
    'webhook-id': String(msgId),
    'webhook-timestamp': String(timestampSec),
    'webhook-signature': `v1,${sig}`,
  };
}

const WEBHOOK_MAX_RESPONSE_BYTES = 16 * 1024;

const BUSINESS_ERROR_CHANNELS = new Set(['wecom', 'dingtalk', 'feishu', 'telegram']);

const NON_RETRYABLE_BUSINESS_CODES = {
  wecom: new Set([93000]),
  dingtalk: new Set([310000]),
  feishu: new Set([19021, 19024]),
  telegram: new Set([400, 401, 403, 404]),
};

function summarizeResponseText(text) {
  const s = String(text ?? '');
  return s.length > 200 ? `${s.slice(0, 200)}…` : s;
}

function cancelResponseBody(res) {
  try {
    res?.body?.cancel?.()?.catch?.(() => {});
  } catch { /* ignore cancel errors */ }
}

export async function readResponseTextBounded(res, maxBytes = WEBHOOK_MAX_RESPONSE_BYTES) {
  try {
    if (res?.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      let truncated = false;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          const buf = Buffer.from(value.buffer ?? value, value.byteOffset ?? 0, value.byteLength ?? value.length);
          const remaining = maxBytes - total;
          if (buf.length > remaining) {
            if (remaining > 0) chunks.push(buf.subarray(0, remaining));
            total = maxBytes;
            truncated = true;
            await reader.cancel().catch(() => {});
            break;
          }
          chunks.push(buf);
          total += buf.length;
        }
      } finally {
        reader.releaseLock?.();
      }
      return { text: Buffer.concat(chunks, total).toString('utf8'), truncated, readError: null };
    }
    if (typeof res?.text === 'function') {
      const raw = String(await res.text() ?? '');
      const rawBuf = Buffer.from(raw, 'utf8');
      if (rawBuf.length > maxBytes) {
        return { text: rawBuf.subarray(0, maxBytes).toString('utf8'), truncated: true, readError: null };
      }
      return { text: raw, truncated: false, readError: null };
    }
    return { text: '', truncated: false, readError: null };
  } catch (error) {
    return {
      text: '',
      truncated: false,
      readError: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

function isZeroCode(value) {
  if (value === 0) return true;
  if (typeof value === 'string' && value.trim() !== '' && Number(value) === 0) return true;
  return false;
}

function checkChannelBusinessResult(channel, bodyText, { truncated = false } = {}) {
  if (truncated) {
    return { ok: false, retryable: true, code: 'truncated', message: 'response body exceeded 16KB limit' };
  }
  if (typeof bodyText !== 'string' || bodyText.trim() === '') {
    return { ok: false, retryable: true, code: 'empty-response', message: 'empty response body' };
  }
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { ok: false, retryable: true, code: 'invalid-json', message: summarizeResponseText(bodyText) };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, retryable: true, code: 'invalid-response', message: summarizeResponseText(bodyText) };
  }
  if (channel === 'wecom' || channel === 'dingtalk') {
    if (!('errcode' in parsed)) {
      return { ok: false, retryable: true, code: 'missing-errcode', message: summarizeResponseText(bodyText) };
    }
    if (isZeroCode(parsed.errcode)) return { ok: true };
    const code = Number(parsed.errcode);
    return {
      ok: false,
      retryable: !NON_RETRYABLE_BUSINESS_CODES[channel].has(code),
      code: parsed.errcode,
      message: parsed.errmsg ?? '',
    };
  } else if (channel === 'feishu') {
    if ('code' in parsed) {
      if (isZeroCode(parsed.code)) return { ok: true };
      const code = Number(parsed.code);
      return {
        ok: false,
        retryable: !NON_RETRYABLE_BUSINESS_CODES.feishu.has(code),
        code: parsed.code,
        message: parsed.msg ?? '',
      };
    }
    if ('StatusCode' in parsed) {
      if (isZeroCode(parsed.StatusCode)) return { ok: true };
      const code = Number(parsed.StatusCode);
      return {
        ok: false,
        retryable: !NON_RETRYABLE_BUSINESS_CODES.feishu.has(code),
        code: parsed.StatusCode,
        message: parsed.StatusMessage ?? '',
      };
    }
    return { ok: false, retryable: true, code: 'missing-code', message: summarizeResponseText(bodyText) };
  } else if (channel === 'telegram') {
    if (parsed.ok === true) return { ok: true };
    if (parsed.ok === false) {
      const code = Number(parsed.error_code);
      return {
        ok: false,
        retryable: !NON_RETRYABLE_BUSINESS_CODES.telegram.has(code),
        code: parsed.error_code ?? 'error',
        message: parsed.description ?? '',
      };
    }
    return { ok: false, retryable: true, code: 'missing-ok', message: summarizeResponseText(bodyText) };
  }
  return { ok: true };
}

const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 429]);

function isRetryableHttpStatus(status) {
  return RETRYABLE_HTTP_STATUSES.has(status) || (status >= 500 && status < 600);
}

function parseRetryAfterMs(headerVal, nowMs = Date.now()) {
  if (headerVal === null || headerVal === undefined) return 0;
  const raw = String(headerVal).trim();
  if (raw === '') return 0;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const secs = Number(raw);
    return Number.isFinite(secs) && secs > 0 ? Math.ceil(secs * 1000) : 0;
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }
  return 0;
}

function extractTelegramRetryAfterMs(bodyText) {
  if (typeof bodyText !== 'string' || bodyText.trim() === '') return 0;
  try {
    const parsed = JSON.parse(bodyText);
    const secs = Number(parsed?.parameters?.retry_after);
    return Number.isFinite(secs) && secs > 0 ? Math.ceil(secs * 1000) : 0;
  } catch {
    return 0;
  }
}

/**
 * Webhook sender factory. Options injectable for tests:
 *   fetchImpl          — override HTTP transport (otherwise pinned node:http/https)
 *   lookupImpl         — DNS lookup override
 *   timeoutMs          — per-attempt AbortController timeout (default 5000)
 *   maxRetries         — retries after the first attempt (default 3)
 *   backoffMs          — base of 1s/2s/4s exponential backoff (default 1000; tests pass 1)
 *   maxRetryDelayMs    — upper bound for Retry-After / backoff wait (default 60000)
 *   delayImpl          — injectable async wait(ms) for deterministic retry tests
 *   randomImpl         — injectable RNG [0,1) for jitter (default Math.random)
 *   now                — injectable clock for Retry-After HTTP-date parsing
 *   maxConcurrent      — global concurrent webhook deliveries (default 4)
 *   ringSize           — failure ring buffer capacity (default 50)
 * Returns { send, test, listFailures, clearFailures, dispose }.
 */
export function createWebhookSender(opts = {}) {
  const {
    lookupImpl = (host) => dnsLookup(host, { all: true }),
    timeoutMs = WEBHOOK_TIMEOUT_MS,
    maxRetries = WEBHOOK_MAX_RETRIES,
    backoffMs = WEBHOOK_BACKOFF_BASE_MS,
    maxRetryDelayMs = WEBHOOK_MAX_RETRY_DELAY_MS,
    delayImpl,
    randomImpl = Math.random,
    now = () => Date.now(),
    maxConcurrent = 4,
    ringSize = WEBHOOK_FAILURE_RING_SIZE,
    log = () => {},
  } = opts;
  const hasCustomFetch = typeof opts.fetchImpl === 'function';
  const customFetchImpl = opts.fetchImpl;

  let disposed = false;
  const activeControllers = new Set();
  const activeDelayAborters = new Set();
  const webhookQueues = new Map();
  let inFlight = 0;
  const waiters = [];

  /** In-memory failure ring buffer (oldest evicted). */
  const failures = [];
  const pushFailure = (entry) => {
    failures.push(entry);
    if (failures.length > ringSize) failures.shift();
  };

  const waitDelay = (ms) => {
    if (disposed || ms <= 0) return Promise.resolve();
    if (typeof delayImpl === 'function') {
      return Promise.resolve(delayImpl(ms));
    }
    return new Promise((resolve) => {
      const cancel = () => {
        clearTimeout(timer);
        activeDelayAborters.delete(cancel);
        resolve();
      };
      const timer = setTimeout(() => {
        activeDelayAborters.delete(cancel);
        resolve();
      }, ms);
      activeDelayAborters.add(cancel);
    });
  };

  const acquireSlot = async () => {
    if (disposed) return false;
    if (inFlight < maxConcurrent) {
      inFlight++;
      return true;
    }
    await new Promise((resolve) => waiters.push(resolve));
    if (disposed) return false;
    inFlight++;
    return true;
  };

  const releaseSlot = () => {
    inFlight = Math.max(0, inFlight - 1);
    if (!disposed && waiters.length > 0 && inFlight < maxConcurrent) {
      const next = waiters.shift();
      next();
    }
  };

  const sendImmediate = async (webhook, frame, scope = {}) => {
    if (disposed) return { status: 'cancelled', skipped: true, attempts: 0 };
    const timestamp = scope.now ?? now();
    const bypassQuiet = scope.bypassQuiet === true || (frame?.scheduled === true && scope?.config?.scheduleBypassQuietHours === true) || frame?.watchOverride === true;
    if (!bypassQuiet && isQuietNow(scope.config, new Date(timestamp))) {
      return { status: 'quiet', skipped: true, attempts: 0 };
    }
    const ch = channelName(webhook);
    const allowPrivate = scope?.config?.allowPrivateWebhookUrls === true;
    const webhookIdMeta = typeof webhook?.id === 'string' && webhook.id !== '' ? { webhookId: webhook.id } : {};
    const recordFailure = (error, url = webhook?.url, attempts = 0, httpStatus = 0) => {
      if (scope.skipFailureLog !== true) {
        pushFailure({
          ts: Date.now(),
          channel: ch,
          ...webhookIdMeta,
          url: sanitizeWebhookUrl(url, ch),
          error: error ? String(error.message ?? error) : 'webhook failed',
          frame: frame ? { id: frame.id, kind: frame.kind, sessionId: frame.sessionId } : undefined,
        });
      }
      return { status: 'failed', attempts, error, ...(httpStatus > 0 ? { httpStatus } : {}), failures: [...failures] };
    };
    const urlCheck = validateWebhookUrl(webhook?.url, { allowPrivate });
    if (!urlCheck.ok) return recordFailure(new Error(urlCheck.reason));
    let pinnedAddrs = urlCheck.isIp
      ? [{ address: urlCheck.hostname, family: isIP(urlCheck.hostname) || 4 }]
      : [];
    if (!urlCheck.isIp) {
      let records;
      try {
        records = await lookupImpl(urlCheck.hostname, { all: true });
      } catch (lookupError) {
        return recordFailure(new Error(`webhook DNS lookup failed: ${lookupError instanceof Error ? lookupError.message : String(lookupError)}`));
      }
      const addrs = Array.isArray(records)
        ? records.map((r) => (typeof r === 'string' ? r : r?.address)).filter((a) => typeof a === 'string' && a !== '')
        : [];
      if (addrs.length === 0) {
        return recordFailure(new Error(`webhook DNS lookup returned no addresses for ${urlCheck.hostname}`));
      }
      for (const addr of addrs) {
        const ipCheck = validateWebhookIp(addr, { allowPrivate });
        if (!ipCheck.ok) return recordFailure(new Error(ipCheck.reason));
      }
      pinnedAddrs = addrs.map((addr) => ({ address: addr, family: isIP(addr) || 4 }));
    }
    const request = buildWebhookRequest(webhook, frame, {
      now: timestamp,
      language: scope?.config?.language ?? 'auto',
      telegramReplyMarkup: scope.telegramReplyMarkup,
    });
    const doFetch = (url, init, attemptIdx) => {
      if (hasCustomFetch) return customFetchImpl(url, init);
      const offset = pinnedAddrs.length > 0 ? attemptIdx % pinnedAddrs.length : 0;
      const rotated = pinnedAddrs.length > 1
        ? [...pinnedAddrs.slice(offset), ...pinnedAddrs.slice(0, offset)]
        : pinnedAddrs;
      return pinnedHttpRequest(url, init, rotated);
    };
    const bodyStr = typeof request.body === 'string' ? request.body : JSON.stringify(request.body);
    const genericMsgId = (ch === 'generic' && typeof webhook?.secret === 'string' && webhook.secret !== '')
      ? (request.headers['webhook-id'] || (typeof frame?.id === 'string' && frame.id !== '' ? frame.id : randomUUID()))
      : '';
    let lastError = null;
    let lastHttpStatus = 0;
    let attempts = 0;
    let nextRetryAfterMs = 0;
    const retryCap = scope.singleAttempt === true ? 0 : maxRetries;
    for (let attempt = 0; attempt <= retryCap; attempt++) {
      if (disposed) return { status: 'cancelled', skipped: true, attempts };
      if (attempt > 0) {
        const base = backoffMs * 2 ** (attempt - 1);
        const jittered = base + Math.floor(randomImpl() * base * 0.25);
        const waitMs = Math.min(maxRetryDelayMs, Math.max(jittered, nextRetryAfterMs));
        nextRetryAfterMs = 0;
        await waitDelay(waitMs);
        if (disposed) return { status: 'cancelled', skipped: true, attempts };
      }
      attempts = attempt + 1;
      const attemptHeaders = genericMsgId !== ''
        ? {
            ...request.headers,
            ...signStandardWebhook(webhook.secret, genericMsgId, Math.floor(now() / 1000), bodyStr),
          }
        : request.headers;
      try {
        const controller = new AbortController();
        activeControllers.add(controller);
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
        try {
          const res = await doFetch(request.url, {
            method: request.method,
            headers: attemptHeaders,
            body: bodyStr,
            redirect: 'error',
            signal: controller.signal,
          }, attempt);
          lastHttpStatus = typeof res?.status === 'number' ? res.status : 0;
          if (disposed) {
            cancelResponseBody(res);
            return { status: 'cancelled', skipped: true, attempts };
          }
          if (res && res.ok === true) {
            if (BUSINESS_ERROR_CHANNELS.has(ch)) {
              const { text, truncated, readError } = await readResponseTextBounded(res);
              if (disposed) return { status: 'cancelled', skipped: true, attempts };
              if (readError) {
                lastError = new Error(`webhook ${ch} response read failed: ${summarizeResponseText(readError.message)}`);
                continue;
              }
              const biz = checkChannelBusinessResult(ch, text, { truncated });
              if (biz.ok) {
                let telegramMessage;
                if (ch === 'telegram') {
                  try {
                    const parsed = JSON.parse(text);
                    const msgId = parsed?.result?.message_id;
                    const chatId = parsed?.result?.chat?.id;
                    if (typeof msgId === 'number' && Number.isFinite(msgId) && chatId !== undefined && chatId !== null) {
                      telegramMessage = { chatId: String(chatId), messageId: msgId, text: request.body?.text || '' };
                    }
                  } catch { /* already validated JSON in checkChannelBusinessResult */ }
                }
                return { status: 'sent', attempts, httpStatus: lastHttpStatus, ...(telegramMessage ? { telegramMessage } : {}) };
              }
              const msg = summarizeResponseText(biz.message);
              lastError = new Error(`webhook ${ch} error ${biz.code}${msg ? `: ${msg}` : ''}`);
              if (!biz.retryable) break;
              continue;
            }
            cancelResponseBody(res);
            return { status: 'sent', attempts, httpStatus: lastHttpStatus };
          }
          const status = res ? res.status : 0;
          if (status >= 300 && status < 400) {
            cancelResponseBody(res);
            lastError = new Error(`webhook ${ch} redirect blocked (HTTP ${status})`);
            break;
          }
          const { text, readError } = res ? await readResponseTextBounded(res) : { text: '', readError: null };
          if (disposed) return { status: 'cancelled', skipped: true, attempts };
          const detail = readError
            ? `response read failed: ${summarizeResponseText(readError.message)}`
            : summarizeResponseText(text);
          lastError = new Error(`webhook ${ch} HTTP ${status}${detail ? `: ${detail}` : ''}`);
          if (!isRetryableHttpStatus(status)) {
            break;
          }
          const headerRetryMs = parseRetryAfterMs(res?.headers?.get?.('retry-after'), now());
          const tgRetryMs = ch === 'telegram' ? extractTelegramRetryAfterMs(text) : 0;
          nextRetryAfterMs = Math.max(headerRetryMs, tgRetryMs);
        } finally {
          clearTimeout(timer);
          activeControllers.delete(controller);
        }
      } catch (error) {
        if (disposed) return { status: 'cancelled', skipped: true, attempts };
        lastError = error instanceof Error ? error : new Error(String(error));
        log(`webhook ${ch} attempt ${attempt + 1} failed: ${lastError.message}`);
      }
    }
    if (disposed) return { status: 'cancelled', skipped: true, attempts };
    return recordFailure(lastError, request.url, attempts, lastHttpStatus);
  };

  /**
   * Push one frame through one webhook (FIFO per webhook + global concurrency cap).
   * @param webhook {name, channel, url, secret?, events?, enabled?, template?}
   * @param frame PharosEvent
   * @param scope {config?} — config used for the quiet-hours gate.
   * @returns {status: 'quiet'|'sent'|'failed'|'cancelled', attempts?, error?, failures?}
   */
  const send = (webhook, frame, scope = {}) => {
    if (disposed) return Promise.resolve({ status: 'cancelled', skipped: true, attempts: 0 });
    const ch = channelName(webhook);
    const key = (typeof webhook?.id === 'string' && webhook.id !== '')
      ? `id:${webhook.id}`
      : `${ch}:${typeof webhook?.url === 'string' ? webhook.url : ''}`;
    const prev = webhookQueues.get(key) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      if (disposed) return { status: 'cancelled', skipped: true, attempts: 0 };
      const acquired = await acquireSlot();
      if (!acquired) return { status: 'cancelled', skipped: true, attempts: 0 };
      try {
        return await sendImmediate(webhook, frame, scope);
      } finally {
        releaseSlot();
      }
    });
    const tracked = run.finally(() => {
      if (webhookQueues.get(key) === tracked) webhookQueues.delete(key);
    });
    webhookQueues.set(key, tracked);
    return tracked;
  };

  const dispose = () => {
    disposed = true;
    for (const controller of activeControllers) {
      try { controller.abort(); } catch { /* ignore */ }
    }
    activeControllers.clear();
    for (const cancel of [...activeDelayAborters]) {
      cancel();
    }
    activeDelayAborters.clear();
    while (waiters.length > 0) {
      const wake = waiters.shift();
      wake();
    }
  };

  const test = async (webhook, frame, scope = {}) => {
    if (disposed) return { ok: false, status: 0, latencyMs: 0, error: 'cancelled' };
    const acquired = await acquireSlot();
    if (!acquired) return { ok: false, status: 0, latencyMs: 0, error: 'cancelled' };
    const startedAt = now();
    try {
      const res = await sendImmediate(webhook, frame, {
        ...scope,
        bypassQuiet: true,
        singleAttempt: true,
        skipFailureLog: true,
      });
      const latencyMs = Math.max(0, now() - startedAt);
      const ok = res?.status === 'sent';
      const status = typeof res?.httpStatus === 'number' ? res.httpStatus : 0;
      const error = !ok
        ? (res?.error ? String(res.error.message ?? res.error) : String(res?.status || 'failed'))
        : '';
      return { ok, status, latencyMs, ...(error ? { error } : {}) };
    } finally {
      releaseSlot();
    }
  };

  const clearFailures = () => {
    const cleared = failures.length;
    failures.length = 0;
    return { cleared, failures: [] };
  };

  return {
    send,
    test,
    listFailures: () => [...failures],
    clearFailures,
    dispose,
  };
}

function channelName(webhook) {
  return typeof webhook?.channel === 'string' ? webhook.channel : 'generic';
}