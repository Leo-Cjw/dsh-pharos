/**
 * dsh-pharos — host half: config / webhooks JSON persistence.
 * Path: <DSH_HOME|~/.dsh>/profiles/<name>/pharos.json (or explicit profileContext.dir).
 * Atomic write: same-dir temp file → rename.
 */

import { randomUUID } from 'node:crypto';
import { writeFile, rename, mkdir, unlink } from 'node:fs/promises';
import { readFileSync, copyFileSync, readdirSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DEFAULT_WATCHDOG_CONFIG, normalizeWatchdogConfig } from './watchdog.js';
import { DEFAULT_ESCALATION_CONFIG, normalizeEscalationConfig } from './escalation.js';
import { DEFAULT_REMOTE_APPROVAL_CONFIG, normalizeRemoteApprovalConfig } from './remote-approval.js';
import { normalizeEventToggles, normalizeRoutingRules } from './routing.js';

/** 契约 §4 defaults — PUT/GET 同形；缺省合并 DEFAULT_CONFIG。 */
export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  toast: true,
  sound: true,
  volume: 0.5,
  autoFocus: true,
  attentionHiddenOnly: false,
  doneHiddenOnly: true, // 向后兼容字段（v0.6.1 起由 doneNotifyMode 取代，读取时映射）
  // v0.6.1：「任务完成」提醒时机三档（对齐竞品 VS Code / Codex / ChatGPT 的默认语义）。
  //   'off'    —— 从不提醒
  //   'hidden' —— 仅页面隐藏/未聚焦时提醒（**默认**，同五家竞品一致）
  //   'always' —— 始终提醒（含你正盯着页面时）
  doneNotifyMode: 'hidden',
  currentQuiet: true,
  minIntervalMs: 6000,
  minTurnDurationMs: 0,
  reAlertMs: 600000,
  blinkFallback: true,
  language: 'auto',
  quietHours: { enabled: false, start: '23:00', end: '08:00' },
  scheduleBypassQuietHours: false,
  snoozeUntil: 0, // 快速静音（Quick Snooze）：毫秒时间戳，> now 时视同免打扰；0 = 未静音
  skipSubagents: true,
  subagentFilterMode: 'done-only',
  skipImManagedWebhooks: true,
  jobEvents: true,
  accountAlerts: true,
  // M2.5 workflow 提醒：默认全关。
  //   workflowEvents —— 订阅 workflow/phase·agent-start·agent-end（默认关）
  //   workflowLog    —— 额外订阅高频的 workflow/log（默认关；开启后 5s/rund 采样 + silent）
  // ⚠️ 两者都是**启动时**读配置订阅 → 开启需重启 DSH 生效；关闭即时生效（回调门）。
  workflowEvents: false,
  workflowLog: false,
  hostNotify: false,
  awayDigest: true,
  allowPrivateWebhookUrls: false,
  agentNotifyTool: true,
  watchdog: { ...DEFAULT_WATCHDOG_CONFIG },
  escalation: { ...DEFAULT_ESCALATION_CONFIG },
  remoteApproval: { ...DEFAULT_REMOTE_APPROVAL_CONFIG },
  eventToggles: {},
  routingRules: [],
  apiToken: '',
  webhooks: [],
});

/** Secret placeholder returned by GET side (契约 §3：apiToken、webhook.secret → "***"）。 */
export const SECRET_MASK = '***';

/** env.DSH_HOME || ~/.dsh（空白视为未设置，照 home-paths.js）。 */
export function dshHome(env = process.env) {
  const fromEnv = env && typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() !== ''
    ? env.DSH_HOME.trim()
    : null;
  return resolve(fromEnv ?? join(homedir(), '.dsh'));
}

/** profileContext 读取（惰性、永不 throw）。 */
export function readProfileContext(ctx) {
  try {
    if (ctx && typeof ctx.get === 'function') {
      const value = ctx.get('profileContext', false);
      return value !== null && typeof value === 'object' ? value : null;
    }
  } catch { /* no profileContext service */ }
  return null;
}

