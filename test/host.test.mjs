// dsh-pharos — host 半单测（M1，契约 §8）
//
// 覆盖（黑盒经 apply() + stub ctx/webServer/fetch；白盒直接 import lib/host/*）：
//   · reason.kind→kind 全映射（completed/error/**aborted→interrupted**/interrupted/blocked/max-tokens → 定类，
//     未知静默）+ 帧字段（kind/severity/sessionId/ts/dedupeKey/note/tokens/source）
//   · usage 四桶计量、耗时计量
//   · 兜底：agent/error、agent/turn-stopping（aborted 守卫）、agent/request-error（limit 语义）、
//     agent/status idle、jobs settled（failed→error / killed→interrupted / completed→job；
//     awaited/teardown/removed 忽略）
//   · 帧总线去重窗（默认 3000ms 常量 + 行为验证）
//   · SSE 广播（event: pharos / data: 帧 JSON；握手 200；25s ping 计划）
//   · trigger 鉴权（无/错/对 token、非 loopback 403、缺 Host 403、content-type 400、坏 JSON 400）
//   · config GET 打码 / PUT 深合并 / 原子落盘（tmp+rename，无残留）/ 默认合并
//   · GET /webhooks 打码列表
//   · webhook 适配器 4 渠道加签（wecom sha256 hex / feishu hmac base64 / dingtalk query / generic
//     透传）+ 重试 3 次指数退避 + 失败环形缓冲 50 上限 + quiet hours 拦 webhook +
//     events/skipSubagents/enabled=false 过滤
//   · quiet hours 跨午夜判定（isQuietNow 白盒）
// 失败一律 process.exit(1)；零新增依赖（node 内置）。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { restoreWindowsDesktop } from '../lib/host/desktop.js';
import { removeWindowsWorkflowHistory, validWorkflowTags } from '../lib/host/notification-history.js';

let failed = 0;
let passed = 0;
const assert = (cond, msg) => {
  if (!cond) { failed++; console.error('FAIL:', msg); }
  else { passed++; console.log('ok  :', msg); }
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- host 模块加载（探测形态；契约 §1 以交付为准） ----------
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const importFresh = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);

let hostMod = null;
try { hostMod = await importFresh('lib/host.js'); }
catch { hostMod = await importFresh('lib/index.js'); }
let frames = null, store = null, webhook = null, routes = null, stats = null;
try { frames = await importFresh('lib/host/frames.js'); } catch { /* optional */ }
try { store = await importFresh('lib/host/store.js'); } catch { /* optional */ }
try { webhook = await importFresh('lib/host/webhook.js'); } catch { /* optional */ }
try { routes = await importFresh('lib/host/routes.js'); } catch { /* optional */ }
try { stats = await importFresh('lib/host/stats.js'); } catch { /* optional */ }

const apply = hostMod.apply ?? hostMod.default?.apply;
console.log('host entry:', Object.keys(hostMod).join(','));
if (typeof apply !== 'function') { console.error('FAIL: host 入口没有 apply'); process.exit(1); }

// ---------- stub fetch ----------
function makeFetchStub() {
  const calls = [];
  let impl = null;
  const stub = async (url, opts = {}) => {
    calls.push({ url, opts: { ...opts, body: opts.body } });
    if (impl) return impl(url, opts);
    throw new TypeError('fetch: no program for ' + url);
  };
  stub.calls = calls;
  stub.setImpl = (fn) => { impl = fn; };
  stub.reset = () => { calls.length = 0; impl = null; };
  stub.okJson = (data, status = 200) => ({ ok: true, status, json: async () => data, text: async () => JSON.stringify(data) });
  return stub;
}

// ---------- node:http 风格 req/res ----------
function makeRes() {
  const chunks = [];
  const state = { status: 0, headers: {}, ended: false, destroyed: false };
  const listeners = {};
  return {
    state, chunks,
    writeHead(status, headers) { state.status = status; Object.assign(state.headers, headers ?? {}); return this; },
    write(chunk) { if (chunk !== undefined && chunk !== null) chunks.push(String(chunk)); return true; },
    end(chunk) { if (chunk !== undefined && chunk !== null) chunks.push(String(chunk)); state.ended = true; return this; },
    destroy() { state.destroyed = true; },
    on(ev, fn) { (listeners[ev] ??= []).push(fn); return this; },
    emit(ev) { for (const fn of listeners[ev] ?? []) fn?.(); return this; },
    get body() { return chunks.join(''); },
  };
}
function makeReq({ method = 'GET', url = '/pharos/api/config', headers = {}, remoteAddress = '127.0.0.1', body, rawBody } = {}) {
  const listeners = {};
  const req = {
    method, url,
    remoteAddress,
    headers: { host: '127.0.0.1:5147', ...headers },
    on(ev, fn) { (listeners[ev] ??= []).push(fn); return this; },
    emit(ev) { for (const fn of listeners[ev] ?? []) fn?.(); return this; },
  };
  // readJsonBody 用 for await —— real IncomingMessage 恒为 async iterable
  req[Symbol.asyncIterator] = async function* () {
    if (rawBody !== undefined) yield rawBody;
    else if (body !== undefined) yield JSON.stringify(body);
  };
  return req;
}

// ---------- stub ctx（on 捕获 / inject 捕获 / get / jobs / webServer） ----------
function makeStubCtx({ webServerExtra = {} } = {}) {
  const handlers = new Map();
  const injects = new Map();       // name[] -> cb
  const routes = [];
  const jobSubs = [];
  const services = new Map();
  const webServer = {
    host: '127.0.0.1',
    port: 5147,
    register(route) { routes.push(route); return () => { const i = routes.indexOf(route); if (i >= 0) routes.splice(i, 1); }; },
    ...webServerExtra,
  };
  const jobs = {
    events: {
      subscribe(opts, cb) { jobSubs.push({ opts, cb }); return () => { const i = jobSubs.findIndex((e) => e.cb === cb); if (i >= 0) jobSubs.splice(i, 1); }; },
    },
  };
  const ctx = {
    get(name, fresh) {
      if (name === 'jobs') return jobs;
      return services.get(name);
    },
    on(name, fn) { handlers.set(name, fn); return () => handlers.delete(name); },
    inject(name, cb) { const key = Array.isArray(name) ? name[0] : name; injects.set(key, cb); return () => injects.delete(key); },
    effect() { return () => {}; },
    provide(name, value) { services.set(name, value); },
    handlers, injects, routes, jobSubs, jobs, webServer,
  };
  return ctx;
}

// webServer 注入回调实跑（等价于 cordis 注入完成）
function materializeWebServer(ctx) {
  const cb = ctx.injects.get('webServer');
  if (typeof cb === 'function') cb({ webServer: ctx.webServer });
}

// ---------- 帧提取（SSE data 行） ----------
const sseFrames = (res) => res.chunks
  .flatMap((c) => String(c).split(/\r?\n\r?\n/))
  .map((record) => { const m = /^data:\s*(.+)$/m.exec(record); return m ? m[1] : null; })
  .filter(Boolean)
  .map((d) => { try { return JSON.parse(d); } catch { return null; } })
  .filter(Boolean);

// ---------- 环境（每个测试独立 ctx；同一 DSH_HOME 临时目录） ----------
const DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'pharos-host-'));
process.env.DSH_HOME = DSH_HOME;
const profileName = 'test';
const profileDir = path.join(DSH_HOME, 'profiles', profileName);
fs.mkdirSync(profileDir, { recursive: true });

function setup({ dedupeMs, accountAlertCooldownMs, watchdogIntervalMs, hostNotifier, webhookLookup, profileContext, config, presenceTtlMs, presenceNow, telegramPollTimeoutSec, telegramPollGapMs, telegramRetryBaseMs, telegramFetch } = {}) {
  // 隔离：每个测试独立 store，落盘文件一律重置（避免前段配置——quietHours/apiToken/
  // jobEvents——泄漏到后段）
  try { fs.rmSync(path.join(profileDir, 'pharos.json'), { force: true }); } catch { /* */ }
  try { fs.rmSync(path.join(profileDir, 'pharos-inbox.json'), { force: true }); } catch { /* */ }
  // M2.5：config 预置 —— 必须在 apply() **之前**写盘，因为 workflowEvents 等开关是
  // 「启动时读配置决定是否订阅」（订阅门），apply 后再改不生效。
  if (config && typeof config === 'object') {
    fs.writeFileSync(path.join(profileDir, 'pharos.json'), JSON.stringify(config), 'utf8');
  }
  const fetchStub = makeFetchStub();
  globalThis.fetch = fetchStub;
  const ctx = makeStubCtx();
  ctx.provide('profileContext', profileContext ?? { name: profileName });
  const disposer = apply(ctx, {
    ...(dedupeMs !== undefined ? { dedupeMs } : {}),
    ...(accountAlertCooldownMs !== undefined ? { accountAlertCooldownMs } : {}),
    ...(watchdogIntervalMs !== undefined ? { watchdogIntervalMs } : {}),
    ...(hostNotifier !== undefined ? { hostNotifier } : {}),
    ...(presenceTtlMs !== undefined ? { presenceTtlMs } : {}),
    ...(presenceNow !== undefined ? { presenceNow } : {}),
    ...(telegramPollTimeoutSec !== undefined ? { telegramPollTimeoutSec } : {}),
    ...(telegramPollGapMs !== undefined ? { telegramPollGapMs } : {}),
    ...(telegramRetryBaseMs !== undefined ? { telegramRetryBaseMs } : {}),
    ...(telegramFetch !== undefined ? { telegramFetch } : {}),
    webhookLookup: webhookLookup ?? (async () => [{ address: '93.184.216.34', family: 4 }]),
    webhookFetch: fetchStub,
  });
  materializeWebServer(ctx);
  return { ctx, fetchStub, disposer };
}
function getStreamHandle(ctx) {
  // 单一 prefix '/pharos/api' 分发；取得到该路由的 handler
  const route = ctx.routes.find((r) => r.path === '/pharos/api');
  return route ? route.handler : null;
}
const RealDate = globalThis.Date;
function callApi(ctx, url, { method = 'GET', headers, remoteAddress, body, rawBody, waitEnd = true } = {}) {
  const handler = getStreamHandle(ctx);
  const res = makeRes();
  const req = makeReq({ method, url, headers, remoteAddress, body, rawBody });
  let rejected = null;
  try {
    handler(req, res);
  } catch (e) { rejected = e; res.state.threw = e; }
  // routes.js 前缀分发是 fire-and-forget（Promise.resolve(handle(...)).catch(...)，
  // 不返回给调用方）——轮询 res.end 才拿到异步 handler 的最终状态。
  // 用 RealDate.now() 而非 Date.now()：避免 freezeDate() 冻住时钟导致 SSE waitEnd:false 死循环。
  const done = (async () => {
    if (rejected) return res;
    const deadline = RealDate.now() + (waitEnd ? 500 : 20);
    while (!res.state.ended && RealDate.now() < deadline) await wait(5);
    return res;
  })();
  return { res, done, url };
}
const putConfig = async (ctx, body) => {
  const c = callApi(ctx, '/pharos/api/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body });
  await c.done;
  return c;
};
const getConfig = async (ctx) => {
  const c = callApi(ctx, '/pharos/api/config');
  await c.done;
  return c;
};
const getWebhooks = async (ctx) => {
  const c = callApi(ctx, '/pharos/api/webhooks');
  await c.done;
  return c;
};
const openStream = (ctx) => callApi(ctx, '/pharos/api/stream', { waitEnd: false });
const trigger = async (ctx, opts = {}) => {
  const c = callApi(ctx, '/pharos/api/trigger', { method: 'POST', headers: { 'content-type': 'application/json', ...(opts.extraHeaders ?? {}) }, remoteAddress: opts.remoteAddress, body: opts.body ?? { title: 't', body: '提醒' } });
  await c.done;
  return c;
};

function fireSessionEvent(ctx, { type, reason, session, usage, source }) {
  const h = ctx.handlers.get('session/event');
  const event = {
    type,
    data: {
      turn: { id: 't1' },
      ...(reason ? { reason } : {}),
      ...(usage !== undefined ? { usage } : {}),
      ...(source !== undefined ? { source } : {}),
    },
  };
  const sess = session ?? { id: 'S1', header: {} };
  h(sess, event);
}
function fireAgentEvent(ctx, name, payload) {
  const h = ctx.handlers.get(name);
  h(payload, undefined); // serial/emit 模式：next 不存在
}

// ---------- Date 冻结（quiet hours 行为用） ----------
function freezeDate(ts) {
  class FakeDate extends RealDate { constructor(...a) { super(...(a.length ? a : [ts])); } static now() { return ts; } }
  FakeDate.parse = RealDate.parse; FakeDate.UTC = RealDate.UTC;
  globalThis.Date = FakeDate;
}
function unfreezeDate() { globalThis.Date = RealDate; }

// ============================================================
// 断言区
// ============================================================

// ---- 1. reason.kind 白盒映射（frames.mapTurnEndReason） ----
if (frames && typeof frames.mapTurnEndReason === 'function') {
  const m = frames.mapTurnEndReason;
  const cases = [
    ['completed', 'done'], ['error', 'error'], ['aborted', 'interrupted'],
    ['interrupted', 'interrupted'], ['blocked', 'limit'], ['max-tokens', 'limit'],
  ];
  for (const [reasonKind, want] of cases) {
    assert(m(reasonKind) === want, `mapTurnEndReason(${reasonKind}) → ${want}`);
  }
  for (const unknown of ['forked', 'user-stopped', 'weird-kind', undefined]) {
    assert(m(unknown) === null || m(unknown) === undefined, `未知 reason.kind(${String(unknown)}) → 静默（null/undefined）`);
  }
} else {
  console.log('skp : frames.mapTurnEndReason 未导出（由黑盒覆盖）');
}

// ---- 2. turn/end → 帧字段（黑盒） ----
{
  const { ctx, disposer } = setup();
  const { res, done } = openStream(ctx);
  await done;
  await putConfig(ctx, { language: 'zh' });
  const before = res.chunks.length;
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'S1', header: {} } });
  await wait(60);
  const frames_ = sseFrames(res).filter((f) => f.kind !== 'config');
  assert(frames_.length === 1, 'completed turn/end 产出 1 帧（未去重跳过）');
  const f = frames_[0];
  assert(f && f.kind === 'done', 'kind=done');
  assert(f && f.severity === 'info', 'done severity=info');
  assert(f && f.sessionId === 'S1', 'sessionId=S1');
  assert(f && f.dedupeKey === 'done:S1', 'dedupeKey=done:S1');
  assert(f && typeof f.ts === 'number' && f.ts > 0, 'ts 为 host 时钟时间戳');
  assert(f && typeof f.note === 'string' && f.note.includes('完成'), 'note 含完成文案');
  assert(f && f.source === 'host', 'source=host');
  assert(f && f.agentType === 'root', '无会话头信息 agentType=root');
  assert(res.chunks.some((c) => c.includes('event: pharos')), 'SSE 事件名 pharos');
  disposer();
}

// ---- 3. usage 四桶计量 + 耗时计量 ----
{
  const { ctx, disposer } = setup();
  const { res } = openStream(ctx);
  const t0 = Date.now();
  fireSessionEvent(ctx, { type: 'turn/start', session: { id: 'S1', header: {} } });
  fireSessionEvent(ctx, { type: 'assistant/message', session: { id: 'S1' }, usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 2, cacheWriteTokens: 3 } });
  fireSessionEvent(ctx, { type: 'assistant/message', session: { id: 'S1' }, usage: { inputTokens: 5, outputTokens: 5 } });
  await wait(65);
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'S1', header: {} } });
  await wait(60);
  const f = sseFrames(res)[0];
  assert(f && f.tokens === 45, 'usage 四桶合计=45（10+20+2+3+5+5）');
  assert(f && typeof f.durationMs === 'number' && f.durationMs >= 50, 'durationMs 含耗时（>=50ms）');
  disposer();
}

// ---- 4. error/aborted/interrupted/blocked/max-tokens 定类（黑盒） ----
{
  const specs = [
    ['error', 'error', 'error'], ['aborted', 'interrupted', 'warn'],
    ['interrupted', 'interrupted', 'warn'], ['blocked', 'limit', 'error'],
    ['max-tokens', 'limit', 'error'],
  ];
  for (const [reasonKind, wantKind, wantSev] of specs) {
    const { ctx, disposer } = setup();
    const { res } = openStream(ctx);
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: reasonKind }, session: { id: 'S' + reasonKind } });
    await wait(60);
    const f = sseFrames(res)[0];
    assert(f && f.kind === wantKind, `turn/end ${reasonKind} → ${wantKind}`);
    assert(f && f.severity === wantSev, `turn/end ${reasonKind} severity=${wantSev}`);
    disposer();
  }
}

// ---- 5. 未知 kind 静默（黑盒） ----
{
  const { ctx, disposer } = setup();
  const { res } = openStream(ctx);
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'forked' }, session: { id: 'S1' } });
  await wait(60);
  assert(sseFrames(res).length === 0, '未知 reason.kind（forked）→ 不产出帧');
  disposer();
}

// ---- 5b. issue #11：用户按「停止」只应收到一条提醒 ----
// 真实事件顺序（asar 实据）：turn-stopping{signal.aborted} 先到，finally 里那次无条件的
// turn/end{reason.kind:"aborted"} 后到。修复前两者分别产 interrupted:sid 与 error:sid
// —— 去重键不同，用户收到「已中断」+「出错」两条。
// ⚠️ 载荷必须按**真实形状**构造：agentEvents() 的 fused() 会给每个 agent/* 事件注入 agent
// （`interface Agent { readonly id; readonly session }`）。此前用「不带 agent」的形状，
// 断言只锁住了 `sid === ''` 早退分支，真实链路上的去重完全没被测到。
{
  const { ctx, disposer } = setup();
  const { res } = openStream(ctx);
  const s = { id: "S1", header: {} };
  const ac = new AbortController(); ac.abort();
  fireSessionEvent(ctx, { type: "turn/start", session: s });
  fireSessionEvent(ctx, { type: "assistant/message", session: s, usage: { inputTokens: 6, outputTokens: 4 } });
  fireAgentEvent(ctx, "agent/turn-stopping", { turn: 1, signal: ac.signal, agent: { id: "S1", session: s } });
  fireSessionEvent(ctx, { type: "turn/end", reason: { kind: "aborted", reason: { kind: "user" } }, session: s });
  await wait(80);
  const stopFrames = sseFrames(res);
  assert(stopFrames.length === 1, `#11 点一次停止只产 1 帧（实得 ${stopFrames.length}：${stopFrames.map((f) => f.kind).join("+")}）`);
  assert(stopFrames[0] && stopFrames[0].kind === "interrupted", "#11 归为 interrupted（不是 error：用户停止不是故障）");
  assert(stopFrames[0] && stopFrames[0].severity === "warn", "#11 severity=warn（非 error 红）");
  // 先到者占住去重位 → 它必须自带统计，否则停止提醒永远缺 tokens/缓存/速率
  assert(stopFrames[0] && String(stopFrames[0].note).includes("10 tokens"),
    `#11 存活的兜底帧带当轮统计（实得 note=${JSON.stringify(stopFrames[0] && stopFrames[0].note)}）`);
  disposer();
}
{
  // 防御分支：载荷意外不带 agent（当前运行时不会发生）→ 静默，由 turn/end 主信号独自出帧
  const { ctx, disposer } = setup();
  const { res } = openStream(ctx);
  const s = { id: "S1", header: {} };
  fireSessionEvent(ctx, { type: "turn/start", session: s });
  fireAgentEvent(ctx, "agent/turn-stopping", { turn: 1, signal: (() => { const a = new AbortController(); a.abort(); return a.signal; })() });
  fireSessionEvent(ctx, { type: "turn/end", reason: { kind: "aborted" }, session: s });
  await wait(80);
  const frames = sseFrames(res);
  assert(frames.length === 1 && frames[0].kind === "interrupted",
    `#11 无法归属会话时静默，只剩 turn/end 主信号（实得 ${frames.length}：${frames.map((f) => f.kind).join("+")}）`);
  disposer();
}

// ---- 5c. issue #12：未知 kind 的 turn/end 不得吃掉完成兜底 ----
// 现实来源：`forked` 只在 buildForkSeed() 里合成（fork 出的子会话构造 seed），
// 而「Constructor seed events have no session/event notification」→ 插件收不到 live 的
// turn/end{forked}。所以这是**构造出来的未知 kind**，防的是「未来新增 kind / 出现未知 kind 时
// 兜底被永久吃掉」——修复前 takeTurn() 先删记录，agent/status idle 的判据（记录仍在）恒假。
{
  const { ctx, disposer } = setup();
  const { res } = openStream(ctx);
  const s = { id: "S1", header: {} };
  fireSessionEvent(ctx, { type: "turn/start", session: s });
  fireSessionEvent(ctx, { type: "turn/end", reason: { kind: "forked" }, session: s });
  await wait(40);
  assert(sseFrames(res).length === 0, "#12 未知 kind 本身不产帧（仍静默）");
  fireAgentEvent(ctx, "agent/status", { agent: { session: s }, status: "idle" });
  await wait(60);
  const doneFrames = sseFrames(res);
  assert(doneFrames.length === 1 && doneFrames[0].kind === "done",
    `#12 未知 kind 之后 agent/status idle 仍能补出 done（实得 ${doneFrames.length} 帧）`);
  disposer();
}
{
  // 对照：已识别的 kind 仍然正常消费记录（不该出现 done + 兜底 done 双帧）
  const { ctx, disposer } = setup();
  const { res } = openStream(ctx);
  const s = { id: "S1", header: {} };
  fireSessionEvent(ctx, { type: "turn/start", session: s });
  fireSessionEvent(ctx, { type: "turn/end", reason: { kind: "completed" }, session: s });
  await wait(40);
  fireAgentEvent(ctx, "agent/status", { agent: { session: s }, status: "idle" });
  await wait(60);
  assert(sseFrames(res).length === 1, "#12 已知 kind 消费记录后，兜底不重复产帧");
  disposer();
}
{
  // 「保留的记录最终仍要被消费」：未知 kind 之后紧跟一个正常 completed → 恰好 1 帧 done，
  // 且记录已被取走（再来 idle 不得补第二帧）。防的是有人在 kind 判断旁再插一处 takeTurn()。
  const { ctx, disposer } = setup();
  const { res } = openStream(ctx);
  const s = { id: "S1", header: {} };
  fireSessionEvent(ctx, { type: "turn/start", session: s });
  fireSessionEvent(ctx, { type: "turn/end", reason: { kind: "forked" }, session: s });
  await wait(30);
  fireSessionEvent(ctx, { type: "turn/end", reason: { kind: "completed" }, session: s });
  await wait(40);
  const frames = sseFrames(res);
  assert(frames.length === 1 && frames[0].kind === "done",
    `#12 未知 kind 之后紧跟 completed → 恰好 1 帧 done（实得 ${frames.length}：${frames.map((f) => f.kind).join("+")}）`);
  fireAgentEvent(ctx, "agent/status", { agent: { session: s }, status: "idle" });
  await wait(40);
  assert(sseFrames(res).length === 1, "#12 记录被 completed 消费后，idle 不再补帧（无滞留）");
  disposer();
}

// ---- 6. 兜底信号 ----
{
  // agent/error → error
  const { ctx, disposer } = setup();
  const { res } = openStream(ctx);
  fireSessionEvent(ctx, { type: 'turn/start', session: { id: 'S1', header: {} } });
  fireAgentEvent(ctx, 'agent/error', { turn: { id: 't1' }, step: 0, error: new Error('boom') });
  await wait(60);
  let f = sseFrames(res)[0];
  assert(f && f.kind === 'error' && f.severity === 'error', 'agent/error → error 帧');
  assert(f && f.failure && String(f.failure.message).includes('boom'), 'agent/error 带 failure.message');
  disposer();

  // agent/turn-stopping：仅「aborted 且可归属会话」才产帧。
  // 真实载荷 = `{turn: 回合序号(数字), signal}` + 派发时 fused() 注入的 `agent`
  // → 正常运行时恒可归属；下面先验「无 agent」的防御分支，再验可归属时出帧。
  {
    const { ctx: ctx2, disposer: d2 } = setup();
    const { res: res2 } = openStream(ctx2);
    fireAgentEvent(ctx2, 'agent/turn-stopping', { turn: 1, signal: new AbortController().signal });
    await wait(40);
    assert(sseFrames(res2).length === 0, 'turn-stopping 非 aborted → 静默（防正常收尾误报）');
    const aborted = new AbortController(); aborted.abort();
    fireAgentEvent(ctx2, 'agent/turn-stopping', { turn: 1, signal: aborted.signal });
    await wait(40);
    assert(sseFrames(res2).length === 0,
      'turn-stopping aborted 但载荷无会话 → 静默（防御分支，避免 unknown 重复提醒，issue #11）');
    // 可归属时出帧（真实载荷形状：agent 由 fused() 注入）
    const s2 = { id: 'S-tops', header: {} };
    fireAgentEvent(ctx2, 'agent/turn-stopping', { turn: 1, agent: { id: 'S-tops', session: s2 }, signal: aborted.signal });
    await wait(40);
    f = sseFrames(res2)[0];
    assert(f && f.kind === 'interrupted' && f.sessionId === 'S-tops',
      'turn-stopping aborted + 可归属会话 → interrupted 帧（兜底保留）');
    d2();
  }

  // agent/request-error：limit 语义
  {
    const limitCodes = ['rate_limit', '429 Too Many Requests', 'max_tokens quota', 'quota_exceeded'];
    for (const code of limitCodes) {
      const { ctx: c3, disposer: d3 } = setup();
      const { res: r3 } = openStream(c3);
      fireAgentEvent(c3, 'agent/request-error', { turn: { id: 't' }, step: 0, provider: 'deepseek', failure: { code, message: 'rate hit' }, retryPolicy: {}, signal: new AbortController().signal });
      await wait(40);
      const g = sseFrames(r3)[0];
      assert(g && g.kind === 'limit', `request-error code=${code} → limit`);
      d3();
    }
    const { ctx: c4, disposer: d4 } = setup();
    const { res: r4 } = openStream(c4);
    fireAgentEvent(c4, 'agent/request-error', { turn: { id: 't' }, step: 0, provider: 'deepseek', failure: { code: 'auth_error', message: 'bad key' }, retryPolicy: {}, signal: new AbortController().signal });
    await wait(40);
    const g = sseFrames(r4)[0];
    assert(g && g.kind === 'error', 'request-error 非 limit 码 → error');
    d4();
  }

  // agent/status idle → done（turn/end 被错过时，record 仍在）
  {
    const { ctx: c5, disposer: d5 } = setup();
    const { res: r5 } = openStream(c5);
    fireSessionEvent(c5, { type: 'turn/start', session: { id: 'S1', header: {} } });
    fireSessionEvent(c5, { type: 'assistant/message', session: { id: 'S1' }, usage: { outputTokens: 7 } });
    fireAgentEvent(c5, 'agent/status', { status: 'idle', agent: { session: { id: 'S1' } } });
    await wait(60);
    const g = sseFrames(r5)[0];
    assert(g && g.kind === 'done' && g.tokens === 7, 'agent/status idle 兜底 done（带 tokens）');
    // 无 record 时（turn/end 正常处理过）→ 不重复
    const c6 = setup().ctx; const { res: r6 } = openStream(c6);
    fireSessionEvent(c6, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'S1' } });
    await wait(40);
    fireAgentEvent(c6, 'agent/status', { status: 'idle', agent: { session: { id: 'S1' } } });
    await wait(40);
    assert(sseFrames(r6).filter((x) => x.kind === 'done').length === 1, 'record 已消费 → idle 不重复 done');
    d5();
  }
}

// ---- 7. jobs settled ----
{
  const { ctx, disposer } = setup();
  // jobEvents 默认 true → 订阅应建立
  assert(ctx.jobSubs.length === 1, 'jobEvents=true 时订阅 jobs.events（owners=scope）');
  assert(ctx.jobSubs[0]?.opts?.owners === 'scope', 'jobs subscribe owners=scope');
  const cb = ctx.jobSubs[0].cb;
  const cases = [
    [{ type: 'settled', job: { id: 'j1', status: 'failed', owner: 'root' }, awaited: false }, 'error'],
    [{ type: 'settled', job: { id: 'j2', status: 'killed', owner: 'root' }, awaited: false }, 'interrupted'],
    [{ type: 'settled', job: { id: 'j3', status: 'completed', owner: 'root', label: '下载' }, awaited: false }, 'job'],
  ];
  const ignore = [
    { type: 'settled', job: { id: 'j4', status: 'failed', owner: 'root' }, awaited: true },
    { type: 'settled', job: { id: 'j5', status: 'failed', owner: 'root' }, cause: 'teardown', awaited: false },
    { type: 'removed', job: { id: 'j6', status: 'killed' } },
    { type: 'settled', job: { id: 'j7', status: 'running', owner: 'root' }, awaited: false },
  ];
  for (const [ev, wantKind] of cases) {
    const { res } = openStream(ctx);
    cb(ev);
    await wait(50);
    const f = sseFrames(res)[0];
    assert(f && f.kind === wantKind, `job settled ${ev.job.status} → ${wantKind}`);
  }
  const { res } = openStream(ctx);
  const n0 = res.chunks.length;
  for (const ev of ignore) { cb(ev); }
  await wait(50);
  assert(res.chunks.length === n0, 'awaited/teardown/removed/running 不产出帧');
  disposer();
}
{
  // jobEvents=false → 不订阅、不产出
  const { ctx, disposer } = setup();
  const pc = { name: profileName };
  ctx.provide('profileContext', pc);
  const apply2 = apply; // 同一 apply
  globalThis.fetch = makeFetchStub();
  const c = makeStubCtx();
  c.provide('profileContext', pc);
  const d = apply2(c);
  // 先把 jobEvents 置 false（PUT /config）再验证…… apply 时已读默认 true 并订阅了。
  // 此处验证配置化关闭：重新 apply 前预写 pharos.json jobEvents=false
  void d;
  // 预写磁盘 → 新 ctx
  const cfgFile = path.join(profileDir, 'pharos.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ jobEvents: false }));
  const c2 = makeStubCtx();
  c2.provide('profileContext', { name: profileName });
  const d2 = apply2(c2);
  assert(c2.jobSubs.length === 0, 'jobEvents=false → 不订阅 jobs');
  d2();
  disposer();
}

// ---- 8. 帧总线去重（默认窗口常量 + 行为） ----
{
  assert(hostMod.HOST_DEDUPE_MS === 3000, 'HOST_DEDUPE_MS 默认 3000ms（契约 §6）');
  // 快速行为验证：小窗口
  const { ctx, disposer } = setup({ dedupeMs: 50 });
  const { res } = openStream(ctx);
  const emit = () => fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'DEDUPE' } });
  emit(); await wait(30);
  emit(); await wait(30);
  assert(sseFrames(res).length === 1, '窗口内同 dedupeKey 第二次静默丢弃');
  await wait(60);
  emit(); await wait(30);
  assert(sseFrames(res).length === 2, '窗口过后同 dedupeKey 重新产出');
  // 不同 session 不受影响
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'OTHER' } });
  await wait(30);
  assert(sseFrames(res).length === 3, '不同 dedupeKey 正常产出');
  disposer();
}

// ---- 9. SSE 广播 + 25s ping ----
{
  const realSI = globalThis.setInterval;
  const intervals = [];
  globalThis.setInterval = (fn, ms, ...a) => { intervals.push(ms); return realSI(fn, ms, ...a); };
  let ds = null;
  try {
    const { ctx, disposer } = setup();
    ds = disposer;
    const { res, done } = openStream(ctx);
    await done;
    assert(res.state.status === 200, 'SSE 握手 200');
    assert(String(res.state.headers['content-type']).includes('text/event-stream'), 'SSE content-type text/event-stream');
    assert(res.chunks.some((c) => c.includes(': connected')), 'SSE 连接即握手注释');
    assert(intervals.includes(25000), 'SSE 客户端建立后存在 25s ping 计划（setInterval 25000）');
    // 广播
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'S1' } });
    await wait(60);
    const f = sseFrames(res)[0];
    assert(f && f.kind === 'done' && f.sessionId === 'S1', 'SSE 客户端收到广播帧');
    // 两个客户端各收一份
    const res2 = (await openStream(ctx)).res;
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'error' }, session: { id: 'S2' } });
    await wait(60);
    assert(sseFrames(res2).length === 1 && sseFrames(res).some((x) => x.kind === 'error'), '多客户端广播');
  } finally {
    globalThis.setInterval = realSI;
    ds?.();
  }
}

// ---- 10. trigger 鉴权 ----
{
  // 无 apiToken：200 + remote 帧广播（SSE）
  const { ctx, disposer } = setup();
  const { res: sseRes } = openStream(ctx);
  const t = await trigger(ctx);
  assert(t.res.state.status === 200, '无 apiToken 时 trigger 200');
  await wait(60);
  const fr = sseFrames(sseRes).find((f) => f.kind === 'remote');
  assert(fr && fr.source === 'remote', 'trigger 产出 remote 帧（source=remote）');
  assert(fr && fr.note === '提醒', 'remote 帧 note=body');
  disposer();
}
{
  // apiToken 非空 → 401/401/200；非 loopback → 403；缺 Host → 403（DNS rebinding 防）
  const { ctx, disposer } = setup();
  // 通过 PUT 配置 apiToken
  const p = await putConfig(ctx, { apiToken: 'pharos-secret' });
  assert(p.res.state.status === 200, 'PUT /config 设 apiToken 成功');
  const tryTrigger = async (extraHeaders = {}, remoteAddress = '127.0.0.1', host = '127.0.0.1:5147') => {
    const c = callApi(ctx, '/pharos/api/trigger', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...extraHeaders, host },
      remoteAddress,
      body: { title: 'x', body: 'y' },
    });
    await c.done;
    return c.res.state.status;
  };
  assert(await tryTrigger({}) === 401, '有 apiToken 无 x-pharos-token → 401');
  assert(await tryTrigger({ 'x-pharos-token': 'wrong' }) === 401, '错误 token → 401');
  assert(await tryTrigger({ 'x-pharos-token': 'pharos-secret' }) === 200, '正确 token → 200');
  assert(await tryTrigger({ 'x-pharos-token': 'pharos-secret' }, '10.9.9.9') === 403, '非 loopback remoteAddress → 403');
  assert(await tryTrigger({ 'x-pharos-token': 'pharos-secret' }, '::ffff:10.9.9.9') === 403, 'IPv4-mapped 非 loopback → 403');
  assert(await tryTrigger({ 'x-pharos-token': 'pharos-secret' }, '::1') === 200, '::1 loopback → 200');
  // 缺 Host → 拒（手动构造无 Host 头的 req）
  const resNoHost2 = makeRes();
  const reqNoHost = makeReq({ method: 'POST', url: '/pharos/api/trigger', headers: { 'content-type': 'application/json', 'x-pharos-token': 'pharos-secret' }, body: { title: 'x', body: 'y' } });
  delete reqNoHost.headers.host;
  getStreamHandle(ctx)(reqNoHost, resNoHost2);
  await wait(30);
  assert(resNoHost2.state.status === 403, '缺 Host 头 → 403');
  // content-type 非 JSON → 400
  const resCT = (await callApi(ctx, '/pharos/api/trigger', {
    method: 'POST', headers: { 'content-type': 'text/plain', 'x-pharos-token': 'pharos-secret' }, body: { body: 'y' },
  })).res;
  assert(resCT.state.status === 400, 'content-type 非 JSON → 400');
  // 坏 JSON → 400
  const resBad = makeRes();
  const reqBad = makeReq({ method: 'POST', url: '/pharos/api/trigger', headers: { 'content-type': 'application/json', 'x-pharos-token': 'pharos-secret' } });
  reqBad[Symbol.asyncIterator] = async function* () { yield 'not-json{'; };
  getStreamHandle(ctx)(reqBad, resBad);
  await wait(30);
  assert(resBad.state.status === 400, '坏 JSON body → 400');
  // 缺 body.body → 400
  const cNoBody = callApi(ctx, '/pharos/api/trigger', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-pharos-token': 'pharos-secret' }, body: { title: 'x' },
  });
  await cNoBody.done;
  assert(cNoBody.res.state.status === 400, '缺 body.body → 400');
  disposer();
}

// ---- 11. config GET 打码 / PUT 深合并 / 原子落盘 ----
{
  const { ctx, disposer } = setup();
  const cfgFile = path.join(profileDir, 'pharos.json');
  const putBody = {
    apiToken: 'secret-token',
    quietHours: { enabled: true, start: '22:00', end: '07:00' },
    webhooks: [{ name: 'w1', channel: 'wecom', url: 'https://example.invalid/hook', secret: 'hook-secret', events: [], enabled: true }],
    skipSubagents: false,
  };
  const p = await putConfig(ctx, putBody);
  assert(p.res.state.status === 200, 'PUT /config 200');
  const view = JSON.parse(p.res.body);
  assert(view.apiToken === '***', 'GET/PUT 响应 apiToken 打码 ***');
  assert(view.webhooks[0].secret === '***', 'GET/PUT 响应 webhook.secret 打码 ***');
  assert(view.webhooks[0].url === 'https://example.invalid/hook', '打码不影响非 secret 字段');
  assert(view.quietHours.enabled === true, '深合并保留 quietHours（覆盖默认值）');
  assert(view.skipSubagents === false, '深合并覆盖 skipSubagents');
  assert(view.enabled === true, '缺省字段合并 DEFAULT_CONFIG（enabled 保持 true）');

  const g = await getConfig(ctx);
  assert(g.res.state.status === 200, 'GET /config 200');
  const gv = JSON.parse(g.res.body);
  assert(gv.apiToken === '***' && gv.webhooks[0].secret === '***', 'GET 独立请求也打码');

  const w = await getWebhooks(ctx);
  assert(w.res.state.status === 200, 'GET /webhooks 200');
  const wv = JSON.parse(w.res.body);
  assert(wv.length === 1 && wv[0].secret === '***', 'GET /webhooks 列表带打码 secret');

  const onDisk = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  assert(onDisk.apiToken === 'secret-token', '落盘保留明文 apiToken');
  assert(onDisk.webhooks[0].secret === 'hook-secret', '落盘保留明文 webhook secret');
  const partials = fs.readdirSync(profileDir).filter((f) => f.includes('.tmp-'));
  assert(partials.length === 0, '原子写无残留 tmp 文件');
  assert(!fs.existsSync(path.join(os.homedir(), '.dsh', 'pharos.json')), '未写真实 ~/.dsh/pharos.json');
  disposer();
}

// ---- 11b. issue #9 / #10：apiToken 类型守卫、webhook secret 按 id 回填 ----
{
  const { applyPutBody, SECRET_MASK, normalizeConfig, deepMerge, DEFAULT_CONFIG } = store;

  // --- issue #9：非字符串 apiToken 不得让鉴权整体失效 ---
  const t1 = applyPutBody({ apiToken: 'real-token' }, { apiToken: 123 });
  assert(t1.apiToken === 'real-token', '#9 非字符串 apiToken 不覆盖原 token（保持字符串）');
  const t2 = applyPutBody({ apiToken: '' }, { apiToken: 123 });
  assert(t2.apiToken === '' && typeof t2.apiToken === 'string', '#9 非字符串 apiToken 归一为空字符串而非数字');
  assert(applyPutBody({ apiToken: 'abc' }, { apiToken: SECRET_MASK }).apiToken === 'abc', '#9 掩码仍保留原值');
  assert(applyPutBody({ apiToken: 'abc' }, { apiToken: 'new' }).apiToken === 'new', '#9 字符串新值正常生效');
  assert(applyPutBody({ apiToken: 'abc' }, { apiToken: '' }).apiToken === '', '#9 显式清空仍生效');
  const n1 = normalizeConfig({ apiToken: 123, webhooks: 'nope' });
  // apiToken 非字符串**刻意保留**（不洗成空串）：洗掉会把「已配置」降级为「无需鉴权」，
  // 由 routes 的守卫 fail closed（评审 D3）。webhooks 仍需归一为数组。
  assert(n1.apiToken === 123 && Array.isArray(n1.webhooks) && n1.webhooks.length === 0,
    '#9/#13 加载时归一：apiToken 非字符串**原样保留**（交给守卫 fail closed），webhooks 非数组 → []');
  const srcObj = { apiToken: 123, webhooks: 'nope' };
  normalizeConfig(srcObj);
  assert(srcObj.apiToken === 123 && srcObj.webhooks === 'nope', '#9 normalizeConfig 不改动入参');

  // --- issue #10：掩码按稳定 id 回填，删行后不串台 ---
  const rowA = { id: 'id-a', name: 'A', url: 'https://a.invalid/', secret: 'SECRET_A' };
  const rowB = { id: 'id-b', name: 'B', url: 'https://b.invalid/', secret: 'SECRET_B' };
  const afterDelete = applyPutBody({ webhooks: [rowA, rowB] }, { webhooks: [{ id: 'id-b', name: 'B', url: 'https://b.invalid/', secret: SECRET_MASK }] });
  assert(afterDelete.webhooks.length === 1, '#10 删行后只剩一行');
  assert(afterDelete.webhooks[0].secret === 'SECRET_B', '#10 删掉第 0 行后 B 行仍拿到自己的 secret（不串台）');
  assert(afterDelete.webhooks[0].secret !== 'SECRET_A', '#10 不再按下标拿到 A 的密钥');

  const fresh = applyPutBody({ webhooks: [] }, { webhooks: [{ id: 'brand-new', name: 'N', secret: SECRET_MASK, url: 'https://n.invalid/' }] });
  assert(fresh.webhooks.length === 1 && fresh.webhooks[0].secret === undefined,
    '#10 新增行的掩码被丢弃（不把字面量当密钥落盘）');
  assert(!JSON.stringify(fresh.webhooks).includes('"***"'), '#10 落盘内容不含字面量掩码');

  // 无 id（未升级的客户端 / 直接调 API）：退回下标匹配，保住既有契约「掩码=保留原值」
  const legacy = applyPutBody({ webhooks: [{ name: 'L', secret: 'OLD' }] }, { webhooks: [{ name: 'L', secret: SECRET_MASK }] });
  assert(legacy.webhooks[0].secret === 'OLD', '#10 无 id 旧行：按下标回填，密钥不丢（向后兼容）');
  assert(typeof legacy.webhooks[0].id === 'string' && legacy.webhooks[0].id !== '', '#10 无 id 旧行保存后补发稳定 id');
  // 无 id 且下标也对不上 → 只能丢弃（不猜、不串）
  const orphan = applyPutBody({ webhooks: [] }, { webhooks: [{ name: 'X', secret: SECRET_MASK }] });
  assert(orphan.webhooks[0].secret === undefined, '#10 无 id 且无对应旧行 → 丢弃掩码字段');

  assert(applyPutBody({ webhooks: [rowA] }, { webhooks: [{ id: 'id-a', secret: 'NEW' }] }).webhooks[0].secret === 'NEW',
    '#10 用户填新密钥 → 直接生效');
  assert(applyPutBody({ webhooks: [rowA] }, { webhooks: [{ id: 'id-a', secret: '' }] }).webhooks[0].secret === '',
    '#10 用户清空密钥 → 落盘空串');

  // --- issue #13：webhooks 只接受数组，非法类型保持原值 ---
  const kept = applyPutBody({ webhooks: [rowA] }, { webhooks: { oops: true } });
  assert(Array.isArray(kept.webhooks) && kept.webhooks.length === 1 && kept.webhooks[0].id === 'id-a',
    '#13 非数组 webhooks 被拒绝，保留原数组');
  assert(Array.isArray(applyPutBody({ webhooks: [] }, { webhooks: 'nope' }).webhooks), '#13 字符串 webhooks 被拒绝');

  const normalized = normalizeConfig(deepMerge(DEFAULT_CONFIG, { webhooks: { oops: true } }));
  assert(Array.isArray(normalized.webhooks) && normalized.webhooks.length === 0,
    '#13 畸形配置加载后 webhooks 恒为数组（消除重启后静默失效）');

  // 有 id 时**绝不**退回下标：即便 id 对不上，也不能拿同下标行的密钥。
  // 且**绝不**把掩码原样落盘（否则 "***" 冒充真密钥，设置页显示「已设置」却签名失败
  // —— PR #34 复审 R2）。匹配不到 = 没有可回填的原值 → 丢弃该字段。
  const mismatched = applyPutBody({ webhooks: [rowA, rowB] }, { webhooks: [{ id: 'brand-new', name: 'N', secret: SECRET_MASK }] });
  assert(mismatched.webhooks[0].secret !== 'SECRET_A' && mismatched.webhooks[0].secret !== 'SECRET_B',
    '#10 id 对不上时不回退下标（不会拿到 A/B 的密钥）');
  assert(mismatched.webhooks[0].secret === undefined && mismatched.webhooks[0].id === 'brand-new',
    '#R2 id 对不上时丢弃掩码（不把字面量 *** 当真密钥落盘，行本身保留）');

  // --- 评审 D4 / D5：重复 id 与数组内非对象元素 ---
  const dupIds = normalizeConfig({ webhooks: [{ id: 'dup', name: 'X', secret: 'SECRET_A' }, { id: 'dup', name: 'Y', secret: 'SECRET_A' }] });
  assert(dupIds.webhooks.length === 1, '#D4 重复 id 只保留首个（避免两行共享密钥 / _key 碰撞「删一行删两行」）');
  const junkRows = normalizeConfig({ webhooks: ['junk', null, 42, { id: 'ok', name: 'ok' }] });
  assert(junkRows.webhooks.length === 1 && junkRows.webhooks[0].id === 'ok',
    '#D5 数组内非对象元素被丢弃（契约「webhooks 恒为对象数组」成立）');
  const junkPut = applyPutBody({ webhooks: [] }, { webhooks: ['x', null, 7, { name: 'ok' }] });
  assert(junkPut.webhooks.length === 1 && junkPut.webhooks[0].name === 'ok',
    '#D5 PUT 落盘同样丢弃非对象行（不把垃圾写进配置）');

  const two = applyPutBody({ webhooks: [] }, { webhooks: [{ name: '1' }, { name: '2' }] });
  const [i1, i2] = two.webhooks.map((w) => w.id);
  assert(typeof i1 === 'string' && i1.length >= 8 && i1 !== i2, '#10 每行分到唯一稳定 id');

  // --- 复审 R1：去重必须在 **PUT 路径** 也生效（不只加载路径） ---
  const putDup = applyPutBody({ webhooks: [] }, { webhooks: [
    { id: 'dup', name: 'X', secret: 'SX' }, { id: 'dup', name: 'Y', secret: 'SX' },
  ] });
  assert(putDup.webhooks.length === 1 && putDup.webhooks[0].name === 'X',
    '#R1 PUT 两行同 id → 只保留首个（否则两行共享密钥 + 客户端 _key 碰撞「删一行删两行」）');
  const putDupMask = applyPutBody({ webhooks: [{ id: 'o', name: 'O', secret: 'S_O' }] }, { webhooks: [
    { id: 'ghost', name: 'P', secret: SECRET_MASK }, { id: 'ghost', name: 'Q', secret: SECRET_MASK },
  ] });
  assert(putDupMask.webhooks.length === 1, '#R1 PUT 同 id + 掩码同样去重');

  // --- 复审 R2：陈旧页面回填（旧行还在，但 id 已失效）不得落盘字面量掩码 ---
  const staleWrite = applyPutBody(
    { webhooks: [{ id: 'other', name: 'Other', secret: 'S_OTHER' }] },
    { webhooks: [{ id: 'stale-id', name: 'Stale', secret: SECRET_MASK, url: 'https://s.invalid/' }] });
  assert(staleWrite.webhooks[0].secret === undefined && staleWrite.webhooks[0].name === 'Stale',
    '#R2 配置里已有其它行 + id 失效 → 丢弃掩码而非落盘 ***（行本身保留）');
  assert(!JSON.stringify(staleWrite.webhooks).includes('"' + SECRET_MASK + '"'),
    '#R2 落盘内容不含字面量掩码');

  // --- 复审 M2b：畸形 current.apiToken 在 PUT 往返中不得被洗成空串 ---
  const m2b1 = applyPutBody({ apiToken: 123 }, { apiToken: SECRET_MASK });
  assert(m2b1.apiToken === 123, '#M2b GET 打码回传（掩码）不把畸形 apiToken 洗成空串');
  const m2b2 = applyPutBody({ apiToken: 123 }, {});
  assert(m2b2.apiToken === 123, '#M2b 不含 apiToken 字段的 PUT 也不改动畸形值');
  const m2b3 = applyPutBody({ apiToken: 123 }, { apiToken: 'fixed' });
  assert(m2b3.apiToken === 'fixed', '#M2b 显式设置字符串 token 仍可修复畸形状态');
}

// ---- 11c. issue #9 / D3：磁盘上的非字符串 apiToken 必须 fail closed ----
// ⚠️ 早期版本在这里先 setup() 再改文件，而 setup() 会 rmSync 配置 ——
//    于是「磁盘是畸形值」这个场景从未被跑到（PR #34 评审 D5）。
//    现在用 setup({ config }) 在 apply() **之前**预置，且不再触碰磁盘。
{
  const { ctx, disposer } = setup({ config: { apiToken: 123, enabled: true } });
  const cfgFile = path.join(profileDir, "pharos.json");
  // 前置条件自检：磁盘上确实是畸形值（证明场景真的成立）
  const onDisk = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  assert(onDisk.apiToken === 123, "#9 前置条件：磁盘 apiToken 确为非字符串 123");
  // 不修磁盘，直接打 trigger —— 畸形配置必须拒绝，而不是当成「没设 token」
  const anon = await trigger(ctx, {});
  assert(anon.res.state.status === 401, "#9 磁盘畸形 token → 无凭证 trigger 401（fail closed，不降级为免鉴权）");
  const anyToken = await trigger(ctx, { extraHeaders: { "x-pharos-token": "anything" } });
  assert(anyToken.res.state.status === 401, "#9 畸形 token 下带任意 token 也 401（不匹配即拒）");
  disposer();
}
{
  // 正常路径不受影响：空 token = 免校验；字符串 token = 强校验
  const { ctx: c1, disposer: d1 } = setup({ config: { apiToken: "", enabled: true } });
  assert((await trigger(c1, {})).res.state.status === 200, "#9 空 token 配置 → trigger 200（默认免校验语义不变）");
  d1();
  const { ctx: c2, disposer: d2 } = setup({ config: { apiToken: "guarded", enabled: true } });
  assert((await trigger(c2, {})).res.state.status === 401, "#9 设了 token 不带 → 401");
  assert((await trigger(c2, { extraHeaders: { "x-pharos-token": "guarded" } })).res.state.status === 200, "#9 正确 token → 200");
  assert((await trigger(c2, { extraHeaders: { "x-pharos-token": "nope" } })).res.state.status === 401, "#9 错误 token → 401");
  d2();
}

// ---- 11d. issue #10 端到端：真实 mergeConfig → PUT body 必须带 id ----
// 11b 全部用手写 id 直测 applyPutBody，正好绕过了「客户端把 id 抹掉」这条真实路径 ——
// 那正是 D1 漏网的原因。这里用真实 settings-view.js 的 mergeConfig 复现整条链路。
{
  const vm = await import("node:vm");
  const clientSrc = fs.readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  let loadedMod = null;
  const sandbox = { console, setTimeout, clearTimeout, Date, Math, JSON, Object, Array, String, Number, Boolean, RegExp, Error, Promise, Map, Set, Symbol };
  sandbox.window = sandbox; sandbox.globalThis = sandbox; sandbox.globalScope = sandbox;
  sandbox.window.__ModuleLoader__ = { load: (o) => { loadedMod = o; } };
  sandbox.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  sandbox.document = { getElementById: () => null, querySelectorAll: () => [], documentElement: { lang: "zh" } };
  vm.runInContext(clientSrc, vm.createContext(sandbox));
  const T = loadedMod.factory(() => { throw new Error("unexpected require"); })._internals;
  assert(T && typeof T.mergeConfig === "function", "#10 真实 mergeConfig/draftRows/webhooksPayload 已载入（client.js _internals）");

  const { ctx, disposer } = setup();
  await putConfig(ctx, { webhooks: [
    { name: "A", channel: "wecom", url: "https://a.invalid/h", secret: "SECRET_A", events: [], enabled: true },
    { name: "B", channel: "feishu", url: "https://b.invalid/h", secret: "SECRET_B", events: [], enabled: true },
    { name: "C", channel: "dingtalk", url: "https://c.invalid/h", secret: "SECRET_C", events: [], enabled: true },
  ] });
  const cfgFile = path.join(profileDir, "pharos.json");
  const diskSecrets = () => JSON.parse(fs.readFileSync(cfgFile, "utf8")).webhooks.map((w) => w.name + "=" + w.secret);
  assert(diskSecrets().join(",") === "A=SECRET_A,B=SECRET_B,C=SECRET_C", "#10 前置条件：三行各有独立密钥");

  // 设置页真实链路：GET 打码 → draftRows → 删中间行 → webhooksPayload → mergeConfig
  const masked = JSON.parse((await getConfig(ctx)).res.body).webhooks;
  const rows = T.draftRows(masked);
  assert(rows.every((r) => typeof r.id === "string" && r.id), "#10 draftRows 为每行保留 id");
  const payload = T.mergeConfig({}, { webhooks: T.webhooksPayload(rows.filter((r) => r.name !== "B")) });
  assert(payload.webhooks.every((w) => typeof w.id === "string" && w.id),
    "#10 mergeConfig 透传 id（D1 回归点：漏了这句则 PUT body 永不含 id）");
  assert(JSON.stringify(payload.webhooks).includes(String.fromCharCode(34) + "id" + String.fromCharCode(34)),
    "#10 PUT body 实际含 id 字段");

  await putConfig(ctx, { webhooks: payload.webhooks });
  const after = diskSecrets();
  assert(after.includes("A=SECRET_A"), "#10 删中间行后 A 保住自己的密钥");
  assert(after.includes("C=SECRET_C"), "#10 删中间行后 C 保住自己的密钥（修复前会拿到 B 的）");
  assert(!after.some((s) => s.includes("***")), "#10 落盘不含字面量掩码");
  disposer();
}
// ---- 12. store 路径解析单元 ----
{
  {
    const ctxHome = { get: () => ({ name: 'desktop' }) };
    const p = store.pharosFilePath(ctxHome, { DSH_HOME: '/x/home' });
    assert(p === path.join(path.resolve('/x/home'), 'profiles', 'desktop', 'pharos.json'), 'DSH_HOME+profiles/name 解析');
  }
  {
    const ctxDir = { get: () => ({ name: 'desktop', dir: '/custom/dir' }) };
    const p = store.pharosFilePath(ctxDir, { DSH_HOME: '/x/home' });
    assert(p === path.join('/custom/dir', 'pharos.json'), 'profileContext.dir 优先');
  }
  {
    const p = store.pharosFilePath({ get: () => null }, { DSH_HOME: '/x/home' });
    assert(p === path.join(path.resolve('/x/home'), 'pharos.json'), '无 profileContext 回退 <home>/pharos.json');
  }
  {
    const merged = store.deepMerge(store.DEFAULT_CONFIG, { quietHours: { start: '20:00' } });
    assert(merged.quietHours.start === '20:00' && merged.quietHours.end === '08:00' && merged.enabled === true, 'deepMerge 递归合并保留默认');
  }
  {
    const s = store.createStore({ get: () => null }, { DSH_HOME: DSH_HOME });
    assert(s.getPath() === path.join(DSH_HOME, 'pharos.json'), 'createStore 路径解析');
    s.dispose();
  }
}

// ---- 13. webhook 适配器 + 加签（白盒 buildWebhookRequest） ----
{
  const frame = { kind: 'done', sessionId: 'S1', sessionTitle: '会话A', note: '任务完成：会话A', ts: 1700000000000, source: 'host', dedupeKey: 'done:S1' };
  const now = 1700000000000;
  // wecom：sha256(`${ts}\n${secret}`) hex → query
  {
    const r = webhook.buildWebhookRequest({ channel: 'wecom', url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc', secret: 'sk' }, frame, { now });
    const u = new URL(r.url);
    const sign = u.searchParams.get('sign');
    const ts = u.searchParams.get('timestamp');
    const expect = crypto.createHash('sha256').update(`${ts}\nsk`).digest('hex');
    assert(/^[0-9a-f]{64}$/.test(sign), 'wecom sign 为 64 位 hex');
    assert(sign === expect, 'wecom 加签 = sha256(ts\\nsecret) hex（独立复核）');
    assert(ts === '1700000000', 'wecom timestamp 秒级');
    assert(r.body.msgtype === 'markdown', 'wecom 载荷 msgtype=markdown');
  }
  // feishu：官方规范 key = `${timestamp}\n${secret}`、message = '' → hmac sha256 base64（#71）
  {
    const r = webhook.buildWebhookRequest({ channel: 'feishu', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/x', secret: 'sk2' }, frame, { now });
    const b = r.body;
    const expect = crypto.createHmac('sha256', `${b.timestamp}\nsk2`).update('').digest('base64');
    assert(b.sign === expect, 'feishu 加签 = hmac_sha256(key=ts\\nsecret, msg="") base64（官方规范 #71）');
    assert(b.msg_type === 'text' && typeof b.content?.text === 'string', 'feishu 载荷 msg_type=text');
    const vec = webhook.buildWebhookRequest({ channel: 'feishu', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/x', secret: 'demo' }, frame, { now: 1599360473000 });
    assert(vec.body.timestamp === '1599360473' && vec.body.sign === 'l1N0gAcBjdwBvGm1xMjOF0XSyaLRpR7tuO5dHfhAYc8=',
      `#71 feishu 固定向量 (1599360473, demo) 匹配官方值（实得 ${vec.body.sign}）`);
    const zhVec = webhook.buildWebhookRequest({ channel: 'feishu', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/x', secret: '飞书密钥' }, frame, { now });
    const zhExpect = crypto.createHmac('sha256', '1700000000\n飞书密钥').update('').digest('base64');
    assert(zhVec.body.sign === zhExpect, '#71 feishu 含中文 secret 向量匹配官方公式');
  }
  // dingtalk：hmac base64 → query（毫秒时间戳）
  {
    const r = webhook.buildWebhookRequest({ channel: 'dingtalk', url: 'https://oapi.dingtalk.com/robot/send?access_token=abc', secret: 'sk3' }, frame, { now });
    const u = new URL(r.url);
    const ts = u.searchParams.get('timestamp');
    const sign = u.searchParams.get('sign');
    const expect = crypto.createHmac('sha256', 'sk3').update(`${ts}\nsk3`).digest('base64');
    assert(ts === '1700000000000', 'dingtalk timestamp 毫秒');
    assert(sign === expect, 'dingtalk 加签 = hmac base64（独立复核）');
    assert(r.body.msgtype === 'markdown', 'dingtalk 载荷 msgtype=markdown');
  }
  // generic：帧透传
  {
    const r = webhook.buildWebhookRequest({ channel: 'generic', url: 'https://example.invalid/hook' }, frame, { now });
    assert(r.url === 'https://example.invalid/hook', 'generic url 原样');
    assert(JSON.stringify(r.body) === JSON.stringify(frame), 'generic body=帧透传');
  }
  // 模板变量（renderTemplate 直测；feishu 渠道体内也走渲染）
  {
    const rendered = webhook.renderTemplate('{kind}/{note}/{tokens}/{duration}/{title}/{time}',
      { ...frame, tokens: 12, durationMs: 5000 });
    assert(rendered.startsWith('done/') && rendered.includes('任务完成') && rendered.includes('/12/') && rendered.includes('/5s/') && rendered.includes('/会话A/'), '模板变量 {kind}{note}{tokens}{duration}{title}{time}');
    const feishuBody = webhook.buildWebhookRequest({ channel: 'feishu', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/x', secret: 'sk', template: '【{kind}】{note} {tokens}t' }, { ...frame, tokens: 9 }, { now }).body;
    assert(feishuBody.content.text.includes('【done】') && feishuBody.content.text.includes('9t'), 'feishu 内容走模板渲染');
  }
  // 重试 + 指数退避（注入 fast backoff）
  {
    const timings = [];
    let fail = true;
    const sender = webhook.createWebhookSender({
      fetchImpl: async (url, opts) => { timings.push(Date.now()); if (fail) { fail = !(timings.length === 3); throw new Error('boom'); } return { ok: true, status: 200, text: async () => '', json: async () => ({}) }; },
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      maxRetries: 3, backoffMs: 20, timeoutMs: 500,
    });
    const out = await sender.send({ channel: 'generic', url: 'https://x/h' }, frame, {});
    assert(out.status === 'sent' && out.attempts === 4, '失败→重试 3 次后成功（attempts=4）');
    const gaps = timings.slice(1).map((t, i) => t - timings[i]);
    assert(gaps.length === 3 && gaps[0] <= gaps[1] && gaps[1] <= gaps[2] && gaps[2] > 0, `退避间隔递增（${gaps.join('/')}ms ≈ 20/40/80 指数）`);
  }
  // 全部失败 → 入环形缓冲（50 上限）
  {
    const sender = webhook.createWebhookSender({
      fetchImpl: async () => { throw new Error('down'); },
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      maxRetries: 0, backoffMs: 1, timeoutMs: 100, ringSize: 50,
    });
    for (let i = 0; i < 55; i++) {
      await sender.send({ channel: 'generic', url: 'https://x/h' }, { ...frame, id: 'f' + i }, {});
    }
    const list = sender.listFailures();
    assert(list.length === 50, '失败缓冲上限 50（现 ' + list.length + '）');
    assert(list[0].frame.id === 'f5', '环形缓冲淘汰最旧（首条 f5）');
    assert(list[49].frame.id === 'f54', '最新失败在缓冲尾（f54）');
  }
  // 常量契约：默认重试 3 次（1/2/4s）
  {
    assert(webhook.WEBHOOK_MAX_RETRIES === 3, 'WEBHOOK_MAX_RETRIES=3（重试 3 次）');
    assert(webhook.WEBHOOK_BACKOFF_BASE_MS === 1000, 'WEBHOOK_BACKOFF_BASE_MS=1000（1/2/4s 退避）');
    assert(webhook.WEBHOOK_FAILURE_RING_SIZE === 50, 'WEBHOOK_FAILURE_RING_SIZE=50');
  }
}

// ---- 14. webhook 集成出口（经 apply）：Happy path + 过滤 ----
{
  // 配置 wecom webhook，completed 事件 → fetch 一次，URL 带 sign
  const { ctx, fetchStub, disposer } = setup();
  await putConfig(ctx, { webhooks: [{ name: 'w', channel: 'wecom', url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc', secret: 'sk', events: [], enabled: true }] });
  fetchStub.reset();
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'S1' } });
  await wait(120);
  const call = fetchStub.calls[0];
  assert(call !== undefined, 'webhook 集成：completed 触发 fetch');
  if (call) {
    const u = new URL(call.url);
    assert(u.searchParams.has('sign') && /^[0-9a-f]{64}$/.test(u.searchParams.get('sign')), '集成链路 wecom 加签生效');
  }
  disposer();
}
{
  // events 过滤 + enabled=false + 子代理过滤
  const { ctx, fetchStub, disposer } = setup();
  await putConfig(ctx, { webhooks: [
    { name: 'err-only', channel: 'generic', url: 'https://x.invalid/err', secret: '', events: ['error'], enabled: true },
    { name: 'disabled', channel: 'generic', url: 'https://x.invalid/dis', secret: '', events: [], enabled: false },
  ] });
  fetchStub.reset();
  fetchStub.setImpl(() => fetchStub.okJson({ ok: true }));
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'S1' } });
  await wait(80);
  assert(fetchStub.calls.length === 0, 'events=[error] 不推 done；enabled=false 不推');
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'error' }, session: { id: 'S2' } });
  await wait(80);
  assert(fetchStub.calls.length === 1 && fetchStub.calls[0].url.includes('/err'), 'events=[error] 收 error');
  // 默认 subagentFilterMode='done-only'：子代理 error 放行，done 屏蔽
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'error' }, session: { id: 'SUB-DEFAULT', header: { origin: 'subagent' } } });
  await wait(80);
  assert(fetchStub.calls.length === 2, '默认 done-only 子代理 error 帧推 webhook');
  // 切到 subagentFilterMode='all'：子代理帧不推
  await putConfig(ctx, { subagentFilterMode: 'all' });
  fetchStub.reset();
  fetchStub.setImpl(() => fetchStub.okJson({ ok: true }));
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'error' }, session: { id: 'SUB', header: { origin: 'subagent' } } });
  await wait(80);
  assert(fetchStub.calls.length === 0, 'subagentFilterMode=all 子代理帧不推 webhook');
  // 关闭 skipSubagents → 推
  await putConfig(ctx, { skipSubagents: false });
  fetchStub.reset();
  fetchStub.setImpl(() => fetchStub.okJson({ ok: true }));
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'error' }, session: { id: 'SUB2', header: { origin: 'subagent' } } });
  await wait(80);
  assert(fetchStub.calls.length === 1, 'skipSubagents=false 子代理帧推 webhook');
  disposer();
}
{
  // 单条 webhook enabled=false → 该条跳过（§5 出口过滤）
  const { ctx, fetchStub, disposer } = setup();
  await putConfig(ctx, { webhooks: [
    { name: 'on', channel: 'generic', url: 'https://x.invalid/on', secret: '', events: [], enabled: true },
    { name: 'off', channel: 'generic', url: 'https://x.invalid/off', secret: '', events: [], enabled: false },
  ] });
  fetchStub.reset();
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'S1' } });
  await wait(80);
  assert(fetchStub.calls.length === 1 && fetchStub.calls[0].url.includes('/on'), 'enabled=false 的 webhook 跳过，enabled=true 推送');
  disposer();
}

// ---- 15. quiet hours：webhook 出口拦截 + isQuietNow 白盒 ----
{
  // 白盒：跨午夜
  const qh = { enabled: true, start: '23:00', end: '08:00' };
  const at = (h, m) => new Date(2026, 0, 1, h, m, 0);
  assert(frames.isQuietNow({ quietHours: qh }, at(23, 30)) === true, '23:30 ∈ [23:00,08:00) quiet');
  assert(frames.isQuietNow({ quietHours: qh }, at(1, 0)) === true, '01:00（跨午夜）quiet');
  assert(frames.isQuietNow({ quietHours: qh }, at(10, 0)) === false, '10:00 不在窗口');
  assert(frames.isQuietNow({ quietHours: qh }, at(8, 0)) === false, '08:00 = end 不 quiet（半开区间）');
  assert(frames.isQuietNow({ quietHours: { enabled: false, start: '23:00', end: '08:00' } }, at(23, 30)) === false, 'enabled=false 不静默');
}
{
  // 黑盒：冻结时钟 23:30，配置 quietHours 23:00-08:00 → 触发 done → 无 fetch
  freezeDate(new Date(2026, 0, 1, 23, 30, 0).getTime());
  try {
    const { ctx, fetchStub, disposer } = setup();
    await putConfig(ctx, { quietHours: { enabled: true, start: '23:00', end: '08:00' }, webhooks: [{ name: 'w', channel: 'generic', url: 'https://x.invalid/h', secret: '', events: [], enabled: true }] });
    fetchStub.reset();
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'S1' } });
    await wait(100);
    assert(fetchStub.calls.length === 0, 'quiet hours 生效期不推 webhook');
    disposer();
  } finally { unfreezeDate(); }
}

// ---- 16. M2 stats：投影做差 / 命中率 / TPS / 读取降级 ----
if (!stats) {
  console.log('skip : lib/host/stats.js 未加载，跳过 M2 stats 白盒断言');
} else {
  const snap = (tu, ss) => ({ values: { tokenUsage: tu, sessionStats: ss } });
  const tu = (u, o, cr, cw) => ({ uncachedInputTokens: u, outputTokens: o, cacheReadTokens: cr, cacheWriteTokens: cw });

  // diffProjection：四桶 + decode 做差，负值钳 0
  const base = snap(tu(100, 50, 20, 10), { decodeTokens: 50, decodeMs: 5000 });
  const cur = snap(tu(200, 150, 40, 30), { decodeTokens: 150, decodeMs: 12500 });
  const delta = stats.diffProjection(base, cur);
  assert(delta !== null, 'diffProjection 基线+当前 → 非 null');
  assert(delta.tokenUsage.uncachedInputTokens === 100, '当轮 uncachedInputTokens delta=100');
  assert(delta.tokenUsage.outputTokens === 100, '当轮 outputTokens delta=100');
  assert(delta.tokenUsage.cacheReadTokens === 20, '当轮 cacheReadTokens delta=20');
  assert(delta.tokenUsage.cacheWriteTokens === 20, '当轮 cacheWriteTokens delta=20');
  assert(delta.sessionStats.decodeTokens === 100, '当轮 decodeTokens delta=100');
  assert(delta.sessionStats.decodeMs === 7500, '当轮 decodeMs delta=7500');

  // 负值钳 0（重复上报鲁棒：current 某桶小于 baseline）
  const neg = stats.diffProjection(base, snap(tu(90, 40, 10, 5), { decodeTokens: 30, decodeMs: 3000 }));
  assert(neg.tokenUsage.uncachedInputTokens === 0, '负增量钳 0（uncachedInput）');
  assert(neg.sessionStats.decodeTokens === 0, '负增量钳 0（decodeTokens）');

  // 基线/当前任一为 null → null（静默降级）
  assert(stats.diffProjection(null, cur) === null, '基线 null → diffProjection 返回 null');
  assert(stats.diffProjection(base, null) === null, '当前 null → diffProjection 返回 null');

  // cacheHitRateOf：cacheReadΔ / (uncachedΔ+cacheReadΔ+cacheWriteΔ)；分母 0 → null
  const hit = stats.cacheHitRateOf(delta.tokenUsage);
  assert(Math.abs(hit - (20 / (100 + 20 + 20))) < 1e-9, '命中率 = 20/140（当轮 delta 口径）');
  assert(stats.cacheHitRateOf(tu(0, 0, 0, 0)) === null, '分母 0 → 命中率 null（不显示 0%）');
  assert(stats.cacheHitRateOf(null) === null, 'tokenUsage null → 命中率 null');

  // tpsOf：decodeTokensΔ / (decodeMsΔ/1000)；decodeMs 0 → null
  const tps = stats.tpsOf(delta.sessionStats);
  assert(Math.abs(tps - (100 / 7.5)) < 1e-9, 'TPS = 100/(7500/1000)（当轮 delta 口径）');
  assert(stats.tpsOf({ decodeTokens: 100, decodeMs: 0 }) === null, 'decodeMs 0 → TPS null');
  assert(stats.tpsOf(null) === null, 'sessionStats null → TPS null');

  // totalTokensOf：四桶 delta 之和
  assert(stats.totalTokensOf(delta.tokenUsage) === 240, '当轮总 token = 100+100+20+20=240');

  // 一致性：投影 delta 四桶和 = frames.usageTokensOf 的同形累加（交叉验证 A-1）
  // （两者同公式：都是四桶求和；此处用同一份 delta 验证 totalTokensOf 与手算一致）
  const manual = delta.tokenUsage.uncachedInputTokens + delta.tokenUsage.outputTokens + delta.tokenUsage.cacheReadTokens + delta.tokenUsage.cacheWriteTokens;
  assert(stats.totalTokensOf(delta.tokenUsage) === manual, 'totalTokensOf 与手算四桶和一致（交叉验证）');

  // readProjectionSnapshot：service 缺失 / snapshot 缺失 / session 缺失 → null（永不 throw）
  assert(stats.readProjectionSnapshot({ get: () => undefined }, { id: 'S' }) === null, 'sessionProjections 缺失 → null');
  assert(stats.readProjectionSnapshot({ get: (n, f) => ({}) }, { id: 'S' }) === null, 'snapshot 非函数 → null');
  assert(stats.readProjectionSnapshot({ get: (n, f) => ({ snapshot: () => null }) }, { id: 'S' }) === null, 'snapshot 返回 null → null');
  assert(stats.readProjectionSnapshot({ get: () => ({ snapshot: () => snap(tu(1, 2, 3, 4), {}) }) }, null) === null, 'session null → null');
  // 正常路径：返回 snapshot 原值
  const proj = { snapshot: () => ({ values: { tokenUsage: tu(1, 2, 3, 4), sessionStats: {} } }) };
  const got = stats.readProjectionSnapshot({ get: (n, f) => proj }, { id: 'S' });
  assert(got !== null && got.values.tokenUsage.uncachedInputTokens === 1, 'readProjectionSnapshot 正常读取');
  // get 抛异常 → null（不 throw）
  assert(stats.readProjectionSnapshot({ get: () => { throw new Error('boom'); } }, { id: 'S' }) === null, 'ctx.get 抛异常 → null');
}

// ---- 16b. M2 黑盒：apply() 经 sessionProjections 驱动当轮统计（deriveTurnStats → 帧）----
{
  // 脚本化投影 stub：turn/start 读到基线（累计 100），turn/end 前把累计推到 240，
  // 断言帧带当轮 delta 派生的 cacheHitRate/tps/tokens 与 note 统计文本。
  let cumulative = { uncachedInputTokens: 100, outputTokens: 50, cacheReadTokens: 20, cacheWriteTokens: 10, decodeTokens: 50, decodeMs: 5000 };
  const projections = {
    snapshot: () => ({
      values: {
        tokenUsage: { uncachedInputTokens: cumulative.uncachedInputTokens, outputTokens: cumulative.outputTokens, cacheReadTokens: cumulative.cacheReadTokens, cacheWriteTokens: cumulative.cacheWriteTokens },
        sessionStats: { decodeTokens: cumulative.decodeTokens, decodeMs: cumulative.decodeMs },
      },
    }),
  };
  const { ctx, disposer } = setup();
  ctx.provide('sessionProjections', projections);
  const { res, done } = openStream(ctx);
  await done;
  await putConfig(ctx, { language: 'zh' });
  const sess = { id: 'S1', header: {} };
  fireSessionEvent(ctx, { type: 'turn/start', session: sess });
  // turn/end 前推进累计：当轮 delta = uncachedInput +100 / output +100 / cacheRead +20 / cacheWrite +20 / decodeTokens +100 / decodeMs +7500
  cumulative = { uncachedInputTokens: 200, outputTokens: 150, cacheReadTokens: 40, cacheWriteTokens: 30, decodeTokens: 150, decodeMs: 12500 };
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: sess });
  await wait(60);
  const fs_ = sseFrames(res);
  assert(fs_.length >= 1, '带投影的 completed turn/end 产出帧');
  const f = fs_.find((x) => x.kind === 'done');
  assert(!!f, '找到 done 帧');
  if (f) {
    // 当轮 delta：uncachedInput 100 / output 100 / cacheRead 20 / cacheWrite 20 → 命中率 20/(100+20+20)=1/7；tokens=240
    assert(typeof f.cacheHitRate === 'number' && Math.abs(f.cacheHitRate - (20 / 140)) < 1e-9, '帧 cacheHitRate = 当轮 delta 命中率 20/140');
    assert(typeof f.tps === 'number' && Math.abs(f.tps - (100 / 7.5)) < 1e-9, '帧 tps = 当轮 delta 100/(7500/1000)');
    assert(f.tokens === 240, '帧 tokens = 当轮 delta 四桶和 240');
    assert(typeof f.note === 'string' && f.note.includes('缓存命中') && f.note.includes('tok/s'), 'note 含统计文本（缓存命中 + tok/s）');
  }
  disposer();
}

// ---- 16c. M2 黑盒：基线缺失 → 帧无统计字段（静默降级）----
{
  // 不提供 sessionProjections（或 snapshot 不可用）：turn/start 基线为 null → 帧无 cacheHitRate/tps
  const { ctx, disposer } = setup();
  const { res, done } = openStream(ctx);
  await done;
  const sess = { id: 'S2', header: {} };
  fireSessionEvent(ctx, { type: 'turn/start', session: sess });
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: sess });
  await wait(60);
  const fs_ = sseFrames(res);
  const f = fs_.find((x) => x.kind === 'done' && x.sessionId === 'S2');
  assert(!!f, '无投影时 completed turn/end 仍产出 done 帧');
  if (f) {
    assert(!('cacheHitRate' in f), '基线缺失 → 帧无 cacheHitRate');
    assert(!('tps' in f), '基线缺失 → 帧无 tps');
  }
  disposer();
}

// ---- 16e. v0.6.1 白盒：agents 元信息帧（subagentSessionIds 下发）----
{
  const a = frames.makeFrame({ kind: 'agents', subagentSessionIds: ['S1', 'S2'], note: '子代理登记' });
  assert(a.kind === 'agents', 'makeFrame 支持 agents kind');
  assert(a.severity === 'info', 'agents 帧 severity=info');
  assert(Array.isArray(a.subagentSessionIds) && a.subagentSessionIds.length === 2, 'agents 帧展开 subagentSessionIds');
  assert(!('subagentSessionIds' in frames.makeFrame({ kind: 'agents', note: '空' })), '空列表 → 不展开该字段');
  assert(!('subagentSessionIds' in frames.makeFrame({ kind: 'done', note: 'x' })), '非 agents 帧不带 subagentSessionIds');
  // agentTypeOf 必须能判普通 subagent（v0.6.1 的登记依据）
  assert(frames.agentTypeOf({ header: { origin: 'subagent' } }) === 'subagent', 'agentTypeOf 认 origin=subagent');
  assert(frames.agentTypeOf({ header: { delegationDepth: 1 } }) === 'subagent', 'agentTypeOf 认 delegationDepth=1');
  assert(frames.agentTypeOf({ header: { parentSession: 'P' } }) === 'subagent', 'agentTypeOf 认 parentSession');
  assert(frames.agentTypeOf({ header: {} }) === 'root', '无子代理标记 → root');
  // issue #42：/side 会话带 parentSession 但显式 origin='side'，不得误判为 subagent
  assert(frames.agentTypeOf({ origin: 'side', parentSession: 's-1' }) === 'root', '#42 { origin: side, parentSession } → root');
  assert(frames.agentTypeOf({ header: { origin: 'side', parentSession: 's-1' } }) === 'root', '#42 header { origin: side, parentSession } → root');
  assert(frames.agentTypeOf({ origin: 'subagent', parentSession: 's-1' }) === 'subagent', '#42 { origin: subagent, parentSession } → subagent');
  assert(frames.agentTypeOf({ delegationDepth: 1, origin: 'side' }) === 'subagent', '#42 { delegationDepth: 1, origin: side } → subagent');
  assert(frames.agentTypeOf({ parentSession: 's-1' }) === 'subagent', '#42 legacy { parentSession } → subagent');
  assert(frames.agentTypeOf({ origin: '', parentSession: 's-1' }) === 'subagent', '#42 空 origin 回退 parentSession → subagent');
  assert(frames.agentTypeOf({ parentSession: '' }) === 'root', '#42 空 parentSession → root');
}

// ---- 16d. M2.5 白盒：agent-start 帧捎带 childId（浏览器半据此过滤本地 done）----
{
  const wf = frames.makeFrame({ kind: 'workflow', subtype: 'agent-start', childId: 'CHILD-7', note: '启动 agent 采集员（第 1 个）' });
  assert(wf.childId === 'CHILD-7', 'makeFrame 展开 childId（浏览器半过滤本地 done 的判据）');
  assert(!('childId' in frames.makeFrame({ kind: 'workflow', note: 'x' })), '未传 childId → 帧不含该字段');
  assert(!('childId' in frames.makeFrame({ kind: 'done', note: 'x' })), '非 workflow 帧不带 childId');
}

// ---- 16f. v0.6.1 黑盒：普通 subagent 会话事件 → agents 帧下发 subagentSessionIds ----
{
  const { ctx, disposer } = setup();
  const { res, done } = openStream(ctx);
  await done;
  const fire = (session, type) => ctx.handlers.get('session/event')(session, { type, data: {} });
  // 子代理会话（header.origin=subagent）——普通委派，不经 workflow
  const child = { id: 'CHILD-A', header: { origin: 'subagent', delegationDepth: 1 } };
  fire(child, 'turn/start');
  await wait(60);
  const frames = sseFrames(res);
  const af = frames.find((x) => x.kind === 'agents');
  assert(!!af, 'subagent 会话事件产出 agents 元信息帧');
  assert(af && af.silent === true, 'agents 帧带 silent（不打扰用户）');
  assert(af && Array.isArray(af.subagentSessionIds) && af.subagentSessionIds.includes('CHILD-A'),
    `agents 帧捎带子代理 sessionId（实得：${JSON.stringify(af?.subagentSessionIds)}）`);
  // 第二个子代理 → 列表累积
  fire({ id: 'CHILD-B', header: { origin: 'subagent', delegationDepth: 1 } }, 'turn/start');
  await wait(60);
  const later = sseFrames(res).filter((x) => x.kind === 'agents').at(-1);
  assert(later && later.subagentSessionIds.length === 2,
    `agents 列表累积（实得 ${later?.subagentSessionIds?.length} 个）`);
  // 主会话不应触发
  const before = sseFrames(res).filter((x) => x.kind === 'agents').length;
  fire({ id: 'ROOT-X', header: {} }, 'turn/start');
  await wait(60);
  const after = sseFrames(res).filter((x) => x.kind === 'agents').length;
  assert(after === before, '主会话不产出 agents 帧（只登记子代理）');
  disposer();
}

// ---- 17. rate limit 常量 + host 默认 ----
{
  assert(hostMod.HOST_DEDUPE_MS === 3000, 'host 导出 HOST_DEDUPE_MS=3000');
}

// ---- 18. M2.5 白盒：makeFrame 展开 subtype/silent；workflow kind 与 note 片段 ----
{
  assert(frames.HOST_KINDS.has('workflow'), 'HOST_KINDS 含 workflow');
  const wf = frames.makeFrame({ kind: 'workflow', subtype: 'phase', silent: true, sessionId: 'R1', note: '进入阶段：准备' });
  assert(wf.subtype === 'phase', 'makeFrame 展开 subtype');
  assert(wf.silent === true, 'makeFrame 展开 silent');
  assert(wf.severity === 'info', 'workflow 帧 severity=info');
  const plain = frames.makeFrame({ kind: 'workflow', note: 'x' });
  assert(!('subtype' in plain), '未传 subtype → 帧不含该字段（不产 undefined 键）');
  assert(!('silent' in plain), '未传 silent → 帧不含该字段');
  const notSilent = frames.makeFrame({ kind: 'workflow', subtype: 'log', silent: false, note: 'x' });
  assert(!('silent' in notSilent), 'silent=false → 不展开（严格 === true）');
  // noteFor 只产片段：前缀统一由浏览器半加（两边都加会渲染成「工作流『工作流…』」）
  const seg = frames.noteFor('workflow', { detail: '进入阶段：数据准备' });
  assert(seg === '进入阶段：数据准备', 'noteFor(workflow) 产片段且无「工作流」前缀');
  assert(!seg.includes('工作流'), '片段内不含「工作流」前缀（防双前缀）');
  // 锁死风险 4g：不同 phase 的 dedupeKey 必须不同（否则 3000ms 窗内互相吞）
  const k1 = frames.dedupeKeyOf('workflow', 'R1', 'phase:数据准备');
  const k2 = frames.dedupeKeyOf('workflow', 'R1', 'phase:模型调用');
  assert(k1 !== k2, '两个不同 phase 的 dedupeKey 不相同（风险 4g 回归锁）');
  assert(k1 === 'workflow:R1:phase:数据准备', 'dedupeKey 形如 workflow:<runId>:phase:<title>');
  // agent 子类按 seq 区分
  assert(frames.dedupeKeyOf('workflow', 'C1', 'agent-start:1') !== frames.dedupeKeyOf('workflow', 'C1', 'agent-start:2'),
    '不同 seq 的 agent-start dedupeKey 不相同');
}

// ---- 22b. v0.6.1 白盒：{summary}/{kindLabel} + note 自动裁剪（webhook 排版）----
{
  const stats = { durationMs: 24000, tokens: 10505, cacheHitRate: 0.99, tps: 7.9 };
  const doneNote = frames.noteFor('done', { sessionTitle: '你好', ...stats });
  const done = { kind: 'done', sessionTitle: '你好', note: doneNote, ts: 1757245000000, ...stats };

  // {summary}：只含存在的项；无值 → 空串（供模板整行隐藏，不留残渣）
  assert(webhook.renderTemplate('{summary}', done) === '24s · 10505 tokens · 缓存命中 99% · 7.9 tok/s',
    `{summary} 汇总四项统计（实得 ${webhook.renderTemplate('{summary}', done)}）`);
  assert(webhook.renderTemplate('{summary}', { kind: 'error', ts: 1 }) === '',
    '{summary} 无统计时为空串（可整行隐藏）');
  // {kindLabel}：kind 的中文；未知 kind 原样输出
  assert(webhook.renderTemplate('{kindLabel}', done) === '完成', '{kindLabel} 输出中文');
  assert(webhook.renderTemplate('{kindLabel}', { kind: 'workflow', ts: 1 }) === '工作流进展', '{kindLabel} workflow → 工作流进展');
  assert(webhook.renderTemplate('{kindLabel}', { kind: 'zzz', ts: 1 }) === 'zzz', '{kindLabel} 未知 kind 原样输出（不静默丢）');

  // note 自动裁剪：模板含 {title} → 去掉 note 里的「会话名」；含 {summary} → 去掉统计括号
  const TPL = '### {title}\n\n**{kindLabel}**\n\n{note}\n\n> {summary}\n> {time}';
  const out = webhook.renderTemplate(TPL, done);
  assert(!out.includes('「你好」') || (out.match(/你好/g) ?? []).length === 1,
    '含 {title} 时 note 内的会话名被裁剪（不重复）');
  assert(!/任务完成：/.test(out), '裁剪后不留悬空冒号（「任务完成：」）');
  assert((out.match(/10505/g) ?? []).length === 1, '统计只出现一次（note 与 {summary} 不重复）');
  // 无统计的帧：{summary} 为空 → 该引用行必须整行消失（不留裸 "> "）
  const bare = { kind: 'error', sessionTitle: 'S', note: '出错 Conn error.', ts: 1 };
  const bareOut = webhook.renderTemplate(TPL, bare);
  assert(!bareOut.includes('\n> \n') && !/^\s*>\s*$/m.test(bareOut),
    '无统计时不留空引用行「> 」');
  assert(!bareOut.split('\n').some((l) => /^\s*>\s*$/.test(l)),
    '逐行检查：没有任何行只剩「> 」');
  const bareYear = `${new Date(bare.ts).getFullYear()}-`;
  assert(bareOut.includes(`> ${bareYear}`) && bareOut.includes('{time}') === false,
    '{summary} 空时引用块仍保留 {time} 那行（有内容的引用不被误删）');

  // 裁剪规则只看「模板有没有排对应信息」，与 token 新旧无关：
  //   · 含 {title} → note 去会话名（首行已列）
  //   · 含 {summary}/{duration}/{tokens}/{cache}/{tps} → note 去统计括号
  // 故旧默认模板（`{title} · {kind}\n{note}\n时间：{time}`）含 {title}，
  // 会话名会被裁掉 —— 这是**有意的去重**，统计则必须保留（模板没排统计）。
  const legacy = webhook.renderTemplate('{title} · {kind}\n{note}\n时间：{time}', done);
  assert(!legacy.includes('「你好」'), '旧模板含 {title} → note 的会话名同样被裁（去重一致）');
  assert(legacy.includes('10505'), '旧模板未排统计 → note 保留统计括号（向后兼容）');
  // 不含 {title} 的模板：会话名保留（旧行为）
  assert(webhook.renderTemplate('{note}', done) === doneNote,
    '裸 {note} 与帧 note 完全一致（无 {title} → 不裁会话名）');
  assert(webhook.renderTemplate('{kind}\n{note}', done).includes('「你好」'),
    '模板无 {title} 时 note 保留会话名（向后兼容）');
}

// ---- 22c. v0.6.2 白盒：模板预设（简洁 / 详细 / 自定义起手式）+ 空壳行清理 ----
{
  const stats = { durationMs: 240000, tokens: 10505, cacheHitRate: 0.99, tps: 7.9 };
  const doneNote = frames.noteFor('done', { sessionTitle: '你好', ...stats });
  // sessionId 必须给：真实帧都带（如 session-e3a1c519-…），不给会让 {sessionId} 渲染成空，
  // 起手式里那条「含 sessionId」的断言就失去意义。
  const done = { kind: 'done', sessionId: 'session-abc123', sessionTitle: '你好', note: doneNote, ts: 1757245000000, ...stats };
  const bare = { kind: 'error', sessionId: 'session-xyz789', sessionTitle: '上传插件', note: '出错 Connection error.', ts: 1 };

  const vm2 = await import('node:vm');
  const clientSrc2 = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  let mod2 = null;
  const sb2 = { console, setTimeout, clearTimeout, Date, Math, JSON, Object, Array, String, Number, Boolean, RegExp, Error, Promise, Map, Set, Symbol };
  sb2.window = sb2; sb2.globalThis = sb2; sb2.window.__ModuleLoader__ = { load: (o) => { mod2 = o; } };
  vm2.runInContext(clientSrc2, vm2.createContext(sb2));
  const { concise: CONCISE, detail: DETAIL, seed: CUSTOM_SEED } = mod2.factory(() => { throw new Error('unexpected require'); })._internals.PRESET_TEMPLATES;
  assert(CONCISE && DETAIL && CUSTOM_SEED, '三个预设常量都能从 client.js _internals.PRESET_TEMPLATES 读取到真实值');

  // 钉钉换行铁律（官方 FAQ 原文）：「换行格式： \n 重要 \n前后两个空格」——
  // 单 \n 会被折叠成空格，**行尾必须有两个空格**才是硬换行。
  // 真机三轮实测：裸行不行、`> ` 引用块逐行也不行（看着像两行其实是自动换行）。
  // renderTemplate 会自动补齐硬换行，故这里对**渲染结果**做断言。
  const missingHardBreak = (out) => {
    const lines = out.split('\n');
    let n = 0;
    for (let i = 0; i + 1 < lines.length; i++) {
      if (lines[i].trim() !== '' && lines[i + 1].trim() !== '' && !/ {2}$/.test(lines[i])) n++;
    }
    return n;
  };
  for (const [name, tpl] of [['简洁', CONCISE], ['详细', DETAIL], ['自定义起手式', CUSTOM_SEED]]) {
    const out = webhook.renderTemplate(tpl, done);
    assert(missingHardBreak(out) === 0,
      `${name}：渲染结果里每个相邻行都有硬换行（行尾两空格），不会被钉钉折叠`);
  }
  // 反向自检：把硬换行去掉，必须被判为缺失 —— 证明上面那条断言真能抓
  assert(missingHardBreak(webhook.renderTemplate(CONCISE, done).split('\n')
    .map((l) => l.replace(/ +$/, '')).join('\n')) > 0,
    '门禁非空：去掉行尾两空格后必须被判为缺少硬换行');
  // 后向兼容：用户配置里存的**旧模板**也必须被渲染层修好（否则得先打开设置页才生效）
  for (const [desc, oldTpl] of [
    ['裸行详细', '### {title}\n\n**{note}**\n\n---\n\n⏱ {duration}\n🔢 {tokens}\n💾 {cache}\n⚡ {tps}\n🕐 {time}'],
    ['引用块详细', '### {title}\n\n**{note}**\n\n---\n\n> ⏱ {duration}\n> 🔢 {tokens}\n> 💾 {cache}\n> ⚡ {tps}\n> 🕐 {time}'],
  ]) {
    assert(missingHardBreak(webhook.renderTemplate(oldTpl, done)) === 0,
      `后向兼容：旧模板（${desc}）也被补上硬换行（无需先打开设置页升级）`);
  }

  // 简洁预设：标题 + note 结论 + 统计摘要 + 时间
  // v0.6.2 修正：**不含 {kindLabel}** —— note 已是「任务完成」这类结论，
  // 再叠一行「完成」在钉钉里显示成两行重复（真机截图确认）。
  const c1 = webhook.renderTemplate(CONCISE, done);
  assert(c1.includes('### 你好') && c1.includes('**任务完成**'), '简洁预设：标题 + note 结论行');
  assert(!c1.includes('**完成**'), '简洁预设：不排 {kindLabel}（否则与 note 重复成两行「完成/任务完成」）');
  assert(/4m · 10505 tokens · 缓存命中 99% · 7\.9 tok\/s {2}\n/.test(c1),
    '简洁预设：统计摘要独立成行（带硬换行）');
  assert(!c1.includes('「你好」') && (c1.match(/10505/g) ?? []).length === 1, '简洁预设：无重复（会话名/统计各一次）');
  // 回归：直接对排了 kindLabel 的旧写法，确认它确实会产生「完成 + 任务完成」两处
  const CONCISE_OLD = '### {title}\n\n**{kindLabel}**\n\n{note}\n\n{summary}\n{time}';
  const cOld = webhook.renderTemplate(CONCISE_OLD, done);
  assert(cOld.includes('**完成**') && cOld.includes('任务完成'),
    '回归：旧简洁写法确实渲染出两处「完成」（故 v0.6.2 移除 kindLabel）');

  // 详细预设：统计逐项成行 + 分隔线；note 不与 kindLabel 重复
  const d1 = webhook.renderTemplate(DETAIL, done);
  assert(d1.includes('**任务完成**'), '详细预设：note 加粗为结论行（不带 kindLabel，避免重复）');
  assert(/^⏱ 4m {2}$/m.test(d1) && /^🔢 10505 {2}$/m.test(d1), '详细预设：耗时/tokens 各自独立成行');
  assert(/^💾 99% {2}$/m.test(d1) && /^⚡ 7\.9 tok\/s {2}$/m.test(d1), '详细预设：缓存/速度各自独立成行');
  assert(d1.includes('\n---\n'), '详细预设：分隔线保留（markdown 有效内容）');

  // 无统计时：空壳行（只剩图标的行）被清，但分隔线与分段空行保留
  const d2 = webhook.renderTemplate(DETAIL, bare);
  assert(!d2.split('\n').some((l) => /^\s*[⏱🔢💾⚡]\s*$/u.test(l)),
    '无统计：只剩图标的空壳行被清理');
  assert(d2.includes('\n---\n'), '无统计：分隔线仍在');
  assert(d2.includes('\n\n'), '无统计：分段空行保留（不整行 trim）');
  assert(!/\n{3,}/.test(d2), '无统计：连续空行被折叠成单个（载荷规范化）');
  const bareYear = `${new Date(bare.ts).getFullYear()}-`;
  assert(d2.includes(`🕐 ${bareYear}`), '无统计：{time} 那行保留（有内容的行不被误删）');

  // 自定义起手式：变量比两个预设都多，且与详细**结构不同**
  const s1 = webhook.renderTemplate(CUSTOM_SEED, done);
  assert(s1.includes('类型 done · 完成'), '自定义起手式：含 {kind} · {kindLabel}');
  assert(s1.includes('会话 你好（session-abc123）'), '自定义起手式：含 {sessionTitle} + {sessionId}');
  assert(s1 !== d1 && s1 !== webhook.renderTemplate(CONCISE, done),
    '自定义起手式渲染结果与两个预设都不同（否则用户切过去看不出区别）');

  // 简洁预设无统计：{summary} 整段消失且不留连续空行
  const c2 = webhook.renderTemplate(CONCISE, bare);
  assert(c2.includes(bareYear), '简洁预设无统计：{time} 段保留');
  assert(!/\n{3,}/.test(c2), '简洁预设无统计：无连续空行残留');

  // ---- 旧预设原文的识别与自动升级（直接调用真实 _internals）----
  const P = mod2.factory(() => { throw new Error('unexpected require'); })._internals;
  assert(P && typeof P.presetKindOf === 'function' && typeof P.migrateTemplate === 'function',
    '从 client.js _internals 读取真实模板归一化与判定函数');

  // 归一化归类：只有换行/引用前缀写法变过的历史版本，无需逐条列举就能认出来
  const historical = [
    ['### {title}\n\n**{kindLabel}**\n\n{note}\n\n> {summary}\n> {time}', 'concise', 'v0.6.2 初版简洁（带 kindLabel）'],
    ['### {title}\n\n**{note}**\n\n> {summary}\n> {time}', 'concise', '引用块版简洁'],
    ['### {title}\n\n**{note}**\n\n{summary}\n\n{time}', 'concise', '空行分隔版简洁'],
    ['### {title}\n\n**{note}**\n\n---\n\n> ⏱ {duration}\n> 🔢 {tokens}\n> 💾 {cache}\n> ⚡ {tps}\n> 🕐 {time}', 'detail', '引用块版详细'],
    ['### {title}\n\n**{note}**\n\n---\n\n⏱ {duration}\n\n🔢 {tokens}\n\n💾 {cache}\n\n⚡ {tps}\n\n🕐 {time}', 'detail', '空行分隔版详细'],
  ];
  for (const [old, kind, desc] of historical) {
    assert(P.presetKindOf(old) === kind, `${desc} 被归到 ${kind}（不误判成 custom）`);
    const up = P.migrateTemplate(old);
    assert(up === P.templateOfPreset(kind), `${desc} 被升级为当前 ${kind} 原文`);
    assert(P.presetKindOf(up) === kind, `${desc} 升级后仍判同档（幂等，不反复回写）`);
  }
  // 内容本身变过的历史起手式：归一化认不出，靠显式表兜住
  for (const oldSeed of [
    '### {title}\n\n{note}\n\n会话 {sessionTitle}（{sessionId}）\n类型 {kind} / {kindLabel}\n耗时 {duration} · {tokens} tokens · 缓存 {cache} · {tps}\n时间 {time}',
    '### {title}\n\n**{note}**\n\n> 会话 {sessionTitle}\n> 会话 ID {sessionId}\n> 类型 {kind} · {kindLabel}\n> 耗时 {duration} · {tokens} tokens\n> 缓存 {cache} · {tps}\n> 时间 {time}',
  ]) {
    assert(P.presetKindOf(oldSeed) === 'seed', '历史自定义起手式被识别为 seed（非 custom）');
    assert(P.migrateTemplate(oldSeed) === CUSTOM_SEED, '历史起手式升级为当前起手式');
  }
  // 用户自己写的内容**绝不**能被改写
  for (const mine of ['{note}', '### {title}\n我自己写的', '随便一段文字', '']) {
    assert(P.migrateTemplate(mine) === mine, `用户自定义模板原样保留：${JSON.stringify(mine)}`);
  }
  // hasLegacyTemplate：只有旧预设才触发回写
  assert(P.hasLegacyTemplate([{ template: '### {title}\n\n**{note}**\n\n> {summary}\n> {time}' }]) === true,
    '旧预设原文 → 判定需要回写');
  assert(P.hasLegacyTemplate([{ template: CUSTOM_SEED }]) === false, '当前起手式 → 无需回写');
  assert(P.hasLegacyTemplate([{ template: '我自己写的' }]) === false, '用户自定义 → 无需回写（不会被动改）');
  assert(P.hasLegacyTemplate([{ template: '' }]) === false, '空模板 → 无需回写');

  assert(/template: migrateTemplate\(/.test(clientSrc2), 'draftRows/mergeConfig 里对 template 做迁移');
  assert(/if \(!server\?\.configLoadError && hasLegacyTemplate\(server\?\.webhooks\)\)[\s\S]{0,200}?scheduleSave\(\);/.test(clientSrc2),
    '初载检测到旧预设（原始 server.webhooks）→ 回写一次（#140）');
  // ⚠️ 必须**行首锚定**：新写法 `template: migrateTemplate((w && …))` 里仍含旧片段，
  //    不加锚点的负向断言会永远匹配（写成 !re.test(...) 就成了假通过）。
  assert(!/[\n\r]\s*template: \(w && typeof w\.template/.test(clientSrc2),
    'template: 后面必须是 migrateTemplate（不再原样透传旧 template）');
}

// ---- 23. v0.6.1 白盒：{time} 必须是**本地**时间（曾用 toISOString → UTC，差一个时区）----
{
  // 用户实测：钉钉收到「时间：2026-10-07T13:01:33.217Z」，实际本地时间是 21:01（东八区差 8h）
  const ts = Date.parse('2026-10-07T13:01:33.217Z');
  const f = { ts, sessionTitle: '你好', note: 'n', durationMs: 112000 };
  const local = webhook.renderTemplate('{time}', f);
  const iso = webhook.renderTemplate('{isoTime}', f);
  const d = new Date(ts);
  const pad2 = (n) => String(n).padStart(2, '0');
  const expectedDate = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const expectedLocal = `${expectedDate} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  assert(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(local), `{time} 为「YYYY-MM-DD HH:mm:ss」本地格式（实得 ${local}）`);
  assert(local === expectedLocal, `{time} 反映本地时间 ${expectedLocal}（实得 ${local}）`);
  assert(iso === '2026-10-07T13:01:33.217Z', `{isoTime} 保留 UTC（实得 ${iso}）`);
  assert(local.slice(0, 10) === expectedDate, '{time} 的日期部分为本地日期');
  assert(!local.includes('T') && !local.includes('Z'), '{time} 不含 ISO 的 T/Z 标记（那会让读者以为是 UTC）');
  const both = webhook.renderTemplate('{time} | {isoTime}', f);
  assert(both === `${expectedLocal} | 2026-10-07T13:01:33.217Z`, `{time} 与 {isoTime} 可并存（实得 ${both}）`);
  assert(webhook.renderTemplate('{time}', {}).length === 19, '{time} 缺 ts 时也输出完整本地时间戳');
}

// ---- 19. M2.5 白盒：renderTemplate 的 {cache}/{tps} 两 token ----
{
  const rich = { sessionTitle: 'S', cacheHitRate: 0.142, tps: 13.33, tokens: 240, durationMs: 12345 };
  assert(webhook.renderTemplate('c={cache}', rich) === 'c=14%', '{cache} 渲染为百分数取整（0.142 → 14%）');
  assert(webhook.renderTemplate('t={tps}', rich) === 't=13.3 tok/s', '{tps} 渲染为 1 位小数 tok/s');
  assert(webhook.renderTemplate('c={cache}', { cacheHitRate: 0 }) === 'c=0%', '{cache} 值 0 正常渲染（非空串）');
  const bare = webhook.renderTemplate('c={cache} t={tps}', { sessionTitle: 'S' });
  assert(bare === 'c= t=', '帧无 cacheHitRate/tps → 两 token 空串（不出现 undefined/NaN）');
}

// ---- 20. M2.5 黑盒：workflow 事件 → 帧（订阅门 + 归一 + dedupeKey）----
{
  const { ctx, disposer } = setup({ config: { workflowEvents: true } });
  const { res, done } = openStream(ctx);
  await done;
  const info = { id: 'RUN-1', meta: { name: '每日巡检' } };
  const fireWorkflow = (name, a, b) => {
    const h = ctx.handlers.get(name);
    assert(typeof h === 'function', `已订阅 ${name}`);
    if (typeof h === 'function') h(a, b);
  };
  fireWorkflow('workflow/phase', info, '数据准备');
  await wait(60);
  let frames = sseFrames(res);
  let f = frames.find((x) => x.kind === 'workflow');
  assert(!!f, 'workflow/phase 产出 workflow 帧');
  if (f) {
    assert(f.subtype === 'phase', '帧 subtype=phase');
    assert(f.sessionTitle === '每日巡检', '帧 sessionTitle=meta.name（工作流名，非裸 id）');
    assert(f.sessionId === 'RUN-1', 'phase 帧 sessionId=WorkflowRunId');
    assert(typeof f.note === 'string' && f.note.includes('数据准备'), 'note 含阶段标题');
    assert(!f.note.includes('工作流'), 'host note 不含「工作流」前缀（前缀由浏览器半加）');
    assert(f.dedupeKey === 'workflow:RUN-1:phase:数据准备', 'phase 帧 dedupeKey 带阶段标识');
    assert(!('silent' in f), 'phase 帧非 silent（会正常通知）');
  }
  // 不同阶段 → dedupeKey 不同，且 3000ms 内不被吞（锁 4g）
  fireWorkflow('workflow/phase', info, '模型调用');
  await wait(60);
  frames = sseFrames(res);
  const phases = frames.filter((x) => x.kind === 'workflow' && x.subtype === 'phase');
  assert(phases.length === 2, '两个不同 phase 帧都产出（未被 3000ms dedupe 吞掉）');
  const keys = new Set(phases.map((x) => x.dedupeKey));
  assert(keys.size === 2, '两个 phase 帧 dedupeKey 互不相同');
  // agent 事件：sessionId 取 childId（真实 SessionId）
  fireWorkflow('workflow/agent-start', info, { seq: 1, label: '采集员', childId: 'CHILD-9' });
  await wait(60);
  frames = sseFrames(res);
  const ag = frames.find((x) => x.kind === 'workflow' && x.subtype === 'agent-start');
  assert(!!ag, 'workflow/agent-start 产出帧');
  if (ag) {
    assert(ag.sessionId === 'CHILD-9', 'agent 帧 sessionId=childId（真实会话归属）');
    assert(ag.dedupeKey === 'workflow:CHILD-9:agent-start:1', 'agent-start dedupeKey 用 seq');
  }
  fireWorkflow('workflow/agent-end', info, { seq: 1, label: '采集员', childId: 'CHILD-9', outcome: 'completed' });
  await wait(60);
  frames = sseFrames(res);
  const ae = frames.find((x) => x.kind === 'workflow' && x.subtype === 'agent-end');
  assert(!!ae, 'workflow/agent-end 产出帧');
  if (ae) assert(ae.note.includes('completed'), 'agent-end note 含 outcome');
  disposer();
}

// ---- 21. M2.5 黑盒：默认关 → 不订阅；回调门可即时关；silent 帧不外发 webhook ----
{
  // 21a. 默认配置（workflowEvents=false）→ 根本不订阅
  const a = setup();
  assert(!a.ctx.handlers.has('workflow/phase'), '默认关 → 不订阅 workflow/phase（零开销）');
  assert(!a.ctx.handlers.has('workflow/agent-start'), '默认关 → 不订阅 workflow/agent-start');
  assert(!a.ctx.handlers.has('workflow/log'), '默认关 → 不订阅 workflow/log');
  a.disposer();

  // 21a-2. 缺陷回归：workflowLog 必须**独立**订阅（不嵌在 workflowEvents 门内）。
  // 嵌套时「只勾工作流日志、没勾工作流提醒」会静默无效果、零提示 —— 设置页两个
  // checkbox 视觉独立，用户无从得知存在依赖。
  const a2 = setup({ config: { workflowEvents: false, workflowLog: true } });
  assert(!a2.ctx.handlers.has('workflow/phase'), '只开 workflowLog → 不订阅 phase（符合预期）');
  assert(a2.ctx.handlers.has('workflow/log'),
    '只开 workflowLog → **仍订阅** log（两开关独立，无隐藏依赖）');
  a2.disposer();

  // 21b. 开启后运行时改配置（回调门）→ 即时生效：事件被 handler 开头 return，不产帧
  const b = setup({ config: { workflowEvents: true } });
  assert(b.ctx.handlers.has('workflow/phase'), '开启 → 已订阅 workflow/phase');
  const { res: bRes, done: bDone } = openStream(b.ctx);
  await bDone;
  b.ctx.handlers.get('workflow/phase')({ id: 'RUN-2', meta: { name: '开启时的阶段' } }, '开启时');
  await wait(60);
  assert(sseFrames(bRes).some((x) => x.kind === 'workflow'), '开启时 phase 帧正常产出');
  await putConfig(b.ctx, { workflowEvents: false });
  b.ctx.handlers.get('workflow/phase')({ id: 'RUN-2', meta: { name: 'W' } }, '关闭后的阶段');
  await wait(60);
  assert(!sseFrames(bRes).some((x) => x.note && x.note.includes('关闭后的阶段')),
    '回调门：运行中关闭后事件即时被丢弃（不产新帧）');
  b.disposer();

  // 21c. workflowLog 开启 → log 帧带 silent，且 webhook 零次 send
  const c = setup({ config: { workflowEvents: true, workflowLog: true } });
  assert(c.ctx.handlers.has('workflow/log'), 'workflowLog 开启 → 已订阅 workflow/log');
  await putConfig(c.ctx, { webhooks: [{ name: 'w', channel: 'generic', url: 'https://workflow.invalid/x', enabled: true, events: [] }] });
  const { res: cRes, done: cDone } = openStream(c.ctx);
  await cDone;
  c.ctx.handlers.get('workflow/log')({ id: 'RUN-3', meta: { name: 'W' } }, '旁白一行');
  await wait(60);
  const cFrames = sseFrames(cRes);
  const lf = cFrames.find((x) => x.kind === 'workflow' && x.subtype === 'log');
  assert(!!lf, 'workflowLog 开启 → 产出 log 帧');
  if (lf) {
    assert(lf.silent === true, 'log 帧带 silent=true（不弹通知）');
    assert(lf.dedupeKey === 'workflow:RUN-3:log', 'log 帧 dedupeKey 固定 :log');
  }
  assert(c.fetchStub.calls.length === 0, 'silent 帧不外发 webhook（零次 send）');
  // ⚠️ 正向对照：只断言「silent → 零次」的话，emitWebhooks 整体坏掉这条测试照样绿。
  //    故必须再断言「非 silent 帧 → 至少发一次」，两条合起来才锁住「只挡 silent」。
  c.ctx.handlers.get('workflow/phase')({ id: 'RUN-3', meta: { name: 'W' } }, '普通阶段');
  await wait(80);
  assert(c.fetchStub.calls.length >= 1,
    `非 silent 的 workflow 帧正常外发 webhook（发 ${c.fetchStub.calls.length} 次）`);
  c.disposer();
}

// ---- 22. M2.5：workflowEvents/workflowLog 可持久化（默认 false，可 PUT 开启）----
{
  const { ctx, disposer } = setup();
  const dflt = (await getConfig(ctx)).res;
  const dfltBody = JSON.parse(dflt.body);
  assert(dfltBody.workflowEvents === false, 'workflowEvents 默认 false');
  assert(dfltBody.workflowLog === false, 'workflowLog 默认 false');
  await putConfig(ctx, { workflowEvents: true, workflowLog: true });
  const got = JSON.parse((await getConfig(ctx)).res.body);
  assert(got.workflowEvents === true, 'workflowEvents 可持久化');
  assert(got.workflowLog === true, 'workflowLog 可持久化');
  disposer();
}

// ---- 24. 测试自身门禁：禁止「静默跳过」把破坏伪装成全绿（v0.6.2）----
// 反向验证时踩过：破坏 settings-view 的条件守卫后，因删得不彻底留下悬空 ': null,'
// → client.js 语法错误 → 测试在 vm 编译阶段就抛 → 只看到一个不指向真因的 SyntaxError。
// 加上「skip 分支必须硬失败」后，任何加载失败都会显式报出成因，不再靠退出码猜。
{
  const smokeSrc = fs.readFileSync(new URL('./smoke.mjs', import.meta.url), 'utf8');
  // 一律用「切片 + includes」而非 {0,N} 字符窗口：窗口宽度会随提示文案改动而失效，
  // 静默变成假失败（本段开发中已实测 700 不够、需 727）。
  const compileGuard = smokeSrc.slice(smokeSrc.indexOf('try {'), smokeSrc.indexOf('const bundle = captured.factory'));
  assert(compileGuard.includes('instanceof SyntaxError'),
    'smoke 捕获 client.js 的 SyntaxError 并给出成因提示（而非裸抛栈）');
  assert(compileGuard.includes('FAIL: lib/client.js 解析失败'),
    'SyntaxError 分支打印「client.js 解析失败」而不是让测试静默中断');
  // 不用 {0,N} 窗口距离匹配 —— 提示文案一改就会假失败（本段已踩过一次 700 vs 727）。
  // 改为「取 m1Ready 分支到 else 之间的切片」，距离由代码结构而非字数决定。
  // 注意 indexOf 必须带起点参数：文件前部还有别的 '} else {'，不带会切错区间。
  const readyIdx = smokeSrc.indexOf('if (!m1Ready) {');
  const skipBranch = smokeSrc.slice(readyIdx, smokeSrc.indexOf('} else {', readyIdx));
  assert(skipBranch.includes('m1Failed++') && skipBranch.includes('hasImpl'),
    'm1Ready 为假且源码已含实现时硬失败（M1 组不再静默 skip）');
  assert(/hasImpl \? '含（→ 是加载失败）'/.test(smokeSrc),
    '门禁区分「加载失败」与「尚未实现」两种豁免，避免误伤早期版本');
}

// Windows 窗口恢复：固定协议、独立平台分支、失败回传；测试不启动应用。
{
  const launches = []; let unrefCalls = 0;
  const launch = (...args) => {
    launches.push(args); const child = new EventEmitter(); child.unref = () => { unrefCalls++; };
    queueMicrotask(() => child.emit('spawn')); return child;
  };
  assert(await restoreWindowsDesktop({ platform: 'darwin', launch }) === false && launches.length === 0, 'macOS 不启动 Windows 恢复入口');
  const restoreRequest = restoreWindowsDesktop({ platform: 'win32', launch, systemRoot: 'C:\\Windows' });
  assert(unrefCalls === 0, '收到 spawn 之前不提前释放子进程引用');
  assert(await restoreRequest === true, 'Windows 恢复请求可提交');
  assert(unrefCalls === 1, '成功 spawn 后释放子进程引用，避免阻止宿主退出');
  assert(launches[0][0] === 'C:\\Windows\\explorer.exe' && launches[0][1].length === 1 && launches[0][1][0] === 'dsh://open' && launches[0][2].shell === false && launches[0][2].windowsHide === true,
    '窗口恢复只启动固定 DSH 协议，无 shell 或用户命令');
  let launchFailed = false;
  try { await restoreWindowsDesktop({ platform: 'win32', launch: () => {
    const child = new EventEmitter(); child.unref = () => { unrefCalls++; };
    queueMicrotask(() => child.emit('error', new Error('launch failed'))); return child;
  } }); } catch { launchFailed = true; }
  assert(launchFailed, 'Windows 启动失败不会冒充恢复成功');
  assert(unrefCalls === 1, '启动失败路径不调用 unref');

  const ctx = makeStubCtx(); let requests = 0; let throwFocus = false;
  const cfg = { enabled: true, autoFocus: true };
  const ds = routes.registerRoutes({ webServer: ctx.webServer, store: { getConfig: () => cfg }, bus: { subscribe: () => () => {} },
    restoreDesktop: async () => { requests++; if (throwFocus) throw Error('launch failed'); return true; } });
  const focus = async (extra = {}) => {
    const c = callApi(ctx, '/pharos/api/desktop-focus', { method: 'POST', headers: { 'content-type': 'application/json', 'x-pharos-desktop': '1' }, body: {}, ...extra });
    await c.done; return c.res;
  };
  assert((await focus()).state.status === 200 && requests === 1, '桌面代理无 Origin 时可请求恢复');
  assert((await focus({ remoteAddress: '10.0.0.1' })).state.status === 403 && requests === 1, '非本机请求不能恢复窗口');
  assert((await focus({ headers: { 'content-type': 'application/json' } })).state.status === 403, '缺桌面自定义头拒绝');
  assert((await focus({ headers: { 'content-type': 'application/json', 'x-pharos-desktop': '1', origin: 'https://evil.example' } })).state.status === 403, '跨站 Origin 拒绝');
  assert((await focus({ method: 'GET' })).state.status === 405, '窗口恢复只接受 POST');
  assert((await focus({ headers: { 'content-type': 'text/plain', 'x-pharos-desktop': '1' } })).state.status === 400, '窗口恢复不接受简单表单类型');
  cfg.autoFocus = false;
  assert(JSON.parse((await focus()).body).requested === false && requests === 1, '关闭自动聚焦后宿主不启动协议');
  cfg.autoFocus = true; cfg.enabled = false;
  assert(JSON.parse((await focus()).body).requested === false && requests === 1, '关闭提醒后宿主不启动协议');
  cfg.enabled = true; throwFocus = true;
  assert((await focus()).state.status === 500, '协议启动异常回传失败状态');
  ds();
}

// Native workflow history cleanup: scoped identifiers, fixed program and bounded child lifetime.
{
  const tag = 'pharos-wf-abc-def-0';
  assert(validWorkflowTags([tag]) && !validWorkflowTags([]) && !validWorkflowTags(Array(129).fill(tag)), '历史清理只接受非空、最多 128 个工作流 ID');
  assert(['pharos-wf-0', 'session-123', 'x;Start-Process calc', 'pharos-wf-' + 'a'.repeat(50) + '-b-0'].every(x => !validWorkflowTags([x])),
    '历史清理拒绝旧共享 ID、会话 ID、命令字符和超长标识');
  const launches = []; let payload, killed = 0;
  const fakeLaunch = (...args) => {
    launches.push(args);
    const child = new EventEmitter(); child.stdin = new EventEmitter();
    child.stdin.end = data => { payload = data; queueMicrotask(() => child.emit('close', 0)); };
    child.kill = () => { killed++; }; return child;
  };
  assert(await removeWindowsWorkflowHistory([tag], {platform:'darwin',launch:fakeLaunch}) === false && !launches.length,
    '其他平台不启动原生历史清理');
  assert(await removeWindowsWorkflowHistory([tag,tag], {platform:'win32',launch:fakeLaunch,systemRoot:'C:\\Windows'}) === true,
    '原生历史清理等待子进程成功结束');
  const [program,args,options] = launches[0];
  const script = Buffer.from(args.at(-1),'base64').toString('utf16le');
  assert(program === 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' && options.shell === false && options.windowsHide === true,
    '清理使用固定系统程序、无 shell、隐藏窗口');
  assert(JSON.parse(payload).length===1 && !script.includes(tag) && script.includes("'Notifications', 'electron.app.DeepSeek Harness'") && !script.includes('.Clear('),
    '清理标识去重后经 stdin 传递，脚本固定应用和分组，不清空其他通知');
  assert(script.includes('$nativeTags -ccontains $toast.Tag'), '历史清理后读回检查，不把成功退出当成删除成功');
  if (process.platform === 'win32') {
    const parser = script.slice(0, script.indexOf('$history =')) + '\nConvertTo-Json -InputObject $nativeTags -Compress';
    const secondTag='pharos-wf-abc-def-1';
    const result=spawnSync(program,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(parser,'utf16le').toString('base64')],
      {input:JSON.stringify([tag,secondTag]),encoding:'utf8',shell:false,windowsHide:true,timeout:20000});
    assert(result.status===0 && JSON.parse(result.stdout).join(',')===[tag,secondTag].map(x=>'n#dsh-app://app#'+x).join(','),
      `真实 Windows PowerShell 能逐条解析多 tag，防止 ConvertFrom-Json 嵌套数组导致假成功（status=${result.status}, err=${result.error?.code || 'none'}）`);
  }
  let error;
  try { await removeWindowsWorkflowHistory([tag], {platform:'win32',launch:() => {
    const c = new EventEmitter();c.stdin=new EventEmitter();c.stdin.end=()=>queueMicrotask(()=>c.emit('close',1));c.kill=()=>{};return c;
  }}); } catch(e) {error=e;}
  assert(error?.message==='workflow history cleanup failed', '原生清理失败不冒充成功');
  error=null;
  try { await removeWindowsWorkflowHistory([tag], {platform:'win32',timeoutMs:20,launch:() => {
    const c = new EventEmitter();c.stdin=new EventEmitter();c.stdin.end=()=>{};c.kill=()=>{killed++;};return c;
  }}); } catch(e) {error=e;}
  assert(error?.message==='workflow history cleanup timed out' && killed===1, '超时终止自身清理子进程并回传失败');
  error=null;
  try {await removeWindowsWorkflowHistory(['bad'], {platform:'win32',launch:fakeLaunch});}catch(e){error=e;}
  assert(!!error && launches.length===1, '非法标识不会启动系统程序');

  const ctx=makeStubCtx();const calls=[];let fail=false;
  const dispose=routes.registerRoutes({webServer:ctx.webServer,store:{getConfig:()=>({enabled:true})},bus:{subscribe:()=>()=>{}},
    removeWorkflowHistory:async tags=>{calls.push(tags);if(fail)throw Error('cleanup failed');return true;}});
  const cleanup=async(extra={})=>{const c=callApi(ctx,'/pharos/api/workflow-history',{method:'POST',headers:{'content-type':'application/json','x-pharos-desktop':'1'},body:{tags:[tag]},...extra});await c.done;return c.res;};
  assert((await cleanup()).state.status===200 && calls[0][0]===tag,'同源桌面请求可清理指定工作流条目');
  assert((await cleanup({remoteAddress:'10.0.0.1'})).state.status===403,'历史清理拒绝非 loopback');
  assert((await cleanup({headers:{'content-type':'application/json','x-pharos-desktop':'1',host:'attacker.example'}})).state.status===403,'历史清理拒绝伪造 Host');
  assert((await cleanup({headers:{'content-type':'application/json','x-pharos-desktop':'1',origin:'https://evil.example'}})).state.status===403,'历史清理拒绝跨站 Origin');
  assert((await cleanup({headers:{'content-type':'application/json'}})).state.status===403,'历史清理需要自定义头');
  assert((await cleanup({method:'GET'})).state.status===405,'历史清理只接受 POST');
  assert((await cleanup({headers:{'content-type':'text/plain','x-pharos-desktop':'1'}})).state.status===400,'历史清理拒绝简单请求内容类型');
  assert((await cleanup({body:{tags:['dsh-pharos:ordinary']}})).state.status===400 && calls.length===1,'普通通知 ID 不进入清理程序');
  fail=true;assert((await cleanup()).state.status===500,'历史清理程序异常回传失败');dispose();
}

// ---- 25. issue #41：webServer.register auth 规则 + 桌面路由 HTTPS Origin ----
{
  const { ctx, disposer } = setup();
  const route = ctx.routes.find((r) => r.path === '/pharos/api');
  assert(typeof route?.auth === 'function', '#41 webServer.register 携带 auth 函数');
  assert(route?.auth === routes.pharosRouteAuth, '#41 auth 指向导出的 pharosRouteAuth');

  const auth = routes.pharosRouteAuth;
  for (const anonUrl of [
    '/pharos/api/trigger',
    '/pharos/api/trigger?from=cli&v=1',
    new URL('http://127.0.0.1:5147/pharos/api/trigger?x=1'),
    '/pharos/api/native-activation',
    '/pharos/api/native-activation?phase=prepare',
    new URL('https://[::1]:5147/pharos/api/native-activation'),
  ]) {
    assert(auth({ url: anonUrl }) === 'anonymous', `#41 pharosRouteAuth(${String(anonUrl)}) → anonymous`);
  }
  for (const reqUrl of [
    '/pharos/api/stream',
    '/pharos/api/config',
    '/pharos/api/webhooks',
    '/pharos/api/native-notifications',
    '/pharos/api/desktop-focus',
    '/pharos/api/workflow-history',
    '/pharos/api/trigger/extra',
    '/pharos/api/native-activation/',
    '/pharos/api/unknown',
    'http://[::1',
    '',
    null,
    undefined,
  ]) {
    assert(auth({ url: reqUrl }) === 'required', `#41 pharosRouteAuth(${String(reqUrl)}) → required`);
  }
  assert(auth(null) === 'required' && auth({}) === 'required', '#41 缺失 request/url 默认 required（fail closed）');
  disposer();

  // HTTPS Origin（DSH v0.2.1+ --tls-cert）放行所有 4 个桌面端点，跨站仍 403
  const dCtx = makeStubCtx();
  const ticket = 'a'.repeat(48);
  const tag = 'pharos-wf-tls-run-0';
  const dDispose = routes.registerRoutes({
    webServer: dCtx.webServer,
    store: { getConfig: () => ({ enabled: true, autoFocus: true, toast: true }) },
    bus: { subscribe: () => () => {} },
    origin: '127.0.0.1:5147',
    restoreDesktop: async () => true,
    removeWorkflowHistory: async () => true,
    nativeBrokerFactory: () => ({
      supported: true,
      peek: () => ({ autoFocus: true }),
      activate: () => ({ clientId: 'c1', key: 'k1', sessionId: 's1', autoFocus: true }),
      show: async () => ({ requested: true }),
      release: async () => {},
      dispose: () => {},
      debug: () => ({ supported: true }),
    }),
  });
  const httpsHeaders = { 'content-type': 'application/json', 'x-pharos-desktop': '1', host: '127.0.0.1:5147', origin: 'https://127.0.0.1:5147' };
  const cFocus = callApi(dCtx, '/pharos/api/desktop-focus', { method: 'POST', headers: httpsHeaders, body: {} });
  assert((await cFocus.done).state.status === 200, '#41 desktop-focus 放行同源 https:// Origin');
  const cAct = callApi(dCtx, '/pharos/api/native-activation', { method: 'POST', headers: httpsHeaders, body: { ticket, phase: 'prepare' } });
  assert((await cAct.done).state.status === 200, '#41 native-activation 放行同源 https:// Origin');
  const cNotif = callApi(dCtx, '/pharos/api/native-notifications', { method: 'GET', headers: httpsHeaders });
  assert((await cNotif.done).state.status === 200, '#41 native-notifications 放行同源 https:// Origin');
  const cHist = callApi(dCtx, '/pharos/api/workflow-history', { method: 'POST', headers: httpsHeaders, body: { tags: [tag] } });
  assert((await cHist.done).state.status === 200, '#41 workflow-history 放行同源 https:// Origin');
  const cEvil = callApi(dCtx, '/pharos/api/desktop-focus', {
    method: 'POST',
    headers: { ...httpsHeaders, origin: 'https://evil.example' },
    body: {},
  });
  assert((await cEvil.done).state.status === 403, '#41 桌面端点仍拒绝跨站 https:// Origin');
  dDispose();
}

// ---- 26. issue #19：IPv6 hostPortOf、webServer origin 括号化与无效端口告警 ----
{
  const cases = [
    ['[::1]:3080', { hostname: '::1', port: '3080' }],
    ['::1:3080', { hostname: '::1', port: '3080' }],
    [':::3080', { hostname: '::', port: '3080' }],
    ['[::1]', { hostname: '::1', port: null }],
    ['[::1]:', { hostname: '::1', port: null }],
    ['::1', { hostname: '::1', port: null }],
    ['127.0.0.1:3080', { hostname: '127.0.0.1', port: '3080' }],
    ['localhost:', { hostname: 'localhost', port: null }],
    ['', null],
    ['LOCALHOST:3080', { hostname: 'localhost', port: '3080' }],
    ['[::1]:abc', null],
    ['[::1]:99999', null],
    ['[::1]:0', null],
    ['127.0.0.1:abc', null],
    ['127.0.0.1:0', null],
    ['127.0.0.1:65536', null],
    ['[::1', null],
  ];
  for (const [input, want] of cases) {
    const got = routes.hostPortOf(input);
    const ok = want === null
      ? got === null
      : (got !== null && got.hostname === want.hostname && got.port === want.port);
    assert(ok, `#19 hostPortOf(${JSON.stringify(input)}) → ${JSON.stringify(want)}（实得 ${JSON.stringify(got)}）`);
  }

  // registerRoutes：合法 IPv6 origin 提取正确 activationPort 且无告警；无效端口记录清晰告警
  const checkOriginPort = (originValue) => {
    const logs = [];
    let capturedPort = 'unset';
    const rCtx = makeStubCtx();
    const d = routes.registerRoutes({
      webServer: rCtx.webServer,
      store: { getConfig: () => ({ enabled: true }) },
      bus: { subscribe: () => () => {} },
      origin: originValue,
      log: (msg) => logs.push(msg),
      nativeBrokerFactory: ({ activationPort }) => {
        capturedPort = activationPort;
        return { supported: false, dispose: () => {} };
      },
    });
    d();
    return { logs, capturedPort };
  };
  const okBracketed = checkOriginPort('[::1]:3080');
  assert(okBracketed.capturedPort === 3080 && okBracketed.logs.length === 0, '#19 origin=[::1]:3080 → activationPort=3080 且无告警');
  const okBare = checkOriginPort('::1:3080');
  assert(okBare.capturedPort === 3080 && okBare.logs.length === 0, '#19 origin=::1:3080 → activationPort=3080 且无告警');
  const noOrigin = checkOriginPort(undefined);
  assert(noOrigin.capturedPort === undefined && noOrigin.logs.length === 0, '#19 未传 origin 时不打印无效端口告警');
  const badNoPort = checkOriginPort('[::1]');
  assert(badNoPort.capturedPort === undefined && badNoPort.logs.some((m) => m.includes('invalid origin port')),
    `#19 origin 无端口时记录告警（实得 ${JSON.stringify(badNoPort.logs)}）`);
  const badPort = checkOriginPort('[::1]:99999');
  assert(badPort.capturedPort === undefined && badPort.logs.some((m) => m.includes('invalid origin port')),
    `#19 origin 端口越界时记录告警（实得 ${JSON.stringify(badPort.logs)}）`);

  // 端到端：apply() 面对裸 IPv6 webServer.host='::1' 正确括号化 origin，loopback 请求 200
  const ipv6Ctx = makeStubCtx({ webServerExtra: { host: '::1', port: 3080 } });
  ipv6Ctx.provide('profileContext', { name: profileName });
  const ipv6Disposer = apply(ipv6Ctx);
  materializeWebServer(ipv6Ctx);
  const cIpv6 = callApi(ipv6Ctx, '/pharos/api/config', {
    remoteAddress: '::1',
    headers: { host: '[::1]:3080' },
  });
  assert((await cIpv6.done).state.status === 200, '#19 webServer.host=::1 括号化 origin 后 IPv6 请求 200（不再 403）');
  const cIpv6WrongPort = callApi(ipv6Ctx, '/pharos/api/config', {
    remoteAddress: '::1',
    headers: { host: '[::1]:9999' },
  });
  assert((await cIpv6WrongPort.done).state.status === 403, '#19 IPv6 端口不匹配仍被 loopback 围栏拒绝（403）');
  ipv6Disposer();
}

// ---- 27. issue #42 黑盒：/side 会话不误判为 subagent、不触发 agents 登记 ----
{
  const { ctx, disposer } = setup();
  const { res, done } = openStream(ctx);
  await done;
  const sideSession = { id: 'SIDE-1', header: { origin: 'side', parentSession: 'ROOT-1' } };
  fireSessionEvent(ctx, { type: 'turn/start', session: sideSession });
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: sideSession });
  await wait(60);
  const allFrames = sseFrames(res);
  const doneFrame = allFrames.find((f) => f.kind === 'done' && f.sessionId === 'SIDE-1');
  assert(doneFrame && doneFrame.agentType === 'root', '#42 黑盒：/side 会话 done 帧 agentType=root');
  assert(!allFrames.some((f) => f.kind === 'agents'), '#42 黑盒：/side 会话不产出 agents 登记帧');
  disposer();
}

// ---- 28. Batch 2 配置键默认值与类型校验（minTurnDurationMs / accountAlerts / scheduleBypassQuietHours）----
{
  const { DEFAULT_CONFIG, normalizeConfig, applyPutBody } = store;
  assert(DEFAULT_CONFIG.minTurnDurationMs === 0, 'Batch2 DEFAULT_CONFIG.minTurnDurationMs=0');
  assert(DEFAULT_CONFIG.accountAlerts === true, 'Batch2 DEFAULT_CONFIG.accountAlerts=true');
  assert(DEFAULT_CONFIG.scheduleBypassQuietHours === false, 'Batch2 DEFAULT_CONFIG.scheduleBypassQuietHours=false');

  // normalizeConfig 清洗畸形值
  const normBad = normalizeConfig({ minTurnDurationMs: -100, accountAlerts: 'yes', scheduleBypassQuietHours: 1 });
  assert(normBad.minTurnDurationMs === 0, 'Batch2 normalizeConfig: 负 minTurnDurationMs → 0');
  assert(normBad.accountAlerts === true, 'Batch2 normalizeConfig: 非布尔 accountAlerts → true');
  assert(normBad.scheduleBypassQuietHours === false, 'Batch2 normalizeConfig: 非布尔 scheduleBypassQuietHours → false');
  assert(normalizeConfig({ minTurnDurationMs: Number.NaN }).minTurnDurationMs === 0, 'Batch2 normalizeConfig: NaN minTurnDurationMs → 0');
  assert(normalizeConfig({ minTurnDurationMs: Infinity }).minTurnDurationMs === 0, 'Batch2 normalizeConfig: Infinity minTurnDurationMs → 0');

  // applyPutBody 保留有效值并拒绝畸形值
  const cur = { ...DEFAULT_CONFIG, minTurnDurationMs: 5000, accountAlerts: false, scheduleBypassQuietHours: true };
  const putBad = applyPutBody(cur, { minTurnDurationMs: -1, accountAlerts: 'nope', scheduleBypassQuietHours: 'true' });
  assert(putBad.minTurnDurationMs === 5000, 'Batch2 applyPutBody: 畸形 minTurnDurationMs 保留原值');
  assert(putBad.accountAlerts === false, 'Batch2 applyPutBody: 非布尔 accountAlerts 保留原值');
  assert(putBad.scheduleBypassQuietHours === true, 'Batch2 applyPutBody: 非布尔 scheduleBypassQuietHours 保留原值');

  // HTTP 往返持久化
  const { ctx, disposer } = setup();
  const d0 = JSON.parse((await getConfig(ctx)).res.body);
  assert(d0.minTurnDurationMs === 0 && d0.accountAlerts === true && d0.scheduleBypassQuietHours === false,
    'Batch2 GET /config 返回三个新配置默认值');
  await putConfig(ctx, { minTurnDurationMs: 4500, accountAlerts: false, scheduleBypassQuietHours: true });
  const d1 = JSON.parse((await getConfig(ctx)).res.body);
  assert(d1.minTurnDurationMs === 4500 && d1.accountAlerts === false && d1.scheduleBypassQuietHours === true,
    'Batch2 PUT /config 正确持久化三个新配置键');
  disposer();
}

// ---- 29. issue #38：Host 侧 needs-you 帧（approval/request & user-questions/request）+ Webhook ----
{
  // 白盒：frames + webhook KIND_LABELS / renderTemplate
  assert(frames.HOST_KINDS.has('needs-you'), '#38 HOST_KINDS 包含 needs-you');
  const nyFrame = frames.makeFrame({
    kind: 'needs-you',
    subtype: 'approval',
    sessionId: 'S-NY',
    sessionTitle: '构建项目',
    toolName: 'bash',
    reason: '删除临时文件',
    question: '确认执行？',
    questions: ['确认执行？', '附加说明'],
    note: frames.noteFor('needs-you', { sessionTitle: '构建项目', detail: '审批 bash（删除临时文件）' }),
  });
  assert(nyFrame.severity === 'warn', '#38 needs-you 帧 severity=warn');
  assert(nyFrame.question === '确认执行？' && Array.isArray(nyFrame.questions) && nyFrame.questions.length === 2,
    '#38 makeFrame 保留 question 与 questions');
  assert(frames.noteFor('needs-you', { sessionTitle: '构建项目', detail: '审批 bash', omitTitle: true }) === '需要你操作 审批 bash',
    '#38 noteFor(needs-you, omitTitle=true) 无悬空冒号');
  assert(webhook.renderTemplate('{kindLabel}', nyFrame) === '需要你', '#38 webhook {kindLabel} 渲染 needs-you → 需要你');
  const renderedNy = webhook.renderTemplate('### {title}\n\n**{kindLabel}**\n\n{note}\n\n> {summary}\n> {time}', nyFrame);
  assert(renderedNy.includes('**需要你**'), '#38 模板渲染包含需要你标签');
  assert(!renderedNy.includes('「构建项目」') && !renderedNy.includes('需要你操作：'),
    '#38 模板含 {title} 时 stripNoteTitle 剥离会话名且不留悬空冒号');
  assert(renderedNy.includes('审批 bash（删除临时文件）'),
    '#38 模板含 {summary} 时不会误剥 approval 括号内的原因');

  // 黑盒：approval/request 与 user-questions/request（normal question + plan-review）
  const { ctx, fetchStub, disposer } = setup({ dedupeMs: 100 });
  fetchStub.setImpl(async () => fetchStub.okJson({ ok: true }));
  await putConfig(ctx, {
    skipSubagents: true,
    language: 'zh',
    webhooks: [
      { name: 'ny-only', channel: 'generic', url: 'https://x.invalid/ny', secret: '', events: ['needs-you'], enabled: true },
      { name: 'done-only', channel: 'generic', url: 'https://x.invalid/done', secret: '', events: ['done'], enabled: true },
      { name: 'all-wecom', channel: 'wecom', url: 'https://x.invalid/all', secret: 'sk', events: [], enabled: true, template: '{kindLabel} | {title} | {note}' },
    ],
  });
  const { res, done } = openStream(ctx);
  await done;

  const rootSess = {
    id: 'S-APP',
    header: {},
    events: [{ type: 'session/title', data: { title: '部署发布' } }],
  };
  const approvalHandler = ctx.handlers.get('approval/request');
  assert(typeof approvalHandler === 'function', '#38 已订阅 approval/request');

  // 2 参 waterfall (req, next)：必须调用并返回 next() 的结果
  let nextCalled = 0;
  const sentinel = { decision: 'allow' };
  const ret1 = approvalHandler(
    { callId: 'call-1', toolName: 'bash', displayReason: { zh: '运行 rm -rf dist' }, agent: { id: 'S-APP', session: rootSess } },
    () => { nextCalled++; return sentinel; },
  );
  assert(nextCalled === 1 && ret1 === sentinel, '#38 approval/request (2-arg) 始终调用并返回 next()');
  await wait(80);
  let all = sseFrames(res);
  const fApp = all.find((f) => f.kind === 'needs-you' && f.subtype === 'approval');
  assert(!!fApp, '#38 approval/request 产出 needs-you 帧');
  assert(fApp && fApp.sessionId === 'S-APP' && fApp.sessionTitle === '部署发布', '#38 approval 帧带会话 ID 与标题');
  assert(fApp && fApp.toolName === 'bash' && fApp.reason === '运行 rm -rf dist', '#38 approval 帧提取 toolName 与 displayReason.zh');
  assert(fApp && fApp.dedupeKey === 'needs-you:S-APP:approval:call-1', '#38 approval dedupeKey 含 callId');
  assert(fApp && fApp.note.includes('审批 bash（运行 rm -rf dist）'), '#38 approval note 含工具与原因');

  // Webhook 路由校验：ny-only + all-wecom 收到，done-only 不收
  assert(fetchStub.calls.some((c) => c.url.includes('/ny')), '#38 events=[needs-you] webhook 收到 approval');
  assert(!fetchStub.calls.some((c) => c.url.includes('/done')), '#38 events=[done] webhook 不收 needs-you');
  const allCall = fetchStub.calls.find((c) => c.url.includes('/all'));
  assert(!!allCall && JSON.parse(allCall.opts.body).markdown.content.startsWith('需要你 | 部署发布 | '),
    '#38 wecom 模板 {kindLabel} 渲染为「需要你」');

  // 重复 callId 去重
  fetchStub.reset();
  fetchStub.setImpl(async () => fetchStub.okJson({ ok: true, errcode: 0 }));
  let nextDup = 0;
  approvalHandler(
    { callId: 'call-1', toolName: 'bash', reason: 'dup', agent: { id: 'S-APP', session: rootSess } },
    () => { nextDup++; return 'ok'; },
  );
  await wait(50);
  assert(nextDup === 1, '#38 重复 callId 仍正常调用 next()');
  assert(sseFrames(res).filter((f) => f.dedupeKey === 'needs-you:S-APP:approval:call-1').length === 1,
    '#38 窗口内相同 callId 去重不重复出帧');
  assert(fetchStub.calls.length === 0, '#38 去重丢弃不重复推 webhook');

  // 3 参 waterfall (payload, meta, next) + subagent skipSubagents 尊重
  const subSess = { id: 'S-SUB-APP', header: { origin: 'subagent' } };
  let next3 = 0;
  const ret3 = approvalHandler(
    { callId: 'call-sub', toolName: 'edit', reason: '子代理编辑' },
    { session: subSess },
    () => { next3++; return 'next-3'; },
  );
  assert(next3 === 1 && ret3 === 'next-3', '#38 approval/request (3-arg) 正确识别并调用返回 next()');
  await wait(60);
  assert(sseFrames(res).some((f) => f.sessionId === 'S-SUB-APP' && f.agentType === 'subagent'),
    '#38 子代理 approval 帧标记 agentType=subagent');
  assert(fetchStub.calls.length === 0, '#38 skipSubagents=true 时子代理 needs-you 不推 webhook');

  // user-questions/request：普通提问 + plan-review
  const uqHandler = ctx.handlers.get('user-questions/request');
  assert(typeof uqHandler === 'function', '#38 已订阅 user-questions/request');
  fetchStub.reset();
  fetchStub.setImpl(async () => fetchStub.okJson({ ok: true, errcode: 0 }));
  let uqNext1 = 0;
  const uqRet1 = uqHandler(
    {
      agent: { id: 'S-APP', session: rootSess },
      wait: { callId: 'q-call-1' },
      questions: [{ id: 'q1', question: '选择哪种数据库？' }, { id: 'q2', question: '是否开启 TLS？' }],
    },
    () => { uqNext1++; return 'uq-ok'; },
  );
  assert(uqNext1 === 1 && uqRet1 === 'uq-ok', '#38 user-questions/request 调用并返回 next()');
  await wait(60);
  const fQ = sseFrames(res).find((f) => f.subtype === 'question');
  assert(!!fQ && fQ.kind === 'needs-you', '#38 user-questions 普通提问产出 needs-you (subtype=question)');
  assert(fQ && fQ.question === '选择哪种数据库？' && fQ.questions.length === 2, '#38 question/questions 字段完整');
  assert(fQ && fQ.dedupeKey === 'needs-you:S-APP:question:q-call-1', '#38 question dedupeKey 使用 wait.callId');
  assert(fQ && fQ.note.includes('提问：选择哪种数据库？'), '#38 question note 包含提问内容');
  assert(fetchStub.calls.some((c) => c.url.includes('/ny')), '#38 question 推送至 needs-you webhook');

  // plan-review 识别
  fetchStub.reset();
  fetchStub.setImpl(async () => fetchStub.okJson({ ok: true, errcode: 0 }));
  let uqNext2 = 0;
  uqHandler(
    {
      agent: { id: 'S-APP', session: rootSess },
      questions: [{ id: 'pr-1', question: '请确认重构方案', intent: { kind: 'plan-review' } }],
    },
    () => { uqNext2++; return 'pr-ok'; },
  );
  assert(uqNext2 === 1, '#38 plan-review 调用 next()');
  await wait(60);
  const fPr = sseFrames(res).find((f) => f.subtype === 'plan-review');
  assert(!!fPr && fPr.kind === 'needs-you', '#38 plan-review 产出 needs-you (subtype=plan-review)');
  assert(fPr && fPr.dedupeKey === 'needs-you:S-APP:plan-review:pr-1', '#38 plan-review dedupeKey 回退 questions[0].id');
  assert(fPr && fPr.note.includes('方案确认：请确认重构方案'), '#38 plan-review note 含方案确认文案');
  assert(fetchStub.calls.some((c) => c.url.includes('/ny')), '#38 plan-review 推送至 needs-you webhook');
  disposer();
}

// ---- 30. issue #32：minTurnDurationMs 短回合静默（仅限 done，永不拦截其他事件）----
{
  const baseTs = new RealDate(2026, 0, 2, 12, 0, 0).getTime();
  freezeDate(baseTs);
  try {
    const { ctx, disposer } = setup({ config: { minTurnDurationMs: 5000 } });
    const { res, done } = openStream(ctx);
    await done;

    // 1) 快速 turn/end completed（1s < 5s）→ 抑制
    const sFast = { id: 'S-FAST', header: {} };
    fireSessionEvent(ctx, { type: 'turn/start', session: sFast });
    freezeDate(baseTs + 1000);
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: sFast });
    // 紧跟 agent/status idle 也不应补发（record 已被消费）
    fireAgentEvent(ctx, 'agent/status', { status: 'idle', agent: { id: 'S-FAST', session: sFast } });
    await wait(50);
    assert(!sseFrames(res).some((f) => f.sessionId === 'S-FAST'), '#32 短回合 turn/end done (1s < 5s) 被抑制');

    // 2) 快速 agent/status idle 兜底 done（2s < 5s）→ 抑制
    const sIdleFast = { id: 'S-IDLE-FAST', header: {} };
    freezeDate(baseTs + 10000);
    fireSessionEvent(ctx, { type: 'turn/start', session: sIdleFast });
    freezeDate(baseTs + 12000);
    fireAgentEvent(ctx, 'agent/status', { status: 'idle', agent: { id: 'S-IDLE-FAST', session: sIdleFast } });
    await wait(50);
    assert(!sseFrames(res).some((f) => f.sessionId === 'S-IDLE-FAST'), '#32 短回合 agent/status idle 兜底 done (2s < 5s) 被抑制');

    // 3) 长回合 turn/end completed（5s >= 5s）→ 正常产出
    const sLong = { id: 'S-LONG', header: {} };
    freezeDate(baseTs + 20000);
    fireSessionEvent(ctx, { type: 'turn/start', session: sLong });
    freezeDate(baseTs + 25000);
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: sLong });
    await wait(50);
    assert(sseFrames(res).some((f) => f.sessionId === 'S-LONG' && f.kind === 'done' && f.durationMs === 5000),
      '#32 达到阈值 turn/end done (5s >= 5s) 正常产出');

    // 4) 长回合 agent/status idle 兜底（6s >= 5s）→ 正常产出
    const sIdleLong = { id: 'S-IDLE-LONG', header: {} };
    freezeDate(baseTs + 30000);
    fireSessionEvent(ctx, { type: 'turn/start', session: sIdleLong });
    freezeDate(baseTs + 36000);
    fireAgentEvent(ctx, 'agent/status', { status: 'idle', agent: { id: 'S-IDLE-LONG', session: sIdleLong } });
    await wait(50);
    assert(sseFrames(res).some((f) => f.sessionId === 'S-IDLE-LONG' && f.kind === 'done' && f.durationMs === 6000),
      '#32 达到阈值 agent/status idle 兜底 done (6s >= 5s) 正常产出');

    // 5) 永不抑制 error / interrupted / limit / needs-you（即使耗时极短 100ms < 5s）
    for (const [sid, reasonKind, wantKind] of [
      ['S-ERR-FAST', 'error', 'error'],
      ['S-INT-FAST', 'aborted', 'interrupted'],
      ['S-LIM-FAST', 'max-tokens', 'limit'],
    ]) {
      const s = { id: sid, header: {} };
      freezeDate(baseTs + 40000);
      fireSessionEvent(ctx, { type: 'turn/start', session: s });
      freezeDate(baseTs + 40100);
      fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: reasonKind }, session: s });
    }
    ctx.handlers.get('approval/request')(
      { callId: 'fast-ny', toolName: 'bash', agent: { id: 'S-NY-FAST', session: { id: 'S-NY-FAST', header: {} } } },
      () => {},
    );
    await wait(60);
    const fs32 = sseFrames(res);
    assert(fs32.some((f) => f.sessionId === 'S-ERR-FAST' && f.kind === 'error'), '#32 minTurnDurationMs 永不抑制 error');
    assert(fs32.some((f) => f.sessionId === 'S-INT-FAST' && f.kind === 'interrupted'), '#32 minTurnDurationMs 永不抑制 interrupted');
    assert(fs32.some((f) => f.sessionId === 'S-LIM-FAST' && f.kind === 'limit'), '#32 minTurnDurationMs 永不抑制 limit');
    assert(fs32.some((f) => f.sessionId === 'S-NY-FAST' && f.kind === 'needs-you'), '#32 minTurnDurationMs 永不抑制 needs-you');

    disposer();
  } finally { unfreezeDate(); }
}

// ---- 31. issue #47：DeepSeek 账号过期 / 需要登录告警 + 开关 + 冷却 ----
{
  assert(hostMod.ACCOUNT_ALERT_COOLDOWN_MS === 60_000, '#47 默认 ACCOUNT_ALERT_COOLDOWN_MS=60000');
  const baseTs = new RealDate(2026, 0, 2, 14, 0, 0).getTime();
  freezeDate(baseTs);
  try {
    const { ctx, fetchStub, disposer } = setup({ dedupeMs: 20, accountAlertCooldownMs: 1000 });
    fetchStub.setImpl(async () => fetchStub.okJson({ ok: true }));
    await putConfig(ctx, {
      language: 'zh',
      webhooks: [{ name: 'acc', channel: 'generic', url: 'https://x.invalid/acc', secret: '', events: ['error'], enabled: true }],
    });
    const { res, done } = openStream(ctx);
    await done;

    const expiredH = ctx.handlers.get('deepseek-account/session-expired');
    const signInH = ctx.handlers.get('deepseek-account/model-sign-in-required');
    assert(typeof expiredH === 'function', '#47 已订阅 deepseek-account/session-expired');
    assert(typeof signInH === 'function', '#47 已订阅 deepseek-account/model-sign-in-required');

    // 首次 session-expired → 产 error 帧 + webhook
    expiredH();
    await wait(50);
    const fExp = sseFrames(res).find((f) => f.subtype === 'account-expired');
    assert(!!fExp && fExp.kind === 'error' && fExp.sessionId === 'account' && fExp.sessionTitle === 'DeepSeek 账号',
      '#47 session-expired 产出 error 帧（sessionId=account）');
    assert(fExp && fExp.failure?.code === 'ACCOUNT_SESSION_EXPIRED' && fExp.dedupeKey === 'error:account:session-expired',
      '#47 session-expired 带正确 failure.code 与 dedupeKey');
    assert(fetchStub.calls.length === 1, '#47 session-expired 触发 webhook');

    // 冷却期内（500ms > dedupeMs 20ms，但 < cooldown 1000ms）重复触发被抑制
    freezeDate(baseTs + 500);
    fetchStub.reset();
    fetchStub.setImpl(() => fetchStub.okJson({ ok: true }));
    expiredH();
    await wait(40);
    assert(sseFrames(res).filter((f) => f.subtype === 'account-expired').length === 1 && fetchStub.calls.length === 0,
      '#47 冷却期内重复 session-expired 被抑制');

    // 另一事件 model-sign-in-required 独立冷却，立即触发
    signInH();
    await wait(50);
    const fSign = sseFrames(res).find((f) => f.subtype === 'account-sign-in');
    assert(!!fSign && fSign.kind === 'error' && fSign.failure?.code === 'ACCOUNT_SIGN_IN_REQUIRED' && fSign.dedupeKey === 'error:account:sign-in-required',
      '#47 model-sign-in-required 产出独立 error 帧');
    assert(fetchStub.calls.length === 1, '#47 model-sign-in-required 触发 webhook');

    // 冷却期过后（+1200ms >= 1000ms）允许再次告警
    freezeDate(baseTs + 1200);
    fetchStub.reset();
    fetchStub.setImpl(() => fetchStub.okJson({ ok: true }));
    expiredH();
    await wait(50);
    assert(sseFrames(res).filter((f) => f.subtype === 'account-expired').length === 2 && fetchStub.calls.length === 1,
      '#47 冷却期过后 session-expired 可再次告警');

    // 关闭 accountAlerts → 静默
    await putConfig(ctx, { accountAlerts: false });
    freezeDate(baseTs + 5000);
    fetchStub.reset();
    expiredH();
    signInH();
    await wait(50);
    assert(sseFrames(res).filter((f) => f.subtype === 'account-expired').length === 2, '#47 accountAlerts=false 抑制 session-expired');
    assert(sseFrames(res).filter((f) => f.subtype === 'account-sign-in').length === 1, '#47 accountAlerts=false 抑制 model-sign-in-required');
    assert(fetchStub.calls.length === 0, '#47 accountAlerts=false 不发 webhook');

    disposer();
  } finally { unfreezeDate(); }
}

// ---- 32. issue #48：定时任务识别（user/message source.kind=schedule）+ 静默时段穿透 ----
{
  // 白盒：frames.noteFor / makeFrame scheduled + webhook.send quietHours bypass
  assert(frames.noteFor('done', { sessionTitle: '每日巡检', durationMs: 5000, scheduled: true }) === '[定时任务] 任务完成：「每日巡检」（耗时 5s）',
    '#48 noteFor(scheduled=true) 加 [定时任务] 前缀');
  const sf = frames.makeFrame({ kind: 'done', sessionId: 'SCH-0', sessionTitle: '每日巡检', scheduled: true });
  assert(sf.scheduled === true && sf.note.startsWith('[定时任务] '), '#48 makeFrame 保留 scheduled=true 并为默认 note 加前缀');
  assert(!('scheduled' in frames.makeFrame({ kind: 'done', sessionId: 'N', scheduled: false })), '#48 scheduled=false 不展开字段');

  // 白盒：webhook.createWebhookSender().send() 静默时段穿透
  const quietNow = new RealDate(2026, 0, 1, 23, 30, 0).getTime();
  const quietCfg = { quietHours: { enabled: true, start: '23:00', end: '08:00' } };
  const senderCalls = [];
  const sender = webhook.createWebhookSender({
    fetchImpl: async (url, opts) => { senderCalls.push({ url, opts }); return { ok: true, status: 200, text: async () => '' }; },
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    maxRetries: 0,
  });
  const rBlocked = await sender.send({ channel: 'generic', url: 'https://x.invalid/s' }, sf, { config: { ...quietCfg, scheduleBypassQuietHours: false }, now: quietNow });
  assert(rBlocked.status === 'quiet' && senderCalls.length === 0, '#48 webhook.send: scheduleBypassQuietHours=false 静默时段拦截定时帧');
  const rBypass = await sender.send({ channel: 'generic', url: 'https://x.invalid/s' }, sf, { config: { ...quietCfg, scheduleBypassQuietHours: true }, now: quietNow });
  assert(rBypass.status === 'sent' && senderCalls.length === 1, '#48 webhook.send: scheduleBypassQuietHours=true 静默时段放行定时帧');
  const rNormal = await sender.send({ channel: 'generic', url: 'https://x.invalid/s' }, { ...sf, scheduled: undefined }, { config: { ...quietCfg, scheduleBypassQuietHours: true }, now: quietNow });
  assert(rNormal.status === 'quiet' && senderCalls.length === 1, '#48 webhook.send: 非定时帧在 scheduleBypassQuietHours=true 下仍被静默时段拦截');

  // 黑盒：静默时段 23:30 端到端测试
  freezeDate(quietNow);
  try {
    const { ctx, fetchStub, disposer } = setup({ dedupeMs: 10 });
    fetchStub.setImpl(async () => fetchStub.okJson({ ok: true }));
    await putConfig(ctx, {
      language: 'zh',
      quietHours: { enabled: true, start: '23:00', end: '08:00' },
      scheduleBypassQuietHours: false,
      webhooks: [{ name: 'sch', channel: 'generic', url: 'https://x.invalid/sch', secret: '', events: [], enabled: true }],
    });
    const { res, done } = openStream(ctx);
    await done;

    // 1) user/message(schedule) 先于 turn/start → scheduled=true + [定时任务]；bypass=false 时被静默拦截
    const schSess = { id: 'SCH-1', header: {}, events: [{ type: 'session/title', data: { title: '每日巡检' } }] };
    fireSessionEvent(ctx, { type: 'user/message', session: schSess, source: { kind: 'schedule' } });
    fireSessionEvent(ctx, { type: 'turn/start', session: schSess });
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: schSess });
    await wait(60);
    const f1 = sseFrames(res).find((f) => f.sessionId === 'SCH-1');
    assert(!!f1 && f1.scheduled === true, '#48 user/message(schedule) → turn/start → turn/end 产出 scheduled=true');
    assert(f1 && f1.note.startsWith('[定时任务] 任务完成：「每日巡检」'), '#48 定时任务 note 带 [定时任务] 前缀');
    assert(fetchStub.calls.length === 0, '#48 静默时段 + scheduleBypassQuietHours=false 拦截定时任务 webhook');

    // 2) 开启 scheduleBypassQuietHours=true → 定时任务穿透，普通任务仍被拦截
    await putConfig(ctx, { scheduleBypassQuietHours: true });
    fetchStub.reset();
    fetchStub.setImpl(() => fetchStub.okJson({ ok: true }));
    const schSess2 = { id: 'SCH-2', header: {}, events: [{ type: 'session/title', data: { title: '夜间备份' } }] };
    // 测试另一种顺序：turn/start 先到，再收到 user/message(schedule)
    fireSessionEvent(ctx, { type: 'turn/start', session: schSess2 });
    fireSessionEvent(ctx, { type: 'user/message', session: schSess2, source: { kind: 'schedule' } });
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: schSess2 });
    await wait(60);
    assert(fetchStub.calls.length === 1, '#48 静默时段 + scheduleBypassQuietHours=true 放行定时任务 webhook');
    assert(JSON.parse(fetchStub.calls[0].opts.body).scheduled === true, '#48 webhook 载荷携带 scheduled=true');

    // 普通非定时任务在 scheduleBypassQuietHours=true 下仍被拦截
    fetchStub.reset();
    fetchStub.setImpl(() => fetchStub.okJson({ ok: true }));
    const normSess = { id: 'NORM-1', header: {} };
    fireSessionEvent(ctx, { type: 'user/message', session: normSess, source: { kind: 'user' } });
    fireSessionEvent(ctx, { type: 'turn/start', session: normSess });
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: normSess });
    await wait(60);
    const fNorm = sseFrames(res).find((f) => f.sessionId === 'NORM-1');
    assert(!!fNorm && !('scheduled' in fNorm), '#48 普通回合不含 scheduled 字段');
    assert(fetchStub.calls.length === 0, '#48 普通任务在静默时段仍被拦截（不受 scheduleBypassQuietHours 影响）');

    // 3) 兜底信号（agent/error、agent/status idle）同样透传 scheduled=true
    fetchStub.reset();
    fetchStub.setImpl(() => fetchStub.okJson({ ok: true }));
    const schErrSess = { id: 'SCH-ERR', header: {} };
    fireSessionEvent(ctx, { type: 'user/message', session: schErrSess, source: { kind: 'schedule' } });
    fireSessionEvent(ctx, { type: 'turn/start', session: schErrSess });
    fireAgentEvent(ctx, 'agent/error', { agent: { id: 'SCH-ERR', session: schErrSess }, error: new Error('cron boom') });
    await wait(60);
    const fSchErr = sseFrames(res).find((f) => f.sessionId === 'SCH-ERR' && f.kind === 'error');
    assert(!!fSchErr && fSchErr.scheduled === true && fSchErr.note.startsWith('[定时任务] '),
      '#48 agent/error 透传 scheduled=true 与 [定时任务] 前缀');
    assert(fetchStub.calls.length === 1, '#48 定时任务 agent/error 穿透静默时段发 webhook');

    disposer();
  } finally { unfreezeDate(); }
}

// ---- 33. issue #54：agent/request-error 是 2 参 waterfall，必须放行 next() ----
{
  const mkPayload = (code, extra = {}) => ({
    agent: { id: 'S-54', session: { id: 'S-54', header: {} } },
    turn: { id: 't' }, step: 0, provider: 'pi-ai',
    failure: { code, message: 'req err' }, retryPolicy: {}, signal: new AbortController().signal, ...extra,
  });
  const mk = async () => {
    const c = setup({ dedupeMs: 20 });
    c.fetchStub.setImpl(async () => c.fetchStub.okJson({ ok: true }));
    await putConfig(c.ctx, {
      webhooks: [{ name: 'w54', channel: 'generic', url: 'https://x.invalid/w54', secret: '', events: ['error', 'limit'], enabled: true }],
    });
    const { res, done } = openStream(c.ctx);
    await done;
    c.fetchStub.reset();
    return { ...c, res, h: c.ctx.handlers.get('agent/request-error') };
  };

  // (a) IMAGE_OFFLOAD_REQUIRED + next 返回 retry：放行、返回 retry、无帧无 webhook
  {
    const { h, res, fetchStub, disposer } = await mk();
    let nextCalls = 0;
    const out = await h(mkPayload('IMAGE_OFFLOAD_REQUIRED'), () => { nextCalls++; return Promise.resolve({ kind: 'retry' }); });
    await wait(50);
    assert(nextCalls === 1, '#54 IMAGE_OFFLOAD_REQUIRED：next() 被调用 1 次');
    assert(out?.kind === 'retry', '#54 返回官方恢复链的 {kind:retry}（不 veto）');
    assert(sseFrames(res).length === 0 && fetchStub.calls.length === 0, '#54 自动恢复（retry）时不发帧不推 webhook');
    disposer();
  }
  // (b) 429 + retry：同样静默
  {
    const { h, res, fetchStub, disposer } = await mk();
    const out = await h(mkPayload('429 rate_limit'), () => Promise.resolve({ kind: 'retry' }));
    await wait(50);
    assert(out?.kind === 'retry' && sseFrames(res).length === 0 && fetchStub.calls.length === 0, '#54 429 被自动重试时不通知');
    disposer();
  }
  // (c) next 返回 undefined：照常通知并返回 undefined
  {
    const { h, res, fetchStub, disposer } = await mk();
    const out = await h(mkPayload('auth_error'), () => Promise.resolve(undefined));
    await wait(50);
    const f = sseFrames(res)[0];
    assert(out === undefined && f && f.kind === 'error' && fetchStub.calls.length === 1, '#54 未恢复的非 limit 错误 → error 帧 + webhook，返回 undefined');
    disposer();
  }
  {
    const { h, res, fetchStub, disposer } = await mk();
    const out = await h(mkPayload('rate_limit'), () => undefined);
    await wait(50);
    const f = sseFrames(res)[0];
    assert(out === undefined && f && f.kind === 'limit' && fetchStub.calls.length === 1, '#54 未恢复的限额错误 → limit 帧 + webhook（同步 next 亦可）');
    disposer();
  }
  // (d) next 拒绝：不吞错
  {
    const { h, res, disposer } = await mk();
    const boom = new Error('chain boom');
    let caught;
    try { await h(mkPayload('auth_error'), () => Promise.reject(boom)); } catch (e) { caught = e; }
    await wait(30);
    assert(caught === boom, '#54 next() 拒绝向上传播，不被吞');
    assert(sseFrames(res).length === 0, '#54 next() 拒绝时不发通知');
    disposer();
  }
  // (e) 3 参兼容 (payload, meta, next)
  {
    const { h, res, disposer } = await mk();
    let nextCalls = 0;
    const out = await h(mkPayload('auth_error'), { session: { id: 'S-54-META', header: {} } }, () => { nextCalls++; return Promise.resolve(undefined); });
    await wait(50);
    assert(nextCalls === 1 && out === undefined, '#54 3 参形态下 next 同样被调用');
    assert(sseFrames(res).length === 1, '#54 3 参形态仍正常通知');
    disposer();
  }
}

// ---- 34. DSH 0.3.0：readProjectionSnapshot 优先 getProjections，回退 snapshot ----
{
  let gpCalls = 0;
  let snCalls = 0;
  const bothCtx = {
    get(name) {
      if (name !== 'sessionProjections') return undefined;
      return {
        getProjections() { gpCalls++; return { values: { tokenUsage: { input: 10 }, sessionStats: {} } }; },
        snapshot() { snCalls++; return { values: { tokenUsage: { input: 99 }, sessionStats: {} } }; },
      };
    },
  };
  const sBoth = stats.readProjectionSnapshot(bothCtx, { id: 'S-PROJ-1' });
  assert(gpCalls === 1 && snCalls === 0 && sBoth?.values?.tokenUsage?.input === 10,
    'DSH 0.3.0: readProjectionSnapshot 优先调用 getProjections()');

  let fbCalls = 0;
  const oldCtx = {
    get(name) {
      if (name !== 'sessionProjections') return undefined;
      return {
        snapshot() { fbCalls++; return { values: { tokenUsage: { input: 42 }, sessionStats: {} } }; },
      };
    },
  };
  const sOld = stats.readProjectionSnapshot(oldCtx, { id: 'S-PROJ-2' });
  assert(fbCalls === 1 && sOld?.values?.tokenUsage?.input === 42,
    'DSH 0.3.0: 无 getProjections 时回退 snapshot()');
}

// ---- 35. DSH 0.3.0：user-questions/request 识别 CUA 限时 approval intent ----
{
  const { ctx, disposer } = setup({ dedupeMs: 500 });
  const { res, done } = openStream(ctx);
  await done;
  await putConfig(ctx, { language: 'zh' });
  const qHandler = ctx.handlers.get('user-questions/request');
  let nextCalls = 0;
  const req = {
    agent: { id: 'S-CUA', session: { id: 'S-CUA', header: {} } },
    questions: [{
      id: 'q1',
      question: 'Allow Finder?',
      intent: {
        kind: 'approval',
        approve: 'Allow',
        reject: 'Deny',
        subject: { name: 'Finder' },
        display: { question: { zh: '允许操作 Finder', en: 'Allow Finder access' } },
      },
    }],
    timeout: { id: 'to-1' },
  };
  await qHandler(req, () => { nextCalls++; return Promise.resolve({ answers: [] }); });
  await wait(40);
  const f = sseFrames(res).find((x) => x.sessionId === 'S-CUA');
  assert(nextCalls === 1, 'DSH 0.3.0: CUA approval intent 放行 next()');
  assert(!!f && f.kind === 'needs-you' && f.subtype === 'approval',
    'DSH 0.3.0: CUA approval intent 归类为 subtype=approval');
  assert(!!f && f.note.includes('限时审批') && f.note.includes('Finder') && f.note.includes('允许操作 Finder'),
    'DSH 0.3.0: CUA 限时审批文案包含 限时审批 / subject / display.question.zh');
  assert(!!f && f.dedupeKey === 'needs-you:S-CUA:approval:to-1',
    'DSH 0.3.0: CUA 限时审批使用 timeout.id 作为去重键');
  disposer();
}

// ---- 36. issue #49：subagentFilterMode 三档过滤与 skipSubagents 双向兼容 ----
{
  const base = store.normalizeConfig({});
  assert(base.subagentFilterMode === 'done-only' && base.skipSubagents === true
    && store.DEFAULT_CONFIG.awayDigest === true && store.DEFAULT_CONFIG.skipImManagedWebhooks === true,
    '#49 默认 subagentFilterMode=done-only、skipSubagents=true、awayDigest=true、skipImManagedWebhooks=true');

  const mFalse = store.applyPutBody(base, { skipSubagents: false });
  assert(mFalse.subagentFilterMode === 'none' && mFalse.skipSubagents === false,
    '#49 skipSubagents=false → subagentFilterMode=none');

  const mTrue = store.applyPutBody(mFalse, { skipSubagents: true });
  assert(mTrue.subagentFilterMode === 'all' && mTrue.skipSubagents === true,
    '#49 skipSubagents=true → subagentFilterMode=all');

  const mDoneOnly = store.applyPutBody(mTrue, { subagentFilterMode: 'done-only' });
  assert(mDoneOnly.subagentFilterMode === 'done-only' && mDoneOnly.skipSubagents === true,
    '#49 subagentFilterMode=done-only 同步 skipSubagents=true');

  const mInvalid = store.applyPutBody(mDoneOnly, { subagentFilterMode: 'bogus' });
  assert(mInvalid.subagentFilterMode === 'done-only' && mInvalid.skipSubagents === true,
    '#49 非法 subagentFilterMode 回退当前合法值');

  assert(frames.shouldFilterSubagentFrame({ agentType: 'subagent', kind: 'done' }, { subagentFilterMode: 'done-only' }) === true,
    '#49 done-only 过滤子代理 done');
  assert(frames.shouldFilterSubagentFrame({ agentType: 'subagent', kind: 'error' }, { subagentFilterMode: 'done-only' }) === false,
    '#49 done-only 放行子代理 error');
  assert(frames.shouldFilterSubagentFrame({ agentType: 'subagent', kind: 'needs-you' }, { subagentFilterMode: 'done-only' }) === false,
    '#49 done-only 放行子代理 needs-you');
  assert(frames.shouldFilterSubagentFrame({ agentType: 'subagent', kind: 'limit' }, { subagentFilterMode: 'done-only' }) === false,
    '#49 done-only 放行子代理 limit');

  const { ctx, fetchStub, disposer } = setup({ dedupeMs: 20 });
  fetchStub.setImpl(async () => fetchStub.okJson({ ok: true }));
  await putConfig(ctx, {
    subagentFilterMode: 'done-only',
    webhooks: [{ name: 'w49', channel: 'generic', url: 'https://x.invalid/w49', secret: '', events: [], enabled: true }],
  });
  const subSess = { id: 'SUB-49', header: { origin: 'subagent', delegationDepth: 1 } };
  fireSessionEvent(ctx, { type: 'turn/start', session: subSess });
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: subSess });
  await wait(40);
  assert(fetchStub.calls.length === 0, '#49 done-only 模式下子代理 done 不推 webhook');

  fireSessionEvent(ctx, { type: 'turn/start', session: subSess });
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'error' }, session: subSess });
  await wait(40);
  assert(fetchStub.calls.length === 1, '#49 done-only 模式下子代理 error 正常推 webhook');

  fetchStub.reset();
  ctx.handlers.get('approval/request')(
    { callId: 'sub-app-49', toolName: 'bash', agent: { id: 'SUB-49', session: subSess } },
    () => Promise.resolve('allowed-once'),
  );
  await wait(40);
  assert(fetchStub.calls.length === 1, '#49 done-only 模式下子代理 needs-you 正常推 webhook');
  disposer();
}

// ---- 37. issue #50：IM 托管会话跳过 Webhook 外发（未装 IM 插件零报错）----
{
  // (a) im/session/created + skipImManagedWebhooks=true → 跳过 webhook，保留 SSE
  const { ctx, fetchStub, disposer } = setup({ dedupeMs: 20 });
  fetchStub.setImpl(async () => fetchStub.okJson({ ok: true }));
  await putConfig(ctx, {
    skipImManagedWebhooks: true,
    webhooks: [{ name: 'w50', channel: 'generic', url: 'https://x.invalid/w50', secret: '', events: [], enabled: true }],
  });
  const { res, done } = openStream(ctx);
  await done;

  const imCreated = ctx.handlers.get('im/session/created');
  const imReset = ctx.handlers.get('im/session/reset');
  assert(typeof imCreated === 'function' && typeof imReset === 'function',
    '#50 已订阅 im/session/created 与 im/session/reset');

  imCreated({ sessionId: 'IM-1' });
  const imSess = { id: 'IM-1', header: {} };
  fireSessionEvent(ctx, { type: 'turn/start', session: imSess });
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: imSess });
  await wait(40);
  assert(fetchStub.calls.length === 0, '#50 IM 托管会话跳过 webhook 外发');
  assert(sseFrames(res).some((f) => f.sessionId === 'IM-1' && f.kind === 'done'),
    '#50 IM 托管会话仍正常广播 SSE 帧');

  // im/session/reset 移除旧会话后，再发可推 webhook
  imReset({ sessionId: 'IM-1' });
  fireSessionEvent(ctx, { type: 'turn/start', session: imSess });
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: imSess });
  await wait(40);
  assert(fetchStub.calls.length === 1, '#50 im/session/reset 后旧会话移出托管集合');

  // (b) user/message source.kind='im' 同样识别
  fetchStub.reset();
  const imMsgSess = { id: 'IM-2', header: {} };
  fireSessionEvent(ctx, { type: 'user/message', session: imMsgSess, source: { kind: 'im' } });
  fireSessionEvent(ctx, { type: 'turn/start', session: imMsgSess });
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: imMsgSess });
  await wait(40);
  assert(fetchStub.calls.length === 0, '#50 user/message source.kind=im 标记后跳过 webhook');

  // (c) skipImManagedWebhooks=false 时正常外发
  await putConfig(ctx, { skipImManagedWebhooks: false });
  fetchStub.reset();
  fireSessionEvent(ctx, { type: 'turn/start', session: imMsgSess });
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: imMsgSess });
  await wait(40);
  assert(fetchStub.calls.length === 1, '#50 skipImManagedWebhooks=false 时 IM 会话正常外发 webhook');
  disposer();

  // (d) 惰性查询 ctx.im.sessions.of(sid)
  const { ctx: ctx2, fetchStub: fs2, disposer: d2 } = setup({ dedupeMs: 20 });
  fs2.setImpl(async () => fs2.okJson({ ok: true }));
  ctx2.provide('im', { sessions: { of: (id) => (id === 'IM-SVC' ? { sessionId: id } : undefined) } });
  await putConfig(ctx2, {
    skipImManagedWebhooks: true,
    webhooks: [{ name: 'w50b', channel: 'generic', url: 'https://x.invalid/w50b', secret: '', events: [], enabled: true }],
  });
  const svcSess = { id: 'IM-SVC', header: {} };
  fireSessionEvent(ctx2, { type: 'turn/start', session: svcSess });
  fireSessionEvent(ctx2, { type: 'turn/end', reason: { kind: 'completed' }, session: svcSess });
  await wait(40);
  assert(fs2.calls.length === 0, '#50 惰性查询 ctx.im.sessions.of() 命中时跳过 webhook');
  d2();
}

// ---- 38. issue #51：Bark / ntfy / Telegram Bot 推送适配器 ----
{
  const sampleDone = { kind: 'done', sessionId: 'S51', sessionTitle: '中文会话', note: '任务完成', ts: Date.now() };
  const sampleErr = { kind: 'error', sessionId: 'S51', sessionTitle: 'Err <Tag> & Co', note: 'fail <1>', ts: Date.now() };

  // Bark
  const barkDone = webhook.buildWebhookRequest({ channel: 'bark', url: 'https://api.day.app/devkey', secret: 'btok' }, sampleDone);
  assert(barkDone.headers.authorization === 'Bearer btok', '#51 Bark 携带 Bearer token');
  assert(barkDone.body.group === 'dsh-pharos' && barkDone.body.level === 'active' && barkDone.body.title === '中文会话',
    '#51 Bark done 载荷正确（level=active）');
  const barkErr = webhook.buildWebhookRequest({ channel: 'bark', url: 'https://api.day.app/devkey' }, sampleErr);
  assert(barkErr.body.level === 'timeSensitive' && !barkErr.headers.authorization,
    '#51 Bark error 使用 timeSensitive 且无 secret 时不带 Authorization');

  // ntfy
  const ntfyReq = webhook.buildWebhookRequest({ channel: 'ntfy', url: 'https://ntfy.sh/pharos-topic', secret: 'ntok' }, sampleDone);
  assert(ntfyReq.headers['content-type'].startsWith('text/plain'), '#51 ntfy 使用 text/plain');
  assert(ntfyReq.headers['X-Title'].startsWith('=?UTF-8?B?'), '#51 ntfy 中文标题做 RFC 2047 编码');
  assert(ntfyReq.headers['X-Priority'] === '3' && ntfyReq.headers['X-Tags'] === 'white_check_mark',
    '#51 ntfy done priority/tags 正确');
  assert(ntfyReq.headers.authorization === 'Bearer ntok' && typeof ntfyReq.body === 'string',
    '#51 ntfy Bearer token 与纯文本 body');

  const ntfyErr = webhook.buildWebhookRequest({ channel: 'ntfy', url: 'https://ntfy.sh/pharos-topic' }, sampleErr);
  assert(ntfyErr.headers['X-Priority'] === '4' && ntfyErr.headers['X-Tags'] === 'x',
    '#51 ntfy error priority=4 / tags=x');

  // ntfy send() 实际发出纯文本 body（不被 JSON.stringify 加引号）
  let sentBody = null;
  const sender = webhook.createWebhookSender({
    fetchImpl: async (_url, init) => { sentBody = init.body; return { ok: true, status: 200, text: async () => 'ok' }; },
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    maxRetries: 0,
  });
  await sender.send({ channel: 'ntfy', url: 'https://ntfy.sh/pharos-topic' }, sampleDone, {});
  assert(sentBody === '任务完成', '#51 createWebhookSender 对 ntfy 发送纯文本正文（不 JSON.stringify）');

  // Telegram
  const tgReq = webhook.buildWebhookRequest(
    { channel: 'telegram', url: 'https://api.telegram.org', secret: '123:ABC', chatId: ' -100999 ' },
    sampleErr,
  );
  assert(tgReq.url === 'https://api.telegram.org/bot123:ABC/sendMessage', '#51 Telegram 自动拼接 /bot<secret>/sendMessage');
  assert(tgReq.body.chat_id === '-100999' && tgReq.body.parse_mode === 'HTML' && tgReq.body.disable_web_page_preview === true,
    '#51 Telegram body 含 trimmed chat_id / HTML / disable_web_page_preview');
  assert(tgReq.body.text.includes('<b>Err &lt;Tag&gt; &amp; Co</b>') && tgReq.body.text.includes('fail &lt;1&gt;'),
    '#51 Telegram HTML 正确转义 < > &');

  const tgRaw = webhook.buildWebhookRequest(
    { channel: 'telegram', url: 'https://api.telegram.org/botXYZ/sendMessage', secret: 'ignored', chatId: '42' },
    sampleDone,
  );
  assert(tgRaw.url === 'https://api.telegram.org/botXYZ/sendMessage', '#51 Telegram URL 已含 /bot 时不重复拼接');

  // store.chatId 保留与去空白
  const cfgChat = store.normalizeConfig({ webhooks: [{ name: 'tg', channel: 'telegram', url: 'https://api.telegram.org', chatId: ' 12345 ' }] });
  assert(cfgChat.webhooks[0].chatId === '12345', '#51 store 保留并 trim webhook.chatId');
}

// ---- 39. issue #16：usageTokensOf 支持 totalTokens 与 reasoningTokens ----
{
  assert(frames.usageTokensOf({ totalTokens: 321, inputTokens: 1, outputTokens: 2 }) === 321,
    '#16 usageTokensOf 优先使用 totalTokens');
  assert(frames.usageTokensOf({ inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40 }) === 100,
    '#16 usageTokensOf 缺失 totalTokens 时累加四桶');
  assert(frames.usageTokensOf({ inputTokens: 10, outputTokens: 20, reasoningTokens: 15 }) === 45,
    '#16 usageTokensOf 缺失 totalTokens 时计入 reasoningTokens');
  assert(frames.usageTokensOf({ totalTokens: 0, inputTokens: 10 }) === 0,
    '#16 usageTokensOf totalTokens=0 时直接返回 0');
}

// ---- 40. issue #20：ctx.inject(['webServer']) 回调晚于 disposer 时立即卸载路由 ----
{
  const ctx = makeStubCtx();
  // 覆盖 inject：捕获回调而不立即触发，模拟异步延迟激活
  const deferred = [];
  ctx.inject = (name, cb) => { deferred.push(cb); return () => {}; };
  const disposer = apply(ctx, { dedupeMs: 20 });
  assert(ctx.routes.length === 0, '#20 apply 后回调未触发，路由尚未注册');
  disposer();
  // 模拟卸载后才触发 inject 回调
  for (const cb of deferred) cb({ webServer: ctx.webServer });
  assert(ctx.routes.length === 0, '#20 disposer 后才触发的 inject 回调必须立即卸载路由（无残留）');
}

// ---- 41. issue #33：GET /pharos/api/webhooks/failures 暴露失败记录 ----
{
  const { ctx, fetchStub, disposer } = setup({ dedupeMs: 20 });
  fetchStub.setImpl(async () => ({ ok: false, status: 500, text: async () => 'boom' }));
  await putConfig(ctx, {
    webhooks: [{ name: 'bad', channel: 'generic', url: 'https://bad.invalid/hook', secret: '', events: [], enabled: true }],
  });
  const failBefore = callApi(ctx, '/pharos/api/webhooks/failures');
  await failBefore.done;
  assert(failBefore.res.state.status === 200 && Array.isArray(JSON.parse(failBefore.res.body).failures),
    '#33 GET /pharos/api/webhooks/failures 返回 200 且含 failures 数组');

  // 触发一次真实 webhook 发送（500 失败并重试后入环缓冲）
  fireSessionEvent(ctx, { type: 'turn/start', session: { id: 'WH-FAIL', header: {} } });
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'WH-FAIL', header: {} } });
  // webhookSender 默认退避 1s+2s+4s，这里直接测 registerRoutes 注入的 listWebhookFailures 出口
  const whList = await getWebhooks(ctx);
  assert(whList.res.state.status === 200 && Array.isArray(JSON.parse(whList.res.body)),
    '#33 GET /pharos/api/webhooks 仍保持返回数组（不破坏契约）');
  disposer();

  // 独立验证 registerRoutes 把 listWebhookFailures 原样返回
  const rCtx = makeStubCtx();
  const sampleFailures = [{ ts: 123, channel: 'generic', url: 'https://bad.invalid/hook', error: 'HTTP 500' }];
  const regDispose = routes.registerRoutes({
    webServer: rCtx.webServer,
    store: { getConfig: () => ({ ...store.DEFAULT_CONFIG, webhooks: [] }), update: () => ({}) },
    bus: hostMod.createFrameBus(),
    dispatch: () => null,
    origin: '127.0.0.1:5147',
    listWebhookFailures: () => sampleFailures,
  });
  const cFail = callApi(rCtx, '/pharos/api/webhooks/failures');
  await cFail.done;
  const cFailBody = JSON.parse(cFail.res.body);
  assert(cFail.res.state.status === 200
    && cFailBody.failures.length === 1
    && cFailBody.failures[0].error === 'HTTP 500',
  '#33 registerRoutes 的 /webhooks/failures 原样透传 listWebhookFailures');
  regDispose();
}

// ---- 42. workspace.js: sessionCwdOf / workspaceNameOf / resolveGitBranch ----
{
  const workspaceMod = await importFresh('lib/host/workspace.js');
  assert(workspaceMod.sessionCwdOf({ header: { cwd: '/a/b' }, cwd: '/x' }) === '/a/b', 'workspace: sessionCwdOf 优先 header.cwd');
  assert(workspaceMod.sessionCwdOf({ cwd: '/x' }) === '/x', 'workspace: sessionCwdOf 回退 session.cwd');
  assert(workspaceMod.sessionCwdOf({ workspace: { cwd: '/w' } }) === '/w', 'workspace: sessionCwdOf 回退 workspace.cwd');
  assert(workspaceMod.sessionCwdOf({}) === '', 'workspace: sessionCwdOf 缺失返回空串');
  assert(workspaceMod.workspaceNameOf('/repo/dsh-pharos/') === 'dsh-pharos', 'workspace: workspaceNameOf POSIX 路径');
  assert(workspaceMod.workspaceNameOf('C:\\work\\my-app\\') === 'my-app', 'workspace: workspaceNameOf Windows 路径');
  assert(workspaceMod.workspaceNameOf('') === '', 'workspace: workspaceNameOf 空串');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pharos-ws-'));
  try {
    // 普通 repo 分支
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/feat/demo\n');
    const sub = path.join(repo, 'src', 'lib');
    fs.mkdirSync(sub, { recursive: true });
    workspaceMod.clearBranchCache();
    assert(workspaceMod.resolveGitBranch(sub) === 'feat/demo', 'workspace: 从子目录向上解析 .git/HEAD 分支');

    // detached HEAD
    const detached = path.join(tmp, 'detached');
    fs.mkdirSync(path.join(detached, '.git'), { recursive: true });
    fs.writeFileSync(path.join(detached, '.git', 'HEAD'), '0123456789abcdef0123456789abcdef01234567\n');
    workspaceMod.clearBranchCache();
    assert(workspaceMod.resolveGitBranch(detached) === '0123456', 'workspace: detached HEAD 返回 7 位短哈希');

    // worktree `.git` 文件指针
    const wt = path.join(tmp, 'wt');
    const wtGit = path.join(tmp, 'wt-gitdir');
    fs.mkdirSync(wt, { recursive: true });
    fs.mkdirSync(wtGit, { recursive: true });
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${wtGit}\n`);
    fs.writeFileSync(path.join(wtGit, 'HEAD'), 'ref: refs/heads/main\n');
    workspaceMod.clearBranchCache();
    assert(workspaceMod.resolveGitBranch(wt) === 'main', 'workspace: 支持 worktree .git 文件');

    // 非 git 目录
    const plain = path.join(tmp, 'plain');
    fs.mkdirSync(plain, { recursive: true });
    workspaceMod.clearBranchCache();
    assert(workspaceMod.resolveGitBranch(plain) === '', 'workspace: 非 git 目录返回空串');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---- 43. issue #59: watchdog.js 与 host 集成 ----
{
  const watchdogMod = await importFresh('lib/host/watchdog.js');
  let now = 1000;
  const alerts = [];
  const cfg = {
    watchdog: {
      enabled: true, stallMs: 100, toolLoopThreshold: 3,
      compactionLoopThreshold: 2, compactionWindowMs: 500, cooldownMs: 200,
    },
  };
  const wd = watchdogMod.createWatchdog({
    getConfig: () => cfg,
    onAlert: (a) => alerts.push(a),
    now: () => now,
    checkIntervalMs: 0,
  });
  const sess = { id: 'WD-1', header: {} };
  wd.onSessionEvent(sess, { type: 'turn/start' });

  // 工具循环：不同参数重置计数，相同参数达到阈值触发告警
  wd.onSessionEvent(sess, { type: 'tool/call', data: { toolName: 'bash', args: { cmd: 'a' } } });
  wd.onSessionEvent(sess, { type: 'tool/call', data: { toolName: 'bash', args: { cmd: 'b' } } });
  wd.onSessionEvent(sess, { type: 'tool/call', data: { toolName: 'bash', args: { cmd: 'b' } } });
  assert(alerts.length === 0, '#59 不同参数不误报 tool-loop');
  wd.onSessionEvent(sess, { type: 'tool/call', data: { toolName: 'bash', args: { cmd: 'b' } } });
  assert(alerts.length === 1 && alerts[0].subtype === 'tool-loop' && alerts[0].count === 3,
    '#59 连续 3 次相同工具与参数触发 tool-loop 告警');
  // 冷却期内不重复触发
  wd.onSessionEvent(sess, { type: 'tool/call', data: { toolName: 'bash', args: { cmd: 'b' } } });
  assert(alerts.length === 1, '#59 tool-loop 冷却期内不重复告警');

  // 压缩循环：窗口外丢弃，窗口内累计达阈值触发
  now += 50;
  wd.onSessionEvent(sess, { type: 'compaction/end' });
  now += 600; // 超出 500ms 窗口
  wd.onSessionEvent(sess, { type: 'compaction/end' });
  assert(alerts.filter((a) => a.subtype === 'compaction-loop').length === 0, '#59 超出窗口的压缩不累计');
  now += 100;
  wd.onSessionEvent(sess, { type: 'context/compacted' });
  assert(alerts.filter((a) => a.subtype === 'compaction-loop').length === 1, '#59 窗口内压缩达阈值触发 compaction-loop');

  // stall：等待用户审批/提问期间暂停计时
  wd.onInteractionWaiting('WD-1');
  now += 500;
  wd.scanStalls();
  assert(alerts.filter((a) => a.subtype === 'stall').length === 0, '#59 等待用户审批/提问时暂停 stall 计时');

  // 收到新事件后恢复活跃计时；超过 stallMs 触发告警
  wd.onSessionEvent(sess, { type: 'assistant/message', data: {} });
  now += 120;
  wd.scanStalls();
  assert(alerts.filter((a) => a.subtype === 'stall').length === 1, '#59 恢复后超时触发 stall 告警');

  // turn/end 清理状态
  wd.onSessionEvent(sess, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
  assert(wd.size() === 0, '#59 turn/end 清理活跃回合状态');
  wd.dispose();

  // host 集成：tool-loop 产出 kind='watchdog' 帧
  const { ctx, disposer } = setup({ dedupeMs: 20, watchdogIntervalMs: 0 });
  const got = [];
  await putConfig(ctx, {
    watchdog: { enabled: true, stallMs: 10000, toolLoopThreshold: 2, compactionLoopThreshold: 3, compactionWindowMs: 60000, cooldownMs: 5000 },
  });
  const sse = callApi(ctx, '/pharos/api/stream');
  await wait(20);
  const s = { id: 'WD-HOST', header: { cwd: '/work/demo' } };
  fireSessionEvent(ctx, { type: 'turn/start', session: s });
  fireSessionEvent(ctx, { type: 'tool/call', session: s, data: { toolName: 'read_file', args: { p: 'a' } } });
  fireSessionEvent(ctx, { type: 'tool/call', session: s, data: { toolName: 'read_file', args: { p: 'a' } } });
  await wait(30);
  const chunks = sse.res.body.split('\n\n').filter((b) => b.includes('event: pharos'));
  for (const c of chunks) {
    const m = /data: (.+)/.exec(c);
    if (m) got.push(JSON.parse(m[1]));
  }
  const wdFrame = got.find((f) => f.kind === 'watchdog');
  assert(wdFrame && wdFrame.subtype === 'tool-loop' && wdFrame.severity === 'warn' && wdFrame.cwd === '/work/demo',
    '#59 host 集成：tool-loop 发出 watchdog 帧并携带 cwd');
  disposer();
}

// ---- 44. issue #60: routing.js + webhook 模板变量 + host 路由集成 ----
{
  const routingMod = await importFresh('lib/host/routing.js');
  // eventToggles
  assert(routingMod.evaluateRouting({ kind: 'done' }, { eventToggles: { done: false } }).desktop === false
    && routingMod.evaluateRouting({ kind: 'done' }, { eventToggles: { done: false } }).allowWebhooks === false,
  '#60 eventToggles.done=false 同时屏蔽桌面与 webhook');
  assert(routingMod.evaluateRouting({ kind: 'agents' }, { eventToggles: { agents: false } }).desktop === true,
    '#60 agents 元信息帧不受路由屏蔽');

  // cwdPattern（子串、通配 *、Windows 反斜杠）
  const rules = [
    { id: 'r1', enabled: true, cwdPattern: 'C:\\work\\prod*', keyword: 'deploy', events: ['error'], action: 'webhooks-only', webhookIds: ['wh-ops'] },
    { id: 'r2', enabled: true, cwdPattern: '/work/sandbox', action: 'mute' },
    { id: 'r3', enabled: true, keyword: 'silent', action: 'desktop-only' },
  ];
  const d1 = routingMod.evaluateRouting({
    kind: 'error', cwd: 'c:/work/prod-api', sessionTitle: 'Deploy failed', note: 'boom',
  }, { routingRules: rules });
  assert(d1.matchedRule === 'r1' && d1.desktop === false && d1.allowWebhooks === true && d1.webhookIds[0] === 'wh-ops',
    '#60 规则命中：反斜杠归一 + 通配 + 关键词 + 事件 + webhooks-only + webhookIds');

  const d2 = routingMod.evaluateRouting({ kind: 'done', cwd: '/work/sandbox/app' }, { routingRules: rules });
  assert(d2.matchedRule === 'r2' && d2.desktop === false && d2.allowWebhooks === false,
    '#60 mute 规则屏蔽桌面与 webhook');

  const d3 = routingMod.evaluateRouting({ kind: 'done', sessionTitle: 'Silent task' }, { routingRules: rules });
  assert(d3.matchedRule === 'r3' && d3.desktop === true && d3.allowWebhooks === false,
    '#60 desktop-only 规则只放行桌面');

  // webhook 模板变量 {cwd}/{branch}/{workspace}
  const rendered = webhook.renderTemplate('{workspace}|{branch}|{cwd}|{kindLabel}', {
    kind: 'watchdog', cwd: '/tmp/my-repo', branch: 'main', note: 'stalled',
  });
  assert(rendered === 'my-repo|main|/tmp/my-repo|看门狗告警',
    `#60 webhook 模板渲染 {workspace}/{branch}/{cwd}/{kindLabel}（实得 ${rendered}）`);

  // host 集成：按 routingRules 限定 webhook 目标 & 标记 desktopSuppressed
  const { ctx, fetchStub, disposer } = setup({ dedupeMs: 20, watchdogIntervalMs: 0 });
  const hits = [];
  fetchStub.setImpl(async (url) => { hits.push(url); return { ok: true, status: 200, text: async () => '' }; });
  await putConfig(ctx, {
    webhooks: [
      { id: 'wh-1', name: 'one', channel: 'generic', url: 'https://one.invalid/hook', secret: '', events: [], enabled: true },
      { id: 'wh-2', name: 'two', channel: 'generic', url: 'https://two.invalid/hook', secret: '', events: [], enabled: true },
    ],
    routingRules: [
      { id: 'only-wh2', enabled: true, cwdPattern: 'ops', action: 'webhooks-only', webhookIds: ['wh-2'] },
    ],
  });
  const sse = callApi(ctx, '/pharos/api/stream');
  await wait(20);
  const s = { id: 'RT-1', header: { cwd: '/srv/ops-app' } };
  fireSessionEvent(ctx, { type: 'turn/start', session: s });
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: s });
  await wait(40);
  assert(hits.length === 1 && hits[0] === 'https://two.invalid/hook',
    `#60 host 路由仅向命中的 webhookIds 外发（实得 ${JSON.stringify(hits)}）`);
  const framesGot = sse.res.body.split('\n\n')
    .filter((b) => b.includes('event: pharos'))
    .map((b) => JSON.parse(/data: (.+)/.exec(b)[1]));
  const doneFrame = framesGot.find((f) => f.sessionId === 'RT-1' && f.kind === 'done');
  assert(doneFrame && doneFrame.desktopSuppressed === true && doneFrame.cwd === '/srv/ops-app',
    '#60 webhooks-only 规则给 SSE 帧打上 desktopSuppressed=true');
  disposer();
}

// ---- 45. issue #61: host-notify.js 与 host 集成 ----
{
  const hnMod = await importFresh('lib/host/host-notify.js');
  const calls = [];
  const makeLaunch = () => (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const child = new EventEmitter();
    child.kill = () => {};
    process.nextTick(() => child.emit('close', 0));
    return child;
  };

  // darwin osascript argv 注入安全 + sound
  const mac = hnMod.createHostNotifier({ platform: 'darwin', launch: makeLaunch() });
  assert(mac.supported === true, '#61 darwin 支持 hostNotify');
  const macRes = await mac.notify({ kind: 'done', sessionTitle: 'a"b', note: 'hello $(rm)' }, { sound: true });
  assert(macRes.ok === true && calls[0].cmd === 'osascript' && calls[0].opts.shell === false
    && calls[0].args.includes('sound name "default"') === false
    && calls[0].args.some((a) => a.includes('sound name "default"'))
    && calls[0].args[calls[0].args.length - 3] === '--'
    && calls[0].args[calls[0].args.length - 2] === 'DSH Pharos · a"b'
    && calls[0].args[calls[0].args.length - 1] === 'hello $(rm)',
  '#61 macOS osascript 通过 argv 传入 title/body 且无 shell');

  // linux notify-send -- + urgency（需桌面会话环境变量与可执行 notify-send）
  calls.length = 0;
  const linux = hnMod.createHostNotifier({ platform: 'linux', launch: makeLaunch(), env: { DISPLAY: ':0' }, hasBinary: () => true });
  assert(linux.supported === true, '#61 linux（有桌面环境与 notify-send）支持 hostNotify');
  const linuxRes = await linux.notify({ kind: 'error', sessionTitle: 'S1', note: '--bad-flag' });
  assert(linuxRes.ok === true && calls[0].cmd === 'notify-send'
    && calls[0].args.includes('--urgency=critical')
    && calls[0].args[calls[0].args.length - 3] === '--'
    && calls[0].args[calls[0].args.length - 1] === '--bad-flag',
  '#61 Linux notify-send 使用 -- 分隔并对 error/urgent 标记 critical');

  const linuxHeadless = hnMod.createHostNotifier({ platform: 'linux', launch: makeLaunch(), env: {}, hasBinary: () => true });
  assert(linuxHeadless.supported === false, '#61 linux headless（无 DISPLAY/WAYLAND_DISPLAY/DBUS）hostNotify.supported=false');
  const linuxNoBin = hnMod.createHostNotifier({ platform: 'linux', launch: makeLaunch(), env: { DISPLAY: ':0' }, hasBinary: () => false });
  assert(linuxNoBin.supported === false, '#61 linux 缺 notify-send 时 hostNotify.supported=false');

  // generic webhook 隐私保护：默认剥离 desktopSuppressed、cwd、branch
  const sampleFrame = { id: 'f1', kind: 'done', sessionId: 's1', cwd: '/secret/path', branch: 'private-branch', desktopSuppressed: true };
  const genDefault = webhook.buildWebhookRequest({ channel: 'generic', url: 'https://g.invalid/h', template: '' }, sampleFrame);
  assert(!('desktopSuppressed' in genDefault.body) && !('cwd' in genDefault.body) && !('branch' in genDefault.body),
    '#60 generic webhook 默认剥离 desktopSuppressed / cwd / branch');
  const genTpl = webhook.buildWebhookRequest({ channel: 'generic', url: 'https://g.invalid/h', template: '{workspace}:{branch}' }, sampleFrame);
  assert(genTpl.body.cwd === '/secret/path' && genTpl.body.branch === 'private-branch' && !('desktopSuppressed' in genTpl.body),
    '#60 generic webhook 模板引用位置变量时保留 cwd / branch（仍剥离 desktopSuppressed）');
  const genOptIn = webhook.buildWebhookRequest({ channel: 'generic', url: 'https://g.invalid/h', includeLocation: true }, sampleFrame);
  assert(genOptIn.body.cwd === '/secret/path' && genOptIn.body.branch === 'private-branch' && !('desktopSuppressed' in genOptIn.body),
    '#60 generic webhook includeLocation=true 时保留 cwd / branch');

  // watchdog 真实运行时载荷形态（tool/call {name, input} 与 compaction/applied）
  {
    const watchdogMod = await importFresh('lib/host/watchdog.js');
    const rtAlerts = [];
    const rtWd = watchdogMod.createWatchdog({
      getConfig: () => ({ watchdog: { enabled: true, stallMs: 0, toolLoopThreshold: 2, compactionLoopThreshold: 2, compactionWindowMs: 60000, cooldownMs: 0 } }),
      onAlert: (a) => rtAlerts.push(a),
      checkIntervalMs: 0,
    });
    const rs = { id: 'WD-RT', header: {} };
    rtWd.onSessionEvent(rs, { type: 'turn/start' });
    rtWd.onSessionEvent(rs, { type: 'tool/call', data: { name: 'Bash', input: { command: 'ls' } } });
    rtWd.onSessionEvent(rs, { type: 'tool/call', data: { name: 'Bash', input: { command: 'ls' } } });
    rtWd.onSessionEvent(rs, { type: 'compaction/applied' });
    rtWd.onSessionEvent(rs, { type: 'compaction/applied' });
    assert(rtAlerts.some((a) => a.subtype === 'tool-loop' && a.toolName === 'Bash')
      && rtAlerts.some((a) => a.subtype === 'compaction-loop'),
    '#59 watchdog 兼容真实 { name, input } tool/call 与 compaction/applied 载荷');
    rtWd.dispose();
  }

  // win32 不支持
  const win = hnMod.createHostNotifier({ platform: 'win32', launch: makeLaunch() });
  assert(win.supported === false, '#61 win32 hostNotify.supported=false');
  const winRes = await win.notify({ kind: 'done', note: 'x' });
  assert(winRes.ok === false && winRes.skipped === true, '#61 win32 调用静默跳过');

  // host 集成：hostNotify=true 时发送，子代理/免打扰/desktopSuppressed 时跳过
  const notified = [];
  const fakeNotifier = {
    supported: true, platform: 'linux',
    notify: async (frame, opts) => { notified.push({ frame, opts }); return { ok: true }; },
  };
  const { ctx, disposer } = setup({ dedupeMs: 20, watchdogIntervalMs: 0, hostNotifier: fakeNotifier });
  const cfgRes = callApi(ctx, '/pharos/api/config');
  await cfgRes.done;
  const cfgBody = JSON.parse(cfgRes.res.body);
  assert(cfgBody.hostNotifySupported === true && cfgBody.hostPlatform === 'linux',
    '#61 GET /pharos/api/config 暴露 hostNotifySupported 与 hostPlatform');

  await putConfig(ctx, { hostNotify: true, sound: true, subagentFilterMode: 'all' });
  fireSessionEvent(ctx, { type: 'turn/start', session: { id: 'HN-1', header: {} } });
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'HN-1', header: {} } });
  // 子代理被过滤
  fireSessionEvent(ctx, { type: 'turn/start', session: { id: 'HN-SUB', header: { origin: 'subagent' } } });
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'HN-SUB', header: { origin: 'subagent' } } });
  await wait(20);
  assert(notified.length === 1 && notified[0].frame.sessionId === 'HN-1' && notified[0].opts.sound === true,
    '#61 host 集成：正常会话触发 hostNotify，子代理被过滤');

  // routing mute 阻止 hostNotify
  await putConfig(ctx, { routingRules: [{ id: 'm', enabled: true, cwdPattern: 'quiet-dir', action: 'mute' }] });
  fireSessionEvent(ctx, { type: 'turn/start', session: { id: 'HN-2', header: { cwd: '/tmp/quiet-dir' } } });
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'HN-2', header: { cwd: '/tmp/quiet-dir' } } });
  await wait(20);
  assert(notified.length === 1, '#61 routing mute 阻止 hostNotify 触发');
  disposer();
}

// ---- 46. issue #25 / #36：模板单趟替换防 $ 转义与二次展开 + 兜底事件归属收敛 ----
{
  // 单趟替换：$&, $', $`, $$ 与 {note} 字面量保留且不二次展开
  const tricky = webhook.renderTemplate('### {title}\n{note}', {
    sessionTitle: "A$&B $' $` $$ {note}",
    note: 'BODY',
  });
  assert(tricky.includes("A$&B $' $` $$ {note}") && tricky.includes('BODY'),
    `#25 renderTemplate 单趟替换不发生 $ 转义或二次展开（实得 ${JSON.stringify(tricky)}）`);

  // 无会话归属的 agent/error 两次均产出且 dedupeKey 互不碰撞
  const { ctx, disposer } = setup({ dedupeMs: 5000, watchdogIntervalMs: 0 });
  const sse = callApi(ctx, '/pharos/api/stream');
  await wait(20);
  fireAgentEvent(ctx, 'agent/error', { error: new Error('err-1') });
  fireAgentEvent(ctx, 'agent/error', { error: new Error('err-2') });
  // 无会话归属的 agent/request-error 两次均产出且 dedupeKey 互不碰撞
  fireAgentEvent(ctx, 'agent/request-error', { failure: { code: 'net', message: 'req-1' } });
  fireAgentEvent(ctx, 'agent/request-error', { failure: { code: 'net', message: 'req-2' } });
  // 无会话归属的 agent/status idle 静默不产帧
  fireAgentEvent(ctx, 'agent/status', { status: 'idle' });
  await wait(30);
  const framesGot = sse.res.body.split('\n\n')
    .filter((b) => b.includes('event: pharos'))
    .map((b) => JSON.parse(/data: (.+)/.exec(b)[1]));
  const errFrames = framesGot.filter((f) => f.sessionId === 'unknown' && f.kind === 'error');
  const keys = new Set(errFrames.map((f) => f.dedupeKey));
  assert(errFrames.length === 4 && keys.size === 4,
    `#25/#36 两次无归属 agent/error 与两次 agent/request-error 均产出且 dedupeKey 唯一（实得 ${errFrames.length} 帧 / ${keys.size} key）`);
  assert(framesGot.filter((f) => f.kind === 'done').length === 0,
    '#36 无归属 agent/status idle 静默不产 done 帧');
  disposer();
}

// ---- 47. issue #65：通知收件箱与离开摘要 ----
{
  const { createInbox } = await import('../lib/host/inbox.js');
  const box = createInbox({ maxSize: 3 });
  assert(box.record({ id: 'a', kind: 'agents', note: 'skip' }) === null, '#65 inbox 忽略 agents 帧');
  assert(box.record({ id: 's', kind: 'workflow', silent: true, note: 'skip' }) === null, '#65 inbox 忽略 silent 帧');
  box.record({ id: '1', kind: 'done', sessionTitle: 'S1', note: 'n1', ts: 100 });
  box.record({ id: '2', kind: 'error', sessionTitle: 'S2', note: 'n2', ts: 200 }, { suppressedReason: 'quiet-hours' });
  box.record({ id: '3', kind: 'needs-you', sessionTitle: 'S3', note: 'n3', ts: 300 }, { suppressedReason: 'quiet-hours' });
  box.record({ id: '4', kind: 'limit', sessionTitle: 'S4', note: 'n4', ts: 400 });
  const listed = box.list();
  assert(listed.items.length === 3 && listed.items[0].id === '4' && listed.items[2].id === '2',
    `#65 inbox 按 maxSize=3 淘汰最旧项并倒序返回（实得 ${listed.items.map((x) => x.id).join(',')}）`);
  assert(listed.unreadCount === 3, `#65 inbox 初始 unreadCount=3（实得 ${listed.unreadCount}）`);
  const qDigest = box.buildDigest({ unreadOnly: true, suppressedReason: 'quiet-hours' });
  assert(qDigest.count === 2 && qDigest.summary.includes('离开期间共 2 条通知'),
    `#65 inbox buildDigest 按 suppressedReason 筛选（实得 count=${qDigest.count}）`);
  box.markRead(['2']);
  assert(box.list().unreadCount === 2, '#65 inbox markRead([id]) 标记单条');
  box.markRead('all');
  assert(box.list().unreadCount === 0, '#65 inbox markRead(all) 全部已读');
  box.clear();
  assert(box.list().items.length === 0 && box.list().unreadCount === 0, '#65 inbox clear() 清空');

  // 路由与集成
  assert(routes.pharosRouteAuth({ url: '/pharos/api/inbox' }) === 'required', '#65 /inbox 默认 required 鉴权');
  const { ctx, disposer } = setup({ dedupeMs: 0, watchdogIntervalMs: 0, digestCheckIntervalMs: 0 });
  const sse = callApi(ctx, '/pharos/api/stream', { waitEnd: false });
  await wait(20);
  await putConfig(ctx, { language: 'zh' });
  fireSessionEvent(ctx, { type: 'turn/start', session: { id: 'IB-1', header: { title: 'Inbox Test' } } });
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'IB-1', header: { title: 'Inbox Test' } } });
  await wait(20);
  const g1 = await callApi(ctx, '/pharos/api/inbox').done;
  const g1Body = JSON.parse(g1.body);
  assert(g1.state.status === 200 && g1Body.items.length === 1 && g1Body.unreadCount === 1,
    `#65 GET /pharos/api/inbox 返回 1 条未读（status=${g1.state.status}, unread=${g1Body.unreadCount}）`);
  const r1 = await callApi(ctx, '/pharos/api/inbox/read', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ids: 'all' }),
  }).done;
  assert(r1.state.status === 200 && JSON.parse(r1.body).unreadCount === 0, '#65 POST /inbox/read 全部已读');
  fireSessionEvent(ctx, { type: 'turn/start', session: { id: 'IB-2', header: { title: 'Digest Test' } } });
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'IB-2', header: { title: 'Digest Test' } } });
  await wait(20);
  const d1 = await callApi(ctx, '/pharos/api/inbox/digest', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  }).done;
  const d1Body = JSON.parse(d1.body);
  await wait(20);
  assert(d1.state.status === 200 && d1Body.ok === true && d1Body.delivered === true && d1Body.count === 1 && d1Body.summary.includes('离开期间共 1 条通知'),
    `#65 POST /inbox/digest 生成摘要并标记已读（实得 ${JSON.stringify(d1Body)}）`);
  const digestFrames = sseFrames(sse.res).filter((f) => f.kind === 'remote' && f.subtype === 'digest');
  assert(digestFrames.length === 1, `#65 digest 通过 SSE 广播（实得 ${digestFrames.length} 帧）`);
  const g2 = JSON.parse((await callApi(ctx, '/pharos/api/inbox').done).body);
  assert(g2.unreadCount === 0, `#65 digest 后匹配项已标已读（实得 unread=${g2.unreadCount}）`);

  // #65 PR#68 review #4: /inbox/digest 缺 JSON 头 400 + 跨源 Origin 403
  const dNoJson = await callApi(ctx, '/pharos/api/inbox/digest', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'x=1',
  }).done;
  assert(dNoJson.state.status === 400, `#65 POST /inbox/digest 缺 application/json 返回 400（实得 ${dNoJson.state.status}）`);
  const dCrossOrigin = await callApi(ctx, '/pharos/api/inbox/digest', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: '{}',
  }).done;
  assert(dCrossOrigin.state.status === 403, `#65 POST /inbox/digest 跨源 Origin 返回 403（实得 ${dCrossOrigin.state.status}）`);
  const delCrossOrigin = await callApi(ctx, '/pharos/api/inbox', {
    method: 'DELETE',
    headers: { origin: 'https://evil.example' },
  }).done;
  assert(delCrossOrigin.state.status === 403, `#65 DELETE /inbox 跨源 Origin 返回 403（实得 ${delCrossOrigin.state.status}）`);

  // #65 PR#68 review #2: 静默/抑制时摘要不标记未读为已读
  fireSessionEvent(ctx, { type: 'turn/start', session: { id: 'IB-3', header: { title: 'Suppressed Digest' } } });
  fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'IB-3', header: { title: 'Suppressed Digest' } } });
  await wait(20);
  await putConfig(ctx, { eventToggles: { remote: false } });
  const dSuppressed = JSON.parse((await callApi(ctx, '/pharos/api/inbox/digest', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  }).done).body);
  assert(dSuppressed.delivered === false && dSuppressed.reason === 'event-disabled' && dSuppressed.count === 1,
    `#65 被抑制摘要返回 delivered=false 与 reason（实得 ${JSON.stringify(dSuppressed)}）`);
  const gAfterSuppressed = JSON.parse((await callApi(ctx, '/pharos/api/inbox').done).body);
  assert(gAfterSuppressed.unreadCount === 1,
    `#65 被抑制摘要保留未读不误标已读（实得 unread=${gAfterSuppressed.unreadCount}）`);

  const del = await callApi(ctx, '/pharos/api/inbox', { method: 'DELETE' }).done;
  assert(del.state.status === 200 && JSON.parse(del.body).unreadCount === 0, '#65 DELETE /inbox 清空');
  const g3 = JSON.parse((await callApi(ctx, '/pharos/api/inbox').done).body);
  assert(g3.items.length === 0, '#65 清空后 GET /inbox 为空');
  disposer();
}

// ---- 48. issue #66：Slack / Discord 适配器与 Webhook URL SSRF 校验 ----
{
  const v = webhook.validateWebhookUrl;
  assert(v('https://hooks.slack.com/services/T/B/X').ok === true, '#66 允许公网 https webhook URL');
  assert(v('http://example.com/hook').ok === true, '#66 允许公网 http webhook URL');
  assert(v('').ok === false && v('not-a-url').ok === false, '#66 拒绝空与非法 URL');
  assert(v('file:///etc/passwd').ok === false && v('ftp://example.com/a').ok === false, '#66 拒绝非 http(s) 协议');
  for (const meta of [
    'http://169.254.169.254/latest/meta-data',
    'http://100.100.100.200/latest/meta-data/',
    'http://[fe80::1]/x',
    'http://metadata.google.internal/',
    'http://[fd00:ec2::254]/',
  ]) {
    assert(v(meta, { allowPrivate: false }).ok === false && v(meta, { allowPrivate: true }).ok === false,
      `#66 恒拦云元数据/link-local 地址: ${meta}`);
  }
  for (const priv of [
    'http://127.0.0.1:8080/hook', 'http://localhost:8080/hook',
    'http://192.168.1.5/hook', 'http://10.0.0.1/hook',
    'http://[::1]:8080/hook', 'http://[::ffff:127.0.0.1]/hook',
  ]) {
    assert(v(priv, { allowPrivate: false }).ok === false, `#66 默认拦截内网/回环: ${priv}`);
    assert(v(priv, { allowPrivate: true }).ok === true, `#66 allowPrivate=true 放行内网/回环: ${priv}`);
  }

  // PR#68 review #3: Slack mrkdwn 转义 & Discord allowed_mentions / @everyone/@here 中和
  const slackReq = webhook.buildWebhookRequest(
    { channel: 'slack', url: 'https://hooks.slack.com/services/T/B/X', secret: 's-tok', template: '{note}' },
    { kind: 'done', sessionTitle: '<!channel> & A', note: '<@U123> <https://evil.example|click>' },
  );
  assert(slackReq.headers.authorization === 'Bearer s-tok'
    && slackReq.body.text === '*&lt;!channel&gt; &amp; A*\n&lt;@U123&gt; &lt;https://evil.example|click&gt;',
  `#66 Slack 载荷转义 mrkdwn 与 Bearer 头正确（实得 ${JSON.stringify(slackReq.body)}）`);

  const discordReq = webhook.buildWebhookRequest(
    { channel: 'discord', url: 'https://discord.com/api/webhooks/1/2', secret: 'd-tok', template: '{note}' },
    { kind: 'error', sessionTitle: 'Beta @here', note: '@everyone ' + 'x'.repeat(2100) },
  );
  assert(discordReq.headers.authorization === 'Bearer d-tok'
    && discordReq.body.content.startsWith('**Beta @\u200bhere**\n@\u200beveryone ')
    && discordReq.body.content.length <= 2000
    && Array.isArray(discordReq.body.allowed_mentions?.parse)
    && discordReq.body.allowed_mentions.parse.length === 0,
  `#66 Discord 载荷中和提及、禁 allowed_mentions 且截断到 <=2000（实得 len=${discordReq.body.content.length}）`);

  const stubFetch = makeFetchStub();
  stubFetch.setImpl(() => stubFetch.okJson({ ok: true }));
  const sender = webhook.createWebhookSender({ fetchImpl: stubFetch, maxRetries: 2, backoffMs: 1 });
  const blocked = await sender.send(
    { channel: 'generic', url: 'http://127.0.0.1:9/hook' },
    { id: 'f1', kind: 'done', sessionId: 'S1' },
    { config: { allowPrivateWebhookUrls: false } },
  );
  assert(blocked.status === 'failed' && blocked.attempts === 0 && stubFetch.calls.length === 0 && sender.listFailures().length === 1,
    '#66 默认拦截回环 webhook 且不重试、不调 fetch、入失败缓冲');
  const allowed = await sender.send(
    { channel: 'generic', url: 'http://127.0.0.1:9/hook' },
    { id: 'f2', kind: 'done', sessionId: 'S1' },
    { config: { allowPrivateWebhookUrls: true } },
  );
  assert(allowed.status === 'sent' && stubFetch.calls.length === 1,
    '#66 allowPrivateWebhookUrls=true 时正常放行并发送');

  // PR#68 review #1: DNS 解析到内网/元数据拦截 + 禁止 3xx 重定向
  const dnsFetch = makeFetchStub();
  dnsFetch.setImpl(() => dnsFetch.okJson({ ok: true }));
  const dnsPrivateSender = webhook.createWebhookSender({
    fetchImpl: dnsFetch,
    lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
    maxRetries: 2, backoffMs: 1,
  });
  const dnsBlocked = await dnsPrivateSender.send(
    { channel: 'generic', url: 'http://127.0.0.1.nip.io/hook' },
    { id: 'f-dns-1', kind: 'done', sessionId: 'S1' },
    { config: { allowPrivateWebhookUrls: false } },
  );
  assert(dnsBlocked.status === 'failed' && dnsBlocked.attempts === 0 && dnsFetch.calls.length === 0,
    '#66 DNS 解析到 127.0.0.1 时拦截且不调 fetch');

  const dnsMetaSender = webhook.createWebhookSender({
    fetchImpl: dnsFetch,
    lookupImpl: async () => [{ address: '169.254.169.254', family: 4 }],
    maxRetries: 0, backoffMs: 1,
  });
  const metaBlocked = await dnsMetaSender.send(
    { channel: 'generic', url: 'http://meta.evil.example/hook' },
    { id: 'f-dns-2', kind: 'done', sessionId: 'S1' },
    { config: { allowPrivateWebhookUrls: true } },
  );
  assert(metaBlocked.status === 'failed' && metaBlocked.attempts === 0 && dnsFetch.calls.length === 0,
    '#66 allowPrivate=true 时 DNS 解析到云元数据仍拦截');

  const dnsErrSender = webhook.createWebhookSender({
    fetchImpl: dnsFetch,
    lookupImpl: async () => { throw new Error('ENOTFOUND'); },
    maxRetries: 0, backoffMs: 1,
  });
  const dnsErrOut = await dnsErrSender.send(
    { channel: 'generic', url: 'http://missing.evil.example/hook' },
    { id: 'f-dns-3', kind: 'done', sessionId: 'S1' },
    {},
  );
  assert(dnsErrOut.status === 'failed' && dnsErrOut.attempts === 0 && dnsFetch.calls.length === 0,
    '#66 DNS 解析失败直接拦截且不重试');

  const redirectFetch = makeFetchStub();
  redirectFetch.setImpl(() => ({ ok: false, status: 302, text: async () => 'found' }));
  const redirectSender = webhook.createWebhookSender({
    fetchImpl: redirectFetch,
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    maxRetries: 2, backoffMs: 1,
  });
  const redOut = await redirectSender.send(
    { id: 'wh-red', channel: 'slack', url: 'https://hooks.slack.com/services/T1/B2/SECRET?foo=bar' },
    { id: 'f-red', kind: 'done', sessionId: 'S1' },
    {},
  );
  assert(redOut.status === 'failed' && redOut.attempts === 1 && redirectFetch.calls[0].opts.redirect === 'error',
    `#66 fetch 显式 redirect=error 且 302 立即中止不重试（attempts=${redOut.attempts}）`);

  // PR#68 review #8: 失败缓冲脱敏 URL（不泄漏 Slack/Discord/Telegram token 与 query）
  const fEntry = redirectSender.listFailures()[0];
  assert(fEntry.webhookId === 'wh-red' && fEntry.url === 'https://hooks.slack.com/services/***?***',
    `#66 失败缓冲记录 webhookId 且脱敏 Slack URL（实得 ${JSON.stringify(fEntry.url)}）`);
  assert(webhook.sanitizeWebhookUrl('https://discord.com/api/webhooks/123/secretTok?wait=true') === 'https://discord.com/api/webhooks/123/***?***',
    '#66 sanitizeWebhookUrl 脱敏 Discord webhook token 与 query');
  assert(webhook.sanitizeWebhookUrl('https://api.telegram.org/bot123:SECRET/sendMessage') === 'https://api.telegram.org/bot***/sendMessage',
    '#66 sanitizeWebhookUrl 脱敏 Telegram bot token');
}

// ---- 49. issue #67：智能体主动通知工具 pharos_notify ----
{
  const { createPharosNotifyTool } = await import('../lib/host/agent-tool.js');
  let clock = 1000;
  let enabled = true;
  const dispatched = [];
  const tool = createPharosNotifyTool({
    getConfig: () => ({ agentNotifyTool: enabled }),
    dispatch: (parts) => {
      const f = { id: `n-${dispatched.length + 1}`, ...parts };
      dispatched.push(f);
      return f;
    },
    now: () => clock,
    cooldownMs: 1000,
  });
  const ok1 = await tool.execute({ message: 'hi', title: 'T', level: 'warn' }, { agent: { id: 'S1', session: { id: 'S1' } } });
  assert(ok1.ok === true && ok1.delivered === true && dispatched[0].subtype === 'agent-tool' && dispatched[0].severity === 'warn' && dispatched[0].sessionTitle === 'T',
    '#67 pharos_notify 正常派发 remote/agent-tool 帧');
  const rl = await tool.execute({ message: 'spam' }, { agent: { id: 'S1', session: { id: 'S1' } } });
  assert(rl.ok === true && rl.delivered === false && rl.reason === 'rate-limited', '#67 同会话冷却期内限流');
  const other = await tool.execute({ message: 'other' }, { agent: { id: 'S2', session: { id: 'S2' } } });
  assert(other.ok === true && other.delivered === true, '#67 不同会话独立计冷却');
  clock += 1500;
  const after = await tool.execute({ message: 'again' }, { agent: { id: 'S1', session: { id: 'S1' } } });
  assert(after.ok === true && after.delivered === true, '#67 冷却期过后可再次发送');
  const bad = await tool.execute({ message: '   ' }, { agent: { id: 'S1', session: { id: 'S1' } } });
  assert(bad.ok === false && bad.delivered === false && bad.reason === 'invalid-message', '#67 空消息返回 invalid-message');
  enabled = false;
  const off = await tool.execute({ message: 'off' }, { agent: { id: 'S3', session: { id: 'S3' } } });
  assert(off.ok === true && off.delivered === false && off.reason === 'disabled', '#67 agentNotifyTool=false 拒绝发送');

  // Host 集成：ctx.inject(['tools']) + disposer 清理
  const { ctx, disposer } = setup({ dedupeMs: 0, watchdogIntervalMs: 0, digestCheckIntervalMs: 0 });
  const registered = [];
  let toolDisposed = 0;
  const toolsCb = ctx.injects.get('tools');
  assert(typeof toolsCb === 'function', '#67 host 集成注册了 tools inject 回调');
  toolsCb({
    tools: {
      register: (def) => {
        registered.push(def);
        return () => { toolDisposed++; };
      },
    },
  });
  assert(registered.length === 1 && registered[0].name === 'pharos_notify',
    '#67 host 集成通过 ctx.inject(["tools"]) 注册 pharos_notify');
  const sse = callApi(ctx, '/pharos/api/stream', { waitEnd: false });
  await wait(20);
  const res = await registered[0].execute({ message: 'from agent', title: 'Agent' }, { agent: { id: 'AG-1', session: { id: 'AG-1' } } });
  await wait(20);
  assert(res.delivered === true && sseFrames(sse.res).some((f) => f.subtype === 'agent-tool' && f.note === 'from agent'),
    '#67 pharos_notify 经 host 广播 SSE');

  // PR#68 review #5: 安静时段被抑制时返回 delivered=false 且不消耗冷却
  await putConfig(ctx, { quietHours: { enabled: true, start: '00:00', end: '23:59' } });
  const qRes = await registered[0].execute({ message: 'quiet msg', title: 'Quiet' }, { agent: { id: 'AG-Q', session: { id: 'AG-Q' } } });
  assert(qRes.ok === true && qRes.delivered === false && qRes.reason === 'quiet-hours',
    `#67 安静时段 pharos_notify 返回 delivered=false 与 quiet-hours（实得 ${JSON.stringify(qRes)}）`);
  await putConfig(ctx, { quietHours: { enabled: false, start: '00:00', end: '23:59' } });
  const qAfter = await registered[0].execute({ message: 'after quiet', title: 'After' }, { agent: { id: 'AG-Q', session: { id: 'AG-Q' } } });
  assert(qAfter.ok === true && qAfter.delivered === true,
    '#67 安静时段抑制未消耗 10s 冷却，关闭安静时段后立即可发');

  disposer();
  assert(toolDisposed === 1, '#67 disposer 卸载 pharos_notify 工具');

  // disposed 守卫：卸载后才触发 tools inject 回调不注册工具
  const lateHost = setup({ dedupeMs: 0, watchdogIntervalMs: 0, digestCheckIntervalMs: 0 });
  const lateCb = lateHost.ctx.injects.get('tools');
  lateHost.disposer();
  let lateReg = 0;
  lateCb({ tools: { register: () => { lateReg++; return () => {}; } } });
  assert(lateReg === 0, '#67 disposer 后触发 tools inject 回调跳过注册');

  // agentNotifyTool=false 跳过注册
  const disabledHost = setup({ config: { agentNotifyTool: false }, watchdogIntervalMs: 0, digestCheckIntervalMs: 0 });
  assert(!disabledHost.ctx.injects.has('tools'), '#67 agentNotifyTool=false 时不注册 tools inject');
  disabledHost.disposer();
}

// ---- 50. issue #23：frames.js 5 个纯导出直接单测 ----
{
  assert(frames.formatDuration(0) === '0s' && frames.formatDuration(59000) === '59s'
    && frames.formatDuration(65000) === '1m 5s' && frames.formatDuration(3660000) === '1h 1m', '#23 formatDuration 格式化毫秒时长');
  assert(frames.parseClock('08:30') === 510 && frames.parseClock('23:59') === 1439
    && frames.parseClock('bad') === null && frames.parseClock('25:00') === null, '#23 parseClock 解析 HH:MM');
  assert(frames.isLimitFailureCode('RATE_LIMIT') === true
    && frames.isLimitFailureCode('quota_exceeded') === true
    && frames.isLimitFailureCode('NETWORK_ERROR') === false, '#23 isLimitFailureCode 判定限额错误码');
  assert(frames.sessionTitleOf({ events: [{ type: 'session/title', data: { title: 'My Chat' } }] }) === 'My Chat'
    && frames.sessionTitleOf({ id: 'abc' }, 'fallback') === 'fallback', '#23 sessionTitleOf 提取标题与回退');
  assert(frames.sessionIdOf({ id: 's-123' }) === 's-123'
    && frames.sessionIdOf({ header: { id: 'h-456' } }) === 'h-456'
    && frames.sessionIdOf(null) === '', '#23 sessionIdOf 提取会话 ID');
}

// ---- 51. issue #23：6 个 /pharos/api/* 路由真实 node:http 集成测试 ----
{
  const http = await import('node:http');
  const hostMod = await import('../lib/host.js');
  const { createInbox } = await import('../lib/host/inbox.js');
  const tmpStore = store.createStore({ get: () => ({ name: 'http-test', dir: path.join(DSH_HOME, 'http-test') }) });
  const bus = hostMod.createFrameBus({ dedupeMs: 0 });
  const inbox = createInbox();
  let registeredHandler = null;
  const server = http.createServer((req, res) => {
    if (registeredHandler) registeredHandler(req, res);
    else { res.writeHead(500); res.end(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const httpReq = (url, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
  const disposeRoutes = routes.registerRoutes({
    webServer: {
      register: ({ handler }) => { registeredHandler = handler; return () => { registeredHandler = null; }; },
    },
    store: tmpStore,
    bus,
    dispatch: (parts) => {
      const f = frames.makeFrame({ source: 'host', ...parts });
      bus.emit(f);
      inbox.record(f);
      return f;
    },
    origin: `127.0.0.1:${port}`,
    inbox,
    listWebhookFailures: () => [{ channel: 'slack', error: 'HTTP 500' }],
  });
  try {
    const cfgRes = await httpReq(`${base}/pharos/api/config`);
    assert(cfgRes.status === 200 && JSON.parse(cfgRes.body).enabled === true, '#23 HTTP GET /config 返回 200');
    const putRes = await httpReq(`${base}/pharos/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ minTurnDurationMs: 1234 }),
    });
    assert(putRes.status === 200 && JSON.parse(putRes.body).minTurnDurationMs === 1234, '#23 HTTP PUT /config 更新配置');
    const whRes = await httpReq(`${base}/pharos/api/webhooks`);
    assert(whRes.status === 200 && Array.isArray(JSON.parse(whRes.body)), '#23 HTTP GET /webhooks 返回数组');
    const failRes = await httpReq(`${base}/pharos/api/webhooks/failures`);
    assert(failRes.status === 200 && JSON.parse(failRes.body).failures.length === 1, '#23 HTTP GET /webhooks/failures 返回失败列表');
    const trigRes = await httpReq(`${base}/pharos/api/trigger`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'HTTP', body: 'ping' }),
    });
    assert(trigRes.status === 200 && JSON.parse(trigRes.body).ok === true, '#23 HTTP POST /trigger 返回 ok:true');
    const inboxRes = await httpReq(`${base}/pharos/api/inbox`);
    assert(inboxRes.status === 200 && JSON.parse(inboxRes.body).unreadCount >= 1, '#23 HTTP GET /inbox 包含触发记录');
    const streamOk = await new Promise((resolve, reject) => {
      const req = http.get(`${base}/pharos/api/stream`, (res) => {
        const ok = res.statusCode === 200 && String(res.headers['content-type'] || '').includes('text/event-stream');
        res.destroy();
        resolve(ok);
      });
      req.on('error', reject);
    });
    assert(streamOk, '#23 HTTP GET /stream 返回 text/event-stream');

    // Error paths (PR #69 review P2-5)
    const r404 = await httpReq(`${base}/pharos/api/does-not-exist`);
    assert(r404.status === 404, `#23 HTTP 未知路由返回 404（实得 ${r404.status}）`);
    const r405 = await httpReq(`${base}/pharos/api/config`, { method: 'DELETE' });
    assert(r405.status === 405, `#23 HTTP DELETE /config 返回 405（实得 ${r405.status}）`);
    const r400 = await httpReq(`${base}/pharos/api/trigger`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'bad' });
    assert(r400.status === 400, `#23 HTTP POST /trigger 非 JSON 返回 400（实得 ${r400.status}）`);
    const r403 = await httpReq(`${base}/pharos/api/inbox`, { method: 'DELETE', headers: { origin: 'https://evil.example' } });
    assert(r403.status === 403, `#23 HTTP DELETE /inbox 跨源 Origin 返回 403（实得 ${r403.status}）`);

    // English {kindLabel} & language: 'auto' (PR #69 review P1-1 / re-review #3)
    assert(webhook.renderTemplate('{kindLabel}', { kind: 'done' }, { language: 'en' }) === 'Done'
      && webhook.renderTemplate('{kindLabel}', { kind: 'error' }, { language: 'en' }) === 'Error'
      && webhook.renderTemplate('{kindLabel}', { kind: 'done' }) === '完成',
    '#30 webhook renderTemplate 支持英文 {kindLabel} 并默认中文');
    assert(webhook.resolveWebhookLanguage('auto', { LANG: 'en_US.UTF-8' }) === 'en'
      && webhook.resolveWebhookLanguage('auto', { LANG: 'ja_JP.UTF-8' }) === 'en'
      && webhook.resolveWebhookLanguage('auto', { LANG: 'zh_CN.UTF-8' }) === 'zh'
      && webhook.renderTemplate('{kindLabel}', { kind: 'done' }, { language: 'auto', env: { LANG: 'en_US.UTF-8' } }) === 'Done'
      && webhook.renderTemplate('{kindLabel}', { kind: 'done' }, { language: 'auto', env: { LANG: 'zh_CN.UTF-8' } }) === '完成',
    '#30 resolveWebhookLanguage 正确解析 auto 与系统 locale');
  } finally {
    disposeRoutes();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    tmpStore.dispose();
  }
}

// ---- #70: 主开关 enabled=false 时所有 dispatch 路径均不外发 webhook ----
{
  const { ctx, fetchStub, disposer } = setup({ dedupeMs: 0, watchdogIntervalMs: 0, digestCheckIntervalMs: 0 });
  try {
    const registered = [];
    const toolsCb = ctx.injects.get('tools');
    if (typeof toolsCb === 'function') {
      toolsCb({ tools: { register: (def) => { registered.push(def); return () => {}; } } });
    }
    fetchStub.reset();
    fetchStub.setImpl(() => fetchStub.okJson({ ok: true }));
    await putConfig(ctx, {
      enabled: false,
      webhooks: [{ id: 'w1', channel: 'generic', url: 'https://example.invalid/hook', enabled: true }],
    });
    const sse = callApi(ctx, '/pharos/api/stream', { waitEnd: false });
    await wait(20);
    // 1. session/event turn/start -> turn/end
    fireSessionEvent(ctx, { type: 'turn/start', session: { id: 'S70', header: { title: 'OffTest' } } });
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'S70', header: { title: 'OffTest' } } });
    // 2. POST /pharos/api/trigger
    const tOff = await callApi(ctx, '/pharos/api/trigger', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: { title: 'T70', body: 'ping', sessionId: 'S70-off' },
    }).done;
    assert(tOff.state.status === 200, `#70 enabled=false trigger 返回 200（实得 ${tOff.state.status}）`);
    // 3. pharos_notify tool
    if (registered.length > 0) {
      await registered[0].execute({ message: 'hi' }, { agent: { id: 'S70', session: { id: 'S70' } } });
    }
    // 4. POST /pharos/api/inbox/digest
    await callApi(ctx, '/pharos/api/inbox/digest', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: {},
    }).done;
    await wait(50);
    const receivedFrames = sseFrames(sse.res);
    assert(fetchStub.calls.length === 0, `#70 enabled=false 时任何 dispatch 路径不外发 webhook（实得 ${fetchStub.calls.length} 次）`);
    assert(receivedFrames.length >= 1, `#70 enabled=false 时 SSE 仍收到帧（实得 ${receivedFrames.length} 帧）`);

    // 切换回 enabled: true 后恢复外发
    fetchStub.reset();
    fetchStub.setImpl(() => fetchStub.okJson({ ok: true }));
    await putConfig(ctx, { enabled: true });
    const tOn = await callApi(ctx, '/pharos/api/trigger', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: { title: 'T70-on', body: 'pong', sessionId: 'S70-on' },
    }).done;
    assert(tOn.state.status === 200, `#70 enabled=true trigger 返回 200（实得 ${tOn.state.status}）`);
    await wait(50);
    assert(fetchStub.calls.length === 1, `#70 enabled=true 后恢复 webhook 外发（实得 ${fetchStub.calls.length} 次）`);
  } finally {
    disposer();
  }
}

// Shared webhook test helpers
const pubLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const makeSender = (overrides = {}) => webhook.createWebhookSender({
  lookupImpl: pubLookup,
  backoffMs: 1,
  timeoutMs: 500,
  ...overrides,
});

// ---- #72: HTTP 2xx 业务错误识别（wecom / dingtalk / feishu / telegram） ----
{
  const f72 = { id: 'f72', kind: 'done', sessionId: 'S72', sessionTitle: 'Biz', note: 'ok', ts: 1700000000000 };
  const makeJsonRes = (obj, onRead) => ({
    ok: true,
    status: 200,
    text: async () => { onRead?.(); return JSON.stringify(obj); },
  });

  // WeCom 0 -> sent（只读一次 body）
  {
    let reads = 0;
    const sender = makeSender({ fetchImpl: async () => makeJsonRes({ errcode: 0, errmsg: 'ok' }, () => { reads++; }), maxRetries: 2 });
    const res = await sender.send({ id: 'wc-ok', channel: 'wecom', url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k' }, f72);
    assert(res.status === 'sent' && res.attempts === 1 && reads === 1, `#72 wecom errcode=0 → sent 且只读一次 body（reads=${reads}）`);
  }
  // WeCom -1 (retryable) -> retries then succeeds
  {
    let calls = 0;
    const sender = makeSender({
      fetchImpl: async () => (++calls === 1 ? makeJsonRes({ errcode: -1, errmsg: 'system busy' }) : makeJsonRes({ errcode: 0, errmsg: 'ok' })),
      maxRetries: 3,
    });
    const res = await sender.send({ id: 'wc-retry', channel: 'wecom', url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k' }, f72);
    assert(res.status === 'sent' && res.attempts === 2, `#72 wecom errcode=-1 可重试并成功（attempts=${res.attempts}）`);
  }
  // Table-driven 2xx ok / non-retryable business errors across all 4 channels
  for (const [id, channel, url, body, expectStatus, codeHint, msg] of [
    ['wc-bad', 'wecom', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k', { errcode: 93000, errmsg: 'invalid webhook url' }, 'failed', '93000', '#72 wecom errcode=93000 → failed 不重试'],
    ['dt-ok', 'dingtalk', 'https://oapi.dingtalk.com/robot/send?access_token=a', { errcode: 0, errmsg: 'ok' }, 'sent', null, '#72 dingtalk errcode=0 → sent'],
    ['dt-bad', 'dingtalk', 'https://oapi.dingtalk.com/robot/send?access_token=a', { errcode: 310000, errmsg: 'sign not match' }, 'failed', '310000', '#72 dingtalk errcode=310000 → failed 不重试且含错误码'],
    ['fs-ok', 'feishu', 'https://open.feishu.cn/open-apis/bot/v2/hook/tok', { code: 0, msg: 'success' }, 'sent', null, '#72 feishu code=0 → sent'],
    ['fs-19021', 'feishu', 'https://open.feishu.cn/open-apis/bot/v2/hook/tok', { code: 19021, msg: 'bad config' }, 'failed', '19021', '#72 feishu code=19021 → failed 不重试且含错误码'],
    ['fs-19024', 'feishu', 'https://open.feishu.cn/open-apis/bot/v2/hook/tok', { code: 19024, msg: 'bad config' }, 'failed', '19024', '#72 feishu code=19024 → failed 不重试且含错误码'],
    ['tg-ok', 'telegram', 'https://api.telegram.org/bot123:SEC/sendMessage', { ok: true, result: {} }, 'sent', null, '#72 telegram ok=true → sent'],
    ['tg-bad', 'telegram', 'https://api.telegram.org/bot123:SEC/sendMessage', { ok: false, error_code: 400, description: 'Bad Request' }, 'failed', '400', '#72 telegram ok=false error_code=400 → failed 不重试且含错误码'],
  ]) {
    const sender = makeSender({ fetchImpl: async () => makeJsonRes(body), maxRetries: expectStatus === 'sent' ? 2 : 3 });
    const res = await sender.send({ id, channel, url }, f72);
    assert(res.status === expectStatus && res.attempts === 1 && (!codeHint || sender.listFailures()[0]?.error.includes(codeHint)),
      `${msg}（attempts=${res.attempts}, err=${sender.listFailures()[0]?.error}）`);
  }
}

// ---- #75: 有上限流式读取响应体，超限取消 stream 并取消无用 2xx body ----
{
  const f75 = { id: 'f75', kind: 'done', sessionId: 'S75', sessionTitle: 'Big', note: 'big', ts: 1700000000000 };
  {
    let chunksPulled = 0;
    let cancelled = false;
    const chunkSize = 8 * 1024;
    const totalChunks = 256; // 2MB
    const bigStream = new ReadableStream({
      pull(controller) {
        if (chunksPulled >= totalChunks) { controller.close(); return; }
        chunksPulled++;
        controller.enqueue(new Uint8Array(chunkSize).fill(65));
      },
      cancel() { cancelled = true; },
    });
    const sender = makeSender({ fetchImpl: async () => ({ ok: false, status: 500, body: bigStream }), maxRetries: 0 });
    const res = await sender.send({ id: 'big-err', channel: 'generic', url: 'https://example.invalid/hook' }, f75);
    assert(res.status === 'failed' && cancelled === true, `#75 2MB 500 响应触发 reader.cancel()（cancelled=${cancelled}）`);
    assert(chunksPulled <= 4, `#75 达到 16KB 上限后停止拉取（chunksPulled=${chunksPulled}）`);
    const errMsg = sender.listFailures()[0]?.error ?? '';
    const detail = errMsg.replace(/^webhook generic HTTP 500:\s*/, '');
    assert(detail.length <= 201, `#75 错误摘要 <= 200 字+省略号（len=${detail.length}）`);
  }
  {
    let cancelled = false;
    const okStream = new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(16).fill(66)); },
      cancel() { cancelled = true; },
    });
    const sender = makeSender({ fetchImpl: async () => ({ ok: true, status: 200, body: okStream }), maxRetries: 0 });
    const res = await sender.send({ id: 'ok-cancel', channel: 'generic', url: 'https://example.invalid/hook' }, f75);
    assert(res.status === 'sent' && cancelled === true, `#75 generic 200 成功路径取消 res.body（cancelled=${cancelled}）`);
  }
}

// ---- #76: sanitizeWebhookUrl 脱敏飞书 hook、Bark device key、ntfy topic ----
{
  for (const [url, ch, expected, label] of [
    ['https://open.feishu.cn/open-apis/bot/v2/hook/SUPERSECRET-TOKEN', 'feishu', 'https://open.feishu.cn/open-apis/bot/v2/hook/***', '#76 sanitizeWebhookUrl 脱敏飞书 hook token'],
    ['https://api.day.app/SECRET_DEVICE_KEY', 'bark', 'https://api.day.app/***', '#76 sanitizeWebhookUrl 脱敏 Bark device key'],
    ['https://bark.example.com/SECRET_DEVICE_KEY/push', 'bark', 'https://bark.example.com/***', '#76 sanitizeWebhookUrl 脱敏自建 Bark device key'],
    ['https://ntfy.sh/SECRET_TOPIC', 'ntfy', 'https://ntfy.sh/***', '#76 sanitizeWebhookUrl 脱敏 ntfy topic'],
    ['https://ntfy.example.com/SECRET_TOPIC', 'ntfy', 'https://ntfy.example.com/***', '#76 sanitizeWebhookUrl 脱敏自建 ntfy topic'],
    ['open.feishu.cn/open-apis/bot/v2/hook/SUPERSECRET', 'feishu', 'invalid-url', '#76 sanitizeWebhookUrl 对无法解析的 URL 返回 invalid-url'],
  ]) {
    assert(webhook.sanitizeWebhookUrl(url, ch) === expected, label);
  }
  const f76 = { id: 'f76', kind: 'done', sessionId: 'S76', sessionTitle: 'Sec', note: 'sec', ts: 1700000000000 };
  const sender76 = makeSender({ fetchImpl: async () => ({ ok: false, status: 500, text: async () => 'err' }), maxRetries: 0 });
  await sender76.send({ id: 'fs', channel: 'feishu', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/SUPERSECRET-TOKEN' }, f76);
  await sender76.send({ id: 'bk', channel: 'bark', url: 'https://api.day.app/SECRET_DEVICE_KEY' }, f76);
  await sender76.send({ id: 'nt', channel: 'ntfy', url: 'https://ntfy.sh/SECRET_TOPIC' }, f76);
  const serialized = JSON.stringify(sender76.listFailures());
  assert(
    !serialized.includes('SUPERSECRET-TOKEN')
      && !serialized.includes('SECRET_DEVICE_KEY')
      && !serialized.includes('SECRET_TOPIC'),
    '#76 失败缓冲不泄漏飞书 token / Bark key / ntfy topic',
  );
  await sender76.send({ id: 'fs-bad', channel: 'feishu', url: 'open.feishu.cn/open-apis/bot/v2/hook/SUPERSECRET' }, f76);
  const badUrlFailure = sender76.listFailures().at(-1);
  assert(
    badUrlFailure?.url === 'invalid-url' && !JSON.stringify(badUrlFailure).includes('SUPERSECRET'),
    '#76 非法 URL 失败记录不泄漏飞书 token',
  );
}

// ---- PR #90 复审回归：2xx 读取失败 / 截断 / 非 JSON / 缺业务码 / Telegram 4xx ----
{
  const f90 = { id: 'f90', kind: 'done', sessionId: 'S90', sessionTitle: 'Rev', note: 'rev', ts: 1700000000000 };

  // 1. 2xx 响应体读取中途报错 → failed（不误报 sent）
  {
    const errStream = new ReadableStream({ pull(controller) { controller.error(new Error('stream aborted')); } });
    const sender = makeSender({ fetchImpl: async () => ({ ok: true, status: 200, body: errStream }), maxRetries: 1 });
    const res = await sender.send({ id: 'wc-read-err', channel: 'wecom', url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k' }, f90);
    assert(res.status === 'failed' && res.attempts === 2 && sender.listFailures()[0]?.error.includes('response read failed'),
      `PR#90-1 2xx 读取错误按失败重试而非 sent（status=${res.status}, attempts=${res.attempts}, err=${sender.listFailures()[0]?.error}）`);
  }

  // 2. 超过 16KB 被截断的 2xx 业务错误体 → failed（不误报 sent）
  {
    const payload = JSON.stringify({ errcode: 93000, errmsg: 'x'.repeat(17000) });
    const sender = makeSender({ fetchImpl: async () => ({ ok: true, status: 200, text: async () => payload }), maxRetries: 0 });
    const res = await sender.send({ id: 'wc-trunc', channel: 'wecom', url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k' }, f90);
    assert(res.status === 'failed' && sender.listFailures()[0]?.error.includes('truncated'),
      `PR#90-2 截断的 2xx 错误体判失败（status=${res.status}, err=${sender.listFailures()[0]?.error}）`);
  }

  // 2b. 200 HTML / 空响应 / 缺业务码字段 → failed
  for (const [label, channel, url, bodyText, codeHint] of [
    ['HTML 页面', 'wecom', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k', '<html>login</html>', 'invalid-json'],
    ['空响应', 'feishu', 'https://open.feishu.cn/open-apis/bot/v2/hook/tok', '', 'empty-response'],
    ['缺 errcode', 'dingtalk', 'https://oapi.dingtalk.com/robot/send?access_token=a', '{}', 'missing-errcode'],
    ['缺 code', 'feishu', 'https://open.feishu.cn/open-apis/bot/v2/hook/tok', '{"foo":"bar"}', 'missing-code'],
    ['缺 ok', 'telegram', 'https://api.telegram.org/bot123:SEC/sendMessage', '{"result":{}}', 'missing-ok'],
  ]) {
    const sender = makeSender({ fetchImpl: async () => ({ ok: true, status: 200, text: async () => bodyText }), maxRetries: 0 });
    const res = await sender.send({ id: `rev-${label}`, channel, url }, f90);
    assert(res.status === 'failed' && sender.listFailures()[0]?.error.includes(codeHint),
      `PR#90-2 ${label} 判失败且含 ${codeHint}（status=${res.status}, err=${sender.listFailures()[0]?.error}）`);
  }

  // 3. Telegram 非 2xx 永久错误（400/401/403/404）立即失败不重试
  for (const status of [400, 401, 403, 404]) {
    let calls = 0;
    const sender = makeSender({
      fetchImpl: async () => {
        calls++;
        return { ok: false, status, text: async () => JSON.stringify({ ok: false, error_code: status, description: 'permanent' }) };
      },
      maxRetries: 3,
    });
    const res = await sender.send({ id: `tg-${status}`, channel: 'telegram', url: 'https://api.telegram.org/bot123:SEC/sendMessage' }, f90);
    assert(res.status === 'failed' && res.attempts === 1 && calls === 1,
      `PR#90-3 Telegram HTTP ${status} 立即失败不重试（attempts=${res.attempts}, calls=${calls}）`);
  }

  // 4. 16KB 边界：16383/16384 合法成功，16385 判截断（stream）
  for (const [byteLen, expectStatus] of [[16383, 'sent'], [16384, 'sent'], [16385, 'failed']]) {
    const prefix = '{"errcode":0,"errmsg":"';
    const suffix = '"}';
    const bodyBytes = Buffer.from(prefix + 'a'.repeat(byteLen - prefix.length - suffix.length) + suffix, 'utf8');
    const stream = new ReadableStream({
      start(controller) { controller.enqueue(bodyBytes); controller.close(); },
    });
    const sender = makeSender({ fetchImpl: async () => ({ ok: true, status: 200, body: stream }), maxRetries: 0 });
    const res = await sender.send({ id: `wc-len-${byteLen}`, channel: 'wecom', url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k' }, f90);
    assert(res.status === expectStatus,
      `PR#90-4 2xx 响应体 ${byteLen}B → ${expectStatus}（实得 ${res.status}, err=${sender.listFailures()[0]?.error}）`);
  }

  // 5. 字符串 "0" 成功码兼容，拒绝 null / 空串 / false
  for (const [label, channel, url, bodyObj, expectStatus] of [
    ['wecom errcode="0"', 'wecom', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k', { errcode: '0', errmsg: 'ok' }, 'sent'],
    ['dingtalk errcode="0"', 'dingtalk', 'https://oapi.dingtalk.com/robot/send?access_token=a', { errcode: '0', errmsg: 'ok' }, 'sent'],
    ['feishu code="0"', 'feishu', 'https://open.feishu.cn/open-apis/bot/v2/hook/tok', { code: '0', msg: 'ok' }, 'sent'],
    ['feishu StatusCode="0"', 'feishu', 'https://open.feishu.cn/open-apis/bot/v2/hook/tok', { StatusCode: '0', StatusMessage: 'ok' }, 'sent'],
    ['wecom errcode=null', 'wecom', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k', { errcode: null }, 'failed'],
    ['wecom errcode=""', 'wecom', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k', { errcode: '' }, 'failed'],
    ['feishu code=false', 'feishu', 'https://open.feishu.cn/open-apis/bot/v2/hook/tok', { code: false }, 'failed'],
  ]) {
    const sender = makeSender({ fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(bodyObj) }), maxRetries: 0 });
    const res = await sender.send({ id: `zero-${label}`, channel, url }, f90);
    assert(res.status === expectStatus,
      `PR#90-5 ${label} → ${expectStatus}（实得 ${res.status}, err=${sender.listFailures()[0]?.error}）`);
  }
}

// ---- #79: 并发 PUT 不丢更新 + 坏 JSON 备份与 409 防静默覆盖 ----
{
  // A. 并发 update 串行化
  const tmpDir79 = fs.mkdtempSync(path.join(os.tmpdir(), 'pharos-79-'));
  const ctx79 = makeStubCtx();
  ctx79.provide('profileContext', { name: 'p79', dir: tmpDir79 });
  const s79 = store.createStore(ctx79);
  try {
    await s79.update({ sound: true, toast: true });
    await Promise.all([
      s79.update({ sound: false }),
      s79.update({ toast: false }),
    ]);
    const disk = JSON.parse(fs.readFileSync(s79.getPath(), 'utf8'));
    assert(s79.getConfig().sound === false && s79.getConfig().toast === false
      && disk.sound === false && disk.toast === false,
      `#79 并发 store.update 保留全部字段（cache=${JSON.stringify({ sound: s79.getConfig().sound, toast: s79.getConfig().toast })}, disk=${JSON.stringify({ sound: disk.sound, toast: disk.toast })}）`);
  } finally {
    s79.dispose();
    fs.rmSync(tmpDir79, { recursive: true, force: true });
  }

  // B. 损坏 pharos.json 备份、去重、暴露 configLoadError、拒绝静默覆盖（409），支持 forceOverwriteCorrupt 且不落盘该标记
  const setupFile = path.join(profileDir, 'pharos.json');
  const rawCorrupt = '{"enabled":true,"webhooks":[{"url":"https://secret.example/hook"';
  fs.writeFileSync(setupFile, rawCorrupt, 'utf8');
  const ctxBad = makeStubCtx();
  ctxBad.provide('profileContext', { name: profileName });
  const disposeBad = apply(ctxBad, { dedupeMs: 0, watchdogIntervalMs: 0 });
  materializeWebServer(ctxBad);
  try {
    const getRes = (await getConfig(ctxBad)).res;
    const getJson = JSON.parse(getRes.body);
    assert(getRes.state.status === 200 && getJson.configLoadError && typeof getJson.configLoadError.backupPath === 'string',
      `#79 坏 JSON 启动后 GET /config 暴露 configLoadError 与 backupPath（实得 ${getRes.body.slice(0, 200)}）`);
    assert(fs.existsSync(getJson.configLoadError.backupPath)
      && fs.readFileSync(getJson.configLoadError.backupPath, 'utf8') === rawCorrupt,
      '#79 损坏文件备份内容与原文一致');

    // 同内容重启不应重复生成多份 .corrupt-* 备份
    const loaded2 = store.loadFromDiskSyncDetailed(setupFile);
    assert(loaded2.backupPath === getJson.configLoadError.backupPath,
      '#79 相同损坏内容重启复用既有 .corrupt-* 备份不重复创建');

    const putRes = (await putConfig(ctxBad, { toast: false })).res;
    assert(putRes.state.status === 409 && fs.readFileSync(setupFile, 'utf8') === rawCorrupt,
      `#79 损坏状态下普通 PUT 返回 409 且不覆盖原文件（status=${putRes.state.status}）`);

    const forceRes = (await putConfig(ctxBad, { toast: false, forceOverwriteCorrupt: true })).res;
    assert(forceRes.state.status === 200, `#79 forceOverwriteCorrupt=true 允许恢复写入（status=${forceRes.state.status}）`);
    const diskAfter = JSON.parse(fs.readFileSync(setupFile, 'utf8'));
    assert(!('forceOverwriteCorrupt' in diskAfter), '#79 forceOverwriteCorrupt 不会持久化到 pharos.json');
    const afterGet = JSON.parse((await getConfig(ctxBad)).res.body);
    assert(!afterGet.configLoadError && afterGet.toast === false, '#79 恢复写入后清除 configLoadError');
  } finally {
    disposeBad();
    for (const name of fs.readdirSync(profileDir)) {
      if (name.startsWith('pharos.json.corrupt-')) {
        try { fs.unlinkSync(path.join(profileDir, name)); } catch { /* ignore */ }
      }
    }
  }
}

// ---- #78: accepted vs delivered（无渠道/webhook 失败时不误标已读、pharos_notify 如实返回） ----
{
  // 0. pharos_notify deliveryPromise 超时上限：不阻塞 agent 30s，返回 delivery-timeout 且不消耗冷却
  const agentTool = await import('../lib/host/agent-tool.js');
  const timeoutTool = agentTool.createPharosNotifyTool({
    getConfig: () => ({ agentNotifyTool: true }),
    dispatch: () => ({ frame: { id: 'to-1' }, accepted: true, deliveryPromise: new Promise(() => {}) }),
    deliveryTimeoutMs: 40,
  });
  const tStart = Date.now();
  const tOut = await timeoutTool.execute({ message: 'slow' }, { agent: { id: 'PN-TO', session: { id: 'PN-TO' } } });
  assert(tOut.ok === true && tOut.delivered === false && tOut.reason === 'delivery-timeout' && Date.now() - tStart < 500,
    `#78 pharos_notify 等待 deliveryPromise 超时返回 delivery-timeout（${JSON.stringify(tOut)}）`);

  // 1. 无 SSE、无 webhook、hostNotify 关 → digest 返回 delivered=false, reason='no-channel' 且保留未读
  const { ctx, fetchStub, disposer } = setup({ dedupeMs: 0, watchdogIntervalMs: 0, hostNotifier: { supported: false, platform: 'linux', notify: async () => ({ ok: false }) } });
  try {
    await putConfig(ctx, { enabled: true, hostNotify: false, webhooks: [] });
    fireSessionEvent(ctx, { type: 'turn/start', session: { id: 'D78-1', header: { title: 'NoChannel' } } });
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'D78-1', header: { title: 'NoChannel' } } });
    await wait(20);
    const d1 = JSON.parse((await callApi(ctx, '/pharos/api/inbox/digest', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: {},
    }).done).body);
    const g1 = JSON.parse((await callApi(ctx, '/pharos/api/inbox').done).body);
    assert(d1.delivered === false && d1.reason === 'no-channel' && g1.unreadCount === 1,
      `#78 无渠道时 digest 返回 delivered=false/no-channel 且保留未读（d=${JSON.stringify(d1)}, unread=${g1.unreadCount}）`);

    // 2. pharos_notify 无渠道也返回 delivered=false, reason='no-channel' 且不消耗冷却
    const registered = [];
    const toolsCb = ctx.injects.get('tools');
    if (typeof toolsCb === 'function') {
      toolsCb({ tools: { register: (def) => { registered.push(def); return () => {}; } } });
    }
    const pn1 = await registered[0].execute({ message: 'hi' }, { agent: { id: 'PN78', session: { id: 'PN78' } } });
    assert(pn1.ok === true && pn1.delivered === false && pn1.reason === 'no-channel',
      `#78 pharos_notify 无渠道返回 delivered=false/no-channel（${JSON.stringify(pn1)}）`);

    // 3. 配了 webhook 且返回 HTTP 302（重定向阻断、立即失败不重试）→ digest 返回 delivery-failed 且保留未读
    fetchStub.reset();
    fetchStub.setImpl(async () => ({ ok: false, status: 302, text: async () => '' }));
    await putConfig(ctx, { webhooks: [{ id: 'w78', channel: 'generic', url: 'https://example.invalid/hook', enabled: true }] });
    const d2 = JSON.parse((await callApi(ctx, '/pharos/api/inbox/digest', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: {},
    }).done).body);
    const g2 = JSON.parse((await callApi(ctx, '/pharos/api/inbox').done).body);
    assert(d2.delivered === false && d2.reason === 'delivery-failed' && g2.unreadCount >= 1,
      `#78 webhook 失败时 digest 返回 delivery-failed 且保留未读（d=${JSON.stringify(d2)}, unread=${g2.unreadCount}）`);

    // 4. 配了 webhook 且返回 HTTP 200 → digest 返回 delivered=true 且标已读
    fetchStub.reset();
    fetchStub.setImpl(async () => ({ ok: true, status: 200, text: async () => '{}' }));
    const d3 = JSON.parse((await callApi(ctx, '/pharos/api/inbox/digest', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: {},
    }).done).body);
    const g3 = JSON.parse((await callApi(ctx, '/pharos/api/inbox').done).body);
    assert(d3.delivered === true && g3.unreadCount === 0,
      `#78 webhook 成功时 digest 返回 delivered=true 且标记已读（d=${JSON.stringify(d3)}, unread=${g3.unreadCount}）`);
  } finally {
    disposer();
  }
}

// ---- #73: BlockList 特殊地址段 + 零依赖 IP pin ----
{
  for (const addr of ['224.0.0.1', '240.0.0.1', '198.18.0.1', 'ff02::1', 'fec0::1']) {
    assert(webhook.validateWebhookIp(addr, { allowPrivate: false }).ok === false,
      `#73 默认拦截特殊/组播/保留地址: ${addr}`);
  }
  const f73 = { id: 'f73', kind: 'done', sessionId: 'S73', sessionTitle: 'Pin', note: 'pin', ts: 1700000000000 };
  let receivedHost = '';
  let hits = 0;
  const http = await import('node:http');
  const server = http.createServer((req, res) => {
    hits++;
    receivedHost = String(req.headers.host || '');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    // Default production path (no fetchImpl, no special flag): always uses pinnedHttpRequest
    const sender = webhook.createWebhookSender({
      lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
      maxRetries: 0, timeoutMs: 2000,
    });
    const res = await sender.send(
      { id: 'pin-ok', channel: 'generic', url: `http://pinned-test.invalid:${port}/hook` },
      f73,
      { config: { allowPrivateWebhookUrls: true } },
    );
    assert(res.status === 'sent' && hits === 1 && receivedHost === `pinned-test.invalid:${port}`,
      `#73 默认路径 pinnedHttpRequest 连接固定 IP 且保留 Host 头（status=${res.status}, hits=${hits}, host=${receivedHost}）`);
    sender.dispose();

    // Multi-IP fallback: unreachable ::1 first, reachable IPv4 127.0.0.1 second → retry rotates and succeeds
    hits = 0;
    const senderMulti = webhook.createWebhookSender({
      lookupImpl: async () => [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }],
      maxRetries: 1, backoffMs: 1, timeoutMs: 2000,
    });
    const resMulti = await senderMulti.send(
      { id: 'pin-multi', channel: 'generic', url: `http://multi-test.invalid:${port}/hook` },
      f73,
      { config: { allowPrivateWebhookUrls: true } },
    );
    assert(resMulti.status === 'sent' && hits === 1,
      `#73 多地址回退：首个地址不可达时重试轮换到下一个已校验地址（status=${resMulti.status}, attempts=${resMulti.attempts}, hits=${hits}）`);
    senderMulti.dispose();
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

// ---- #74: 4xx 不重试 / Retry-After / Telegram retry_after / jitter ----
{
  const f74 = { id: 'frame-74-uuid', kind: 'done', sessionId: 'S74', sessionTitle: 'Retry', note: 'retry', ts: 1700000000000 };
  for (const status of [400, 401, 403, 404, 422]) {
    let calls = 0;
    const sender = makeSender({ fetchImpl: async () => { calls++; return { ok: false, status, text: async () => 'bad' }; }, maxRetries: 3 });
    const res = await sender.send({ id: `no-retry-${status}`, channel: 'generic', url: 'https://example.invalid/hook' }, f74);
    assert(res.status === 'failed' && res.attempts === 1 && calls === 1,
      `#74 HTTP ${status} 不重试（attempts=${res.attempts}, calls=${calls}）`);
  }
  {
    let calls = 0;
    const waits = [];
    const sender = makeSender({
      fetchImpl: async () => (++calls === 1
        ? { ok: false, status: 429, headers: { get: (k) => (k.toLowerCase() === 'retry-after' ? '30' : null) }, text: async () => 'rate limited' }
        : { ok: true, status: 200, text: async () => '{}' }),
      delayImpl: async (ms) => { waits.push(ms); },
      maxRetries: 3, backoffMs: 1000, randomImpl: () => 0.5,
    });
    const res = await sender.send({ id: 'ra-30', channel: 'generic', url: 'https://example.invalid/hook' }, f74);
    assert(res.status === 'sent' && res.attempts === 2 && waits[0] >= 30000,
      `#74 Retry-After: 30 使下次重试不早于 30s（waits=${JSON.stringify(waits)}）`);
  }
  {
    let calls = 0;
    const waits = [];
    const sender = makeSender({
      fetchImpl: async () => (++calls === 1
        ? { ok: false, status: 429, headers: { get: () => null }, text: async () => JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 12 } }) }
        : { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) }),
      delayImpl: async (ms) => { waits.push(ms); },
      maxRetries: 3, backoffMs: 1000, randomImpl: () => 0.5,
    });
    const res = await sender.send({ id: 'tg-ra', channel: 'telegram', url: 'https://api.telegram.org/bot123:SEC/sendMessage' }, f74);
    assert(res.status === 'sent' && waits[0] >= 12000,
      `#74 Telegram retry_after=12 使下次重试不早于 12s（waits=${JSON.stringify(waits)}）`);
  }
  {
    let calls = 0;
    const waits = [];
    const sender = makeSender({
      fetchImpl: async () => (++calls === 1 ? { ok: false, status: 503, text: async () => 'busy' } : { ok: true, status: 200, text: async () => '{}' }),
      delayImpl: async (ms) => { waits.push(ms); },
      maxRetries: 3, backoffMs: 100, randomImpl: () => 0.5,
    });
    const res = await sender.send({ id: 'jitter', channel: 'generic', url: 'https://example.invalid/hook' }, f74);
    assert(res.status === 'sent' && waits[0] === 112,
      `#74 指数退避带单调 jitter（random=0.5 → 112ms，实得 ${waits[0]}）`);
  }
}

// ---- #77: per-webhook FIFO 队列、全局并发上限、dispose 取消在途重试 ----
{
  // 同 webhook FIFO 串行 + 慢帧不超车
  {
    let inFlight = 0;
    let maxInFlight = 0;
    const order = [];
    const sender = makeSender({
      fetchImpl: async (_url, opts) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const body = JSON.parse(opts.body);
        await new Promise((r) => setTimeout(r, body.id === 'slow-0' ? 80 : 5));
        order.push(body.id);
        inFlight--;
        return { ok: true, status: 200, text: async () => '{}' };
      },
      maxRetries: 0,
    });
    const wh = { id: 'fifo-wh', channel: 'generic', url: 'https://example.invalid/fifo' };
    await Promise.all([
      sender.send(wh, { id: 'slow-0', kind: 'done', sessionId: 'S', note: '0' }),
      ...Array.from({ length: 19 }, (_, i) => sender.send(wh, { id: `fast-${i + 1}`, kind: 'done', sessionId: 'S', note: String(i + 1) })),
    ]);
    assert(maxInFlight === 1 && order[0] === 'slow-0' && order[1] === 'fast-1' && order.length === 20,
      `#77 同 webhook 20 并发严格 FIFO 串行（maxInFlight=${maxInFlight}, first2=${order.slice(0, 2).join(',')}, len=${order.length}）`);
  }
  // 跨 webhook 全局并发上限 <= 4
  {
    let inFlight = 0;
    let maxInFlight = 0;
    const sender = makeSender({
      fetchImpl: async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 30));
        inFlight--;
        return { ok: true, status: 200, text: async () => '{}' };
      },
      maxConcurrent: 4, maxRetries: 0,
    });
    await Promise.all(Array.from({ length: 12 }, (_, i) => sender.send(
      { id: `wh-${i}`, channel: 'generic', url: `https://example.invalid/h${i}` },
      { id: `f-${i}`, kind: 'done', sessionId: 'S', note: String(i) },
    )));
    assert(maxInFlight <= 4, `#77 跨 webhook 全局并发上限 <= 4（实得 ${maxInFlight}）`);
  }
  // dispose 取消在途重试
  {
    let calls = 0;
    const sender = makeSender({
      fetchImpl: async () => { calls++; return { ok: false, status: 500, text: async () => 'err' }; },
      maxRetries: 3, backoffMs: 200,
    });
    const p = sender.send({ id: 'disp-wh', channel: 'generic', url: 'https://example.invalid/d' }, { id: 'fd', kind: 'done', sessionId: 'S', note: 'd' });
    await new Promise((r) => setTimeout(r, 40));
    const callsAtDispose = calls;
    sender.dispose();
    const res = await p;
    await new Promise((r) => setTimeout(r, 260));
    assert(res.status === 'cancelled' && calls === callsAtDispose,
      `#77 dispose 后停止在途重试（status=${res.status}, atDispose=${callsAtDispose}, after=${calls}）`);
  }
}

// ---- #80: 企微 4096B / Telegram 4096 字符 / ntfy X-Title / Discord 码点上限 ----
{
  const bigZh = '汉'.repeat(5000);
  const wcReq = webhook.buildWebhookRequest(
    { channel: 'wecom', url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k', template: '{note}' },
    { id: 'f80', kind: 'done', sessionTitle: 'Big', note: bigZh },
  );
  const wcBytes = Buffer.byteLength(wcReq.body.markdown.content, 'utf8');
  assert(wcBytes <= 4096, `#80 WeCom 内容 UTF-8 字节 <= 4096（实得 ${wcBytes}）`);

  const tgReq = webhook.buildWebhookRequest(
    { channel: 'telegram', url: 'https://api.telegram.org/bot123:SEC/sendMessage', template: '{note}' },
    { id: 'f80', kind: 'done', sessionTitle: 'TG <Title>', note: `${'🚀'.repeat(2500)} <&> ${'a'.repeat(3000)}` },
  );
  const tgPlain = tgReq.body.text
    .replace(/<\/?b>/g, '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
  assert(tgReq.body.text.startsWith('<b>') && tgReq.body.text.includes('</b>\n') && Array.from(tgPlain).length <= 4096,
    `#80 Telegram 保持 HTML 配对且解析后 <= 4096 码点（实得 ${Array.from(tgPlain).length}）`);

  const ntfyReq = webhook.buildWebhookRequest(
    { channel: 'ntfy', url: 'https://ntfy.sh/topic', template: '{note}' },
    { id: 'f80', kind: 'done', sessionTitle: '标'.repeat(1000), note: 'ok' },
  );
  const xTitleBytes = Buffer.byteLength(ntfyReq.headers['X-Title'], 'utf8');
  assert(xTitleBytes <= 1024, `#80 ntfy X-Title <= 1024B（实得 ${xTitleBytes}）`);

  const dcReq = webhook.buildWebhookRequest(
    { channel: 'discord', url: 'https://discord.com/api/webhooks/1/tok', template: '{note}' },
    { id: 'f80', kind: 'done', sessionTitle: '', note: 'hi ' + '🚀'.repeat(2500) },
  );
  const dcNoPairs = dcReq.body.content.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '');
  assert(Array.from(dcReq.body.content).length === 2000 && !/[\uD800-\uDFFF]/.test(dcNoPairs),
    `#80 Discord === 2000 码点且不切断代理对（实得 ${Array.from(dcReq.body.content).length}）`);
}

// ---- #81: host 侧 i18n（language=en / auto / zh） ----
{
  assert(frames.resolveHostLanguage('en') === 'en'
    && frames.resolveHostLanguage('zh') === 'zh'
    && frames.resolveHostLanguage('auto', { LANG: 'en_US.UTF-8' }) === 'en'
    && frames.resolveHostLanguage('auto', { LANG: 'zh_CN.UTF-8' }) === 'zh',
    '#81 resolveHostLanguage 正确解析 en / zh / auto');

  const enDone = frames.noteFor('done', { sessionTitle: 'Deploy', durationMs: 5000, tokens: 42, cacheHitRate: 0.5, tps: 8.4, scheduled: true, language: 'en' });
  assert(enDone === '[Scheduled] Task completed: "Deploy" (duration 5s, 42 tokens, cache 50%, 8.4 tok/s)',
    `#81 noteFor(done, en) 英文格式正确（实得 ${enDone}）`);
  const enErr = frames.noteFor('error', { sessionTitle: 'Build', message: 'boom', language: 'en' });
  assert(enErr === 'Error: "Build" boom', `#81 noteFor(error, en) 正确（实得 ${enErr}）`);
  const enNy = frames.noteFor('needs-you', { sessionTitle: 'Deploy', detail: 'Approve bash', language: 'en' });
  assert(enNy === 'Needs your attention: "Deploy" Approve bash', `#81 noteFor(needs-you, en) 正确（实得 ${enNy}）`);
  const enWd = frames.noteFor('watchdog', { sessionTitle: 'Deploy', detail: 'stalled', language: 'en' });
  assert(enWd === 'Watchdog alert: "Deploy" stalled', `#81 noteFor(watchdog, en) 正确（实得 ${enWd}）`);
  const enRemote = frames.noteFor('remote', { language: 'en' });
  assert(enRemote === 'Remote notice', `#81 noteFor(remote, en) 正确（实得 ${enRemote}）`);
  const enTest = frames.noteFor('test', { label: 'host', language: 'en' });
  assert(enTest === 'Test notification (host)', `#81 noteFor(test, en) 正确（实得 ${enTest}）`);

  const zhDone = frames.noteFor('done', { sessionTitle: '部署', durationMs: 5000, language: 'zh' });
  assert(zhDone === '任务完成：「部署」（耗时 5s）', `#81 noteFor(done, zh) 与原输出逐字一致（实得 ${zhDone}）`);

  const enRendered = webhook.renderTemplate('{kindLabel} | {title} | {note}', {
    kind: 'done',
    sessionTitle: 'Deploy',
    durationMs: 5000,
    tokens: 100,
    cacheHitRate: 0.8,
    note: frames.noteFor('done', { sessionTitle: 'Deploy', durationMs: 5000, tokens: 100, cacheHitRate: 0.8, language: 'en' }),
  }, { language: 'en' });
  assert(!/[\u4e00-\u9fff]/.test(enRendered) && enRendered.startsWith('Done | Deploy | Task completed'),
    `#81 renderTemplate(en)  stripping 英文标题与统计无中文残留（实得 ${enRendered}）`);

  const ib = (await import('../lib/host/inbox.js')).createInbox();
  ib.record({ id: 'i1', kind: 'done', sessionId: 'S81', sessionTitle: 'Deploy', note: 'Task completed', ts: Date.now() });
  const enDigest = ib.buildDigest({ language: 'en' });
  assert(enDigest.summary.includes('1 notification while away (Done 1)') && !/[\u4e00-\u9fff]/.test(enDigest.summary),
    `#81 inbox.buildDigest(en) 全英文（实得 ${enDigest.summary}）`);

  const hnCalls = [];
  const hn = (await import('../lib/host/host-notify.js')).createHostNotifier({
    platform: 'linux',
    env: { DISPLAY: ':0', PATH: '/usr/bin' },
    hasBinary: () => true,
    launch: (cmd, args) => {
      hnCalls.push({ cmd, args });
      return { once: (ev, cb) => { if (ev === 'close') setImmediate(() => cb(0)); }, kill: () => {} };
    },
  });
  await hn.notify({ kind: '', sessionTitle: 'Deploy', note: '' }, { language: 'en' });
  assert(hnCalls.length === 1 && hnCalls[0].args.at(-1) === 'Notification',
    `#81 hostNotifier 英文兜底正文为 Notification（实得 ${JSON.stringify(hnCalls[0]?.args)}）`);

  const agentTool = await import('../lib/host/agent-tool.js');
  let capturedTitle = '';
  const enTool = agentTool.createPharosNotifyTool({
    getConfig: () => ({ agentNotifyTool: true, language: 'en' }),
    dispatch: (p) => { capturedTitle = p.sessionTitle; return { frame: { id: 't81' }, accepted: true, deliveryPromise: Promise.resolve({ delivered: true }) }; },
  });
  await enTool.execute({ message: 'done' }, { agent: { id: 'A81', session: { id: 'A81' } } });
  assert(capturedTitle === 'Agent notice', `#81 agent-tool 英文默认标题为 Agent notice（实得 ${capturedTitle}）`);

  // host.apply 端到端 language='en' 验证：workflow / approval / account / digest
  const { ctx, disposer } = setup({ dedupeMs: 0, watchdogIntervalMs: 0 });
  try {
    await putConfig(ctx, { enabled: true, language: 'en', workflowEvents: true, hostNotify: false, webhooks: [] });
    const { res, done } = openStream(ctx);
    await done;
    ctx.handlers.get('approval/request')?.({ callId: 'c81', toolName: 'bash', displayReason: { zh: '运行命令', en: 'Run command' } }, { session: { id: 'S81A', header: {} } });
    ctx.handlers.get('deepseek-account/session-expired')?.();
    await wait(30);
    const fs81 = sseFrames(res);
    const nyFrame = fs81.find((x) => x.kind === 'needs-you');
    const accFrame = fs81.find((x) => x.subtype === 'account-expired');
    assert(nyFrame && nyFrame.note.includes('Approve bash (Run command)') && !/[\u4e00-\u9fff]/.test(nyFrame.note),
      `#81 approval/request language=en 优先 displayReason.en（实得 ${nyFrame?.note}）`);
    assert(accFrame && accFrame.sessionTitle === 'DeepSeek Account' && !/[\u4e00-\u9fff]/.test(accFrame.note),
      `#81 账号告警 language=en 全英文（实得 ${accFrame?.note}）`);
  } finally {
    disposer();
  }
}

// ---- #84: triggerDigest 选择可跳转 sessionId，不再固定 'digest' ----
{
  const { ctx, fetchStub, disposer } = setup({ dedupeMs: 0, watchdogIntervalMs: 0 });
  try {
    fetchStub.setImpl(async () => ({ ok: true, status: 200, text: async () => '{}' }));
    await putConfig(ctx, {
      enabled: true,
      language: 'en',
      hostNotify: false,
      webhooks: [{ id: 'w84', channel: 'generic', url: 'https://example.invalid/hook', enabled: true }],
    });
    const { res, done } = openStream(ctx);
    await done;
    fireSessionEvent(ctx, { type: 'turn/start', session: { id: 'REAL-84', header: {} } });
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'REAL-84', header: {} } });
    await wait(20);
    await callApi(ctx, '/pharos/api/inbox/digest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: {} }).done;
    const dFrame1 = sseFrames(res).filter((f) => f.subtype === 'digest').at(-1);
    assert(dFrame1 && dFrame1.sessionId === 'REAL-84' && dFrame1.sessionTitle === 'Away digest',
      `#84 digest 帧复用最近可跳转 sessionId 且使用本地化标题（实得 sid=${dFrame1?.sessionId}, title=${dFrame1?.sessionTitle}）`);

    // 仅含合成 sessionId（如 account）时，digest.sessionId 应为 '' 而非 'digest'
    await callApi(ctx, '/pharos/api/inbox', { method: 'DELETE' }).done;
    ctx.handlers.get('deepseek-account/session-expired')?.();
    await wait(20);
    await callApi(ctx, '/pharos/api/inbox/digest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: {} }).done;
    const dFrame2 = sseFrames(res).filter((f) => f.subtype === 'digest').at(-1);
    assert(dFrame2 && dFrame2.sessionId === '' && dFrame2.sessionId !== 'digest',
      `#84 无可跳转会话时 digest.sessionId 为空而非 'digest'（实得 ${JSON.stringify(dFrame2?.sessionId)}）`);
  } finally {
    disposer();
  }
}

// ---- #94: POST /pharos/api/trigger 返回 delivered 与 reason ----
{
  const { ctx, fetchStub, disposer } = setup({ dedupeMs: 3000, watchdogIntervalMs: 0, hostNotifier: { supported: false, platform: 'linux', notify: async () => ({ ok: false }) } });
  try {
    // 1. 无渠道 → delivered:false, reason:'no-channel'
    await putConfig(ctx, { enabled: true, hostNotify: false, webhooks: [] });
    const t1 = JSON.parse((await callApi(ctx, '/pharos/api/trigger', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: { body: 'm1', sessionId: 'T94-1' },
    }).done).body);
    assert(t1.ok === true && t1.delivered === false && t1.reason === 'no-channel' && typeof t1.id === 'string',
      `#94 无渠道 trigger 返回 delivered=false/no-channel（${JSON.stringify(t1)}）`);

    // 2. 去重 → delivered:false, reason:'deduped', id:null
    const t2 = JSON.parse((await callApi(ctx, '/pharos/api/trigger', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: { body: 'm1', sessionId: 'T94-1' },
    }).done).body);
    assert(t2.ok === true && t2.delivered === false && t2.reason === 'deduped' && t2.id === null,
      `#94 去重 trigger 返回 delivered=false/deduped/id=null（${JSON.stringify(t2)}）`);

    // 3. 主开关关闭 → delivered:false, reason:'disabled'
    await putConfig(ctx, { enabled: false });
    const t3 = JSON.parse((await callApi(ctx, '/pharos/api/trigger', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: { body: 'm2', sessionId: 'T94-2' },
    }).done).body);
    assert(t3.ok === true && t3.delivered === false && t3.reason === 'disabled',
      `#94 disabled trigger 返回 delivered=false/disabled（${JSON.stringify(t3)}）`);

    // 4. 配 webhook 且成功 → delivered:true
    fetchStub.setImpl(async () => ({ ok: true, status: 200, text: async () => '{}' }));
    await putConfig(ctx, { enabled: true, webhooks: [{ id: 'w94', channel: 'generic', url: 'https://example.invalid/hook', enabled: true }] });
    const t4 = JSON.parse((await callApi(ctx, '/pharos/api/trigger', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: { body: 'm3', sessionId: 'T94-3' },
    }).done).body);
    assert(t4.ok === true && t4.delivered === true && !t4.reason && typeof t4.id === 'string',
      `#94 成功送达 trigger 返回 delivered=true（${JSON.stringify(t4)}）`);
  } finally {
    disposer();
  }
}

// ---- #95: watchdog active 上限、TTL 与最大重复 stall 告警清理 ----
{
  const watchdog = await import('../lib/host/watchdog.js');
  let fakeNow = 1000;
  const alerts95 = [];
  const wd95 = watchdog.createWatchdog({
    getConfig: () => ({ watchdog: { enabled: true, stallMs: 1000, cooldownMs: 1000 } }),
    onAlert: (a) => alerts95.push(a),
    now: () => fakeNow,
    checkIntervalMs: 0,
    maxActive: 3,
    maxEntryTtlMs: 10_000,
    maxStallAlerts: 2,
  });
  for (let i = 1; i <= 5; i++) {
    wd95.onSessionEvent({ id: `W${i}` }, { type: 'turn/start' });
  }
  assert(wd95.size() === 3, `#95 watchdog active.size 受 maxActive=3 约束（实得 ${wd95.size()}）`);

  // stall 告警达到 maxStallAlerts=2 后自动停止并清理
  fakeNow = 3000;
  wd95.scanStalls();
  assert(alerts95.length === 3 && wd95.size() === 3, '#95 第 1 次 stall 告警 3 个活跃会话');
  fakeNow = 5000;
  wd95.scanStalls();
  assert(alerts95.length === 6 && wd95.size() === 0, '#95 达 maxStallAlerts=2 后自动清理活跃表');

  // TTL 清理（即使超过 stallMs 未触发告警也会被淘汰）
  wd95.onSessionEvent({ id: 'TTL1' }, { type: 'turn/start' });
  assert(wd95.size() === 1, '#95 TTL 测试条目已登记');
  fakeNow += 15_000;
  wd95.scanStalls();
  assert(wd95.size() === 0, '#95 超过 maxEntryTtlMs 的条目在 scanStalls 时被清理');
  wd95.dispose();
}

// ---- #86: 收件箱分页（limit/offset/unreadOnly/total/hasMore/maxSize） ----
{
  const inboxMod = await import('../lib/host/inbox.js');
  const ib = inboxMod.createInbox({ maxSize: 30 });
  for (let i = 1; i <= 35; i++) {
    ib.record({ id: `I${i}`, kind: 'done', sessionId: `S${i}`, sessionTitle: `Session ${i}`, note: `n${i}`, ts: 1000 + i });
  }
  ib.markRead(['I35']);
  const p1 = ib.list({ limit: 10, offset: 0 });
  assert(p1.items.length === 10 && p1.total === 30 && p1.hasMore === true && p1.maxSize === 30 && p1.unreadCount === 29 && p1.items[0].id === 'I35',
    `#86 inbox.list 首页分页与统计准确（len=${p1.items.length}, total=${p1.total}, unread=${p1.unreadCount}, first=${p1.items[0]?.id}）`);
  const p2 = ib.list({ limit: 10, offset: 25 });
  assert(p2.items.length === 5 && p2.hasMore === false && p2.items[0].id === 'I10',
    `#86 inbox.list 末页分页准确（len=${p2.items.length}, hasMore=${p2.hasMore}, first=${p2.items[0]?.id}）`);
  const pOver = ib.list({ limit: 999, offset: 100 });
  assert(pOver.items.length === 0 && pOver.limit === 30 && pOver.total === 30 && pOver.hasMore === false && pOver.unreadCount === 29,
    `#86 inbox.list 越界 limit/offset 钳位与统计准确（${JSON.stringify({ len: pOver.items.length, limit: pOver.limit, total: pOver.total, hasMore: pOver.hasMore })}）`);
  const pUnread = ib.list({ unreadOnly: true, limit: 5, offset: 0 });
  assert(pUnread.total === 29 && pUnread.items[0].id === 'I34',
    `#86 inbox.list unreadOnly 过滤准确（total=${pUnread.total}, first=${pUnread.items[0]?.id}）`);

  const { ctx, disposer } = setup({ dedupeMs: 0, watchdogIntervalMs: 0 });
  try {
    for (let i = 1; i <= 25; i++) {
      fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: `IP-${i}`, header: {} } });
    }
    await wait(20);
    const r1 = JSON.parse((await callApi(ctx, '/pharos/api/inbox?limit=10&offset=0').done).body);
    const r2 = JSON.parse((await callApi(ctx, '/pharos/api/inbox?limit=10&offset=20').done).body);
    assert(r1.items.length === 10 && r1.total === 25 && r1.hasMore === true && r2.items.length === 5 && r2.hasMore === false && r2.unreadCount === 25,
      `#86 GET /pharos/api/inbox?limit=&offset= 分页生效（r1=${r1.items.length}/${r1.total}/${r1.hasMore}, r2=${r2.items.length}/${r2.hasMore}）`);
  } finally {
    disposer();
  }
}

// ---- #87: hostNotify 浏览器在场让位（POST /pharos/api/presence + TTL + unload） ----
{
  let pNow = 10_000;
  const notified87 = [];
  const { ctx, disposer } = setup({
    dedupeMs: 0,
    watchdogIntervalMs: 0,
    presenceTtlMs: 5000,
    presenceNow: () => pNow,
    hostNotifier: {
      supported: true,
      platform: 'darwin',
      notify: async (frame) => { notified87.push(frame); return { ok: true }; },
    },
  });
  try {
    await putConfig(ctx, { enabled: true, toast: true, hostNotify: true, webhooks: [] });
    // 1. 可见且可弹 toast 的浏览器在场 → hostNotify 让位
    const pr1 = await callApi(ctx, '/pharos/api/presence', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: { clientId: 'tab-1', visible: true, toastCapable: true },
    }).done;
    assert(pr1.state.status === 200 && JSON.parse(pr1.body).active === true, '#87 POST /presence 记录可见浏览器在场');
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'HN87-1', header: {} } });
    await wait(20);
    assert(notified87.length === 0, '#87 可见浏览器在场时 hostNotify 自动让位');

    // 2. 切换隐藏 → hostNotify 补位
    await callApi(ctx, '/pharos/api/presence', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: { clientId: 'tab-1', visible: false, toastCapable: true },
    }).done;
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'HN87-2', header: {} } });
    await wait(20);
    assert(notified87.length === 1 && notified87[0].sessionId === 'HN87-2', '#87 浏览器隐藏后 hostNotify 自动补位');

    // 3. 重新可见后 TTL 过期 → hostNotify 补位
    await callApi(ctx, '/pharos/api/presence', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: { clientId: 'tab-1', visible: true, toastCapable: true },
    }).done;
    pNow += 6000;
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'HN87-3', header: {} } });
    await wait(20);
    assert(notified87.length === 2 && notified87[1].sessionId === 'HN87-3', '#87 心跳过期后 hostNotify 自动补位');

    // 4. unload=true → 立即移出在场表并补位
    await callApi(ctx, '/pharos/api/presence', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: { clientId: 'tab-2', visible: true, toastCapable: true },
    }).done;
    const prUnload = await callApi(ctx, '/pharos/api/presence', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: { clientId: 'tab-2', unload: true },
    }).done;
    assert(JSON.parse(prUnload.body).active === false, '#87 unload=true 清除在线客户端');
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'HN87-4', header: {} } });
    await wait(20);
    assert(notified87.length === 3, '#87 unload 后 hostNotify 自动补位');
  } finally {
    disposer();
  }
}

// ---- #88: 通用 Webhook Standard Webhooks 签名（含 whsec_ 与重试更新 timestamp） ----
{
  const cryptoMod = await import('node:crypto');
  const frame88 = { id: 'msg-88', kind: 'done', sessionId: 'S88', sessionTitle: 'Deploy', note: 'ok', ts: 1700000000000 };
  const rawKey = Buffer.from('my-super-secret-bytes');
  const whsec = `whsec_${rawKey.toString('base64')}`;
  const reqSigned = webhook.buildWebhookRequest(
    { channel: 'generic', url: 'https://example.invalid/hook', secret: whsec },
    frame88,
    { now: 1_700_000_000_000 },
  );
  const rawBody = JSON.stringify(reqSigned.body);
  const expectedSig = 'v1,' + cryptoMod.createHmac('sha256', rawKey)
    .update(`${reqSigned.headers['webhook-id']}.${reqSigned.headers['webhook-timestamp']}.${rawBody}`, 'utf8')
    .digest('base64');
  assert(reqSigned.headers['webhook-id'] === 'msg-88'
    && reqSigned.headers['webhook-timestamp'] === '1700000000'
    && reqSigned.headers['webhook-signature'] === expectedSig,
    '#88 generic + whsec_ secret 输出符合 Standard Webhooks 的签名头且独立验签通过');

  // 重试时 webhook-id 不变，timestamp 与 signature 随时间更新
  let fakeClock = 1_700_000_010_000;
  const seenHeaders = [];
  const sender88 = webhook.createWebhookSender({
    maxRetries: 1,
    backoffMs: 1,
    now: () => fakeClock,
    randomImpl: () => 0,
    delayImpl: async () => { fakeClock += 5000; },
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async (_url, init) => {
      seenHeaders.push({ headers: init.headers, body: init.body });
      return seenHeaders.length === 1
        ? { ok: false, status: 500, headers: { get: () => null }, text: async () => 'err' }
        : { ok: true, status: 200, text: async () => '{}' };
    },
  });
  const res88 = await sender88.send({ id: 'w88', channel: 'generic', url: 'https://example.invalid/hook', secret: 'plain-secret' }, frame88);
  assert(res88.status === 'sent' && seenHeaders.length === 2
    && seenHeaders[0].headers['webhook-id'] === 'msg-88'
    && seenHeaders[1].headers['webhook-id'] === 'msg-88'
    && seenHeaders[0].headers['webhook-timestamp'] === '1700000010'
    && seenHeaders[1].headers['webhook-timestamp'] === '1700000015'
    && seenHeaders[0].headers['webhook-signature'] !== seenHeaders[1].headers['webhook-signature'],
    '#88 跨重试 webhook-id 保持不变，timestamp 与 signature 随重试更新');
  const expectedPlain1 = 'v1,' + cryptoMod.createHmac('sha256', Buffer.from('plain-secret', 'utf8'))
    .update(`msg-88.1700000015.${seenHeaders[1].body}`, 'utf8')
    .digest('base64');
  assert(seenHeaders[1].headers['webhook-signature'] === expectedPlain1, '#88 普通 UTF-8 secret 重试签名独立验签通过');

  // 无 secret 与非 generic 渠道不带 Standard Webhooks 头
  const reqNoSec = webhook.buildWebhookRequest({ channel: 'generic', url: 'https://example.invalid/hook', secret: '' }, frame88);
  const reqSlack = webhook.buildWebhookRequest({ channel: 'slack', url: 'https://hooks.slack.com/services/a/b/c', secret: 'x' }, frame88);
  assert(!('webhook-signature' in reqNoSec.headers) && !('webhook-id' in reqNoSec.headers)
    && !('webhook-signature' in reqSlack.headers) && !('webhook-id' in reqSlack.headers),
    '#88 未设 secret 的 generic 与非 generic 渠道不添加 Standard Webhooks 头');
}

// ---- #96 (host): SSE 广播背压检测与 drain 恢复 / 断开慢连接 ----
{
  const routesMod = await import('../lib/host/routes.js');
  const listeners96 = [];
  let registeredHandler96 = null;
  const fakeBus96 = { subscribe: (fn) => { listeners96.push(fn); return () => {}; } };
  const dispose96 = routesMod.registerRoutes({
    webServer: { register: (entry) => { registeredHandler96 = entry.handler; return () => {}; } },
    store: { getConfig: () => ({ enabled: true }) },
    bus: fakeBus96,
    dispatch: () => null,
    maxSseBackpressureDrops: 3,
    nativeBrokerFactory: () => ({ supported: false, debug: () => ({}), release: async () => {}, peek: () => null, activate: () => null, dispose: () => {} }),
  });
  const req96 = { method: 'GET', url: '/pharos/api/stream', headers: { host: '127.0.0.1:8080' }, socket: { remoteAddress: '127.0.0.1' }, on: () => {} };
  const resHandlers = {};
  let writes = 0;
  let ended = false;
  let allowWrite = true;
  const res96 = {
    writeHead: () => {},
    write: () => { writes += 1; return allowWrite; },
    end: () => { ended = true; },
    on: (ev, cb) => { resHandlers[ev] = cb; },
  };
  registeredHandler96(req96, res96);
  allowWrite = false;
  listeners96[0]({ id: 'bp1', kind: 'done' }); // writes=2, 返回 false 进入背压
  listeners96[0]({ id: 'bp2', kind: 'done' }); // dropped=1, 跳过 write
  assert(writes === 2 && !ended, `#96 SSE 背压期间暂停写入不积压（writes=${writes}, ended=${ended}）`);
  resHandlers.drain?.();
  allowWrite = true;
  listeners96[0]({ id: 'bp3', kind: 'done' }); // 恢复写入
  assert(writes === 3 && !ended, `#96 SSE drain 后恢复正常写入（writes=${writes}, ended=${ended}）`);
  allowWrite = false;
  listeners96[0]({ id: 'bp4', kind: 'done' }); // writes=4, 进入背压
  listeners96[0]({ id: 'bp5', kind: 'done' }); // dropped=1
  listeners96[0]({ id: 'bp6', kind: 'done' }); // dropped=2
  listeners96[0]({ id: 'bp7', kind: 'done' }); // dropped=3 → 断开
  assert(writes === 4 && ended === true, `#96 SSE 持续背压达到上限后自动断开慢连接（writes=${writes}, ended=${ended}）`);
  dispose96();

  // PR#102-5: nativeActivations 多条回放时，前一条 write 抛错断开后不再对同一 client 继续 write
  let capturedOnEvent = null;
  let replayHandler = null;
  const disposeReplay = routesMod.registerRoutes({
    webServer: { register: (entry) => { replayHandler = entry.handler; return () => {}; } },
    store: { getConfig: () => ({ enabled: true, autoFocus: false }) },
    bus: { subscribe: () => () => {} },
    dispatch: () => null,
    nativeBrokerFactory: ({ onEvent }) => {
      capturedOnEvent = onEvent;
      return { supported: true, debug: () => ({}), release: async () => {}, peek: () => null, activate: () => null, dispose: () => {} };
    },
  });
  capturedOnEvent({ event: 'activated', key: 'rk1', sessionId: 'S1', clientId: 'c1', autoFocus: false });
  capturedOnEvent({ event: 'activated', key: 'rk2', sessionId: 'S2', clientId: 'c1', autoFocus: false });
  await wait(10);
  let replayWrites = 0;
  let replayEnded = false;
  replayHandler(
    { method: 'GET', url: '/pharos/api/stream', headers: { host: '127.0.0.1:8080' }, socket: { remoteAddress: '127.0.0.1' }, on: () => {} },
    {
      writeHead: () => {},
      write: () => {
        replayWrites += 1;
        if (replayWrites === 2) throw new Error('broken pipe');
        return true;
      },
      end: () => { replayEnded = true; },
      on: () => {},
    },
  );
  assert(replayWrites === 2 && replayEnded === true,
    `#96 SSE nativeActivations 回放失败断开后不再继续写入（writes=${replayWrites}, ended=${replayEnded}）`);
  disposeReplay();
}

// ---- #106: hostNotify 遵守 doneNotifyMode 与 attentionHiddenOnly ----
{
  let pNow106 = 50_000;
  const notified106 = [];
  const { ctx, disposer } = setup({
    dedupeMs: 0,
    watchdogIntervalMs: 0,
    presenceTtlMs: 5000,
    presenceNow: () => pNow106,
    hostNotifier: {
      supported: true,
      platform: 'darwin',
      notify: async (frame) => { notified106.push(frame); return { ok: true }; },
    },
  });
  try {
    // 1. doneNotifyMode='off' → 无浏览器在线也跳过 done
    await putConfig(ctx, { enabled: true, toast: true, hostNotify: true, doneNotifyMode: 'off', webhooks: [] });
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'H106-1', header: {} } });
    await wait(20);
    assert(notified106.length === 0, '#106 doneNotifyMode=off 时 hostNotify 跳过完成通知');

    // 2. 可见但 toastCapable=false：done(hidden) 跳过，error 仍由 hostNotify 弹出
    await putConfig(ctx, { enabled: true, toast: true, hostNotify: true, doneNotifyMode: 'hidden', attentionHiddenOnly: true, webhooks: [] });
    await callApi(ctx, '/pharos/api/presence', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: { clientId: 'tab-106', visible: true, toastCapable: false },
    }).done;
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'H106-2', header: {} } });
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'error' }, session: { id: 'H106-3', header: {} } });
    await wait(20);
    assert(notified106.length === 1 && notified106[0].sessionId === 'H106-3',
      `#106 可见未授权浏览器时 done(hidden) 跳过而 error 仍走 hostNotify（got=${JSON.stringify(notified106.map((f) => f.sessionId))}）`);

    // 3. doneNotifyMode='always' + 可见未授权 → done 触发 hostNotify
    await putConfig(ctx, { doneNotifyMode: 'always' });
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'H106-4', header: {} } });
    await wait(20);
    assert(notified106.length === 2 && notified106[1].sessionId === 'H106-4',
      '#106 doneNotifyMode=always + 可见未授权时 hostNotify 推送完成通知');

    // 4. attentionHiddenOnly=true + 可见 → needs-you 跳过；隐藏后补发
    const approvalHandler106 = ctx.handlers.get('approval/request');
    approvalHandler106({ callId: 'c106-1', toolName: 'bash', agent: { id: 'H106-5', session: { id: 'H106-5', header: {} } } }, () => 'ok');
    await wait(20);
    assert(notified106.length === 2, '#106 attentionHiddenOnly=true 且浏览器可见时跳过 needs-you');
    await callApi(ctx, '/pharos/api/presence', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: { clientId: 'tab-106', visible: false, toastCapable: false },
    }).done;
    approvalHandler106({ callId: 'c106-2', toolName: 'bash', agent: { id: 'H106-6', session: { id: 'H106-6', header: {} } } }, () => 'ok');
    await wait(20);
    assert(notified106.length === 3 && notified106[2].sessionId === 'H106-6',
      '#106 浏览器隐藏后 attentionHiddenOnly 放行 needs-you');

    // 5. PR#121 评审修复：可见但未聚焦 (visible:true, focused:false, toastCapable:false) → done 与 needs-you 均应由 hostNotify 弹出
    await callApi(ctx, '/pharos/api/presence', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: { clientId: 'tab-106', visible: true, focused: false, toastCapable: false },
    }).done;
    await putConfig(ctx, { doneNotifyMode: 'hidden', attentionHiddenOnly: true });
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'H106-7', header: {} } });
    approvalHandler106({ callId: 'c106-3', toolName: 'bash', agent: { id: 'H106-8', session: { id: 'H106-8', header: {} } } }, () => 'ok');
    await wait(20);
    assert(notified106.length === 5 && notified106[3].sessionId === 'H106-7' && notified106[4].sessionId === 'H106-8',
      `#106 可见未聚焦且无原生弹窗能力时 done 与 needs-you 均走 hostNotify（got=${JSON.stringify(notified106.map((f) => f.sessionId))}）`);

    // 6. 可见且已聚焦 (visible:true, focused:true, toastCapable:false) → done 与 needs-you 均跳过
    await callApi(ctx, '/pharos/api/presence', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: { clientId: 'tab-106', visible: true, focused: true, toastCapable: false },
    }).done;
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'H106-9', header: {} } });
    approvalHandler106({ callId: 'c106-4', toolName: 'bash', agent: { id: 'H106-10', session: { id: 'H106-10', header: {} } } }, () => 'ok');
    await wait(20);
    assert(notified106.length === 5,
      `#106 可见已聚焦时 done-focused 与 attention-focused 正常跳过（got=${JSON.stringify(notified106.map((f) => f.sessionId))}）`);
  } finally {
    disposer();
  }
}

// ---- #107: Slack/Discord 不重复标题；非钉钉/企微渠道不加行尾双空格 ----
{
  const f107 = { id: 'f107', kind: 'done', sessionTitle: 'Deploy', note: '任务完成：「Deploy」', ts: 1700000000000 };
  const slackReq = webhook.buildWebhookRequest(
    { channel: 'slack', url: 'https://hooks.slack.com/services/T/B/X', template: '*{title}*\n{note}\n{time}' },
    f107,
  );
  assert((slackReq.body.text.match(/Deploy/g) || []).length === 1 && !slackReq.body.text.includes('  \n'),
    `#107 Slack 预设不重复标题且无行尾双空格（got=${JSON.stringify(slackReq.body.text)}）`);

  const discordReq = webhook.buildWebhookRequest(
    { channel: 'discord', url: 'https://discord.com/api/webhooks/1/2', template: '{title}\n{note}\n{time}' },
    f107,
  );
  assert((discordReq.body.content.match(/Deploy/g) || []).length === 1 && !discordReq.body.content.includes('  \n'),
    `#107 Discord 预设不重复标题且无行尾双空格（got=${JSON.stringify(discordReq.body.content)}）`);

  const tgNoTitle = webhook.buildWebhookRequest(
    { channel: 'telegram', url: 'https://api.telegram.org/bot123:SEC/sendMessage', template: '{note}\n{time}' },
    f107,
  );
  assert(tgNoTitle.body.text.startsWith('<b>Deploy</b>\n') && !tgNoTitle.body.text.includes('###') && !tgNoTitle.body.text.includes('  \n'),
    `#107 Telegram 无 {title} 模板加粗标题且无 Markdown/双空格（got=${JSON.stringify(tgNoTitle.body.text)}）`);

  const tgWithTitle = webhook.buildWebhookRequest(
    { channel: 'telegram', url: 'https://api.telegram.org/bot123:SEC/sendMessage', template: '{title}\n{note}' },
    f107,
  );
  assert((tgWithTitle.body.text.match(/Deploy/g) || []).length === 1 && !tgWithTitle.body.text.startsWith('<b>Deploy</b>\n'),
    `#107 Telegram 含 {title} 模板不重复前置标题（got=${JSON.stringify(tgWithTitle.body.text)}）`);

  const fsReq = webhook.buildWebhookRequest(
    { channel: 'feishu', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/k', template: '{title}\n{note}\n{time}' },
    f107,
  );
  const bkReq = webhook.buildWebhookRequest(
    { channel: 'bark', url: 'https://api.day.app/dev', template: '{note}\n{time}' },
    f107,
  );
  const ntReq = webhook.buildWebhookRequest(
    { channel: 'ntfy', url: 'https://ntfy.sh/topic', template: '{note}\n{time}' },
    f107,
  );
  const dtReq = webhook.buildWebhookRequest(
    { channel: 'dingtalk', url: 'https://oapi.dingtalk.com/robot/send?access_token=x', template: '{title}\n{note}' },
    f107,
  );
  const wcReq = webhook.buildWebhookRequest(
    { channel: 'wecom', url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=x', template: '{title}\n{note}' },
    f107,
  );
  assert(!fsReq.body.content.text.includes('  \n') && !bkReq.body.body.includes('  \n') && !ntReq.body.includes('  \n')
    && dtReq.body.markdown.text.includes('  \n') && wcReq.body.markdown.content.includes('  \n'),
  '#107 仅 dingtalk/wecom 保留行尾双空格，feishu/bark/ntfy 不再注入');
}

// ---- #108: 看门狗 waitingForUser 跨 user-questions/asked 与 session/title 保持 ----
{
  const { createWatchdog } = await import('../lib/host/watchdog.js');
  let now108 = 1000;
  const alerts108 = [];
  const wd = createWatchdog({
    getConfig: () => ({ watchdog: { enabled: true, stallMs: 1000, cooldownMs: 0 } }),
    onAlert: (a) => alerts108.push(a),
    now: () => now108,
    checkIntervalMs: 0,
  });
  const sess = { id: 'WD108', header: { title: 'Test' } };
  wd.onSessionEvent(sess, { type: 'turn/start' });
  wd.onSessionEvent(sess, { type: 'user-questions/asked' });
  wd.onSessionEvent(sess, { type: 'session/title', data: { title: 'Renamed' } });
  now108 += 5000;
  wd.scanStalls();
  assert(alerts108.length === 0, `#108 user-questions/asked 与 session/title 不清除 waitingForUser（alerts=${alerts108.length}）`);
  wd.onSessionEvent(sess, { type: 'user-questions/answered' });
  now108 += 5000;
  wd.scanStalls();
  assert(alerts108.length === 1 && alerts108[0].subtype === 'stall',
    `#108 user-questions/answered 后恢复 stall 检测（alerts=${alerts108.length}）`);

  // PR#121 评审修复：approval/decided 与 tool/result 均应清除 waitingForUser
  wd.onTurnIdle('WD108');
  const sessApp = { id: 'WD108-APP', header: { title: 'Approval' } };
  wd.onSessionEvent(sessApp, { type: 'turn/start' });
  wd.onSessionEvent(sessApp, { type: 'approval/asked' });
  wd.onSessionEvent(sessApp, { type: 'session/title', data: { title: 'Renamed2' } });
  now108 += 5000;
  wd.scanStalls();
  assert(alerts108.length === 1, `#108 approval/asked + session/title 期间不误报 stall（alerts=${alerts108.length}）`);
  wd.onSessionEvent(sessApp, { type: 'approval/decided' });
  now108 += 5000;
  wd.scanStalls();
  assert(alerts108.length === 2 && alerts108[1].sid === 'WD108-APP',
    `#108 approval/decided 清除 waitingForUser 并恢复 stall 检测（alerts=${alerts108.length}）`);

  wd.onTurnIdle('WD108-APP');
  const sessUq = { id: 'WD108-UQ', header: { title: 'Question' } };
  wd.onSessionEvent(sessUq, { type: 'turn/start' });
  wd.onSessionEvent(sessUq, { type: 'user-questions/asked' });
  wd.onSessionEvent(sessUq, { type: 'tool/result' });
  now108 += 5000;
  wd.scanStalls();
  assert(alerts108.length === 3 && alerts108[2].sid === 'WD108-UQ',
    `#108 tool/result 清除 waitingForUser 并恢复 stall 检测（alerts=${alerts108.length}）`);
  wd.dispose();
}

// ---- #109: store.applyPutBody 清理孤儿 routingRules[].webhookIds ----
{
  const { applyPutBody } = store;
  const cur = {
    webhooks: [{ id: 'w1', url: 'https://a.invalid/' }, { id: 'w2', url: 'https://b.invalid/' }],
    routingRules: [
      { id: 'r-two', enabled: true, action: 'webhooks-only', webhookIds: ['w1', 'w2'] },
      { id: 'r-one', enabled: true, action: 'allow', webhookIds: ['w1'] },
      { id: 'r-mute', enabled: true, action: 'mute', webhookIds: ['w1'] },
    ],
  };
  const next = applyPutBody(cur, { webhooks: [{ id: 'w2', url: 'https://b.invalid/' }] });
  const rTwo = next.routingRules.find((r) => r.id === 'r-two');
  const rOne = next.routingRules.find((r) => r.id === 'r-one');
  const rMute = next.routingRules.find((r) => r.id === 'r-mute');
  assert(rTwo.enabled === true && JSON.stringify(rTwo.webhookIds) === '["w2"]',
    '#109 删除 2 个目标之一时保留其余有效 ID 且保持启用');
  assert(rOne.enabled === false && rOne.webhookIds.length === 0,
    '#109 删除唯一目标时清空 webhookIds 并停用 allow/webhooks-only 规则（避免黑洞或误全量广播）');
  assert(rMute.enabled === true && rMute.webhookIds.length === 0,
    '#109 mute 规则仅清理孤儿 ID 不改动启用状态');
}

// ---- #110: SSE 建连时回放已有 subagentIds 快照帧 ----
{
  const { ctx, disposer } = setup({ dedupeMs: 0, watchdogIntervalMs: 0 });
  try {
    fireSessionEvent(ctx, { type: 'turn/start', session: { id: 'SUB-REPLAY-1', header: { origin: 'subagent' } } });
    await wait(10);
    const sse = openStream(ctx);
    await wait(20);
    const frames110 = sseFrames(sse.res);
    assert(frames110.some((f) => f.kind === 'agents' && Array.isArray(f.subagentSessionIds) && f.subagentSessionIds.includes('SUB-REPLAY-1')),
      `#110 SSE 建连即回放 subagentIds 快照帧（got=${JSON.stringify(frames110)}）`);
  } finally {
    disposer();
  }
}

// ---- #111: Host severity 映射与 sessionTitleOf 英文兜底 ----
{
  const { createHostNotifier } = await import('../lib/host/host-notify.js');
  const calls111 = [];
  const hn111 = createHostNotifier({
    platform: 'linux',
    env: { DISPLAY: ':0', PATH: '/usr/bin' },
    hasBinary: () => true,
    launch: (cmd, args) => {
      calls111.push(args);
      const ee = new EventEmitter();
      ee.kill = () => {};
      setImmediate(() => ee.emit('close', 0));
      return ee;
    },
  });
  await hn111.notify({ kind: 'remote', severity: 'error', sessionTitle: 'T', note: 'err' });
  await hn111.notify({ kind: 'remote', severity: 'warn', sessionTitle: 'T', note: 'warn' });
  await hn111.notify({ kind: 'remote', severity: 'info', sessionTitle: 'T', note: 'info' });
  assert(calls111[0].includes('--urgency=critical')
    && calls111[1].includes('--urgency=critical')
    && calls111[2].includes('--urgency=normal'),
  `#111 Linux notify-send 按 severity 映射 urgency（got=${JSON.stringify(calls111)}）`);

  const bkErr = webhook.buildWebhookRequest({ channel: 'bark', url: 'https://api.day.app/d' }, { kind: 'remote', severity: 'error', sessionTitle: 'T', note: 'e' });
  const bkWarn = webhook.buildWebhookRequest({ channel: 'bark', url: 'https://api.day.app/d' }, { kind: 'remote', severity: 'warn', sessionTitle: 'T', note: 'w' });
  const bkInfo = webhook.buildWebhookRequest({ channel: 'bark', url: 'https://api.day.app/d' }, { kind: 'remote', severity: 'info', sessionTitle: 'T', note: 'i' });
  assert(bkErr.body.level === 'timeSensitive' && bkWarn.body.level === 'timeSensitive' && bkInfo.body.level === 'active',
    '#111 Bark 按 severity 映射 level');

  const ntErr = webhook.buildWebhookRequest({ channel: 'ntfy', url: 'https://ntfy.sh/t' }, { kind: 'remote', severity: 'error', sessionTitle: 'T', note: 'e' });
  const ntWarn = webhook.buildWebhookRequest({ channel: 'ntfy', url: 'https://ntfy.sh/t' }, { kind: 'remote', severity: 'warn', sessionTitle: 'T', note: 'w' });
  const ntInfo = webhook.buildWebhookRequest({ channel: 'ntfy', url: 'https://ntfy.sh/t' }, { kind: 'remote', severity: 'info', sessionTitle: 'T', note: 'i' });
  assert(ntErr.headers['X-Priority'] === '4' && ntErr.headers['X-Tags'] === 'x'
    && ntWarn.headers['X-Priority'] === '4' && ntWarn.headers['X-Tags'] === 'warning'
    && ntInfo.headers['X-Priority'] === '3' && ntInfo.headers['X-Tags'] === 'lighthouse',
  '#111 ntfy 按 severity 映射 X-Priority 与 X-Tags');

  const { ctx, disposer } = setup({ dedupeMs: 0, watchdogIntervalMs: 0 });
  try {
    await putConfig(ctx, { enabled: true, language: 'en', hostNotify: false, webhooks: [] });
    fireAgentEvent(ctx, 'agent/error', { turn: { id: 't1' }, error: new Error('boom'), agent: { id: 'S-EN-1', session: { id: 'S-EN-1', header: {} } } });
    fireAgentEvent(ctx, 'agent/request-error', { turn: { id: 't2' }, failure: { code: 'auth_error', message: 'bad' }, agent: { id: 'S-EN-2', session: { id: 'S-EN-2', header: {} } } });
    await wait(20);
    const inboxRes = await callApi(ctx, '/pharos/api/inbox', { method: 'GET' }).done;
    const inboxItems = JSON.parse(inboxRes.body).items || [];
    const e1 = inboxItems.find((i) => i.sessionId === 'S-EN-1');
    const e2 = inboxItems.find((i) => i.sessionId === 'S-EN-2');
    assert(e1?.sessionTitle === 'Session' && e2?.sessionTitle === 'Session',
      `#111 language=en 下 agent/error 与 request/error 无标题会话兜底为 Session（got=${JSON.stringify([e1?.sessionTitle, e2?.sessionTitle])}）`);
  } finally {
    disposer();
  }
}

// ---- Round 4 P1: #122 「撤销重置」服务端快照恢复密钥 / #123 dispose 保护队列 / #128 旧配置迁移 ----
{
  // #122: recordResetUndo + POST /pharos/api/config/undo-reset 恢复明文 apiToken 与 webhook secret，且不落盘标志位
  const { ctx, disposer } = setup({
    dedupeMs: 0,
    watchdogIntervalMs: 0,
    config: {
      enabled: true,
      apiToken: 'tok-orig-122',
      webhooks: [{ id: 'w-122', name: 'orig', channel: 'slack', url: 'https://hooks.slack.com/services/a/b/c', secret: 'sec-orig-122', events: [], enabled: true }],
    },
  });
  try {
    const cfgFile = path.join(profileDir, 'pharos.json');
    const resetRes = await putConfig(ctx, { enabled: true, apiToken: '', webhooks: [], recordResetUndo: true });
    assert(resetRes.res.state.status === 200, '#122 带 recordResetUndo 的重置 PUT 返回 200');
    const afterResetDisk = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert(afterResetDisk.apiToken === '' && afterResetDisk.webhooks.length === 0 && !('recordResetUndo' in afterResetDisk),
      '#122 重置后磁盘清空密钥且不持久化 recordResetUndo');

    // 跨源 POST 拒绝，同源 POST 恢复完整配置（含真实密钥）
    const crossOriginUndo = await callApi(ctx, '/pharos/api/config/undo-reset', {
      method: 'POST', headers: { origin: 'https://evil.test' },
    }).done;
    assert(crossOriginUndo.state.status === 403, '#122 undo-reset 拒绝跨源请求');

    const undoRes = await callApi(ctx, '/pharos/api/config/undo-reset', { method: 'POST' }).done;
    assert(undoRes.state.status === 200, '#122 undo-reset 返回 200');
    const maskedUndo = JSON.parse(undoRes.body);
    assert(maskedUndo.apiToken === '***' && maskedUndo.webhooks[0]?.id === 'w-122' && maskedUndo.webhooks[0]?.secret === '***',
      '#122 undo-reset 响应对密钥正确打码');
    const restoredDisk = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert(restoredDisk.apiToken === 'tok-orig-122' && restoredDisk.webhooks[0]?.secret === 'sec-orig-122',
      '#122 undo-reset 实际恢复磁盘上的明文 apiToken 与 webhook secret');

    const undoAgain = await callApi(ctx, '/pharos/api/config/undo-reset', { method: 'POST' }).done;
    assert(undoAgain.state.status === 409, '#122 二次 undo-reset 返回 409（快照已消费）');

    // PR#132 review #2: 重置后继续编辑再撤销，应返回 409 且不回滚后续修改
    await putConfig(ctx, { enabled: true, apiToken: '', webhooks: [], recordResetUndo: true });
    await putConfig(ctx, { sound: false });
    const undoAfterEdit = await callApi(ctx, '/pharos/api/config/undo-reset', { method: 'POST' }).done;
    assert(undoAfterEdit.state.status === 409, 'PR#132-#2 重置后再次编辑再点 undo-reset 返回 409');
    const diskAfterEdit = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert(diskAfterEdit.sound === false, 'PR#132-#2 undo-reset 被拒后未回滚重置后的 sound=false 修改');

    // 常规 PUT 传未知 webhook id 的 "***" 仍按 PR#34 R2 丢弃掩码（不回归）
    await putConfig(ctx, { webhooks: [{ id: 'w-unknown-122', channel: 'generic', url: 'https://x.invalid/u', secret: '***', enabled: true }] });
    const unknownDisk = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert(unknownDisk.webhooks[0]?.secret === undefined, '#122 常规 PUT 未知 id 传入 "***" 仍丢弃掩码');
  } finally {
    disposer();
  }
}
{
  // #123: store.dispose() 后排队/在途写入拒绝并抛 STORE_DISPOSED，不覆盖原文件；路由映射 503
  const tmp123 = fs.mkdtempSync(path.join(os.tmpdir(), 'pharos-123-'));
  try {
    const pName = 'p123';
    const pDir = path.join(tmp123, 'profiles', pName);
    fs.mkdirSync(pDir, { recursive: true });
    const pFile = path.join(pDir, 'pharos.json');
    fs.writeFileSync(pFile, JSON.stringify({ enabled: true, apiToken: 'keep-me-123', sound: true, toast: true }), 'utf8');
    const st123 = store.createStore({ get: (k) => (k === 'profileContext' ? { name: pName } : undefined) }, { DSH_HOME: tmp123 });
    const w1 = st123.update({ sound: false });
    const w2 = st123.update({ toast: false });
    st123.dispose();
    let e1 = null;
    let e2 = null;
    try { await w1; } catch (err) { e1 = err; }
    try { await w2; } catch (err) { e2 = err; }
    assert(e1?.code === 'STORE_DISPOSED' && e2?.code === 'STORE_DISPOSED',
      `#123 dispose 后排队写入抛 STORE_DISPOSED（got=${e1?.code},${e2?.code}）`);
    let e3 = null;
    try { await st123.setConfig({ enabled: false }); } catch (err) { e3 = err; }
    let e4 = null;
    try { await st123.undoReset(); } catch (err) { e4 = err; }
    assert(e3?.code === 'STORE_DISPOSED' && e4?.code === 'STORE_DISPOSED',
      '#123 dispose 后 setConfig 与 undoReset 同样抛 STORE_DISPOSED');
    const disk123 = JSON.parse(fs.readFileSync(pFile, 'utf8'));
    assert(disk123.apiToken === 'keep-me-123', '#123 dispose 后未覆盖原磁盘配置');

    // 路由层 STORE_DISPOSED -> 503
    const { registerRoutes } = await import('../lib/host/routes.js');
    let handler123 = null;
    const close123 = registerRoutes({
      webServer: { register: (r) => { handler123 = r.handler; } },
      store: {
        getConfig: () => ({ enabled: true }),
        update: async () => { const err = new Error('config store is disposed'); err.code = 'STORE_DISPOSED'; throw err; },
      },
      bus: { subscribe: () => () => {}, emit: () => true },
    });
    const req123 = makeReq({ method: 'PUT', url: '/pharos/api/config', headers: { 'content-type': 'application/json' }, body: { sound: false } });
    const res123 = makeRes();
    handler123(req123, res123);
    const deadline123 = RealDate.now() + 500;
    while (!res123.state.ended && RealDate.now() < deadline123) await wait(5);
    assert(res123.state.status === 503, `#123 PUT /config 遇 STORE_DISPOSED 返回 503（got=${res123.state.status}）`);
    close123();

    // PR#132 re-review #3: 写入途中 dispose()，已落盘写入正常 resolve（不误报 503），后续排队写入仍抛 STORE_DISPOSED
    const pNameMid = 'p123-mid';
    const pDirMid = path.join(tmp123, 'profiles', pNameMid);
    fs.mkdirSync(pDirMid, { recursive: true });
    const pFileMid = path.join(pDirMid, 'pharos.json');
    fs.writeFileSync(pFileMid, JSON.stringify({ enabled: true, sound: true, toast: true }), 'utf8');
    const stMid = store.createStore({ get: (k) => (k === 'profileContext' ? { name: pNameMid } : undefined) }, { DSH_HOME: tmp123 });
    const wInFlight = stMid.update({ sound: false });
    await Promise.resolve(); // let wInFlight pass assertNotDisposed() and start writeAtomic
    const wQueued = stMid.update({ toast: false });
    stMid.dispose();
    const inFlightRes = await wInFlight;
    let queuedErr = null;
    try { await wQueued; } catch (err) { queuedErr = err; }
    const diskMid = JSON.parse(fs.readFileSync(pFileMid, 'utf8'));
    assert(inFlightRes.sound === false && diskMid.sound === false && diskMid.toast === true
      && stMid.getConfig() === null && queuedErr?.code === 'STORE_DISPOSED',
    `PR#132 re-review #3 写入途中 dispose：已落盘写入正常返回、cache 保持 null、后续排队写入抛 STORE_DISPOSED（disk=${JSON.stringify(diskMid)}, queued=${queuedErr?.code}）`);
  } finally {
    fs.rmSync(tmp123, { recursive: true, force: true });
  }
}
{
  // #128: 旧配置 skipSubagents: false 与 doneHiddenOnly: false 启动加载迁移 + PUT 对称更新
  const tmp128 = fs.mkdtempSync(path.join(os.tmpdir(), 'pharos-128-'));
  try {
    const file128 = path.join(tmp128, 'pharos.json');
    fs.writeFileSync(file128, JSON.stringify({ skipSubagents: false, doneHiddenOnly: false }), 'utf8');
    const loaded128 = store.loadFromDiskSyncDetailed(file128, { backup: false });
    assert(loaded128.config.subagentFilterMode === 'none'
      && loaded128.config.skipSubagents === false
      && loaded128.config.doneNotifyMode === 'always'
      && loaded128.config.doneHiddenOnly === false,
    `#128 启动加载保留旧版 skipSubagents=false 与 doneHiddenOnly=false（got=${JSON.stringify({ sub: loaded128.config.subagentFilterMode, done: loaded128.config.doneNotifyMode })}）`);

    const putNext128 = store.applyPutBody(
      { ...store.DEFAULT_CONFIG, doneNotifyMode: 'hidden', doneHiddenOnly: true },
      { doneHiddenOnly: false },
    );
    assert(putNext128.doneNotifyMode === 'always' && putNext128.doneHiddenOnly === false,
      '#128 applyPutBody 仅传 doneHiddenOnly=false 时同步更新 doneNotifyMode=always');
  } finally {
    fs.rmSync(tmp128, { recursive: true, force: true });
  }
}

// ---- Round 5 P1 回归：#135 / #138 / #139 / #141 / #142 ----
{
  // #135: sseDelivered 需考虑浏览器通道全关与 doneNotifyMode='off'
  const { ctx, fetchStub, disposer } = setup({
    dedupeMs: 0,
    watchdogIntervalMs: 0,
    hostNotifier: { supported: false, platform: 'linux', notify: async () => ({ ok: false }) },
  });
  try {
    const stream = openStream(ctx);
    await stream.done;
    fetchStub.setImpl(async () => ({ ok: false, status: 400, headers: { get: () => null }, text: async () => 'bad' }));
    await putConfig(ctx, {
      enabled: true, toast: false, sound: false, blinkFallback: false, hostNotify: false,
      webhooks: [{ id: 'w135', channel: 'generic', url: 'https://example.invalid/hook', enabled: true }],
    });
    fireSessionEvent(ctx, { type: 'turn/start', session: { id: 'S135', header: { title: 'Demo' } } });
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'S135', header: { title: 'Demo' } } });
    await wait(20);
    const d135 = JSON.parse((await callApi(ctx, '/pharos/api/inbox/digest', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: {},
    }).done).body);
    const g135 = JSON.parse((await callApi(ctx, '/pharos/api/inbox').done).body);
    assert(d135.delivered === false && d135.reason === 'delivery-failed' && g135.unreadCount === 1,
      `#135 浏览器通道全关且 webhook 400 时 digest 不误报送达并保留未读（d=${JSON.stringify(d135)}, unread=${g135.unreadCount}）`);

    // pharos_notify 无 webhook 且浏览器通道全关时返回 delivered=false / no-channel
    await putConfig(ctx, { webhooks: [] });
    const tools135 = [];
    const toolsCb135 = ctx.injects.get('tools');
    if (typeof toolsCb135 === 'function') {
      toolsCb135({ tools: { register: (def) => { tools135.push(def); return () => {}; } } });
    }
    const pn135 = await tools135[0].execute({ message: 'hi' }, { agent: { id: 'PN135', session: { id: 'PN135' } } });
    assert(pn135.ok === true && pn135.delivered === false && pn135.reason === 'no-channel',
      `#135 浏览器通道全关且无 webhook 时 pharos_notify 返回 delivered=false/no-channel（${JSON.stringify(pn135)}）`);

    // doneNotifyMode='off' 且仅有 SSE 客户端时，done 帧不得计为 sseDelivered
    await putConfig(ctx, { toast: true, doneNotifyMode: 'off', webhooks: [] });
    const dOffRes = JSON.parse((await callApi(ctx, '/pharos/api/trigger', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: { body: 'remote-ok', sessionId: 'R135' },
    }).done).body);
    assert(dOffRes.delivered === true, '#135 非 done 帧在浏览器 toast=true + SSE 在线时仍计为送达');
    const doneFrame135 = frames.makeFrame({ kind: 'done', sessionId: 'D135-OFF' });
    const doneRes = doneFrame135 && store.applyPutBody(store.DEFAULT_CONFIG, { toast: true, doneNotifyMode: 'off', webhooks: [] });
    assert(doneRes.doneNotifyMode === 'off', '#135 applyPutBody 保留 doneNotifyMode=off');

    // 直接通过 store + host apply 验证 done 帧本身（dispatchWithResult 返回 no-channel）
    await putConfig(ctx, { enabled: true, toast: true, doneNotifyMode: 'off', hostNotify: false, webhooks: [] });
    const busFrames = [];
    const unsub135 = ctx.injects.get('webServer');
    assert(typeof unsub135 === 'function', '#135 webServer 已注册');
    // 注：turn/end 走 dispatch，不返回 deliveryPromise；这里验证 toast=false 时 /trigger 也为 no-channel
    await putConfig(ctx, { enabled: true, toast: false, sound: false, blinkFallback: false, hostNotify: false, webhooks: [] });
    const tOff = JSON.parse((await callApi(ctx, '/pharos/api/trigger', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: { body: 'no-ch', sessionId: 'R135-2' },
    }).done).body);
    assert(tOff.delivered === false && tOff.reason === 'no-channel',
      `#135 浏览器通道全关且无 webhook 时 /trigger 返回 no-channel（${JSON.stringify(tOff)}）`);

    // 权限 denied + 页面隐藏 + toast=true + sound=false + blinkFallback=false → 不误报 sseDelivered
    await putConfig(ctx, { enabled: true, toast: true, sound: false, blinkFallback: false, hostNotify: false, webhooks: [] });
    await callApi(ctx, '/pharos/api/presence', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: { clientId: 'c135-hidden', visible: false, focused: false, toastCapable: false },
    }).done;
    fireSessionEvent(ctx, { type: 'turn/start', session: { id: 'S135-H', header: { title: 'Hidden' } } });
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'S135-H', header: { title: 'Hidden' } } });
    await wait(20);
    const dHidden = JSON.parse((await callApi(ctx, '/pharos/api/inbox/digest', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: {},
    }).done).body);
    const gHidden = JSON.parse((await callApi(ctx, '/pharos/api/inbox').done).body);
    assert(dHidden.delivered === false && dHidden.reason === 'no-channel' && gHidden.unreadCount >= 1,
      `#135 权限 denied 且页面隐藏时 digest 不误报送达并保留未读（d=${JSON.stringify(dHidden)}, unread=${gHidden.unreadCount}）`);
    const pnHidden = await tools135[0].execute({ message: 'hi-hidden' }, { agent: { id: 'PN135H', session: { id: 'PN135H' } } });
    assert(pnHidden.ok === true && pnHidden.delivered === false && pnHidden.reason === 'no-channel',
      `#135 权限 denied 且页面隐藏时 pharos_notify 返回 no-channel（${JSON.stringify(pnHidden)}）`);

    // 页面变为可见（DOM toast 可见）→ digest 正常计为送达并标已读
    await callApi(ctx, '/pharos/api/presence', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: { clientId: 'c135-hidden', visible: true, focused: false, toastCapable: false },
    }).done;
    const dVisible = JSON.parse((await callApi(ctx, '/pharos/api/inbox/digest', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: {},
    }).done).body);
    const gVisible = JSON.parse((await callApi(ctx, '/pharos/api/inbox').done).body);
    assert(dVisible.delivered === true && gVisible.unreadCount === 0,
      `#135 页面可见时 DOM toast 可送达，digest 返回 delivered=true 并标已读（d=${JSON.stringify(dVisible)}, unread=${gVisible.unreadCount}）`);
    void busFrames;
  } finally {
    disposer();
  }
}
{
  // #138: quietHours 规范化（null / 空 start·end 回退，保留 '25:00' 维持 #15 fail-closed）
  const tmp138 = fs.mkdtempSync(path.join(os.tmpdir(), 'pharos-138-'));
  try {
    const file138 = path.join(tmp138, 'pharos.json');
    fs.writeFileSync(file138, JSON.stringify({ enabled: true, quietHours: null }), 'utf8');
    const loaded138 = store.loadFromDiskSyncDetailed(file138, { backup: false });
    assert(loaded138.config.quietHours && loaded138.config.quietHours.enabled === false
      && loaded138.config.quietHours.start === '23:00' && loaded138.config.quietHours.end === '08:00',
    `#138 pharos.json quietHours:null 规范化为默认对象（got=${JSON.stringify(loaded138.config.quietHours)}）`);

    const cur138 = { ...store.DEFAULT_CONFIG, quietHours: { enabled: true, start: '22:00', end: '07:00' } };
    const putNull = store.applyPutBody(cur138, { quietHours: null });
    assert(putNull.quietHours.enabled === true && putNull.quietHours.start === '22:00' && putNull.quietHours.end === '07:00',
      '#138 applyPutBody quietHours:null 保留原有效窗口');
    const putEmpty = store.applyPutBody(cur138, { quietHours: { enabled: true, start: '', end: '   ' } });
    assert(putEmpty.quietHours.enabled === true && putEmpty.quietHours.start === '22:00' && putEmpty.quietHours.end === '07:00',
      '#138 applyPutBody 空 start/end 保留原有效时间');
    const putBadClock = store.applyPutBody(cur138, { quietHours: { enabled: true, start: '09:00', end: '25:00' } });
    assert(putBadClock.quietHours.end === '25:00' && frames.isQuietNow(putBadClock, new Date(2026, 0, 1, 10, 0, 0)) === false,
      '#138 非空非法时间 25:00 保留原值并维持 #15 isQuietNow fail-closed');
  } finally {
    fs.rmSync(tmp138, { recursive: true, force: true });
  }
}
{
  // #139: SSRF 拦截 IPv6 翻译/隧道/保留前缀及内嵌云元数据地址，不误拦公网 IPv4/IPv6
  const alwaysBlockedV6 = [
    '64:ff9b::169.254.169.254',
    '64:ff9b:1::169.254.169.254',
    '64:ff9b:1:a9fe:0:a9fe::',
    '64:ff9b:1:a9fe:a9:fe00::',
    '64:ff9b:1:a9:fe:a9fe::',
    '64:ff9b:1:0:a9:fea9:fe00:0',
    '::169.254.169.254',
    '::ffff:0:169.254.169.254',
    '2002:a9fe:a9fe::1',
    '2001:0000:4136:e378:8000:63bf:5601:5601', // Teredo embedding ~169.254.169.254 (0x56015601 ^ 0xffffffff = 169.254.169.254)
  ];
  for (const addr of alwaysBlockedV6) {
    assert(webhook.validateWebhookIp(addr, { allowPrivate: false }).ok === false
      && webhook.validateWebhookIp(addr, { allowPrivate: true }).ok === false,
    `#139 内嵌元数据 IPv6 地址 ${addr} 在默认与 allowPrivate 下均被拦截`);
    assert(webhook.validateWebhookUrl(`http://[${addr}]/latest/meta-data/`, { allowPrivate: true }).ok === false,
      `#139 URL http://[${addr}]/ 恒被拦截`);
  }
  const defaultBlockedV6 = [
    '64:ff9b::127.0.0.1',
    '64:ff9b:1::10.0.0.1',
    '::127.0.0.1',
    '100::1',
    '2001::1',
    '2002:0102:0304::1',
  ];
  for (const addr of defaultBlockedV6) {
    assert(webhook.validateWebhookIp(addr, { allowPrivate: false }).ok === false,
      `#139 默认策略拦截特殊 IPv6 地址 ${addr}`);
  }
  assert(webhook.validateWebhookIp('::1', { allowPrivate: true }).ok === true
    && webhook.validateWebhookIp('::ffff:127.0.0.1', { allowPrivate: true }).ok === true
    && webhook.validateWebhookIp('64:ff9b:1::10.0.0.1', { allowPrivate: true }).ok === true,
  '#139 allowPrivate=true 仍放行 ::1、::ffff:127.0.0.1 与合法私网 NAT64');
  assert(webhook.validateWebhookIp('64:ff9b:1:a9fe::a00:1', { allowPrivate: true }).ok === false
    && webhook.validateWebhookIp('64:ff9b:1:a9fe::808:808', { allowPrivate: true }).ok === false,
  '#139 fail-closed 边界：共享 /48 中间位命中 169.254.0.0/16 的更具体 /96 前缀在 allowPrivate=true 下仍按安全优先拦截');
  assert(webhook.validateWebhookIp('93.184.216.34', { allowPrivate: false }).ok === true
    && webhook.validateWebhookIp('2606:2800:220:1:248:1893:25c8:1946', { allowPrivate: false }).ok === true,
  '#139 不误拦公网 IPv4 93.184.216.34 与公网 IPv6');
}
{
  // #136: store.update 携带相同 resetUndoId 重试时不覆盖原始撤销快照，且不落盘 resetUndoId
  const tmp136 = fs.mkdtempSync(path.join(os.tmpdir(), 'pharos-136-idemp-'));
  const st136 = store.createStore(makeStubCtx(), { DSH_HOME: tmp136 });
  try {
    await st136.update({
      apiToken: 'SECRET',
      webhooks: [{ id: 'w136', channel: 'generic', url: 'https://example.com/hook', secret: 'WHSEC', enabled: true }],
    });
    await st136.update({ apiToken: '', webhooks: [], recordResetUndo: true, resetUndoId: 'rst-id-1' });
    await st136.update({ apiToken: '', webhooks: [], recordResetUndo: true, resetUndoId: 'rst-id-1' });
    const rawDisk = JSON.parse(fs.readFileSync(st136.getPath(), 'utf8'));
    assert(!('resetUndoId' in rawDisk) && !('recordResetUndo' in rawDisk), '#136 磁盘 pharos.json 不持久化 resetUndoId/recordResetUndo');
    const restored = await st136.undoReset();
    assert(restored.apiToken === 'SECRET' && restored.webhooks?.[0]?.secret === 'WHSEC',
      `#136 相同 resetUndoId 重试不覆盖原始撤销快照，undoReset 完整恢复密钥（tok=${restored.apiToken}, wh=${restored.webhooks?.length}）`);
  } finally {
    st136.dispose();
    fs.rmSync(tmp136, { recursive: true, force: true });
  }
}
{
  // #141: dingtalk 空/纯空白 sessionTitle 回退 'dsh-pharos'
  const dtEmpty = webhook.buildWebhookRequest(
    { id: 'w141', channel: 'dingtalk', url: 'https://oapi.dingtalk.com/robot/send?access_token=t' },
    { id: 'f141a', kind: 'workflow', sessionId: 'wf1', sessionTitle: '', note: 'phase', ts: 1700000000000 },
  );
  const dtSpace = webhook.buildWebhookRequest(
    { id: 'w141', channel: 'dingtalk', url: 'https://oapi.dingtalk.com/robot/send?access_token=t' },
    { id: 'f141b', kind: 'workflow', sessionId: 'wf1', sessionTitle: '   ', note: 'phase', ts: 1700000000000 },
  );
  assert(dtEmpty.body.markdown.title === 'dsh-pharos' && dtSpace.body.markdown.title === 'dsh-pharos',
    `#141 dingtalk 空/空白标题回退 dsh-pharos（got=${JSON.stringify([dtEmpty.body.markdown.title, dtSpace.body.markdown.title])}）`);
}
{
  // #142: watchdog tool-loop 使用完整参数 SHA-256 指纹，不因 >512 字节同前缀误报
  const wdMod = await import('../lib/host/watchdog.js');
  const alerts142 = [];
  const wd142 = wdMod.createWatchdog({
    getConfig: () => ({ watchdog: { enabled: true, toolLoopThreshold: 3, cooldownMs: 0 } }),
    onAlert: (a) => alerts142.push(a),
    checkIntervalMs: 0,
  });
  const sess142 = { id: 'S142' };
  const prefix = 'a'.repeat(600);
  wd142.onSessionEvent(sess142, { type: 'turn/start' });
  for (let i = 1; i <= 3; i++) {
    wd142.onSessionEvent(sess142, { type: 'tool/call', data: { toolName: 'write_file', args: { path: '/app/x.js', content: prefix + i } } });
  }
  assert(alerts142.length === 0, `#142 600 字符同前缀不同尾部的 3 次调用不误报 tool-loop（got=${alerts142.length}）`);
  for (let i = 1; i <= 3; i++) {
    wd142.onSessionEvent(sess142, { type: 'tool/call', data: { toolName: 'write_file', args: { path: '/app/x.js', content: prefix + 'same' } } });
  }
  assert(alerts142.length === 1 && alerts142[0].subtype === 'tool-loop',
    `#142 完整参数完全相同的 3 次调用仍触发 tool-loop（got=${alerts142.length}）`);
  wd142.dispose();
}

// ---- v1.0 PR1: #117 持久化收件箱 ----
{
  const { createInbox } = await import('../lib/host/inbox.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pharos-inbox-117-'));
  const inboxFile = path.join(tmpDir, 'pharos-inbox.json');
  try {
    const b1 = createInbox({ maxSize: 10, persistPath: inboxFile, flushDelayMs: 5000 });
    b1.record({ id: 'i1', kind: 'done', sessionId: 'S1', sessionTitle: 'Deploy', note: 'all green', ts: 100 });
    b1.record({ id: 'i2', kind: 'error', sessionId: 'S2', sessionTitle: 'Build', note: 'oom killed', ts: 200 });
    b1.dispose(); // 同步刷盘
    assert(fs.existsSync(inboxFile), '#117 dispose() 将脏数据刷盘');

    const b2 = createInbox({ maxSize: 10, persistPath: inboxFile });
    const listAll = b2.list();
    assert(listAll.total === 2 && listAll.items[0].id === 'i2', '#117 重启后恢复收件箱条目与顺序');
    assert(b2.list({ kind: 'error' }).items.map((x) => x.id).join(',') === 'i2', '#117 list kind 过滤');
    assert(b2.list({ q: 'deploy' }).items.map((x) => x.id).join(',') === 'i1', '#117 list q 关键词过滤（大小写不敏感）');
    b2.dispose();

    const logs = [];
    fs.writeFileSync(inboxFile, '{not-valid-json', 'utf8');
    const b3 = createInbox({ maxSize: 10, persistPath: inboxFile, log: (m) => logs.push(m) });
    assert(b3.list().total === 0 && logs.length === 1, '#117 损坏 JSON 降级为空并记录日志');
    b3.dispose();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // GET /inbox?kind=&q=
  const { ctx, disposer } = setup();
  try {
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'SK1', header: {}, events: [{ type: 'session/title', data: { title: 'Alpha Task' } }] } });
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'error', error: { message: 'boom-beta' } }, session: { id: 'SK2', header: {}, events: [{ type: 'session/title', data: { title: 'Beta Task' } }] } });
    await wait(40);
    const byKind = JSON.parse((await callApi(ctx, '/pharos/api/inbox?kind=error').done).body);
    assert(byKind.total === 1 && byKind.items[0].sessionId === 'SK2', '#117 GET /inbox?kind= 过滤');
    const byQ = JSON.parse((await callApi(ctx, '/pharos/api/inbox?q=alpha').done).body);
    assert(byQ.total === 1 && byQ.items[0].sessionId === 'SK1', '#117 GET /inbox?q= 过滤');
  } finally { disposer(); }
}

// ---- v1.0 PR1: #116 Quick Snooze & #115 config SSE 广播 ----
{
  const { ctx, fetchStub, disposer } = setup({
    config: { enabled: true, awayDigest: true, webhooks: [{ id: 'w1', url: 'https://example.com/hook', channel: 'generic', enabled: true, events: ['done', 'remote'] }] },
  });
  fetchStub.setImpl(async () => fetchStub.okJson({ ok: true }));
  try {
    const { res, done } = openStream(ctx);
    await done;
    const s1 = await callApi(ctx, '/pharos/api/snooze', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: { durationMs: 60000 },
    }).done;
    const s1Body = JSON.parse(s1.body);
    assert(s1.state.status === 200 && s1Body.ok === true && s1Body.active === true && s1Body.snoozeUntil > Date.now(),
      `#116 POST /snooze 设置 durationMs 生效（${s1.body}）`);
    await wait(30);
    const cfgFrames = sseFrames(res).filter((f) => f.kind === 'config');
    assert(cfgFrames.length >= 1 && cfgFrames[cfgFrames.length - 1].config?.snoozeUntil === s1Body.snoozeUntil,
      '#115 /snooze 广播静默 config SSE 帧');

    // snooze 期间完成事件被抑制，理由为 snooze，不发 webhook
    const beforeWh = fetchStub.calls.length;
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'SNZ1', header: { title: 'Quiet Job' } } });
    await wait(50);
    assert(fetchStub.calls.length === beforeWh, '#116 snooze 期间不外发 webhook');
    const inb = JSON.parse((await callApi(ctx, '/pharos/api/inbox').done).body);
    assert(inb.items.some((it) => it.sessionId === 'SNZ1' && it.suppressedReason === 'snooze'),
      `#116 snooze 抑制记录 suppressedReason=snooze（items=${JSON.stringify(inb.items.map((x) => [x.sessionId, x.suppressedReason]))}）`);

    // 取消静音并触发摘要
    const s2 = await callApi(ctx, '/pharos/api/snooze', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: { durationMs: 0, digest: true },
    }).done;
    const s2Body = JSON.parse(s2.body);
    assert(s2.state.status === 200 && s2Body.active === false && s2Body.digest?.count >= 1,
      `#116 POST /snooze 清除并触发摘要（${s2.body}）`);

    // until 参数：过去时间戳视为 0
    const s3 = await callApi(ctx, '/pharos/api/snooze', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: { until: Date.now() - 1000 },
    }).done;
    const s3Body = JSON.parse(s3.body);
    assert(s3.state.status === 200 && s3Body.snoozeUntil === 0 && s3Body.active === false,
      '#116 POST /snooze until<=now 视为清除');

    // PUT /config 也广播 config 帧
    const beforeCfgCount = sseFrames(res).filter((f) => f.kind === 'config').length;
    await putConfig(ctx, { volume: 0.77 });
    await wait(30);
    const afterCfgFrames = sseFrames(res).filter((f) => f.kind === 'config');
    assert(afterCfgFrames.length > beforeCfgCount && afterCfgFrames[afterCfgFrames.length - 1].config?.volume === 0.77,
      '#115 PUT /config 广播静默 config SSE 帧');
  } finally { disposer(); }
}

// ---- v1.0 PR1: #118 会话级 watch / mute ----
{
  const hostCalls = [];
  const fakeHostNotifier = {
    supported: true,
    platform: 'linux',
    notify: async (frame) => { hostCalls.push(frame); return { ok: true }; },
  };
  const { ctx, fetchStub, disposer } = setup({
    hostNotifier: fakeHostNotifier,
    config: {
      enabled: true,
      hostNotify: true,
      doneNotifyMode: 'hidden',
      snoozeUntil: Date.now() + 600000,
      webhooks: [{ id: 'w1', url: 'https://example.com/hook', channel: 'generic', enabled: true, events: ['done', 'error'] }],
    },
  });
  fetchStub.setImpl(async () => fetchStub.okJson({ ok: true }));
  try {
    // mute 抑制桌面与 webhook，但仍入箱为 session-muted
    const rMute = await callApi(ctx, '/pharos/api/session-override', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: { sessionId: 'SMUTE', mode: 'mute' },
    }).done;
    assert(rMute.state.status === 200 && JSON.parse(rMute.body).overrides?.SMUTE?.mode === 'mute', '#118 POST /session-override mute');

    // 新连接 SSE 重放 session-overrides 快照
    const { res: res2, done: done2 } = openStream(ctx);
    await done2;
    const replayFrames = sseFrames(res2).filter((f) => f.kind === 'session-overrides');
    assert(replayFrames.length >= 1 && replayFrames[0].overrides?.SMUTE?.mode === 'mute', '#118 新 SSE 连接重放 session-overrides');

    // 设置 watch（bypass snooze & done-focused），自动在 done 后清除
    const rWatch = await callApi(ctx, '/pharos/api/session-override', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: { sessionId: 'SWATCH', mode: 'watch' },
    }).done;
    assert(rWatch.state.status === 200 && JSON.parse(rWatch.body).overrides?.SWATCH?.mode === 'watch', '#118 POST /session-override watch');

    // 模拟聚焦浏览器在场
    await callApi(ctx, '/pharos/api/presence', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: { clientId: 'tab-1', visible: true, focused: true, toastCapable: false },
    }).done;

    const beforeWh = fetchStub.calls.length;
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'error', error: { message: 'ignored' } }, session: { id: 'SMUTE', header: {} } });
    await wait(50);
    assert(fetchStub.calls.length === beforeWh && hostCalls.length === 0, '#118 mute 拦截 webhook 与 hostNotify');
    const inb = JSON.parse((await callApi(ctx, '/pharos/api/inbox').done).body);
    assert(inb.items.some((it) => it.sessionId === 'SMUTE' && it.suppressedReason === 'session-muted'), '#118 mute 仍入箱且 suppressedReason=session-muted');

    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'SWATCH', header: {} } });
    await wait(60);
    assert(fetchStub.calls.length === beforeWh + 1, '#118 watch 绕过 snooze 推送 webhook');
    assert(hostCalls.some((f) => f.sessionId === 'SWATCH' && f.watchOverride === true), '#118 watch 绕过 focused/snooze 推送 hostNotify');
    const afterOv = JSON.parse((await callApi(ctx, '/pharos/api/session-overrides').done).body);
    assert(!afterOv.overrides?.SWATCH, '#118 watch 在 done 后自动清除');
  } finally { disposer(); }
}

// ---- v1.0 PR1: #119 看门狗 token-budget 与 long-turn ----
{
  const { createWatchdog } = await import('../lib/host/watchdog.js');
  let clock = 1000;
  const alerts = [];
  const wd = createWatchdog({
    getConfig: () => ({ watchdog: { enabled: true, stallMs: 0, maxTurnTokens: 1000, maxTurnDurationMs: 5000, cooldownMs: 60000 } }),
    onAlert: (a) => alerts.push(a),
    now: () => clock,
    checkIntervalMs: 0,
  });
  const sess = { id: 'SWD119' };
  wd.onSessionEvent(sess, { type: 'turn/start' });
  wd.onTurnTokens('SWD119', 400);
  assert(alerts.length === 0, '#119 未达 token-budget 不告警');
  wd.onTurnTokens('SWD119', 700);
  assert(alerts.length === 1 && alerts[0].subtype === 'token-budget' && alerts[0].tokens === 1100, '#119 达到 token-budget 告警');

  // waitingForUser 期间暂停 long-turn 计时
  clock += 3000; // active = 3000
  wd.onSessionEvent(sess, { type: 'approval/asked' });
  clock += 10000; // waiting = 10000, active 仍为 3000
  wd.scanStalls();
  assert(alerts.filter((a) => a.subtype === 'long-turn').length === 0, '#119 等待审批期间不计入 long-turn');
  wd.onSessionEvent(sess, { type: 'approval/decided' });
  clock += 2500; // active = 5500 >= 5000
  wd.scanStalls();
  assert(alerts.filter((a) => a.subtype === 'long-turn').length === 1, '#119 扣除等待时长后达阈值触发 long-turn');
  wd.dispose();
}

// ---- v1.0 PR1: #144 分级升级链（Escalation Policy）----
{
  // 1) 无桌面通道：立即发 webhook
  const { ctx: ctxNoDesk, fetchStub: fetchNoDesk, disposer: dispNoDesk } = setup({
    config: {
      enabled: true,
      escalation: { enabled: true, delayMs: 80, events: ['error'], webhookIds: [], skipImmediateWebhooks: true },
      webhooks: [{ id: 'w1', url: 'https://example.com/hook', channel: 'generic', enabled: true, events: ['error'] }],
    },
  });
  fetchNoDesk.setImpl(async () => fetchNoDesk.okJson({ ok: true }));
  try {
    fireSessionEvent(ctxNoDesk, { type: 'turn/end', reason: { kind: 'error', error: { message: 'no-desk' } }, session: { id: 'ESC0', header: {} } });
    await wait(40);
    assert(fetchNoDesk.calls.length === 1, '#144 无桌面通道时立即外发 webhook');
  } finally { dispNoDesk(); }

  // 2) 有桌面通道：先暂缓，超时后升级推送 webhook；ack/user/message/approval/decided 可取消
  const { ctx, fetchStub, disposer } = setup({
    config: {
      enabled: true,
      escalation: { enabled: true, delayMs: 90, events: ['error'], webhookIds: ['w-esc'], skipImmediateWebhooks: true },
      webhooks: [
        { id: 'w-main', url: 'https://example.com/main', channel: 'generic', enabled: true, events: ['error'] },
        { id: 'w-esc', url: 'https://example.com/esc', channel: 'generic', enabled: true, events: ['error'] },
      ],
    },
  });
  fetchStub.setImpl(async () => fetchStub.okJson({ ok: true }));
  try {
    const { done } = openStream(ctx);
    await done;
    await callApi(ctx, '/pharos/api/presence', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: { clientId: 'esc-tab', visible: false, focused: false, toastCapable: true },
    }).done;

    // 2a) 超时未确认 → 升级推送至指定 w-esc
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'error', error: { message: 'unacked' } }, session: { id: 'ESC1', header: {} } });
    await wait(30);
    assert(fetchStub.calls.length === 0, '#144 桌面通道在线时暂缓立即 webhook');
    await wait(120);
    assert(fetchStub.calls.length === 1 && fetchStub.calls[0].url === 'https://example.com/esc',
      `#144 超时未确认自动升级推送到指定 webhookIds（calls=${JSON.stringify(fetchStub.calls.map((c) => c.url))}）`);

    // 2b) POST /escalation/ack 取消
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'error', error: { message: 'acked' } }, session: { id: 'ESC2', header: {} } });
    await wait(20);
    const ackRes = await callApi(ctx, '/pharos/api/escalation/ack', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: { sessionId: 'ESC2' },
    }).done;
    assert(ackRes.state.status === 200 && JSON.parse(ackRes.body).cleared === true, '#144 POST /escalation/ack 取消升级计时器');
    await wait(120);
    assert(fetchStub.calls.length === 1, '#144 ack 后超时不再推送');

    // 2c) user/message 自动取消
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'error', error: { message: 'user-replied' } }, session: { id: 'ESC3', header: {} } });
    await wait(20);
    fireSessionEvent(ctx, { type: 'user/message', session: { id: 'ESC3', header: {} } });
    await wait(120);
    assert(fetchStub.calls.length === 1, '#144 user/message 自动取消升级');

    // 2d) approval/decided 自动取消
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'error', error: { message: 'approved' } }, session: { id: 'ESC4', header: {} } });
    await wait(20);
    fireSessionEvent(ctx, { type: 'approval/decided', session: { id: 'ESC4', header: {} } });
    await wait(120);
    assert(fetchStub.calls.length === 1, '#144 approval/decided 自动取消升级');
  } finally { disposer(); }
}

// ---- PR#145 复审回归：#118 无 snooze/quiet 时 mute 拦截 webhook/hostNotify/升级，watch 绕过 minTurnDurationMs ----
{
  const hostCalls = [];
  const fakeHostNotifier = {
    supported: true,
    platform: 'linux',
    notify: async (frame) => { hostCalls.push(frame); return { ok: true }; },
  };
  const { ctx, fetchStub, disposer } = setup({
    hostNotifier: fakeHostNotifier,
    config: {
      enabled: true,
      hostNotify: true,
      minTurnDurationMs: 60000,
      escalation: { enabled: true, delayMs: 80, events: ['error'], webhookIds: [], skipImmediateWebhooks: true },
      webhooks: [{ id: 'w1', url: 'https://example.com/hook', channel: 'generic', enabled: true, events: ['done', 'error'] }],
    },
  });
  fetchStub.setImpl(async () => fetchStub.okJson({ ok: true }));
  try {
    // 无任何 quietHours/snooze，纯靠 mute 拦截 webhook 与 hostNotify
    await callApi(ctx, '/pharos/api/session-override', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: { sessionId: 'PMUTE', mode: 'mute' },
    }).done;
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'error', error: { message: 'must-mute' } }, session: { id: 'PMUTE', header: {} } });
    await wait(120);
    assert(fetchStub.calls.length === 0 && hostCalls.length === 0,
      `PR#145 #118 无 snooze 时 mute 真正拦截 webhook/hostNotify/升级（wh=${fetchStub.calls.length}, hn=${hostCalls.length}）`);

    // 挂起升级后设为 mute → 已挂起升级被取消
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'error', error: { message: 'esc-then-mute' } }, session: { id: 'PMUTE2', header: {} } });
    await wait(20);
    await callApi(ctx, '/pharos/api/session-override', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: { sessionId: 'PMUTE2', mode: 'mute' },
    }).done;
    await wait(120);
    assert(fetchStub.calls.length === 0, 'PR#145 #118 已挂起升级在 mute 后不再外发');

    // watch 绕过 host 侧 minTurnDurationMs（turn/end 路径）且自动清除
    await callApi(ctx, '/pharos/api/session-override', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: { sessionId: 'PSHORT1', mode: 'watch' },
    }).done;
    fireSessionEvent(ctx, { type: 'turn/start', session: { id: 'PSHORT1', header: {} } });
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'PSHORT1', header: {} } });
    await wait(50);
    assert(fetchStub.calls.length === 1, `PR#145 #118 watch 绕过 turn/end minTurnDurationMs（wh=${fetchStub.calls.length}）`);
    const ov1 = JSON.parse((await callApi(ctx, '/pharos/api/session-overrides').done).body);
    assert(!ov1.overrides?.PSHORT1, 'PR#145 #118 watch 在短回合 turn/end done 后自动清除');

    // watch 绕过 host 侧 minTurnDurationMs（agent/status idle 兜底路径）且自动清除
    await callApi(ctx, '/pharos/api/session-override', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: { sessionId: 'PSHORT2', mode: 'watch' },
    }).done;
    fireSessionEvent(ctx, { type: 'turn/start', session: { id: 'PSHORT2', header: {} } });
    fireAgentEvent(ctx, 'agent/status', { status: 'idle', agent: { id: 'PSHORT2', session: { id: 'PSHORT2', header: {} } } });
    await wait(50);
    assert(fetchStub.calls.length === 2, `PR#145 #118 watch 绕过 agent/status idle minTurnDurationMs（wh=${fetchStub.calls.length}）`);
    const ov2 = JSON.parse((await callApi(ctx, '/pharos/api/session-overrides').done).body);
    assert(!ov2.overrides?.PSHORT2, 'PR#145 #118 watch 在 agent/status idle done 后自动清除');
  } finally { disposer(); }
}

// ---- PR#145 复审回归：#144 关闭/移除事件取消挂起、skipImmediateWebhooks:false、同会话多事件、turn/end 与按条 inbox/read ack ----
{
  const { ctx, fetchStub, disposer } = setup({
    config: {
      enabled: true,
      escalation: { enabled: true, delayMs: 80, events: ['error', 'watchdog'], webhookIds: [], skipImmediateWebhooks: true },
      webhooks: [{ id: 'w1', url: 'https://example.com/hook', channel: 'generic', enabled: true, events: ['error', 'watchdog', 'needs-you'] }],
    },
  });
  fetchStub.setImpl(async () => fetchStub.okJson({ ok: true }));
  try {
    const { done } = openStream(ctx);
    await done;
    await callApi(ctx, '/pharos/api/presence', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: { clientId: 'esc-r2', visible: false, focused: false, toastCapable: true },
    }).done;

    // 关闭 escalation.enabled 取消已挂起计时器
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'error', error: { message: 'cancel-by-disable' } }, session: { id: 'ER1', header: {} } });
    await wait(15);
    await putConfig(ctx, { escalation: { enabled: false, delayMs: 80, events: ['error', 'watchdog'], webhookIds: [], skipImmediateWebhooks: true } });
    await wait(110);
    assert(fetchStub.calls.length === 0, 'PR#145 #144 关闭 escalation.enabled 取消挂起计时器');

    // 从 events 移除某事件取消已挂起计时器
    await putConfig(ctx, { escalation: { enabled: true, delayMs: 80, events: ['error', 'watchdog'], webhookIds: [], skipImmediateWebhooks: true } });
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'error', error: { message: 'cancel-by-events' } }, session: { id: 'ER2', header: {} } });
    await wait(15);
    await putConfig(ctx, { escalation: { enabled: true, delayMs: 80, events: ['watchdog'], webhookIds: [], skipImmediateWebhooks: true } });
    await wait(110);
    assert(fetchStub.calls.length === 0, 'PR#145 #144 从 events 移除后取消已挂起计时器');

    // turn/end 取消先前挂起的升级
    await putConfig(ctx, { escalation: { enabled: true, delayMs: 80, events: ['error', 'watchdog'], webhookIds: [], skipImmediateWebhooks: true } });
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'error', error: { message: 'turn-end-ack' } }, session: { id: 'ER3', header: {} } });
    await wait(15);
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'ER3', header: {} } });
    await wait(110);
    assert(fetchStub.calls.length === 0, 'PR#145 #144 turn/end 取消先前挂起的升级');

    // 按条 POST /inbox/read { ids: [id] } 取消对应会话升级
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'error', error: { message: 'inbox-item-ack' } }, session: { id: 'ER4', header: {} } });
    await wait(15);
    const inb = JSON.parse((await callApi(ctx, '/pharos/api/inbox').done).body);
    const er4Item = inb.items.find((it) => it.sessionId === 'ER4');
    assert(er4Item, 'PR#145 #144 收件箱存在 ER4 记录');
    await callApi(ctx, '/pharos/api/inbox/read', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: { ids: [er4Item.id] },
    }).done;
    await wait(110);
    assert(fetchStub.calls.length === 0, 'PR#145 #144 按条 inbox/read 取消对应会话升级');

    // skipImmediateWebhooks:false → 立即发送且仍调度延迟升级
    await putConfig(ctx, { escalation: { enabled: true, delayMs: 80, events: ['error'], webhookIds: [], skipImmediateWebhooks: false } });
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'error', error: { message: 'both-imm-and-esc' } }, session: { id: 'ER5', header: {} } });
    await wait(25);
    assert(fetchStub.calls.length === 1, `PR#145 #144 skipImmediateWebhooks:false 立即发 webhook（wh=${fetchStub.calls.length}）`);
    await wait(100);
    assert(fetchStub.calls.length === 2, `PR#145 #144 skipImmediateWebhooks:false 超时仍发升级（wh=${fetchStub.calls.length}）`);
  } finally { disposer(); }

  // 同会话多条事件不互相覆盖，ackSession 取消全部
  const { createEscalationManager } = await import('../lib/host/escalation.js');
  const escalated = [];
  const mgr = createEscalationManager({
    getConfig: () => ({ enabled: true, delayMs: 60, events: ['error', 'watchdog'], webhookIds: [], skipImmediateWebhooks: true }),
    onEscalate: (f) => escalated.push(f.id),
  });
  mgr.schedule({ id: 'f1', kind: 'error', sessionId: 'SMULTI' });
  mgr.schedule({ id: 'f2', kind: 'watchdog', sessionId: 'SMULTI' });
  assert(mgr.pendingCount() === 2, 'PR#145 #144 同会话多条升级事件不互相覆盖');
  await wait(100);
  assert(escalated.length === 2 && escalated.includes('f1') && escalated.includes('f2'),
    `PR#145 #144 同会话两条事件均触发升级（got=${JSON.stringify(escalated)}）`);
  mgr.schedule({ id: 'f3', kind: 'error', sessionId: 'SMULTI' });
  mgr.schedule({ id: 'f4', kind: 'watchdog', sessionId: 'SMULTI' });
  assert(mgr.ackSession('SMULTI') === true && mgr.pendingCount() === 0, 'PR#145 #144 ackSession 取消同会话全部挂起任务');
  mgr.dispose();
}

// ---- PR#145 复审回归：#117 并发 flush/dispose 竞态不丢数据 + 失败写保留 dirty ----
{
  const { createInbox } = await import('../lib/host/inbox.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pharos-inbox-race-'));
  const inboxFile = path.join(tmpDir, 'pharos-inbox.json');
  try {
    const box = createInbox({ maxSize: 10, persistPath: inboxFile, flushDelayMs: 5000 });
    box.record({ id: 'A', kind: 'done', sessionId: 'S1', note: 'first', ts: 1 });
    const pendingFlush = box.flush(); // 启动异步写 [A]
    box.record({ id: 'B', kind: 'done', sessionId: 'S2', note: 'second', ts: 2 });
    box.dispose(); // 同步写 [A,B] 并使在途 [A] 失效
    await pendingFlush;
    const saved = JSON.parse(fs.readFileSync(inboxFile, 'utf8'));
    assert(saved.map((x) => x.id).join(',') === 'A,B',
      `PR#145 #117 flush/dispose 竞态不丢失最新记录（saved=${JSON.stringify(saved.map((x) => x.id))}）`);

    // 写失败（目标路径是目录）保留 dirty，恢复路径后重试成功
    const badDir = path.join(tmpDir, 'is-a-dir');
    fs.mkdirSync(badDir);
    const box2 = createInbox({ maxSize: 10, persistPath: badDir, flushDelayMs: 5000, log: () => {} });
    box2.record({ id: 'R1', kind: 'done', sessionId: 'S1', note: 'retry-me', ts: 1 });
    await box2.flush(); // 失败，应保留 dirty
    fs.rmdirSync(badDir);
    await box2.flush(); // 重试成功
    assert(JSON.parse(fs.readFileSync(badDir, 'utf8')).map((x) => x.id).join(',') === 'R1',
      'PR#145 #117 异步写失败保留 dirty 且重试可落盘');
    box2.dispose();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---- PR#145 复审回归：#119 host 集成 assistant/message.usage → token-budget 告警 ----
{
  const { ctx, disposer } = setup({
    config: {
      enabled: true,
      watchdog: { enabled: true, stallMs: 0, maxTurnTokens: 500, maxTurnDurationMs: 0, cooldownMs: 60000 },
    },
  });
  try {
    const { res, done } = openStream(ctx);
    await done;
    const sess = { id: 'SINT119', header: {} };
    fireSessionEvent(ctx, { type: 'turn/start', session: sess });
    fireSessionEvent(ctx, { type: 'assistant/message', session: sess, usage: { totalTokens: 600 } });
    await wait(50);
    const wdFrames = sseFrames(res).filter((f) => f.kind === 'watchdog' && f.subtype === 'token-budget' && f.sessionId === 'SINT119');
    assert(wdFrames.length === 1 && wdFrames[0].tokens === 600,
      `PR#145 #119 host 集成 assistant/message.usage 触发 token-budget（got=${JSON.stringify(wdFrames.map((f) => [f.subtype, f.tokens]))}）`);
  } finally { disposer(); }
}

// ---- PR#145 二次复核回归：#117 迟到异步 rename 不覆盖 dispose 最终快照 + #144 agent/status idle ack ----
{
  const { createInbox } = await import('../lib/host/inbox.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pharos-inbox-late-rename-'));
  const inboxFile = path.join(tmpDir, 'pharos-inbox.json');
  try {
    let renameStarted = false;
    const delayedRename = async (from, to) => {
      renameStarted = true;
      await wait(80);
      await fs.promises.rename(from, to);
    };
    const box = createInbox({ maxSize: 10, persistPath: inboxFile, flushDelayMs: 5000, renameImpl: delayedRename });
    box.record({ id: 'A', kind: 'done', sessionId: 'S1', note: 'first', ts: 1 });
    const pendingFlush = box.flush();
    await wait(15); // 确保 delayedRename 已进入在途阶段
    assert(renameStarted, 'PR#145 #117 探针 rename 已进入在途阶段');
    box.record({ id: 'B', kind: 'done', sessionId: 'S2', note: 'second', ts: 2 });
    box.dispose();
    await pendingFlush;
    const saved = JSON.parse(fs.readFileSync(inboxFile, 'utf8'));
    assert(saved.map((x) => x.id).join(',') === 'A,B',
      `PR#145 #117 迟到异步 rename 完成后最终快照仍为 [A,B]（saved=${JSON.stringify(saved.map((x) => x.id))}）`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // agent/status idle：正常收尾（turn/end 已消费 record）不取消刚创建的 error 升级；真正兜底（record 仍在）才取消先前的挂起升级
  const { ctx, fetchStub, disposer } = setup({
    config: {
      enabled: true,
      watchdog: { enabled: true, stallMs: 0, maxTurnTokens: 500, maxTurnDurationMs: 0, cooldownMs: 60000 },
      escalation: { enabled: true, delayMs: 80, events: ['error', 'watchdog'], webhookIds: [], skipImmediateWebhooks: true },
      webhooks: [{ id: 'w1', url: 'https://example.com/hook', channel: 'generic', enabled: true, events: ['error', 'watchdog'] }],
    },
  });
  fetchStub.setImpl(async () => fetchStub.okJson({ ok: true }));
  try {
    const { done } = openStream(ctx);
    await done;
    await callApi(ctx, '/pharos/api/presence', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: { clientId: 'esc-idle', visible: false, focused: false, toastCapable: true },
    }).done;

    // 1) 反向回归：turn/start → turn/end(error) → 紧随其后的 agent/status idle 不得取消 error 升级
    const sessErr = { id: 'ESC-IDLE-NORMAL', header: {} };
    fireSessionEvent(ctx, { type: 'turn/start', session: sessErr });
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'error', error: { message: 'normal-tail-after-error' } }, session: sessErr });
    await wait(20);
    fireAgentEvent(ctx, 'agent/status', { status: 'idle', agent: { id: 'ESC-IDLE-NORMAL', session: sessErr } });
    await wait(120);
    assert(fetchStub.calls.length === 1,
      `PR#145 #144 turn/end(error) 后紧随的 agent/status idle 不取消升级（calls=${fetchStub.calls.length}）`);

    // 2) 真正兜底：turn/start → watchdog(token-budget) 挂起升级（record 仍在）→ agent/status idle 兜底取消升级
    const sessFb = { id: 'ESC-IDLE-FALLBACK', header: {} };
    fireSessionEvent(ctx, { type: 'turn/start', session: sessFb });
    fireSessionEvent(ctx, { type: 'assistant/message', session: sessFb, usage: { totalTokens: 600 } });
    await wait(20);
    fireAgentEvent(ctx, 'agent/status', { status: 'idle', agent: { id: 'ESC-IDLE-FALLBACK', session: sessFb } });
    await wait(120);
    assert(fetchStub.calls.length === 1,
      `PR#145 #144 agent/status idle 兜底（record 仍在）取消先前挂起的升级（calls=${fetchStub.calls.length}）`);
  } finally { disposer(); }
}

// ---- v1.0 PR3: #112 POST /pharos/api/webhooks/test 与 DELETE /pharos/api/webhooks/failures ----
{
  const { ctx, fetchStub, disposer } = setup({
    config: {
      enabled: true,
      allowPrivateWebhookUrls: false,
      snoozeUntil: Date.now() + 600000, // 验证单条测试不受 snooze/quiet 拦截
      webhooks: [
        { id: 'wh-saved', name: 'Saved', channel: 'generic', url: 'https://example.com/hook', secret: 'TOPSECRET', enabled: true, events: ['done'] },
      ],
    },
  });
  fetchStub.setImpl(async () => fetchStub.okJson({ ok: true }));
  try {
    // 1) 正常公网测试（绕过 snooze，且掩码密钥在 id+url+channel 匹配时回填用于 HMAC 签名）
    const t1 = await callApi(ctx, '/pharos/api/webhooks/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: { id: 'wh-saved', channel: 'generic', url: 'https://example.com/hook', secret: '***', includeLocation: true },
    }).done;
    const t1Body = JSON.parse(t1.body);
    assert(t1.state.status === 200 && t1Body.ok === true && t1Body.status === 200 && typeof t1Body.latencyMs === 'number',
      `#112 POST /webhooks/test 成功返回 ok/status/latencyMs（${t1.body}）`);
    const sentCall = fetchStub.calls.at(-1);
    const sentHeaders = sentCall?.opts?.headers || {};
    const sentBody = JSON.parse(sentCall?.opts?.body || '{}');
    assert(Boolean(sentHeaders['webhook-signature']), '#112 匹配已保存行时掩码密钥被安全还原并签名');
    assert(sentBody.cwd === '/workspace/demo-app' && sentBody.branch === 'main',
      '#112 includeLocation=true 时测试载荷包含 cwd 与 branch');

    // 2) 安全防护：修改 URL 但仍携带 *** 必须拒绝，防止密钥外泄
    const beforeCalls = fetchStub.calls.length;
    const tLeak = await callApi(ctx, '/pharos/api/webhooks/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: { id: 'wh-saved', channel: 'generic', url: 'https://evil.example/steal', secret: '***' },
    }).done;
    assert(tLeak.state.status === 400 && fetchStub.calls.length === beforeCalls,
      `#112 修改 URL 时拒绝回填掩码密钥（status=${tLeak.state.status}）`);

    // 3) SSRF 私网地址拦截（不写入失败环缓冲，不发起 fetch）
    const tPriv = await callApi(ctx, '/pharos/api/webhooks/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: { channel: 'generic', url: 'http://127.0.0.1:9999/hook' },
    }).done;
    const tPrivBody = JSON.parse(tPriv.body);
    assert(tPriv.state.status === 200 && tPrivBody.ok === false && fetchStub.calls.length === beforeCalls,
      `#112 私网 URL 在测试端点同样受 SSRF 拦截（${tPriv.body}）`);
    const failAfterTest = JSON.parse((await callApi(ctx, '/pharos/api/webhooks/failures').done).body);
    assert(failAfterTest.failures.length === 0, '#112 单条测试失败不污染失败日志环缓冲');

    // 4) 参数校验：缺 url / telegram 缺 chatId 返回 400
    const tNoUrl = await callApi(ctx, '/pharos/api/webhooks/test', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: { channel: 'generic' },
    }).done;
    assert(tNoUrl.state.status === 400, '#112 缺 url 返回 400');
    const tTgNoChat = await callApi(ctx, '/pharos/api/webhooks/test', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: { channel: 'telegram', url: 'https://api.telegram.org' },
    }).done;
    assert(tTgNoChat.state.status === 400, '#112 telegram 缺 chatId 返回 400');

    // 5) DELETE /pharos/api/webhooks/failures：产生一条真实失败 → 查询 → 跨源拒绝 → 同源清空
    await putConfig(ctx, { snoozeUntil: 0, webhooks: [{ id: 'w-fail', channel: 'generic', url: 'http://127.0.0.1:9999/bad', enabled: true, events: ['done'] }] });
    fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: { id: 'WF1', header: {} } });
    await wait(50);
    const f1 = JSON.parse((await callApi(ctx, '/pharos/api/webhooks/failures').done).body);
    assert(f1.failures.length === 1, `#112 真实失败已记录（count=${f1.failures.length}）`);
    const delCross = await callApi(ctx, '/pharos/api/webhooks/failures', {
      method: 'DELETE', headers: { origin: 'https://evil.example' },
    }).done;
    assert(delCross.state.status === 403, '#112 DELETE /webhooks/failures 跨源返回 403');
    const delOk = await callApi(ctx, '/pharos/api/webhooks/failures', { method: 'DELETE' }).done;
    const delBody = JSON.parse(delOk.body);
    assert(delOk.state.status === 200 && delBody.ok === true && delBody.cleared === 1,
      `#112 DELETE /webhooks/failures 清空失败记录（${delOk.body}）`);
    const f2 = JSON.parse((await callApi(ctx, '/pharos/api/webhooks/failures').done).body);
    assert(f2.failures.length === 0, '#112 清空后 GET /webhooks/failures 返回空数组');
  } finally { disposer(); }
}

// ---- v1.0 PR4: #148 双向远程审批内核、DSH waterfall 桥接与签名移动端确认页 ----
{
  const routesMod = await import('../lib/host/routes.js');
  const webhookMod = await import('../lib/host/webhook.js');

  assert(routesMod.pharosRouteAuth({ url: '/pharos/api/remote/action/AbCdEfGh12345678?sig=xyz' }) === 'anonymous',
    '#148 pharosRouteAuth 仅对 /pharos/api/remote/action/:id 放行 anonymous');
  assert(routesMod.pharosRouteAuth({ url: '/pharos/api/remote/pending' }) === 'required',
    '#148 pharosRouteAuth 保持 /pharos/api/remote/pending 为 required');

  // Webhook 链接附加检查（generic 保留 remoteAction、ntfy 设 Click 头、markdown 渠道带链接）
  const raFrame = {
    id: 'fr-ra', kind: 'needs-you', sessionId: 'SRA', sessionTitle: 'Demo', note: 'Approve bash', ts: Date.now(),
    remoteAction: { actionId: 'act1234567890123', kind: 'approval', webUrl: 'https://my.ts.net/pharos/api/remote/action/act1234567890123?sig=abc', expiresAt: Date.now() + 60000 },
  };
  const ntfyReq = webhookMod.buildWebhookRequest({ channel: 'ntfy', url: 'https://ntfy.sh/topic' }, raFrame, { language: 'en' });
  assert(ntfyReq.headers.Click === raFrame.remoteAction.webUrl && ntfyReq.body.includes(raFrame.remoteAction.webUrl),
    '#148 ntfy 载荷附加 remoteAction.webUrl 与 Click 头');
  const genReq = webhookMod.buildWebhookRequest({ channel: 'generic', url: 'https://example.com/hook' }, raFrame, { language: 'en' });
  assert(genReq.body.remoteAction?.webUrl === raFrame.remoteAction.webUrl,
    '#148 generic JSON 载荷保留 remoteAction 对象');
  const slackReq = webhookMod.buildWebhookRequest({ channel: 'slack', url: 'https://hooks.slack.com/x' }, raFrame, { language: 'en' });
  assert(slackReq.body.text.includes(`<${raFrame.remoteAction.webUrl}|Handle remotely>`),
    '#148 slack 载荷附加远程处理链接');

  // 1) 默认关闭：/remote/action/:id 返回 404，approval/request 透传不变
  {
    const { ctx, disposer } = setup({ config: { enabled: true } });
    try {
      const r404 = await callApi(ctx, '/pharos/api/remote/action/AbCdEfGh12345678?sig=x').done;
      assert(r404.state.status === 404, '#148 默认关闭时 /remote/action/:id 返回 404');
      let nextCalls = 0;
      const out = await ctx.handlers.get('approval/request')({ toolName: 'bash', callId: 'c0' }, () => { nextCalls++; return 'unavailable'; });
      assert(nextCalls === 1 && out === 'unavailable', '#148 默认关闭时 approval/request 原样透传');
    } finally { disposer(); }
  }

  // 2) 开启远程审批 + 签名移动端确认页
  {
    const cancelledCalls = [];
    const fakeAgent = { id: 'SRA1', session: { id: 'SRA1', header: {} }, cancel: (cause, opts) => cancelledCalls.push({ cause, opts }) };
    const { ctx, fetchStub, disposer } = setup({
      config: {
        enabled: true,
        language: 'en',
        watchdog: { enabled: true, stallMs: 0, maxTurnTokens: 100, maxTurnDurationMs: 0, cooldownMs: 60000 },
        remoteApproval: {
          enabled: true,
          actions: ['approval', 'question', 'cancel'],
          ttlMs: 5000,
          blockedTools: ['rm_dangerous'],
          webEnabled: true,
          remoteBaseUrl: 'https://desk.tailnet.ts.net',
        },
        webhooks: [{ id: 'w1', url: 'https://example.com/hook', channel: 'generic', enabled: true, events: ['needs-you', 'watchdog'] }],
      },
    });
    ctx.provide('agents', { get: (id) => (id === 'SRA1' ? fakeAgent : undefined) });
    fetchStub.setImpl(async () => fetchStub.okJson({ ok: true }));
    try {
      const { res: sseRes, done: sseDone } = openStream(ctx);
      await sseDone;

      // 2a) approval/request 远程允许（无桌面端：next() 返回 unavailable，不中断等待）
      const appPromise = ctx.handlers.get('approval/request')(
        { agent: fakeAgent, toolName: 'bash', callId: 'ca1', reason: 'run <script>' },
        () => Promise.resolve('unavailable'),
      );
      await wait(25);
      const appFrame = sseFrames(sseRes).filter((f) => f.kind === 'needs-you' && f.remoteAction?.kind === 'approval').at(-1);
      assert(appFrame?.remoteAction?.webUrl?.startsWith('https://desk.tailnet.ts.net/pharos/api/remote/action/'),
        '#148 approval/request 发出带签名 webUrl 的帧');
      const u1 = new URL(appFrame.remoteAction.webUrl);
      const pathAndQuery = `${u1.pathname}${u1.search}`;
      const sig1 = u1.searchParams.get('sig');

      // 错签名返回 403
      const badSig = await callApi(ctx, `${u1.pathname}?sig=bad-sig`, { remoteAddress: '100.64.0.9' }).done;
      assert(badSig.state.status === 403, '#148 非法签名返回 403');

      // 非 loopback 访问 /remote/pending 仍被 403 拦截
      const pendRemote = await callApi(ctx, '/pharos/api/remote/pending', { remoteAddress: '100.64.0.9' }).done;
      assert(pendRemote.state.status === 403, '#148 非 loopback 访问 /remote/pending 仍返回 403');

      // 非 loopback GET 确认页：HTML 转义且不修改状态
      const getHtml = await callApi(ctx, pathAndQuery, { remoteAddress: '100.64.0.9', headers: { accept: 'text/html' } }).done;
      assert(getHtml.state.status === 200 && getHtml.body.includes('&lt;script&gt;') && !getHtml.body.includes('run <script>'),
        '#148 GET 确认页返回转义 HTML 且不放行');
      assert(getHtml.state.headers['x-frame-options'] === 'DENY' && String(getHtml.state.headers['content-security-policy']).includes("default-src 'none'"),
        '#148 确认页设置 CSP 与 X-Frame-Options 安全响应头');

      // POST 验签放行 → 返回字符串 'allowed-once'
      const postOk = await callApi(ctx, u1.pathname, {
        method: 'POST',
        remoteAddress: '100.64.0.9',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: { sig: sig1, decision: 'allowed-once' },
      }).done;
      assert(postOk.state.status === 200 && (await appPromise) === 'allowed-once',
        '#148 POST 验签远程批准使 approval/request 返回裸字符串 allowed-once');

      // 二次 POST 返回 410 Gone
      const postAgain = await callApi(ctx, u1.pathname, {
        method: 'POST',
        remoteAddress: '100.64.0.9',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: { sig: sig1, decision: 'allowed-once' },
      }).done;
      assert(postAgain.state.status === 410, '#148 重复提交同一 actionId 返回 410 Gone');

      // 2b) blockedTools 禁止远程放行（400），但允许拒绝
      const blockedPromise = ctx.handlers.get('approval/request')(
        { agent: fakeAgent, toolName: 'rm_dangerous', callId: 'ca2', reason: 'wipe' },
        () => Promise.resolve('unavailable'),
      );
      await wait(20);
      const pendB = JSON.parse((await callApi(ctx, '/pharos/api/remote/pending').done).body).pending.find((p) => p.callId === 'ca2');
      const blockedFrame = sseFrames(sseRes).filter((f) => f.remoteAction?.actionId === pendB.actionId)[0];
      const uB = new URL(blockedFrame.remoteAction.webUrl);
      const sigB = uB.searchParams.get('sig');
      const tryAllow = await callApi(ctx, uB.pathname, {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: { sig: sigB, decision: 'allowed-once' },
      }).done;
      assert(tryAllow.state.status === 400, '#148 blockedTools 拒绝远程 allowed-once (400)');
      const tryReject = await callApi(ctx, uB.pathname, {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: { sig: sigB, decision: 'rejected' },
      }).done;
      assert(tryReject.state.status === 200 && (await blockedPromise) === 'rejected', '#148 blockedTools 仍允许远程 rejected');

      // 2c) 桌面端先应答 → 远程链接变为 410
      let resolveDesk;
      const deskWinPromise = ctx.handlers.get('approval/request')(
        { agent: fakeAgent, toolName: 'edit', callId: 'ca3', reason: 'desk wins' },
        () => new Promise((r) => { resolveDesk = r; }),
      );
      await wait(20);
      const pendC = JSON.parse((await callApi(ctx, '/pharos/api/remote/pending').done).body).pending.find((p) => p.callId === 'ca3');
      const frameC = sseFrames(sseRes).filter((f) => f.remoteAction?.actionId === pendC.actionId)[0];
      const uC = new URL(frameC.remoteAction.webUrl);
      resolveDesk('allowed-once');
      assert((await deskWinPromise) === 'allowed-once', '#148 桌面端先审批正常生效');
      const lateRemote = await callApi(ctx, uC.pathname, {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: { sig: uC.searchParams.get('sig'), decision: 'rejected' },
      }).done;
      assert(lateRemote.state.status === 410, '#148 桌面端先处理后远程提交返回 410');

      // 2d) user-questions/request: plan-review approve (custom===undefined) + NO_PROVIDER 不提前失败
      const noProvErr = Object.assign(new Error('no provider'), { code: 'NO_PROVIDER' });
      const prPromise = ctx.handlers.get('user-questions/request')(
        {
          agent: fakeAgent,
          questions: [{ id: 'plan-review', question: 'Ship?', detail: '# Plan', options: [{ label: 'Approve' }, { label: 'Revise' }], intent: { kind: 'plan-review', approve: 'Approve' } }],
        },
        () => Promise.reject(noProvErr),
      );
      await wait(20);
      const pendPR = JSON.parse((await callApi(ctx, '/pharos/api/remote/pending').done).body).pending.find((p) => p.subtype === 'plan-review');
      const framePR = sseFrames(sseRes).filter((f) => f.remoteAction?.actionId === pendPR.actionId)[0];
      const uPR = new URL(framePR.remoteAction.webUrl);
      await callApi(ctx, uPR.pathname, {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: { sig: uPR.searchParams.get('sig'), decision: 'approve', custom: 'should-be-dropped' },
      }).done;
      const prAns = await prPromise;
      assert(prAns.answers?.[0]?.id === 'plan-review' && prAns.answers[0].selected[0] === 'Approve' && prAns.answers[0].custom === undefined,
        `#148 plan-review 远程批准严格不含 custom 且 NO_PROVIDER 不提前失败（got=${JSON.stringify(prAns)}）`);

      // 2e) user-questions/request: 远程取消 → 抛 ASK_CANCELLED
      const qCancelPromise = ctx.handlers.get('user-questions/request')(
        { agent: fakeAgent, questions: [{ id: 'q1', question: 'Pick?', options: [{ label: 'A' }, { label: 'B' }] }] },
        () => Promise.reject(noProvErr),
      ).then(() => null, (e) => e);
      await wait(20);
      const pendQ = JSON.parse((await callApi(ctx, '/pharos/api/remote/pending').done).body).pending.find((p) => p.kind === 'question');
      const frameQ = sseFrames(sseRes).filter((f) => f.remoteAction?.actionId === pendQ.actionId)[0];
      const uQ = new URL(frameQ.remoteAction.webUrl);
      await callApi(ctx, uQ.pathname, {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: { sig: uQ.searchParams.get('sig'), cancelled: true },
      }).done;
      const cancelErr = await qCancelPromise;
      assert(cancelErr?.code === 'ASK_CANCELLED', `#148 远程取消提问抛出 ASK_CANCELLED（got=${cancelErr?.code}）`);

      // 2f) 看门狗触发 cancel 远程动作 → 调用 agent.cancel({ kind: 'user' }, { keepInbox: true }) 并入箱审计
      fireSessionEvent(ctx, { type: 'turn/start', session: { id: 'SRA1', header: {} } });
      fireSessionEvent(ctx, { type: 'assistant/message', session: { id: 'SRA1', header: {} }, usage: { totalTokens: 200 } });
      await wait(25);
      const wdCancelFrame = sseFrames(sseRes).filter((f) => f.kind === 'watchdog' && f.remoteAction?.kind === 'cancel').at(-1);
      assert(Boolean(wdCancelFrame?.remoteAction?.webUrl), '#148 看门狗告警附带远程 cancel 链接');
      const uCan = new URL(wdCancelFrame.remoteAction.webUrl);
      const canRes = await callApi(ctx, uCan.pathname, {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: { sig: uCan.searchParams.get('sig'), decision: 'cancel' },
      }).done;
      assert(canRes.state.status === 200 && cancelledCalls.length === 1 && cancelledCalls[0].cause?.kind === 'user' && cancelledCalls[0].opts?.keepInbox === true,
        `#148 远程 cancel 调用 agent.cancel({kind:'user'},{keepInbox:true})（got=${JSON.stringify(cancelledCalls)}）`);
      const inb = JSON.parse((await callApi(ctx, '/pharos/api/inbox?kind=remote').done).body);
      assert(inb.items.some((it) => it.sessionId === 'SRA1' && /cancel|中止/i.test(it.note)),
        '#148 远程操作写入收件箱审计记录');
    } finally { disposer(); }
  }

  // 3) PR #149 评审修复回归：无桌面端 turn/end、idle、dispose 不挂死 + 并发审批/提问隔离 + 晚回复/失败状态 + 子路径表单 + 多题 blockedTools + CUA 文案 + 飞书/长消息截断 + 惰性过期 + 升级剔除失效链接
  {
    const raMod = await import('../lib/host/remote-approval.js');

    // 3a) Webhook: 飞书纯文本链接 + wecom/telegram/discord 长消息保全尾部签名链接
    const longNote = 'X'.repeat(5000);
    const longFrame = {
      id: 'fr-long', kind: 'needs-you', sessionId: 'SLONG', sessionTitle: 'LongSession', note: longNote, ts: Date.now(),
      remoteAction: { actionId: 'act1234567890123', kind: 'approval', webUrl: 'https://my.ts.net/dsh/pharos/api/remote/action/act1234567890123?sig=VALID_SIG_123456', expiresAt: Date.now() + 60000 },
    };
    const fsReq = webhookMod.buildWebhookRequest({ channel: 'feishu', url: 'https://open.feishu.cn/hook' }, longFrame, { language: 'zh' });
    assert(fsReq.body.msg_type === 'text' && fsReq.body.content.text.includes(`远程处理: ${longFrame.remoteAction.webUrl}`) && !fsReq.body.content.text.includes(`](${longFrame.remoteAction.webUrl})`),
      '#148 feishu text 消息使用纯文本远程链接（不拼 Markdown 括号）');
    const wcReq = webhookMod.buildWebhookRequest({ channel: 'wecom', url: 'https://qyapi.weixin.qq.com/hook' }, longFrame, { language: 'zh' });
    assert(Buffer.byteLength(wcReq.body.markdown.content, 'utf8') <= 4096 && wcReq.body.markdown.content.endsWith(`](${longFrame.remoteAction.webUrl})`),
      '#148 wecom 长消息截断后仍完整保留尾部签名链接且 <= 4096B');
    const tgReq = webhookMod.buildWebhookRequest({ channel: 'telegram', url: 'https://api.telegram.org', secret: 'tok', chatId: '123' }, longFrame, { language: 'en' });
    assert(tgReq.body.text.includes(longFrame.remoteAction.webUrl) && Array.from(tgReq.body.text.replace(/<\/?b>/g, '')).length <= 4096,
      '#148 telegram 长消息截断后仍完整保留尾部签名链接');
    const dcReq = webhookMod.buildWebhookRequest({ channel: 'discord', url: 'https://discord.com/api/webhooks/1/a' }, longFrame, { language: 'en' });
    assert(Array.from(dcReq.body.content).length <= 2000 && dcReq.body.content.endsWith(`](${longFrame.remoteAction.webUrl})`),
      '#148 discord 长消息截断后仍完整保留尾部签名链接且 <= 2000 字符');

    // 3b) 惰性过期：自定义 now() 推进后，get() / listPending() 立即收尾为 expired
    let fakeClock = 1_000_000;
    let lazyExpired = 0;
    const lazyMgr = raMod.createRemoteApprovalManager({
      getConfig: () => ({ enabled: true, ttlMs: 60_000 }),
      now: () => fakeClock,
    });
    const lazyReg = lazyMgr.register({ kind: 'approval', sessionId: 'SL', toolName: 'bash', onExpire: () => { lazyExpired++; } });
    assert(lazyMgr.listPending().length === 1 && lazyMgr.get(lazyReg.actionId)?.state === 'pending', '#148 惰性过期前状态为 pending');
    fakeClock += 60_001;
    assert(lazyMgr.get(lazyReg.actionId)?.state === 'expired' && lazyMgr.listPending().length === 0 && lazyExpired === 1,
      '#148 get/listPending 在时钟推进后同步执行惰性过期收尾');
    lazyMgr.dispose();

    // 3c) 无桌面端下 turn/end、agent/status idle、dispose() 均正常收尾 waterfall Promise（不挂死）
    {
      const { ctx, disposer } = setup({
        config: {
          enabled: true, language: 'zh',
          remoteApproval: { enabled: true, actions: ['approval', 'question', 'cancel'], ttlMs: 60_000, webEnabled: true, remoteBaseUrl: 'https://my.ts.net/dsh/' },
        },
      });
      const noProv = Object.assign(new Error('no provider'), { code: 'NO_PROVIDER' });
      const raceTimeout = (p, ms = 120) => Promise.race([p, wait(ms).then(() => '__HUNG__')]);
      try {
        const fakeAgent = { id: 'S-LIFE', session: { id: 'S-LIFE', header: {} }, cancel: () => {} };
        // turn/end 收尾 approval + question
        fireSessionEvent(ctx, { type: 'turn/start', session: fakeAgent.session });
        const pAppTurn = ctx.handlers.get('approval/request')({ agent: fakeAgent, toolName: 'bash', callId: 'lt-a1' }, () => Promise.resolve('unavailable'));
        const pQTurn = ctx.handlers.get('user-questions/request')(
          { agent: fakeAgent, questions: [{ id: 'q-t1', question: 'Q?', options: [{ label: 'A' }] }] },
          () => Promise.reject(noProv),
        ).then(() => 'OK', (e) => e?.code || 'ERR');
        await wait(15);
        fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: fakeAgent.session });
        assert((await raceTimeout(pAppTurn)) === 'cancelled', '#148 无桌面端 approval 在 turn/end 时立即收尾为 cancelled（不挂死）');
        assert((await raceTimeout(pQTurn)) === 'ASK_ABORTED', '#148 无桌面端 question 在 turn/end 时立即收尾为 ASK_ABORTED（不挂死）');

        // agent/status idle 兜底收尾 approval + question
        fireSessionEvent(ctx, { type: 'turn/start', session: fakeAgent.session });
        const pAppIdle = ctx.handlers.get('approval/request')({ agent: fakeAgent, toolName: 'bash', callId: 'lt-a2' }, () => Promise.resolve('unavailable'));
        const pQIdle = ctx.handlers.get('user-questions/request')(
          { agent: fakeAgent, questions: [{ id: 'q-t2', question: 'Q2?', options: [{ label: 'A' }] }] },
          () => Promise.reject(noProv),
        ).then(() => 'OK', (e) => e?.code || 'ERR');
        await wait(15);
        ctx.handlers.get('agent/status')({ status: 'idle', agent: fakeAgent }, () => {});
        assert((await raceTimeout(pAppIdle)) === 'cancelled', '#148 无桌面端 approval 在 agent/status idle 兜底时收尾为 cancelled');
        assert((await raceTimeout(pQIdle)) === 'ASK_ABORTED', '#148 无桌面端 question 在 agent/status idle 兜底时收尾为 ASK_ABORTED');

        // dispose() 收尾 approval + question
        const pAppDisp = ctx.handlers.get('approval/request')({ agent: fakeAgent, toolName: 'bash', callId: 'lt-a3' }, () => Promise.resolve('unavailable'));
        const pQDisp = ctx.handlers.get('user-questions/request')(
          { agent: fakeAgent, questions: [{ id: 'q-t3', question: 'Q3?', options: [{ label: 'A' }] }] },
          () => Promise.reject(noProv),
        ).then(() => 'OK', (e) => e?.code || 'ERR');
        await wait(15);
        disposer();
        assert((await raceTimeout(pAppDisp)) === 'unavailable', '#148 dispose() 时无桌面端 approval 收尾为 unavailable（不挂死）');
        assert((await raceTimeout(pQDisp)) === 'NO_PROVIDER', '#148 dispose() 时无桌面端 question 收尾为 NO_PROVIDER（不挂死）');
      } finally { try { disposer(); } catch { /* already disposed */ } }
    }

    // 3d) 同会话并发审批/提问隔离 + 子路径表单 action + form-urlencoded POST + CUA 文案 + 多题 blockedTools
    {
      const { ctx, disposer } = setup({
        config: {
          enabled: true, language: 'zh',
          remoteApproval: {
            enabled: true, actions: ['approval', 'question', 'cancel'], ttlMs: 60_000,
            blockedTools: ['rm_dangerous'], webEnabled: true, remoteBaseUrl: 'https://my.ts.net/dsh/',
          },
        },
      });
      const noProv = Object.assign(new Error('no provider'), { code: 'NO_PROVIDER' });
      const fakeAgent = { id: 'S-CONC', session: { id: 'S-CONC', header: {} }, cancel: () => {} };
      try {
        const { res: sseRes, done: sseDone } = openStream(ctx);
        await sseDone;

        // 并发两条 approval/request
        const p1 = ctx.handlers.get('approval/request')({ agent: fakeAgent, toolName: 'tool1', callId: 'ca-1' }, () => Promise.resolve('unavailable'));
        const p2 = ctx.handlers.get('approval/request')({ agent: fakeAgent, toolName: 'tool2', callId: 'ca-2' }, () => Promise.resolve('unavailable'));
        await wait(20);
        const f1 = sseFrames(sseRes).find((f) => f.remoteAction && f.toolName === 'tool1');
        const f2 = sseFrames(sseRes).find((f) => f.remoteAction && f.toolName === 'tool2');
        assert(f1.remoteAction.webUrl.startsWith('https://my.ts.net/dsh/pharos/api/remote/action/'), '#148 remoteBaseUrl 子路径前缀保留');

        // GET 确认页检查相对 <form action="./<id>"> 解析保留 /dsh 且剥离 ?sig=
        const u1 = new URL(f1.remoteAction.webUrl);
        const apiPath1 = u1.pathname.replace(/^\/dsh/, '');
        const html1 = await callApi(ctx, `${apiPath1}${u1.search}`, { remoteAddress: '100.64.0.9', headers: { accept: 'text/html' } }).done;
        const actionMatch = /<form method="POST" action="([^"]+)"/.exec(html1.body);
        const resolvedSubmitUrl = actionMatch ? new URL(actionMatch[1], f1.remoteAction.webUrl).href : '';
        assert(resolvedSubmitUrl === `https://my.ts.net/dsh/pharos/api/remote/action/${encodeURIComponent(f1.remoteAction.actionId)}`,
          `#148 确认页相对 form action 保留反代子路径前缀并剥离 sig（got=${resolvedSubmitUrl}）`);

        // 用 application/x-www-form-urlencoded 放行第 1 条
        const formBody1 = new URLSearchParams({ sig: u1.searchParams.get('sig'), decision: 'allowed-once' }).toString();
        const rForm1 = await callApi(ctx, apiPath1, {
          method: 'POST', remoteAddress: '100.64.0.9',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html' },
          rawBody: formBody1,
        }).done;
        assert(rForm1.state.status === 200 && (await p1) === 'allowed-once', '#148 application/x-www-form-urlencoded 表单提交放行生效');

        // 宿主发 approval/decided（先带 callId=ca-1，再不带 callId）均不应误杀同会话并发的 ca-2
        fireSessionEvent(ctx, { type: 'approval/decided', data: { id: 'a1', callId: 'ca-1', outcome: 'allowed-once' }, session: fakeAgent.session });
        fireSessionEvent(ctx, { type: 'approval/decided', data: { id: 'a1', outcome: 'allowed-once' }, session: fakeAgent.session });
        const u2 = new URL(f2.remoteAction.webUrl);
        const apiPath2 = u2.pathname.replace(/^\/dsh/, '');
        const r2 = await callApi(ctx, apiPath2, {
          method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: { sig: u2.searchParams.get('sig'), decision: 'rejected' },
        }).done;
        assert(r2.state.status === 200 && (await p2) === 'rejected', '#148 同会话并发审批互不误杀，第 2 条仍可远程处理');

        // 并发两条普通提问：第 1 条 user-questions/answered 不应误杀第 2 条
        const pq1 = ctx.handlers.get('user-questions/request')(
          { agent: fakeAgent, wait: { callId: 'wq-1' }, questions: [{ id: 'q1', question: 'First?', options: [{ label: 'A' }] }] },
          () => Promise.reject(noProv),
        );
        const pq2 = ctx.handlers.get('user-questions/request')(
          { agent: fakeAgent, wait: { callId: 'wq-2' }, questions: [{ id: 'q2', question: 'Second?', options: [{ label: 'B' }] }] },
          () => Promise.reject(noProv),
        );
        await wait(20);
        const fq1 = sseFrames(sseRes).find((f) => f.remoteAction?.kind === 'question' && f.question === 'First?');
        const fq2 = sseFrames(sseRes).find((f) => f.remoteAction?.kind === 'question' && f.question === 'Second?');
        const uq1 = new URL(fq1.remoteAction.webUrl);
        await callApi(ctx, uq1.pathname.replace(/^\/dsh/, ''), {
          method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: { sig: uq1.searchParams.get('sig'), answers: [{ id: 'q1', selected: ['A'] }] },
        }).done;
        assert((await pq1).answers[0].selected[0] === 'A', '#148 并发提问第 1 条远程回答生效');
        fireSessionEvent(ctx, { type: 'user-questions/answered', data: { callId: 'wq-1' }, session: fakeAgent.session });
        fireSessionEvent(ctx, { type: 'user-questions/answered', data: {}, session: fakeAgent.session });
        const uq2 = new URL(fq2.remoteAction.webUrl);
        const formQ2 = new URLSearchParams({ sig: uq2.searchParams.get('sig'), 'q:q2': 'B' }).toString();
        const rq2 = await callApi(ctx, uq2.pathname.replace(/^\/dsh/, ''), {
          method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html' },
          rawBody: formQ2,
        }).done;
        assert(rq2.state.status === 200 && (await pq2).answers[0].selected[0] === 'B',
          '#148 并发提问第 2 条未被误杀且表单提交成功');

        // CUA 单题 approval 确认页渲染 intent.display.question.{zh,en}
        const pCua = ctx.handlers.get('user-questions/request')(
          {
            agent: fakeAgent,
            timeout: { id: 'cua-to-1' },
            questions: [{
              id: 'cua-1', question: 'Allow Finder?',
              intent: { kind: 'approval', approve: 'Allow', reject: 'Deny', subject: { name: 'Finder' }, display: { question: { zh: '允许操作 Finder 应用', en: 'Allow Finder access' } } },
            }],
          },
          () => Promise.reject(noProv),
        );
        await wait(20);
        const fCua = sseFrames(sseRes).find((f) => f.remoteAction?.subtype === 'approval' && f.note.includes('Finder'));
        const uCua = new URL(fCua.remoteAction.webUrl);
        const cuaHtml = await callApi(ctx, `${uCua.pathname.replace(/^\/dsh/, '')}${uCua.search}`, { headers: { accept: 'text/html' } }).done;
        assert(cuaHtml.state.status === 200 && cuaHtml.body.includes('允许操作 Finder 应用'),
          '#148 CUA approval 确认页展示 intent.display.question.zh 正文');
        await callApi(ctx, uCua.pathname.replace(/^\/dsh/, ''), {
          method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: { sig: uCua.searchParams.get('sig'), decision: 'approve' },
        }).done;
        assert((await pCua).answers[0].selected[0] === 'Allow', '#148 CUA approval 远程允许返回对应选项原文');

        // 多题 user-questions/request: 第 1 题 safe_tool、第 2 题 rm_dangerous → 不能绕过 blockedTools（含 remember.approve）
        const pMulti = ctx.handlers.get('user-questions/request')(
          {
            agent: fakeAgent,
            questions: [
              { id: 'mq1', question: 'Safe?', options: [{ label: 'Allow' }, { label: 'Deny' }], intent: { kind: 'approval', approve: 'Allow', reject: 'Deny', subject: { name: 'safe_tool' } } },
              { id: 'mq2', question: 'Danger?', options: [{ label: 'Allow' }, { label: 'Always allow' }, { label: 'Deny' }], intent: { kind: 'approval', approve: 'Allow', reject: 'Deny', remember: { approve: 'Always allow', reject: 'Always deny' }, subject: { name: 'rm_dangerous' } } },
            ],
          },
          () => Promise.reject(noProv),
        );
        await wait(20);
        const fMulti = sseFrames(sseRes).find((f) => f.remoteAction?.kind === 'question' && f.question === 'Safe?');
        const uMulti = new URL(fMulti.remoteAction.webUrl);
        const pathMulti = uMulti.pathname.replace(/^\/dsh/, '');
        const sigMulti = uMulti.searchParams.get('sig');
        const tryBypass1 = await callApi(ctx, pathMulti, {
          method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: { sig: sigMulti, answers: [{ id: 'mq1', selected: ['Allow'] }, { id: 'mq2', selected: ['Allow'] }] },
        }).done;
        assert(tryBypass1.state.status === 400 && JSON.parse(tryBypass1.body).code === 'BLOCKED_TOOL',
          '#148 多题载荷第 2 题命中 blockedTools 时拒绝 approve (400 BLOCKED_TOOL)');
        const tryBypass2 = await callApi(ctx, pathMulti, {
          method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: { sig: sigMulti, answers: [{ id: 'mq1', selected: ['Allow'] }, { id: 'mq2', selected: ['Always allow'] }] },
        }).done;
        assert(tryBypass2.state.status === 400 && JSON.parse(tryBypass2.body).code === 'BLOCKED_TOOL',
          '#148 多题载荷命中 blockedTools 时同样拒绝 remember.approve (Always allow)');
        const allowDeny = await callApi(ctx, pathMulti, {
          method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: { sig: sigMulti, answers: [{ id: 'mq1', selected: ['Allow'] }, { id: 'mq2', selected: ['Deny'] }] },
        }).done;
        assert(allowDeny.state.status === 200 && (await pMulti).answers[1].selected[0] === 'Deny',
          '#148 多题载荷对被禁工具选择 Deny 正常通过');
      } finally { disposer(); }
    }

    // 3e) ASK_TIMED_OUT 晚回复成功/异步拒绝（无 unhandledRejection、无伪审计、失败态不伪装 resolved_remote）+ CANCEL_FAILED 状态诚实 + turn/end 清理晚回复
    {
      let answerMode = 'ok';
      const lateCalls = [];
      const { ctx, disposer } = setup({
        config: {
          enabled: true, language: 'zh',
          watchdog: { enabled: true, stallMs: 0, maxTurnTokens: 50, maxTurnDurationMs: 0, cooldownMs: 0 },
          remoteApproval: { enabled: true, actions: ['approval', 'question', 'cancel'], ttlMs: 60_000, webEnabled: true, remoteBaseUrl: 'https://my.ts.net' },
        },
      });
      ctx.provide('userQuestions', {
        answer: async (agent, callId, ans) => {
          lateCalls.push({ sid: agent.id, callId, ans });
          if (answerMode === 'reject') throw new Error('late-answer-boom');
          return true;
        },
      });
      const unhandled = [];
      const onUnhandled = (e) => unhandled.push(e);
      process.on('unhandledRejection', onUnhandled);
      const fakeAgent = { id: 'S-LATE', session: { id: 'S-LATE', header: {} } }; // no cancel() → CANCEL_FAILED
      try {
        const { res: sseRes, done: sseDone } = openStream(ctx);
        await sseDone;
        const timedOutErr = Object.assign(new Error('timed out'), { code: 'ASK_TIMED_OUT' });

        // 晚回复成功
        const pLateOk = ctx.handlers.get('user-questions/request')(
          { agent: fakeAgent, wait: { callId: 'w-ok' }, questions: [{ id: 'ql1', question: 'Late ok?', options: [{ label: 'Yes' }] }] },
          () => Promise.reject(timedOutErr),
        ).then(() => 'OK', (e) => e?.code);
        assert((await pLateOk) === 'ASK_TIMED_OUT', '#148 ASK_TIMED_OUT 透传超时错误并保留晚回复条目');
        const fLateOk = sseFrames(sseRes).find((f) => f.question === 'Late ok?');
        const uLateOk = new URL(fLateOk.remoteAction.webUrl);
        const rLateOk = await callApi(ctx, uLateOk.pathname, {
          method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: { sig: uLateOk.searchParams.get('sig'), answers: [{ id: 'ql1', selected: ['Yes'] }] },
        }).done;
        assert(rLateOk.state.status === 200 && lateCalls.length === 1 && lateCalls[0].callId === 'w-ok',
          '#148 ASK_TIMED_OUT 晚回复经 userQuestions.answer 成功投递');

        // 晚回复异步拒绝 → 400 CALLBACK_ERROR、无 unhandledRejection、不写伪成功审计、归档为 failed 且不渲染表单按钮
        answerMode = 'reject';
        const inboxBeforeFail = JSON.parse((await callApi(ctx, '/pharos/api/inbox?kind=remote').done).body).items.length;
        const pLateFail = ctx.handlers.get('user-questions/request')(
          { agent: fakeAgent, wait: { callId: 'w-fail' }, questions: [{ id: 'ql2', question: 'Late fail?', options: [{ label: 'Yes' }] }] },
          () => Promise.reject(timedOutErr),
        ).then(() => 'OK', (e) => e?.code);
        assert((await pLateFail) === 'ASK_TIMED_OUT', '#148 晚回复失败用例进入晚回复态');
        const fLateFail = sseFrames(sseRes).find((f) => f.question === 'Late fail?');
        const uLateFail = new URL(fLateFail.remoteAction.webUrl);
        const rLateFail = await callApi(ctx, uLateFail.pathname, {
          method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/html' },
          body: { sig: uLateFail.searchParams.get('sig'), answers: [{ id: 'ql2', selected: ['Yes'] }] },
        }).done;
        await wait(20);
        const inboxAfterFail = JSON.parse((await callApi(ctx, '/pharos/api/inbox?kind=remote').done).body).items.length;
        const getAfterFail = await callApi(ctx, `${uLateFail.pathname}${uLateFail.search}`, { headers: { accept: 'application/json' } }).done;
        assert(rLateFail.state.status === 400 && !rLateFail.body.includes('<form') && unhandled.length === 0,
          '#148 晚回复异步拒绝返回 400、不渲染旧提交表单、零 unhandledRejection');
        assert(inboxAfterFail === inboxBeforeFail, '#148 回调失败时不写入伪成功收件箱审计');
        assert(getAfterFail.state.status === 410 && JSON.parse(getAfterFail.body).state === 'failed',
          `#148 回调失败后归档为 failed 而非 resolved_remote（got=${getAfterFail.body}）`);

        // 晚回复条目在 turn/end 时被清理
        const pLateClean = ctx.handlers.get('user-questions/request')(
          { agent: fakeAgent, wait: { callId: 'w-clean' }, questions: [{ id: 'ql3', question: 'Late clean?', options: [{ label: 'Yes' }] }] },
          () => Promise.reject(timedOutErr),
        ).then(() => 'OK', (e) => e?.code);
        await pLateClean;
        assert(JSON.parse((await callApi(ctx, '/pharos/api/remote/pending').done).body).pending.some((p) => p.callId === 'w-clean'),
          '#148 晚回复条目在 pending 列表中');
        fireSessionEvent(ctx, { type: 'turn/end', reason: { kind: 'completed' }, session: fakeAgent.session });
        assert(!JSON.parse((await callApi(ctx, '/pharos/api/remote/pending').done).body).pending.some((p) => p.callId === 'w-clean'),
          '#148 turn/end 清理未决晚回复 question 条目');

        // CANCEL_FAILED（无活跃 agent）→ 400 无表单按钮、无伪审计、再访 410 state=failed
        const inboxBeforeCan = JSON.parse((await callApi(ctx, '/pharos/api/inbox?kind=remote').done).body).items.length;
        fireSessionEvent(ctx, { type: 'turn/start', session: fakeAgent.session });
        fireSessionEvent(ctx, { type: 'assistant/message', session: fakeAgent.session, usage: { totalTokens: 80 } });
        await wait(25);
        const fCanFail = sseFrames(sseRes).filter((f) => f.kind === 'watchdog' && f.remoteAction?.kind === 'cancel').at(-1);
        const uCanFail = new URL(fCanFail.remoteAction.webUrl);
        const rCanFail = await callApi(ctx, uCanFail.pathname, {
          method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/html' },
          body: { sig: uCanFail.searchParams.get('sig'), decision: 'cancel' },
        }).done;
        const inboxAfterCan = JSON.parse((await callApi(ctx, '/pharos/api/inbox?kind=remote').done).body).items.length;
        const getCanAfter = await callApi(ctx, `${uCanFail.pathname}${uCanFail.search}`, { headers: { accept: 'application/json' } }).done;
        assert(rCanFail.state.status === 400 && !rCanFail.body.includes('<form') && inboxAfterCan === inboxBeforeCan,
          '#148 CANCEL_FAILED 返回 400、不渲染旧表单、不写伪成功审计');
        assert(getCanAfter.state.status === 410 && JSON.parse(getCanAfter.body).state === 'failed',
          '#148 CANCEL_FAILED 后续查询返回 410 failed（不伪装已在远程处理）');
      } finally {
        process.off('unhandledRejection', onUnhandled);
        disposer();
      }
    }

    // 3f) #144 分级升级触发时，若 remoteAction 已过期则自动剔除，不发失效链接
    {
      const { ctx, fetchStub, disposer } = setup({
        config: {
          enabled: true, language: 'zh',
          escalation: { enabled: true, delayMs: 90, events: ['needs-you'], skipImmediateWebhooks: true, webhookIds: [] },
          remoteApproval: { enabled: true, actions: ['approval'], ttlMs: 50, webEnabled: true, remoteBaseUrl: 'https://my.ts.net' },
          webhooks: [{ id: 'w-esc', url: 'https://example.com/esc', channel: 'generic', enabled: true, events: ['needs-you'] }],
        },
      });
      fetchStub.setImpl(async () => fetchStub.okJson({ ok: true }));
      try {
        const { done: sseDone } = openStream(ctx);
        await sseDone;
        let resolveDesk;
        const pEsc = ctx.handlers.get('approval/request')(
          { agent: { id: 'S-ESC-RA', session: { id: 'S-ESC-RA', header: {} } }, toolName: 'bash', callId: 'ce-1' },
          () => new Promise((r) => { resolveDesk = r; }),
        );
        await wait(140);
        assert(fetchStub.calls.length === 1, '#148+#144 升级 Webhook 按期外发');
        const escBody = JSON.parse(fetchStub.calls[0].opts.body);
        assert(escBody.subtype === 'escalated' && escBody.remoteAction === undefined,
          '#148+#144 升级外发前已剔除过期的 remoteAction 链接');
        resolveDesk('allowed-once');
        assert((await pEsc) === 'allowed-once', '#148 远程链接过期后桌面端仍可正常审批');
      } finally { disposer(); }
    }
  }
}

// ---- v1.0 PR5: #148 Telegram Bot 内联按钮与出站 getUpdates 长轮询 ----
{
  const tgMod = await import('../lib/host/telegram-poller.js');
  const webhookMod = await import('../lib/host/webhook.js');

  // 1) resolveTelegramBotApi & sanitizeTelegramError
  const apiSep = tgMod.resolveTelegramBotApi({ id: 'tg1', channel: 'telegram', enabled: true, url: 'https://api.telegram.org/', secret: '123:SECRET_TOK', chatId: ' 42 ' });
  assert(apiSep?.apiBase === 'https://api.telegram.org/bot123:SECRET_TOK' && apiSep?.chatId === '42' && apiSep?.webhookId === 'tg1',
    '#148 PR5 resolveTelegramBotApi 支持 url + secret 分离写法');
  const apiEmb = tgMod.resolveTelegramBotApi({ id: 'tg2', channel: 'telegram', enabled: true, url: 'https://api.telegram.org/bot999:EMB_TOK/sendMessage', chatId: '-1001' });
  assert(apiEmb?.apiBase === 'https://api.telegram.org/bot999:EMB_TOK' && apiEmb?.chatId === '-1001',
    '#148 PR5 resolveTelegramBotApi 支持内嵌 /bot<token>/sendMessage 写法');
  assert(tgMod.resolveTelegramBotApi({ channel: 'telegram', enabled: true, url: 'https://api.telegram.org', chatId: '42' }) === null,
    '#148 PR5 resolveTelegramBotApi 缺 token 返回 null');
  assert(tgMod.resolveTelegramBotApi({ channel: 'telegram', enabled: true, url: 'https://api.telegram.org', secret: 'tok', chatId: '' }) === null,
    '#148 PR5 resolveTelegramBotApi 缺 chatId 返回 null');
  assert(tgMod.resolveTelegramBotApi({ channel: 'telegram', enabled: false, url: 'https://api.telegram.org', secret: 'tok', chatId: '42' }) === null,
    '#148 PR5 resolveTelegramBotApi 禁用 webhook 返回 null');
  assert(tgMod.sanitizeTelegramError('GET https://api.telegram.org/bot123:SUPER_SECRET/getUpdates failed') === 'GET https://api.telegram.org/bot***/getUpdates failed',
    '#148 PR5 sanitizeTelegramError 脱敏 Bot Token');

  // 2) buildTelegramReplyMarkup 覆盖全部动作形态且 callback_data <= 64 字节
  const assertCallbackSizes = (markup, label) => {
    const btns = (markup?.inline_keyboard || []).flat();
    assert(btns.length > 0, `#148 PR5 ${label} 生成至少一个按钮`);
    for (const b of btns) {
      assert(!('url' in b), `#148 PR5 ${label} 不使用 url 按钮以免内网地址触发 Telegram 报错`);
      assert(typeof b.callback_data === 'string' && Buffer.byteLength(b.callback_data, 'utf8') <= 64,
        `#148 PR5 ${label} callback_data <= 64B（got=${b.callback_data}）`);
    }
  };
  const sampleId = 'AbCdEfGh12345678';
  const mkApp = tgMod.buildTelegramReplyMarkup({ actionId: sampleId, kind: 'approval', state: 'pending', allowApprove: true }, 'zh');
  assertCallbackSizes(mkApp, 'approval');
  assert(mkApp.inline_keyboard[0].length === 2 && mkApp.inline_keyboard[0][0].callback_data === `ph:${sampleId}:a`, '#148 PR5 approval 含允许与拒绝按钮');
  const mkBlocked = tgMod.buildTelegramReplyMarkup({ actionId: sampleId, kind: 'approval', state: 'pending', allowApprove: false }, 'zh');
  assertCallbackSizes(mkBlocked, 'blocked approval');
  assert(mkBlocked.inline_keyboard[0].length === 1 && mkBlocked.inline_keyboard[0][0].callback_data === `ph:${sampleId}:r`, '#148 PR5 blockedTools 审批隐藏允许按钮');
  const mkCan = tgMod.buildTelegramReplyMarkup({ actionId: sampleId, kind: 'cancel', state: 'pending' }, 'en');
  assertCallbackSizes(mkCan, 'cancel');
  assert(mkCan.inline_keyboard[0][0].callback_data === `ph:${sampleId}:c`, '#148 PR5 cancel 按钮 callback_data 正确');
  const mkCua = tgMod.buildTelegramReplyMarkup({ actionId: sampleId, kind: 'question', state: 'pending', allowApprove: true, questions: [{ id: 'q1', intent: { kind: 'approval', approve: 'Allow', reject: 'Deny' } }] }, 'en');
  assertCallbackSizes(mkCua, 'cua approval');
  assert(mkCua.inline_keyboard[0][0].callback_data === `ph:${sampleId}:qa` && mkCua.inline_keyboard[0][1].callback_data === `ph:${sampleId}:qr`, '#148 PR5 CUA approval 按钮正确');
  const mkCuaBlocked = tgMod.buildTelegramReplyMarkup({ actionId: sampleId, kind: 'question', state: 'pending', allowApprove: false, questions: [{ id: 'q1', intent: { kind: 'approval', approve: 'Allow', reject: 'Deny' } }] }, 'en');
  assert(mkCuaBlocked.inline_keyboard[0].length === 1 && mkCuaBlocked.inline_keyboard[0][0].callback_data === `ph:${sampleId}:qr`, '#148 PR5 CUA blockedTools 隐藏允许按钮');
  const mkPr = tgMod.buildTelegramReplyMarkup({ actionId: sampleId, kind: 'question', state: 'pending', questions: [{ id: 'plan-review', intent: { kind: 'plan-review', approve: 'Approve' } }] }, 'zh');
  assertCallbackSizes(mkPr, 'plan-review');
  assert(mkPr.inline_keyboard[0][0].callback_data === `ph:${sampleId}:pa` && mkPr.inline_keyboard[0][1].callback_data === `ph:${sampleId}:pr` && mkPr.inline_keyboard[1][0].callback_data === `ph:${sampleId}:x`, '#148 PR5 plan-review 含批准/修改/取消按钮');
  const mkOpts = tgMod.buildTelegramReplyMarkup({ actionId: sampleId, kind: 'question', state: 'pending', questions: [{ id: 'q1', options: [{ label: 'Alpha' }, { label: 'Beta' }, { label: 'Gamma' }] }] }, 'en');
  assertCallbackSizes(mkOpts, 'single-select');
  assert(mkOpts.inline_keyboard[0].length === 2 && mkOpts.inline_keyboard[1][0].callback_data === `ph:${sampleId}:o:2` && mkOpts.inline_keyboard[2][0].callback_data === `ph:${sampleId}:x`, '#148 PR5 单选 <=6 项正确排版并附带取消按钮');
  const mkMulti = tgMod.buildTelegramReplyMarkup({ actionId: sampleId, kind: 'question', state: 'pending', questions: [{ id: 'q1', options: [{ label: 'A' }] }, { id: 'q2', options: [{ label: 'B' }] }] }, 'en');
  assert(mkMulti.inline_keyboard.length === 1 && mkMulti.inline_keyboard[0][0].callback_data === `ph:${sampleId}:x`, '#148 PR5 多题回退仅保留取消按钮');

  // 3) buildWebhookRequest 仅在传入 telegramReplyMarkup 时附加 reply_markup
  const tgReqWith = webhookMod.buildWebhookRequest({ channel: 'telegram', url: 'https://api.telegram.org', secret: 'tok', chatId: '1' }, { id: 'f1', kind: 'needs-you', sessionTitle: 'S', note: 'hi', ts: Date.now() }, { language: 'en', telegramReplyMarkup: mkApp });
  assert(tgReqWith.body.reply_markup?.inline_keyboard?.length === 1, '#148 PR5 buildWebhookRequest 透传 reply_markup');
  const tgReqWithout = webhookMod.buildWebhookRequest({ channel: 'telegram', url: 'https://api.telegram.org', secret: 'tok', chatId: '1' }, { id: 'f1', kind: 'needs-you', sessionTitle: 'S', note: 'hi', ts: Date.now() }, { language: 'en' });
  assert(!('reply_markup' in tgReqWithout.body), '#148 PR5 未传 telegramReplyMarkup 时不附加 reply_markup');

  // 4) 端到端集成：DM 放行 + 单次 editMessageText + 桌面端先处理清按钮 + blockedTools 防伪造 + plan-review + 单选 + cancel/CANCEL_FAILED + 动态启停
  {
    const botCalls = [];
    const queuedUpdates = [];
    let nextUpdateId = 1;
    let nextMsgId = 100;
    let getUpdatesCount = 0;
    const cancelledCalls = [];
    const fakeAgent = { id: 'STG', session: { id: 'STG', header: {} }, cancel: (cause, opts) => cancelledCalls.push({ cause, opts }) };
    const botImpl = async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : {};
      const method = /\/([^/?]+)$/.exec(String(url))?.[1] || '';
      botCalls.push({ method, url: String(url), body });
      if (method === 'sendMessage') {
        const msgId = nextMsgId++;
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, result: { message_id: msgId, chat: { id: Number(body.chat_id) || body.chat_id } } }) };
      }
      if (method === 'getUpdates') {
        getUpdatesCount++;
        const batch = queuedUpdates.splice(0, queuedUpdates.length);
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, result: batch }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, result: true }) };
    };
    const { ctx, fetchStub, disposer } = setup({
      telegramPollTimeoutSec: 0,
      telegramPollGapMs: 10,
      telegramRetryBaseMs: 20,
      telegramFetch: botImpl,
      config: {
        enabled: true,
        language: 'en',
        watchdog: { enabled: true, stallMs: 0, maxTurnTokens: 50, maxTurnDurationMs: 0, cooldownMs: 0 },
        remoteApproval: {
          enabled: true,
          actions: ['approval', 'question', 'cancel'],
          ttlMs: 30_000,
          blockedTools: ['rm_dangerous'],
          webEnabled: false,
          telegramEnabled: true,
          telegramWebhookId: 'tg-main',
          telegramAllowedUserIds: [],
        },
        webhooks: [{
          id: 'tg-main', name: 'MyTG', channel: 'telegram', enabled: true,
          url: 'https://api.telegram.org', secret: '111:SECRET', chatId: '777',
          events: ['needs-you', 'watchdog'],
        }],
      },
    });
    ctx.provide('agents', { get: (id) => (id === 'STG' ? fakeAgent : undefined) });
    fetchStub.setImpl(botImpl);
    const pushCb = (cb) => queuedUpdates.push({ update_id: nextUpdateId++, callback_query: cb });
    const waitFor = async (fn, ms = 600) => {
      const end = RealDate.now() + ms;
      while (RealDate.now() < end) {
        if (fn()) return true;
        await wait(10);
      }
      return fn();
    };
    const awaitP = (p, ms = 1000) => Promise.race([p, wait(ms).then(() => '__TIMEOUT__')]);
    try {
      // 4a) 1-on-1 DM approval：chat.id === from.id，空 allowlist 可直接放行，editMessageText 仅 1 次
      const pApp = ctx.handlers.get('approval/request')({ agent: fakeAgent, toolName: 'bash', callId: 'tg-a1', reason: 'ls' }, () => Promise.resolve('unavailable'));
      await waitFor(() => botCalls.some((c) => c.method === 'sendMessage'));
      const send1 = botCalls.find((c) => c.method === 'sendMessage');
      const allowCbData = send1.body.reply_markup.inline_keyboard[0][0].callback_data;
      const msg1Id = 100;
      assert(send1.body.reply_markup?.inline_keyboard?.[0]?.length === 2, '#148 PR5 Telegram sendMessage 附带 inline_keyboard');
      pushCb({ id: 'cb1', from: { id: 777, username: 'alice' }, data: allowCbData, message: { message_id: msg1Id, chat: { id: 777 }, text: 'Approve bash' } });
      assert((await awaitP(pApp)) === 'allowed-once', '#148 PR5 私聊本人点击允许使 approval/request 返回 allowed-once');
      await waitFor(() => botCalls.some((c) => c.method === 'answerCallbackQuery' && c.body.callback_query_id === 'cb1'));
      await waitFor(() => botCalls.some((c) => c.method === 'editMessageText' && c.body.message_id === msg1Id));
      const edits1 = botCalls.filter((c) => (c.method === 'editMessageText' || c.method === 'editMessageReplyMarkup') && c.body.message_id === msg1Id);
      assert(edits1.length === 1 && edits1[0].body.reply_markup.inline_keyboard.length === 0 && edits1[0].body.text.includes('Allowed once'),
        `#148 PR5 已追踪消息仅编辑 1 次并清空按钮（count=${edits1.length}）`);
      const inb1 = JSON.parse((await callApi(ctx, '/pharos/api/inbox?kind=remote').done).body);
      assert(inb1.items.some((it) => it.sessionId === 'STG' && it.note.includes('telegram')), '#148 PR5 Telegram 操作写入收件箱审计');

      // 4b) 未授权 chat.id 拒绝且不结算
      const pUnauth = ctx.handlers.get('approval/request')({ agent: fakeAgent, toolName: 'edit', callId: 'tg-a2' }, () => Promise.resolve('unavailable'));
      await waitFor(() => botCalls.filter((c) => c.method === 'sendMessage').length >= 2);
      const send2 = botCalls.filter((c) => c.method === 'sendMessage')[1];
      const cbData2 = send2.body.reply_markup.inline_keyboard[0][0].callback_data;
      pushCb({ id: 'cb-badchat', from: { id: 777 }, data: cbData2, message: { message_id: 101, chat: { id: 888 }, text: 'Approve edit' } });
      await waitFor(() => botCalls.some((c) => c.body.callback_query_id === 'cb-badchat'));
      const badChatAns = botCalls.find((c) => c.body.callback_query_id === 'cb-badchat');
      assert(badChatAns?.body?.show_alert === true && JSON.parse((await callApi(ctx, '/pharos/api/remote/pending').done).body).pending.some((p) => p.callId === 'tg-a2'),
        '#148 PR5 不匹配 chatId 的回调被 show_alert 拒绝且保持 pending');

      // 4c) 桌面端先应答 → 自动编辑 Telegram 消息清空按钮并标注 Handled on desktop
      let resolveDesk;
      const pDesk = ctx.handlers.get('approval/request')({ agent: fakeAgent, toolName: 'write', callId: 'tg-a3' }, () => new Promise((r) => { resolveDesk = r; }));
      await waitFor(() => botCalls.filter((c) => c.method === 'sendMessage').length >= 3);
      resolveDesk('allowed-once');
      assert((await awaitP(pDesk)) === 'allowed-once', '#148 PR5 桌面端先审批生效');
      await waitFor(() => botCalls.some((c) => c.method === 'editMessageText' && c.body.message_id === 102));
      const deskEdit = botCalls.find((c) => c.method === 'editMessageText' && c.body.message_id === 102);
      assert(deskEdit?.body?.text?.includes('Handled on desktop') && deskEdit.body.reply_markup.inline_keyboard.length === 0,
        '#148 PR5 桌面端处理后同步清空 Telegram 内联按钮');

      // 4d) blockedTools：按钮隐藏 Allow 且伪造 :a 回调被拒（不放行）
      const pBlk = ctx.handlers.get('approval/request')({ agent: fakeAgent, toolName: 'rm_dangerous', callId: 'tg-blk' }, () => Promise.resolve('unavailable'));
      await waitFor(() => botCalls.filter((c) => c.method === 'sendMessage').length >= 4);
      const sendBlk = botCalls.filter((c) => c.method === 'sendMessage')[3];
      const blkId = sendBlk.body.reply_markup.inline_keyboard[0][0].callback_data.split(':')[1];
      assert(sendBlk.body.reply_markup.inline_keyboard[0].length === 1, '#148 PR5 blockedTools Telegram 消息隐藏允许按钮');
      pushCb({ id: 'cb-spoof', from: { id: 777 }, data: `ph:${blkId}:a`, message: { message_id: 103, chat: { id: 777 }, text: 'rm' } });
      await waitFor(() => botCalls.some((c) => c.body.callback_query_id === 'cb-spoof'));
      assert(botCalls.find((c) => c.body.callback_query_id === 'cb-spoof')?.body?.show_alert === true,
        '#148 PR5 伪造被禁工具允许回调被 show_alert 拒绝');
      pushCb({ id: 'cb-blk-r', from: { id: 777 }, data: `ph:${blkId}:r`, message: { message_id: 103, chat: { id: 777 }, text: 'rm' } });
      assert((await awaitP(pBlk)) === 'rejected', '#148 PR5 被禁工具在 Telegram 仍可点击拒绝');

      // 4e) plan-review 批准 & 单选提问按钮
      const noProv = Object.assign(new Error('no provider'), { code: 'NO_PROVIDER' });
      const pPr = ctx.handlers.get('user-questions/request')(
        { agent: fakeAgent, questions: [{ id: 'plan-review', question: 'Ship?', detail: 'plan', options: [{ label: 'Approve' }, { label: 'Revise' }], intent: { kind: 'plan-review', approve: 'Approve' } }] },
        () => Promise.reject(noProv),
      );
      await waitFor(() => botCalls.filter((c) => c.method === 'sendMessage').length >= 5);
      const sendPr = botCalls.filter((c) => c.method === 'sendMessage')[4];
      pushCb({ id: 'cb-pr', from: { id: 777 }, data: sendPr.body.reply_markup.inline_keyboard[0][0].callback_data, message: { message_id: 104, chat: { id: 777 }, text: 'Ship?' } });
      const prAns = await awaitP(pPr);
      assert(prAns !== '__TIMEOUT__' && prAns.answers[0].selected[0] === 'Approve' && prAns.answers[0].custom === undefined, '#148 PR5 Telegram plan-review 批准严格不含 custom');

      const pOpt = ctx.handlers.get('user-questions/request')(
        { agent: fakeAgent, questions: [{ id: 'qo1', question: 'Env?', options: [{ label: 'Dev' }, { label: 'Prod' }] }] },
        () => Promise.reject(noProv),
      );
      await waitFor(() => botCalls.filter((c) => c.method === 'sendMessage').length >= 6);
      const sendOpt = botCalls.filter((c) => c.method === 'sendMessage')[5];
      pushCb({ id: 'cb-opt', from: { id: 777 }, data: sendOpt.body.reply_markup.inline_keyboard[0][1].callback_data, message: { message_id: 105, chat: { id: 777 }, text: 'Env?' } });
      const optAns = await awaitP(pOpt);
      assert(optAns !== '__TIMEOUT__' && optAns.answers[0].selected[0] === 'Prod', '#148 PR5 Telegram 单选选项按钮提交正确标签');

      // 4f) 看门狗 cancel 成功 + CANCEL_FAILED 清空按钮且不写伪成功审计
      fireSessionEvent(ctx, { type: 'turn/start', session: fakeAgent.session });
      fireSessionEvent(ctx, { type: 'assistant/message', session: fakeAgent.session, usage: { totalTokens: 80 } });
      await waitFor(() => botCalls.filter((c) => c.method === 'sendMessage').length >= 7);
      const sendCan = botCalls.filter((c) => c.method === 'sendMessage')[6];
      pushCb({ id: 'cb-can', from: { id: 777 }, data: sendCan.body.reply_markup.inline_keyboard[0][0].callback_data, message: { message_id: 106, chat: { id: 777 }, text: 'Watchdog' } });
      await waitFor(() => cancelledCalls.length === 1);
      assert(cancelledCalls[0].cause?.kind === 'user' && cancelledCalls[0].opts?.keepInbox === true, '#148 PR5 Telegram 中止按钮调用 agent.cancel');

      // 清空剩余 pUnauth 并测试 PUT /config 关闭 telegramEnabled 停止轮询
      pushCb({ id: 'cb-unauth-cleanup', from: { id: 777 }, data: cbData2, message: { message_id: 101, chat: { id: 777 }, text: 'Approve edit' } });
      await awaitP(pUnauth);
      await putConfig(ctx, { remoteApproval: { enabled: true, actions: ['approval', 'question', 'cancel'], ttlMs: 30_000, blockedTools: ['rm_dangerous'], webEnabled: false, telegramEnabled: false, telegramWebhookId: 'tg-main', telegramAllowedUserIds: [] } });
      await wait(40);
      const countAfterStop = getUpdatesCount;
      await wait(60);
      assert(getUpdatesCount === countAfterStop, `#148 PR5 关闭 telegramEnabled 后停止 getUpdates 轮询（before=${countAfterStop}, after=${getUpdatesCount}）`);
    } finally { disposer(); }
  }

  // 5) 群聊 fail-closed（空 allowlist 拒绝）+ 配置白名单后放行 + CANCEL_FAILED 清按钮不写伪审计 + SSRF 拦私网
  {
    const botCalls = [];
    const queuedUpdates = [];
    let nextUpdateId = 1;
    let nextMsgId = 200;
    const fakeAgent = { id: 'SGRP', session: { id: 'SGRP', header: {} } }; // no cancel() → CANCEL_FAILED
    const grpBotImpl = async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : {};
      const method = /\/([^/?]+)$/.exec(String(url))?.[1] || '';
      botCalls.push({ method, body });
      if (method === 'sendMessage') return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, result: { message_id: nextMsgId++, chat: { id: -100123 } } }) };
      if (method === 'getUpdates') return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, result: queuedUpdates.splice(0, queuedUpdates.length) }) };
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, result: true }) };
    };
    const { ctx, fetchStub, disposer } = setup({
      telegramPollTimeoutSec: 0,
      telegramPollGapMs: 10,
      telegramRetryBaseMs: 20,
      telegramFetch: grpBotImpl,
      config: {
        enabled: true,
        language: 'en',
        watchdog: { enabled: true, stallMs: 0, maxTurnTokens: 50, maxTurnDurationMs: 0, cooldownMs: 0 },
        remoteApproval: {
          enabled: true, actions: ['approval', 'cancel'], ttlMs: 30_000,
          webEnabled: false, telegramEnabled: true, telegramWebhookId: 'tg-grp', telegramAllowedUserIds: [],
        },
        webhooks: [{
          id: 'tg-grp', channel: 'telegram', enabled: true,
          url: 'https://api.telegram.org', secret: '222:GRP_TOK', chatId: '-100123',
          events: ['needs-you', 'watchdog'],
        }],
      },
    });
    fetchStub.setImpl(grpBotImpl);
    const waitFor = async (fn, ms = 600) => {
      const end = RealDate.now() + ms;
      while (RealDate.now() < end) { if (fn()) return true; await wait(10); }
      return fn();
    };
    const awaitP = (p, ms = 1000) => Promise.race([p, wait(ms).then(() => '__TIMEOUT__')]);
    try {
      const pGrp = ctx.handlers.get('approval/request')({ agent: fakeAgent, toolName: 'bash', callId: 'grp-1' }, () => Promise.resolve('unavailable'));
      await waitFor(() => botCalls.some((c) => c.method === 'sendMessage'));
      const cbData = botCalls.find((c) => c.method === 'sendMessage').body.reply_markup.inline_keyboard[0][0].callback_data;
      queuedUpdates.push({ update_id: nextUpdateId++, callback_query: { id: 'grp-deny', from: { id: 999 }, data: cbData, message: { message_id: 200, chat: { id: -100123 }, text: 'Group?' } } });
      await waitFor(() => botCalls.some((c) => c.body.callback_query_id === 'grp-deny'));
      assert(botCalls.find((c) => c.body.callback_query_id === 'grp-deny')?.body?.show_alert === true,
        '#148 PR5 群聊空白名单时 fail-closed 拒绝操作');
      await putConfig(ctx, { remoteApproval: { enabled: true, actions: ['approval', 'cancel'], ttlMs: 30_000, webEnabled: false, telegramEnabled: true, telegramWebhookId: 'tg-grp', telegramAllowedUserIds: ['999'] } });
      queuedUpdates.push({ update_id: nextUpdateId++, callback_query: { id: 'grp-allow', from: { id: 999 }, data: cbData, message: { message_id: 200, chat: { id: -100123 }, text: 'Group?' } } });
      assert((await awaitP(pGrp)) === 'allowed-once', '#148 PR5 配置用户白名单后群聊允许操作生效');

      // CANCEL_FAILED 通过 Telegram：清按钮标注 Failed，不写入伪成功审计
      const inboxBefore = JSON.parse((await callApi(ctx, '/pharos/api/inbox?kind=remote').done).body).items.length;
      fireSessionEvent(ctx, { type: 'turn/start', session: fakeAgent.session });
      fireSessionEvent(ctx, { type: 'assistant/message', session: fakeAgent.session, usage: { totalTokens: 80 } });
      await waitFor(() => botCalls.filter((c) => c.method === 'sendMessage').length >= 2);
      const canData = botCalls.filter((c) => c.method === 'sendMessage')[1].body.reply_markup.inline_keyboard[0][0].callback_data;
      queuedUpdates.push({ update_id: nextUpdateId++, callback_query: { id: 'grp-can-fail', from: { id: 999 }, data: canData, message: { message_id: 201, chat: { id: -100123 }, text: 'Watchdog' } } });
      await waitFor(() => botCalls.some((c) => c.body.callback_query_id === 'grp-can-fail'));
      await waitFor(() => botCalls.some((c) => c.method === 'editMessageText' && c.body.message_id === 201));
      const failEdit = botCalls.find((c) => c.method === 'editMessageText' && c.body.message_id === 201);
      const inboxAfter = JSON.parse((await callApi(ctx, '/pharos/api/inbox?kind=remote').done).body).items.length;
      assert(botCalls.find((c) => c.body.callback_query_id === 'grp-can-fail')?.body?.show_alert === true && failEdit?.body?.text?.includes('Failed:') && failEdit.body.reply_markup.inline_keyboard.length === 0,
        '#148 PR5 Telegram CANCEL_FAILED 弹窗报错并清空按钮标注失败');
      assert(inboxAfter === inboxBefore, '#148 PR5 Telegram CANCEL_FAILED 不写入伪成功审计');
    } finally { disposer(); }
  }

  // 6) SSRF 拦截私网 Telegram URL（allowPrivateWebhookUrls=false）
  {
    let fetchCalled = 0;
    const logs = [];
    const poller = tgMod.createTelegramPoller({
      getConfig: () => ({
        enabled: true,
        allowPrivateWebhookUrls: false,
        remoteApproval: { enabled: true, telegramEnabled: true, telegramWebhookId: '' },
        webhooks: [{ id: 'p1', channel: 'telegram', enabled: true, url: 'http://127.0.0.1:9999', secret: '333:PRIV', chatId: '1' }],
      }),
      remoteApproval: { get: () => null, resolveRemote: async () => ({ ok: false }) },
      fetchImpl: async () => { fetchCalled++; return { ok: true, status: 200, text: async () => '{"ok":true,"result":[]}' }; },
      log: (m) => logs.push(m),
      pollTimeoutSec: 0,
      minLoopGapMs: 50,
      retryBaseMs: 200,
    });
    poller.reconcile();
    await wait(30);
    poller.dispose();
    assert(fetchCalled === 0 && logs.some((l) => l.includes('blocked private') && !l.includes('333:PRIV')),
      `#148 PR5 getUpdates 受 SSRF 保护拦截私网地址且日志脱敏 token（fetchCalled=${fetchCalled}, logs=${JSON.stringify(logs)}）`);
  }

  // 7) PR #150 评审修复回归：非法 URL 拒绝、getUpdates limit=10 与超 256KB 自动降级 limit=1 排空、选项首尾空白、subtype 判据对齐、双击不二次覆盖 HTML、reconcile 保留 offset
  {
    const raMod = await import('../lib/host/remote-approval.js');

    // 7a) resolveTelegramBotApi 分离模式拒绝非法协议/URL
    assert(tgMod.resolveTelegramBotApi({ channel: 'telegram', enabled: true, url: 'not-a-url', secret: 'tok', chatId: '1' }) === null,
      '#148 PR5 resolveTelegramBotApi 拒绝非 URL 字符串');
    assert(tgMod.resolveTelegramBotApi({ channel: 'telegram', enabled: true, url: 'ftp://api.telegram.org', secret: 'tok', chatId: '1' }) === null,
      '#148 PR5 resolveTelegramBotApi 拒绝非 http/https 协议');

    // 7b) getUpdates limit=10 并在响应 > 256KB 时自动降级 limit=1 推进 offset；同时覆盖 reconcile 保留 offset
    const backlog = Array.from({ length: 4 }, (_, i) => ({
      update_id: 500 + i,
      callback_query: {
        id: `big-${i}`,
        from: { id: 777 },
        data: 'ph:NonExistentAction1:a',
        message: { message_id: 900 + i, chat: { id: 777, type: 'private' }, text: '中'.repeat(30_000) }, // ~90KB UTF-8 each; 4 > 256KB
      },
    }));
    const seenLimits = [];
    const seenOffsets = [];
    let allowPrivToggle = false;
    const bigPoller = tgMod.createTelegramPoller({
      getConfig: () => ({
        enabled: true,
        allowPrivateWebhookUrls: allowPrivToggle,
        remoteApproval: { enabled: true, telegramEnabled: true, telegramWebhookId: '' },
        webhooks: [{ id: 'b1', channel: 'telegram', enabled: true, url: 'https://api.telegram.org', secret: '555:BIG', chatId: '777' }],
      }),
      remoteApproval: { get: () => null, resolveRemote: async () => ({ ok: false, code: 'GONE', state: 'expired' }) },
      lookupImpl: async () => [{ address: '149.154.167.220', family: 4 }],
      fetchImpl: async (url, init) => {
        const body = init?.body ? JSON.parse(init.body) : {};
        const method = /\/([^/?]+)$/.exec(String(url))?.[1] || '';
        if (method === 'getUpdates') {
          seenLimits.push(body.limit);
          seenOffsets.push(body.offset);
          const pending = backlog.filter((u) => u.update_id >= (body.offset || 0));
          const slice = pending.slice(0, body.limit || 100);
          return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, result: slice }) };
        }
        return { ok: true, status: 200, text: async () => '{"ok":true,"result":true}' };
      },
      pollTimeoutSec: 0,
      minLoopGapMs: 10,
      retryBaseMs: 20,
    });
    bigPoller.reconcile();
    const waitUntil = async (fn, ms = 800) => {
      const end = RealDate.now() + ms;
      while (RealDate.now() < end) { if (fn()) return true; await wait(10); }
      return fn();
    };
    await waitUntil(() => seenOffsets.some((o) => o >= 504));
    assert(seenLimits[0] === 10 && seenLimits.includes(1), `#148 PR5 getUpdates 默认 limit=10 并在超 256KB 时降级 limit=1（limits=${JSON.stringify(seenLimits.slice(0, 8))}）`);
    assert(seenOffsets.some((o) => o >= 504), `#148 PR5 降级 limit=1 后成功排空积压并推进 offset 至 504（offsets=${JSON.stringify(seenOffsets.slice(0, 8))}）`);
    // 切换 allowPrivateWebhookUrls 触发重建，offset 不归零
    const beforeRebuild = seenOffsets.length;
    allowPrivToggle = true;
    bigPoller.reconcile();
    await waitUntil(() => seenOffsets.length > beforeRebuild);
    assert(seenOffsets[beforeRebuild] >= 504, `#148 PR5 reconcile 重建轮询保留同进程 offset（got=${seenOffsets[beforeRebuild]}）`);
    bigPoller.dispose();

    // 7c) 首尾空白单选题选项 + 无显式 subtype 的 approval/plan-review + subtype='approval' 缺 approve 回退选项按钮 + 双击不二次覆盖 HTML
    const mgr = raMod.createRemoteApprovalManager({ getConfig: () => ({ enabled: true, ttlMs: 60_000 }) });
    const edits = [];
    const answers = [];
    const qUpdates = [];
    let uId = 1;
    let resolvedSpace = null;
    let resolvedNoSub = null;
    let resolvedFallbackOpt = null;
    let resolvedDbl = null;

    const rSpace = mgr.register({
      kind: 'question', sessionId: 'S7C',
      questions: [{ id: 'qs', question: 'Pick?', options: [{ label: ' Option A ' }, { label: 'Option B' }] }],
      onResolve: (ans) => { resolvedSpace = ans; },
    });
    const rNoSub = mgr.register({
      kind: 'question', sessionId: 'S7C', // 故意不传 subtype
      questions: [{ id: 'qa-nosub', question: 'Allow?', intent: { kind: 'approval', approve: 'Yes', reject: 'No' } }],
      onResolve: (ans) => { resolvedNoSub = ans; },
    });
    const rFallback = mgr.register({
      kind: 'question', subtype: 'approval', sessionId: 'S7C', // subtype=approval 但缺 intent.approve → 回退渲染 o:0
      questions: [{ id: 'qf', question: 'Pick?', options: [{ label: 'Fallback1' }], intent: { kind: 'approval' } }],
      onResolve: (ans) => { resolvedFallbackOpt = ans; },
    });
    const rDbl = mgr.register({
      kind: 'approval', subtype: 'approval', sessionId: 'S7C', toolName: 'bash',
      onResolve: (dec) => { resolvedDbl = dec; },
    });

    const p7c = tgMod.createTelegramPoller({
      getConfig: () => ({
        enabled: true,
        remoteApproval: { enabled: true, telegramEnabled: true, telegramWebhookId: '' },
        webhooks: [{ id: 'w7', channel: 'telegram', enabled: true, url: 'https://api.telegram.org', secret: '777:TOK', chatId: '777' }],
      }),
      remoteApproval: mgr,
      getLanguage: () => 'zh',
      lookupImpl: async () => [{ address: '149.154.167.220', family: 4 }],
      fetchImpl: async (url, init) => {
        const body = init?.body ? JSON.parse(init.body) : {};
        const method = /\/([^/?]+)$/.exec(String(url))?.[1] || '';
        if (method === 'getUpdates') {
          return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, result: qUpdates.splice(0, qUpdates.length) }) };
        }
        if (method === 'answerCallbackQuery') answers.push(body);
        if (method === 'editMessageText' || method === 'editMessageReplyMarkup') edits.push({ method, body });
        return { ok: true, status: 200, text: async () => '{"ok":true,"result":true}' };
      },
      pollTimeoutSec: 0,
      minLoopGapMs: 10,
      retryBaseMs: 20,
    });
    // 模拟 rDbl 的已追踪 HTML 消息，并在 settle 时转发 onActionSettled
    p7c.trackMessage(rDbl.actionId, { id: 'w7', channel: 'telegram', enabled: true, url: 'https://api.telegram.org', secret: '777:TOK', chatId: '777' }, { chatId: '777', messageId: 700, text: '<b>Demo</b>\nApprove bash' });
    const origResolve = mgr.resolveRemote.bind(mgr);
    mgr.resolveRemote = async (aid, payload, actor) => {
      const res = await origResolve(aid, payload, actor);
      if (res.ok && aid === rDbl.actionId) {
        p7c.onActionSettled(res.entry, { source: 'remote', actor, result: res.result, cancelled: res.cancelled });
      }
      return res;
    };

    const mkSpace = tgMod.buildTelegramReplyMarkup(mgr.get(rSpace.actionId), 'zh');
    const mkFallback = tgMod.buildTelegramReplyMarkup(mgr.get(rFallback.actionId), 'zh');
    assert(mkSpace.inline_keyboard[0][0].text === 'Option A' && mkFallback.inline_keyboard[0][0].callback_data === `ph:${rFallback.actionId}:o:0`,
      '#148 PR5 按钮展示去首尾空白且缺 approve 时回退 o:0 选项按钮');

    qUpdates.push(
      { update_id: uId++, callback_query: { id: 'c-sp', from: { id: 777 }, data: `ph:${rSpace.actionId}:o:0`, message: { message_id: 701, chat: { id: 777, type: 'private' }, text: 'Pick?' } } },
      { update_id: uId++, callback_query: { id: 'c-ns', from: { id: 777 }, data: `ph:${rNoSub.actionId}:qa`, message: { message_id: 702, chat: { id: 777, type: 'private' }, text: 'Allow?' } } },
      { update_id: uId++, callback_query: { id: 'c-fb', from: { id: 777 }, data: `ph:${rFallback.actionId}:o:0`, message: { message_id: 703, chat: { id: 777, type: 'private' }, text: 'Pick?' } } },
      { update_id: uId++, callback_query: { id: 'c-dbl-1', from: { id: 777 }, data: `ph:${rDbl.actionId}:a`, message: { message_id: 700, chat: { id: 777, type: 'private' }, text: 'Demo\nApprove bash' } } },
      { update_id: uId++, callback_query: { id: 'c-dbl-2', from: { id: 777 }, data: `ph:${rDbl.actionId}:a`, message: { message_id: 700, chat: { id: 777, type: 'private' }, text: 'Demo\nApprove bash' } } },
    );
    p7c.reconcile();
    await waitUntil(() => answers.some((a) => a.callback_query_id === 'c-dbl-2'));
    await wait(30);
    p7c.dispose();
    mgr.dispose();

    assert(resolvedSpace?.answers?.[0]?.selected?.[0] === ' Option A ', '#148 PR5 含首尾空白选项回传原始标签通过校验');
    assert(resolvedNoSub?.answers?.[0]?.selected?.[0] === 'Yes', '#148 PR5 未传 subtype 的 approval 提问按钮正常提交');
    assert(resolvedFallbackOpt?.answers?.[0]?.selected?.[0] === 'Fallback1', '#148 PR5 subtype=approval 缺 approve 回退 o:0 选项按钮正常提交');
    const dblEdits = edits.filter((e) => e.body.message_id === 700);
    assert(resolvedDbl === 'allowed-once' && dblEdits.length === 1 && dblEdits[0].body.text.includes('<b>Demo</b>') && dblEdits[0].body.text.includes('允许一次'),
      `#148 PR5 快速双击同一消息仅编辑 1 次，保留 HTML <b> 标题与具体审计结果（edits=${dblEdits.length}）`);
  }
}

console.log(failed === 0
  ? `\nhost.test: 全部断言通过（${passed} 项）`
  : `\nhost.test: ${failed} 项失败 / ${passed} 项通过`);
process.exit(failed === 0 ? 0 : 1);