/** Resolve pharos.json's absolute path. Exposed for tests + diagnostics. */
export function pharosFilePath(ctx, env = process.env) {
  const pc = readProfileContext(ctx);
  const home = dshHome(env);
  if (pc !== null) {
    const name = typeof pc.launched?.name === 'string' && pc.launched.name !== ''
      ? pc.launched.name
      : typeof pc.name === 'string' && pc.name !== ''
        ? pc.name
        : 'desktop';
    if (typeof pc.dir === 'string' && pc.dir !== '') return join(pc.dir, 'pharos.json');
    return join(home, 'profiles', name, 'pharos.json');
  }
  return join(home, 'pharos.json');
}

/** 持久化收件箱路径：与 pharos.json 同目录。 */
export function pharosInboxPath(ctx, env = process.env) {
  return join(dirname(pharosFilePath(ctx, env)), 'pharos-inbox.json');
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Deep-merge: plain objects recurse; arrays/scalars replace. No mutation. */
export function deepMerge(target, source) {
  if (!isPlainObject(target) || !isPlainObject(source)) {
    return isPlainObject(source) ? { ...source } : source;
  }
  const out = { ...target };
  for (const key of Object.keys(source)) {
    const value = source[key];
    if (value === undefined) continue;
    out[key] = isPlainObject(out[key]) && isPlainObject(value)
      ? deepMerge(out[key], value)
      : isPlainObject(value)
        ? { ...value }
        : Array.isArray(value)
          ? value.map((item) => isPlainObject(item) ? { ...item } : item)
          : value;
  }
  return out;
}

/**
 * Deep clone that masks any non-empty secret field with SECRET_MASK.
 * 空值（'' / 未设置）保持原样返回——设置页按真值显示「已设置/未设置」，
 * 也避免「清除为 ''」的配置被 GET 再次伪装成已设置。
 */
export function maskConfig(config) {
  if (!isPlainObject(config)) return config ?? {};
  const out = { ...config };
  for (const key of Object.keys(out)) out[key] = cloneSecretSafe(out[key]);
  out.apiToken = config.apiToken && config.apiToken !== '' ? SECRET_MASK : '';
  if (Array.isArray(out.webhooks)) {
    out.webhooks = out.webhooks.map((webhook) =>
      isPlainObject(webhook)
        ? { ...webhook, secret: webhook.secret && webhook.secret !== '' ? SECRET_MASK : '' }
        : webhook);
  }
  return out;
}

function cloneSecretSafe(value) {
  if (Array.isArray(value)) return value.map((item) => isPlainObject(item) ? { ...item } : item);
  if (isPlainObject(value)) return { ...value };
  return value;
}

/**
 * 稳定行标识：secret 是掩码时靠它回填，**不再依赖数组下标**。
 * 历史数据（无 id）在加载时补发一次；此后每行恒有 id，位置漂移不再影响回填（issue #10）。
 */
function ensureWebhookId(row) {
  if (!isPlainObject(row)) return null; // 调用方过滤：契约是「对象数组」，不给非对象留位
  let out = typeof row.id === 'string' && row.id !== '' ? row : { ...row, id: randomUUID() };
  if ('chatId' in out) {
    const trimmed = typeof out.chatId === 'string' ? out.chatId.trim() : '';
    if (trimmed !== '') {
      if (out.chatId !== trimmed) out = { ...out, chatId: trimmed };
    } else {
      out = { ...out };
      delete out.chatId;
    }
  }
  return out;
}

/**
 * webhooks 恒为「对象数组」：非数组 → []；数组内的非对象元素（手改配置 / 旧畸形数据）→ 丢弃。
 * 重复 id 只保留首个 —— 两行同 id 会共享同一把密钥，且客户端 _key 碰撞会导致
 * 「删一行删两行」（PR #34 评审 D4 / D5）。
 */
function normalizeWebhooks(list) {
  if (!Array.isArray(list)) return [];
  return dedupeWebhookRows(list.map(ensureWebhookId));
}

/** 按下发顺序去重：同一 id 只保留首个（客户端 _key 直接复用 id）。 */
function dedupeWebhookRows(rows) {
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    if (row === null || row === undefined) continue;
    const withId = ensureWebhookId(row);
    if (withId === null || seen.has(withId.id)) continue;
    seen.add(withId.id);
    out.push(withId);
  }
  return out;
}

/**
 * 类型归一：磁盘上的手改数据同样不得破坏类型契约。
 *   - apiToken **不强制转成字符串**：非字符串值原样保留，交给 routes 的守卫**拒绝**请求
 *     （fail closed）。早期写法把它悄悄归一成 ''，等于把「已配置 token」变成「无需鉴权」，
 *     是一个不可见的降级（PR #34 评审 D3）。
 *   - webhooks 非数组 → []，非对象元素 → 丢弃（否则迭代时抛错打哑 webhook 出口，见 issue #13）。
 */
function normalizeSnoozeUntil(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

function normalizeNonNegNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

const VALID_SUBAGENT_FILTER_MODES = new Set(['all', 'done-only', 'none']);
const VALID_DONE_NOTIFY_MODES = new Set(['off', 'hidden', 'always']);
const BOOLEAN_CONFIG_FIELDS = [
  'accountAlerts',
  'scheduleBypassQuietHours',
  'skipImManagedWebhooks',
  'hostNotify',
  'awayDigest',
  'allowPrivateWebhookUrls',
  'agentNotifyTool',
];

function applySubagentMode(target, source, fallback = DEFAULT_CONFIG.subagentFilterMode, allowMissing = false) {
  if ('subagentFilterMode' in source && VALID_SUBAGENT_FILTER_MODES.has(source.subagentFilterMode)) {
    target.subagentFilterMode = source.subagentFilterMode;
    target.skipSubagents = source.subagentFilterMode !== 'none';
  } else if ('skipSubagents' in source && typeof source.skipSubagents === 'boolean') {
    target.skipSubagents = source.skipSubagents;
    target.subagentFilterMode = source.skipSubagents ? 'all' : 'none';
  } else if (!allowMissing || 'subagentFilterMode' in source) {
    target.subagentFilterMode = fallback;
    target.skipSubagents = fallback !== 'none';
  }
}

function applyDoneNotifyMode(target, source, fallback = DEFAULT_CONFIG.doneNotifyMode, allowMissing = false) {
  if ('doneNotifyMode' in source && VALID_DONE_NOTIFY_MODES.has(source.doneNotifyMode)) {
    target.doneNotifyMode = source.doneNotifyMode;
    target.doneHiddenOnly = source.doneNotifyMode !== 'always';
  } else if ('doneHiddenOnly' in source && typeof source.doneHiddenOnly === 'boolean') {
    target.doneHiddenOnly = source.doneHiddenOnly;
    target.doneNotifyMode = source.doneHiddenOnly ? 'hidden' : 'always';
  } else if (!allowMissing || 'doneNotifyMode' in source) {
    target.doneNotifyMode = fallback;
    target.doneHiddenOnly = fallback !== 'always';
  }
}

function normalizeQuietHours(raw, fallback = DEFAULT_CONFIG.quietHours) {
  const fb = isPlainObject(fallback) ? fallback : DEFAULT_CONFIG.quietHours;
  const baseStart = typeof fb.start === 'string' && fb.start.trim() !== '' ? fb.start : DEFAULT_CONFIG.quietHours.start;
  const baseEnd = typeof fb.end === 'string' && fb.end.trim() !== '' ? fb.end : DEFAULT_CONFIG.quietHours.end;
  if (!isPlainObject(raw)) {
    return { enabled: Boolean(fb.enabled), start: baseStart, end: baseEnd };
  }
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : Boolean(fb.enabled),
    start: typeof raw.start === 'string' && raw.start.trim() !== '' ? raw.start : baseStart,
    end: typeof raw.end === 'string' && raw.end.trim() !== '' ? raw.end : baseEnd,
  };
}

export function normalizeConfig(config, rawSource = config) {
  const out = isPlainObject(config) ? { ...config } : {};
  const src = isPlainObject(rawSource) ? rawSource : out;
  out.webhooks = normalizeWebhooks(out.webhooks);
  if ('minTurnDurationMs' in out) {
    out.minTurnDurationMs = normalizeNonNegNumber(out.minTurnDurationMs, DEFAULT_CONFIG.minTurnDurationMs);
  }
  for (const key of BOOLEAN_CONFIG_FIELDS) {
    if (key in out && typeof out[key] !== 'boolean') out[key] = DEFAULT_CONFIG[key];
  }
  out.quietHours = normalizeQuietHours(out.quietHours);
  out.snoozeUntil = normalizeSnoozeUntil(out.snoozeUntil, 0);
  out.watchdog = normalizeWatchdogConfig(out.watchdog);
  out.escalation = normalizeEscalationConfig(out.escalation);
  out.remoteApproval = normalizeRemoteApprovalConfig(out.remoteApproval);
  out.eventToggles = normalizeEventToggles(out.eventToggles);
  out.routingRules = normalizeRoutingRules(out.routingRules);
  applySubagentMode(out, src);
  applyDoneNotifyMode(out, src);
  return out;
}

/**
 * PUT /config semantics:
 *   - SECRET_MASK("***") → keep current value; "" → clear; other string → update.
 *   - Non-string apiToken / non-array webhooks keep current value (fail closed).
 */
export function applyPutBody(current, body) {
  const incoming = isPlainObject(body) ? body : {};
  const merged = deepMerge(current, incoming);

  if ('apiToken' in incoming) {
    // 保留旧值且不把畸形非字符串“洗”成 ''（PR #34 D3 fail-closed）
    merged.apiToken = incoming.apiToken === SECRET_MASK || typeof incoming.apiToken !== 'string'
      ? current.apiToken
      : incoming.apiToken;
  }
  if ('webhooks' in incoming) {
    // 恢复 secret 后必须再次去重，避免重复 id 共享密钥与 _key 碰撞（PR #34 R1）
    merged.webhooks = Array.isArray(incoming.webhooks)
      ? dedupeWebhookRows(restoreWebhookSecrets(incoming.webhooks, current.webhooks))
      : normalizeWebhooks(current.webhooks);
  }
  if ('minTurnDurationMs' in incoming) {
    const fallback = normalizeNonNegNumber(current?.minTurnDurationMs, DEFAULT_CONFIG.minTurnDurationMs);
    merged.minTurnDurationMs = normalizeNonNegNumber(incoming.minTurnDurationMs, fallback);
  }
  for (const key of BOOLEAN_CONFIG_FIELDS) {
    if (key in incoming && typeof incoming[key] !== 'boolean') {
      merged[key] = typeof current?.[key] === 'boolean' ? current[key] : DEFAULT_CONFIG[key];
    }
  }
  if ('snoozeUntil' in incoming) {
    merged.snoozeUntil = normalizeSnoozeUntil(incoming.snoozeUntil, normalizeSnoozeUntil(current?.snoozeUntil, 0));
  }
  const baseQh = normalizeQuietHours(current?.quietHours);
  if ('quietHours' in incoming) {
    merged.quietHours = isPlainObject(incoming.quietHours)
      ? normalizeQuietHours(incoming.quietHours, baseQh)
      : baseQh;
  } else if (!isPlainObject(merged.quietHours)) {
    merged.quietHours = baseQh;
  }
  if ('watchdog' in incoming) {
    merged.watchdog = normalizeWatchdogConfig(incoming.watchdog, normalizeWatchdogConfig(current?.watchdog));
  }
  if ('escalation' in incoming) {
    merged.escalation = normalizeEscalationConfig(incoming.escalation, normalizeEscalationConfig(current?.escalation));
  }
  if ('remoteApproval' in incoming) {
    merged.remoteApproval = normalizeRemoteApprovalConfig(incoming.remoteApproval, normalizeRemoteApprovalConfig(current?.remoteApproval));
  }
  // eventToggles / routingRules 整体替换（deepMerge 无法删除旧键）
  if ('eventToggles' in incoming) merged.eventToggles = normalizeEventToggles(incoming.eventToggles);
  if ('routingRules' in incoming) {
    merged.routingRules = Array.isArray(incoming.routingRules)
      ? normalizeRoutingRules(incoming.routingRules)
      : normalizeRoutingRules(current?.routingRules);
  }
  if ('webhooks' in incoming && Array.isArray(incoming.webhooks)) {
    merged.routingRules = reconcileRoutingRuleWebhooks(merged.routingRules, merged.webhooks);
  }
  const fallbackMode = VALID_SUBAGENT_FILTER_MODES.has(current?.subagentFilterMode)
    ? current.subagentFilterMode
    : (current?.skipSubagents === false ? 'none' : DEFAULT_CONFIG.subagentFilterMode);
  applySubagentMode(merged, incoming, fallbackMode, true);
  const fallbackDoneMode = VALID_DONE_NOTIFY_MODES.has(current?.doneNotifyMode)
    ? current.doneNotifyMode
    : (current?.doneHiddenOnly === false ? 'always' : DEFAULT_CONFIG.doneNotifyMode);
  applyDoneNotifyMode(merged, incoming, fallbackDoneMode, true);
  return merged;
}

function reconcileRoutingRuleWebhooks(rules, webhooks) {
  if (!Array.isArray(rules) || rules.length === 0) return rules;
  const validIds = new Set(
    (Array.isArray(webhooks) ? webhooks : [])
      .map((w) => w?.id)
      .filter((id) => typeof id === 'string' && id !== ''),
  );
  return rules.map((rule) => {
    if (!Array.isArray(rule?.webhookIds) || rule.webhookIds.length === 0) return rule;
    const kept = rule.webhookIds.filter((id) => validIds.has(id));
    if (kept.length === rule.webhookIds.length) return rule;
    if (kept.length === 0 && (rule.action === 'allow' || rule.action === 'webhooks-only') && rule.enabled !== false) {
      return { ...rule, webhookIds: [], enabled: false };
    }
    return { ...rule, webhookIds: kept };
  });
}

/**
 * 逐行还原被打码的 secret（issue #10）：
 *   - 非掩码 → 用户填了新值（含显式清空 ""），原样接受；
 *   - 掩码   → 有 id 时按**稳定 id** 找回旧值（位置漂移不再串台）；
 *              无 id 时退回**下标**匹配 —— 这是修复前的语义，保留给未升级的
 *              客户端与直接调 PUT /config 的脚本，避免它们「掩码被丢弃」而丢密钥。
 *   两者都匹配不到 → **丢弃该字段**：既不串用别的行，也不把字面量 "***" 当真密钥落盘
 *   （打码后会与「已设置」无法区分）。
 * 行本身始终保留并补发 id，故「匹配不到」只会清掉密钥，不会丢配置。
 */
function restoreWebhookSecrets(incomingRows, currentRows) {
  const previous = Array.isArray(currentRows) ? currentRows : [];
  return incomingRows.map((row, index) => {
    if (!isPlainObject(row)) return null; // 与 normalizeWebhooks 一致：非对象不进配置
    if (row.secret !== SECRET_MASK) return ensureWebhookId(row);
    const hasId = typeof row.id === 'string' && row.id !== '';
    const match = hasId
      ? previous.find((prev) => isPlainObject(prev) && prev.id === row.id)
      : (isPlainObject(previous[index]) ? previous[index] : undefined);
    const next = { ...row };
    if (isPlainObject(match) && typeof match.secret === 'string') {
      next.secret = match.secret;   // 命中：回填真正的旧值
    } else {
      // 匹配不到（该 id 在旧配置里不存在）→ **丢弃掩码**，绝不把字面量 "***" 落盘当密钥。
      // 保留掩码会让它冒充一把真钥匙：设置页按非空显示「已设置」，实际却拿 "***" 去签名，
      // 静默失败且无法自愈（PR #34 复审 R2）。
      // 丢弃是安全的：D1 修复后正常客户端恒回传稳定 id，匹配不到**只意味着旧值确实不存在**
      // （新行、或该行已被删除后重建/陈旧页面回填），此时没有"原值"可保留，不会丢有效密钥。
      // 删除后设置页显示「未设置」，用户重填即可自愈。
      delete next.secret;
    }
    return ensureWebhookId(next);
  }).filter((row) => row !== null);
}

/** Atomic write: tmp in the same directory then rename over the target.
 *
 * 0o600: the config holds webhook URLs and their signing secrets. Creating the
 * tmp file with owner-only permissions carries over to the rename target, so an
 * already-existing 0644 file is tightened on the next write as well. On Windows
 * the mode is ignored beyond the read-only bit, so this is a no-op there.
 */
export async function writeAtomic(file, config) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`;
  await mkdir(dirname(file), { recursive: true });
  try {
    await writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await rename(tmp, file);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

/**
 * Load config from disk distinguishing ENOENT from corrupt/invalid JSON.
 * On parse/shape error, backs up the original file to `<file>.corrupt-<ts>`.
 */
export function loadFromDiskSyncDetailed(file, { backup = true } = {}) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { config: normalizeConfig(deepMerge(DEFAULT_CONFIG, {})), loadError: null, backupPath: null };
    }
    return {
      config: normalizeConfig(deepMerge(DEFAULT_CONFIG, {})),
      loadError: String(error?.message ?? error),
      backupPath: null,
    };
  }
  try {
    const stored = JSON.parse(raw);
    if (stored !== null && typeof stored === 'object' && !Array.isArray(stored)) {
      return { config: normalizeConfig(deepMerge(DEFAULT_CONFIG, stored), stored), loadError: null, backupPath: null };
    }
    throw new Error('config JSON root must be an object');
  } catch (error) {
    let backupPath = null;
    if (backup) {
      const dir = dirname(file);
      const prefix = `${basename(file)}.corrupt-`;
      let existing = [];
      try {
        existing = readdirSync(dir)
          .filter((name) => name.startsWith(prefix))
          .sort()
          .map((name) => join(dir, name));
      } catch { /* dir unreadable */ }
      if (existing.length > 0) {
        const latest = existing[existing.length - 1];
        try {
          if (readFileSync(latest, 'utf8') === raw) {
            backupPath = latest;
          }
        } catch { /* unreadable latest */ }
      }
      if (!backupPath) {
        const candidate = `${file}.corrupt-${Date.now()}`;
        try {
          copyFileSync(file, candidate);
          backupPath = candidate;
          existing.push(candidate);
          while (existing.length > 5) {
            const oldest = existing.shift();
            try { unlinkSync(oldest); } catch { /* ignore cleanup errors */ }
          }
        } catch {
          backupPath = null;
        }
      }
    }
    return {
      config: normalizeConfig(deepMerge(DEFAULT_CONFIG, {})),
      loadError: String(error?.message ?? 'invalid config JSON'),
      backupPath,
    };
  }
}

/** Sync variant of loadFromDisk for the construction-time snapshot. */
export function loadFromDiskSync(file) {
  return loadFromDiskSyncDetailed(file, { backup: false }).config;
}

/**
 * The config store; one instance per plugin apply().
 * Reads are SYNCHRONOUS (tiny JSON snapshot loaded once at construction);
 * writes are serialized via an internal promise queue and atomic (tmp + rename).
 * - getConfig()    —— 同步返回当前配置（事件热路径不阻塞）
 * - getPath()      —— 解析到的文件路径（报告给 lead 用）
 * - getLoadError() —— 若启动时配置损坏，返回 { error, backupPath? }，否则 null
 * - update(body)   —— 串行队列内 applyPutBody 深合并 → 原子落盘 → 返回新配置
 * - dispose()      —— 清缓存（测试可重用）
 */
export function createStore(ctx, env = process.env) {
  const file = pharosFilePath(ctx, env);
  const loaded = loadFromDiskSyncDetailed(file);
  let cache = loaded.config;
  let loadError = loaded.loadError;
  let backupPath = loaded.backupPath;
  let disposed = false;
  let undoResetSnapshot = null;
  let undoResetSnapshotId = null;
  let writeChain = Promise.resolve();

  const assertNotDisposed = () => {
    if (disposed || cache === null) {
      const err = new Error('config store is disposed');
      err.code = 'STORE_DISPOSED';
      throw err;
    }
  };

  const runSerialized = (fn) => {
    const task = writeChain.then(fn, fn);
    writeChain = task.then(() => {}, () => {});
    return task;
  };

  return {
    getPath: () => file,
    getConfig: () => cache,
    getLoadError: () => (loadError ? { error: loadError, ...(backupPath ? { backupPath } : {}) } : null),
    update(body) {
      return runSerialized(async () => {
        assertNotDisposed();
        const forceOverwrite = body?.forceOverwriteCorrupt === true;
        if (loadError && !forceOverwrite) {
          const err = new Error(`config file is corrupt (${loadError})${backupPath ? `; backup saved at ${backupPath}` : ''}`);
          err.code = 'CORRUPT_CONFIG';
          throw err;
        }
        const recordResetUndo = body?.recordResetUndo === true;
        const resetUndoId = typeof body?.resetUndoId === 'string' && body.resetUndoId.trim() !== ''
          ? body.resetUndoId.trim().slice(0, 64)
          : null;
        let sanitizedBody = body;
        if (body && typeof body === 'object' && !Array.isArray(body)
          && ('forceOverwriteCorrupt' in body || 'recordResetUndo' in body || 'resetUndoId' in body)) {
          sanitizedBody = { ...body };
          delete sanitizedBody.forceOverwriteCorrupt;
          delete sanitizedBody.recordResetUndo;
          delete sanitizedBody.resetUndoId;
        }
        const prevForUndo = recordResetUndo ? structuredClone(cache) : null;
        const next = applyPutBody(cache, sanitizedBody);
        await writeAtomic(file, next);
        if (!disposed) {
          cache = next;
          if (recordResetUndo) {
            if (!(resetUndoId && undoResetSnapshot && undoResetSnapshotId === resetUndoId)) {
              undoResetSnapshot = prevForUndo;
              undoResetSnapshotId = resetUndoId;
            }
          } else {
            undoResetSnapshot = null;
            undoResetSnapshotId = null;
          }
          loadError = null;
          backupPath = null;
        }
        return next;
      });
    },
    setConfig(next) {
      return runSerialized(async () => {
        assertNotDisposed();
        await writeAtomic(file, next);
        if (!disposed) {
          cache = next;
          undoResetSnapshot = null;
          undoResetSnapshotId = null;
          loadError = null;
          backupPath = null;
        }
        return next;
      });
    },
    undoReset() {
      return runSerialized(async () => {
        assertNotDisposed();
        if (!undoResetSnapshot) {
          const err = new Error('no reset undo snapshot available');
          err.code = 'NO_UNDO_SNAPSHOT';
          throw err;
        }
        const restored = structuredClone(undoResetSnapshot);
        await writeAtomic(file, restored);
        if (!disposed) {
          cache = restored;
          undoResetSnapshot = null;
          undoResetSnapshotId = null;
          loadError = null;
          backupPath = null;
        }
        return restored;
      });
    },
    dispose() {
      disposed = true;
      cache = null;
      undoResetSnapshot = null;
      undoResetSnapshotId = null;
    },
  };
}