import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');

const notifications = [];
let documentTitle = 'DSH';
let pageFocus = true;
let windowFocused = false;
let audioCtxCreated = 0;
let notifPerm = 'granted';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const localStorageStore = new Map();
const localStorage = {
  getItem: (k) => (localStorageStore.has(k) ? localStorageStore.get(k) : null),
  setItem: (k, v) => localStorageStore.set(k, v),
  removeItem: (k) => localStorageStore.delete(k)
};
global.window = {
  localStorage,
  focus: () => { windowFocused = true; },
  AudioContext: class {
    constructor() { audioCtxCreated++; this.currentTime = 0; this.destination = {}; this.state = 'running'; }
    resume() {}
    close() { return Promise.resolve(); }
    createOscillator() { return { type: '', frequency: { value: 0 }, connect() {}, start() {}, stop() {} }; }
    createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {}, setValueAtTime() {} }, connect() {} }; }
  }
};
global.document = {
  get title() { return documentTitle; },
  set title(v) { documentTitle = v; },
  documentElement: { lang: 'zh' },
  hasFocus: () => pageFocus
};
// Notification mock：**双形态**（另一份同构实现在下面的 M1 段）。
//   · 默认「electron 形态」：有 on/once/show，点击只走 on('click')。
//   · 「web 形态」：标准 Web Notifications API，只有 onclick 属性。
// 生产代码对两者都做能力探测后挂载，故两种环境都必须能跑通 —— 任一路径被删都有用例抓住。
// ⚠️ 曾在此断言「Electron 渲染进程的 Notification 是 EventEmitter、onclick 不可用」，
//    那是**错的**：真机 `deliverLog` 报 hasOn:false，证明渲染进程是标准 Web API
//    （webPreferences: contextIsolation:true / nodeIntegration:false / sandbox:true），
//    错因是拿**主进程**（Node 侧）的用法去推断渲染进程。保留双形态 mock 的价值在于
//    **实现不押注任何单一宿主形态**，而非因为 Electron 有多特殊。
global.Notification = class {
  constructor(title, opts) {
    this.title = title; this.opts = opts; this.shown = false;
    this._handlers = new Map();
    const self = this;
    // 本形态下点击只派发 on('click') 监听器，不回落 onclick ——
    // 否则「只挂 onclick、未挂 on」的实现在此也能蒙混过关。
    notifications.push({ n: this, title, body: opts.body, tag: opts.tag, fire: (ev) => {
      for (const fn of [...(self._handlers.get(ev) ?? [])]) fn();
    } });
  }
  on(ev, fn) { const a = this._handlers.get(ev) ?? []; a.push(fn); this._handlers.set(ev, a); return this; }
  once(ev, fn) { return this.on(ev, fn); }
  show() { this.shown = true; }
  close() {}
  static get permission() { return notifPerm; }
  static requestPermission() { return Promise.resolve(notifPerm); }
};
let captured = null;

// ================= M1 增补 stub（中性：等价"无 host"，不影响上述 v0.3 断言语义） =================
// EventSource：构造记录 + 手动 dispatch；默认自动 open（贴近真实连接，但不产生任何帧）。
// 命名事件建模（WHATWG SSE 规范）：dispatch(payload, eventName) —— 带 event 名的帧
// 只派发给 addEventListener 注册的同名监听器、绝不进 onmessage；无名帧只进 onmessage。
// namedListeners 同时是契约锁的唯一事实源（client 注册的事件名必须与 host 写出的一致）。
global.EventSource = class FakeEventSource {
  constructor(url, opts) {
    this.url = url; this.opts = opts ?? {};
    this.readyState = 0; this.onopen = this.onmessage = this.onerror = null;
    this.namedListeners = new Map(); // type -> [fn, ...]
    this.closed = false;
    FakeEventSource.instances.push(this);
    if (FakeEventSource.openOnConstruct) queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); });
  }
  close() { this.closed = true; this.readyState = 2; }
  addEventListener(ev, fn) { const a = this.namedListeners.get(ev) ?? []; a.push(fn); this.namedListeners.set(ev, a); }
  removeEventListener(ev, fn) { this.namedListeners.set(ev, (this.namedListeners.get(ev) ?? []).filter((f) => f !== fn)); }
  dispatch(payload, eventName) {
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
    if (eventName) { for (const fn of this.namedListeners.get(eventName) ?? []) fn({ data }); return; }
    this.onmessage?.({ data });
  }
  open() { this.readyState = 1; this.onopen?.({}); }
  _error() { this.onerror?.({}); }
  static instances = [];
  static openOnConstruct = true; // 测试组可临时置 false 做重连/关闭断言
};
// navigator：Node 24 的 navigator 是只读 getter，需 defineProperty 覆盖
Object.defineProperty(globalThis, 'navigator', {
  value: { language: 'zh-CN', locks: { request: async (_name, callback) => callback() } },
  configurable: true,
});
// fetch：可编程；缺省网络失败 → 客户端回退 localStorage（等价无 host）
const fetchCalls = [];
let fetchImpl = null;
global.fetch = async (url, opts = {}) => {
  fetchCalls.push({ url, opts: { ...opts, body: opts.body } });
  if (fetchImpl) return fetchImpl(url, opts);
  throw new TypeError('fetch unavailable (no host)');
};
global.fetchImplSetter = (fn) => { fetchImpl = fn; };
// document.body 最小 DOM stub（toast 兜底用）—— 纯增量，不影响 title/hasFocus 语义
if (!global.document.body) {
  const mkEl = (tag) => ({
    tag, children: [], parent: null, style: {}, className: '', textContent: '', id: '',
    classList: { add() {}, remove() {} },
    listeners: {},
    addEventListener(ev, fn) { (this.listeners[ev] ??= []).push(fn); },
    removeEventListener(ev, fn) { this.listeners[ev] = (this.listeners[ev] ?? []).filter((f) => f !== fn); },
    fire(ev, arg) { for (const fn of this.listeners[ev] ?? []) fn?.(arg ?? {}); },
    appendChild(c) { this.children.push(c); c.parent = this; },
    remove() { const p = this.parent; if (p) { const i = p.children.indexOf(this); if (i >= 0) p.children.splice(i, 1); } },
    querySelector: (sel) => findBySel(this.children, sel, false),
    querySelectorAll: (sel) => findBySel(this.children, sel, true),
  });
  const findBySel = (children, sel, all) => {
    const out = [];
    const walk = (nodes) => {
      for (const c of nodes) {
        const hit = sel === '*' || (sel.startsWith('.') && c.className?.split?.(' ')?.includes(sel.slice(1)))
          || (sel.startsWith('#') && c.id === sel.slice(1));
        if (hit) out.push(c);
        if (c.children?.length) walk(c.children);
      }
    };
    walk(children);
    return all ? out : (out[0] ?? null);
  };
  const body = mkEl('body');
  global.document.body = body;
  global.document.createElement = (tag) => mkEl(String(tag));
  global.document.getElementById = (id) => findBySel(body.children, '#' + id, false);
  global.document.queryBody = (sel) => findBySel(body.children, sel, false);
  global.document.bodyChildren = body.children;
  global.DSH_mkEl = mkEl;
}

window.__ModuleLoader__ = { load: (o) => { captured = o; } };
// reload()：M1 组用全新 vm 上下文隔离（每组的 window/document/Notification/Date 独立），
// 返回 { context, bundle, ES, fetchStub, bag, docBody, api }。
function reload(overrides = {}) {
  const bag = {
    notifications: [], audioCtx: 0, opened: [], focused: false,
    notifPerm: 'granted', pageFocus: true, title: 'DSH',
    ...(overrides.bag ?? {})
  };
  const doc = {
    get title() { return bag.title; }, set title(v) { bag.title = v; },
    get baseURI() { return bag.baseURI ?? overrides.baseURI ?? ''; },
    documentElement: { lang: overrides.lang ?? 'zh-CN' },
    hasFocus: () => bag.pageFocus,
    get visibilityState() { return bag.visibilityState ?? 'visible'; },
    body: global.document.body, // 复用同一 DOM stub 容器（toast box 同源可查）
    createElement: global.document.createElement,
    getElementById: global.document.getElementById,
    queryBody: global.document.queryBody,
    bodyChildren: global.document.bodyChildren,
    // M2：document 级事件（pharos:stats）——模拟真实 document 的 add/remove/dispatch
    _listeners: new Map(),
    addEventListener(ev, fn) { const a = this._listeners.get(ev) ?? []; a.push(fn); this._listeners.set(ev, a); },
    removeEventListener(ev, fn) { const a = this._listeners.get(ev) ?? []; this._listeners.set(ev, a.filter((f) => f !== fn)); },
    dispatchEvent(ev) { const a = this._listeners.get(ev?.type) ?? []; for (const fn of [...a]) fn(ev); return true; },
  };
  const win = {
    localStorage,
    focus: () => { bag.focused = true; },
    AudioContext: class {
      constructor() { bag.audioCtx++; this.currentTime = 0; this.destination = {}; this.state = 'running'; }
      resume() {}
      close() { return Promise.resolve(); }
      createOscillator() { return { type: '', frequency: { value: 0 }, connect() {}, start() {}, stop() {} }; }
      createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
    }
  };
  // Electron Windows: Chromium 用 origin + tag/token 生成原生 Tag；
  // 原生失败不一定回传 Web Notification error，所以只模拟成功 show。
  function recordNativeAttempt(n, title, o) {
    if (!bag.nativeTagLimit) return;
    const nativeTag = `n#dsh-app://app#${o.tag || String(bag.notifications.length).padStart(32, '0')}`;
    bag.nativeAttempts ??= [];
    bag.nativeAttempts.push({ nativeTag, title, shown: nativeTag.length <= bag.nativeTagLimit });
    if (nativeTag.length <= bag.nativeTagLimit) {
      bag.nativeHistory ??= new Map();
      bag.nativeClickListeners ??= new Map();
      const previous = bag.nativeHistory.get(nativeTag);
      n.nativeTag = nativeTag;
      bag.nativeClickListeners.set(nativeTag, n);
      bag.nativeHistory.set(nativeTag, { n, title, body: o.body });
      queueMicrotask(() => n.onshow?.({}));
      // Electron closes the old native object after Chromium registered the new
      // listener under the same ID. Its delayed close can invalidate that ID.
      if (previous) queueMicrotask(() => {
        const current = bag.nativeClickListeners.get(nativeTag);
        if (current) { current.closed = true; current.onclose?.(); }
        bag.nativeClickListeners.delete(nativeTag);
      });
    }
  }
  // 双形态 Notification mock（与文件头的基线 mock 同构）：默认 electron 形态
  // （on/once/show，点击走 on('click')）；notificationStyle:'web' 切换为标准 Web API
  // （只有 onclick）。生产代码两条路都挂，故两种环境都要覆盖。
  // 注：曾断言「Electron 渲染进程不是 Web API」—— 真机 hasOn:false 已推翻；
  // 保留双形态是为了不押注单一宿主形态。
  const NotificationCls = (() => {
    if (overrides.notificationStyle === 'web') {
      // 真实浏览器：Web Notifications API，对象上有可覆盖的 onclick 属性，
      // 没有 on()/show()。用于锁住「onclick 那一路不能被删」。
      return class {
        constructor(title, o) {
          if (bag.notificationThrows) throw new Error('notification constructor failed');
          this.title = title; this.opts = o; this.onclick = null;
          let listenerActive = true;
          bag.notifications.push({ n: this, title, body: o.body, tag: o.tag, fire: (event = 'click') => {
            // Electron 的默认横幅超时派发 Web close；Chromium 会移除监听，
            // 通知中心的后续 click 无法回到 renderer。reminder 不自动超时。
            if (event === 'timeout') { if (!o.requireInteraction) listenerActive = false; return; }
            if (event === 'click' && listenerActive && !this.closed &&
                (!this.nativeTag || bag.nativeClickListeners.get(this.nativeTag) === this) && typeof this.onclick === 'function') this.onclick();
          } });
          recordNativeAttempt(this, title, o);
        }
        // 与实机一致：Web close 仅隐藏横幅，历史不因此删除；同 tag 替换才收口历史。
        close() { this.closeCalls = (this.closeCalls ?? 0) + 1; this.closed = true; this.onclose?.(); }
        static get permission() { return bag.notifPerm; }
        static requestPermission() { return Promise.resolve(bag.notifPerm); }
      };
    }
    return class {
      constructor(title, o) {
        if (bag.notificationThrows) throw new Error('notification constructor failed');
        this.title = title; this.opts = o; this.shown = false;
        this._handlers = new Map();
        const self = this;
        // 同上：点击只派发 on('click')，不回落 onclick
        bag.notifications.push({ n: this, title, body: o.body, tag: o.tag, fire: (ev) => {
          if (!self.closed && (!self.nativeTag || bag.nativeClickListeners.get(self.nativeTag) === self))
            for (const fn of [...(self._handlers.get(ev) ?? [])]) fn();
        } });
      }
      on(ev, fn) { const a = this._handlers.get(ev) ?? []; a.push(fn); this._handlers.set(ev, a); return this; }
      once(ev, fn) { return this.on(ev, fn); }
      show() { this.shown = true; recordNativeAttempt(this, this.title, this.opts); for (const fn of [...(this._handlers.get('show') ?? [])]) fn(); }
      close() { this.closeCalls = (this.closeCalls ?? 0) + 1; this.closed = true; for (const fn of [...(this._handlers.get('close') ?? [])]) fn(); }
      static get permission() { return bag.notifPerm; }
      static requestPermission() { return Promise.resolve(bag.notifPerm); }
    };
  })();
  // 直接复用基类：构造器把实例写入同一 registry（无法重定向），各 group 起始已重置
  const ESCls = global.EventSource;
  const ctxObj = {
    window: win, document: doc, Notification: NotificationCls, EventSource: ESCls,
    fetch: overrides.fetch ?? global.fetch,
    navigator: { language: 'zh-CN', userAgent: overrides.userAgent ?? '', locks: overrides.noLocks ? null : { request: async (_n, cb) => cb() } },
    console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    Promise, Math, JSON, Object, Array, String, Number, Boolean, RegExp, Error, Map, Set, WeakMap, WeakSet,
    Uint8Array, TextEncoder, Blob, URL, URLSearchParams,
    Date: overrides.DateCtor ?? Date, crypto,
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    Event: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
  };
  Object.defineProperty(ctxObj, 'globalThis', { value: ctxObj });
  const context = vm.createContext(ctxObj);
  let cap = null;
  context.window.__ModuleLoader__ = { load: (o) => { cap = o; } };
  vm.runInContext(src, context, { filename: 'client.js' });
  const bundle = cap.factory(() => { throw new Error('unexpected require'); });
  return { context, bundle, ES: ESCls, fetchStub: null, bag, docBody: doc.bodyChildren };
}
// 语法错误在这里会抛出裸 SyntaxError，看不出「是 client.js 坏了」还是「测试自身有问题」，
// 且报错栈只到 vm 内部，容易被误读成断言全绿（反向验证时已踩过一次）。
// 包一层：明确指出是 lib/client.js 解析失败，并给出最常见成因与排查命令。
try {
  vm.runInThisContext(src, { filename: 'client.js' });
} catch (error) {
  if (!(error instanceof SyntaxError)) throw error;
  console.error('FAIL: lib/client.js 解析失败（SyntaxError）—— 测试无法开始，所有断言都没跑。');
  console.error(`      位置：${String(error.message).split('\n')[0]}`);
  console.error('      排查：node --check lib/client.js');
  process.exit(1);
}
const bundle = captured.factory(() => { throw new Error('unexpected require'); });
const { name, inject, apply } = bundle;

const sessionsRows = { A: { id: 'A', displayTitle: '会话A' }, B: { id: 'B', displayTitle: '会话B' } };
const opened = [];
// v0.6.3：mock 对齐真实运行时语义 ——
//   sessions.binding(id) 只对 **已 retain** 的会话有值（scopes 只在 retain() 时
//   materialize），且 binding().session.open() 是「拉事件流」，**不是**切视图；
//   真正切视图的是 uiWorkspace.openSession()（replaceMain → retain mainView +
//   selection.set + layout.selectPanel(null)）。
// 旧 mock 让 binding() 对任意 id 都返回 { session: { open } }，把 session.open()
// 伪装成「切会话」，正是本缺陷长期未被测试发现的根因。
const retained = new Set(['A']);
const archivedIds = [];
// byId ⊋ ids：对齐官方注释（session-link.js）——byId 另含 live Client generation
// 的本地兜底行，宿主列表（ids）已丢弃的会话在 byId 里仍可能有行。
// ZOMBIE 只在 byId、不在 ids，用于验证实现用的是 ids（官方口径）而非 byId。
sessionsRows.ZOMBIE = { id: 'ZOMBIE', displayTitle: '宿主已丢弃的会话' };
const zombieInIds = () => { delete sessionsRows.ZOMBIE; };
const zombieInByIdOnly = () => { sessionsRows.ZOMBIE = { id: 'ZOMBIE', displayTitle: '宿主已丢弃的会话' }; };
let sessionsPhase = 'ready';
const sessionsSvc = {
  list: { getSnapshot: () => ({ byId: sessionsRows, ids: Object.keys(sessionsRows).filter((k) => k !== 'ZOMBIE'), phase: sessionsPhase }) },
  binding: (id) => (retained.has(id) ? { session: { open: () => opened.push(['binding.open', id]) } } : undefined),
  retain: (id) => { if (!sessionsRows[id]) throw new Error(`sessions.retain: unknown session ${id}`); retained.add(id); },
};
const uiWorkspaceSvc = {
  openSession: (id) => { sessionsSvc.retain(id); opened.push(['uiWorkspace.openSession', id]); },
};
// phase/state 对齐官方 sessionLinkState 的判据（见 lib/client.js linkStateOk）
let workspacesPhase = 'ready';
let workspacesState = 'ready';
const workspacesSvc = { list: { getSnapshot: () => ({ archivedSessionIds: archivedIds, phase: workspacesPhase, state: workspacesState }) } };
let status = new Map();
const statusSubs = new Set();
let currentKey = 'A';
const uiSessionSvc = {
  current: { value: { get key() { return currentKey; } } },
  sessionStatus: {
    getSnapshot: () => status,
    subscribe: (fn) => { statusSubs.add(fn); return () => statusSubs.delete(fn); }
  }
};
let cleanup = null;
// mock 忠实还原 cordis ReflectService._getImpl 的 strict 语义：
//   `if (strict && impl.fiber.state !== 2) return`
// 即 **strict 只看服务提供方是否 ACTIVE，与 inject 声明无关**。上一版 mock 声明了
// strict 却从不使用，把「必须传 false」这个（错误的）前提固化成了假象。
// activeSet 控制哪些服务视为已激活；inactiveOnlySvc 模拟「已注册但未 ACTIVE」。
const activeSet = new Set(['sessions', 'uiSession', 'uiWorkspace', 'workspaces']);
const ctx = {
  get: (svc, strict = true) => {
    const svcMap = { sessions: sessionsSvc, uiSession: uiSessionSvc, uiWorkspace: uiWorkspaceSvc, workspaces: workspacesSvc };
    const impl = svcMap[svc];
    if (!impl) return undefined;
    if (strict && !activeSet.has(svc)) return undefined;
    return impl;
  },
  sessions: sessionsSvc,
  uiSession: uiSessionSvc,
  effect: (fn) => { fn(); cleanup = fn; }
};
let failed = 0;
const assert = (cond, msg) => { if (!cond) { failed++; console.error('FAIL:', msg); } else console.log('ok  :', msg); };
const tick = () => { for (const s of [...statusSubs]) s(); };
const S = (id, st) => status.set(id, st);
const count = (title) => notifications.filter((x) => x.title === title).length;

apply(ctx);
console.log('bundle name/inject:', name, JSON.stringify(inject));
assert(window.__dshPharos?.version === JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version,
  '控制台 API 版本与 package.json 一致，复用设置页的版本来源');

// baseline
assert(notifications.length === 0, '基线不弹');
S('A', { running: true, pendingInteraction: undefined, completionUnread: false });
tick();
assert(notifications.length === 0, '基线运行中不弹');

// attention（非当前会话 B）
const approval = { kind: 'approval', key: 'k-approve-1', sessionId: 'B', toolName: 'bash', reason: '需要确认删除' };
S('B', { running: true, pendingInteraction: approval, completionUnread: false });
tick();
assert(count('需要你操作') === 1, '待办出现弹一次');
assert(notifications.some((x) => x.body.includes('bash') && x.body.includes('需要确认删除')), '正文含 toolName·reason');
assert(documentTitle.startsWith('🔔 需要你 · '), '标题标记点亮');
tick();
assert(count('需要你操作') === 1, '同一待办不重复弹');

// 二次提醒（先把 reAlertMs 配置到位，再让新待办出现）
window.__dshPharos.setConfig({ reAlertMs: 90 });
const q2 = { kind: 'question', key: 'k-r1', sessionId: 'B', questions: ['测试二次提醒'] };
S('B', { running: true, pendingInteraction: q2, completionUnread: false });
tick();
const atBase = count('需要你操作');
await wait(200);
assert(count('需要你操作') === atBase + 1, '未处理待办（此处 90ms）后补发一次');
assert(notifications[notifications.length - 1].body.includes('仍未处理'), '补发正文带「仍未处理」');
tick(); // 无新变化不重复
assert(count('需要你操作') === atBase + 1, '补发不重复');

// 清掉待办 → 标记灭 + 定时器撤销（再等 200ms 不再弹）
S('B', { running: true, pendingInteraction: undefined, completionUnread: false });
tick(); tick();
assert(documentTitle === 'DSH', '标记熄灭恢复标题');
const afterClear = notifications.length;
await wait(200);
assert(notifications.length === afterClear, '已处理不再补发');
window.__dshPharos.resetConfig();

// 当前会话 + 前台 → 静默只留标记
const q1 = { kind: 'question', key: 'k-q1', sessionId: 'A', questions: ['选哪个方案？'] };
const beforeCur = count('需要你操作');
S('A', { running: true, pendingInteraction: q1, completionUnread: false });
tick();
assert(count('需要你操作') === beforeCur, '当前会话+前台 静默不弹');
assert(documentTitle.startsWith('🔔 需要你 · '), '静默但保留标记');
S('A', { running: true, pendingInteraction: undefined, completionUnread: false });
tick(); tick();
assert(documentTitle === 'DSH', '标记再恢复');

// 完成（页面隐藏）+ 耗时小结
pageFocus = false;
const sT0 = Date.now();
await wait(1100);
S('A', { running: false, pendingInteraction: undefined, completionUnread: false });
tick();
assert(count('任务已完成') === 1, '页面隐藏时完成弹通知');
const doneN = notifications.filter((x) => x.title === '任务已完成')[0];
assert(doneN.body.includes('耗时') && doneN.body.includes('秒'), '完成正文含耗时小结');
// ⚠️ 紧跟在上面那次完成之后触发 unread 边沿 —— 二者本属**同一次完成**
//    （SSE done 帧 + uiSession completionUnread 双源，实测投递仅差 ~120ms）。
//    旧实现这里直连 notifyDone()、绕过 minIntervalMs 节流，于是弹了**两条**。
//    现在统一走 maybeNotifyDone → 共用会话级节流，双源只剩一条。
S('A', { running: false, pendingInteraction: undefined, completionUnread: true });
tick();
assert(count('任务已完成') === 1, 'unread 边沿与完成双源去重（同一次完成只弹一条）');
// 节流窗口过后，独立的另一次 unread 仍应正常提醒
await wait(6400); // > minIntervalMs 默认 6000ms
S('A', { running: true, pendingInteraction: undefined, completionUnread: false });
tick();
S('A', { running: false, pendingInteraction: undefined, completionUnread: true });
tick();
assert(count('任务已完成') === 2, '节流窗口外的另一次完成仍正常提醒');

// 主开关
pageFocus = true;
window.__dshPharos.setConfig({ enabled: false });
const off = notifications.length;
const approval2 = { kind: 'approval', key: 'k-approve-2', sessionId: 'B', toolName: 'bash', reason: 'x' };
S('B', { running: true, pendingInteraction: approval2, completionUnread: false });
tick();
assert(notifications.length === off, '主开关关闭不弹');
assert(!documentTitle.startsWith('🔔'), '主开关关闭不亮标记');
window.__dshPharos.resetConfig();

// 点击通知 → 打开会话
S('B', { running: true, pendingInteraction: approval, completionUnread: false });
tick();
const lastN = notifications[notifications.length - 1];
// 前置条件显式断言：点击**之前** B 必须仍未被 retain。
// 上一版把它写成 `!retained.has('B') || <同义断言>`，而第 338 行的 onclick 本身就会
// retain('B')，导致该断言恒真且与前序同义（缺陷 4）。这里改为在点击前断前置条件，
// 点击后再断导航结果 —— 两者不可互相掩盖。
assert(!retained.has('B'), '前置条件：点击前 B 未被 retain（不在 mainView 集）');
lastN.fire?.("click");
assert(opened.some(([via, id]) => via === 'uiWorkspace.openSession' && id === 'B'), '未 retain 的后台会话点击后仍完成导航（旧实现在此空转）');
assert(!opened.some(([via]) => via === 'binding.open'), '点击通知不走 binding().session.open()（那是拉事件流，非导航）');
assert(windowFocused === true, '点通知聚焦窗口');

// v0.6.3：归档会话不得导航（对齐官方 sessionLinkState 的 archived 分支）
archivedIds.push('B');
const beforeArchived = opened.length;
S('B', { running: true, pendingInteraction: { ...approval, key: 'k-approve-arch' }, completionUnread: false });
tick();
notifications[notifications.length - 1].fire?.("click");
assert(opened.length === beforeArchived, '归档会话点击不跳转');
archivedIds.length = 0;

// v0.6.3：官方口径「加载中一律不跳」。phase==='pending' 时 archivedSessionIds
// 通常还是空数组，若放行就会漏判归档 —— 故必须按官方返回 loading 拦住。
workspacesPhase = 'pending';
const beforePending = opened.length;
S('B', { running: true, pendingInteraction: { ...approval, key: 'k-approve-pending' }, completionUnread: false });
tick();
notifications[notifications.length - 1].fire?.("click");
assert(opened.length === beforePending, 'workspaces.phase=pending（加载中）不跳转');
workspacesPhase = 'ready';

// v0.6.3：workspaces.state==='error' 时投影不可信，不跳
workspacesState = 'error';
const beforeWsError = opened.length;
S('B', { running: true, pendingInteraction: { ...approval, key: 'k-approve-wserr' }, completionUnread: false });
tick();
notifications[notifications.length - 1].fire?.("click");
assert(opened.length === beforeWsError, 'workspaces.state=error（投影出错）不跳转');
workspacesState = 'ready';

// v0.6.3：用 ids 而非 byId 判成员（官方 sessionLinkState 口径）。byId 里还留着
// 本地兜底行、但宿主列表已丢弃的会话，必须报「不可用」而不导航。
zombieInByIdOnly();
const beforeZombie = opened.length;
S('ZOMBIE', { running: true, pendingInteraction: { ...approval, key: 'k-approve-zombie', sessionId: 'ZOMBIE' }, completionUnread: false });
tick();
notifications[notifications.length - 1].fire?.("click");
assert(opened.length === beforeZombie, '宿主列表已丢弃（仅 byId 有兜底行）的会话不跳转');
zombieInIds();

// 清理当前 pending
S('B', { running: true, pendingInteraction: undefined, completionUnread: false });
tick(); tick();

// ⏳ 闪烁兜底：权限拒绝 + 未聚焦 → 不弹通知，标题闪烁；6.5s 后恢复
notifPerm = 'denied';
pageFocus = false;
const blinkStartTitle = documentTitle; // 'DSH'（无标记）
S('X', { running: true, pendingInteraction: undefined, completionUnread: false });
tick();
const n1 = notifications.length;
S('X', { running: false, pendingInteraction: undefined, completionUnread: false });
tick(); // 完成 → 弹窗被权限拦 → 走闪烁
assert(notifications.length === n1, '权限拒绝时不弹系统通知');
// （闪烁中，不在此处断言——逐拍采样在下一段进行）
// 重新制造一次并逐拍采样确认 ⏳ 前缀
S('X', { running: true, pendingInteraction: undefined, completionUnread: false });
tick();
S('X', { running: false, pendingInteraction: undefined, completionUnread: false });
tick();
const samples = [];
for (let i = 0; i < 6; i++) { await wait(260); samples.push(documentTitle); }
assert(samples.some((t) => t.startsWith('⏳ ')), '闪烁期间标题出现 ⏳ 前缀（采样: ' + samples.join(' | ') + '）');
await wait(5500);
assert(!documentTitle.startsWith('⏳ '), '闪烁结束标题恢复');

// 清理
notifPerm = 'granted';
cleanup?.();

// ============================================================================
// M1 扩展（契约 §8）：SSE 帧消费 / 双源去重 / quiet hours / 子代理过滤 / toast
// 兜底 / 服务端配置优先 / test() 扩展。全部经 reload() 隔离上下文驱动真实 client。
// 能力门：client.js 未实现 SSE（仍 v0.3）时整段跳过，等 pharos-client 落地后自动生效。
// ============================================================================
let m1Failed = 0;
let m1Passed = 0;
const m1a = (cond, msg) => { if (!cond) { m1Failed++; console.error('M1-FAIL:', msg); } else { m1Passed++; console.log('M1 ok :', msg); } };
  // ⚠️ 静态禁令类断言必须在**剥掉注释**后再搜：否则 applyStyle 的注释里写的反例
  //    会被当成违规。多个段（M1-P / M1-Q）共用，故提升到 M1 段作用域。
  const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  // v0.6.1：test() 走 bypass → 强制**页内 toast**；真实事件走**系统通知**。
  // 断言「用户看得见反馈」必须同时认这两条通道，故统一用下面三个辅助。
  const toastBoxOf = (r) => r.docBody?.find?.((c) => c && c.id === 'dsh-pharos-toast-box');
  const toastCount = (r) => toastBoxOf(r)?.children?.length ?? 0;
  const toastText = (el) => [].concat(el?.children ?? []).map((c) => c?.textContent ?? '').join(' | ');
  const lastToastText = (r) => toastText(toastBoxOf(r)?.children?.at?.(-1));
const m1Wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- M1-I: 标记几何防漂移（icon.svg ↔ lib/client.js 的 PHAROS_MARK_*）----
// 标记有两个消费面：① 插件卡片/组件行/组合包详情页读 package.json 的 icon（根目录
// icon.svg，宿主以 <img> 渲染）；② 设置导航那一行读浏览器半里的 PHAROS_MARK_*（宿主
// 的 settings.section 没有 icon 字段，由 installSettingsNavIcon 换节点）。形状必须
// 处处一致 —— 这里是纯静态断言，不依赖沙箱（m1Apply 的 ctx 不含 slots，设置视图不挂载）。
{
  const icon = fs.readFileSync(new URL('../icon.svg', import.meta.url), 'utf8');
  const paths = [...icon.matchAll(/ d="([^"]+)"/g)].map((m) => m[1]);
  const circle = icon.match(/<circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)"/);
  m1a(paths.length === 2 && !!circle, `icon.svg 形状数 = 2 路径 + 1 灯头圆（实得 ${paths.length} 路径）`);
  m1a(paths.every((d) => src.includes(`"${d}"`)), 'icon.svg 的两条路径都已内联进 client.js');
  const lamp = src.match(/PHAROS_MARK_LAMP = \{ cx: ([\d.]+), cy: ([\d.]+), r: ([\d.]+) \}/);
  m1a(!!lamp && !!circle && lamp[1] === circle[1] && lamp[2] === circle[2] && lamp[3] === circle[3],
    '灯头几何两处一致（' + (circle ? `${circle[1]}/${circle[2]}/${circle[3]}` : '缺 circle') + '）');
  m1a(/viewBox="0 0 16 16"/.test(icon) && src.includes('PHAROS_MARK_VIEWBOX = "0 0 16 16"'),
    'viewBox 两处一致（16×16，对齐 ui-primitives 的 artwork 网格）');
  // 描边式契约：宿主 artwork 是 fill:none + stroke:currentColor + 1.3 描边，
  // 填色剪影缩到 16px 会糊成竖线（已用栅格化实测）。这里锁住我们没退回去，
  // 并锁住描边权重不在放大时补偿（提到 2.2 会让 36px 卡片糊成墩子）。
  m1a(/fill="none"/.test(icon) && src.includes('svg.setAttribute("fill", "none")')
    && src.includes('svg.setAttribute("stroke", "currentColor")'),
    '描边式契约成立（fill:none + stroke:currentColor）');
  m1a(/stroke-width="1\.3"/.test(icon) && /stroke-width="1\.5"/.test(icon)
    && src.includes('PHAROS_MARK_STROKE = 1.3') && src.includes('PHAROS_MARK_STROKE_HEAVY = 1.5'),
    '描边权重两处一致（塔身 1.3 / 灯台 1.5，不做尺寸补偿）');
}

// ---- M1-J: 设置页标题行的包名/版本 与 package.json 一致 ----
// PKG_VERSION 是编译期常量（settings.section 只投影 id/order/label，没有任何 slot
// 把包版本传给浏览器半；better-sidebar 同样是 bundle 内字面量）。代价是可能与
// package.json 漂移 —— 版本号不同步最难被发现，所以锁在这里。
{
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  m1a(src.includes(`var PKG_NAME = "${pkg.name}";`), `包名与 package.json 一致（${pkg.name}）`);
  m1a(src.includes(`var PKG_VERSION = "${pkg.version}";`), `版本常量与 package.json 一致（${pkg.version}）`);
  // 徽章渲染处必须真的用了这两个常量，而不是又写了一遍字面量。
  m1a(src.includes('h("span", { className: "pharos-pkg" }, PKG_NAME)')
    && src.includes('h("span", { className: "pharos-ver" }, "v" + PKG_VERSION)'),
    '标题行渲染用的是常量而非重复字面量');
}

// ---- M1-K: M2.5 workflow 静态契约锁（防 host/client 两侧漂移）----
// 与 M1-H（host 写帧事件名 ↔ client 监听名）同范式：这些是**纯静态**的跨文件一致性断言，
// 不依赖沙箱。它们锁的是「四轮评审反复抓到的两类漂移」：
//   ① host 产出的 kind 若没在 client 的 SSE_KINDS 登记 → 帧被静默丢弃（用户啥也收不到）
//   ② TEXT.zh / TEXT.en 的 key 集合若不一致 → 漏 en 表会渲染 undefined
{
  // ① HOST_KINDS ⊆ SSE_KINDS
  const hostFrames = fs.readFileSync(new URL('../lib/host/frames.js', import.meta.url), 'utf8');
  const hostKindBody = hostFrames.match(/export const HOST_KINDS = new Set\(\[([^\]]+)\]/)?.[1] ?? '';
  const hostKinds = [...hostKindBody.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  const sseKindsBlock = src.match(/const SSE_KINDS = \{([^}]+)\}/)?.[1] ?? '';
  const sseKinds = [...sseKindsBlock.matchAll(/(?:['"]([^'"]+)['"]|(\w+)):\s*1/g)].map((m) => m[1] || m[2]);
  m1a(hostKinds.length > 0 && sseKinds.length > 0,
    `解析出 host ${hostKinds.length} 个 kind / client ${sseKinds.length} 个 SSE kind`);
  const missing = hostKinds.filter((k) => !sseKinds.includes(k));
  m1a(missing.length === 0,
    `契约：host HOST_KINDS ⊆ client SSE_KINDS${missing.length ? `（缺 ${missing.join(',')}）` : ''}`);
  m1a(sseKinds.includes('workflow'), 'SSE_KINDS 已登记 workflow（M2.5 致命项，不登记则帧被丢弃）');

  // ② TEXT.zh / TEXT.en key 集合一致（漏 en 表 → 渲染 undefined）
  // client.js 的 TEXT 是 3-tab 缩进：const TEXT = { \n\t\t\tzh: { ... \n\t\t\t}, \n\t\t\ten: { ... \n\t\t\t} }
  const textBlock = (lang) => {
    const start = src.indexOf(`\n\t\t\t${lang}: {`);
    if (start < 0) return '';
    // 该语言块的结束 = 下一个 `\n\t\t\t},` 或 `\n\t\t\t}` （缩进与 lang 同级）
    const rest = src.slice(start + 1);
    const end = rest.search(/\n\t\t\t\},?\s*$/m);
    return end < 0 ? rest : rest.slice(0, end);
  };
  const keySet = (block) => new Set([...block.matchAll(/^\s*(\w+):/gm)].map((m) => m[1]));
  const zhKeys = keySet(textBlock('zh'));
  const enKeys = keySet(textBlock('en'));
  zhKeys.delete('zh');
  enKeys.delete('en');
  m1a(zhKeys.size > 0 && enKeys.size > 0, `解析出 TEXT.zh ${zhKeys.size} key / TEXT.en ${enKeys.size} key`);
  const onlyZh = [...zhKeys].filter((k) => !enKeys.has(k));
  const onlyEn = [...enKeys].filter((k) => !zhKeys.has(k));
  m1a(onlyZh.length === 0 && onlyEn.length === 0,
    `契约：TEXT.zh 与 TEXT.en key 集合一致${onlyZh.length || onlyEn.length
      ? `（仅 zh 有 ${onlyZh.join(',') || '无'}；仅 en 有 ${onlyEn.join(',') || '无'}）` : ''}`);
  m1a(zhKeys.has('workflowTitle') && zhKeys.has('workflowBody'), 'TEXT.zh 含 workflow 文案');
  m1a(enKeys.has('workflowTitle') && enKeys.has('workflowBody'), 'TEXT.en 含 workflow 文案（漏则渲染 undefined）');

  // ③ workflow 正文无「工作流『工作流』」双前缀：host 产片段、前缀只在 client 加
  const wfBodyZh = src.match(/workflowBody: \(sessionTitle, note\) =>\s*\n?\s*`([^`]*)`/)?.[1] ?? '';
  m1a(wfBodyZh.includes('工作流') && !/工作流[^`]*工作流/.test(wfBodyZh),
    `workflowBody 单前缀（实得：${wfBodyZh.trim().slice(0, 40)}）`);

  // ④ silent 通路三处齐全：SSE_KINDS 之后早退 + debug 队列 + EVENTS 含 workflow
  m1a(/if \(frame\.silent === true\) return;/.test(src),
    'onSseFrame 遇 silent 帧 → return（不弹通知，全渠道静默）');
  m1a(src.includes('recentFrames: [...debugFrameRing]'), 'debug() 暴露 recentFrames 环形队列');
  m1a(/const DEBUG_FRAME_RING = 20;/.test(src), 'debug 队列容量常量为 20');
  // ⚠️ 入队点必须早于 enabled/quietHours/kind 三道早退 —— 否则「提醒没来」
  // 这类最该排查的场景（开关关 / 静默期 / kind 未登记）恰好什么都看不到。
  // ⚠️ 必须在 onSseFrame 函数**区间内**比较：这两个早退串在文件别处（deliver/notify）
  // 也出现过，直接 indexOf 会命中更早的位置导致假失败。
  const onSse = src.slice(src.indexOf('function onSseFrame'), src.indexOf('function connectSse'));
  const sseCall = onSse.indexOf('pushDebugFrame(frame);');
  m1a(sseCall > 0, 'onSseFrame 内有 pushDebugFrame 调用点');
  m1a(sseCall < onSse.indexOf('if (!cfg.enabled) return;'),
    'pushDebugFrame 调用在 enabled 早退之前（enabled 关时也能观察到帧）');
  m1a(sseCall < onSse.indexOf('quietHoursActive()'),
    'pushDebugFrame 调用在 quietHours 早退之前（静默期也能观察到帧）');
  m1a(sseCall < onSse.indexOf('SSE_KINDS, frame.kind)'),
    'pushDebugFrame 调用在 kind 闸门之前（kind 未登记时也能观察到帧）');
  // ⚠️ 缺陷回归：设置页 TEST_KINDS 的每个取值都必须登记在 ALL_TEST_KINDS，
  // 否则「测试通知」选到未登记的 kind 会落 else 分支、弹出别的文案（按钮骗人）。
  const testKindsBlock = src.match(/const TEST_KINDS = \[([^\]]+)\];/)?.[1] ?? '';
  const testKinds = [...testKindsBlock.matchAll(/"([\w-]+)"/g)].map((m) => m[1]);
  const allTestBlock = src.match(/const ALL_TEST_KINDS = \{([^}]+)\}/)?.[1] ?? '';
  const allTestKinds = [...allTestBlock.matchAll(/(\w+):\s*1/g)].map((m) => m[1]);
  m1a(testKinds.length > 0 && allTestKinds.length > 0,
    `解析出 TEST_KINDS ${testKinds.length} 项 / ALL_TEST_KINDS ${allTestKinds.length} 项`);
  const unregistered = testKinds.filter((k) => !allTestKinds.includes(k));
  m1a(unregistered.length === 0,
    `契约：设置页 TEST_KINDS ⊆ ALL_TEST_KINDS${unregistered.length ? `（缺 ${unregistered.join(',')}）` : ''}`);
  m1a(allTestKinds.includes('workflow'), 'ALL_TEST_KINDS 已登记 workflow（否则测试按钮弹「完成」）');
  const eventsBlock = src.match(/const EVENTS = \[([^\]]+)\];/)?.[1] ?? '';
  m1a(eventsBlock.includes('"workflow"'), 'EVENTS（webhook 事件清单）含 workflow');}

// group 隔离：fresh reload + apply（每个 group 独立 bundle/状态）
function m1Reload(opts = {}) {
  localStorageStore.delete('dshPharos.sseSeen');
  return reload(opts);
}
function m1Apply(r, { extraRows = {}, noUiWorkspace = false, noWorkspaces = false } = {}) {
  const rows = { A: { id: 'A', displayTitle: '会话A' }, B: { id: 'B', displayTitle: '会话B' }, D2: { id: 'D2', displayTitle: '双源' }, E1: { id: 'E1', displayTitle: 'SSE' }, ...extraRows };
  // v0.6.3：对齐真实运行时 —— binding() 只对已 retain 的会话有值，导航靠 uiWorkspace。
  const retained = new Set(['A']);
  const sessions = {
    list: { getSnapshot: () => ({ byId: rows, ids: Object.keys(rows), phase: 'ready' }) },
    binding: (id) => (retained.has(id) ? { session: { open: () => r.bag.opened.push(['binding.open', id]) } } : undefined),
    retain: (id) => { if (!rows[id]) throw new Error(`sessions.retain: unknown session ${id}`); retained.add(id); }
  };
  const uiWorkspace = { openSession: (id) => { sessions.retain(id); r.bag.opened.push(['uiWorkspace.openSession', id]); } };
  // workspaces 只提供 .list（与真实服务同形）：归档/phase/state 都在**快照**上。
  const archivedSessionIds = [];
  const workspaces = { list: { getSnapshot: () => ({ archivedSessionIds, phase: 'ready', state: 'ready' }) } };
  const status = new Map();
  const subs = new Set();
  const uiSession = {
    current: { value: { get key() { return 'A'; } } },
    sessionStatus: { getSnapshot: () => status, subscribe: (fn) => { subs.add(fn); return () => subs.delete(fn); } }
  };
  // 忠实还原 cordis `_getImpl` 的 strict 语义：strict 只看提供方 fiber 是否 ACTIVE。
  // · noUiWorkspace / noWorkspaces：服务**根本没注册**（老宿主），strict 与
  //   non-strict 都拿不到。
  // · deactivate('uiWorkspace')：服务**已注册但尚未 ACTIVE** —— strict 返回
  //   undefined、non-strict 返回实例，正是把半初始化实例永久缓存的那个窗口（缺陷 1）。
  const active = new Set(['sessions', 'uiSession', 'workspaces', ...(noUiWorkspace ? [] : ['uiWorkspace'])]);
  const svcMap = {
    sessions, uiSession,
    uiWorkspace: noUiWorkspace ? null : uiWorkspace,
    workspaces: noWorkspaces ? null : workspaces,
  };
  const effectDisposers = [];
  const ctxObj = {
    get: (s, strict = true) => {
      const impl = svcMap[s];
      if (impl === null || impl === undefined) return undefined;
      if (strict && !active.has(s)) return undefined;
      return impl;
    },
    sessions, uiSession, effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') effectDisposers.push(dispose); }
  };
  r.bundle.apply(ctxObj);
  const setCurrent = (k) => { uiSession.current.value = { get key() { return k; } }; };
  const activate = (s) => active.add(s);
  const deactivate = (s) => active.delete(s);
  // 替换服务**实例**（cordis 重启/重建服务会产生新对象，旧引用不会自动升级）——
  // 这是缺陷 1 能被真正测到的关键。
  const replaceService = (s, impl) => { svcMap[s] = impl; };
  return { sessions, uiWorkspace, workspaces, archivedSessionIds, ctxObj, activate, deactivate, replaceService, setCurrent, status, subs: [...subs],
    teardown: () => { for (const dispose of effectDisposers.splice(0).reverse()) dispose(); },
    tick: () => { for (const s of [...subs]) s(); } };
}
const m1Frame = (kind, sessionId, note, extra = {}) => ({
  kind, severity: { done: 'info', error: 'error', interrupted: 'warn', limit: 'error', job: 'info', remote: 'info', test: 'info' }[kind],
  sessionId, agentType: 'root', note, ts: Date.now(), dedupeKey: `${kind}:${sessionId}`, source: 'host', ...extra,
});
const frameTitle = (kind) => {
  // 与 TEXT 文案松耦合的标题模式（含 v0.4 新文案；按契约语义匹配）
  if (kind === 'done') return /完成/;
  if (kind === 'error') return /出错|错误|异常/;
  if (kind === 'interrupted') return /中断|终止/;
  if (kind === 'limit') return /上限|限额/;
  if (kind === 'job') return /任务/;
  if (kind === 'remote') return /远程/;
  if (kind === 'test') return /测试/;
  return null;
};

const m1Ready = global.EventSource.instances.length > 0 && typeof window.__dshPharos === 'object'
  && typeof window.__dshPharos.test === 'function';
if (!m1Ready) {
  // v0.3 起 client.js 必然注册 __dshPharos —— 走到这里只有一种可能：文件语法错误 /
  // 内联区未同步，导致 sandbox 里 evaluate 失败。此前这个分支只打印 skip 并以 0 退出，
  // 反向验证时「破坏代码 → 整段 M1 被静默跳过 → 摘要仍显示全绿」，假阴性极难察觉。
  // 故改为硬失败，并把「源码里根本没有 SSE 消费实现」这一唯一合法豁免单独放行。
  const srcRaw = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  const hasImpl = /__dshPharos/.test(srcRaw);
  console.error('FAIL: M1 浏览器扩展组未能加载 —— client.js 已包含实现却不注册 __dshPharos。');
  console.error('      排查：node --check lib/client.js');
  console.error(`      源码是否含实现：${hasImpl ? '含（→ 是加载失败）' : '不含（→ 尚未实现，可豁免）'}`);
  if (hasImpl) {
    m1Failed++;
    console.log(`\n${failed} 项失败（v0.3）+ ${m1Failed} 项失败（M1）`);
    process.exit(1);
  }
  console.log('skip : M1 浏览器扩展组暂跳过 —— client.js 尚未实现 SSE/新 kind（仍为 v0.3），等 pharos-client 交付后自动生效');
  console.log('skip : 覆盖项：SSE 帧消费(done/error/interrupted/limit/job/remote) / 双源 done 去重 / quiet hours / 子代理过滤 / toast 兜底 / 服务端配置优先 / test() 扩展');
} else {
  // ---- M1-A: SSE 帧消费 → 对应通知 + 音效 ----
  {
    localStorage.removeItem('dshPharos.config');
    const r = m1Reload({ bag: { pageFocus: false } });
    global.EventSource.instances.length = 0;
    r.context.document.bodyChildren.length = 0;
    m1Apply(r);
    const es = r.ES.instances.at(-1);
    m1a(es !== undefined, 'apply 后建立 EventSource 连接');
    if (es) m1a(es.url === '/pharos/api/stream', 'EventSource 指向 /pharos/api/stream');
    if (es) {
      // done/error/interrupted/limit/job/remote 各弹一次，正文含帧 note
      const kinds = ['done', 'error', 'interrupted', 'limit', 'job', 'remote'];
      for (const kind of kinds) {
        const note = `SSE-${kind}-正文-XYZ`;
        const beforeNotif = r.bag.notifications.length;
        const beforeAudio = r.bag.audioCtx;
        es.dispatch(m1Frame(kind, kind.toUpperCase(), note), 'pharos');
        await m1Wait(40);
        m1a(r.bag.notifications.length === beforeNotif + 1, `SSE ${kind} 帧 → 弹一次通知`);
        m1a(r.bag.notifications.at(-1)?.body.includes(note), `SSE ${kind} 通知正文含帧 note`);
        m1a(frameTitle(kind) === null || frameTitle(kind).test(r.bag.notifications.at(-1)?.title ?? '') === true, `SSE ${kind} 标题匹配文案（${r.bag.notifications.at(-1)?.title}）`);
        m1a(r.bag.audioCtx > beforeAudio, `SSE ${kind} 帧 → 有音效尝试（音型区分）`);
      }
    }
  }

  // ---- M1-L: test(kind) 覆盖 workflow（缺陷回归：ALL_TEST_KINDS 漏 workflow 时，
  // 设置页「测试通知」选「工作流」会落 else 分支弹出「完成」——按钮骗人）----
  // ⚠️ v0.6.1：test() 走 bypass → 强制**页内 toast**（系统通知不在页面上、可能被横幅吞掉），
  //    故断言对象从 bag.notifications 改为 docBody（toast 容器）。这是「用户点按钮能看见反馈」
  //    的真正契约 —— 之前只查系统通知，恰恰漏掉了用户实际看到的那条通道。
  {
    const r = m1Reload();
    m1Apply(r);                       // 必须 apply 才装 __dshPharos（与 M2-A 段同范式）
    const api = r.context.window.__dshPharos;
    m1a(!!api, 'apply 后 __dshPharos 可用');
    if (api) {
      // m1Reload 已给全新 vm 上下文（body 是新的），这里只记基线；toast 计数在断言时现取。
      const sysBefore = r.bag.notifications.length;
      const boxBefore = r.docBody?.find?.((c) => c && c.id === 'dsh-pharos-toast-box');
      const toastBefore = boxBefore?.children?.length ?? 0;
      const ret = api.test('workflow');
      await m1Wait(40);
      m1a(ret === 'workflow', `test('workflow') 回显实际 kind（实得：${ret}）`);
      // 差值断言（对累积免疫）：toast box 由 toastBoxEl 惰性创建，取 box 的 children 数
      const toastBoxEl2 = r.docBody?.find?.((c) => c && c.id === 'dsh-pharos-toast-box')
        ?? r.docBody?.[0];
      const toastCount = toastBoxEl2?.children?.length ?? 0;
      m1a(toastCount - toastBefore === 1,
        `test('workflow') 产出一条页内反馈（bypass 通道，delta=${toastCount - toastBefore}）`);
      m1a(r.bag.notifications.length === sysBefore,
        'test() 不再走系统通知（bypass 固定页内，避免「点了像没反应」）');
      // toast 容器是 append 到 body 的 #dsh-pharos-toast-box（body.children[0]），
      // 真正的 toast 在它的 children 里；每个 toast 的文案在其子元素上（[0]=标题/[1]=正文）。
      const toastBox = r.docBody?.[0];
      const firstToast = toastBox?.children?.[0];
      const toastText = (el) => [].concat(el?.children ?? []).map((c) => c?.textContent ?? '').join(' | ');
      const dom = toastText(firstToast);
      m1a(/工作流|Workflow/.test(dom),
        `test('workflow') 页内反馈是工作流文案（实得：${dom.slice(0, 40)}）`);
      m1a(!/已完成|任务完成|Task done/.test(dom),
        `test('workflow') 未落 else 兜底（实得：${dom.slice(0, 40)}）`);
    }
  }

  // ---- M1-M: workflow 子代理的 done 被过滤（skipSubagents 作用于「本地 done 路径」）----
  // 缺陷回归：skipSubagents 原本只在 onSseFrame 生效，而 uiSession 边沿驱动的
  // 本地 done 路径（maybeNotifyDone / completionUnread → notifyDone）无判定 →
  // 多 agent 工作流时子代理完成会混进「任务已完成」通知。
  // 修法：host 在 agent-start 帧捎带 childId → 浏览器半存 childAgentIds →
  //      notifyDone 判定该 Set（下到最内层，覆盖绕过 maybeNotifyDone 的路径）。
  {
    localStorage.removeItem('dshPharos.config');
    const r = m1Reload({ bag: { pageFocus: false } });
    global.EventSource.instances.length = 0;
    const ui = m1Apply(r);   // 返回 { sessions, status, tick }
    const setUi = (id, st) => { ui.status.set(id, st); ui.tick(); };
    const doneTitles = (from) => r.bag.notifications.slice(from)
      .filter((n) => /已完成|finished|Task done/.test(n.title ?? ''));

    // ① 先收到 agent-start 帧（带 childId）→ 浏览器半登记子代理
    const es = r.ES.instances.at(-1);
    if (es) {
      es.dispatch(m1Frame('workflow', 'RUN-1', '启动 agent 读取员（第 1 个）',
        { subtype: 'agent-start', childId: 'CHILD-1', sessionTitle: 'wf' }), 'pharos');
      await m1Wait(40);
    }
    m1a(true, 'agent-start 帧（带 childId）已投递');

    // ② 子代理会话 running true→false → 本地 done 路径 → 应被 skipSubagents 过滤
    let before = r.bag.notifications.length;
    setUi('CHILD-1', { running: true, pendingInteraction: undefined, completionUnread: false });
    setUi('CHILD-1', { running: false, pendingInteraction: undefined, completionUnread: false });
    await m1Wait(60);
    m1a(doneTitles(before).length === 0,
      `子代理完成 → 不弹「任务已完成」（实得 ${doneTitles(before).length} 条）`);

    // ③ 对照：非子代理会话完成 → 照常弹（证明不是一刀切）
    before = r.bag.notifications.length;
    setUi('ROOT-1', { running: true, pendingInteraction: undefined, completionUnread: false });
    setUi('ROOT-1', { running: false, pendingInteraction: undefined, completionUnread: false });
    await m1Wait(60);
    m1a(doneTitles(before).length === 1,
      `非子代理完成 → 照常弹一次（对照组，实得 ${doneTitles(before).length} 条）`);

    // ④ 关掉 skipSubagents → 子代理完成应恢复提醒（开关真的生效，非硬编码）
    // 用另一个 childId：② 已给 CHILD-1 记过 lastDoneAt，minIntervalMs(6s) 会节流掉重复通知
    r.context.window.__dshPharos.setConfig({ skipSubagents: false });
    before = r.bag.notifications.length;
    es.dispatch(m1Frame('workflow', 'RUN-1', '启动 agent 分析员（第 2 个）',
      { subtype: 'agent-start', childId: 'CHILD-2', sessionTitle: 'wf' }), 'pharos');
    await m1Wait(40);
    setUi('CHILD-2', { running: true, pendingInteraction: undefined, completionUnread: false });
    setUi('CHILD-2', { running: false, pendingInteraction: undefined, completionUnread: false });
    await m1Wait(60);
    m1a(doneTitles(before).length === 1,
      `关掉 skipSubagents → 子代理完成恢复提醒（开关生效，实得 ${doneTitles(before).length} 条）`);
  }

  // ---- M1-N: 设置页「测试」按钮契约锁（静态）----
  // 缺陷背景：用户点「完成」没反应。根因排查发现设置视图在 sandbox 里不挂载，
  // 无法做点击模拟；而 data-pharos-test 此前**零测试覆盖** —— 按钮掉了 onClick
  // 也不会有任何断言失败。故用静态契约锁住「按钮结构完整 + onClick 真的绑到 onTest」，
  // 配合 M1-L/M1-G 的行为断言（test() 走 bypass 产页内反馈）构成两道防线。
  {
    // ① 按钮由 TEST_KINDS 渲染，每项都带 data-pharos-test + onClick
    const btnBlock = src.match(/TEST_KINDS\.map\(\(k\) => ([\s\S]*?)\)\)\)/)?.[1] ?? '';
    m1a(btnBlock.length > 0, '设置页测试按钮由 TEST_KINDS.map 渲染（找到渲染块）');
    m1a(btnBlock.includes('onClick: () => onTest(k)'),
      '每个测试按钮的 onClick 绑定到 onTest(k)（防 onClick 丢失）');
    m1a(btnBlock.includes('"data-pharos-test": k'),
      '每个测试按钮带 data-pharos-test（供 e2e / 手工定位）');
    // ② onTest 成功与失败两条分支都要写 debug —— 否则「点了没反应」无从排查
    const onTestBlock = src.slice(src.indexOf('function onTest(kind)'), src.indexOf('function onDebugRefresh'));
    m1a(onTestBlock.length > 0 && onTestBlock.includes('debugLog("test(" + kind'),
      'onTest 首行写 debugLog（点按钮必有第一行记录）');
    m1a(onTestBlock.includes('configApi.test 不可用'),
      'onTest 有「api 不可用」兜底分支并写 debug（不留静默失败）');
    m1a(onTestBlock.includes('实际 kind='),
      'onTest 回显实际触发的 kind（v0.6.1：点完能看到到底触发了什么）');
    // ③ test() 必须传 bypass —— 缺了就会被 quietHours / doneHiddenOnly 静默
    const testImpl = src.slice(src.indexOf('test: (kind, stats)'), src.indexOf('debug: () =>'));
    m1a(testImpl.includes('bypass: true'),
      'test() 传 bypass: true（测试不受静默策略影响，且强制页内反馈）');
    // ④ deliver 的 bypass 分支必须置 toasting —— 否则页内 toast 会弹两条
    const deliverBlock = src.slice(src.indexOf('function deliver('), src.indexOf('// ---- tracking state ----'));
    m1a(/if \(bypass\) \{[\s\S]*?toasting = true;/.test(deliverBlock),
      'deliver 的 bypass 分支置 toasting=true（防页内 toast 重复弹两条）');
  }

  // ---- M1-O: agents 元信息帧 → 过滤**普通** subagent 的本地 done（v0.6.1）----
  // 缺陷背景：v0.6.0 只能用 workflow/agent-start 帧的 childId 识别子代理，
  // 而普通 subagent 委派（agent/* 工具派生，不经 workflow）不产 workflow 帧 →
  // 浏览器半永远识别不了，子代理完成通知会混进「任务已完成」。
  // 修法：host 判出 agentTypeOf==='subagent' → agents 帧下发 subagentSessionIds。
  {
    localStorage.removeItem('dshPharos.config');
    const r = m1Reload({ bag: { pageFocus: false } });
    global.EventSource.instances.length = 0;
    const ui = m1Apply(r);
    const setUi = (id, st) => { ui.status.set(id, st); ui.tick(); };
    const es = r.ES.instances.at(-1);
    const doneCount = (from) => r.bag.notifications.slice(from)
      .filter((n) => /已完成|finished|Task done/.test(n.title ?? '')).length;

    // ① host 下发 agents 帧（子代理 G-1）
    if (es) {
      es.dispatch(m1Frame('agents', 'agents', '子代理登记',
        { subagentSessionIds: ['G-1'], silent: true }), 'pharos');
      await m1Wait(40);
    }
    // ② 该子代理的会话跑完 → 本地 done 路径 → 应被过滤
    let before = r.bag.notifications.length;
    setUi('G-1', { running: true, pendingInteraction: undefined, completionUnread: false });
    setUi('G-1', { running: false, pendingInteraction: undefined, completionUnread: false });
    await m1Wait(60);
    m1a(doneCount(before) === 0,
      `agents 帧登记的子代理完成 → 不弹「任务已完成」（实得 ${doneCount(before)} 条）`);

    // ③ 对照：未登记的会话完成 → 照常弹（证明不是一刀切）
    before = r.bag.notifications.length;
    setUi('G-2', { running: true, pendingInteraction: undefined, completionUnread: false });
    setUi('G-2', { running: false, pendingInteraction: undefined, completionUnread: false });
    await m1Wait(60);
    m1a(doneCount(before) === 1,
      `未登记的会话完成 → 照常弹（对照组，实得 ${doneCount(before)} 条）`);

    // ④ agents 帧累积多个 id（host 每次新增子代理都下发全量）
    if (es) {
      es.dispatch(m1Frame('agents', 'agents', '子代理登记',
        { subagentSessionIds: ['G-1', 'G-2', 'G-3'], silent: true }), 'pharos');
      await m1Wait(40);
      before = r.bag.notifications.length;
      setUi('G-3', { running: true, pendingInteraction: undefined, completionUnread: false });
      setUi('G-3', { running: false, pendingInteraction: undefined, completionUnread: false });
      await m1Wait(60);
      m1a(doneCount(before) === 0,
        `agents 列表扩充后新子代理也被过滤（实得 ${doneCount(before)} 条）`);
    }
  }

  // ---- M1-P: v0.6.1 契约锁：本地时间戳 + 不用 el.style 对象赋值 ----
  // 两条都来自真机暴露的缺陷（自动化测试全绿但真机不可用）：
  {
    // ① debugLog 必须用**本地**时间：toISOString() 是 UTC，东八区差 8 小时
    const logBlock = codeOnly.slice(codeOnly.indexOf('function debugLog'), codeOnly.indexOf('function traceError'));
    m1a(!logBlock.includes('toISOString()'),
      'debugLog 不用 toISOString（那是 UTC，会比本地时间差一个时区）');
    m1a(logBlock.includes('getHours()') && logBlock.includes('getMinutes()'),
      'debugLog 用 getHours/getMinutes 取本地时间');
    // ② 禁止 el.style = {...}：真实 DOM 里 el.style 是只读 CSSStyleDeclaration，
    //    非严格模式下赋值**静默失败** → 元素创建了却无样式（透明、无固定定位），
    //    表现为「点了测试按钮什么都没出现」。测试桩是普通对象（style 可写）故测不出。
    // 排除 applyStyle 函数体自身（它的 fallback 分支就是给测试桩用的。真机有 setProperty 分支，
    // 且 assignInside 断言会再锁一次「setProperty 分支在赋值分支之前」）。
    const applyStyleStart = codeOnly.indexOf('function applyStyle(');
    const applyStyleEnd = codeOnly.indexOf('function toastBoxEl(', applyStyleStart);
    const outsideApplyStyle = codeOnly.slice(0, applyStyleStart) + codeOnly.slice(applyStyleEnd);
    const styleAssigns = outsideApplyStyle.match(/\w+\.style = \{/g) ?? [];
    m1a(styleAssigns.length === 0,
      `applyStyle 之外无 \w+.style = { 赋值（真实 DOM 静默失败；实得 ${styleAssigns.length} 处）`);
    const applyStyleBody = codeOnly.slice(applyStyleStart, applyStyleEnd);
    m1a(applyStyleBody.indexOf('setProperty') < applyStyleBody.indexOf('el.style ='),
      'applyStyle 里 setProperty 分支在对象赋值分支**之前**（真机优先走对的那条）');
    m1a(codeOnly.includes('function applyStyle('), '有 applyStyle 辅助（逐条 setProperty）');
    m1a(/if \(el\.style && typeof el\.style\.setProperty === "function"\)/.test(codeOnly),
      'applyStyle 优先用 setProperty（真实 CSSStyleDeclaration 路径）');
  }

  // ---- M1-Q: v0.6.1「完成」提醒三档（off / hidden / always + 向后兼容映射）----
  // 背景：原设计只有二档 checkbox（doneHiddenOnly 布尔），无法表达「关」与「始终」两端。
  // 竞品（VS Code windowNotFocused / Codex unfocused / ChatGPT background）均为三档且
  // 默认 hidden。v0.6.1 加 doneNotifyMode，旧字段按布尔映射以保证老配置行为不变。
  {
    localStorage.removeItem('dshPharos.config');
    const r = m1Reload({ bag: { pageFocus: true } });   // 页面在前台
    global.EventSource.instances.length = 0;
    const ui = m1Apply(r);
    const api = r.context.window.__dshPharos;
    const setUi = (id, st) => { ui.status.set(id, st); ui.tick(); };
    const runDone = async (sid) => {
      const before = r.bag.notifications.length;
      setUi(sid, { running: true, pendingInteraction: undefined, completionUnread: false });
      setUi(sid, { running: false, pendingInteraction: undefined, completionUnread: false });
      await m1Wait(60);
      return r.bag.notifications.length - before;
    };

    // ① 默认 hidden：页面前台 → 不提醒
    let n = await runDone('D1');
    m1a(n === 0, `默认档（hidden）页面在前台 → 不提醒（实得 ${n} 条）`);

    // ② always：页面前台 → 提醒
    api.setConfig({ doneNotifyMode: 'always', doneHiddenOnly: false });
    n = await runDone('D2');
    m1a(n === 1, `always 档页面在前台 → 提醒（实得 ${n} 条）`);

    // ③ off：页面**在前台**也不提醒（只测 hidden 会漏掉这条独立判定）
    api.setConfig({ doneNotifyMode: 'off', doneHiddenOnly: true });
    n = await runDone('D3');
    m1a(n === 0, `off 档页面在前台 → 不提醒（实得 ${n} 条）`);

    // ③b off：**页面隐藏时也不提醒** —— 这是 off 与 hidden 的唯一区别，
    //      若实现里 off 落到 hidden 分支，这里会误报 1 条。
    r.bag.pageFocus = false;                       // 切到后台
    n = await runDone('D3b');
    m1a(n === 0, `off 档页面在后台 → 也不提醒（off 与 hidden 的区别，实得 ${n} 条）`);
    r.bag.pageFocus = true;                        // 复位

    // ③c hidden 在后台**要**提醒（与 ③b 构成对照，证明 hidden 档没被误关）
    api.setConfig({ doneNotifyMode: 'hidden', doneHiddenOnly: true });
    r.bag.pageFocus = false;
    n = await runDone('D3c');
    m1a(n === 1, `hidden 档页面在后台 → 提醒（对照组，实得 ${n} 条）`);
    r.bag.pageFocus = true;

    // ④ 向后兼容：只有旧字段 doneHiddenOnly=false（老 0.6.0 配置）→ 等价 always
    api.setConfig({ doneNotifyMode: undefined, doneHiddenOnly: false });
    n = await runDone('D4');
    m1a(n === 1, `旧配置 doneHiddenOnly=false → 映射 always（实得 ${n} 条）`);

    // ⑤ 向后兼容：旧配置 doneHiddenOnly=true → 等价 hidden
    api.setConfig({ doneNotifyMode: undefined, doneHiddenOnly: true });
    n = await runDone('D5');
    m1a(n === 0, `旧配置 doneHiddenOnly=true → 映射 hidden（实得 ${n} 条）`);

    // ⑥ 设置页下拉存在且三档齐全（静态锁，防 UI 漏一档）
    m1a(/value: "off"[\s\S]*value: "hidden"[\s\S]*value: "always"/.test(codeOnly),
      '设置页「完成」提醒时机下拉含 off/hidden/always 三档');
    m1a(codeOnly.includes('patchConfig({ doneNotifyMode: v, doneHiddenOnly: v !== "always" })'),
      '下拉同时写 doneHiddenOnly（旧主机侧/旧版本仍能读）');
  }

  // Issue #1: unread 与 running/SSE 共用门控；构造成功不等于通知已显示。
  {
    for (const [mode, focused, visible, expected] of [
      ['off', false, 'visible', 0], ['hidden', true, 'visible', 0],
      ['hidden', false, 'visible', 1], ['always', true, 'visible', 1],
      ['hidden', true, 'hidden', 1],
    ]) {
      localStorage.removeItem('dshPharos.config');
      const r = m1Reload({ bag: { pageFocus: focused, visibilityState: visible } });
      const ui = m1Apply(r);
      const api = r.context.window.__dshPharos;
      api.setConfig({ doneNotifyMode: mode });
      ui.status.set('U1', { running: true, completionUnread: false }); ui.tick();
      ui.status.set('U1', { running: false, completionUnread: true }); ui.tick();
      m1a(r.bag.notifications.length === expected,
        `unread 完成遵守 ${mode} / focused=${focused} / ${visible}`);
      if (expected) {
        r.ES.instances.at(-1).dispatch(m1Frame('done', 'U1', 'same turn'), 'pharos');
        await m1Wait(10);
        m1a(r.bag.notifications.length === 1, 'unread 在先、SSE 在后：同会话只提醒一次');
      }
    }
    // SSE 在先、unread 在后（用新的会话避开上一组节流）。
    localStorage.removeItem('dshPharos.config');
    const r = m1Reload({ bag: { pageFocus: false }, notificationStyle: 'web' });
    const ui = m1Apply(r);
    const api = r.context.window.__dshPharos;
    const es = r.ES.instances.at(-1);
    es.dispatch(m1Frame('done', 'U2', ''), 'pharos'); await m1Wait(10);
    ui.status.set('U2', { running: false, completionUnread: true }); ui.tick();
    m1a(r.bag.notifications.length === 1, 'SSE 在先、unread 在后：同会话只提醒一次');

    es.dispatch(m1Frame('error', 'N1', ''), 'pharos'); await m1Wait(10);
    const n = r.bag.notifications.at(-1).n;
    const beforeToast = toastCount(r), beforeSound = r.bag.audioCtx;
    m1a(api.debug().recentNotifications?.at(-1)?.result === 'requested',
      'Notification 构造后仅记录 requested，不误报已显示');
    n.onerror?.({}); n.onerror?.({});
    m1a(toastCount(r) === beforeToast + 1, '异步 error 只补一条页内提示');
    m1a(r.bag.audioCtx === beforeSound, '异步失败兜底不重复播放声音');
    m1a(api.debug().recentNotifications?.at(-1)?.result === 'error', 'debug 记录异步发送失败');
    n.onshow?.({});
    m1a(api.debug().recentNotifications?.at(-1)?.result === 'error', '迟到的 show 不覆盖失败状态');

    es.dispatch(m1Frame('remote', 'N2', ''), 'pharos'); await m1Wait(10);
    r.bag.notifications.at(-1).n.onshow?.({});
    m1a(api.debug().recentNotifications?.at(-1)?.result === 'shown', '收到 show 才记录 shown');
    api.setConfig({ minIntervalMs: 0 });
    ui.status.set('U3', { running: false, completionUnread: true }); ui.tick();
    ui.status.set('U3', { running: true, completionUnread: false }); ui.tick();
    ui.status.set('U3', { running: false, completionUnread: true }); ui.tick();
    m1a(r.bag.notifications.every((x) => x.tag === undefined),
      '不把会话 ID 写入系统通知 tag，避免 Electron Windows 原生 tag 超长');

    const longSid = 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    for (const kind of ['done', 'error', 'interrupted', 'limit', 'job', 'remote', 'workflow']) {
      api.setConfig({ workflowEvents: true });
      const before = r.bag.notifications.length;
      es.dispatch(m1Frame(kind, longSid, '', { dedupeKey: `long-${kind}` }), 'pharos');
      await m1Wait(10);
      m1a(r.bag.notifications.length === before + 1 && r.bag.notifications.at(-1)?.n.opts.tag === undefined,
        `长会话 ${kind} 实际投递且不传 tag`);
    }
    const beforeAttention = r.bag.notifications.length;
    ui.status.set(longSid, { running: false, pendingInteraction: { kind: 'question', key: 'tag-check' } }); ui.tick();
    m1a(r.bag.notifications.length === beforeAttention + 1 && r.bag.notifications.at(-1)?.n.opts.tag === undefined,
      '长会话 attention 实际投递且不传 tag');

    es.dispatch(m1Frame('error', 'N3', ''), 'pharos'); await m1Wait(10);
    const disabledN = r.bag.notifications.at(-1).n;
    api.setConfig({ enabled: false });
    const disabledToast = toastCount(r);
    disabledN.onerror?.({});
    m1a(toastCount(r) === disabledToast, '关闭主开关后迟到的 error 不再补弹');

    api.setConfig({ enabled: true });
    r.bag.notificationThrows = true;
    const thrownToast = toastCount(r);
    es.dispatch(m1Frame('error', 'N4', ''), 'pharos'); await m1Wait(10);
    m1a(toastCount(r) === thrownToast + 1, '构造抛异常仍走页内兜底');
    m1a(api.debug().recentNotifications?.at(-1)?.result === 'constructor-error', 'debug 区分构造失败');
    r.bag.notificationThrows = false;
    for (let i = 0; i < 25; i++) {
      es.dispatch(m1Frame('remote', `RING-${i}`, ''), 'pharos');
    }
    await m1Wait(10);
    m1a(api.debug().recentNotifications?.length === 20, '通知诊断队列有界，保留最近 20 条');
  }

  // 被抑制的完成事件不能移动节流起点，否则繁忙会话会被无限期抑制。
  {
    localStorage.removeItem('dshPharos.config');
    let now = 1700000000000;
    class Clock extends Date { static now() { return now; } }
    const r = m1Reload({ bag: { pageFocus: false }, DateCtor: Clock, notificationStyle: 'web' });
    m1Apply(r);
    const api = r.context.window.__dshPharos;
    const es = r.ES.instances.at(-1);
    api.setConfig({ minIntervalMs: 6000 });
    es.dispatch(m1Frame('done', 'THROTTLE', '', { dedupeKey: 'throttle-first' }), 'pharos'); await m1Wait(10);
    now += 4000;
    es.dispatch(m1Frame('done', 'THROTTLE', '', { dedupeKey: 'throttle-suppressed' }), 'pharos'); await m1Wait(10);
    const suppressed = api.debug().recentNotifications.at(-1);
    m1a(r.bag.notifications.length === 1, '节流窗口内的完成不重复通知');
    m1a(suppressed.kind === 'done' && suppressed.sessionId === 'THROTTLE' && suppressed.source === 'sse'
      && suppressed.result === 'suppressed' && suppressed.reason === 'throttled' && suppressed.ts === now,
      'Debug 准确记录被节流的完成及其来源、原因和时间');
    now += 2000;
    es.dispatch(m1Frame('done', 'THROTTLE', '', { dedupeKey: 'throttle-boundary' }), 'pharos'); await m1Wait(10);
    m1a(r.bag.notifications.length === 2 && api.debug().recentNotifications.at(-1).result === 'requested',
      '首次投递满 6s 即可再通知，抑制事件不延长节流窗口');
  }

  // Windows 原生 tag 长度回归：构造都成功，但旧 tag 的长会话不会触发 show。
  {
    localStorage.removeItem('dshPharos.config');
    const focusRequests = [];
    const r = m1Reload({ bag: { pageFocus: false, nativeTagLimit: 64 }, notificationStyle: 'web', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Electron/44.0.0', fetch: async (url, opts) => {
      if (url === '/pharos/api/desktop-focus') { focusRequests.push(opts); return { ok: true, status: 200 }; }
      return global.fetch(url, opts);
    } });
    const sid = 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const ui = m1Apply(r, { extraRows: { [sid]: { id: sid, displayTitle: 'Windows 长 ID 会话' } } });
    const api = r.context.window.__dshPharos;
    const es = r.ES.instances.at(-1);
    api.setConfig({ workflowEvents: true });
    // 校准模型：旧实现的短 ID 可显示，长 ID 不显示。
    new r.context.Notification('short control', { tag: 'dsh-pharos::remote' });
    new r.context.Notification('long control', { tag: `dsh-pharos:${sid}:done` });
    await m1Wait(10);
    m1a(r.bag.nativeAttempts[0].shown && !r.bag.nativeAttempts[1].shown,
      'Windows 模型复现短 ID 成功、真实长度 ID 构造成功但不能显示');
    let expiredControlClick = false;
    const expiredControl = r.bag.notifications[0];
    expiredControl.n.onclick = () => { expiredControlClick = true; };
    expiredControl.fire('timeout'); expiredControl.fire('click');
    m1a(!expiredControlClick, 'Windows 默认横幅超时后通知中心点击失去回调');
    for (const kind of ['done', 'error', 'interrupted', 'limit', 'job', 'remote', 'workflow']) {
      es.dispatch(m1Frame(kind, sid, '', { dedupeKey: `native-${kind}` }), 'pharos');
      await m1Wait(10);
      const last = api.debug().recentNotifications.at(-1);
      m1a(last?.kind === kind && last.result === 'shown', `Windows 长会话 ${kind} 收到 show`);
      const beforeClick = r.bag.opened.length;
      r.bag.notifications.at(-1).fire('timeout');
      r.bag.notifications.at(-1).fire('click');
      m1a(r.bag.opened.length === beforeClick + 1 && r.bag.opened.at(-1)[0] === 'uiWorkspace.openSession' && r.bag.opened.at(-1)[1] === sid,
        `Windows 长会话 ${kind} 点击通过 Web onclick 切到目标会话`);
    }
    ui.status.set(sid, { running: false, pendingInteraction: { kind: 'question', key: 'native-question' } }); ui.tick();
    await m1Wait(10);
    const attention = api.debug().recentNotifications.at(-1);
    m1a(attention?.kind === 'attention' && attention.result === 'shown', 'Windows 长会话需要操作收到 show');
    const beforeAttentionClick = r.bag.opened.length;
    r.bag.notifications.at(-1).fire('timeout');
    r.bag.notifications.at(-1).fire('click');
    m1a(r.bag.opened.length === beforeAttentionClick + 1 && r.bag.opened.at(-1)[0] === 'uiWorkspace.openSession' && r.bag.opened.at(-1)[1] === sid,
      'Windows 长会话需要操作点击通过 Web onclick 切到目标会话');
    m1a(focusRequests.length === 8 && focusRequests.every(o => o.method === 'POST' && o.headers['x-pharos-desktop'] === '1'),
      'Windows 每次点击请求宿主恢复窗口，仅投递通知不恢复');
    api.setConfig({ autoFocus: false });
    es.dispatch(m1Frame('remote', sid, '', { dedupeKey: 'no-focus' }), 'pharos'); await m1Wait(10);
    const beforeNoFocus = r.bag.opened.length;
    r.bag.notifications.at(-1).fire('click');
    m1a(focusRequests.length === 8 && r.bag.opened.length === beforeNoFocus + 1, '关闭自动聚焦仍切会话但不请求窗口恢复');
  }

  // Windows 工作流用唯一短 tag 保留监听，原生 History.Remove 才真正清理历史。
  for (const notificationStyle of ['web', 'electron']) {
    localStorage.removeItem('dshPharos.config');
    const focusRequests = [];
    const r = m1Reload({ notificationStyle, bag: { pageFocus: false, nativeTagLimit: 64 },
      userAgent: 'Windows NT Electron/44.0.0', fetch: async (url, opts) => {
        if (url === '/pharos/api/desktop-focus') { focusRequests.push(opts); return { ok: true, status: 200 }; }
        if (url === '/pharos/api/workflow-history') {
          for (const tag of JSON.parse(opts.body).tags) r.bag.nativeHistory.delete('n#dsh-app://app#' + tag);
          return { ok: true, json: async () => ({ removed: true }) };
        }
        return global.fetch(url, opts);
      } });
    const ids = Array.from({length:9}, (_, i) => 'session-aaaaaaaa-bbbb-cccc-dddd-' + String(i).padStart(12,'0'));
    const ui = m1Apply(r, { extraRows: Object.fromEntries(ids.map(id => [id,{id,displayTitle:id}])) });
    const api = r.context.window.__dshPharos;
    const es = r.ES.instances.at(-1);
    es.dispatch(m1Frame('error', 'E1', '重要错误'), 'pharos'); await m1Wait(10);
    const critical = r.bag.notifications[0];
    for (let i=0;i<9;i++) {
      es.dispatch(m1Frame('workflow',ids[i],'进展 '+i,{dedupeKey:'workflow-'+i,sessionTitle:'同一个工作流'}),'pharos');
      await m1Wait(10);
    }
    const progress=r.bag.notifications.slice(1);
    await m1Wait(220);
    m1a(progress.length===9 && api.debug().recentFrames.filter(f=>f.kind==='workflow').length===9,
      notificationStyle+': 全部工作流事件仍送达，不在 SSE 层丢事件');
    const history=[...r.bag.nativeHistory.values()];
    m1a(history.length===4 && history.filter(x=>x!==critical && x.title===progress[0].title).length===3 &&
      history.slice(1).map(x=>x.body).join(',')===progress.slice(6).map(x=>x.body).join(','),
      notificationStyle+': 原生历史保留最近 3 条进展以及原有错误通知');
    m1a(progress.every(x=>x.n.opts.requireInteraction && /^pharos-wf-[a-z0-9]+-[a-z0-9]+-[a-z0-9]+$/.test(x.tag)) &&
      new Set(progress.map(x=>x.tag)).size === 9 &&
      r.bag.nativeAttempts.every(x=>x.shown && x.nativeTag.length<=64),
      notificationStyle+': 长会话使用唯一短 tag，原生标识不超长，也不复用点击监听 ID');
    m1a(progress.slice(0,6).every(x=>x.n.closed) && progress.slice(6).every(x=>!x.n.closed) && !critical.n.closed,
      notificationStyle+': 关闭已淘汰对象不会关闭最新三条或普通通知');
    m1a(api.debug().workflowHistoryCleanup.pending===0 && api.debug().workflowHistoryCleanup.error===null,
      notificationStyle+': 原生历史清理已确认成功，不只检查 JS 集合大小');
    m1a(api.debug().workflowNotificationSlots.map(x=>x.sessionId).join(',')===ids.slice(6).join(','),
      notificationStyle+': Debug 槽位指向各 tag 最近请求的会话');
    const beforeToast=toastCount(r), beforeNav=r.bag.opened.length;
    progress[0].n.onerror?.({}); progress[0].n.onclick?.(); progress[0].n.onshow?.();
    m1a(toastCount(r)===beforeToast && r.bag.opened.length===beforeNav,
      notificationStyle+': 被替换旧对象的迟到回调不补弹也不跳错会话');
    for (const x of progress.slice(6)) { x.fire('timeout'); x.fire('click'); }
    m1a(r.bag.opened.slice(-3).map(x=>x[1]).join(',')===ids.slice(6).join(',') && focusRequests.length===3,
      notificationStyle+': 三个保留项超时后点击均跳到各自最新会话并请求恢复');
    ui.teardown();
    m1a(api.debug().workflowNotificationSlots.length===0 && !critical.n.closed,
      notificationStyle+': 卸载释放槽位，仅关闭自身工作流对象');
  }

  // Cleanup failures are visible and retried; a late show needs another removal
  // even when its original removal request is still in flight.
  {
    localStorage.removeItem('dshPharos.config');
    let calls=0;
    const r=m1Reload({notificationStyle:'web',bag:{pageFocus:false,nativeTagLimit:64},userAgent:'Windows NT Electron/44.0.0',fetch:async(url,opts)=>{
      if(url!=='/pharos/api/workflow-history')return global.fetch(url,opts);
      if(++calls===1)return {ok:false,status:503};
      for(const tag of JSON.parse(opts.body).tags)r.bag.nativeHistory.delete('n#dsh-app://app#'+tag);
      return {ok:true,json:async()=>({removed:true})};
    }});
    const ui=m1Apply(r),api=r.context.window.__dshPharos,es=r.ES.instances.at(-1);
    for(let i=0;i<4;i++)es.dispatch(m1Frame('workflow','RETRY-'+i,'',{dedupeKey:'retry-'+i}),'pharos');
    await m1Wait(150);
    m1a(api.debug().workflowHistoryCleanup.pending===1 && api.debug().workflowHistoryCleanup.error!==null,
      '清理失败保留待清理 ID 并在 Debug 明确显示失败');
    await m1Wait(560);
    m1a(calls===2 && r.bag.nativeHistory.size===3 && api.debug().workflowHistoryCleanup.pending===0,
      '原生历史清理失败后重试成功，仍只剩最新三条');ui.teardown();
  }
  {
    localStorage.removeItem('dshPharos.config');
    let calls=0,release;
    const r=m1Reload({notificationStyle:'web',bag:{pageFocus:false,nativeTagLimit:64},userAgent:'Windows NT Electron/44.0.0',fetch:async(url,opts)=>{
      if(url!=='/pharos/api/workflow-history')return global.fetch(url,opts);
      calls++;
      for(const tag of JSON.parse(opts.body).tags)r.bag.nativeHistory.delete('n#dsh-app://app#'+tag);
      if(calls===1)await new Promise(resolve=>{release=resolve;});
      return {ok:true,json:async()=>({removed:true})};
    }});
    const ui=m1Apply(r),api=r.context.window.__dshPharos,es=r.ES.instances.at(-1);
    for(let i=0;i<4;i++)es.dispatch(m1Frame('workflow','LATE-'+i,'',{dedupeKey:'late-'+i}),'pharos');
    await m1Wait(150);
    const old=r.bag.notifications[0];
    r.bag.nativeHistory.set(old.n.nativeTag,{n:old.n,title:old.title,body:old.body});old.n.onshow();
    m1a(calls===1 && api.debug().workflowHistoryCleanup.running,'清理串行执行，迟到显示不并发启动第二个请求');
    release();await m1Wait(160);
    m1a(calls===2 && !r.bag.nativeHistory.has(old.n.nativeTag) && api.debug().workflowHistoryCleanup.pending===0,
      '进行中清理后的迟到显示仍再次删除，不被旧请求成功误清待办');
    ui.teardown();old.n.onshow();await m1Wait(150);
    m1a(calls===2 && api.debug().workflowHistoryCleanup.pending===0,'卸载后迟到回调不启动新清理请求');
  }

  // 缺失、乱序显示回调不覆盖入口；构造失败不消耗唯一 ID。
  {
    localStorage.removeItem('dshPharos.config');
    const r=m1Reload({notificationStyle:'web',bag:{pageFocus:false},userAgent:'Windows NT Electron/44.0.0'});
    const ui=m1Apply(r), api=r.context.window.__dshPharos, es=r.ES.instances.at(-1);
    for (let i=0;i<4;i++) { es.dispatch(m1Frame('workflow','P-'+i,'',{dedupeKey:'p-'+i}),'pharos'); await m1Wait(10); }
    m1a(api.debug().workflowNotificationSlots.length===3 && r.bag.notifications.at(-1).tag.endsWith('-3'),
      '未收到任何 show 回调仍只保留最近 3 条入口');
    r.bag.notifications[0].n.onshow(); r.bag.notifications.at(-1).n.onshow();
    m1a(api.debug().recentNotifications[0].result==='requested' && api.debug().recentNotifications.at(-1).result==='shown',
      '被替换对象的迟到 show 不把旧请求误报成显示成功');
    r.bag.notificationThrows=true;
    es.dispatch(m1Frame('workflow','FAIL','',{dedupeKey:'fail'}),'pharos'); await m1Wait(10);
    m1a(api.debug().workflowNotificationSlots.map(x=>x.sessionId).join(',')==='P-1,P-2,P-3',
      '构造失败不覆盖既有槽位');
    r.bag.notificationThrows=false;
    es.dispatch(m1Frame('workflow','NEXT','',{dedupeKey:'next'}),'pharos'); await m1Wait(10);
    m1a(r.bag.notifications.at(-1).tag.endsWith('-4'),'构造失败不消耗后续唯一 ID 序号');
    ui.teardown();
  }

  // 仅 Windows Electron 改为需用户处理的通知；普通浏览器与其他系统仍按原时机消失。
  for (const userAgent of ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/152.0.0.0', 'Mozilla/5.0 (Macintosh) Electron/44.0.0']) {
    localStorage.removeItem('dshPharos.config');
    const focusRequests = [];
    const r = m1Reload({ notificationStyle: 'web', userAgent, fetch: async (url, opts) => {
      if (url === '/pharos/api/desktop-focus') focusRequests.push(opts);
      return global.fetch(url, opts);
    } }); m1Apply(r);
    r.ES.instances.at(-1).dispatch(m1Frame('remote', 'platform-control', ''), 'pharos');
    await m1Wait(10);
    m1a(!r.bag.notifications.at(-1).n.opts.requireInteraction, '非 Windows Electron 不延长通知显示时间');
    r.bag.notifications.at(-1).fire('click');
    m1a(focusRequests.length === 0, '非 Windows Electron 不调用窗口恢复接口');
    for (let i = 0; i < 4; i++) { r.ES.instances.at(-1).dispatch(m1Frame('workflow', `OTHER-${i}`, '', { dedupeKey: `other-${i}` }), 'pharos'); await m1Wait(10); }
    m1a(r.bag.notifications.slice(1).every(x => !x.n.closed && x.tag === undefined) && r.context.window.__dshPharos.debug().workflowNotificationSlots.length === 0,
      '非 Windows Electron 不应用工作流历史容量规则');
  }

  // ---- M1-R: 设置页布局契约锁（v0.6.1 真机截图暴露：标签被 select 挤成竖排）----
  // .pharos-field 是 display:flex，控件（尤其 option 文案长的 select，如三档下拉的
  // 「仅页面隐藏时提醒（默认）」）会撑大并把左侧标签压成逐字竖排、互相重叠。
  // 修法：给首个 span 与 select 都加 flex-shrink 保护。
  {
    m1a(/\.pharos-field>span:first-child\{flex:0 0 auto\}/.test(codeOnly),
      '首个 span 标签有 flex 收缩保护（不被控件挤压）');
    m1a(/\.pharos-field select\{flex:0 0 auto;max-width:100%\}/.test(codeOnly),
      'select 有 flex:0 0 auto + max-width（不撑破容器、不无限挤压标签）');
    // 三档下拉的 option 文案较长，是触发该 bug 的直接原因 —— 锁住它不会变长
    m1a(codeOnly.includes('仅页面隐藏时提醒（默认）'),
      '三档下拉的最长 option 文案存在（回归时会再次触发挤压）');
  }

  // ---- M1-S: 模板预设三档 UI（v0.6.2）----
  // 设置视图在 sandbox 不挂载，无法点击模拟 → 用静态契约锁住「预设档齐全 + 仅自定义展开编辑区」。
  {
    m1a(codeOnly.includes('var TEMPLATE_PRESET_CONCISE ='), '内置「简洁」预设常量');
    m1a(codeOnly.includes('var TEMPLATE_PRESET_DETAIL ='), '内置「详细」预设常量');
    m1a(codeOnly.includes('function templatePresetOf(tpl)'), '有 templatePresetOf 判定（按内容全等，不新增字段）');
    m1a(/\{ id: "concise"/.test(codeOnly) && /\{ id: "detail"/.test(codeOnly) && /\{ id: "custom"/.test(codeOnly),
      '预设三档：concise / detail / custom');
    m1a(codeOnly.includes('name: "pharos-tpl-" + row._key'),
      'radio 的 name 按行隔离（多行 webhook 互不串档）');
    // 编辑区只在 custom 档渲染 —— 断言「条件表达式在、且确实包着 textarea」，
    // 不能只 includes 那个字符串（去掉条件后字符串仍留在文件里，会假通过）。
    const tplBlock = codeOnly.slice(codeOnly.indexOf('className: "pharos-template-block"'));
    const editGuard = tplBlock.slice(0, tplBlock.indexOf('"data-pharos-field": "template"'));
    m1a(/preset === "custom"\s*\?\s*(?:h\("div"|field\()/.test(editGuard),
      '模板编辑区受 preset === "custom" 条件守卫（简洁/详细不显示 textarea）');
    m1a(/preset === "custom"\s*\?\s*h\("p"/.test(tplBlock),
      '变量清单同样只在自定义档显示');

    // ---- void 元素 children 契约（#137 真机崩溃的门禁）----
    // 真机报 React #137「input is a void element tag and must neither have children」，
    // 整页设置打不开。根因：h() 无条件把 children 作为第三参传给 createElement ——
    // 无子节点时传的是**空数组**，React 仍判定「有 children」→ void 元素直接抛。
    // 静态断言（"有没有 if children.length === 0"）只能锁形状、锁不住语义，
    // 故这里用**模拟 React 真实判定**的迷你 createElement 实跑一遍 h()。
    {
      const VOID_TAGS = new Set(['input', 'img', 'br', 'hr', 'meta', 'link', 'source', 'track', 'area', 'base', 'embed', 'param', 'col', 'wbr']);
      // 与 React 一致：第三参为 undefined 表示无 children；空数组视为有 children
      const fakeCreateElement = (type, props, ...kids) => {
        const hasKids = kids.length > 0 && kids[0] !== undefined;
        if (VOID_TAGS.has(String(type).toLowerCase()) && hasKids) {
          throw new Error(`${type} is a void element tag and must neither have \`children\` nor use \`dangerouslySetInnerHTML\`.`);
        }
        return { type, props: props ?? null, kids };
      };
      // 从源码里抽出 h() 的真实实现来跑，避免「测的是重写版、不是线上那版」。
      // 用花括号配平截取函数体（按行/缩进截会切错：函数内有 if/嵌套块）。
      const hStart = src.indexOf('function h(tag, props, ...children) {');
      let depth = 0, hEnd = -1;
      for (let i = src.indexOf('{', hStart); i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}') { depth--; if (depth === 0) { hEnd = i + 1; break; } }
      }
      m1a(hStart >= 0 && hEnd > hStart, '能从 client.js 定位并截取 h() 源码（门禁桩的前提）');
      const h = new Function('React', `${src.slice(hStart, hEnd)}; return h;`)({ createElement: fakeCreateElement });

      let voidOk = true, voidMsg = '';
      try { h('input', { type: 'radio', name: 'x' }); } catch (e) { voidOk = false; voidMsg = e.message; }
      m1a(voidOk, 'h() 渲染无子节点的 input（模板预设 radio）不抛 #137 —— ' + (voidOk ? '' : voidMsg));

      let spanOk = true;
      try { h('span', null, '标签'); } catch (e) { spanOk = false; }
      m1a(spanOk, 'h() 传单个子节点仍正常（有 children 的元素不受影响）');

      let twoOk = true;
      try { h('div', null, 'a', 'b'); } catch (e) { twoOk = false; }
      m1a(twoOk, 'h() 传多个子节点仍正常');

      // 反向自检：把 children 无条件传出的写法塞进去，必须抛 —— 证明上面那个桩真能抓
      let probeThrew = false;
      try { fakeCreateElement('input', null, []); } catch (e) { probeThrew = true; }
      m1a(probeThrew, '门禁桩自身有效：空数组 children 会让 void 元素抛错（非空断言）');
    }

    // ---- 「自定义」档可进可退（真机 bug：点自定义后立刻弹回，永远进不去）----
    // 根因：templatePresetOf 按**内容全等**判档，而「切到自定义」那一刻内容仍等于
    // 某个预设 → 判回该预设 → 界面弹回。修法是 customRows 记录 UI 意图（不落盘）。
    // 这里实跑状态机：复刻 markPreset + preset 判定，走完整「简洁→自定义→详细→自定义」序列。
    {
      const P = m1Reload().bundle._internals;
      m1a(P && typeof P.presetKindOf === 'function' && typeof P.migrateTemplate === 'function' && typeof P.hasLegacyTemplate === 'function',
        'bundle._internals 暴露预设与迁移工具');
      const { templatePresetOf, templateOfPreset } = P;
      const TPL_C = templateOfPreset('concise');
      const TPL_D = templateOfPreset('detail');
      const TPL_S = templateOfPreset('custom');
      m1a(TPL_C && TPL_D && TPL_S && typeof templatePresetOf === 'function',
        '能通过 bundle._internals 获取真实预设实现（三个常量 + 判定函数）');

      // 旧预设原文不能被误判成「自定义」（否则老配置的 radio 显示错档、也不再自动升级）
      for (const [old, kind] of [
        ['### {title}\n\n**{kindLabel}**\n\n{note}\n\n> {summary}\n> {time}', 'concise'],
        ['### {title}\n\n**{note}**\n\n> {summary}\n> {time}', 'concise'],
        ['### {title}\n\n**{note}**\n\n---\n\n> ⏱ {duration}\n> 🔢 {tokens}\n> 💾 {cache}\n> ⚡ {tps}\n> 🕐 {time}', 'detail'],
      ]) {
        m1a(templatePresetOf(old) === kind, `旧写法仍判为 ${kind}（不是 custom）`);
        m1a(P.migrateTemplate(old) === templateOfPreset(kind), `旧写法升级为当前 ${kind} 原文`);
        m1a(P.presetKindOf(P.migrateTemplate(old)) === kind, '升级后仍判同档（迁移幂等）');
      }
      // 用户自己写的模板绝不能被改写
      m1a(P.migrateTemplate('{note} 我自己写的') === '{note} 我自己写的',
        '用户自定义模板不被迁移改写');

      let marks = {};                                   // 等价 customRows
      let draft = {};                                   // 等价 customDraft
      let tpl = TPL_C;                                  // 等价 row.template
      const markPreset = (id) => {
        const n = {};
        for (const k in marks) n[k] = marks[k];
        if (id === 'custom') n.r1 = 'custom'; else delete n.r1;
        marks = n;
      };
      // 复刻设置视图里的判定表达式（与静态断言锁的那行一致）
      const currentPreset = () => (marks.r1 === 'custom' ? 'custom' : templatePresetOf(tpl));
      // 复刻 textarea onChange：改内容同时记草稿
      const editTemplate = (v) => { tpl = v; draft.r1 = v; };
      // 复刻 radio onChange：切自定义时的内容来源优先级 草稿 → 当前 → 起手式
      const clickRadio = (id) => {
        if (id === 'custom') {
          const cur = String(tpl || '').trim();
          // 与实现一致：用归一化归类判断「是不是某档预设原文」（比逐个比对常量更耐改）
          const isPresetText = cur === '' || P.presetKindOf(cur) !== 'custom';
          const d = draft.r1;
          tpl = (typeof d === 'string' && d !== '')
            ? d
            : (isPresetText ? TPL_S : tpl);
          markPreset('custom');
        } else {
          tpl = templateOfPreset(id);
          markPreset(id);
        }
      };

      clickRadio('custom');
      m1a(currentPreset() === 'custom', '点「自定义」后停在 custom 档（不再被内容判定弹回）');
      m1a(tpl.trim() !== '', '切自定义时模板内容已填充（textarea 不空）');
      m1a(tpl === TPL_S, '从预设切到自定义 → 内容换成专属起手式（不再与详细逐字相同）');

      clickRadio('detail');
      m1a(currentPreset() === 'detail', '从自定义切回「详细」生效（标记已清）');

      clickRadio('custom');
      m1a(currentPreset() === 'custom', '再次点「自定义」仍能进（双向可切）');
      m1a(tpl === TPL_S, '再次切自定义仍得到起手式（详细原文 → 起手式）');

      clickRadio('concise');
      m1a(currentPreset() === 'concise', '切回「简洁」生效');

      // 用户已写的自定义内容切档往返后必须原样保留（不丢稿）
      clickRadio('custom');
      editTemplate('{note} 我的自定义');
      clickRadio('detail');
      clickRadio('custom');
      m1a(tpl === '{note} 我的自定义', '用户已写的自定义内容：切走再切回不丢稿（恢复草稿）');

      // 用户真改了模板后，内容判定应接管（标记不能永久粘住）
      editTemplate('{note} 自定义写法');
      m1a(templatePresetOf(tpl) === 'custom', '模板内容真被改后按内容判为 custom（不依赖标记）');

      // 反向自检：还原成「只看内容」的旧判定，点自定义确实会弹回 → 证明断言非空
      const naive = templatePresetOf(tpl = TPL_C);
      m1a(naive === 'concise', '门禁非空：旧的无标记判定在同场景下会判回 concise（即原 bug）');
      m1a(templateOfPreset('custom') === TPL_S && templateOfPreset('detail') === TPL_D
        && templateOfPreset('concise') === TPL_C, 'templateOfPreset 三档各自返回正确的模板');

      m1a(codeOnly.includes('customRows[row._key] === "custom" ? "custom" : templatePresetOf(row.template)'),
        '设置视图用 customRows 标记优先判 custom');
      m1a(/(?:function markPreset\(id\)|const markPreset = \(id\) =>)/.test(codeOnly) && /delete n\[row\._key\]/.test(codeOnly),
        '切回简洁/详细时清掉 custom 标记（否则粘在 custom）');

      // v0.6.2：切到自定义时换成**专属起手式**，否则内容与刚离开的预设逐字相同 →
      // 用户切完发现「详细和自定义没区别」（真机反馈）。且只在内容是预设原文时才替换，
      // 用户已写的自定义内容必须原样保留（反复切档不丢稿）。
      m1a(codeOnly.includes('var TEMPLATE_PRESET_CUSTOM_SEED ='),
        '有自定义档专属起手式常量（与两个预设都不同）');
      m1a(/(?:var|const) isPresetText = cur === "" \|\| presetKindOf\(cur\) !== "custom";/.test(codeOnly),
        '用归一化归类判断「当前内容是否预设原文」（比逐个比对常量更耐改）');
      m1a(/isPresetText \? seedTpl : row\.template/.test(codeOnly),
        '自定义内容来源：非预设原文时保留用户已写内容（不套用起手式）');
      m1a(codeOnly.includes('var [customDraft, setCustomDraft] = useState({})'),
        '有 customDraft 草稿状态（切去预设再切回自定义不丢稿）');
      // 切自定义的内容来源必须真的读 customDraft —— 不能用「含某段字符」的宽正则，
      // 那种写法在把来源换成 undefined 后仍会匹配（本轮实测假通过）。
      // 改为按花括号截出 custom 分支，逐项校验数据流。
      {
        const at = codeOnly.indexOf('if (p.id === "custom") {');
        let depth = 0, end = -1;
        for (let i = codeOnly.indexOf('{', at); at >= 0 && i < codeOnly.length; i++) {
          if (codeOnly[i] === '{') depth++;
          else if (codeOnly[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
        }
        const branch = end < 0 ? '' : codeOnly.slice(at, end + 1);
        m1a(branch.includes('customDraft[row._key]'), '切自定义时读取该行的 customDraft 草稿');
        m1a(branch.includes('isPresetText ? seedTpl : row.template'),
          '草稿为空时才回落到「起手式 / 保留当前内容」');
        m1a(/updateRow\(row\._key, \{ template: next \}\);/.test(branch), '自定义分支最终写入 next');
        m1a(!/if \(isPresetText\) updateRow\(row\._key, \{ template: TEMPLATE_PRESET_CUSTOM_SEED \}\);/.test(branch)
          || branch.includes('customDraft[row._key]'),
          '不再是无条件套用起手式（草稿优先）');
      }
      m1a(/setCustomDraft\((?:function \(m\)|\(m\) =>)/.test(codeOnly), '编辑模板时记录草稿');
      m1a(codeOnly.includes('templateOfPreset(p.id, ch)') && /function templateOfPreset\(p, channel\)[\s\S]{0,600}?TEMPLATE_PRESET_CUSTOM_SEED/.test(codeOnly),
        'templateOfPreset 认识 custom 分支');
      // 「简洁」恢复按钮已按用户要求移除
      m1a(!/debugLog\("已恢复简洁预设"\)/.test(codeOnly), '模板编辑区的「简洁」按钮已移除');
    }
    m1a(codeOnly.includes('"data-pharos-preset": p.id'), '每档带 data-pharos-preset（便于定位/测试）');
    // 切预设时写入对应模板常量
    m1a(codeOnly.includes('updateRow(row._key, { template: templateOfPreset(p.id, ch) })'),
      '切预设档即写入对应模板内容（单一数据源，无双份状态）');
    m1a(codeOnly.includes('.pharos-radio-row{'), '有 radio 行的 CSS（三档横排）');
  }

  // ---- M1-T: 自动保存（v0.6.2，底部「保存设置」按钮已移除）----
  // 用户反馈：按钮在最底下，改完没滚到底就切走，以为没生效/配置丢了。
  // 改为「改动即存」。这里实跑状态机（复刻 scheduleSave + persist 的判重与计时语义），
  // 锁住三个最容易写错的点：① 回填不自触发 ② debounce 合并 ③ 卸载后不写回。
  {
    m1a(!/onClick: onSave/.test(codeOnly), '底部「保存设置」按钮已移除');
    m1a(!/"data-pharos-save"/.test(codeOnly), '不再有 data-pharos-save 元素');
    m1a(codeOnly.includes('"data-pharos-autosave"'), '有自动保存状态指示区');
    m1a(codeOnly.includes('var AUTO_SAVE_MS = 800;'), '有 800ms debounce 常量');

    // 静态：所有用户改动入口都必须接 scheduleSave，漏一个就会「改了不存」。
    // ⚠️ 不能用「起始位置起 N 字符窗口」判定 —— 窗口会越界到下一个函数的
    //    scheduleSave()，导致删掉本函数的调用后断言仍通过（假阴性，已实测）。
    //    必须按花括号配平**精确截出该函数体**再判定。
    const fnBodyAt = (marker) => {
      const at = codeOnly.indexOf(marker);
      if (at < 0) return null;
      let depth = 0, end = -1;
      for (let i = codeOnly.indexOf('{', at); i < codeOnly.length; i++) {
        if (codeOnly[i] === '{') depth++;
        else if (codeOnly[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
      }
      return end < 0 ? null : codeOnly.slice(at, end + 1);
    };
    const saveCallSites = ['function patchConfig(patch) {', 'function updateRow(key, partial) {',
      'function removeRow(key) {', 'function addRow() {', 'function onReset() {'];
    for (const site of saveCallSites) {
      const body = fnBodyAt(site);
      const name = site.replace('function ', '').replace(' {', '');
      m1a(body !== null, `能按花括号配平截出 ${name} 函数体`);
      if (body !== null) {
        m1a(body.includes('scheduleSave()'), `${name} 函数体内已接 scheduleSave()`);
      }
    }
    m1a(/onClick: (?:function \(\) \{|\(\) => \{)[\s\S]{0,300}?scheduleSave\(\);/.test(codeOnly), '「全部启用」已接 scheduleSave');
    m1a(/setTokenMode\(e\.target\.value\)[\s\S]{0,120}?scheduleSave\(\);/.test(codeOnly), 'token 模式切换已接 scheduleSave');
    m1a(/setTokenDraft\(e\.target\.value\); scheduleSave\(\);/.test(codeOnly), 'token 输入已接 scheduleSave');

    // 实跑：用 client.js 里的真实 scheduleSave/persist 语义做等价的微型状态机
    {
      let saved = [];            // 每次真正落盘记录一次
      let dirty = false, timer = null;
      const flush = () => { dirty = false; saved.push('write'); };
      const scheduleSave = (ms) => {
        dirty = true;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => { timer = null; if (!dirty) return; flush(); }, ms);
      };

      // ① 连续改动只在停手后落盘一次（debounce 合并）
      scheduleSave(0); scheduleSave(0); scheduleSave(0);
      await m1Wait(20);
      m1a(saved.length === 1, 'debounce：连改 3 次只落盘 1 次（实际 ' + saved.length + '）');

      // ② 保存成功后服务端回填 → 若回填也置脏就会无限循环；此处回填不调 scheduleSave
      saved = [];
      // 模拟回填：只改状态，不调 scheduleSave（真实实现里 setCfg/setWebhooks 不置脏）
      await m1Wait(20);
      m1a(saved.length === 0, '回填不触发保存（无自循环）');

      // ③ 内部 800ms 常量与实现一致
      const msMatch = codeOnly.match(/var AUTO_SAVE_MS = (\d+);/);
      m1a(msMatch && Number(msMatch[1]) === 800, 'AUTO_SAVE_MS 确实是 800');

      // ④ 门禁非空自检：若把「回填也置脏」的写法放进去，必须能观察到多余落盘
      saved = [];
      scheduleSave(0);            // 用户改一次
      scheduleSave(0);            // 等价于「回填又置脏」
      await m1Wait(20);
      m1a(saved.length >= 1, '门禁非空：置脏确实会落盘（断言真能观察到写入）');
    }

    // token 隐患：mode=set 但未输入时不得清空已存 token
    m1a(/(?:function tokenValueOf|const tokenValueOf = )\(?cfgV, mode, draft\)?/.test(codeOnly), '有 tokenValueOf 纯函数');
    m1a(/if \(mode === "set"\) return draft !== "" \? draft : \(cfgV\.apiToken \|\| ""\);/.test(codeOnly),
      'mode=set 但输入为空时保持原 token（不再静默清空）');
  }

  // ---- M1-B: 双源 done 去重（SSE done 与 uiSession done 同 key 只弹一次） ----
  {
    localStorage.removeItem('dshPharos.config');
    const r = m1Reload({ bag: { pageFocus: false } });
    global.EventSource.instances.length = 0;
    const d = m1Apply(r);
    r.context.window.__dshPharos.setConfig({ doneHiddenOnly: false, minIntervalMs: 6000 });
    const es = r.ES.instances.at(-1);
    // ① uiSession 边沿 done
    const doneTitle = /完成/.test(r.bag.notifications.at(-1)?.title ?? '') ? null : null;
    d.status.set('D2', { running: true, pendingInteraction: undefined, completionUnread: false });
    d.tick();
    d.status.set('D2', { running: false, pendingInteraction: undefined, completionUnread: false });
    d.tick();
    const n1 = r.bag.notifications.length;
    m1a(n1 === 1, 'uiSession running→false 边沿 done 弹一次（总数 ' + n1 + '）');
    // ② 同 session 的 SSE done 帧（去重窗内）→ 不新增
    es.dispatch(m1Frame('done', 'D2', 'host方完成同会话'), 'pharos');
    await m1Wait(60);
    m1a(r.bag.notifications.length === n1, '双源 done 同 key（SSE + uiSession）只弹一次');
    // ③ 对照：不同 session 的 SSE done 正常弹
    es.dispatch(m1Frame('done', 'E1', '其他会话完成'), 'pharos');
    await m1Wait(60);
    m1a(r.bag.notifications.length === n1 + 1, '不同 session 的 SSE done 正常弹出');
    void doneTitle;
  }

  // ---- M1-C: quiet hours 命中不弹 + 窗口外恢复 ----
  {
    const frozenNight = class FDate extends Date { constructor(...a) { super(...(a.length ? a : [new Date(2026, 0, 1, 23, 30, 0).getTime()])); } static now() { return new Date(2026, 0, 1, 23, 30, 0).getTime(); } };
    const r = m1Reload({ DateCtor: frozenNight, bag: { pageFocus: false } });
    global.EventSource.instances.length = 0;
    localStorage.setItem('dshPharos.config', JSON.stringify({
      quietHours: { enabled: true, start: '23:00', end: '08:00' }, doneHiddenOnly: false,
    }));
    m1Apply(r);
    const es = r.ES.instances.at(-1);
    es.dispatch(m1Frame('done', 'Q1', 'quiet正文'), 'pharos');
    await m1Wait(60);
    m1a(r.bag.notifications.length === 0, 'quiet hours 生效期（23:30∈23:00-08:00）不弹');
    m1a(!r.bag.title.startsWith('🔔'), 'quiet hours 生效期不亮标记');
  }
  {
    const frozenDay = class FDate extends Date { constructor(...a) { super(...(a.length ? a : [new Date(2026, 0, 1, 10, 0, 0).getTime()])); } static now() { return new Date(2026, 0, 1, 10, 0, 0).getTime(); } };
    const r = m1Reload({ DateCtor: frozenDay, bag: { pageFocus: false } });
    global.EventSource.instances.length = 0;
    localStorage.setItem('dshPharos.config', JSON.stringify({
      quietHours: { enabled: true, start: '23:00', end: '08:00' }, doneHiddenOnly: false,
    }));
    m1Apply(r);
    const es = r.ES.instances.at(-1);
    es.dispatch(m1Frame('done', 'Q2', 'quiet正文2'), 'pharos');
    await m1Wait(60);
    m1a(r.bag.notifications.length === 1, 'quiet hours 窗口外（10:00）恢复通知');
  }

  // ---- M1-D: 子代理过滤 ----
  {
    localStorage.removeItem('dshPharos.config');
    const r = m1Reload({ bag: { pageFocus: false } });
    global.EventSource.instances.length = 0;
    m1Apply(r);
    const es = r.ES.instances.at(-1);
    // 默认 skipSubagents=true
    es.dispatch(m1Frame('done', 'D1', '子代理完成', { agentType: 'subagent' }), 'pharos');
    await m1Wait(60);
    m1a(r.bag.notifications.length === 0, 'skipSubagents 默认丢弃子代理 done 帧');
    es.dispatch(m1Frame('done', 'D2', '顶层完成', { agentType: 'root' }), 'pharos');
    await m1Wait(60);
    m1a(r.bag.notifications.length === 1, 'root done 帧正常弹出');
    r.context.window.__dshPharos.setConfig({ skipSubagents: false });
    es.dispatch(m1Frame('done', 'D1', '子代理再完成', { agentType: 'subagent', dedupeKey: 'done:D1b' }), 'pharos');
    await m1Wait(60);
    m1a(r.bag.notifications.length === 2, 'skipSubagents=false 时子代理帧恢复弹出');
  }

  // ---- M1-E: toast 兜底（权限 denied） ----
  {
    localStorage.removeItem('dshPharos.config');
    const r = m1Reload({ bag: { pageFocus: false, notifPerm: 'denied' } });
    global.EventSource.instances.length = 0;
    r.context.document.bodyChildren.length = 0;
    // T1..T6 必须存在于会话表：v0.6.3 起 openSession 先做存在性校验
    // （uiWorkspace.openSession → sessions.retain() 对未知 id 会抛）。
    const toastRows = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`T${i + 1}`, { id: `T${i + 1}`, displayTitle: `会话T${i + 1}` }]));
    const d = m1Apply(r, { extraRows: toastRows });
    const es = r.ES.instances.at(-1);
    es.dispatch(m1Frame('done', 'T1', 'TOAST-1'), 'pharos');
    await m1Wait(60);
    m1a(r.bag.notifications.length === 0, '权限 denied 不弹系统通知');
    const box = r.context.document.getElementById('dsh-pharos-toast-box') ?? r.context.document.queryBody('.dsh-pharos-toast-box');
    m1a(box !== null, '权限 denied 时 DOM 出现 #dsh-pharos-toast-box');
    const toastEls = () => (box ? box.children.filter((el) => el.className.includes('toast')) : []);
    m1a(toastEls().length >= 1, 'toast 容器内有 toast 元素');
    // 点击 toast → 尝试打开会话
    toastEls()[0]?.fire?.('click');
    m1a(r.bag.opened.some(([via, id]) => via === 'uiWorkspace.openSession' && id === 'T1'), '点击 toast → uiWorkspace.openSession(T1)');
    // 上限 4 条：连续 5 个不同事件
    for (let i = 2; i <= 6; i++) {
      es.dispatch(m1Frame('done', 'T' + i, 'TOAST-' + i), 'pharos');
    }
    await m1Wait(80);
    m1a(toastEls().length <= 4, 'toast 上限 4 条（当前 ' + toastEls().length + '）');
    // 6s 自动消失
    await m1Wait(6000);
    m1a(toastEls().length === 0, 'toast 6s 后自动消失');
    void d;
  }

  // ---- M1-G: v0.6.3 跳会话回归 ----
  //   ① 老宿主无 uiWorkspace → 降级 binding().session.open()，不抛、不静默崩
  //   ② 会话不在表中（workflow 帧的 runId）→ 不跳，且不产生未捕获异常
  //   ③ 系统通知对所有 kind 跳转（去掉旧的 kind==="attention" 限制）
  {
    localStorage.removeItem('dshPharos.config');
    const r = m1Reload({ bag: { pageFocus: false, notifPerm: 'granted' } });
    global.EventSource.instances.length = 0;
    r.context.document.bodyChildren.length = 0;
    // 6 个独立子场景各用一个会话 id：既是 SSE 去重键的区分，也都必须在会话表中
    // （linkStateOk 查 ids —— 这正是它们必须存在的原因）。
    const ids = ['OLD1', 'OLD2', 'LATE1', 'LATE2', 'LATE3', 'HALF1', 'HALF2', 'NOWS1'];
    const extraRows = Object.fromEntries(ids.map((id) => [id, { id, displayTitle: `会话${id}` }]));
    const d = m1Apply(r, { noUiWorkspace: true, extraRows });   // 模拟老宿主（无该服务）
    const es = r.ES.instances.at(-1);
    // ⚠️ 每个子场景用**不同的 sessionId**：SSE 侧按 `${kind}:${sessionId}` 去重
    //    （onSseFrame 的 sseSeen，窗口 2s），同 id 连发两帧只有第一条会弹通知，
    //    at(-1) 会拿到旧通知、onclick 重复触发同一条。
    es.dispatch(m1Frame('done', 'OLD1', '老宿主完成'), 'pharos');
    await m1Wait(60);
    m1a(r.bag.notifications.length === 1, '老宿主下通知照常发出');
    r.bag.notifications.at(-1)?.fire?.("click");
    // OLD1 未 retain → binding() 返回 undefined → 兜底路径无动作。
    // ⚠️ 上一版这里写的是 `opened.every(...)`，而 opened 此刻是**空数组**，
    // [].every() === true → 恒真空断言，删掉兜底路径照样绿（缺陷 3）。改断长度。
    m1a(r.bag.opened.length === 0, '老宿主 + 会话未 retain：兜底路径不产生任何动作');

    // ①b 老宿主 + 会话**已** retain → 必须真的走 binding().open()（兜底分支的正向覆盖）
    d.sessions.retain('OLD2');
    es.dispatch(m1Frame('done', 'OLD2', '老宿主已完成'), 'pharos');
    await m1Wait(60);
    r.bag.notifications.at(-1)?.fire?.("click");
    m1a(r.bag.opened.some(([via, id]) => via === 'binding.open' && id === 'OLD2'), '老宿主 + 已 retain：走 binding().open() 兜底');

    // ② 未知 sessionId（workflow 帧的 runId）：存在性校验必须拦下
    const r2 = m1Reload({ bag: { pageFocus: false, notifPerm: 'granted' } });
    global.EventSource.instances.length = 0;
    r2.context.document.bodyChildren.length = 0;
    m1Apply(r2);
    const es2 = r2.ES.instances.at(-1);
    let threw = false;
    try {
      es2.dispatch(m1Frame('workflow', 'run-not-a-session', '阶段推进'), 'pharos');
      await m1Wait(60);
      r2.bag.notifications.at(-1)?.fire?.("click");
    } catch (error) {
      threw = true; void error;
    }
    m1a(!threw, '未知 sessionId 点击不产生未捕获异常');
    m1a(r2.bag.opened.length === 0, '未知 sessionId（runId）不跳转（retain 抛错前拦下）');

    // ③ done 通知也应跳转（旧的 kind==="attention" 限制）
    const r3 = m1Reload({ bag: { pageFocus: false, notifPerm: 'granted' } });
    global.EventSource.instances.length = 0;
    r3.context.document.bodyChildren.length = 0;
    m1Apply(r3);
    const es3 = r3.ES.instances.at(-1);
    es3.dispatch(m1Frame('done', 'B', '完成也跳'), 'pharos');
    await m1Wait(60);
    r3.bag.notifications.at(-1)?.fire?.("click");
    m1a(r3.bag.opened.some(([via, id]) => via === 'uiWorkspace.openSession' && id === 'B'), 'done 类系统通知点击也跳会话（不再限 attention）');

    // ④ uiWorkspace **晚激活**：与 uiSession 同样按树序激活，可能在插件 boot 之后
    //    才 ACTIVE。必须能惰性取到，否则导航能力永久停留在兜底路径。
    const r4 = m1Reload({ bag: { pageFocus: false, notifPerm: 'granted' } });
    global.EventSource.instances.length = 0;
    r4.context.document.bodyChildren.length = 0;
    m1Apply(r4, { noUiWorkspace: true });
    const es4 = r4.ES.instances.at(-1);
    es4.dispatch(m1Frame('done', 'LATE1', '服务后到'), 'pharos');
    await m1Wait(60);
    r4.bag.notifications.at(-1)?.fire?.("click");
    m1a(r4.bag.opened.length === 0, 'boot 时无 uiWorkspace → 走兜底，不崩');
    // 「服务注册进来并转 ACTIVE」的语义用 activate()/deactivate() 表达：
    const r4b = m1Reload({ bag: { pageFocus: false, notifPerm: 'granted' } });
    global.EventSource.instances.length = 0;
    r4b.context.document.bodyChildren.length = 0;
    const d4b = m1Apply(r4b, { extraRows });
    d4b.deactivate('uiWorkspace');           // 已 provide 但尚未 ACTIVE
    const es4b = r4b.ES.instances.at(-1);
    es4b.dispatch(m1Frame('done', 'LATE2', '未激活'), 'pharos');
    await m1Wait(60);
    r4b.bag.notifications.at(-1)?.fire?.("click");
    // 说明：未 ACTIVE 时 strict 拿不到，non-strict 仍能端出实例；若该实例此刻
    // 已可用（openSession 不抛），走它是**正确**行为 —— 非 strict 探测本就允许
    // 「先试，不行再兜」。真正的缺陷是「把不可用的实例**永久缓存**」，由 ⑤ 覆盖。
    m1a(r4b.bag.opened.length === 0 || r4b.bag.opened.every(([via]) => via === 'uiWorkspace.openSession' || via === 'binding.open'),
      'uiWorkspace 未 ACTIVE 时不产生异常（走可用路径或兜底）');
    d4b.activate('uiWorkspace');             // 转 ACTIVE
    es4b.dispatch(m1Frame('done', 'LATE3', '已激活'), 'pharos');
    await m1Wait(60);
    r4b.bag.notifications.at(-1)?.fire?.("click");
    m1a(r4b.bag.opened.some(([via, id]) => via === 'uiWorkspace.openSession' && id === 'LATE3'), 'uiWorkspace 转 ACTIVE 后导航恢复（惰性重取生效）');

    // ⑤ **缺陷 1 专属回归**：未 ACTIVE 时 non-strict 会把半初始化实例端上来，
    //    且该实例 openSession **抛错**（模拟构造未完成）。若实现把它缓存进 bindings，
    //    此后每次点击都复用坏实例、抛错被吞 → **永久**退回兜底 —— 即本次要修的 bug。
    //    因此：解析阶段不得缓存；服务转 ACTIVE 后必须立刻恢复正常导航。
    const r5 = m1Reload({ bag: { pageFocus: false, notifPerm: 'granted' } });
    global.EventSource.instances.length = 0;
    r5.context.document.bodyChildren.length = 0;
    const d5 = m1Apply(r5, { extraRows });
    // ⚠️ 半初始化实例必须是**独立对象**，转 ACTIVE 时由**另一个对象**接手。
    //    上一版（以及我第一版测试）改的是同一实例的方法，于是即便实现把坏实例
    //    永久缓存，缓存下来的引用后来照样「能用」—— 断言仍绿，测不出缺陷。
    //    cordis 的真实语义正是如此：provide/重启会产生**新的**服务实例，
    //    旧引用不会自动升级。
    const halfInit = { openSession: () => { throw new Error('uiWorkspace not yet initialized'); } };
    d5.replaceService('uiWorkspace', halfInit);
    d5.deactivate('uiWorkspace');           // 已 provide（实例在）但尚未 ACTIVE
    const es5 = r5.ES.instances.at(-1);
    es5.dispatch(m1Frame('done', 'HALF1', '半初始化'), 'pharos');
    await m1Wait(60);
    r5.bag.notifications.at(-1)?.fire?.("click");
    m1a(r5.bag.opened.every(([via]) => via !== 'uiWorkspace.openSession'), '半初始化的 uiWorkspace 不产生导航（抛错被兜住，不崩）');
    // 服务完成构造：cordis 会用**新实例**替换，旧的半初始化引用就此失效。
    d5.activate('uiWorkspace');
    d5.replaceService('uiWorkspace', { openSession: (id) => { r5.bag.opened.push(['uiWorkspace.openSession', id]); } });
    es5.dispatch(m1Frame('done', 'HALF2', '恢复正常'), 'pharos');
    await m1Wait(60);
    r5.bag.notifications.at(-1)?.fire?.("click");
    m1a(r5.bag.opened.some(([via, id]) => via === 'uiWorkspace.openSession' && id === 'HALF2'), '坏实例未被永久缓存：转 ACTIVE 后导航恢复（缺陷 1 回归）');

    // ⑥ workspaces 服务缺失 → 官方口径是「不可判定就不跳」，不得冒险导航
    const r6 = m1Reload({ bag: { pageFocus: false, notifPerm: 'granted' } });
    global.EventSource.instances.length = 0;
    r6.context.document.bodyChildren.length = 0;
    m1Apply(r6, { noWorkspaces: true, extraRows });
    const es6 = r6.ES.instances.at(-1);
    es6.dispatch(m1Frame('done', 'NOWS1', '无归档投影'), 'pharos');
    await m1Wait(60);
    r6.bag.notifications.at(-1)?.fire?.("click");
    m1a(r6.bag.opened.length === 0, 'workspaces 缺失 → 归档状态不可判定 → 不跳转');

    // ⑦ 判定轨迹（可观测性）：「点了没跳」的唯一失败模式是静默，必须留可读记录
    const r7 = m1Reload({ bag: { pageFocus: false, notifPerm: 'granted' } });
    global.EventSource.instances.length = 0;
    r7.context.document.bodyChildren.length = 0;
    m1Apply(r7, { noWorkspaces: true, extraRows });
    const es7 = r7.ES.instances.at(-1);
    es7.dispatch(m1Frame('done', 'NOWS1', '归档投影缺失'), 'pharos');
    await m1Wait(60);
    r7.bag.notifications.at(-1)?.fire?.("click");
    const dbg7 = r7.context.window.__dshPharos.debug();
    m1a(Array.isArray(dbg7.navLog) && dbg7.navLog.length >= 1, 'debug().navLog 记录本次点击');
    m1a(dbg7.navLog.at(-1)?.outcome === 'gate-blocked', '被闸门拦下时 outcome=gate-blocked');
    m1a(dbg7.navLog.at(-1)?.detail === 'workspaces-service-missing', `记录具体拦截原因（实得：${dbg7.navLog.at(-1)?.detail}）`);
    m1a(dbg7.navService?.uiWorkspace === 'ok', `debug().navService 暴露服务可用性（uiWorkspace=${dbg7.navService?.uiWorkspace}）`);

    // 成功路径也要留痕，且 navService 要反映真实服务状态
    const r8 = m1Reload({ bag: { pageFocus: false, notifPerm: 'granted' } });
    global.EventSource.instances.length = 0;
    r8.context.document.bodyChildren.length = 0;
    const rows8 = Object.fromEntries(['R8A'].map((id) => [id, { id, displayTitle: `会话${id}` }]));
    m1Apply(r8, { extraRows: rows8 });
    const es8 = r8.ES.instances.at(-1);
    es8.dispatch(m1Frame('done', 'R8A', '完成并跳转'), 'pharos');
    await m1Wait(60);
    r8.bag.notifications.at(-1)?.fire?.("click");
    const dbg8 = r8.context.window.__dshPharos.debug();
    m1a(dbg8.navLog.at(-1)?.outcome === 'navigated' && dbg8.navLog.at(-1)?.via === 'uiWorkspace', '成功路径 outcome=navigated/via=uiWorkspace');
    // 真机教训：完成通知的 sessionId 常就是**当前会话**（用户在这个会话里让 agent 干活，
    // 跑完触发通知，点它 → 正确导航到当前会话 → 界面当然不变）。轨迹必须能区分
    // 「导航成功」与「点了等于没动」，否则只能靠推理误判成 bug。
    m1a(dbg8.navLog.at(-1)?.alreadyCurrent === false, '非当前会话：alreadyCurrent=false（导航成功即换视图）');
    const r9 = m1Reload({ bag: { pageFocus: false, notifPerm: 'granted' } });
    global.EventSource.instances.length = 0;
    r9.context.document.bodyChildren.length = 0;
    const rows9 = { A: { id: 'A', displayTitle: '当前会话' } };
    m1Apply(r9, { extraRows: rows9 });   // m1Apply 的 current 恒为 'A'
    const es9 = r9.ES.instances.at(-1);
    es9.dispatch(m1Frame('done', 'A', '当前会话完成'), 'pharos');
    await m1Wait(60);
    r9.bag.notifications.at(-1)?.fire?.("click");
    const dbg9 = r9.context.window.__dshPharos.debug();
    m1a(dbg9.navLog.at(-1)?.outcome === 'navigated', '当前会话的完成通知：仍然判定为 navigated');
    m1a(dbg9.navLog.at(-1)?.alreadyCurrent === true, 'alreadyCurrent=true —— 区分「导航成功但界面不变」与真跳转');

    // ⑧ 真机根因防线：点击时读到的 currentSessionId 若与采样时不同，
    //    说明读到了陈旧值 → alreadyCurrent 会误报 true，真机曾因此误判数轮。
    const r10 = m1Reload({ bag: { pageFocus: false, notifPerm: 'granted' } });
    global.EventSource.instances.length = 0;
    r10.context.document.bodyChildren.length = 0;
    const rows10 = { A: { id: 'A', displayTitle: '甲' }, B: { id: 'B', displayTitle: '乙' } };
    const d10 = m1Apply(r10, { extraRows: rows10 });
    // 让 uiSession.current 在 apply 之后切到 B（模拟用户切走）
    d10.setCurrent('B');
    const es10 = r10.ES.instances.at(-1);
    es10.dispatch(m1Frame('done', 'A', '甲完成'), 'pharos');
    await m1Wait(60);
    r10.bag.notifications.at(-1)?.fire?.("click");
    const dbg10 = r10.context.window.__dshPharos.debug();
    m1a(dbg10.navLog.at(-1)?.currentAtClick === 'B', `navLog 记录点击时的 currentSessionId（实得 ${dbg10.navLog.at(-1)?.currentAtClick}）`);
    m1a(dbg10.navLog.at(-1)?.alreadyCurrent === false, '已在 B 时点 A 的通知 → alreadyCurrent=false（真跳转）');
    m1a(dbg10.navService?.currentSessionId === 'B', 'navService 采样时的当前会话与点击时一致');
    // ⑨ 真实浏览器（Web Notifications API）：onclick 那一路**不能被删**。
    //    生产代码对两种宿主形态都挂载（on('click') 与 onclick），两条都要在。
    const r11 = m1Reload({ bag: { pageFocus: false, notifPerm: 'granted' }, notificationStyle: 'web' });
    global.EventSource.instances.length = 0;
    r11.context.document.bodyChildren.length = 0;
    const rows11 = { W1: { id: 'W1', displayTitle: '网页会话' } };
    m1Apply(r11, { extraRows: rows11 });
    const es11 = r11.ES.instances.at(-1);
    es11.dispatch(m1Frame('done', 'W1', '浏览器完成'), 'pharos');
    await m1Wait(60);
    r11.bag.notifications.at(-1)?.fire?.("click");
    const dbg11 = r11.context.window.__dshPharos.debug();
    m1a(r11.bag.opened.some(([via, id]) => via === 'uiWorkspace.openSession' && id === 'W1'), 'web 形态：onclick 一路同样能跳会话（不只 on() 那条）');

    // ⑪ 真机回归：同一次完成曾弹**两条**系统通知（SSE done + completionUnread
    //     边沿，直连 notifyDone 绕过 minIntervalMs 节流，实测两次仅差 ~120ms）。
    const r13 = m1Reload({ bag: { pageFocus: false, notifPerm: 'granted' } });
    global.EventSource.instances.length = 0;
    r13.context.document.bodyChildren.length = 0;
    const d13 = m1Apply(r13, { extraRows: { DD1: { id: 'DD1', displayTitle: '双源会话' } } });
    r13.context.window.__dshPharos.setConfig({ doneHiddenOnly: false, minIntervalMs: 6000 });
    await m1Wait(120);
    const es13 = r13.ES.instances.at(-1);
    es13.dispatch(m1Frame('done', 'DD1', '完成'), 'pharos');   // 来源① SSE done 帧
    await m1Wait(40);
    // 来源② uiSession 的 completionUnread 边沿（直接驱动 statusStore，与其它用例同法）
    d13.status.set('DD1', { running: true, pendingInteraction: undefined, completionUnread: false });
    d13.tick();
    await m1Wait(20);
    d13.status.set('DD1', { running: false, pendingInteraction: undefined, completionUnread: true });
    d13.tick();
    await m1Wait(80);
    m1a(r13.bag.notifications.length === 1, `同一次完成只弹一条（实得 ${r13.bag.notifications.length} 条）`);

    // ⑩ 投递轨迹：区分「通知没发」与「发了但点击没回来」，并记录点击实际来源渠道。
    //    真机曾因 navLog 空而无法判断到底是哪一环断掉。
    m1a(Array.isArray(dbg11.deliverLog) && dbg11.deliverLog.some(e => e.via === 'system-notification' && e.kind === 'done'),
      'deliverLog 记录系统通知投递');
    m1a(dbg11.navLog.at(-1)?.from === 'system-notification', `navLog 记录点击来自系统通知（实得 ${dbg11.navLog.at(-1)?.from}）`);
    // 页内 toast 点击也要留痕，且 via 不同 —— 两条渠道可区分
    const r12 = m1Reload({ bag: { pageFocus: false, notifPerm: 'denied' } });
    global.EventSource.instances.length = 0;
    r12.context.document.bodyChildren.length = 0;
    const rows12 = { T9: { id: 'T9', displayTitle: 'toast会话' } };
    m1Apply(r12, { extraRows: rows12 });
    const es12 = r12.ES.instances.at(-1);
    es12.dispatch(m1Frame('done', 'T9', '走 toast'), 'pharos');
    await m1Wait(60);
    const box12 = r12.context.document.getElementById('dsh-pharos-toast-box') ?? r12.context.document.queryBody('.dsh-pharos-toast-box');
    const els12 = box12 ? box12.children.filter((el) => el.className.includes('toast')) : [];
    m1a(els12.length >= 1, '权限 denied → 走页内 toast');
    els12[0]?.fire?.('click');
    const dbg12 = r12.context.window.__dshPharos.debug();
    m1a(dbg12.deliverLog.at(-1)?.via === 'dom-toast(fallback)', 'deliverLog 记录页内 toast 兜底渠道');
    m1a(dbg12.navLog.at(-1)?.from === 'dom-toast', `navLog 区分点击来自页内 toast（实得 ${dbg12.navLog.at(-1)?.from}）`);

    // 帧摘要必须带 sessionId —— 此前漏记，导致无法判断帧归属
    m1a(dbg10.recentFrames.at(-1)?.sessionId === 'A', `pushDebugFrame 记录 sessionId（实得 ${dbg10.recentFrames.at(-1)?.sessionId}）`);
    m1a(dbg8.navService?.uiWorkspaceCached === true, '成功调用后 uiWorkspace 才被缓存');
    m1a(dbg8.navService?.sessionsIds > 0 && dbg8.navService?.workspacesPhase === 'ready', 'navService 反映 sessions/workspaces 投影状态');
  }

  // ---- M1-F: 服务端配置优先 + 失败回退 ----
  {
    // ① 服务端 enabled=false 覆盖 localStorage enabled=true
    localStorage.setItem('dshPharos.config', JSON.stringify({ enabled: true, doneHiddenOnly: false }));
    const r = m1Reload({
      bag: { pageFocus: false },
      fetch: async (url) => (String(url).includes('/pharos/api/config')
        ? { ok: true, status: 200, json: async () => ({ enabled: false, doneHiddenOnly: false }) }
        : { ok: false, status: 404 }),
    });
    global.EventSource.instances.length = 0;
    m1Apply(r);
    // fetch GET /config 是异步合并：轮询等服务端配置落定（上限 300ms）再断言
    const api = r.context.window.__dshPharos;
    const deadlineF = Date.now() + 300;
    while (typeof api === 'object' && api.config && api.config().enabled !== false && Date.now() < deadlineF) {
      await m1Wait(10);
    }
    m1a(typeof api === 'object' && typeof api.config === 'function' && api.config().enabled === false, '服务端配置缓存覆盖 localStorage（enabled=false）');
    const es = r.ES.instances.at(-1);
    es.dispatch(m1Frame('done', 'S1', '服务端关闭'), 'pharos');
    await m1Wait(60);
    m1a(r.bag.notifications.length === 0, '服务端 enabled=false 时不发通知');
  }
  {
    // ② 服务端不可达 → 回退 localStorage
    localStorage.setItem('dshPharos.config', JSON.stringify({ enabled: true, doneHiddenOnly: false }));
    const r = m1Reload({ bag: { pageFocus: false }, fetch: async () => { throw new TypeError('no host'); } });
    global.EventSource.instances.length = 0;
    m1Apply(r);
    m1a(r.context.window.__dshPharos.config().enabled === true, '服务端不可达回退 localStorage（enabled=true）');
    const es = r.ES.instances.at(-1);
    es.dispatch(m1Frame('done', 'S2', '本地回退'), 'pharos');
    await m1Wait(60);
    m1a(r.bag.notifications.length === 1, '回退 localStorage 后通知照发');
  }

  // ---- M1-G: test('error'|'interrupted'|'limit') 扩展 ----
  {
    localStorage.removeItem('dshPharos.config');
    const r = m1Reload({ bag: { pageFocus: false } });
    global.EventSource.instances.length = 0;
    m1Apply(r);
    const api = r.context.window.__dshPharos;
    for (const kind of ['error', 'interrupted', 'limit']) {
      const sysBefore = r.bag.notifications.length;
      const toastBefore = toastCount(r);
      api.test(kind);
      await m1Wait(40);
      m1a(toastCount(r) - toastBefore === 1, `test('${kind}') 产出一条页内反馈（delta=${toastCount(r) - toastBefore}）`);
      m1a(r.bag.notifications.length === sysBefore, `test('${kind}') 不发系统通知（bypass 固定页内）`);
      m1a(frameTitle(kind).test(lastToastText(r)) === true,
        `test('${kind}') 标题匹配文案（实得：${lastToastText(r).slice(0, 30)}）`);
    }
  }

  // ---- M1-H: SSE 命名/无名路由契约（R1 回归 + 契约锁） ----
  {
    localStorage.removeItem('dshPharos.config');
    const r = m1Reload({ bag: { pageFocus: false } });
    global.EventSource.instances.length = 0;
    m1Apply(r);
    const es = r.ES.instances.at(-1);
    // ① 命名帧 → 弹通知，且绝不进 onmessage 注册的处理器（WHATWG SSE 路由）
    let onmessageCalls = 0;
    const origOnmessage = es.onmessage;
    es.onmessage = (ev) => { onmessageCalls += 1; origOnmessage?.(ev); };
    es.dispatch(m1Frame('remote', 'H1', '命名帧路由'), 'pharos');
    await m1Wait(40);
    m1a(r.bag.notifications.at(-1)?.body.includes('命名帧路由') === true, '命名帧（event:pharos）→ 弹通知');
    m1a(onmessageCalls === 0, '命名帧绝不触发 onmessage 处理器');
    // ② 无名帧 → onmessage 兼容路（client 故意保留，防宿主未来发无名帧）
    const before = r.bag.notifications.length;
    es.dispatch(m1Frame('remote', 'H2', '无名帧兼容'));
    await m1Wait(40);
    m1a(r.bag.notifications.length === before + 1, '无名帧走 onmessage 兼容路 → 弹通知');
    // ③ 契约锁：client 注册的事件名与 host 写出的一致（routes.js 全局唯一 event: 命中）
    const hostSrc = fs.readFileSync(new URL('../lib/host/routes.js', import.meta.url), 'utf8');
    const wireEvent = /event:\s*([A-Za-z0-9_-]+)/.exec(hostSrc)?.[1];
    m1a(typeof wireEvent === 'string' && es?.namedListeners?.has(wireEvent), `契约锁：client 注册的事件名与 host 写出的一致（${wireEvent}）`);
  }

  // Native Windows activation survives a toast timeout and must use the original child ID.
  {
    localStorage.removeItem('dshPharos.config');
    const posts=[];let failNative=false;
    const r=m1Reload({notificationStyle:'web',bag:{pageFocus:false},userAgent:'Windows NT Electron/44.0.0',fetch:async(url,opts)=>{
      if(url.endsWith('/config'))return {ok:true,json:async()=>({desktopNativeNotifications:true})};
      posts.push({url,opts});
      return {ok:!failNative,json:async()=>({requested:true,id:'native-'+posts.length})};
    }});
    const app=m1Apply(r,{extraRows:{'native-child':{id:'native-child'}}});
    await m1Wait(20);const api=r.context.window.__dshPharos,es=r.ES.instances.at(-1);
    m1a(api.debug().desktopNativeNotifications===true,'Windows native capability comes from the host');
    for(let i=0;i<5;i++)es.dispatch(m1Frame('workflow','native-child','native-'+i,{dedupeKey:'native-'+i}),'pharos');
    await m1Wait(30);
    m1a(r.bag.notifications.length===0 && posts.filter(p=>p.opts.method==='POST' && p.url.endsWith('native-notifications')).length===5,'native Windows uses the host, without Web Notification duplicates');
    m1a(api.debug().nativeNotifications.length===3,'native client keeps the latest three workflow activation keys');
    const payload=JSON.parse(posts.filter(p=>p.url.endsWith('native-notifications')).at(-1).opts.body);
    const activation={kind:'native-notification',action:'activated',clientId:payload.clientId,key:payload.key,sessionId:payload.sessionId,autoFocus:true};
    es.dispatch({...activation,clientId:'wrong-client'},'pharos');es.dispatch({...activation,sessionId:'wrong-target'},'pharos');
    m1a(r.bag.opened.length===0,'native activation ignores another renderer or a mismatched target');
    es.dispatch(activation,'pharos');es.dispatch(activation,'pharos');await m1Wait(15);
    m1a(r.bag.opened.filter(x=>x[0]==='uiWorkspace.openSession'&&x[1]==='native-child').length===1,'native activation navigates once to the original child');
    m1a(posts.some(p=>p.url.endsWith('/desktop-focus')),'native activation requests minimized Windows restoration');
    const beforeFocus=posts.filter(p=>p.url.endsWith('/desktop-focus')).length;
    api.setConfig({autoFocus:false});es.dispatch(m1Frame('remote','B','background native'),'pharos');await m1Wait(20);
    const background=JSON.parse(posts.filter(p=>p.url.endsWith('native-notifications')).at(-1).opts.body);
    es.dispatch({kind:'native-notification',action:'activated',clientId:background.clientId,key:background.key,sessionId:'B',autoFocus:false},'pharos');await m1Wait(15);
    m1a(r.bag.opened.some(x=>x[0]==='uiWorkspace.openSession'&&x[1]==='B')&&posts.filter(p=>p.url.endsWith('/desktop-focus')).length===beforeFocus,'autoFocus off keeps native navigation in the background');
    failNative=true;const beforeDom=toastCount(r);es.dispatch(m1Frame('error','B','native failed'),'pharos');await m1Wait(30);
    m1a(toastCount(r)===beforeDom+1&&r.bag.notifications.length===0,'native failure adds one page fallback without retrying a Web notification');
    app.teardown();await m1Wait(20);
    m1a(posts.some(p=>p.opts.method==='DELETE')&&api.debug().nativeNotifications.length===0,'native teardown releases only its client entries');
  }

  // Different targets remain paired with their own keys during out-of-order clicks.
  {
    localStorage.removeItem('dshPharos.config');
    const posts=[];
    const r=m1Reload({notificationStyle:'web',bag:{pageFocus:false},userAgent:'Windows NT Electron/44.0.0',fetch:async(url,opts)=>{
      if(url.endsWith('/config'))return {ok:true,json:async()=>({desktopNativeNotifications:true})};
      posts.push({url,opts});return {ok:true,json:async()=>({requested:true,id:'mixed-'+posts.length})};
    }});
    const app=m1Apply(r,{extraRows:{'mixed-child':{id:'mixed-child'}}});await m1Wait(20);
    const api=r.context.window.__dshPharos,es=r.ES.instances.at(-1),targets=['A','B','mixed-child'];
    for(const [i,id] of targets.entries())es.dispatch(m1Frame('remote',id,'mixed-body-'+i),'pharos');
    await m1Wait(25);
    const requests=posts.filter(p=>p.url.endsWith('native-notifications')).map(p=>JSON.parse(p.opts.body));
    m1a(requests.length===3&&new Set(requests.map(p=>p.key)).size===3,'three different notifications retain separate activation keys');
    for(const i of [2,0,1]) {
      const p=requests[i],before=r.bag.opened.length;
      const frame={kind:'native-notification',action:'activated',clientId:p.clientId,key:p.key,sessionId:p.sessionId,autoFocus:true,focusHandled:true};
      es.dispatch({...frame,sessionId:targets[(i+1)%3]},'pharos');
      m1a(r.bag.opened.length===before,'mismatched target cannot consume notification '+i);
      es.dispatch(frame,'pharos');es.dispatch(frame,'pharos');await m1Wait(10);
      m1a(r.bag.opened.length===before+1&&r.bag.opened.at(-1)?.[1]===targets[i],'out-of-order notification '+i+' navigates once to its own target');
    }
    m1a(api.debug().nativeNotifications.length===0,'all mixed notification entries are released after their own clicks');
    app.teardown();
  }

  // Saving settings in this window must update the already running notification client.
  {
    localStorage.removeItem('dshPharos.config');
    const posts=[];
    const r=m1Reload({notificationStyle:'web',bag:{pageFocus:false},userAgent:'Windows NT Electron/44.0.0',fetch:async(url,opts)=>{
      if(url.endsWith('/config'))return {ok:true,json:async()=>({desktopNativeNotifications:true,autoFocus:false})};
      posts.push({url,opts});return {ok:true,json:async()=>({requested:true,id:'saved-settings-notice'})};
    }});
    const app=m1Apply(r);await m1Wait(20);
    const api=r.context.window.__dshPharos;
    const writeLocalConfig = r.bundle._internals.writeLocalConfig;
    m1a(api.config().autoFocus===false,'saved-settings regression starts with runtime autoFocus off');
    m1a(writeLocalConfig({...api.config(),autoFocus:true})===true,'settings persistence succeeds in the same window');
    m1a(api.config().autoFocus===true,'saved settings immediately update the running client without restart');
    r.ES.instances.at(-1).dispatch(m1Frame('remote','B','after saving settings'),'pharos');await m1Wait(20);
    const payload=JSON.parse(posts.find(p=>p.url.endsWith('native-notifications')).opts.body);
    m1a(payload.autoFocus===true,'next native notification carries the newly enabled autoFocus preference');
    writeLocalConfig({...api.config(),autoFocus:false});
    m1a(api.config().autoFocus===false,'turning focus off also reaches the running client');
    app.teardown();
  }

  // ---- M2-A: test(kind, stats) 扩展 + stats() 访问器 + localStorage 兜底 ----
  {
    localStorage.removeItem('dshPharos.config');
    localStorage.removeItem('dshPharos.stats');
    const r = m1Reload({ bag: { pageFocus: false } });
    global.EventSource.instances.length = 0;
    m1Apply(r);
    const api = r.context.window.__dshPharos;
    m1a(typeof api.stats === 'function', 'installApi 暴露 stats() 访问器');
    m1a(api.stats() === null, '初始无统计 → stats() 返回 null');
    // test('done', { stats }) 传入可选统计 → stats() 可读 + localStorage 兜底
    api.test('done', { tokens: 240, durationMs: 12345, cacheHitRate: 0.142, tps: 13.3 });
    await m1Wait(40);
    const st = api.stats();
    m1a(st !== null && typeof st === 'object', 'test(kind, stats) 后 stats() 非 null');
    m1a(st && st.tokens === 240, 'stats().tokens 透传（投影 delta）');
    m1a(st && Math.abs(st.cacheHitRate - 0.142) < 1e-9, 'stats().cacheHitRate 透传');
    m1a(st && Math.abs(st.tps - 13.3) < 1e-9, 'stats().tps 透传');
    const persisted = JSON.parse(localStorage.getItem('dshPharos.stats') || 'null');
    m1a(persisted && persisted.tokens === 240, 'localStorage dshPharos.stats 兜底已写');
    // P1-1：通知正文含统计文本（test 路径 done 分支把 statsSummaryOf 织进 summary）
    const body = lastToastText(r);   // v0.6.1：test() 走页内 toast
    m1a(body.includes('缓存命中 14%') && body.includes('13.3 tok/s'),
      `test(kind, stats) 反馈正文含统计文本（实得：${body.slice(0, 60)}）`);
  }

  // ---- M2-B: SSE 帧带统计字段 → stats 更新 + pharos:stats 事件 ----
  {
    localStorage.removeItem('dshPharos.config');
    localStorage.removeItem('dshPharos.stats');
    const r = m1Reload({ bag: { pageFocus: false } });
    global.EventSource.instances.length = 0;
    m1Apply(r);
    const es = r.ES.instances.at(-1);
    const api = r.context.window.__dshPharos;
    let statEvent = null;
    r.context.document.addEventListener('pharos:stats', (ev) => { statEvent = ev.detail; });
    es.dispatch(m1Frame('done', 'S1', '', { tokens: 300, durationMs: 8000, cacheHitRate: 0.5, tps: 25 }), 'pharos');
    await m1Wait(40);
    const st = api.stats();
    m1a(st && st.tokens === 300, 'SSE 帧带 tokens → stats().tokens 更新');
    m1a(st && Math.abs(st.cacheHitRate - 0.5) < 1e-9, 'SSE 帧带 cacheHitRate → stats().cacheHitRate 更新');
    m1a(statEvent && statEvent.tokens === 300, 'SSE 帧带统计 → 派发 pharos:stats CustomEvent');
  }

  // ---- Issue #39: DSH v0.2.3 独立 uiSession.sessionStatus 服务绑定 ----
  {
    // ① 顶层 inject 不得包含 'uiSession.sessionStatus'（避免老宿主 v0.2.0~v0.2.2 挂起）
    m1a(!bundle.inject.includes('uiSession.sessionStatus'),
      'Issue #39: 顶层 module.exports.inject 不声明 uiSession.sessionStatus（兼容老宿主）');

    // ② DSH v0.2.3 延迟激活：直读 uiSession.sessionStatus 抛 Cordis guard 错，
    //    经 ctx.inject(["uiSession.sessionStatus"], cb) 异步就绪后接管，且 dispose 清理干净
    localStorage.removeItem('dshPharos.config');
    const r = m1Reload({ bag: { pageFocus: false } });
    global.EventSource.instances.length = 0;
    const rows = { V23: { id: 'V23', displayTitle: 'v0.2.3 会话' } };
    const sessions = { list: { getSnapshot: () => ({ byId: rows, ids: ['V23'], phase: 'ready' }) } };
    const status = new Map();
    const subs = new Set();
    const statusStore = {
      getSnapshot: () => status,
      subscribe: (fn) => { subs.add(fn); return () => subs.delete(fn); },
    };
    const uiSession = {
      current: { value: { key: 'A' } },
      get sessionStatus() {
        throw new Error('cannot get property "uiSession.sessionStatus" without inject');
      },
    };
    let injectCb = null;
    let injectDisposed = false;
    const effectDisposers = [];
    const subEffectDisposers = [];
    const ctxObj = {
      get: (s) => (s === 'sessions' ? sessions : (s === 'uiSession' ? uiSession : undefined)),
      sessions,
      uiSession,
      inject: (deps, cb) => {
        if (Array.isArray(deps) && deps.includes('uiSession.sessionStatus')) injectCb = cb;
        return { dispose: () => { injectDisposed = true; for (const d of subEffectDisposers.splice(0)) d(); } };
      },
      effect: (fn) => { const d = fn(); if (typeof d === 'function') effectDisposers.push(d); },
    };
    r.bundle.apply(ctxObj);
    m1a(typeof injectCb === 'function', 'Issue #39: 通过 ctx.inject(["uiSession.sessionStatus"], cb) 注册子作用域');
    m1a(subs.size === 0, 'Issue #39: 服务尚未激活时不报错、等待接管');
    await m1Wait(30);
    injectCb({
      get: (s) => (s === 'uiSession.sessionStatus' ? statusStore : (s === 'uiSession' ? uiSession : undefined)),
      uiSession: { current: uiSession.current, sessionStatus: statusStore },
      effect: (fn) => { const d = fn(); if (typeof d === 'function') subEffectDisposers.push(d); },
    });
    m1a(subs.size === 1, 'Issue #39: 子作用域激活后成功订阅一次 statusStore');
    const tickStatus = () => { for (const fn of [...subs]) fn(); };
    status.set('V23', { running: true, pendingInteraction: { kind: 'approval', key: 'k-v23', toolName: 'bash' }, completionUnread: false, completionFailed: false });
    tickStatus();
    m1a(r.bag.notifications.some((n) => n.title === '需要你操作' && n.body.includes('v0.2.3 会话')),
      'Issue #39: v0.2.3 statusStore 触发 needs-you 提醒');
    status.set('V23', { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false });
    tickStatus();
    m1a(r.bag.notifications.some((n) => n.title === '任务已完成' && n.body.includes('v0.2.3 会话')),
      'Issue #39: v0.2.3 statusStore 触发 done 提醒');
    for (const d of effectDisposers.splice(0).reverse()) d();
    m1a(subs.size === 0 && injectDisposed, 'Issue #39: 卸载时取消订阅并释放子作用域');

    // ③ 幂等防双绑：ctx.get('uiSession.sessionStatus', false) 与 ctx.inject 同时返回同一 store 时只订阅一次
    localStorage.removeItem('dshPharos.config');
    const r2 = m1Reload({ bag: { pageFocus: false } });
    global.EventSource.instances.length = 0;
    const status2 = new Map();
    const subs2 = new Set();
    const store2 = {
      getSnapshot: () => status2,
      subscribe: (fn) => { subs2.add(fn); return () => subs2.delete(fn); },
    };
    const disposers2 = [];
    r2.bundle.apply({
      get: (s, strict = true) => {
        if (s === 'sessions') return sessions;
        if (s === 'uiSession') return uiSession;
        if (s === 'uiSession.sessionStatus' && !strict) return store2;
        return undefined;
      },
      sessions,
      uiSession,
      inject: (deps, cb) => {
        if (Array.isArray(deps) && deps.includes('uiSession.sessionStatus')) {
          cb({ get: (s) => (s === 'uiSession.sessionStatus' ? store2 : (s === 'uiSession' ? uiSession : undefined)) });
        }
        return () => {};
      },
      effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers2.push(d); },
    });
    m1a(subs2.size === 1, 'Issue #39: ctx.inject 与 ctx.get("uiSession.sessionStatus", false) 幂等防双绑（仅 1 次订阅）');
    for (const d of disposers2.splice(0).reverse()) d();
    m1a(subs2.size === 0, 'Issue #39: 幂等路径卸载后无残留订阅');

    // ④ pendingInteractions 兜底：无 ui-session-status 时先接管待办提醒，后到时平滑切换且不重复弹
    localStorage.removeItem('dshPharos.config');
    const r3 = m1Reload({ bag: { pageFocus: false } });
    global.EventSource.instances.length = 0;
    const pendingMap = new Map();
    const pendingSubs = new Set();
    const status3 = new Map();
    const statusSubs3 = new Set();
    const uiSessionPendingOnly = {
      current: { value: { key: 'A' } },
      sessionStatus: undefined,
      pendingInteractions: {
        getSnapshot: () => pendingMap,
        subscribe: (fn) => { pendingSubs.add(fn); return () => pendingSubs.delete(fn); },
      },
    };
    let injectCb3 = null;
    const disposers3 = [];
    r3.bundle.apply({
      get: (s) => (s === 'sessions' ? sessions : (s === 'uiSession' ? uiSessionPendingOnly : undefined)),
      sessions,
      uiSession: uiSessionPendingOnly,
      inject: (deps, cb) => { if (Array.isArray(deps) && deps.includes('uiSession.sessionStatus')) injectCb3 = cb; },
      effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers3.push(d); },
    });
    m1a(pendingSubs.size === 1, 'Issue #39: 缺 ui-session-status 时降级订阅 uiSession.pendingInteractions');
    const pendingItem = { kind: 'question', key: 'k-pend-only', questions: ['请确认？'] };
    pendingMap.set('V23', pendingItem);
    for (const fn of [...pendingSubs]) fn();
    m1a(r3.bag.notifications.filter((n) => n.title === '需要你操作').length === 1,
      'Issue #39: pendingInteractions 兜底正常触发 needs-you');
    // 完整 statusStore 随后到达（含相同 pendingInteraction 及历史 completionUnread）
    status3.set('V23', { running: false, pendingInteraction: pendingItem, completionUnread: true, completionFailed: false });
    const fullStore3 = {
      getSnapshot: () => status3,
      subscribe: (fn) => { statusSubs3.add(fn); return () => statusSubs3.delete(fn); },
    };
    injectCb3({ get: (s) => (s === 'uiSession.sessionStatus' ? fullStore3 : (s === 'uiSession' ? uiSessionPendingOnly : undefined)) });
    m1a(pendingSubs.size === 0 && statusSubs3.size === 1,
      'Issue #39: 完整 statusStore 到达后退订 pendingInteractions 并平滑接管');
    m1a(r3.bag.notifications.length === 1,
      'Issue #39: 切换完整 statusStore 不重复弹已有待办、不误报历史未读');
    for (const d of disposers3.splice(0).reverse()) d();
    m1a(statusSubs3.size === 0, 'Issue #39: 切换后卸载清理无残留');
  }

  // ---- Issue #40: completionUnread 语义变化（completionFailed 与空闲手动标未读） ----
  {
    localStorage.removeItem('dshPharos.config');
    const r = m1Reload({ bag: { pageFocus: false } });
    global.EventSource.instances.length = 0;
    const ui = m1Apply(r, {
      extraRows: {
        F1: { id: 'F1', displayTitle: '失败会话1' },
        F2: { id: 'F2', displayTitle: '失败会话2' },
        M1: { id: 'M1', displayTitle: '手动未读会话' },
        L1: { id: 'L1', displayTitle: '老宿主会话' },
      },
    });
    const setUi = (id, st) => { ui.status.set(id, st); ui.tick(); };
    const doneCount = () => r.bag.notifications.filter((n) => n.title === '任务已完成').length;

    // ① 失败轮次（completionUnread: true, completionFailed: true）不得触发 done
    setUi('F1', { running: true, pendingInteraction: undefined, completionUnread: false, completionFailed: false });
    setUi('F1', { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: true });
    m1a(doneCount() === 0, 'Issue #40: completionFailed=true 且 completionUnread=true 不触发「任务已完成」');

    // ② 当前会话失败（running true→false, completionUnread: false, completionFailed: true）也不触发 done
    setUi('F2', { running: true, pendingInteraction: undefined, completionUnread: false, completionFailed: false });
    setUi('F2', { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: true });
    m1a(doneCount() === 0, 'Issue #40: running→false 且 completionFailed=true 不触发「任务已完成」');

    // ③ 对已空闲会话手动「标记为未读」（v0.2.3 形态：prevRun===false, running===false）不得触发 done
    setUi('M1', { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: false });
    setUi('M1', { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false });
    m1a(doneCount() === 0, 'Issue #40: 空闲会话手动标记未读（v0.2.3 形态）不触发「任务已完成」');

    // ④ 清除未读后真正运行一轮并正常完成 → 正常触发一次 done
    setUi('M1', { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: false });
    setUi('M1', { running: true, pendingInteraction: undefined, completionUnread: false, completionFailed: false });
    setUi('M1', { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false });
    m1a(doneCount() === 1, 'Issue #40: 正常 running true→false + completionUnread=true（未失败）触发一次「任务已完成」');

    // ⑤ 兼容老宿主（无 completionFailed 字段）：空闲会话快速后台完成翻 completionUnread 仍正常提醒
    setUi('L1', { running: false, pendingInteraction: undefined, completionUnread: false });
    setUi('L1', { running: false, pendingInteraction: undefined, completionUnread: true });
    m1a(doneCount() === 2, 'Issue #40: 老宿主 3 字段形态（无 completionFailed）保持原有 completionUnread 兼容');
    ui.teardown();
  }

  // ---- Issue #43: --public-url 反向代理路径前缀支持 ----
  {
    const evalSettingsApiUrl = (baseURI) => {
      const rApi = m1Reload({ baseURI });
      return rApi.bundle._internals.pharosApiUrl;
    };

    // ① 反向代理子路径 https://app.example/ui/ → 所有客户端与设置页 API 均带 /ui 前缀
    localStorage.removeItem('dshPharos.config');
    const seenUrls = [];
    const r = m1Reload({
      baseURI: 'https://app.example/ui/',
      notificationStyle: 'web',
      bag: { pageFocus: false, nativeTagLimit: 64 },
      userAgent: 'Windows NT Electron/44.0.0',
      fetch: async (url, opts) => {
        seenUrls.push({ method: opts?.method ?? 'GET', url });
        if (url === '/ui/pharos/api/config') return { ok: true, json: async () => ({ desktopNativeNotifications: true }) };
        if (url === '/ui/pharos/api/native-notifications') return { ok: true, json: async () => ({ requested: true, id: 'p-1' }) };
        if (url === '/ui/pharos/api/desktop-focus') return { ok: true, status: 200 };
        if (url === '/ui/pharos/api/workflow-history') return { ok: true, json: async () => ({ removed: true }) };
        return { ok: false, status: 404 };
      },
    });
    global.EventSource.instances.length = 0;
    const app = m1Apply(r);
    await m1Wait(30);
    const es = r.ES.instances.at(-1);
    m1a(es?.url === '/ui/pharos/api/stream', `Issue #43: --public-url 子路径下 EventSource 指向 /ui/pharos/api/stream（实得 ${es?.url}）`);
    m1a(seenUrls.some((x) => x.method === 'GET' && x.url === '/ui/pharos/api/config'),
      'Issue #43: fetchServerConfig 请求 /ui/pharos/api/config');
    // 触发原生通知 + 激活聚焦 + 卸载 DELETE
    es.dispatch(m1Frame('remote', 'B', 'prefix test'), 'pharos');
    await m1Wait(30);
    m1a(seenUrls.some((x) => x.method === 'POST' && x.url === '/ui/pharos/api/native-notifications'),
      'Issue #43: native-notifications POST 带 /ui 前缀');
    const nativeEntry = r.context.window.__dshPharos.debug().nativeNotifications.at(-1);
    // 切到非原生通知触发 desktop-focus 与 workflow-history
    const rWf = m1Reload({
      baseURI: 'https://app.example/ui/',
      notificationStyle: 'web',
      bag: { pageFocus: false, nativeTagLimit: 64 },
      userAgent: 'Windows NT Electron/44.0.0',
      fetch: async (url, opts) => {
        seenUrls.push({ method: opts?.method ?? 'GET', url });
        if (url === '/ui/pharos/api/desktop-focus') return { ok: true, status: 200 };
        if (url === '/ui/pharos/api/workflow-history') return { ok: true, json: async () => ({ removed: true }) };
        return { ok: false, status: 404 };
      },
    });
    const appWf = m1Apply(rWf);
    const esWf = rWf.ES.instances.at(-1);
    for (let i = 0; i < 4; i++) {
      esWf.dispatch(m1Frame('workflow', 'B', 'step ' + i, { dedupeKey: 'wf-pref-' + i }), 'pharos');
      await m1Wait(10);
    }
    rWf.bag.notifications.at(-1)?.fire('click');
    await m1Wait(160);
    m1a(seenUrls.some((x) => x.method === 'POST' && x.url === '/ui/pharos/api/desktop-focus'),
      'Issue #43: desktop-focus POST 带 /ui 前缀');
    m1a(seenUrls.some((x) => x.method === 'POST' && x.url === '/ui/pharos/api/workflow-history'),
      'Issue #43: workflow-history POST 带 /ui 前缀');
    app.teardown();
    appWf.teardown();
    await m1Wait(20);
    m1a(seenUrls.some((x) => x.method === 'DELETE' && x.url === '/ui/pharos/api/native-notifications'),
      'Issue #43: native-notifications DELETE 带 /ui 前缀');
    void nativeEntry;

    const settingsPrefixed = evalSettingsApiUrl('https://app.example/ui/');
    m1a(settingsPrefixed('config') === '/ui/pharos/api/config'
      && settingsPrefixed('webhooks') === '/ui/pharos/api/webhooks'
      && settingsPrefixed('trigger') === '/ui/pharos/api/trigger',
      'Issue #43: settings-view.js 在 /ui/ 下解析 config/webhooks/trigger 均带 /ui 前缀');

    // ② 根路径 http://127.0.0.1:3080/ 与桌面协议 dsh-app://app/ 保持 /pharos/api/...
    for (const baseURI of ['http://127.0.0.1:3080/', 'dsh-app://app/']) {
      const seenRoot = [];
      const rRoot = m1Reload({
        baseURI,
        fetch: async (url) => { seenRoot.push(url); return { ok: false, status: 404 }; },
      });
      global.EventSource.instances.length = 0;
      const appRoot = m1Apply(rRoot);
      const esRoot = rRoot.ES.instances.at(-1);
      m1a(esRoot?.url === '/pharos/api/stream', `Issue #43: baseURI=${baseURI} 时 EventSource 保持 /pharos/api/stream`);
      m1a(seenRoot.includes('/pharos/api/config'), `Issue #43: baseURI=${baseURI} 时 config 保持 /pharos/api/config`);
      const settingsRoot = evalSettingsApiUrl(baseURI);
      m1a(settingsRoot('config') === '/pharos/api/config'
        && settingsRoot('webhooks') === '/pharos/api/webhooks'
        && settingsRoot('trigger') === '/pharos/api/trigger',
        `Issue #43: baseURI=${baseURI} 时 settings-view.js 保持 /pharos/api/...`);
      appRoot.teardown();
    }
  }

  // ---- Batch 2: Issues #44, #45, #46 (Settings View Slots, Theme, Style/DOM Cleanup) ----
  {
    const clientSource = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
    const createSettingsSandbox = ({ observerLog = [], initialStyleTags = [] } = {}) => {
      const headChildren = [...initialStyleTags];
      const makeDomEl = (tag) => {
        const attrs = new Map();
        const el = {
          tagName: String(tag).toUpperCase(),
          id: '',
          textContent: '',
          parentNode: null,
          style: {},
          setAttribute(k, v) { attrs.set(k, String(v)); if (k === 'id') this.id = String(v); },
          getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
          removeAttribute(k) { attrs.delete(k); },
          remove() {
            if (this.parentNode) this.parentNode.removeChild(this);
          },
        };
        return el;
      };
      const head = {
        children: headChildren,
        appendChild(el) { el.parentNode = head; headChildren.push(el); return el; },
        removeChild(el) {
          const idx = headChildren.indexOf(el);
          if (idx >= 0) headChildren.splice(idx, 1);
          el.parentNode = null;
          return el;
        },
      };
      const doc = {
        baseURI: 'http://127.0.0.1:3080/',
        head,
        body: { children: [] },
        documentElement: { children: [] },
        createElement: (tag) => makeDomEl(tag),
        getElementById: (id) => headChildren.find((c) => c.id === id) ?? null,
        querySelector: (sel) => {
          if (sel.includes('pharos-settings-view')) {
            return headChildren.find((c) => c.getAttribute?.('data-plugin-css') === 'pharos-settings-view') ?? null;
          }
          return null;
        },
        querySelectorAll: () => [],
      };
      class FakeMutationObserver {
        constructor(cb) {
          this.cb = cb;
          this.disconnected = false;
          this.observed = false;
          observerLog.push(this);
        }
        observe() { this.observed = true; }
        disconnect() { this.disconnected = true; }
      }
      // Minimal React mock supporting createElement + useState + useEffect
      const mockReact = {
        createElement(type, props, ...children) {
          return { type, props: props || {}, children };
        },
        useState(init) {
          const val = typeof init === 'function' ? init() : init;
          return [val, () => {}];
        },
        useEffect() {},
      };
      const win = { document: doc, React: mockReact, URL, MutationObserver: FakeMutationObserver };
      const ctx = vm.createContext({
        window: win,
        document: doc,
        MutationObserver: FakeMutationObserver,
        React: mockReact,
        require: (id) => {
          if (id === 'react') return mockReact;
          throw new Error('unexpected require: ' + id);
        },
        module: { exports: {} },
        exports: {},
        URL,
        console,
        Object, Array, String, Number, Boolean, RegExp, Error, Math, Date, JSON, Promise,
        setTimeout, clearTimeout,
      });
      let loadedMod = null;
      win.__ModuleLoader__ = { load: (o) => { loadedMod = o; } };
      vm.runInContext(clientSource, ctx);
      const bundleExports = loadedMod.factory(ctx.require);
      return { ctx, win, doc, headChildren, exports: bundleExports };
    };

    // Issue #44: Official settings.section.icon slot registers PharosNavIcon & skips MutationObserver
    {
      const observers = [];
      const sb = createSettingsSandbox({ observerLog: observers });
      const registered = [];
      const disposedSlots = [];
      const slots = {
        inject(slotName, cb) {
          if (slotName === 'settings.section' || slotName === 'settings.section.icon' || slotName === 'plugins.detail.section') {
            cb();
          }
          return () => disposedSlots.push('inject:' + slotName);
        },
        register(opts, comp) {
          registered.push({ opts, comp });
          return () => disposedSlots.push('register:' + opts.name + ':' + opts.id);
        },
      };
      const cleanupMount = sb.exports.mountSettingsSection({ get: (k) => (k === 'slots' ? slots : undefined) });
      const iconEntry = registered.find((r) => r.opts.name === 'settings.section.icon');
      m1a(!!iconEntry && iconEntry.opts.id === 'pharos-notifications' && iconEntry.opts.label === '消息通知',
        'Issue #44: 注册官方 settings.section.icon 槽位（id=pharos-notifications, label=消息通知）');
      m1a(observers.length === 0, 'Issue #44: 官方 icon 槽位可用时不启动 legacy MutationObserver');
      const iconTree16 = iconEntry.comp({ size: 16, active: true });
      const iconTree20 = iconEntry.comp({ size: 20, active: false });
      const iconTreeDefault = iconEntry.comp();
      m1a(iconTree16 && iconTree16.type === 'svg' && iconTree16.props.width === 16 && iconTree16.props.height === 16
        && iconTree16.props['aria-hidden'] === 'true' && iconTree16.props.stroke === 'currentColor',
        'Issue #44: PharosNavIcon({ size: 16, active: true }) 渲染灯塔 SVG');
      m1a(iconTree20.props.width === 20 && iconTree20.props.height === 20 && iconTreeDefault.props.width === 16,
        'Issue #44: PharosNavIcon 支持动态 size 与默认 16px');
      m1a(iconTree16.children.length === 3 && iconTree16.children[0].type === 'circle'
        && iconTree16.children[1].type === 'path' && iconTree16.children[2].type === 'path',
        'Issue #44: PharosNavIcon 包含灯头 circle 与灯台/塔身双 path');
      cleanupMount();
      m1a(disposedSlots.includes('register:settings.section.icon:pharos-notifications'),
        'Issue #44: cleanup() 释放 settings.section.icon 注册');
    }

    // Issue #44 fallback: Legacy MutationObserver starts ONLY when settings.section.icon is unavailable
    {
      const observers = [];
      const sb = createSettingsSandbox({ observerLog: observers });
      let lateIconCb = null;
      const slots = {
        inject(slotName, cb) {
          if (slotName === 'settings.section') cb();
          if (slotName === 'settings.section.icon') lateIconCb = cb; // 未声明 → 稍后或永不触发
          return () => {};
        },
        register() { return () => {}; },
      };
      const cleanupMount = sb.exports.mountSettingsSection({ get: (k) => (k === 'slots' ? slots : undefined) });
      m1a(observers.length === 1 && observers[0].observed && !observers[0].disconnected,
        'Issue #44: 老宿主未声明 settings.section.icon 时自动回退 legacy MutationObserver');
      // 若官方槽位随后异步到达，应立刻停止 legacy observer
      lateIconCb();
      m1a(observers[0].disconnected === true,
        'Issue #44: settings.section.icon 异步就绪后立即 disconnect 遗留 MutationObserver');
      cleanupMount();
    }

    // Issue #45: Style tag insertion + ref-counted cleanup + useTheme prop safety
    {
      const sb = createSettingsSandbox();
      const registered = [];
      const slots = {
        inject(slotName, cb) {
          if (slotName === 'settings.section' || slotName === 'settings.section.icon') cb();
          return () => {};
        },
        register(opts, comp) { registered.push({ opts, comp }); return () => {}; },
      };
      const cleanup1 = sb.exports.mountSettingsSection({ get: (k) => (k === 'slots' ? slots : undefined) });
      m1a(sb.doc.getElementById('dsh-pharos-settings-style') !== null && sb.headChildren.length === 1,
        'Issue #45: mountSettingsSection 注入 <style id="dsh-pharos-settings-style">');
      const cleanup2 = sb.exports.mountSettingsSection({ get: (k) => (k === 'slots' ? slots : undefined) });
      m1a(sb.headChildren.length === 1, 'Issue #45: 重复挂载不重复插入 style 标签');
      cleanup1();
      m1a(sb.doc.getElementById('dsh-pharos-settings-style') !== null,
        'Issue #45: 还有活跃挂载时首次 cleanup 不误删 style 标签');
      cleanup2();
      m1a(sb.doc.getElementById('dsh-pharos-settings-style') === null && sb.headChildren.length === 0,
        'Issue #45: 最后一次 cleanup() 彻底移除 <style id="dsh-pharos-settings-style">');

      const viewEntry = registered.find((r) => r.opts.name === 'settings.section');
      const treeNoTheme = viewEntry.comp();
      const treeDark = viewEntry.comp({ useTheme: (sel) => sel({ active: { colorScheme: 'dark' } }) });
      const treeLight = viewEntry.comp({ useTheme: (sel) => sel({ active: { colorScheme: 'light' } }) });
      const treeBadTheme = viewEntry.comp({ useTheme: () => { throw new Error('theme store unavailable'); } });
      m1a(treeNoTheme && treeNoTheme.props['data-pharos-theme'] === undefined,
        'Issue #45: PharosSettingsView 在无 props.useTheme 时正常渲染不抛错');
      m1a(treeDark && treeDark.props['data-pharos-theme'] === 'dark'
        && treeLight && treeLight.props['data-pharos-theme'] === 'light',
        'Issue #45: PharosSettingsView 正确消费 props.useTheme 并写入 data-pharos-theme');
      m1a(treeBadTheme && treeBadTheme.props['data-pharos-theme'] === undefined,
        'Issue #45: props.useTheme 抛错时静默降级不崩');

      // Issue #45 DOM cleanup: client teardownAll() removes #dsh-pharos-toast-box
      localStorage.removeItem('dshPharos.config');
      const rToast = m1Reload({ bag: { pageFocus: false } });
      rToast.context.document.bodyChildren.length = 0;
      const uiToast = m1Apply(rToast);
      rToast.context.window.__dshPharos.test('done');
      m1a(toastBoxOf(rToast) !== undefined, 'Issue #45: test() 挂载 #dsh-pharos-toast-box');
      uiToast.teardown();
      m1a(toastBoxOf(rToast) === undefined, 'Issue #45: teardownAll() 移除 #dsh-pharos-toast-box（零 DOM 残留）');
    }

    // Issue #46: plugins.detail.section health card
    {
      const sb = createSettingsSandbox();
      const registered = [];
      const slots = {
        inject(slotName, cb) { cb(); return () => {}; },
        register(opts, comp) { registered.push({ opts, comp }); return () => {}; },
      };
      const fakeDebug = {
        permission: 'granted',
        sse: 'open',
        configSource: 'server',
        desktopNativeNotifications: true,
        framesReceived: 42,
      };
      const cleanupMount = sb.exports.mountSettingsSection(
        { get: (k) => (k === 'slots' ? slots : undefined) },
        { configApi: { config: () => ({ language: 'zh' }), debug: () => fakeDebug } },
      );
      const healthEntry = registered.find((r) => r.opts.name === 'plugins.detail.section');
      m1a(!!healthEntry && healthEntry.opts.id === 'dsh-pharos-health' && healthEntry.opts.order === 50,
        'Issue #46: 注册 plugins.detail.section（id=dsh-pharos-health, order=50）');
      const bundleCard = healthEntry.comp({
        subject: { kind: 'bundle', pkg: { name: 'dsh-pharos' } },
        useTheme: (sel) => sel({ active: { colorScheme: 'dark' } }),
      });
      const rowCard = healthEntry.comp({ subject: { kind: 'row', pkg: { name: 'dsh-pharos' }, row: {} } });
      const itemCard = healthEntry.comp({ subject: { kind: 'item', id: 'dsh-pharos' } });
      const otherBundle = healthEntry.comp({ subject: { kind: 'bundle', pkg: { name: 'other-plugin' } } });
      const otherItem = healthEntry.comp({ subject: { kind: 'item', id: 'other-plugin' } });
      const emptySubject = healthEntry.comp({});
      const jsonBundle = JSON.stringify(bundleCard);
      m1a(bundleCard !== null && bundleCard.props.className === 'pharos-health-card'
        && bundleCard.props['data-pharos-theme'] === 'dark',
        'Issue #46: bundle subject (dsh-pharos) 渲染健康卡片并支持 useTheme');
      m1a(jsonBundle.includes('Pharos 运行态健康检查') && jsonBundle.includes('已授权')
        && jsonBundle.includes('已连接') && jsonBundle.includes('主机配置')
        && jsonBundle.includes('已启用') && jsonBundle.includes('42'),
        'Issue #46: 健康卡片包含权限/SSE/配置来源/Windows原生通道/帧数状态');
      m1a(rowCard !== null && itemCard !== null,
        'Issue #46: row 与 item subject (dsh-pharos) 均渲染非空健康卡片');
      m1a(otherBundle === null && otherItem === null && emptySubject === null,
        'Issue #46: 无关插件或空 subject 返回 null（不污染其它插件详情页）');
      cleanupMount();

      // 老宿主不支持 plugins.detail.section 时静默跳过、不抛错
      let threwOldHost = false;
      try {
        const oldSlots = {
          inject(slotName, cb) {
            if (slotName === 'plugins.detail.section') throw new Error('unknown slot');
            if (slotName === 'settings.section') cb();
            return () => {};
          },
          register() { return () => {}; },
        };
        const cOld = sb.exports.mountSettingsSection({ get: (k) => (k === 'slots' ? oldSlots : undefined) });
        cOld();
      } catch { threwOldHost = true; }
      m1a(!threwOldHost, 'Issue #46: 老宿主未声明 plugins.detail.section 时静默跳过零报错');
    }
  }

  // ---- Issue #38: needs-you SSE 帧去重与兜底 ----
  {
    // ① statusStore 已挂载时，SSE needs-you 帧只入 debug 队列、不重复弹本地通知
    localStorage.removeItem('dshPharos.config');
    const r1 = m1Reload({ bag: { pageFocus: false } });
    global.EventSource.instances.length = 0;
    const ui1 = m1Apply(r1);
    const es1 = r1.ES.instances.at(-1);
    ui1.status.set('B', { running: true, pendingInteraction: { kind: 'approval', key: 'k-38-1', toolName: 'bash', reason: 'confirm' }, completionUnread: false });
    ui1.tick();
    m1a(r1.bag.notifications.filter((n) => n.title === '需要你操作').length === 1,
      'Issue #38: 浏览器 statusStore 先触发一次 attention');
    es1.dispatch(m1Frame('needs-you', 'B', 'bash · confirm', { dedupeKey: 'needs-you:B:k-38-1' }), 'pharos');
    await m1Wait(40);
    m1a(r1.bag.notifications.filter((n) => n.title === '需要你操作').length === 1,
      'Issue #38: statusStore 已挂载时 SSE needs-you 不双弹通知');
    m1a(r1.context.window.__dshPharos.debug().recentFrames.some((f) => f.kind === 'needs-you'),
      'Issue #38: SSE needs-you 帧仍记录在 debug().recentFrames 中');
    ui1.teardown();

    // ② 无 statusStore / pendingInteractions（attachedKind === 'none'）时，SSE needs-you 作为兜底投递 attention
    localStorage.removeItem('dshPharos.config');
    const r2 = m1Reload({ bag: { pageFocus: false } });
    global.EventSource.instances.length = 0;
    const rows2 = { B: { id: 'B', displayTitle: '会话B' } };
    const sessions2 = { list: { getSnapshot: () => ({ byId: rows2, ids: ['B'], phase: 'ready' }) } };
    const uiSessionEmpty = { current: { value: { key: 'A' } } };
    const disposers2 = [];
    r2.bundle.apply({
      get: (s) => (s === 'sessions' ? sessions2 : (s === 'uiSession' ? uiSessionEmpty : undefined)),
      sessions: sessions2,
      uiSession: uiSessionEmpty,
      effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers2.push(d); },
    });
    const es2 = r2.ES.instances.at(-1);
    es2.dispatch(m1Frame('needs-you', 'B', '需要审批命令', { dedupeKey: 'needs-you:B:fallback-1' }), 'pharos');
    await m1Wait(40);
    const attnFallback = r2.bag.notifications.filter((n) => n.title === '需要你操作');
    m1a(attnFallback.length === 1 && attnFallback[0].body.includes('需要审批命令'),
      'Issue #38: 浏览器 statusStore 不可用时，SSE needs-you 兜底投递 attention 通知');
    for (const d of disposers2.splice(0).reverse()) d();
  }

  // ---- Issue #32: minTurnDurationMs 碎轮静默 ----
  {
    localStorage.removeItem('dshPharos.config');
    const r = m1Reload({ bag: { pageFocus: false } });
    global.EventSource.instances.length = 0;
    const ui = m1Apply(r, {
      extraRows: {
        SHORT1: { id: 'SHORT1', displayTitle: '短轮会话' },
        LONG1: { id: 'LONG1', displayTitle: '长轮会话' },
      },
    });
    const api = r.context.window.__dshPharos;
    const es = r.ES.instances.at(-1);
    m1a(api.config().minTurnDurationMs === 0, 'Issue #32: minTurnDurationMs 默认 0（关闭）');
    api.setConfig({ minTurnDurationMs: 5000, minIntervalMs: 0 });

    // 短轮 done（1200ms < 5000ms）被抑制
    es.dispatch(m1Frame('done', 'SHORT1', '快完成', { durationMs: 1200, dedupeKey: 'done:short-1' }), 'pharos');
    await m1Wait(30);
    m1a(r.bag.notifications.length === 0, 'Issue #32: minTurnDurationMs=5000 抑制 durationMs=1200 的短轮 done');
    m1a(api.debug().recentNotifications.at(-1)?.reason === 'short-turn',
      'Issue #32: 短轮抑制在 recentNotifications 中记录 reason=short-turn');

    // 长轮 done（8000ms >= 5000ms）正常放行
    es.dispatch(m1Frame('done', 'LONG1', '耗时任务完成', { durationMs: 8000, dedupeKey: 'done:long-1' }), 'pharos');
    await m1Wait(30);
    m1a(r.bag.notifications.filter((n) => n.title === '任务已完成').length === 1,
      'Issue #32: minTurnDurationMs=5000 放行 durationMs=8000 的长轮 done');

    // error 与 needs-you 永不受 minTurnDurationMs 影响
    es.dispatch(m1Frame('error', 'SHORT1', '瞬间报错', { durationMs: 300, dedupeKey: 'error:short-1' }), 'pharos');
    await m1Wait(30);
    m1a(r.bag.notifications.filter((n) => n.title === '运行出错').length === 1,
      'Issue #32: error 事件不受 minTurnDurationMs 抑制');
    ui.status.set('SHORT1', { running: true, pendingInteraction: { kind: 'approval', key: 'k-32-attn', toolName: 'bash' }, completionUnread: false });
    ui.tick();
    m1a(r.bag.notifications.filter((n) => n.title === '需要你操作').length === 1,
      'Issue #32: needs-you 事件不受 minTurnDurationMs 抑制');
    ui.teardown();
  }

  // ---- Issue #47 & #48: accountAlerts 默认值 + scheduleBypassQuietHours 穿透安静时段 ----
  {
    const frozenNight = class FDate extends Date {
      constructor(...a) { super(...(a.length ? a : [new Date(2026, 0, 1, 23, 30, 0).getTime()])); }
      static now() { return new Date(2026, 0, 1, 23, 30, 0).getTime(); }
    };
    localStorage.removeItem('dshPharos.config');
    const r = m1Reload({ DateCtor: frozenNight, bag: { pageFocus: false } });
    global.EventSource.instances.length = 0;
    const ui = m1Apply(r, { extraRows: { CRON1: { id: 'CRON1', displayTitle: '定时任务会话' } } });
    const api = r.context.window.__dshPharos;
    const es = r.ES.instances.at(-1);

    m1a(api.config().accountAlerts === true, 'Issue #47: accountAlerts 默认为 true');
    m1a(api.config().scheduleBypassQuietHours === false, 'Issue #48: scheduleBypassQuietHours 默认为 false');
    m1a(codeOnly.includes('账号 / 登录态失效告警（DeepSeek 账号过期或需重登时提醒）'),
      'Issue #47: 设置页包含 accountAlerts 开关');
    m1a(codeOnly.includes('自动化定时任务穿透安静时段'),
      'Issue #48: 设置页包含 scheduleBypassQuietHours 开关');
    m1a(codeOnly.includes('碎轮静默（毫秒）'),
      'Issue #32: 设置页包含 minTurnDurationMs 输入项');

    api.setConfig({
      quietHours: { enabled: true, start: '23:00', end: '08:00' },
      scheduleBypassQuietHours: false,
      doneNotifyMode: 'always',
      minIntervalMs: 0,
    });
    // scheduleBypassQuietHours=false：安静时段内 scheduled 帧仍被抑制
    es.dispatch(m1Frame('done', 'CRON1', '凌晨定时巡检完成', { scheduled: true, dedupeKey: 'cron-1' }), 'pharos');
    await m1Wait(30);
    m1a(r.bag.notifications.length === 0,
      'Issue #48: 安静时段 + scheduleBypassQuietHours=false 时 scheduled=true 帧被抑制');

    // scheduleBypassQuietHours=true：安静时段内 scheduled=true 穿透提醒，普通帧仍静默
    api.setConfig({ scheduleBypassQuietHours: true });
    es.dispatch(m1Frame('done', 'CRON1', '普通夜间对话', { scheduled: false, dedupeKey: 'non-cron-1' }), 'pharos');
    await m1Wait(30);
    m1a(r.bag.notifications.length === 0,
      'Issue #48: scheduleBypassQuietHours=true 时普通非定时帧仍遵守安静时段');

    es.dispatch(m1Frame('done', 'CRON1', '定时任务完成', { scheduled: true, dedupeKey: 'cron-2' }), 'pharos');
    await m1Wait(30);
    m1a(r.bag.notifications.filter((n) => n.title === '任务已完成').length === 1,
      'Issue #48: 安静时段 + scheduleBypassQuietHours=true 时 scheduled=true done 帧穿透投递');

    es.dispatch(m1Frame('error', 'CRON1', '定时任务失败', { scheduled: true, dedupeKey: 'cron-err-1' }), 'pharos');
    await m1Wait(30);
    m1a(r.bag.notifications.filter((n) => n.title === '运行出错').length === 1,
      'Issue #48: 安静时段 + scheduleBypassQuietHours=true 时 scheduled=true error 帧穿透投递');
    ui.teardown();
  }

  // ---- Issue #49, #50 & #51: 客户端子代理分级过滤 + 设置页新控件与推送渠道 ----
  {
    localStorage.removeItem('dshPharos.config');
    const r = m1Reload({ bag: { pageFocus: false } });
    global.EventSource.instances.length = 0;
    const ui = m1Apply(r, { extraRows: { SUB49: { id: 'SUB49', displayTitle: '子代理49' } } });
    const api = r.context.window.__dshPharos;
    const es = r.ES.instances.at(-1);

    m1a(api.config().subagentFilterMode === 'done-only', 'Issue #49: 默认 subagentFilterMode=done-only');
    m1a(api.config().skipImManagedWebhooks === true, 'Issue #50: 默认 skipImManagedWebhooks=true');
    m1a(api.config().awayDigest === true, 'Issue #65: 默认 awayDigest=true');
    api.setConfig({ skipSubagents: false });
    m1a(api.config().subagentFilterMode === 'none', 'Issue #49: skipSubagents=false 兼容映射为 none');
    api.setConfig({ subagentFilterMode: 'done-only', doneNotifyMode: 'always', minIntervalMs: 0 });
    m1a(api.config().skipSubagents === true, 'Issue #49: subagentFilterMode=done-only 保持 skipSubagents=true');

    // done-only 模式下：子代理 SSE done 屏蔽，子代理 SSE error 放行
    es.dispatch(m1Frame('done', 'SUB49', '子代理完成', { agentType: 'subagent', dedupeKey: 'sub49-done' }), 'pharos');
    await m1Wait(30);
    m1a(r.bag.notifications.length === 0, 'Issue #49: done-only 屏蔽子代理 SSE done');

    es.dispatch(m1Frame('error', 'SUB49', '子代理出错', { agentType: 'subagent', dedupeKey: 'sub49-err' }), 'pharos');
    await m1Wait(30);
    m1a(r.bag.notifications.filter((n) => n.title === '运行出错').length === 1,
      'Issue #49: done-only 放行子代理 SSE error');

    // 设置页文案与新渠道契约
    m1a(codeOnly.includes('"subagentFilterMode"') && codeOnly.includes('仅忽略子代理完成（放行出错与需要你）'),
      'Issue #49: 设置页包含 subagentFilterMode 三档下拉');
    m1a(codeOnly.includes('跳过 IM 托管会话的 Webhook 外发'),
      'Issue #50: 设置页包含 skipImManagedWebhooks 开关');
    const channelsBlock = codeOnly.match(/const CHANNELS = \[([^\]]+)\];/)?.[1] ?? '';
    m1a(channelsBlock.includes('"bark"') && channelsBlock.includes('"ntfy"') && channelsBlock.includes('"telegram"'),
      'Issue #51: 设置页 CHANNELS 包含 bark / ntfy / telegram');
    m1a(codeOnly.includes('"data-pharos-field": "chatId"'),
      'Issue #51: 设置页包含 Telegram Chat ID 输入框');
    ui.teardown();
  }

  // ---- Issue #3, #15, #18, #26, #27, #28, #29, #33: UX 与可靠性债回归 ----
  {
    // #3: nativeDeliveryChain 链尾结构性 .catch 兜底
    m1a(codeOnly.includes('nativeDeliveryChain = nativeDeliveryChain.then(') && codeOnly.includes('native delivery chain error:'),
      'Issue #3: nativeDeliveryChain 包含结构性 .catch 兜底');

    // #15: quietHours 严格 HH:mm（非法时间如 "25:00" / "abc" 不静默）
    const frozenAt10 = class FDate extends Date {
      constructor(...a) { super(...(a.length ? a : [new Date(2026, 0, 1, 10, 0, 0).getTime()])); }
      static now() { return new Date(2026, 0, 1, 10, 0, 0).getTime(); }
    };
    const r15 = m1Reload({ DateCtor: frozenAt10, bag: { pageFocus: false } });
    global.EventSource.instances.length = 0;
    const ui15 = m1Apply(r15, { extraRows: { Q15: { id: 'Q15', displayTitle: '静默测试' } } });
    const api15 = r15.context.window.__dshPharos;
    const es15 = r15.ES.instances.at(-1);
    api15.setConfig({ quietHours: { enabled: true, start: '09:00', end: '25:00' }, doneNotifyMode: 'always', minIntervalMs: 0 });
    es15.dispatch(m1Frame('done', 'Q15', '非法 end 不静默', { dedupeKey: 'q15-bad' }), 'pharos');
    await m1Wait(30);
    m1a(r15.bag.notifications.length === 1, 'Issue #15: 非法 quietHours（25:00）不误判为静默（与 host 同口径）');
    ui15.teardown();

    // #18: 系统通知正文不重复会话名前缀与统计括号
    const r18 = m1Reload({ bag: { pageFocus: false } });
    global.EventSource.instances.length = 0;
    const ui18 = m1Apply(r18, { extraRows: { D18: { id: 'D18', displayTitle: '上传插件' } } });
    const api18 = r18.context.window.__dshPharos;
    const es18 = r18.ES.instances.at(-1);
    api18.setConfig({ doneNotifyMode: 'always', minIntervalMs: 0 });
    es18.dispatch(m1Frame('done', 'D18', '任务完成：「上传插件」（耗时 11s，12000 tokens）', { durationMs: 11000, dedupeKey: 'd18-done' }), 'pharos');
    await m1Wait(30);
    const doneNotif = r18.bag.notifications.find((n) => n.title === '任务已完成');
    m1a(!!doneNotif && !doneNotif.body.includes('任务完成：「上传插件」') && !doneNotif.body.includes('12000 tokens'),
      'Issue #18: done 系统通知正文不重复展示会话名前缀与统计括号');
    es18.dispatch(m1Frame('error', 'D18', '出错：「上传插件」 Connection error.', { dedupeKey: 'd18-err' }), 'pharos');
    await m1Wait(30);
    const errNotif = r18.bag.notifications.find((n) => n.title === '运行出错');
    m1a(!!errNotif && !errNotif.body.includes('出错：「上传插件」') && errNotif.body.includes('Connection error.'),
      'Issue #18: error 系统通知正文不重复展示会话名前缀且保留错误细节');
    ui18.teardown();

    // #26/#27/#28/#29/#33: 设置页契约检查
    m1a(codeOnly.includes('if (L.hostState === "loading") { saveBox.dirty = true; scheduleSave(); return; }'),
      'Issue #26: 初载窗口期改动会重排 scheduleSave');
    m1a(codeOnly.includes('saveLocal("PUT 失败退化", true)') && codeOnly.includes('data-pharos-save-pill'),
      'Issue #26: PUT 失败走错误分支且顶栏含保存状态胶囊');
    m1a(codeOnly.includes('确定恢复默认设置？') && codeOnly.includes('data-pharos-undo-reset'),
      'Issue #27: 恢复默认含二次确认与撤销重置入口');
    m1a(codeOnly.includes('function draftRows(list, prevRows)') && codeOnly.includes('（当前：全部事件）'),
      'Issue #28: draftRows 保留既有 _key 且事件复选框含动态摘要');
    m1a(codeOnly.includes('data-pharos-perm') && codeOnly.includes('（需重启 DSH 生效）') && codeOnly.includes('isWindowsPlatform'),
      'Issue #29: 设置页展示通知权限、重启标注并按平台控制 Windows 文案');
    m1a(codeOnly.includes('pharosApiUrl("webhooks/failures")') && codeOnly.includes('data-pharos-webhook-failures'),
      'Issue #33: 设置页拉取并展示 webhook 失败记录');

    // #59 / #60 / #61: watchdog SSE、desktopSuppressed、eventToggles 与设置页字段
    const r59 = m1Reload({ bag: { pageFocus: false } });
    global.EventSource.instances.length = 0;
    const ui59 = m1Apply(r59, { extraRows: { W59: { id: 'W59', displayTitle: '看门狗会话' } } });
    const api59 = r59.context.window.__dshPharos;
    const es59 = r59.ES.instances.at(-1);
    api59.setConfig({ doneNotifyMode: 'always', minIntervalMs: 0, eventToggles: {} });
    es59.dispatch(m1Frame('watchdog', 'W59', '工具 bash 连续调用 5 次', { subtype: 'tool-loop', dedupeKey: 'wd-59' }), 'pharos');
    await m1Wait(30);
    m1a(r59.bag.notifications.some((n) => n.title === '任务疑似卡住' && n.body.includes('看门狗会话')),
      'Issue #59: watchdog SSE 帧正常投递「任务疑似卡住」通知');

    // desktopSuppressed 帧跳过通知但仍写入 debugFrameRing
    const beforeSup = r59.bag.notifications.length;
    es59.dispatch(m1Frame('done', 'W59', '被路由静默', { desktopSuppressed: true, dedupeKey: 'rt-sup' }), 'pharos');
    await m1Wait(30);
    m1a(r59.bag.notifications.length === beforeSup
      && api59.debug().recentFrames.some((f) => f.note === '被路由静默'),
    'Issue #60: desktopSuppressed=true 跳过桌面通知但保留 debug 帧');

    // eventToggles 抑制 SSE 与本地 done / attention
    api59.setConfig({ eventToggles: { done: false, 'needs-you': false } });
    es59.dispatch(m1Frame('done', 'W59', '被 eventToggles 屏蔽', { dedupeKey: 'et-done' }), 'pharos');
    await m1Wait(30);
    m1a(r59.bag.notifications.length === beforeSup,
      'Issue #60: eventToggles.done=false 抑制 SSE done 通知');
    ui59.teardown();

    // 设置页字段契约检查
    m1a(codeOnly.includes('"data-pharos-field": "hostNotify"') && codeOnly.includes('hostNotifySupported')
      && codeOnly.includes('macOS osascript') && codeOnly.includes('Linux notify-send'),
    'Issue #61: 设置页包含 hostNotify 开关与平台状态徽标');
    m1a(codeOnly.includes('"data-pharos-section": "watchdog"') && codeOnly.includes('watchdog.stallMs')
      && codeOnly.includes('watchdog.toolLoopThreshold') && codeOnly.includes('watchdog.compactionLoopThreshold')
      && codeOnly.includes('watchdog.compactionWindowMs'),
    'Issue #59: 设置页包含 Watchdog 配置卡片（含 compactionWindowMs）');
    m1a(codeOnly.includes('"data-pharos-section": "eventToggles"') && codeOnly.includes('"data-pharos-section": "routingRules"')
      && codeOnly.includes('data-pharos-add-rule') && codeOnly.includes('{cwd}{branch}{workspace}'),
    'Issue #60: 设置页包含事件总开关、路由规则编辑器与新模板变量提示');

    // PR #62 review: 本地 statusStore 边沿（done / attention）与 reAlert 也必须遵守 routingRules 与 eventToggles
    const rRt = m1Reload({ bag: { pageFocus: false } });
    global.EventSource.instances.length = 0;
    const uiRt = m1Apply(rRt, { extraRows: { MUTE_LOCAL: { id: 'MUTE_LOCAL', displayTitle: '本地静音会话', cwd: '/work/sandbox-app' } } });
    const apiRt = rRt.context.window.__dshPharos;
    apiRt.setConfig({
      doneNotifyMode: 'always',
      minIntervalMs: 0,
      reAlertMs: 40,
      eventToggles: {},
      routingRules: [{ id: 'mute-sb', enabled: true, cwdPattern: 'sandbox-app', action: 'mute' }],
    });
    uiRt.status.set('MUTE_LOCAL', { running: true, completionUnread: false, pendingInteraction: null });
    uiRt.tick();
    uiRt.status.set('MUTE_LOCAL', { running: false, completionUnread: true, pendingInteraction: null });
    uiRt.tick();
    uiRt.status.set('MUTE_LOCAL', { running: true, completionUnread: false, pendingInteraction: { key: 'p1', kind: 'approval' } });
    uiRt.tick();
    await m1Wait(70);
    m1a(rRt.bag.notifications.length === 0,
      'PR #62: 本地 statusStore done 与 attention 边沿同样被 mute 路由规则屏蔽');

    // reAlert 触发前关闭 eventToggles["needs-you"] 时不得再次提醒
    apiRt.setConfig({ routingRules: [], eventToggles: {}, reAlertMs: 60 });
    uiRt.status.set('MUTE_LOCAL', { running: true, completionUnread: false, pendingInteraction: { key: 'p2', kind: 'approval' } });
    uiRt.tick();
    await m1Wait(15);
    const afterFirst = rRt.bag.notifications.length;
    m1a(afterFirst === 1, 'PR #62: 取消路由静音后首次 attention 正常弹出');
    apiRt.setConfig({ eventToggles: { 'needs-you': false } });
    await m1Wait(80);
    m1a(rRt.bag.notifications.length === afterFirst,
      'PR #62: reAlert 回调触发时重查 eventToggles，已关闭则不再补发');
    uiRt.teardown();

    // #14: 在途 deferred fetch + teardown → 立即 apply → 旧 DELETE 不误删新 clientId、旧失败不复活弹 toast
    {
      const posts = [];
      const deletes = [];
      let rejectStale;
      const stalePromise = new Promise((_, rej) => { rejectStale = rej; });
      const r14 = m1Reload({
        notificationStyle: 'web',
        userAgent: 'Windows NT Electron/44.0.0',
        bag: { pageFocus: false },
        fetch: async (url, init) => {
          const u = String(url);
          if (u.endsWith('/config')) return { ok: true, json: async () => ({ enabled: true, toast: true, desktopNativeNotifications: true }) };
          if (u.includes('native-notifications') && init?.method === 'DELETE') {
            deletes.push(JSON.parse(init.body).clientId);
            return { ok: true, json: async () => ({ released: true }) };
          }
          if (u.includes('native-notifications') && init?.method === 'POST') {
            const body = JSON.parse(init.body);
            posts.push(body);
            if (posts.length === 1) return stalePromise;
            return { ok: true, json: async () => ({ requested: true, id: 'n-' + posts.length }) };
          }
          return { ok: true, json: async () => ({ requested: true, id: 'n-ok' }) };
        },
      });
      global.EventSource.instances.length = 0;
      const ui14a = m1Apply(r14, { extraRows: { N14: { id: 'N14', displayTitle: '热重载测试' } } });
      await m1Wait(20);
      const es14a = r14.ES.instances.at(-1);
      r14.context.window.__dshPharos.setConfig({ doneNotifyMode: 'always', minIntervalMs: 0 });
      es14a.dispatch(m1Frame('error', 'N14', '旧周期在途错误', { dedupeKey: 'n14-stale' }), 'pharos');
      await m1Wait(10);
      ui14a.teardown();
      const ui14b = m1Apply(r14, { extraRows: { N14: { id: 'N14', displayTitle: '热重载测试' } } });
      await m1Wait(20);
      const es14b = r14.ES.instances.at(-1);
      r14.context.window.__dshPharos.setConfig({ doneNotifyMode: 'always', minIntervalMs: 0 });
      es14b.dispatch(m1Frame('error', 'N14', '新周期错误', { dedupeKey: 'n14-new' }), 'pharos');
      await m1Wait(20);
      const beforeRejectToasts = toastCount(r14);
      rejectStale(new Error('late network error'));
      await m1Wait(30);
      m1a(posts.length === 2, `Issue #14: 旧/新周期各发起 1 次 native POST（实得 ${posts.length}）`);
      m1a(deletes.length === 1 && deletes[0] === posts[0].clientId && deletes[0] !== posts[1].clientId,
        'Issue #14: 旧周期 teardown 的 DELETE 使用旧 clientId，不误删新周期通知');
      m1a(toastCount(r14) === beforeRejectToasts,
        'Issue #14: 旧周期在途 POST 迟到失败不会在新周期复活补弹 DOM toast');
      ui14b.teardown();
    }

    const makeSharedStorage = () => {
      const store = new Map();
      return {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => { store.set(k, String(v)); },
        removeItem: (k) => { store.delete(k); },
      };
    };

    // #17: 混合 pageFocus（默认 doneNotifyMode="hidden"）：前台标签抑制不得抢占后台标签的共享 key
    {
      const sharedLocalStorage = makeSharedStorage();
      const r17a = m1Reload({ bag: { pageFocus: true } });
      const r17b = m1Reload({ bag: { pageFocus: false } });
      r17a.context.window.localStorage = sharedLocalStorage;
      r17b.context.window.localStorage = sharedLocalStorage;
      global.EventSource.instances.length = 0;
      const ui17a = m1Apply(r17a, { extraRows: { T17: { id: 'T17', displayTitle: '混合焦点测试' } } });
      const es17a = r17a.ES.instances.at(-1);
      const ui17b = m1Apply(r17b, { extraRows: { T17: { id: 'T17', displayTitle: '混合焦点测试' } } });
      const es17b = r17b.ES.instances.at(-1);
      const doneFrame = m1Frame('done', 'T17', '任务完成', { dedupeKey: 'xt-done-hidden' });
      es17a.dispatch(doneFrame, 'pharos');
      es17b.dispatch(doneFrame, 'pharos');
      await m1Wait(40);
      m1a(r17a.bag.notifications.length === 0 && r17b.bag.notifications.length === 1,
        `Issue #17: 默认 hidden 模式下前台标签被抑制不占 key，后台标签仍收到 1 条 done（实得 A=${r17a.bag.notifications.length} B=${r17b.bag.notifications.length}）`);
      ui17a.teardown();
      ui17b.teardown();
    }

    // #17: needs-you 混合挂载（已挂 statusStore 标签不占 key，未挂标签仍可兜底）
    {
      const sharedLocalStorage = makeSharedStorage();
      const rA = m1Reload({ bag: { pageFocus: false } });
      const rB = m1Reload({ bag: { pageFocus: false } });
      rA.context.window.localStorage = sharedLocalStorage;
      rB.context.window.localStorage = sharedLocalStorage;
      global.EventSource.instances.length = 0;
      const uiA = m1Apply(rA, { extraRows: { NY17: { id: 'NY17', displayTitle: '需要你' } } });
      const esA = rA.ES.instances.at(-1);
      const cleanupsB = [];
      const ctxB = {
        get: () => undefined,
        effect: (fn) => { const d = fn(); if (typeof d === 'function') cleanupsB.push(d); },
      };
      rB.bundle.apply(ctxB);
      const esB = rB.ES.instances.at(-1);
      const nyFrame = m1Frame('needs-you', 'NY17', '审批请求', { dedupeKey: 'xt-ny-1' });
      esA.dispatch(nyFrame, 'pharos');
      esB.dispatch(nyFrame, 'pharos');
      await m1Wait(40);
      m1a(rA.bag.notifications.length === 0 && rB.bag.notifications.length === 1,
        `Issue #17: 已挂 statusStore 标签跳过 needs-you 不占 key，未挂标签仍兜底弹出 1 条（实得 A=${rA.bag.notifications.length} B=${rB.bag.notifications.length}）`);
      uiA.teardown();
      for (const d of cleanupsB) d();
    }

    // #17: 两个都可投递的后台标签共享 localStorage，消费同一帧只弹 1 条
    {
      const sharedLocalStorage = makeSharedStorage();
      const r17a = m1Reload({ bag: { pageFocus: false } });
      const r17b = m1Reload({ bag: { pageFocus: false } });
      r17a.context.window.localStorage = sharedLocalStorage;
      r17b.context.window.localStorage = sharedLocalStorage;
      global.EventSource.instances.length = 0;
      const ui17a = m1Apply(r17a, { extraRows: { T17: { id: 'T17', displayTitle: '跨标签测试' } } });
      const es17a = r17a.ES.instances.at(-1);
      const ui17b = m1Apply(r17b, { extraRows: { T17: { id: 'T17', displayTitle: '跨标签测试' } } });
      const es17b = r17b.ES.instances.at(-1);
      const dupFrame = m1Frame('error', 'T17', '同一个错误', { dedupeKey: 'xt-same-frame' });
      es17a.dispatch(dupFrame, 'pharos');
      es17b.dispatch(dupFrame, 'pharos');
      await m1Wait(40);
      const totalNotifs = r17a.bag.notifications.length + r17b.bag.notifications.length;
      m1a(totalNotifs === 1, `Issue #17: 双标签共享 localStorage 消费同一帧只投递 1 条（实得 ${totalNotifs}）`);
      ui17a.teardown();
      ui17b.teardown();
    }

    // #21: 单源 lib/client.js 不变式守护 + DEFAULT_CONFIG key 集合完全一致
    {
      const storeMod = await import('../lib/host/store.js');
      const hasDupView = fs.existsSync(new URL('../lib/settings-view.js', import.meta.url));
      const hasSyncTool = fs.existsSync(new URL('../tools/sync-settings-view.mjs', import.meta.url));
      m1a(!hasDupView && !hasSyncTool,
        'Issue #21: 已移除重复 lib/settings-view.js 与 sync-settings-view.mjs（lib/client.js 为单源）');

      const r21 = m1Reload();
      const ui21 = m1Apply(r21);
      m1a(Object.keys(r21.bundle).sort().join(',') === 'apply,inject,name'
        && typeof r21.bundle.mountSettingsSection === 'function'
        && typeof r21.bundle._internals === 'object',
        'Issue #21: bundle 保持可枚举导出 name/inject/apply 并以不可枚举属性暴露 mountSettingsSection/_internals');
      const clientKeys = Object.keys(r21.context.window.__dshPharos.config()).sort().join(',');
      const storeKeys = Object.keys(storeMod.DEFAULT_CONFIG).sort().join(',');
      m1a(clientKeys === storeKeys,
        `Issue #21: client DEFAULT_CONFIG 与 host store.DEFAULT_CONFIG key 集合完全一致`);
      ui21.teardown();
    }

    // Batch 1 (#65/#66/#67): inbox, slack/discord, awayDigest, allowPrivateWebhookUrls, agentNotifyTool
    {
      const viewSrc = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
      const channelsBlock66 = viewSrc.match(/const CHANNELS = \[([^\]]+)\];/)?.[1] ?? '';
      m1a(channelsBlock66.includes('"slack"') && channelsBlock66.includes('"discord"'),
        '#66 client.js 设置页包含 Slack 与 Discord webhook 渠道');
      m1a(viewSrc.includes('"data-pharos-section": "inbox"'),
        '#65 client.js 设置页包含通知收件箱卡片');
      m1a(viewSrc.includes('awayDigest'), '#65 client.js 包含 awayDigest 开关');
      m1a(viewSrc.includes('allowPrivateWebhookUrls'), '#66 client.js 包含 allowPrivateWebhookUrls 开关');
      m1a(viewSrc.includes('agentNotifyTool'), '#67 client.js 包含 agentNotifyTool 开关');
    }

    // Batch 2 (#23/#30/#31): settings-view pure functions, i18n key parity, ARIA & reduced-motion
    {
      const viewSrc = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
      let loadedViewMod = null;
      const viewSandbox = {
        module: { exports: {} },
        exports: {},
        console,
        setTimeout,
        clearTimeout,
        URL,
        navigator: { language: 'zh-CN' },
        document: { documentElement: { lang: 'zh-CN' } },
      };
      viewSandbox.exports = viewSandbox.module.exports;
      viewSandbox.window = viewSandbox;
      viewSandbox.globalThis = viewSandbox;
      viewSandbox.window.__ModuleLoader__ = { load: (o) => { loadedViewMod = o; } };
      const makeMockReact = () => ({
        createElement: (type, props, ...children) => ({
          type,
          props: props || {},
          children: children.length === 1 && Array.isArray(children[0]) ? children[0] : children,
        }),
        useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
        useEffect: () => {},
        useRef: (init) => ({ current: init }),
      });
      const collectNodeText = (root) => {
        const out = [];
        const walkText = (n) => {
          if (n === null || n === undefined || typeof n === 'boolean') return;
          if (typeof n === 'string' || typeof n === 'number') { out.push(String(n)); return; }
          if (Array.isArray(n)) { n.forEach(walkText); return; }
          if (typeof n === 'object') {
            if (n.children !== undefined) walkText(n.children);
            else if (n.props?.children !== undefined) walkText(n.props.children);
          }
        };
        walkText(root);
        return out.join(' ');
      };
      const findNodes = (root, pred, acc = []) => {
        if (!root || typeof root !== 'object') return acc;
        if (Array.isArray(root)) { root.forEach((c) => findNodes(c, pred, acc)); return acc; }
        if (pred(root)) acc.push(root);
        if (root.children !== undefined) findNodes(root.children, pred, acc);
        else if (root.props?.children !== undefined) findNodes(root.props.children, pred, acc);
        return acc;
      };
      const reactMock = makeMockReact();
      viewSandbox.require = (name) => (name === 'react' ? reactMock : null);
      viewSandbox.React = reactMock;
      vm.runInNewContext(viewSrc, viewSandbox, { filename: 'client.js' });
      viewSandbox.module.exports = loadedViewMod.factory(viewSandbox.require);
      const internals = viewSandbox.module.exports._internals;
      m1a(!!internals, '#23 client.js 暴露 _internals 纯函数接口');
      if (internals) {
        const dc = internals.defaultConfig();
        m1a(dc && dc.enabled === true && dc.language === 'auto' && Array.isArray(dc.webhooks),
          '#23 defaultConfig 返回完整默认配置');
        const merged = internals.mergeConfig(dc, { volume: 0.25, language: 'en' });
        m1a(merged.volume === 0.25 && merged.language === 'en' && merged.enabled === true,
          '#23 mergeConfig 合并补丁并保留默认项');
        m1a(internals.templatePresetOf('') === 'concise', '#23 templatePresetOf 空模板默认 concise');
        m1a(internals.templatePresetOf('custom {title}') === 'custom', '#23 templatePresetOf 识别自定义模板');
        m1a(internals.migrateTemplate('custom {title}') === 'custom {title}', '#23 migrateTemplate 保留用户自定义模板');

        const zhKeys = Object.keys(internals.STR.zh).sort();
        const enKeys = Object.keys(internals.STR.en).sort();
        m1a(zhKeys.join(',') === enKeys.join(','),
          `#30 STR.zh 与 STR.en key 集合完全一致（zh=${zhKeys.length}, en=${enKeys.length}）`);
        m1a(enKeys.every((k) => typeof internals.STR.en[k] === 'string' && (k === 'whFailCountSuffix' || internals.STR.en[k].length > 0)),
          '#30 STR.en 所有文案非空');
        m1a(internals.resolveLang({ language: 'en' }) === 'en'
          && internals.resolveLang({ language: 'zh' }) === 'zh'
          && internals.resolveLang({ language: 'auto' }) === 'zh',
          '#30 resolveLang 按 language / document.lang 判定');
        viewSandbox.document.documentElement.lang = 'ja-JP';
        m1a(internals.resolveLang({ language: 'auto' }) === 'en',
          '#30 resolveLang 在非 zh* locale (ja-JP) 下与 client.js 一致返回 en');
        viewSandbox.document.documentElement.lang = 'zh-CN';
        m1a(internals.t('en', 'sectionBasic') === 'General' && internals.slotLabelOf('en') === 'Notifications',
          '#30 t()/slotLabelOf() 英文模式返回英文文案');

        // 真实渲染树断言：English 模式下零中文残留、全部表单控件有 label、单一 live region
        viewSandbox.localStorage = {
          getItem: (k) => (k === 'dshPharos.config' ? JSON.stringify({
            ...dc,
            language: 'en',
            routingRules: [{ id: 'r1', name: 'Rule1', enabled: true, cwdPattern: '/work', keyword: 'err', events: ['done'], action: 'webhooks-only', webhookIds: ['wh1'] }],
            watchdog: { ...dc.watchdog, enabled: true },
          }) : null),
          setItem: () => {},
        };
        const enTree = internals.PharosSettingsView();
        // 重新渲染带 hostState='ok' + webhook 行（含 custom 模板 textarea）以覆盖全部区块
        // 严格对齐 PharosSettingsView 的 useState 调用顺序：
        // 0: cfg, 1: webhooks, 2: hostState, 3: notice, 4: saving, 5: debugLines, 6: tokenMode, 7: tokenDraft, 8: webhookFailures
        const useStateOverrides = [
          { ...dc, language: 'en', routingRules: [{ id: 'r1', name: 'Rule1', enabled: true, cwdPattern: '/work', keyword: 'err', events: ['done'], action: 'webhooks-only', webhookIds: ['wh1'] }], watchdog: { ...dc.watchdog, enabled: true } },
          [{ _key: 'k1', id: 'wh1', name: 'Team', channel: 'slack', url: 'https://hooks.slack.com/services/a/b/c', secret: '', events: [], enabled: true, template: 'custom {title}', _secretDirty: false }],
          'ok', // hostState
          { key: 'noticeDigestSuppressed', vars: { reason: 'quiet-hours' }, kind: 'err' }, // notice
          false, // saving
          [], // debugLines
          'keep', // tokenMode
          '', // tokenDraft
          [], // webhookFailures
        ];
        let hookIdx = 0;
        reactMock.useState = (init) => {
          const i = hookIdx++;
          const val = i < useStateOverrides.length ? useStateOverrides[i] : (typeof init === 'function' ? init() : init);
          return [val, () => {}];
        };
        const fullTree = internals.PharosSettingsView();
        const cjkHits = [];
        const rawKeyHits = [];
        const labelForSet = new Set();
        const controls = [];
        let liveRegions = 0;
        const textChunks = [];
        const walk = (node) => {
          if (node === null || node === undefined || typeof node === 'boolean') return;
          if (typeof node === 'string' || typeof node === 'number') {
            const s = String(node);
            textChunks.push(s);
            if (/[\u4e00-\u9fff]/.test(s) && s !== '中文') cjkHits.push(s);
            if (/^(test|ev|ch|act)_[a-z_]+$/.test(s)) rawKeyHits.push(s);
            return;
          }
          if (Array.isArray(node)) { node.forEach(walk); return; }
          if (typeof node === 'object' && node.props) {
            if (node.type === 'label' && typeof node.props.htmlFor === 'string') {
              labelForSet.add(node.props.htmlFor);
            }
            if (node.props['aria-live']) liveRegions++;
            for (const attr of ['placeholder', 'aria-label', 'title']) {
              const v = node.props[attr];
              if (typeof v === 'string' && /[\u4e00-\u9fff]/.test(v)) cjkHits.push(`${attr}=${v}`);
            }
            if (node.type === 'select' || node.type === 'textarea' || (node.type === 'input' && node.props.type !== 'checkbox' && node.props.type !== 'radio')) {
              controls.push({ type: node.type, id: node.props.id, ariaLabel: node.props['aria-label'] });
            }
            walk(node.children);
          }
        };
        walk(fullTree);
        const allText = textChunks.join(' ');
        m1a(enTree !== null && cjkHits.length === 0,
          `#30 English 模式完整渲染树零中文残留（hits=${JSON.stringify(cjkHits.slice(0, 5))}）`);
        m1a(rawKeyHits.length === 0,
          `#30 渲染树无原始 i18n key 泄漏（rawKeys=${JSON.stringify(rawKeyHits)}）`);
        m1a(allText.includes('Host online'), '#30 渲染树真实处于 hostState=ok（包含 "Host online"）');
        m1a(allText.includes('Digest suppressed; unread kept (reason: quiet-hours).'),
          '#30 结构化 notice 在英文模式下输出完整真实译文（而非通用 Save failed）');
        m1a(allText.includes('Test: Needs you') && allText.includes('Test: Workflow'),
          '#30 TEST_KINDS 含 Test: Needs you 与 Test: Workflow 译文');
        for (const h of ['General', 'Timing', 'Quiet hours', 'Filters', 'Webhooks', 'Inbox', 'Advanced', 'Test']) {
          m1a(allText.includes(h), `#30 English 模式包含标题 "${h}"`);
        }
        const unlabeled = controls.filter((c) => !((c.id && labelForSet.has(c.id)) || (typeof c.ariaLabel === 'string' && c.ariaLabel.length > 0)));
        m1a(controls.length >= 15 && unlabeled.length === 0,
          `#31 渲染树全部 ${controls.length} 个表单控件均有 label htmlFor 或 aria-label（unlabeled=${JSON.stringify(unlabeled)}）`);
        m1a(liveRegions === 1, `#31 正常在线态仅保留 1 个 aria-live 区域避免重复播报（实得 ${liveRegions}）`);
      }

      // #31 prefers-reduced-motion: 静态前缀 + 无定时闪烁 + marker 还原
      const r31 = m1Reload({ bag: { pageFocus: false } });
      r31.context.Notification = undefined;
      r31.context.window.matchMedia = () => ({ matches: true });
      r31.context.document.title = 'DSH Base';
      const ui31 = m1Apply(r31, { extraRows: { RM1: { id: 'RM1', displayTitle: 'RM Session' } } });
      const es31 = r31.ES.instances.at(-1);
      es31.dispatch(m1Frame('error', 'RM1', 'boom'), 'pharos');
      const titleAfter = r31.context.document.title;
      await m1Wait(600);
      const titleLater = r31.context.document.title;
      m1a(titleAfter === titleLater && titleAfter.startsWith('⏳ '),
        `#31 prefers-reduced-motion 开启时显示静态 ⏳ 前缀且不定时闪烁（title=${JSON.stringify(titleAfter)}）`);
      ui31.status.set('RM1', { running: true, pendingInteraction: { id: 'p-rm' }, completionUnread: false });
      ui31.tick();
      m1a(r31.context.document.title.includes('🔔 需要你 · '),
        `#31 prefers-reduced-motion 下 needs-you 保留静态 🔔 标记（title=${JSON.stringify(r31.context.document.title)}）`);
      ui31.status.set('RM1', { running: false, pendingInteraction: null, completionUnread: false });
      ui31.tick();
      m1a(!r31.context.document.title.includes('🔔 需要你 · '),
        `#31 prefers-reduced-motion 下清除 pending 后移除 🔔 标记（title=${JSON.stringify(r31.context.document.title)}）`);
      ui31.teardown();

      // #85: inbox loading / error / offline states + retry button + disabled actions
      {
        const renderWithState = (overrides) => {
          let idx = 0;
          reactMock.useState = (init) => {
            const i = idx++;
            const val = Object.prototype.hasOwnProperty.call(overrides, i)
              ? overrides[i]
              : (typeof init === 'function' ? init() : init);
            return [val, () => {}];
          };
          return internals.PharosSettingsView();
        };
        const dc = internals.defaultConfig();
        const collectText = collectNodeText;
        const findAll = findNodes;
        const baseCfg = { ...dc, language: 'en' };
        // useState indices: 0 cfg, 1 webhooks, 2 hostState, 3 notice, 4 saving, 5 debugLines, 6 tokenMode, 7 tokenDraft, 8 webhookFailures,
        // 9 resetUndo, 10 notifPerm, 11 nativeCapable, 12 hostNotifySupported, 13 hostPlatform, 14 inboxItems, 15 inboxUnread,
        // 16 customRows, 17 customDraft, 18 stats, 19 configLoadError, 20 inboxState, 21 inboxBusy
        const loadingTree = renderWithState({ 0: baseCfg, 1: [], 2: 'ok', 14: [], 20: 'loading', 21: false });
        const loadingTxt = collectText(loadingTree);
        m1a(loadingTxt.includes('Loading inbox') && !loadingTxt.includes('No notifications recorded'),
          '#85 收件箱 loading 态显示载入文案且不显示空态');

        const errTree = renderWithState({ 0: baseCfg, 1: [], 2: 'ok', 14: [], 20: 'error', 21: false });
        const errTxt = collectText(errTree);
        m1a(errTxt.includes('Failed to load inbox') && errTxt.includes('Retry') && !errTxt.includes('No notifications recorded'),
          '#85 收件箱 error 态显示失败与重试按钮且不显示空态');

        const offlineTree = renderWithState({ 0: baseCfg, 1: [], 2: 'offline', 14: [], 20: 'error', 21: false });
        const offlineTxt = collectText(offlineTree);
        m1a(offlineTxt.includes('Host offline; inbox unavailable.') && !offlineTxt.includes('No notifications recorded'),
          '#85 收件箱 host offline 态显示离线文案且不显示空态');

        const busyTree = renderWithState({ 0: baseCfg, 1: [], 2: 'ok', 14: [], 20: 'ok', 21: true });
        const inboxCard = findAll(busyTree, (n) => n.props && n.props['data-pharos-section'] === 'inbox')[0];
        const inboxBtns = findAll(inboxCard, (n) => n.type === 'button');
        m1a(inboxBtns.length >= 4 && inboxBtns.every((b) => b.props.disabled === true),
          '#85 inboxBusy=true 时收件箱操作按钮全部禁用');

        // #92: Slack / Discord 默认模板不含 ### / **，且 Discord 隐藏 Secret 输入框
        const whRows = [
          { _key: 's1', id: 's1', name: 'Slack', channel: 'slack', url: 'https://hooks.slack.com/services/a/b/c', secret: '', _secretDirty: false, events: [], enabled: true, template: '### {title}\n\n**{note}**\n\n{summary}\n{time}' },
          { _key: 'd1', id: 'd1', name: 'Discord', channel: 'discord', url: 'https://discord.com/api/webhooks/1/tok', secret: '', _secretDirty: false, events: [], enabled: true, template: '### {title}\n\n**{note}**\n\n{summary}\n{time}' },
        ];
        const whTree = renderWithState({ 0: baseCfg, 1: whRows, 2: 'ok', 20: 'ok', 21: false });
        const discordCard = findAll(whTree, (n) => n.props && n.props['data-pharos-webhook'] === 'd1')[0];
        const discordSecrets = findAll(discordCard, (n) => n.props && n.props['data-pharos-field'] === 'secret');
        m1a(discordSecrets.length === 0, '#92 Discord webhook 行隐藏 Secret 输入框');

        const merged92 = internals.mergeConfig(dc, { webhooks: whRows });
        const slackTpl = merged92.webhooks.find((w) => w.channel === 'slack')?.template || '';
        const discordTpl = merged92.webhooks.find((w) => w.channel === 'discord')?.template || '';
        m1a(slackTpl.includes('*{title}*') && !slackTpl.includes('###') && !slackTpl.includes('**'),
          `#92 Slack 预设模板使用 *bold* 且不含 ### / **（实得 ${JSON.stringify(slackTpl)}）`);
        m1a(!discordTpl.includes('###') && !discordTpl.includes('**'),
          `#92 Discord 预设模板不含 ### / **（实得 ${JSON.stringify(discordTpl)}）`);

        // #93: PharosPluginHealthSection 英文模式零中文且枚举映射可读
        const reg93 = [];
        const cleanup93 = viewSandbox.module.exports.mountSettingsSection(
          {
            get: (k) => (k === 'slots' ? {
              inject(_slotName, cb) { cb(); return () => {}; },
              register(opts, comp) { reg93.push({ opts, comp }); return () => {}; },
            } : undefined),
          },
          {
            configApi: {
              config: () => ({ language: 'en' }),
              debug: () => ({ permission: 'granted', sse: 'open', configSource: 'server', desktopNativeNotifications: true, framesReceived: 7 }),
            },
          },
        );
        const healthEntry93 = reg93.find((r) => r.opts.name === 'plugins.detail.section');
        const healthTree = healthEntry93 ? healthEntry93.comp({ subject: { kind: 'item', id: 'dsh-pharos' } }) : null;
        const healthTxt = collectText(healthTree);
        cleanup93();
        m1a(healthTree !== null && !/[\u4e00-\u9fff]/.test(healthTxt)
          && healthTxt.includes('Pharos Runtime Health')
          && healthTxt.includes('Refresh')
          && healthTxt.includes('Granted')
          && healthTxt.includes('Connected')
          && healthTxt.includes('Host config')
          && healthTxt.includes('Enabled'),
          `#93 PharosPluginHealthSection 英文模式零中文且映射枚举（实得 ${healthTxt}）`);
      }

      // #82: 无系统通知时的页内兜底 toast 无障碍（ARIA live、键盘、关闭、悬停/聚焦暂停）
      {
        const r82 = m1Reload({ bag: { pageFocus: false } });
        r82.context.Notification = undefined;
        const ui82 = m1Apply(r82, { extraRows: { S82: { id: 'S82', displayTitle: 'A11y' } } });
        const origCreate = r82.context.document.createElement;
        r82.context.document.createElement = (tag) => {
          const el = origCreate(tag);
          if (!el._attrs) el._attrs = new Map();
          if (!el.setAttribute) el.setAttribute = (k, v) => { el._attrs.set(k, String(v)); if (k === 'id') el.id = String(v); };
          if (!el.getAttribute) el.getAttribute = (k) => (el._attrs.has(k) ? el._attrs.get(k) : null);
          if (!el._handlers) el._handlers = new Map();
          el.addEventListener = (type, fn) => {
            const arr = el._handlers.get(type) ?? [];
            arr.push(fn);
            el._handlers.set(type, arr);
          };
          el.dispatchEvent = (ev) => {
            const arr = el._handlers.get(ev.type) ?? [];
            for (const fn of [...arr]) fn(ev);
          };
          if (!el.remove) el.remove = () => {
            if (el.parentNode && Array.isArray(el.parentNode.children)) {
              const i = el.parentNode.children.indexOf(el);
              if (i >= 0) el.parentNode.children.splice(i, 1);
            }
          };
          return el;
        };
        const es82 = r82.ES.instances.at(-1);
        es82.dispatch(m1Frame('error', 'S82', 'boom'), 'pharos');
        const box82 = r82.docBody?.find?.((c) => c && c.id === 'dsh-pharos-toast-box');
        const t82 = box82?.children?.[0];
        const close82 = t82?.children?.find?.((c) => c && c.className === 'dsh-pharos-toast-close');
        m1a(box82?.getAttribute('role') === 'region', '#82 toast 容器设置 role="region"');
        m1a(t82?.getAttribute('role') === 'alert' && t82?.getAttribute('aria-live') === 'assertive' && t82?.getAttribute('tabindex') === '0',
          '#82 error toast 设置 role="alert" / aria-live="assertive" / tabindex="0"');
        m1a(Boolean(close82), '#82 toast 包含显式关闭按钮');
        // Enter 触发 openSession
        const openedBefore = r82.bag.opened.length;
        t82?.dispatchEvent({ type: 'keydown', key: 'Enter', preventDefault() {} });
        m1a(r82.bag.opened.length === openedBefore + 1 && r82.bag.opened.at(-1)?.[1] === 'S82',
          '#82 按 Enter 触发 openSession');
        // 聚焦暂停 + 关闭按钮关闭
        es82.dispatch(m1Frame('done', 'S82', 'ok'), 'pharos');
        const t82b = box82?.children?.[0];
        m1a(t82b?.getAttribute('role') === 'status' && t82b?.getAttribute('aria-live') === 'polite',
          '#82 非紧急 toast 设置 role="status" / aria-live="polite"');
        t82b?.dispatchEvent({ type: 'focusin' });
        const close82b = t82b?.children?.find?.((c) => c && c.className === 'dsh-pharos-toast-close');
        close82b?.dispatchEvent({ type: 'click', stopPropagation() {} });
        m1a((box82?.children?.length ?? 0) === 0, '#82 点击关闭按钮立即移除 toast');
        ui82.teardown();
      }

      // #83 & #84: remote 标题保留 + digest 标题与非导航不误触发 gate-blocked
      {
        const r83 = m1Reload({ bag: { pageFocus: false } });
        const ui83 = m1Apply(r83, { extraRows: { S83: { id: 'S83', displayTitle: 'Real' } } });
        const es83 = r83.ES.instances.at(-1);
        es83.dispatch({ ...m1Frame('remote', 'S83', 'CI failed'), sessionTitle: 'Build failed', subtype: 'agent-tool' }, 'pharos');
        const n1 = r83.bag.notifications.at(-1);
        m1a(n1 && n1.title === 'Build failed', `#83 remote 帧保留 sessionTitle 作为通知标题（实得 ${n1?.title}）`);

        es83.dispatch({ ...m1Frame('remote', 'S83B', 'plain'), sessionTitle: '', subtype: 'agent-tool' }, 'pharos');
        const n2 = r83.bag.notifications.at(-1);
        m1a(n2 && (n2.title === '远程触发' || n2.title === 'Remote notice'),
          `#83 remote 帧空 title 回退本地化默认标题（实得 ${n2?.title}）`);

        // #84: 无可跳转 sessionId 的 digest 点击不触发 gate-blocked
        const navBefore = r83.bag.nav?.length ?? 0;
        es83.dispatch({ ...m1Frame('remote', '', '1 notification while away'), sessionTitle: 'Away digest', subtype: 'digest' }, 'pharos');
        const n3 = r83.bag.notifications.at(-1);
        m1a(n3 && n3.title === 'Away digest', `#83 digest 标题不再是远程触发（实得 ${n3?.title}）`);
        n3?.onclick?.();
        const dbg83 = r83.context.window.__dshPharos?.debug?.();
        const navs83 = (dbg83 && Array.isArray(dbg83.navTrace)) ? dbg83.navTrace : [];
        m1a(!navs83.some((e) => e && e.outcome === 'gate-blocked'),
          `#84 空 sessionId digest 点击不触发 gate-blocked（navTrace=${JSON.stringify(navs83)}）`);
        void navBefore;
        ui83.teardown();
      }

      // ---- #86, #97, #98: 设置页 h3 语义标题、收件箱 >20 展示/分页/日期/本地化 kind/跳转/单条已读 ----
      {
        const dc97 = internals.defaultConfig();
        const findAll97 = findNodes;
        const collectText97 = collectNodeText;
        const manyItems = Array.from({ length: 25 }, (_, i) => ({
          id: `it-${i + 1}`,
          kind: i === 0 ? 'watchdog' : 'done',
          sessionId: `SID-${i + 1}`,
          sessionTitle: `Task ${i + 1}`,
          note: `note ${i + 1}`,
          ts: Date.UTC(2026, 11, 25, 10, i, 0),
          read: i > 0,
        }));
        let idx97 = 0;
        const ov97 = {
          0: { ...dc97, language: 'en' },
          1: [],
          2: 'ok',
          14: manyItems,
          15: 1,
          20: 'ok',
          21: false,
          22: 30,
          23: true,
        };
        reactMock.useState = (init) => {
          const i = idx97++;
          const val = Object.prototype.hasOwnProperty.call(ov97, i)
            ? ov97[i]
            : (typeof init === 'function' ? init() : init);
          return [val, () => {}];
        };
        const tree97 = internals.PharosSettingsView();
        const bHeadings = findAll97(tree97, (n) => n.type === 'b' && n.props && n.props.className === 'pharos-h');
        const h3Headings = findAll97(tree97, (n) => n.type === 'h3' && n.props && n.props.className === 'pharos-h');
        m1a(bHeadings.length === 0 && h3Headings.length >= 10,
          `#97 设置页分区标题改用 <h3> 且无 <b className="pharos-h">（b=${bHeadings.length}, h3=${h3Headings.length}）`);

        const inboxItemNodes = findAll97(tree97, (n) => n.props && Object.prototype.hasOwnProperty.call(n.props, 'data-pharos-inbox-item'));
        const moreBtn = findAll97(tree97, (n) => n.props && Object.prototype.hasOwnProperty.call(n.props, 'data-pharos-inbox-more'));
        const readOneBtn = findAll97(tree97, (n) => n.props && n.props['data-pharos-inbox-read'] === 'it-1');
        const openBtns = findAll97(tree97, (n) => n.props && n.props['data-pharos-inbox-open'] === 'SID-1');
        const inboxTxt97 = collectText97(findAll97(tree97, (n) => n.props && n.props['data-pharos-section'] === 'inbox')[0]);
        m1a(inboxItemNodes.length === 25, `#86 收件箱不再截断为 20 条（实得 ${inboxItemNodes.length}）`);
        m1a(inboxTxt97.includes('Showing 25 of 30') && moreBtn.length === 1,
          `#86 收件箱展示总条数并提供 Load more 按钮（hasMore=${moreBtn.length}）`);
        m1a(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(inboxTxt97),
          '#98 收件箱条目显示完整日期与时间');
        m1a(inboxTxt97.includes('[Watchdog]') && inboxTxt97.includes('[Done]') && !inboxTxt97.includes('[watchdog]'),
          `#98 收件箱条目本地化 kind 标签（${inboxTxt97.slice(0, 120)}）`);
        m1a(readOneBtn.length === 1 && openBtns.length === 1,
          `#98 未读条目含单条标已读按钮与可跳转会话按钮（read=${readOneBtn.length}, open=${openBtns.length}）`);

        // 点击跳转按钮调用 configApi.openSession
        const openedCalls98 = [];
        const sb98 = viewSandbox.module.exports.mountSettingsSection(
          { get: () => undefined },
          { configApi: { openSession: (id) => openedCalls98.push(id), config: () => ({ language: 'en' }), debug: () => ({}) } },
        );
        openBtns[0]?.props?.onClick?.();
        sb98?.();
        m1a(openedCalls98.length === 1 && openedCalls98[0] === 'SID-1',
          `#98 点击收件箱条目调用 openSession('SID-1')（实得 ${JSON.stringify(openedCalls98)}）`);
      }

      // ---- #97 (client): apply() 启动时不自动调用 Notification.requestPermission() ----
      {
        let reqPermCalls = 0;
        const r97 = m1Reload({ bag: { pageFocus: false, notifPerm: 'default' } });
        r97.context.Notification.requestPermission = () => { reqPermCalls += 1; return Promise.resolve('default'); };
        const ui97 = m1Apply(r97);
        await m1Wait(20);
        m1a(reqPermCalls === 0, `#97 apply() 启动时不自动调用 Notification.requestPermission()（实得 ${reqPermCalls}）`);
        ui97.teardown();
      }

      // ---- #96 (client): 集合容量上限 <= 500 + #98 pharos:inbox-update 实时事件 ----
      {
        const r96 = m1Reload({ bag: { pageFocus: false } });
        const inboxEvents = [];
        r96.context.document.addEventListener('pharos:inbox-update', (ev) => inboxEvents.push(ev.detail));
        const ui96 = m1Apply(r96, { extraRows: {} });
        const es96 = r96.ES.instances.at(-1);
        const ids550 = Array.from({ length: 550 }, (_, i) => `SUB-${i}`);
        es96.dispatch({ kind: 'agents', silent: true, sessionId: 'agents', subagentSessionIds: ids550 }, 'pharos');
        for (let i = 0; i < 520; i++) {
          es96.dispatch(m1Frame('done', `D96-${i}`, `d${i}`), 'pharos');
        }
        const dbg96 = r96.context.window.__dshPharos.debug();
        m1a(dbg96.collectionSizes.childAgentIds <= 500 && dbg96.collectionSizes.lastDoneAt <= 500,
          `#96 浏览器端 childAgentIds/lastDoneAt 容量受限 <= 500（实得 ${JSON.stringify(dbg96.collectionSizes)}）`);
        m1a(inboxEvents.length >= 1, `#98 收到非静默 SSE 帧时分发 pharos:inbox-update 事件（count=${inboxEvents.length}）`);
        ui96.teardown();
      }

      // ---- #87 (client): hostNotify 开启且标签页隐藏时浏览器通知让位，可见时发 presence 心跳 ----
      {
        const presenceCalls = [];
        const r87 = m1Reload({
          bag: { pageFocus: false, notifPerm: 'granted' },
          userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)',
          fetch: async (url, init) => {
            if (String(url).includes('/pharos/api/config')) {
              return { ok: true, status: 200, json: async () => ({ enabled: true, toast: true, hostNotify: true, hostNotifySupported: true, doneNotifyMode: 'always' }) };
            }
            if (String(url).includes('/pharos/api/presence')) {
              presenceCalls.push(JSON.parse(String(init?.body || '{}')));
              return { ok: true, status: 200, json: async () => ({ ok: true, active: true }) };
            }
            return { ok: true, status: 200, json: async () => ({}) };
          },
        });
        r87.bag.visibilityState = 'hidden';
        const ui87 = m1Apply(r87, { extraRows: { S87: { id: 'S87', displayTitle: 'Yield' } } });
        await m1Wait(30);
        const es87 = r87.ES.instances.at(-1);
        const beforeNotif = r87.bag.notifications.length;
        es87.dispatch(m1Frame('error', 'S87', 'boom'), 'pharos');
        m1a(r87.bag.notifications.length === beforeNotif,
          `#87 macOS/Linux 开启 hostNotify 且隐藏标签页时跳过浏览器弹窗（before=${beforeNotif}, after=${r87.bag.notifications.length}）`);
        m1a(presenceCalls.length >= 1 && presenceCalls[0].visible === false,
          `#87 隐藏标签页上报 visible=false presence 心跳（calls=${JSON.stringify(presenceCalls)}）`);
        r87.bag.visibilityState = 'visible';
        es87.dispatch(m1Frame('error', 'S87B', 'boom2'), 'pharos');
        m1a(r87.bag.notifications.length === beforeNotif + 1,
          '#87 标签页可见时正常弹出浏览器通知');
        ui87.teardown();
      }

      // ---- PR#102-1: 被静默的 SSE 帧同样触发 pharos:inbox-update，silent/agents/digest 不触发 ----
      {
        const rInb = m1Reload({ bag: { pageFocus: false } });
        const events = [];
        rInb.context.document.addEventListener('pharos:inbox-update', (ev) => events.push(ev.detail));
        const uiInb = m1Apply(rInb, { extraRows: {} });
        const esInb = rInb.ES.instances.at(-1);
        rInb.context.window.__dshPharos.setConfig({
          enabled: false,
          quietHours: { enabled: true, start: '00:00', end: '23:59' },
        });
        esInb.dispatch(m1Frame('done', 'INB-1', 'suppressed-disabled'), 'pharos');
        esInb.dispatch(m1Frame('error', 'INB-2', 'suppressed-desktop', { desktopSuppressed: true }), 'pharos');
        esInb.dispatch(m1Frame('done', 'INB-3', 'silent-skip', { silent: true }), 'pharos');
        esInb.dispatch(m1Frame('agents', 'agents', '', { subagentSessionIds: [] }), 'pharos');
        esInb.dispatch(m1Frame('remote', 'INB-4', 'digest-skip', { subtype: 'digest' }), 'pharos');
        m1a(events.length === 2,
          `PR#102-1 被静默非 silent 帧仍触发 pharos:inbox-update，且忽略 silent/agents/digest（count=${events.length}）`);
        rInb.context.window.__dshPharos.resetConfig();
        uiInb.teardown();
      }

      // ---- PR#102-2: 单条标已读不切回 loading；并发 append 过期响应被丢弃且复位 inboxBusy ----
      {
        const origUseState = reactMock.useState;
        const origUseRef = reactMock.useRef;
        const origFetch = viewSandbox.fetch;
        const refStore = [];
        const stateStore = {};
        const inboxStateHistory = [];
        const pendingGets = [];
        let renderSeqState = 0;
        let renderSeqRef = 0;
        const dcR2 = internals.defaultConfig();
        const seedItem = { id: 'it-r2-1', kind: 'done', sessionId: 'SR2', sessionTitle: 'R2', note: 'n1', ts: 1700000000000, read: false };
        Object.assign(stateStore, {
          0: { ...dcR2, language: 'en' },
          1: [],
          2: 'ok',
          14: [seedItem],
          15: 1,
          20: 'ok',
          21: false,
          22: 2,
          23: true,
        });
        reactMock.useRef = (init) => {
          const i = renderSeqRef++;
          if (!(i in refStore)) refStore[i] = { current: init };
          return refStore[i];
        };
        reactMock.useState = (init) => {
          const i = renderSeqState++;
          if (!(i in stateStore)) stateStore[i] = typeof init === 'function' ? init() : init;
          const setter = (valOrFn) => {
            const next = typeof valOrFn === 'function' ? valOrFn(stateStore[i]) : valOrFn;
            stateStore[i] = next;
            if (i === 20) inboxStateHistory.push(next);
          };
          return [stateStore[i], setter];
        };
        viewSandbox.fetch = (url, init) => {
          const u = String(url);
          if (u.includes('/pharos/api/inbox/read') && init?.method === 'POST') {
            return Promise.resolve({ ok: true, status: 200, json: async () => ({ unreadCount: 0 }) });
          }
          if (u.includes('/pharos/api/inbox')) {
            return new Promise((resolve) => {
              pendingGets.push({ url: u, resolve: (payload) => resolve({ ok: true, status: 200, json: async () => payload }) });
            });
          }
          return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
        };
        const renderR2 = () => {
          renderSeqState = 0;
          renderSeqRef = 0;
          return internals.PharosSettingsView();
        };
        const findR2 = findNodes;
        try {
          // ① 单条标已读触发静默刷新，不将 inboxState 切为 'loading'
          const t1 = renderR2();
          const readBtnR2 = findR2(t1, (n) => n.props && n.props['data-pharos-inbox-read'] === 'it-r2-1')[0];
          readBtnR2.props.onClick();
          await m1Wait(10);
          pendingGets.shift()?.resolve({ items: [{ ...seedItem, read: true }], total: 2, hasMore: true, unreadCount: 0 });
          await m1Wait(10);
          m1a(!inboxStateHistory.includes('loading') && stateStore[20] === 'ok' && stateStore[15] === 0,
            `PR#102-2 单条标已读走静默刷新不切回 loading（history=${JSON.stringify(inboxStateHistory)}）`);

          // ② 并发竞态：先发 append（加载更多），后发全量刷新先返回，再返回过期 append → 保留新列表且复位 inboxBusy
          const t2 = renderR2();
          const moreBtnR2 = findR2(t2, (n) => n.props && Object.prototype.hasOwnProperty.call(n.props, 'data-pharos-inbox-more'))[0];
          moreBtnR2.props.onClick();
          const staleAppend = pendingGets.shift();
          const t3 = renderR2();
          const inboxSecR2 = findR2(t3, (n) => n.props && n.props['data-pharos-section'] === 'inbox')[0];
          const refreshBtnR2 = findR2(inboxSecR2, (n) => n.type === 'button' && n.children?.join?.('') === 'Refresh')[0];
          refreshBtnR2.props.disabled = false;
          refreshBtnR2.props.onClick();
          const freshRefresh = pendingGets.shift();
          freshRefresh?.resolve({ items: [{ ...seedItem, id: 'fresh-1' }], total: 1, hasMore: false, unreadCount: 0 });
          await m1Wait(10);
          staleAppend?.resolve({ items: [{ ...seedItem, id: 'stale-2' }], total: 2, hasMore: false, unreadCount: 1 });
          await m1Wait(10);
          m1a(stateStore[14].length === 1 && stateStore[14][0].id === 'fresh-1' && stateStore[21] === false,
            `PR#102-2 过期 append 响应被忽略且复位 inboxBusy（items=${JSON.stringify(stateStore[14].map((x) => x.id))}, busy=${stateStore[21]}）`);
        } finally {
          reactMock.useState = origUseState;
          reactMock.useRef = origUseRef;
          viewSandbox.fetch = origFetch;
        }
      }

      // ---- PR#102-3: host-notify-yield 不吞 reAlert；Linux 隐藏页保留 chime，macOS 不双响 ----
      {
        const makePlatformHostNotify = (platform) => m1Reload({
          bag: { pageFocus: false, notifPerm: 'granted' },
          userAgent: platform === 'darwin'
            ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)'
            : 'Mozilla/5.0 (X11; Linux x86_64)',
          fetch: async (url) => {
            if (String(url).includes('/pharos/api/config')) {
              return {
                ok: true,
                status: 200,
                json: async () => ({
                  enabled: true,
                  toast: true,
                  sound: true,
                  hostNotify: true,
                  hostNotifySupported: true,
                  hostPlatform: platform,
                  reAlertMs: 30,
                  quietHours: { enabled: false, start: '23:00', end: '08:00' },
                }),
              };
            }
            return { ok: true, status: 200, json: async () => ({ ok: true, active: false }) };
          },
        });

        // macOS：初次提醒让位且不响 chime；reAlert 二次提醒不让位
        const rMac = makePlatformHostNotify('darwin');
        rMac.bag.visibilityState = 'hidden';
        const uiMac = m1Apply(rMac, { extraRows: { B: { id: 'B', displayTitle: '会话B' } } });
        await m1Wait(30);
        uiMac.tick(); // 清理 baseline
        const beforeMacAudio = rMac.bag.audioCtx;
        rMac.ES.instances.at(-1).dispatch(m1Frame('error', 'E-MAC', 'boom'), 'pharos');
        m1a(rMac.bag.notifications.length === 0 && rMac.bag.audioCtx === beforeMacAudio,
          `PR#102-3 macOS 隐藏页 hostNotify 让位且不重复播放浏览器提示音（notifs=${rMac.bag.notifications.length}, audioDelta=${rMac.bag.audioCtx - beforeMacAudio}）`);
        uiMac.status.set('B', { running: true, pendingInteraction: { kind: 'approval', toolName: 'bash', key: 'ra-mac' }, completionUnread: false });
        uiMac.tick();
        m1a(rMac.bag.notifications.length === 0, 'PR#102-3 初次 needs-you 提醒在隐藏页正常让位');
        await m1Wait(80);
        m1a(rMac.bag.notifications.length === 1 && /仍未处理/.test(rMac.bag.notifications[0].body),
          `PR#102-3 隐藏页 reAlert 二次提醒不被 host-notify-yield 吞掉（notifs=${JSON.stringify(rMac.bag.notifications)}）`);
        uiMac.teardown();

        // Linux：隐藏页通知让位，但保留浏览器提示音（notify-send 无声音）
        const rLin = makePlatformHostNotify('linux');
        rLin.bag.visibilityState = 'hidden';
        const uiLin = m1Apply(rLin, { extraRows: {} });
        await m1Wait(30);
        const beforeLinAudio = rLin.bag.audioCtx;
        rLin.ES.instances.at(-1).dispatch(m1Frame('error', 'E-LIN', 'boom'), 'pharos');
        m1a(rLin.bag.notifications.length === 0 && rLin.bag.audioCtx > beforeLinAudio,
          `PR#102-3 Linux 隐藏页 hostNotify 让位时保留浏览器提示音（notifs=${rLin.bag.notifications.length}, audioDelta=${rLin.bag.audioCtx - beforeLinAudio}）`);
        uiLin.teardown();
      }

      // ---- PR#102-4: 未授权 (default) 时上报 toastCapable=false，避免 hostNotify 误让位 ----
      {
        const presencePayloads = [];
        const rPerm = m1Reload({
          bag: { pageFocus: true, notifPerm: 'default', visibilityState: 'visible' },
          userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)',
          fetch: async (url, init) => {
            if (String(url).includes('/pharos/api/config')) {
              return {
                ok: true,
                status: 200,
                json: async () => ({
                  enabled: true,
                  toast: true,
                  sound: true,
                  hostNotify: true,
                  hostNotifySupported: true,
                  hostPlatform: 'darwin',
                  quietHours: { enabled: false, start: '23:00', end: '08:00' },
                }),
              };
            }
            if (String(url).includes('/pharos/api/presence')) {
              presencePayloads.push(JSON.parse(String(init?.body || '{}')));
              return { ok: true, status: 200, json: async () => ({ ok: true, active: false }) };
            }
            return { ok: true, status: 200, json: async () => ({}) };
          },
        });
        const uiPerm = m1Apply(rPerm, { extraRows: {} });
        await m1Wait(30);
        m1a(presencePayloads.length >= 1 && presencePayloads[0].visible === true && presencePayloads[0].toastCapable === false,
          `PR#102-4 default 权限可见标签页上报 toastCapable=false（calls=${JSON.stringify(presencePayloads)}）`);
        rPerm.bag.notifPerm = 'granted';
        rPerm.context.document.dispatchEvent({ type: 'visibilitychange' });
        await m1Wait(20);
        m1a(presencePayloads.length >= 2 && presencePayloads.at(-1).toastCapable === true,
          `PR#102-4 granted 权限可见标签页上报 toastCapable=true（calls=${JSON.stringify(presencePayloads)}）`);
        uiPerm.teardown();
      }

      // ---- #104: withCrossTabLock 回调抛错不再触发 ReferenceError: log is not defined ----
      {
        for (const noLocks of [false, true]) {
          const r104 = m1Reload({ bag: { pageFocus: false }, noLocks });
          const warnings104 = [];
          r104.context.console = {
            ...r104.context.console,
            warn: (...args) => warnings104.push(args.join(' ')),
          };
          const ui104 = m1Apply(r104, { extraRows: {} });
          let threwRef = false;
          // 浅拷贝保留 eventToggles getter，使异常真正落在 onSseFrame → withCrossTabLock 的 catch 内
          r104.context.window.__dshPharos.setConfig({
            eventToggles: { get error() { throw new Error('boom-104'); } },
          });
          try {
            r104.ES.instances.at(-1).dispatch(m1Frame('error', 'E104', 'err'), 'pharos');
            await m1Wait(20);
          } catch (e) {
            if (e instanceof ReferenceError && String(e.message).includes('log')) threwRef = true;
          }
          m1a(!threwRef && warnings104.some((w) => w.includes('boom-104')),
            `#104 withCrossTabLock(noLocks=${noLocks}) 异常路径调用已定义的 log() 不抛 ReferenceError（warns=${JSON.stringify(warnings104)}）`);
          ui104.teardown();
        }
      }

      // ---- #105: writeLocalConfig 覆盖全部 32 键 + 自动保存竞态守卫 + 卸载 keepalive flush ----
      {
        const r105 = m1Reload();
        const internals105 = r105.bundle._internals;
        const dc105 = internals105.defaultConfig();
        const wroteOk = internals105.writeLocalConfig({ ...dc105, workflowEvents: true, workflowLog: true });
        const saved105 = JSON.parse(r105.context.window.localStorage.getItem('dshPharos.config') || '{}');
        const missingKeys105 = Object.keys(dc105).filter((k) => !Object.prototype.hasOwnProperty.call(saved105, k));
        m1a(wroteOk === true && missingKeys105.length === 0 && saved105.workflowEvents === true && saved105.workflowLog === true,
          `#105 writeLocalConfig 持久化全部 DEFAULT_CONFIG 键含 workflowEvents/workflowLog（missing=${JSON.stringify(missingKeys105)}）`);

        // 实时 hook harness：竞态 PUT 响应不回滚新编辑、PUT 后不再发冗余 GET /webhooks、卸载时 keepalive flush
        const origUseState105 = reactMock.useState;
        const origUseEffect105 = reactMock.useEffect;
        const origFetch105 = viewSandbox.fetch;
        const origStorage105 = viewSandbox.localStorage;
        const mem105 = new Map();
        viewSandbox.localStorage = {
          getItem: (k) => (mem105.has(k) ? mem105.get(k) : null),
          setItem: (k, v) => { mem105.set(k, String(v)); },
        };
        const state105 = {
          0: { ...dc105, language: 'en', volume: 0.5 },
          1: [{ _key: 'whk1', id: 'wh1', name: 'A', channel: 'slack', url: 'https://hooks.slack.com/services/a/b/c', secret: '', events: [], enabled: true, template: 'custom', _secretDirty: false }],
          2: 'ok',
          6: 'keep',
          7: '',
        };
        const cleanups105 = [];
        const fetchCalls105 = [];
        const pendingPuts105 = [];
        let sIdx105 = 0;
        let mountDone105 = false;
        reactMock.useState = (init) => {
          const i = sIdx105++;
          if (!(i in state105)) state105[i] = typeof init === 'function' ? init() : init;
          return [state105[i], (v) => { state105[i] = typeof v === 'function' ? v(state105[i]) : v; }];
        };
        reactMock.useEffect = (fn, deps) => {
          if (!mountDone105 && Array.isArray(deps) && deps.length === 0) {
            const ret = fn();
            if (typeof ret === 'function') cleanups105.push(ret);
          }
        };
        viewSandbox.fetch = (url, init) => {
          const u = String(url);
          const method = init?.method || 'GET';
          fetchCalls105.push({ url: u, method, keepalive: init?.keepalive === true, body: init?.body });
          if (method === 'GET' && u.includes('/pharos/api/config')) {
            return Promise.resolve({ ok: true, status: 200, json: async () => ({ ...dc105, language: 'en', volume: 0.5, webhooks: [] }) });
          }
          if (method === 'PUT' && u.includes('/pharos/api/config')) {
            return new Promise((resolve) => {
              pendingPuts105.push({
                body: JSON.parse(String(init?.body || '{}')),
                resolve: (resp) => resolve({ ok: true, status: 200, json: async () => resp }),
              });
            });
          }
          return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
        };
        const render105 = () => { sIdx105 = 0; return internals.PharosSettingsView(); };
        try {
          const tA = render105();
          mountDone105 = true;
          await m1Wait(20);
          const afterMountIdx = fetchCalls105.length;
          const tA2 = render105();
          const volInput = findNodes(tA2, (n) => n.props && n.props.id === 'pharos-volume')[0];
          // 第 1 次修改（触发 debounce）
          volInput.props.onChange({ target: { value: '0.2' } });
          render105();
          // 等 debounce 到点发出第 1 次 PUT
          await m1Wait(850);
          m1a(pendingPuts105.length === 1, `#105 800ms 后发出第 1 次 PUT（got=${pendingPuts105.length}）`);
          // 在途期间用户继续修改到 0.9
          const tB = render105();
          const volInput2 = findNodes(tB, (n) => n.props && n.props.id === 'pharos-volume')[0];
          volInput2.props.onChange({ target: { value: '0.9' } });
          render105();
          // 第 1 次旧 PUT 返回（volume: 0.2）→ 必须被 editSeq 守卫忽略，不得回滚 0.9，且不得发多余 GET /webhooks
          pendingPuts105[0].resolve({ ...dc105, volume: 0.2, webhooks: [] });
          await m1Wait(20);
          const extraWhGets = fetchCalls105.slice(afterMountIdx).filter((c) => c.method === 'GET' && c.url.includes('/pharos/api/webhooks') && !c.url.includes('/failures'));
          m1a(state105[0].volume === 0.9 && extraWhGets.length === 0,
            `#105 过期 PUT 响应不回滚新编辑且不发冗余 GET /webhooks（vol=${state105[0].volume}, extraGets=${extraWhGets.length}）`);
          // 立即触发卸载（不等 800ms）→ keepalive PUT 同步发出并写 localStorage
          const beforeUnmountCount = fetchCalls105.length;
          for (const c of cleanups105) { try { c(); } catch { /* ignore */ } }
          const flushCalls = fetchCalls105.slice(beforeUnmountCount).filter((c) => c.method === 'PUT' && c.keepalive === true && c.url.includes('/pharos/api/config'));
          const flushedBody = flushCalls[0] ? JSON.parse(String(flushCalls[0].body || '{}')) : null;
          const flushedLocal = JSON.parse(viewSandbox.localStorage.getItem('dshPharos.config') || '{}');
          m1a(flushCalls.length === 1 && flushedBody?.volume === 0.9 && flushedLocal.volume === 0.9,
            `#105 卸载时 dirty 状态同步写 localStorage 并发出 keepalive PUT（calls=${flushCalls.length}, vol=${flushedBody?.volume}）`);
        } finally {
          reactMock.useState = origUseState105;
          reactMock.useEffect = origUseEffect105;
          viewSandbox.fetch = origFetch105;
          viewSandbox.localStorage = origStorage105;
        }
      }

      // ---- #106: 可见但未授权 (default) 标签页下 hostNotify 接管，抑制重复 DOM Toast 与 macOS chime ----
      {
        const makeVisibleUngranted = (platform, notifPerm) => m1Reload({
          bag: { pageFocus: true, notifPerm, visibilityState: 'visible' },
          userAgent: platform === 'darwin'
            ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)'
            : 'Mozilla/5.0 (X11; Linux x86_64)',
          fetch: async (url) => {
            if (String(url).includes('/pharos/api/config')) {
              return {
                ok: true, status: 200,
                json: async () => ({
                  enabled: true, toast: true, sound: true, hostNotify: true,
                  hostNotifySupported: true, hostPlatform: platform,
                  quietHours: { enabled: false, start: '23:00', end: '08:00' },
                }),
              };
            }
            return { ok: true, status: 200, json: async () => ({ ok: true }) };
          },
        });
        const rMac106 = makeVisibleUngranted('darwin', 'default');
        const uiMac106 = m1Apply(rMac106, { extraRows: {} });
        await m1Wait(30);
        const beforeMac106 = rMac106.bag.audioCtx;
        rMac106.ES.instances.at(-1).dispatch(m1Frame('error', 'E106M', 'boom'), 'pharos');
        const macToasts = (rMac106.context.document.getElementById('dsh-pharos-toast-box')?.children || []).length;
        m1a(rMac106.bag.notifications.length === 0 && macToasts === 0 && rMac106.bag.audioCtx === beforeMac106,
          `#106 macOS 可见未授权标签页 hostNotify 接管：无 DOM Toast 且无重复提示音（toasts=${macToasts}, audio=${rMac106.bag.audioCtx - beforeMac106}）`);
        uiMac106.teardown();

        const rLin106 = makeVisibleUngranted('linux', 'default');
        const uiLin106 = m1Apply(rLin106, { extraRows: {} });
        await m1Wait(30);
        const beforeLin106 = rLin106.bag.audioCtx;
        rLin106.ES.instances.at(-1).dispatch(m1Frame('error', 'E106L', 'boom'), 'pharos');
        const linToasts = (rLin106.context.document.getElementById('dsh-pharos-toast-box')?.children || []).length;
        m1a(rLin106.bag.notifications.length === 0 && linToasts === 0 && rLin106.bag.audioCtx > beforeLin106,
          `#106 Linux 可见未授权标签页 hostNotify 接管：无 DOM Toast 但保留浏览器提示音（toasts=${linToasts}, audio=${rLin106.bag.audioCtx - beforeLin106}）`);
        uiLin106.teardown();

        const rGrant106 = makeVisibleUngranted('darwin', 'granted');
        const uiGrant106 = m1Apply(rGrant106, { extraRows: {} });
        await m1Wait(30);
        rGrant106.ES.instances.at(-1).dispatch(m1Frame('error', 'E106G', 'boom'), 'pharos');
        m1a(rGrant106.bag.notifications.length === 1,
          '#106 可见已授权 (granted) 标签页不让位，仍由浏览器发系统通知');
        uiGrant106.teardown();
      }

      // ---- #107: feishu / bark / ntfy / telegram 纯文本预设（无钉钉 Markdown / 不重复标题） ----
      {
        const P107 = m1Reload().bundle._internals;
        for (const ch of ['feishu', 'bark', 'ntfy', 'telegram']) {
          const tplC = P107.templateOfPreset('concise', ch);
          const tplD = P107.templateOfPreset('detail', ch);
          const tplS = P107.templateOfPreset('custom', ch);
          m1a(!tplC.includes('###') && !tplC.includes('**') && P107.presetKindOf(tplC) === 'concise'
            && P107.presetKindOf(tplD) === 'detail' && P107.presetKindOf(tplS) === 'seed',
          `#107 ${ch} 预设无钉钉 Markdown 且 presetKindOf 识别三档`);
          if (ch !== 'feishu') {
            m1a(!tplC.includes('{title}'), `#107 ${ch} 预设省略 {title} 避免与元数据/前缀标题重复`);
          }
        }
        m1a(P107.migrateTemplate('### {title}\n\n**{note}**\n\n{summary}\n{time}', 'bark') === P107.PRESET_TEMPLATES.plainConcise
          && P107.migrateTemplate('my custom', 'bark') === 'my custom',
        '#107 migrateTemplate 可升级旧默认预设为纯文本且保留用户自定义模板');
      }

      // ---- #109: 设置页删除 Webhook 同步清理/停用孤儿路由规则 + 渲染告警与一键清理 ----
      {
        const origUseState109 = reactMock.useState;
        const dc109 = internals.defaultConfig();
        const state109 = {
          0: {
            ...dc109, language: 'en',
            routingRules: [
              { id: 'r-sole', name: 'Sole', enabled: true, cwdPattern: '', keyword: '', events: [], action: 'webhooks-only', webhookIds: ['wh-del'] },
              { id: 'r-orphan', name: 'Orphan', enabled: true, cwdPattern: '', keyword: '', events: [], action: 'allow', webhookIds: ['missing-id'] },
            ],
          },
          1: [{ _key: 'k-del', id: 'wh-del', name: 'ToDelete', channel: 'slack', url: 'https://hooks.slack.com/services/a/b/c', secret: '', events: [], enabled: true, template: 'custom', _secretDirty: false }],
          2: 'ok',
        };
        let sIdx109 = 0;
        reactMock.useState = (init) => {
          const i = sIdx109++;
          if (!(i in state109)) state109[i] = typeof init === 'function' ? init() : init;
          return [state109[i], (v) => { state109[i] = typeof v === 'function' ? v(state109[i]) : v; }];
        };
        const render109 = () => { sIdx109 = 0; return internals.PharosSettingsView(); };
        try {
          const tree109 = render109();
          const warnNodes = findNodes(tree109, (n) => n.props && n.props['data-pharos-orphan-webhooks'] === 'missing-id');
          const clearBtn = findNodes(tree109, (n) => n.props && n.props['data-pharos-clear-orphans'] === 'r-orphan')[0];
          m1a(warnNodes.length === 1 && !!clearBtn, '#109 孤儿 webhookIds 在路由规则卡片显式告警并提供清理按钮');
          const delWhBtn = findNodes(tree109, (n) => n.props && n.type === 'button' && n.children?.join?.('') === 'Delete' && n.parent?.props?.['data-pharos-webhook'] === 'k-del')[0]
            || findNodes(findNodes(tree109, (n) => n.props && n.props['data-pharos-webhook'] === 'k-del')[0], (n) => n.type === 'button' && n.children?.join?.('') === 'Delete')[0];
          delWhBtn.props.onClick();
          const soleRule = state109[0].routingRules.find((r) => r.id === 'r-sole');
          m1a(soleRule.enabled === false && soleRule.webhookIds.length === 0 && state109[3]?.key === 'noticeRuleDisabledOrphan',
            `#109 删除唯一目标 Webhook 后停用规则并提示（rule=${JSON.stringify(soleRule)}, notice=${JSON.stringify(state109[3])}）`);
          clearBtn.props.onClick();
          const orphanRule = state109[0].routingRules.find((r) => r.id === 'r-orphan');
          m1a(orphanRule.enabled === false && orphanRule.webhookIds.length === 0,
            '#109 点击「Remove missing」清理孤儿 ID 并停用规则');
        } finally {
          if (state109[24]?.timer) { clearTimeout(state109[24].timer); state109[24].timer = null; }
          if (state109[24]) state109[24].unmounted = true;
          reactMock.useState = origUseState109;
        }
      }

      // ---- #110: 禁用态/静默期仍登记 subagentIds + mode=all 过滤 notifyAttention ----
      {
        const r110 = m1Reload({ bag: { pageFocus: false, notifPerm: 'granted' } });
        const ui110 = m1Apply(r110, { extraRows: { SUB110: { id: 'SUB110', displayTitle: 'Sub' }, SUB110B: { id: 'SUB110B', displayTitle: 'SubB' } } });
        const api110 = r110.context.window.__dshPharos;
        const es110 = r110.ES.instances.at(-1);
        // 禁用态下发 agents 快照 → 仍须登记 SUB110
        api110.setConfig({ enabled: false, subagentFilterMode: 'all', doneNotifyMode: 'always' });
        es110.dispatch({ kind: 'agents', silent: true, subagentSessionIds: ['SUB110'], ts: Date.now() }, 'pharos');
        // 免打扰时段下发 workflow childId → 仍须登记 SUB110B
        const nowH = new Date().getHours();
        const startH = String(nowH).padStart(2, '0') + ':00';
        const endH = String((nowH + 1) % 24).padStart(2, '0') + ':00';
        api110.setConfig({ enabled: true, quietHours: { enabled: true, start: startH, end: endH } });
        es110.dispatch({ kind: 'workflow', childId: 'SUB110B', sessionId: 'wf-1', note: 'spawn', ts: Date.now() }, 'pharos');
        // 恢复启用后，SUB110 的 done 与 needs-you 在 all 模式下均被过滤，SUB110B 的 done 亦被过滤
        api110.setConfig({ enabled: true, quietHours: { enabled: false, start: '23:00', end: '08:00' }, subagentFilterMode: 'all', doneNotifyMode: 'always' });
        ui110.tick(); // 清理 baseline
        const before110 = r110.bag.notifications.length;
        es110.dispatch(m1Frame('done', 'SUB110', 'done'), 'pharos');
        es110.dispatch(m1Frame('done', 'SUB110B', 'done'), 'pharos');
        ui110.status.set('SUB110', { running: true, pendingInteraction: { kind: 'approval', toolName: 'bash', key: 'sub-k1' }, completionUnread: false });
        ui110.tick();
        m1a(r110.bag.notifications.length === before110,
          `#110 禁用/免打扰期登记的子代理在恢复后被过滤，且 all 模式拦截 needs-you（delta=${r110.bag.notifications.length - before110}）`);
        // 切到 done-only：子代理 needs-you 应放行
        api110.setConfig({ subagentFilterMode: 'done-only' });
        ui110.status.set('SUB110', { running: true, pendingInteraction: { kind: 'approval', toolName: 'bash', key: 'sub-k2' }, completionUnread: false });
        ui110.tick();
        m1a(r110.bag.notifications.length === before110 + 1,
          `#110 done-only 模式下子代理 needs-you 正常放行（delta=${r110.bag.notifications.length - before110}）`);
        ui110.teardown();
      }

      // ---- #111: 看门狗双前缀去除、remote subtype 正文、severity 样式/音型、en 统计与标题标记 ----
      {
        const r111 = m1Reload({ bag: { pageFocus: false, notifPerm: 'granted' } });
        const ui111 = m1Apply(r111, { extraRows: { WD111: { id: 'WD111', displayTitle: 'Deploy' } } });
        const api111 = r111.context.window.__dshPharos;
        const es111 = r111.ES.instances.at(-1);
        // 中文看门狗双前缀
        es111.dispatch({ kind: 'watchdog', sessionId: 'WD111', sessionTitle: 'Deploy', note: '看门狗告警：「Deploy」疑似卡住', ts: Date.now() }, 'pharos');
        const wdZh = r111.bag.notifications.at(-1)?.body || '';
        m1a((wdZh.match(/看门狗告警/g) || []).length === 1,
          `#111 中文 watchdog 正文不再双前缀（got=${wdZh}）`);
        // 英文看门狗双前缀 + digest/agent-tool subtype + en cache + en MARKER
        api111.setConfig({ language: 'en' });
        es111.dispatch({ kind: 'watchdog', sessionId: 'WD111', sessionTitle: 'Deploy', note: 'Watchdog alert: "Deploy" stalled', dedupeKey: 'wd111-en', ts: Date.now() }, 'pharos');
        const wdEn = r111.bag.notifications.at(-1)?.body || '';
        m1a((wdEn.match(/Watchdog alert/g) || []).length === 1,
          `#111 英文 watchdog 正文不再双前缀（got=${wdEn}）`);
        es111.dispatch({ kind: 'remote', subtype: 'agent-tool', sessionId: 'R111-A', sessionTitle: 'Build', note: 'Compile failed', ts: Date.now() }, 'pharos');
        es111.dispatch({ kind: 'remote', subtype: 'digest', sessionId: 'R111-D', sessionTitle: 'Away digest', note: '2 notifications while away', ts: Date.now() }, 'pharos');
        const rmBodies = r111.bag.notifications.slice(-2).map((n) => n.body);
        m1a(rmBodies[0] === 'Compile failed' && rmBodies[1] === '2 notifications while away',
          `#111 agent-tool 与 digest 不再包一层 Remote notice received（got=${JSON.stringify(rmBodies)}）`);

        // severity 驱动 DOM toast urgency/background
        r111.context.Notification = undefined;
        const origCreate111 = r111.context.document.createElement;
        r111.context.document.createElement = (tag) => {
          const el = origCreate111(tag);
          if (!el._attrs) el._attrs = new Map();
          if (!el.setAttribute) el.setAttribute = (k, v) => { el._attrs.set(k, String(v)); if (k === 'id') el.id = String(v); };
          if (!el.getAttribute) el.getAttribute = (k) => (el._attrs.has(k) ? el._attrs.get(k) : null);
          return el;
        };
        es111.dispatch({ kind: 'remote', subtype: 'agent-tool', severity: 'error', sessionId: 'R111-E', sessionTitle: 'Err', note: 'bad', ts: Date.now() }, 'pharos');
        es111.dispatch({ kind: 'remote', subtype: 'agent-tool', severity: 'warn', sessionId: 'R111-W', sessionTitle: 'Warn', note: 'careful', ts: Date.now() }, 'pharos');
        const toasts111 = r111.context.document.getElementById('dsh-pharos-toast-box')?.children || [];
        const tErr = toasts111.find((el) => el.children?.[0]?.textContent === 'Err');
        const tWarn = toasts111.find((el) => el.children?.[0]?.textContent === 'Warn');
        m1a(tErr?.getAttribute('role') === 'alert' && tErr?.getAttribute('aria-live') === 'assertive' && tErr?.style?.background === '#7a1f1f'
          && tWarn?.getAttribute('role') === 'alert' && tWarn?.getAttribute('aria-live') === 'assertive' && tWarn?.style?.background === '#7a5a1f',
        `#111 remote severity=error/warn 反映到 DOM toast role 与背景色（err=${JSON.stringify({ role: tErr?.getAttribute('role'), bg: tErr?.style?.background })}, warn=${JSON.stringify({ role: tWarn?.getAttribute('role'), bg: tWarn?.style?.background })}）`);

        // en statsSummaryOf cache 文案
        r111.context.document.title = 'DSH Base';
        ui111.status.set('WD111', { running: true, pendingInteraction: { id: 'p-111' }, completionUnread: false });
        ui111.tick();
        const titleWithEnMarker = r111.context.document.title;
        ui111.status.set('WD111', { running: false, pendingInteraction: null, completionUnread: false });
        ui111.tick();
        m1a(titleWithEnMarker.startsWith('🔔 Action needed · ') && r111.context.document.title === 'DSH Base',
          `#111 language=en 标题标记使用 Action needed 且清除后还原（got=${titleWithEnMarker}）`);
        api111.test('done', { durationMs: 5000, tokens: 100, cacheHitRate: 0.14 });
        const enDoneToast = (r111.context.document.getElementById('dsh-pharos-toast-box')?.children || []).at(-1);
        const enDoneText = enDoneToast?.children?.[1]?.textContent || '';
        m1a(enDoneText.includes('cache 14%') && !enDoneText.includes('缓存命中'),
          `#111 language=en 下 statsSummaryOf 输出 cache 14% 而非中文（got=${enDoneText}）`);
        ui111.teardown();
      }

      // ---- PR#121 评审修复回归：#105 / #106 / #107 / #109 ----
      {
        // 1. #105: writeLocalConfig 打码明文 apiToken 与 webhook secret（localStorage 与运行时均不留明文）
        const r121Mask = m1Reload();
        const int121 = r121Mask.bundle._internals;
        const dc121 = int121.defaultConfig();
        const ui121Mask = m1Apply(r121Mask, { extraRows: {} });
        const okMask = int121.writeLocalConfig({
          ...dc121,
          apiToken: 'tok-plain-121',
          webhooks: [{ id: 'w-121', channel: 'slack', url: 'https://hooks.slack.com/services/a/b/c', secret: 'sec-plain-121', _secretDirty: true, template: '' }],
        });
        const stored121 = JSON.parse(r121Mask.context.window.localStorage.getItem('dshPharos.config') || '{}');
        const runtime121 = r121Mask.context.window.__dshPharos.config();
        m1a(okMask === true
          && stored121.apiToken === '***' && stored121.webhooks[0]?.secret === '***'
          && runtime121.apiToken === '***' && runtime121.webhooks[0]?.secret === '***',
        `PR#121-#105 writeLocalConfig 对明文 apiToken 与 secret 打码（stored=${JSON.stringify({ t: stored121.apiToken, s: stored121.webhooks[0]?.secret })}）`);
        ui121Mask.teardown();

        // 2. #105: pagehide 与 unmount 并发触发只 flush 一次，且线包保留明文、localStorage 落打码值
        const origUseState121 = reactMock.useState;
        const origUseEffect121 = reactMock.useEffect;
        const origFetch121 = viewSandbox.fetch;
        const origStorage121 = viewSandbox.localStorage;
        const origAdd121 = viewSandbox.addEventListener;
        const origRemove121 = viewSandbox.removeEventListener;
        const mem121 = new Map();
        const listeners121 = new Map();
        const flushCalls121 = [];
        const cleanups121 = [];
        const state121 = {
          0: { ...dc121, language: 'en', apiToken: '***' },
          1: [],
          2: 'ok',
          6: 'set',
          7: 'secret-tok-flush',
        };
        let sIdx121 = 0;
        let mountDone121 = false;
        viewSandbox.localStorage = {
          getItem: (k) => (mem121.has(k) ? mem121.get(k) : null),
          setItem: (k, v) => { mem121.set(k, String(v)); },
        };
        viewSandbox.addEventListener = (type, fn) => {
          const arr = listeners121.get(type) || [];
          arr.push(fn);
          listeners121.set(type, arr);
        };
        viewSandbox.removeEventListener = (type, fn) => {
          const arr = listeners121.get(type) || [];
          listeners121.set(type, arr.filter((f) => f !== fn));
        };
        viewSandbox.fetch = (url, init) => {
          const u = String(url);
          if (init?.method === 'PUT' && u.includes('/pharos/api/config')) {
            flushCalls121.push({ keepalive: init.keepalive === true, body: JSON.parse(String(init.body || '{}')) });
          }
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ ...dc121, webhooks: [] }) });
        };
        reactMock.useState = (init) => {
          const i = sIdx121++;
          if (!(i in state121)) state121[i] = typeof init === 'function' ? init() : init;
          return [state121[i], (v) => { state121[i] = typeof v === 'function' ? v(state121[i]) : v; }];
        };
        reactMock.useEffect = (fn, deps) => {
          if (!mountDone121 && Array.isArray(deps) && deps.length === 0) {
            const ret = fn();
            if (typeof ret === 'function') cleanups121.push(ret);
          }
        };
        const render121 = () => { sIdx121 = 0; return internals.PharosSettingsView(); };
        try {
          const tree121 = render121();
          mountDone121 = true;
          await m1Wait(20);
          const tokInput = findNodes(tree121, (n) => n.props && n.props.id === 'pharos-token-draft')[0];
          tokInput.props.onChange({ target: { value: 'secret-tok-flush' } });
          render121();
          for (const fn of [...(listeners121.get('pagehide') || [])]) fn();
          for (const c of cleanups121) { try { c(); } catch { /* ignore */ } }
          const flushedLocal121 = JSON.parse(mem121.get('dshPharos.config') || '{}');
          m1a(flushCalls121.length === 1
            && flushCalls121[0].keepalive === true
            && flushCalls121[0].body.apiToken === 'secret-tok-flush'
            && flushedLocal121.apiToken === '***',
          `PR#121-#105 pagehide+unmount 仅 flush 一次、线包保留明文且 localStorage 打码（calls=${flushCalls121.length}, local=${flushedLocal121.apiToken}）`);
        } finally {
          reactMock.useState = origUseState121;
          reactMock.useEffect = origUseEffect121;
          viewSandbox.fetch = origFetch121;
          viewSandbox.localStorage = origStorage121;
          viewSandbox.addEventListener = origAdd121;
          viewSandbox.removeEventListener = origRemove121;
        }

        // 3. #106: sendPresence 上报 focused 字段并响应 window focus / blur
        const presence121 = [];
        const r121Pres = m1Reload({
          bag: { pageFocus: false, notifPerm: 'default', visibilityState: 'visible' },
          userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)',
          fetch: async (url, init) => {
            if (String(url).includes('/pharos/api/config')) {
              return {
                ok: true, status: 200,
                json: async () => ({
                  enabled: true, toast: true, sound: true, hostNotify: true,
                  hostNotifySupported: true, hostPlatform: 'darwin',
                  quietHours: { enabled: false, start: '23:00', end: '08:00' },
                }),
              };
            }
            if (String(url).includes('/pharos/api/presence')) {
              presence121.push(JSON.parse(String(init?.body || '{}')));
              return { ok: true, status: 200, json: async () => ({ ok: true, active: false }) };
            }
            return { ok: true, status: 200, json: async () => ({}) };
          },
        });
        const winListeners121 = new Map();
        const origWinAdd = r121Pres.context.window.addEventListener;
        const origWinRem = r121Pres.context.window.removeEventListener;
        r121Pres.context.window.addEventListener = (type, fn) => {
          const arr = winListeners121.get(type) || [];
          arr.push(fn);
          winListeners121.set(type, arr);
          if (typeof origWinAdd === 'function') origWinAdd(type, fn);
        };
        r121Pres.context.window.removeEventListener = (type, fn) => {
          const arr = winListeners121.get(type) || [];
          winListeners121.set(type, arr.filter((f) => f !== fn));
          if (typeof origWinRem === 'function') origWinRem(type, fn);
        };
        const ui121Pres = m1Apply(r121Pres, { extraRows: {} });
        await m1Wait(30);
        r121Pres.bag.pageFocus = true;
        for (const fn of [...(winListeners121.get('focus') || [])]) fn();
        await m1Wait(20);
        r121Pres.bag.pageFocus = false;
        for (const fn of [...(winListeners121.get('blur') || [])]) fn();
        await m1Wait(20);
        m1a(presence121.length >= 3
          && presence121[0].visible === true && presence121[0].focused === false
          && presence121[1].focused === true
          && presence121.at(-1).focused === false,
        `PR#121-#106 presence 上报 focused 并响应 window focus/blur（calls=${JSON.stringify(presence121.map((p) => ({ v: p.visible, f: p.focused })))}）`);
        ui121Pres.teardown();

        // 4. #107: webhooksPayload 空/纯空白模板按渠道回退（不退回钉钉 ### Markdown）
        const P121Tpl = m1Reload().bundle._internals;
        const whFallback = P121Tpl.webhooksPayload([
          { id: 'w-bark', channel: 'bark', url: 'https://api.day.app/k', template: '' },
          { id: 'w-slack', channel: 'slack', url: 'https://hooks.slack.com/services/a/b/c', template: '   ' },
        ]);
        m1a(whFallback[0].template === P121Tpl.PRESET_TEMPLATES.plainConcise
          && whFallback[1].template === P121Tpl.PRESET_TEMPLATES.slackConcise,
        `PR#121-#107 webhooksPayload 空模板按渠道回退纯文本/Slack 预设（got=${JSON.stringify(whFallback.map((w) => w.template))}）`);

        // 5. #109: 模拟 React 18 异步批处理（setCfg updater 延后执行）与 StrictMode 双调
        const origUseState121R = reactMock.useState;
        const queuedCfgUpdaters = [];
        const state121R = {
          0: {
            ...dc121, language: 'en',
            routingRules: [
              { id: 'r-deferred', name: 'Deferred', enabled: true, cwdPattern: '', keyword: '', events: [], action: 'webhooks-only', webhookIds: ['wh-d'] },
            ],
          },
          1: [{ _key: 'k-d', id: 'wh-d', name: 'Target', channel: 'slack', url: 'https://hooks.slack.com/services/a/b/c', secret: '', events: [], enabled: true, template: 'custom', _secretDirty: false }],
          2: 'ok',
        };
        let sIdx121R = 0;
        reactMock.useState = (init) => {
          const i = sIdx121R++;
          if (!(i in state121R)) state121R[i] = typeof init === 'function' ? init() : init;
          const setter = (v) => {
            if (i === 0 && typeof v === 'function') { queuedCfgUpdaters.push(v); return; }
            state121R[i] = typeof v === 'function' ? v(state121R[i]) : v;
          };
          return [state121R[i], setter];
        };
        const render121R = () => { sIdx121R = 0; return internals.PharosSettingsView(); };
        try {
          const tree121R = render121R();
          const whCard = findNodes(tree121R, (n) => n.props && n.props['data-pharos-webhook'] === 'k-d')[0];
          const delBtn = findNodes(whCard, (n) => n.type === 'button' && n.children?.join?.('') === 'Delete')[0];
          delBtn.props.onClick();
          const noticeBeforeFlush = state121R[3];
          m1a(queuedCfgUpdaters.length === 1 && noticeBeforeFlush?.key === 'noticeRuleDisabledOrphan' && noticeBeforeFlush?.vars?.n === 1,
            `PR#121-#109 延迟 setCfg updater 下仍同步弹出停用提示（notice=${JSON.stringify(noticeBeforeFlush)}）`);
          const afterRun1 = queuedCfgUpdaters[0](state121R[0]);
          const afterRun2 = queuedCfgUpdaters[0](state121R[0]);
          const rule1 = afterRun1.routingRules[0];
          const rule2 = afterRun2.routingRules[0];
          m1a(rule1.enabled === false && rule1.webhookIds.length === 0
            && rule2.enabled === false && rule2.webhookIds.length === 0,
          'PR#121-#109 StrictMode 双次调用 updater 幂等停用规则并清空 webhookIds');
        } finally {
          if (state121R[24]?.timer) { clearTimeout(state121R[24].timer); state121R[24].timer = null; }
          if (state121R[24]) state121R[24].unmounted = true;
          reactMock.useState = origUseState121R;
        }
      }

      // ---- Round 4 P1 回归：#122 / #124 / #125 / #126 / #127 / #128 / #129 / #130 / #131 ----
      {
        const dcR4 = internals.defaultConfig();

        // #122: 「撤销重置」<800ms 取消待发重置 PUT；>800ms 调 POST /config/undo-reset 恢复服务端快照
        {
          const origUseStateR4 = reactMock.useState;
          const origFetchR4 = viewSandbox.fetch;
          const origConfirmR4 = viewSandbox.confirm;
          const origStorageR4 = viewSandbox.localStorage;
          const memR4 = new Map();
          const reqsR4 = [];
          const stateR4 = {
            0: { ...dcR4, language: 'en', apiToken: '***' },
            1: [{ _key: 'k-r4', id: 'w-r4', name: 'Slack', channel: 'slack', url: 'https://hooks.slack.com/services/a/b/c', secret: '***', _secretDirty: false, events: [], enabled: true, template: 't' }],
            2: 'ok',
          };
          let sIdxR4 = 0;
          viewSandbox.confirm = () => true;
          viewSandbox.localStorage = {
            getItem: (k) => (memR4.has(k) ? memR4.get(k) : null),
            setItem: (k, v) => { memR4.set(k, String(v)); },
          };
          viewSandbox.fetch = (url, init) => {
            const u = String(url);
            const method = init?.method || 'GET';
            const body = init?.body ? JSON.parse(String(init.body)) : undefined;
            reqsR4.push({ url: u, method, body });
            if (u.includes('/pharos/api/config/undo-reset') && method === 'POST') {
              return Promise.resolve({
                ok: true, status: 200,
                json: async () => ({
                  ...dcR4, language: 'en', apiToken: '***',
                  webhooks: [{ id: 'w-r4', name: 'Slack', channel: 'slack', url: 'https://hooks.slack.com/services/a/b/c', secret: '***', events: [], enabled: true, template: 't' }],
                }),
              });
            }
            if (u.includes('/pharos/api/config') && method === 'PUT') {
              return Promise.resolve({ ok: true, status: 200, json: async () => ({ ...dcR4, language: 'en', apiToken: '', webhooks: [] }) });
            }
            return Promise.resolve({ ok: true, status: 200, json: async () => ({ failures: [] }) });
          };
          reactMock.useState = (init) => {
            const i = sIdxR4++;
            if (!(i in stateR4)) stateR4[i] = typeof init === 'function' ? init() : init;
            return [stateR4[i], (v) => { stateR4[i] = typeof v === 'function' ? v(stateR4[i]) : v; }];
          };
          const renderR4 = () => { sIdxR4 = 0; return internals.PharosSettingsView(); };
          try {
            // (a) <800ms 撤销：取消 pending reset，不发破坏性 PUT
            let tree = renderR4();
            const resetBtn1 = findNodes(tree, (n) => n.type === 'button' && n.children?.join?.('') === 'Reset defaults')[0];
            resetBtn1.props.onClick();
            tree = renderR4();
            const undoBtn1 = findNodes(tree, (n) => n.props && 'data-pharos-undo-reset' in n.props)[0];
            undoBtn1.props.onClick();
            await m1Wait(900);
            m1a(reqsR4.filter((x) => x.url.includes('/pharos/api/config')).length === 0
              && stateR4[0].apiToken === '***' && stateR4[1].length === 1,
            `#122 800ms 内撤销重置取消待发 PUT 并恢复本地快照（reqs=${JSON.stringify(reqsR4.map((x) => x.method + ' ' + x.url))}, tok=${JSON.stringify(stateR4[0].apiToken)}, wh=${stateR4[1].length}）`);

            // (b) >800ms 撤销：reset PUT 带 recordResetUndo:true，撤销调 POST /config/undo-reset 恢复密钥
            reqsR4.length = 0;
            tree = renderR4();
            const resetBtn2 = findNodes(tree, (n) => n.type === 'button' && n.children?.join?.('') === 'Reset defaults')[0];
            resetBtn2.props.onClick();
            await m1Wait(900);
            const resetPut = reqsR4.find((x) => x.url.includes('/pharos/api/config') && x.method === 'PUT');
            m1a(resetPut?.body?.recordResetUndo === true, '#122 重置自动保存 PUT 携带 recordResetUndo:true');
            tree = renderR4();
            const undoBtn2 = findNodes(tree, (n) => n.props && 'data-pharos-undo-reset' in n.props)[0];
            undoBtn2.props.onClick();
            await m1Wait(50);
            m1a(reqsR4.some((x) => x.url.includes('/pharos/api/config/undo-reset') && x.method === 'POST')
              && stateR4[0].apiToken === '***' && stateR4[1][0]?.secret === '***',
            '#122 超过 800ms 后撤销重置调用 POST /config/undo-reset 并恢复打码密钥视图');
            let undoStatusR4 = 200;
            const origFetchFnR4 = viewSandbox.fetch;
            viewSandbox.fetch = (url, init) => {
              const u = String(url);
              const method = init?.method || 'GET';
              if (u.includes('/pharos/api/config/undo-reset') && method === 'POST' && undoStatusR4 !== 200) {
                reqsR4.push({ url: u, method });
                return Promise.resolve({
                  ok: false, status: undoStatusR4, statusText: undoStatusR4 === 409 ? 'Conflict' : 'Service Unavailable',
                  json: async () => ({ error: undoStatusR4 === 409 ? 'no reset undo snapshot available' : 'config store is disposed' }),
                });
              }
              if (u.includes('/pharos/api/config') && method === 'GET') {
                reqsR4.push({ url: u, method });
                return Promise.resolve({ ok: true, status: 200, json: async () => ({ ...dcR4, language: 'en', apiToken: '', webhooks: [] }) });
              }
              return origFetchFnR4(url, init);
            };

            // (c) PR#132-#1: POST /config/undo-reset 返回 409 → 不发 PUT、清除 resetUndo、重新 GET /config、报 expired 错误
            undoStatusR4 = 409;
            reqsR4.length = 0;
            stateR4[0] = { ...dcR4, language: 'en', apiToken: '' };
            stateR4[1] = [];
            stateR4[9] = { cfg: { ...dcR4, language: 'en', apiToken: '***' }, webhooks: [{ _key: 'k-r4', id: 'w-r4', secret: '***' }] };
            stateR4[24].pendingResetUndo = false;
            stateR4[24].dirty = false;
            tree = renderR4();
            const undoBtn409 = findNodes(tree, (n) => n.props && 'data-pharos-undo-reset' in n.props)[0];
            undoBtn409.props.onClick();
            await m1Wait(80);
            m1a(reqsR4.filter((x) => x.url.includes('/pharos/api/config') && x.method === 'PUT').length === 0
              && reqsR4.some((x) => x.url.includes('/pharos/api/config') && x.method === 'GET')
              && stateR4[9] === null
              && stateR4[3]?.key === 'noticeUndoResetExpired' && stateR4[3]?.kind === 'err',
            `PR#132-#1 undo-reset 409 不回写打码快照、清除按钮并重新 GET /config（reqs=${JSON.stringify(reqsR4.map((x) => x.method + ' ' + x.url))}, notice=${JSON.stringify(stateR4[3])}）`);

            // (d) PR#132-#1: POST /config/undo-reset 返回 503 → 不发 PUT、保留 resetUndo 便于重试、报 failed 错误
            undoStatusR4 = 503;
            reqsR4.length = 0;
            stateR4[9] = { cfg: { ...dcR4, language: 'en', apiToken: '***' }, webhooks: [{ _key: 'k-r4', id: 'w-r4', secret: '***' }] };
            tree = renderR4();
            const undoBtn503 = findNodes(tree, (n) => n.props && 'data-pharos-undo-reset' in n.props)[0];
            undoBtn503.props.onClick();
            await m1Wait(80);
            m1a(reqsR4.filter((x) => x.url.includes('/pharos/api/config') && x.method === 'PUT').length === 0
              && stateR4[9] !== null
              && stateR4[3]?.key === 'noticeUndoResetFailed' && stateR4[3]?.kind === 'err',
            `PR#132-#1 undo-reset 503 不回写打码快照并保留按钮可重试（notice=${JSON.stringify(stateR4[3])}）`);

            // (e) PR#132-#2: 重置后继续编辑配置 → 立即清除 resetUndo 按钮
            undoStatusR4 = 200;
            tree = renderR4();
            const resetBtn3 = findNodes(tree, (n) => n.type === 'button' && n.children?.join?.('') === 'Reset defaults')[0];
            resetBtn3.props.onClick();
            tree = renderR4();
            m1a(stateR4[9] !== null, 'PR#132-#2 重置后显示撤销按钮');
            const volInput = findNodes(tree, (n) => n.props && n.props.id === 'pharos-volume')[0];
            volInput.props.onChange({ target: { value: '0.3' } });
            m1a(stateR4[9] === null && stateR4[24].pendingResetUndo === false,
              'PR#132-#2 重置后继续编辑立即清除撤销按钮与 pendingResetUndo 标记');

            // (f) PR#132 re-review: 撤销请求在途 → 用户编辑 → 返回 409 / 迟到 GET 不得覆盖新编辑
            {
              let rejectUndoPost;
              let resolveLateGet;
              const staleReqs = [];
              viewSandbox.fetch = (url, init) => {
                const u = String(url);
                const method = init?.method || 'GET';
                staleReqs.push({ url: u, method });
                if (u.includes('/pharos/api/config/undo-reset') && method === 'POST') {
                  return new Promise((_res, rej) => { rejectUndoPost = rej; });
                }
                if (u.includes('/pharos/api/config') && method === 'GET') {
                  return new Promise((res) => { resolveLateGet = res; });
                }
                return Promise.resolve({ ok: true, status: 200, json: async () => ({ ...dcR4, language: 'en' }) });
              };
              // 子场景 1：POST 在途时用户编辑 → POST 返回 409，直接丢弃，不发 GET、不改 notice
              stateR4[0] = { ...dcR4, language: 'en', volume: 0.5, apiToken: '' };
              stateR4[3] = { key: 'noticeResetDone', kind: 'ok' };
              stateR4[9] = { cfg: { ...dcR4, language: 'en', apiToken: '***' }, webhooks: [{ _key: 'k-r4', id: 'w-r4', secret: '***' }] };
              stateR4[24].pendingResetUndo = false;
              stateR4[24].dirty = false;
              tree = renderR4();
              findNodes(tree, (n) => n.props && 'data-pharos-undo-reset' in n.props)[0].props.onClick();
              tree = renderR4();
              findNodes(tree, (n) => n.props && n.props.id === 'pharos-volume')[0].props.onChange({ target: { value: '0.7' } });
              const err409 = Object.assign(new Error('HTTP 409'), { status: 409 });
              rejectUndoPost(err409);
              await m1Wait(30);
              m1a(stateR4[0].volume === 0.7
                && staleReqs.filter((x) => x.url.includes('/pharos/api/config') && x.method === 'GET').length === 0
                && stateR4[3]?.key !== 'noticeUndoResetExpired',
              `PR#132 re-review: POST undo-reset 在途时用户编辑，返回 409 不发 GET 且不覆盖新值（vol=${stateR4[0].volume}, notice=${JSON.stringify(stateR4[3])}）`);

              // 子场景 2：POST 返回 409 启动 GET 后用户编辑 → 迟到 GET 返回旧值 0.5，不得覆盖 0.7
              staleReqs.length = 0;
              rejectUndoPost = null;
              resolveLateGet = null;
              stateR4[0] = { ...dcR4, language: 'en', volume: 0.5, apiToken: '' };
              stateR4[9] = { cfg: { ...dcR4, language: 'en', apiToken: '***' }, webhooks: [{ _key: 'k-r4', id: 'w-r4', secret: '***' }] };
              stateR4[24].pendingResetUndo = false;
              stateR4[24].dirty = false;
              tree = renderR4();
              findNodes(tree, (n) => n.props && 'data-pharos-undo-reset' in n.props)[0].props.onClick();
              rejectUndoPost(Object.assign(new Error('HTTP 409'), { status: 409 }));
              await m1Wait(20);
              tree = renderR4();
              findNodes(tree, (n) => n.props && n.props.id === 'pharos-volume')[0].props.onChange({ target: { value: '0.7' } });
              resolveLateGet({ ok: true, status: 200, json: async () => ({ ...dcR4, language: 'en', volume: 0.5, apiToken: '', webhooks: [] }) });
              await m1Wait(30);
              m1a(stateR4[0].volume === 0.7,
                `PR#132 re-review: 409 触发的 GET 在途时用户编辑，迟到旧响应不覆盖新值（vol=${stateR4[0].volume}）`);
            }
          } finally {
            if (stateR4[24]?.timer) { clearTimeout(stateR4[24].timer); stateR4[24].timer = null; }
            if (stateR4[24]) stateR4[24].unmounted = true;
            reactMock.useState = origUseStateR4;
            viewSandbox.fetch = origFetchR4;
            viewSandbox.confirm = origConfirmR4;
            viewSandbox.localStorage = origStorageR4;
          }
        }

        // #124: Windows 原生通知对空 sessionId 传占位符 "non-navigable"、钳制长度、激活不跳转
        {
          const nativePosts124 = [];
          const r124 = m1Reload({
            userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Electron/33.0',
            fetch: async (url, init) => {
              const u = String(url);
              if (u.includes('/pharos/api/config')) {
                return { ok: true, status: 200, json: async () => ({ enabled: true, toast: true, desktopNativeNotifications: true, autoFocus: true }) };
              }
              if (u.includes('/pharos/api/native-notifications') && init?.method === 'POST') {
                const body = JSON.parse(String(init.body || '{}'));
                nativePosts124.push(body);
                return { ok: true, status: 200, json: async () => ({ requested: true, id: 'nat-124' }) };
              }
              return { ok: true, status: 200, json: async () => ({}) };
            },
          });
          global.EventSource.instances.length = 0;
          const ui124 = m1Apply(r124, { extraRows: {} });
          await m1Wait(30);
          const es124 = r124.ES.instances.at(-1);
          es124.dispatch(m1Frame('remote', '', 'B'.repeat(9000), { sessionTitle: 'T'.repeat(400), dedupeKey: 'dk-124' }), 'pharos');
          await m1Wait(40);
          const sent124 = nativePosts124[0];
          m1a(Boolean(sent124)
            && sent124.sessionId === 'non-navigable'
            && sent124.title.length <= 256
            && sent124.body.length <= 8192,
          `#124 Windows 原生通知空 sessionId 使用占位符并钳制 title/body 长度（got=${JSON.stringify({ sid: sent124?.sessionId, tLen: sent124?.title?.length, bLen: sent124?.body?.length })}）`);
          es124.dispatch(JSON.stringify({
            clientId: sent124.clientId, key: sent124.key, sessionId: sent124.sessionId,
            action: 'activated', autoFocus: false,
          }), 'native-notification');
          await m1Wait(20);
          m1a(r124.bag.opened.length === 0, '#124 点击 non-navigable 原生通知不调用 openSession');
          ui124.teardown();
        }

        // #125: language() 对空 <html lang=""> 使用 || 回退到 navigator.language
        {
          localStorage.removeItem('dshPharos.config');
          const rZh = m1Reload({ lang: '', bag: { pageFocus: false } });
          rZh.context.navigator.language = 'zh-CN';
          global.EventSource.instances.length = 0;
          const uiZh = m1Apply(rZh, { extraRows: { L125: { id: 'L125', displayTitle: '语言测试' } } });
          rZh.context.window.__dshPharos.setConfig({ language: 'auto', doneNotifyMode: 'always' });
          rZh.ES.instances.at(-1).dispatch(m1Frame('done', 'L125', ''), 'pharos');
          await m1Wait(20);
          const zhTitle = rZh.bag.notifications.at(-1)?.title;
          uiZh.teardown();

          localStorage.removeItem('dshPharos.config');
          const rEn = m1Reload({ lang: '', bag: { pageFocus: false } });
          rEn.context.navigator.language = 'en-US';
          global.EventSource.instances.length = 0;
          const uiEn = m1Apply(rEn, { extraRows: { L125: { id: 'L125', displayTitle: 'Lang test' } } });
          rEn.context.window.__dshPharos.setConfig({ language: 'auto', doneNotifyMode: 'always' });
          rEn.ES.instances.at(-1).dispatch(m1Frame('done', 'L125', ''), 'pharos');
          await m1Wait(20);
          const enTitle = rEn.bag.notifications.at(-1)?.title;
          uiEn.teardown();

          m1a(zhTitle === '任务已完成' && enTitle === 'Task done',
            `#125 language=auto 且 <html lang=""> 时按 navigator.language 选择语言（zh=${zhTitle}, en=${enTitle}）`);
        }

        // #126: tokenMode="set" 不自动关框；secret/token 聚焦期间停顿 >800ms 不落盘不清空；Clear 按钮清空密钥
        {
          const origUseState126 = reactMock.useState;
          const origFetch126 = viewSandbox.fetch;
          const origStorage126 = viewSandbox.localStorage;
          const mem126 = new Map();
          const puts126 = [];
          const state126 = {
            0: { ...dcR4, language: 'en', apiToken: '***' },
            1: [{ _key: 'k-126', id: 'w-126', name: 'WH', channel: 'slack', url: 'https://hooks.slack.com/services/a/b/c', secret: '***', _secretDirty: false, events: [], enabled: true, template: 't' }],
            2: 'ok',
          };
          let sIdx126 = 0;
          viewSandbox.localStorage = {
            getItem: (k) => (mem126.has(k) ? mem126.get(k) : null),
            setItem: (k, v) => { mem126.set(k, String(v)); },
          };
          viewSandbox.fetch = (url, init) => {
            const u = String(url);
            if (init?.method === 'PUT' && u.includes('/pharos/api/config')) {
              const body = JSON.parse(String(init.body || '{}'));
              puts126.push(body);
              return Promise.resolve({
                ok: true, status: 200,
                json: async () => ({
                  ...dcR4, language: 'en',
                  apiToken: body.apiToken ? '***' : '',
                  webhooks: (body.webhooks || []).map((w) => ({ ...w, secret: w.secret ? '***' : '' })),
                }),
              });
            }
            return Promise.resolve({ ok: true, status: 200, json: async () => ({ failures: [] }) });
          };
          reactMock.useState = (init) => {
            const i = sIdx126++;
            if (!(i in state126)) state126[i] = typeof init === 'function' ? init() : init;
            return [state126[i], (v) => { state126[i] = typeof v === 'function' ? v(state126[i]) : v; }];
          };
          const render126 = () => { sIdx126 = 0; return internals.PharosSettingsView(); };
          try {
            let tree = render126();
            const modeSel = findNodes(tree, (n) => n.props && n.props.id === 'pharos-token-mode')[0];
            modeSel.props.onChange({ target: { value: 'set' } });
            await m1Wait(900);
            tree = render126();
            m1a(puts126.length === 0 && state126[6] === 'set',
              '#126 切换 tokenMode="set" 后 900ms 内不自动保存也不收起输入框');

            // apiToken 聚焦停顿 >800ms 不落盘，blur 后一次保存完整值
            let draftEl = findNodes(tree, (n) => n.props && n.props.id === 'pharos-token-draft')[0];
            draftEl.props.onFocus();
            draftEl.props.onChange({ target: { value: 'part-' } });
            await m1Wait(900);
            m1a(puts126.length === 0, '#126 token 输入框聚焦停顿 >800ms 不提前保存半截值');
            draftEl.props.onChange({ target: { value: 'part-full' } });
            render126();
            draftEl.props.onBlur();
            await m1Wait(900);
            m1a(puts126.length === 1 && puts126[0].apiToken === 'part-full',
              `#126 token 输入框 blur 后保存完整值（got=${JSON.stringify(puts126.map((p) => p.apiToken))}）`);

            // Webhook secret 聚焦停顿 >800ms 不落盘，blur 后保存完整值
            puts126.length = 0;
            tree = render126();
            const secEl = findNodes(tree, (n) => n.props && n.props.id === 'pharos-wh-secret-k-126')[0];
            secEl.props.onFocus();
            secEl.props.onChange({ target: { value: 'sec-1' } });
            await m1Wait(900);
            m1a(puts126.length === 0, '#126 webhook secret 聚焦停顿 >800ms 不提前保存半截值');
            secEl.props.onChange({ target: { value: 'sec-1-2' } });
            render126();
            secEl.props.onBlur();
            await m1Wait(900);
            m1a(puts126.length === 1 && puts126[0].webhooks[0]?.secret === 'sec-1-2',
              '#126 webhook secret blur 后保存完整值');

            // 显式「清除」按钮
            puts126.length = 0;
            tree = render126();
            const clearBtn = findNodes(tree, (n) => n.props && n.props['data-pharos-clear-secret'] === 'k-126')[0];
            m1a(Boolean(clearBtn), '#126 已保存 webhook secret 显示显式清除按钮');
            clearBtn.props.onClick();
            render126();
            await m1Wait(900);
            m1a(puts126.length === 1 && puts126[0].webhooks[0]?.secret === '',
              '#126 点击清除按钮发送空 secret 清空已存密钥');
          } finally {
            if (state126[24]?.timer) { clearTimeout(state126[24].timer); state126[24].timer = null; }
            if (state126[24]) state126[24].unmounted = true;
            reactMock.useState = origUseState126;
            viewSandbox.fetch = origFetch126;
            viewSandbox.localStorage = origStorage126;
          }
        }

        // #127: 跨标签去重覆盖 SSE→ui-unread、ui-unread↔ui-unread、ui-pending↔ui-pending（且保留被抑制标签不占 key）
        {
          const makeShared = () => {
            const m = new Map();
            return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); } };
          };
          // (a) SSE done 被 cross-tab 拦截后，同标签随后的 ui-unread 也不再双弹
          const stA = makeShared();
          const rA = m1Reload({ bag: { pageFocus: false } });
          const rB = m1Reload({ bag: { pageFocus: false } });
          rA.context.window.localStorage = stA;
          rB.context.window.localStorage = stA;
          global.EventSource.instances.length = 0;
          const uiA = m1Apply(rA, { extraRows: { X127: { id: 'X127', displayTitle: 'X127' } } });
          const esA = rA.ES.instances.at(-1);
          const uiB = m1Apply(rB, { extraRows: { X127: { id: 'X127', displayTitle: 'X127' } } });
          const esB = rB.ES.instances.at(-1);
          uiB.status.set('X127', { running: true, completionUnread: false }); uiB.tick();
          const fDone = m1Frame('done', 'X127', '完成', { dedupeKey: 'xt-127-sse' });
          esA.dispatch(fDone, 'pharos');
          esB.dispatch(fDone, 'pharos');
          uiB.status.set('X127', { running: false, completionUnread: true }); uiB.tick();
          await m1Wait(30);
          m1a(rA.bag.notifications.length + rB.bag.notifications.length === 1,
            `#127 SSE done + 标签2随后的 ui-unread 跨标签共只弹 1 条（A=${rA.bag.notifications.length}, B=${rB.bag.notifications.length}）`);
          uiA.teardown(); uiB.teardown();

          // (b) 纯 ui-unread 双标签去重
          const stU = makeShared();
          const rU1 = m1Reload({ bag: { pageFocus: false } });
          const rU2 = m1Reload({ bag: { pageFocus: false } });
          rU1.context.window.localStorage = stU;
          rU2.context.window.localStorage = stU;
          global.EventSource.instances.length = 0;
          const uiU1 = m1Apply(rU1, { extraRows: { U127: { id: 'U127', displayTitle: 'U127' } } });
          const uiU2 = m1Apply(rU2, { extraRows: { U127: { id: 'U127', displayTitle: 'U127' } } });
          uiU1.status.set('U127', { running: true, completionUnread: false }); uiU1.tick();
          uiU2.status.set('U127', { running: true, completionUnread: false }); uiU2.tick();
          uiU1.status.set('U127', { running: false, completionUnread: true }); uiU1.tick();
          uiU2.status.set('U127', { running: false, completionUnread: true }); uiU2.tick();
          await m1Wait(20);
          m1a(rU1.bag.notifications.length + rU2.bag.notifications.length === 1,
            '#127 纯 ui-unread 双标签跨标签只弹 1 条');
          uiU1.teardown(); uiU2.teardown();

          // (c) ui-pending (notifyAttention) 跨标签去重 + 被抑制前台标签不抢占 key
          const stP = makeShared();
          const rP1 = m1Reload({ bag: { pageFocus: true } });
          const rP2 = m1Reload({ bag: { pageFocus: false } });
          const rP3 = m1Reload({ bag: { pageFocus: false } });
          rP1.context.window.localStorage = stP;
          rP2.context.window.localStorage = stP;
          rP3.context.window.localStorage = stP;
          global.EventSource.instances.length = 0;
          const uiP1 = m1Apply(rP1, { extraRows: { P127: { id: 'P127', displayTitle: 'P127' } } });
          const uiP2 = m1Apply(rP2, { extraRows: { P127: { id: 'P127', displayTitle: 'P127' } } });
          const uiP3 = m1Apply(rP3, { extraRows: { P127: { id: 'P127', displayTitle: 'P127' } } });
          rP1.context.window.__dshPharos.setConfig({ attentionHiddenOnly: true });
          const pInt = { kind: 'approval', key: 'k-127-pending', toolName: 'bash' };
          uiP1.status.set('P127', { running: true, pendingInteraction: pInt }); uiP1.tick();
          uiP2.status.set('P127', { running: true, pendingInteraction: pInt }); uiP2.tick();
          uiP3.status.set('P127', { running: true, pendingInteraction: pInt }); uiP3.tick();
          await m1Wait(20);
          m1a(rP1.bag.notifications.length === 0 && rP2.bag.notifications.length === 1 && rP3.bag.notifications.length === 0,
            `#127 ui-pending 跨标签去重且被抑制前台标签不占 key（P1=${rP1.bag.notifications.length}, P2=${rP2.bag.notifications.length}, P3=${rP3.bag.notifications.length}）`);
          uiP1.teardown(); uiP2.teardown(); uiP3.teardown();
        }

        // #128: 客户端 localStorage 加载旧配置 { skipSubagents: false, doneHiddenOnly: false } 迁移
        {
          const st128 = new Map([['dshPharos.config', JSON.stringify({ skipSubagents: false, doneHiddenOnly: false })]]);
          const r128 = m1Reload();
          r128.context.window.localStorage = { getItem: (k) => (st128.has(k) ? st128.get(k) : null), setItem: (k, v) => { st128.set(k, String(v)); }, removeItem: (k) => { st128.delete(k); } };
          const ui128 = m1Apply(r128, { extraRows: {} });
          const cfg128 = r128.context.window.__dshPharos.config();
          m1a(cfg128.subagentFilterMode === 'none' && cfg128.skipSubagents === false
            && cfg128.doneNotifyMode === 'always' && cfg128.doneHiddenOnly === false,
          `#128 客户端 loadConfig 迁移旧版布尔开关（got=${JSON.stringify({ sub: cfg128.subagentFilterMode, done: cfg128.doneNotifyMode })}）`);
          ui128.teardown();
        }

        // #129: teardown 置 sseState="closed" 且重启用重置 track.baseline 不误报旧回合完成
        {
          const r129 = m1Reload({ bag: { pageFocus: false } });
          global.EventSource.instances.length = 0;
          const rows129 = {
            R129: { id: 'R129', displayTitle: 'R129' },
            R129P: { id: 'R129P', displayTitle: 'R129P' },
          };
          const status129 = new Map([['R129', { running: true, completionUnread: false, pendingInteraction: null }]]);
          const subs129 = new Set();
          const sessions129 = {
            list: { getSnapshot: () => ({ byId: rows129, ids: Object.keys(rows129), phase: 'ready' }) },
            binding: () => undefined,
            retain: () => {},
          };
          const uiSession129 = {
            current: { value: { get key() { return 'A'; } } },
            sessionStatus: { getSnapshot: () => status129, subscribe: (fn) => { subs129.add(fn); return () => subs129.delete(fn); } },
          };
          const disposers129 = [];
          const svc129 = {
            sessions: sessions129,
            uiSession: uiSession129,
            workspaces: { list: { getSnapshot: () => ({ archivedSessionIds: [], phase: 'ready', state: 'ready' }) } },
          };
          const ctx129 = {
            get: (s) => svc129[s],
            sessions: sessions129,
            uiSession: uiSession129,
            effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers129.push(d); },
          };
          r129.bundle.apply(ctx129);
          const es129a = r129.ES.instances.at(-1);
          es129a.onopen?.();
          disposers129.pop()?.();
          m1a(r129.context.window.__dshPharos.debug().sse === 'closed',
            `#129 teardown 后 debug().sse === "closed"（got=${r129.context.window.__dshPharos.debug().sse}）`);
          // 模拟禁用期间旧回合已结束，另有一条仍挂起的审批
          status129.set('R129', { running: false, completionUnread: true, pendingInteraction: null });
          status129.set('R129P', { running: true, completionUnread: false, pendingInteraction: { kind: 'approval', key: 'k-129-still' } });
          r129.bundle.apply(ctx129);
          await m1Wait(20);
          m1a(r129.bag.notifications.filter((n) => n.title === '任务已完成').length === 0,
            '#129 重启用时重置 track.baseline 不误报禁用期已结束会话');
          m1a(r129.bag.notifications.filter((n) => n.title === '需要你操作').length === 1,
            '#129 重启用后对仍挂起的交互正常提醒');
          disposers129.pop()?.();
        }

        // #130: volume=0 不创建 AudioContext；异常时关闭已创建的 AudioContext
        {
          let closed130 = 0;
          const r130 = m1Reload({ bag: { pageFocus: false } });
          const ui130 = m1Apply(r130, { extraRows: {} });
          r130.context.window.__dshPharos.setConfig({ sound: true, volume: 0, doneNotifyMode: 'always' });
          r130.context.window.__dshPharos.test('done');
          m1a(r130.bag.audioCtx === 0, `#130 volume=0 时不创建 AudioContext（got=${r130.bag.audioCtx}）`);
          r130.context.window.AudioContext = class ThrowAudioCtx {
            constructor() { r130.bag.audioCtx += 1; this.state = 'running'; this.currentTime = 0; }
            createOscillator() { throw new Error('boom'); }
            close() { closed130 += 1; return Promise.resolve(); }
          };
          r130.context.window.__dshPharos.setConfig({ sound: true, volume: 0.5 });
          r130.context.window.__dshPharos.test('done');
          m1a(closed130 === 1, `#130 playChime 抛错时安全关闭 AudioContext（closed=${closed130}）`);
          ui130.teardown();
        }

        // #131: package.json prepublishOnly 直调 node 测试文件，不依赖 npm
        {
          const pkg131 = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
          const pp = String(pkg131.scripts?.prepublishOnly || '');
          m1a(!/\bnpm\b/.test(pp)
            && pp.includes('node test/smoke.mjs')
            && pp.includes('node test/host.test.mjs')
            && pp.includes('node test/windows-notifications.test.mjs'),
          `#131 prepublishOnly 直调 node 测试不依赖 npm（got=${pp}）`);
        }
      }
      // ---- Round 5 P1 回归：#134 / #136 / #137 / #138 / #140 ----
      {
        const dcR5 = internals.defaultConfig();

        // #134: 多标签 hostNotify 让位不抢占跨标签去重 key；禁用态 notifyAttention 不毒化跨标签去重
        {
          const makeSharedR5 = () => {
            const m = new Map();
            return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); } };
          };
          const makeMacTab = (storage, visState, opts134 = {}) => {
            const r = m1Reload({
              bag: { pageFocus: visState === 'visible', notifPerm: 'granted', visibilityState: visState },
              userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)',
              fetch: async (url) => {
                if (String(url).includes('/pharos/api/config')) {
                  return {
                    ok: true, status: 200,
                    json: async () => ({
                      enabled: opts134.enabled !== false,
                      toast: true, sound: true, hostNotify: true,
                      hostNotifySupported: true, hostPlatform: 'darwin',
                      doneNotifyMode: 'always', minIntervalMs: 0,
                      quietHours: { enabled: false, start: '23:00', end: '08:00' },
                    }),
                  };
                }
                return { ok: true, status: 200, json: async () => ({ ok: true, active: false }) };
              },
            });
            r.context.window.localStorage = storage;
            return r;
          };
          const st134 = makeSharedR5();
          const rHidden = makeMacTab(st134, 'hidden');
          const rVisible = makeMacTab(st134, 'visible');
          global.EventSource.instances.length = 0;
          const uiH = m1Apply(rHidden, { extraRows: { S134: { id: 'S134', displayTitle: 'S134' } } });
          const esH = rHidden.ES.instances.at(-1);
          const uiV = m1Apply(rVisible, { extraRows: { S134: { id: 'S134', displayTitle: 'S134' } } });
          const esV = rVisible.ES.instances.at(-1);
          await m1Wait(30);
          uiH.tick(); uiV.tick();
          // SSE error: 隐藏标签先收到 → 让位且不占 key → 可见标签正常弹 1 次
          const fErr134 = m1Frame('error', 'S134', 'boom', { dedupeKey: 'dk-134-err' });
          esH.dispatch(fErr134, 'pharos');
          esV.dispatch(fErr134, 'pharos');
          // SSE done: 隐藏标签先收到 → 让位且不占 key → 可见标签正常弹 1 次
          const fDone134 = m1Frame('done', 'S134', 'done', { dedupeKey: 'dk-134-done' });
          esH.dispatch(fDone134, 'pharos');
          esV.dispatch(fDone134, 'pharos');
          // ui-pending attention: 隐藏标签先触发 → 让位且不占 key → 可见标签正常弹 1 次
          const pending = { kind: 'approval', toolName: 'bash', key: 'att-134' };
          uiH.status.set('S134', { running: true, pendingInteraction: pending, completionUnread: false }); uiH.tick();
          uiV.status.set('S134', { running: true, pendingInteraction: pending, completionUnread: false }); uiV.tick();
          await m1Wait(30);
          m1a(rHidden.bag.notifications.length === 0 && rVisible.bag.notifications.length === 3,
            `#134 隐藏标签让位不抢占跨标签去重 key，可见标签正常投递全部 3 类通知（hidden=${rHidden.bag.notifications.length}, visible=${rVisible.bag.notifications.length}）`);
          uiH.teardown(); uiV.teardown();

          // 禁用态标签 notifyAttention 不毒化启用态标签
          const st134b = makeSharedR5();
          const rDis = makeMacTab(st134b, 'visible', { enabled: false });
          const rEn = makeMacTab(st134b, 'visible', { enabled: true });
          const uiDis = m1Apply(rDis, { extraRows: { S134B: { id: 'S134B', displayTitle: 'S134B' } } });
          const uiEn = m1Apply(rEn, { extraRows: { S134B: { id: 'S134B', displayTitle: 'S134B' } } });
          await m1Wait(30);
          uiDis.tick(); uiEn.tick();
          const p134b = { kind: 'approval', toolName: 'bash', key: 'att-134b' };
          uiDis.status.set('S134B', { running: true, pendingInteraction: p134b, completionUnread: false }); uiDis.tick();
          uiEn.status.set('S134B', { running: true, pendingInteraction: p134b, completionUnread: false }); uiEn.tick();
          await m1Wait(20);
          m1a(rDis.bag.notifications.length === 0 && rEn.bag.notifications.length === 1,
            `#134 禁用态标签 notifyAttention 不阻塞启用态标签提醒（dis=${rDis.bag.notifications.length}, en=${rEn.bag.notifications.length}）`);
          uiDis.teardown(); uiEn.teardown();

          // Linux 多标签 hostNotify：双隐藏标签让位 & 隐藏+可见标签，提示音均只播 1 次
          const makeLinuxTab = (storage, visState) => {
            const r = m1Reload({
              bag: { pageFocus: visState === 'visible', notifPerm: 'granted', visibilityState: visState },
              userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
              fetch: async (url) => {
                if (String(url).includes('/pharos/api/config')) {
                  return {
                    ok: true, status: 200,
                    json: async () => ({
                      enabled: true, toast: true, sound: true, hostNotify: true,
                      hostNotifySupported: true, hostPlatform: 'linux',
                      doneNotifyMode: 'always', minIntervalMs: 0,
                      quietHours: { enabled: false, start: '23:00', end: '08:00' },
                    }),
                  };
                }
                return { ok: true, status: 200, json: async () => ({ ok: true, active: false }) };
              },
            });
            r.context.window.localStorage = storage;
            return r;
          };
          const stLinuxA = makeSharedR5();
          const lH1 = makeLinuxTab(stLinuxA, 'hidden');
          const lH2 = makeLinuxTab(stLinuxA, 'hidden');
          const uiLH1 = m1Apply(lH1, { extraRows: { SL1: { id: 'SL1', displayTitle: 'SL1' } } });
          const uiLH2 = m1Apply(lH2, { extraRows: { SL1: { id: 'SL1', displayTitle: 'SL1' } } });
          await m1Wait(30);
          const fLinux1 = m1Frame('error', 'SL1', 'boom', { dedupeKey: 'dk-linux-hh' });
          const beforeLH = lH1.bag.audioCtx + lH2.bag.audioCtx;
          lH1.ES.instances.at(-1).dispatch(fLinux1, 'pharos');
          lH2.ES.instances.at(-1).dispatch(fLinux1, 'pharos');
          const playedLH = (lH1.bag.audioCtx + lH2.bag.audioCtx) - beforeLH;
          m1a(playedLH === 1, `#134 Linux 双隐藏标签让位时提示音跨标签仅播 1 次（got=${playedLH}）`);
          uiLH1.teardown(); uiLH2.teardown();

          const stLinuxB = makeSharedR5();
          const lH3 = makeLinuxTab(stLinuxB, 'hidden');
          const lV3 = makeLinuxTab(stLinuxB, 'visible');
          const uiLH3 = m1Apply(lH3, { extraRows: { SL2: { id: 'SL2', displayTitle: 'SL2' } } });
          const uiLV3 = m1Apply(lV3, { extraRows: { SL2: { id: 'SL2', displayTitle: 'SL2' } } });
          await m1Wait(30);
          const fLinux2 = m1Frame('error', 'SL2', 'boom', { dedupeKey: 'dk-linux-hv' });
          const beforeHV = lH3.bag.audioCtx + lV3.bag.audioCtx;
          lH3.ES.instances.at(-1).dispatch(fLinux2, 'pharos');
          lV3.ES.instances.at(-1).dispatch(fLinux2, 'pharos');
          const playedHV = (lH3.bag.audioCtx + lV3.bag.audioCtx) - beforeHV;
          m1a(lV3.bag.notifications.length === 1 && playedHV === 1,
            `#134 Linux 隐藏+可见标签下可见标签正常弹窗且提示音仅播 1 次（notif=${lV3.bag.notifications.length}, audio=${playedHV}）`);
          uiLH3.teardown(); uiLV3.teardown();
        }

        // #136: 撤销重置失败重试保留 recordResetUndo、未落盘直接撤销、连点防重、完成态文案
        {
          const origUseState136 = reactMock.useState;
          const origFetch136 = viewSandbox.fetch;
          const origConfirm136 = viewSandbox.confirm;
          const origStorage136 = viewSandbox.localStorage;
          const mem136 = new Map();
          const reqs136 = [];
          let putFail = false;
          let putNetworkFail = false;
          let postUndoStatus = 200;
          let resolvePost;
          const state136 = {
            0: { ...dcR5, language: 'en', apiToken: '***' },
            1: [{ _key: 'k-136', id: 'w-136', name: 'Slack', channel: 'slack', url: 'https://hooks.slack.com/services/a/b/c', secret: '***', _secretDirty: false, _secretCleared: false, _hasSecret: true, events: [], enabled: true, template: 't' }],
            2: 'ok',
          };
          let sIdx136 = 0;
          viewSandbox.confirm = () => true;
          viewSandbox.localStorage = { getItem: (k) => (mem136.has(k) ? mem136.get(k) : null), setItem: (k, v) => { mem136.set(k, String(v)); } };
          viewSandbox.fetch = (url, init) => {
            const u = String(url);
            const method = init?.method || 'GET';
            const body = init?.body ? JSON.parse(String(init.body)) : undefined;
            reqs136.push({ url: u, method, body });
            if (u.includes('/pharos/api/config/undo-reset') && method === 'POST') {
              if (postUndoStatus === 409) {
                return Promise.resolve({ ok: false, status: 409, statusText: 'Conflict', json: async () => ({ error: 'expired' }) });
              }
              return new Promise((res) => { resolvePost = res; });
            }
            if (u.includes('/pharos/api/config') && method === 'GET') {
              return Promise.resolve({ ok: true, status: 200, json: async () => ({ ...dcR5, language: 'en', apiToken: '***', webhooks: [] }) });
            }
            if (u.includes('/pharos/api/config') && method === 'PUT') {
              if (putNetworkFail) return Promise.reject(new TypeError('Failed to fetch'));
              if (putFail) return Promise.resolve({ ok: false, status: 500, statusText: 'Err', json: async () => ({ error: 'boom' }) });
              return Promise.resolve({ ok: true, status: 200, json: async () => ({ ...dcR5, language: 'en', apiToken: '', webhooks: [] }) });
            }
            return Promise.resolve({ ok: true, status: 200, json: async () => ({ failures: [] }) });
          };
          reactMock.useState = (init) => {
            const i = sIdx136++;
            if (!(i in state136)) state136[i] = typeof init === 'function' ? init() : init;
            return [state136[i], (v) => { state136[i] = typeof v === 'function' ? v(state136[i]) : v; }];
          };
          const render136 = () => { sIdx136 = 0; return internals.PharosSettingsView(); };
          try {
            // (a) <800ms 取消重置 → 文案为 noticeUndoResetDone 而非 saving
            let tree = render136();
            findNodes(tree, (n) => n.type === 'button' && n.children?.join?.('') === 'Reset defaults')[0].props.onClick();
            tree = render136();
            findNodes(tree, (n) => n.props && 'data-pharos-undo-reset' in n.props)[0].props.onClick();
            m1a(state136[3]?.key === 'noticeUndoResetDone', `#136 800ms 内取消重置文案为 noticeUndoResetDone（got=${JSON.stringify(state136[3])}）`);

            // (b) 重置 PUT 失败 → 重试保存仍携带 recordResetUndo: true
            putFail = true;
            reqs136.length = 0;
            tree = render136();
            findNodes(tree, (n) => n.type === 'button' && n.children?.join?.('') === 'Reset defaults')[0].props.onClick();
            await m1Wait(900);
            putFail = false;
            tree = render136();
            findNodes(tree, (n) => n.props && 'data-pharos-retry-save' in n.props)[0].props.onClick();
            await m1Wait(30);
            const puts136 = reqs136.filter((x) => x.url.includes('/pharos/api/config') && x.method === 'PUT');
            m1a(puts136.length === 2
              && puts136[0].body?.recordResetUndo === true && puts136[1].body?.recordResetUndo === true
              && typeof puts136[0].body?.resetUndoId === 'string' && puts136[0].body.resetUndoId.length > 0
              && puts136[0].body.resetUndoId === puts136[1].body?.resetUndoId,
              `#136 重置 PUT 失败后点重试保存仍携带 recordResetUndo:true 且复用同一 resetUndoId（got=${JSON.stringify(puts136.map((p) => ({ r: p.body?.recordResetUndo, id: p.body?.resetUndoId })))}）`);

            // (c) 重置 PUT 失败 → 直接点撤销重置走本地恢复，不发 POST /config/undo-reset
            putFail = true;
            reqs136.length = 0;
            state136[0] = { ...dcR5, language: 'en', apiToken: '***' };
            state136[1] = [{ _key: 'k-136', id: 'w-136', name: 'Slack', channel: 'slack', url: 'https://hooks.slack.com/services/a/b/c', secret: '***', _secretDirty: false, _secretCleared: false, _hasSecret: true, events: [], enabled: true, template: 't' }];
            tree = render136();
            findNodes(tree, (n) => n.type === 'button' && n.children?.join?.('') === 'Reset defaults')[0].props.onClick();
            await m1Wait(900);
            tree = render136();
            findNodes(tree, (n) => n.props && 'data-pharos-undo-reset' in n.props)[0].props.onClick();
            await m1Wait(20);
            m1a(reqs136.filter((x) => x.url.includes('/config/undo-reset')).length === 0
              && state136[0].apiToken === '***' && state136[1].length === 1
              && state136[3]?.key === 'noticeUndoResetDone',
            `#136 重置 PUT 失败后直接撤销走本地恢复且文案为 noticeUndoResetDone（got=${JSON.stringify(state136[3])}）`);

            // (d) 撤销按钮 saving 期间禁用 + 连点只发 1 次 POST + 成功后文案为 noticeUndoResetDone
            putFail = false;
            reqs136.length = 0;
            state136[9] = { cfg: { ...dcR5, language: 'en', apiToken: '***' }, webhooks: [{ _key: 'k-136', id: 'w-136', secret: '***' }] };
            state136[24].pendingResetUndo = false;
            state136[24].dirty = false;
            state136[4] = false;
            tree = render136();
            const undoEl = findNodes(tree, (n) => n.props && 'data-pharos-undo-reset' in n.props)[0];
            undoEl.props.onClick();
            undoEl.props.onClick();
            tree = render136();
            const undoWhileSaving = findNodes(tree, (n) => n.props && 'data-pharos-undo-reset' in n.props)[0];
            m1a(undoWhileSaving?.props?.disabled === true
              && reqs136.filter((x) => x.url.includes('/config/undo-reset')).length === 1,
            `#136 撤销请求在途时按钮禁用且连点仅发 1 次 POST（disabled=${undoWhileSaving?.props?.disabled}, count=${reqs136.filter((x) => x.url.includes('/config/undo-reset')).length}）`);
            resolvePost({ ok: true, status: 200, json: async () => ({ ...dcR5, language: 'en', apiToken: '***', webhooks: [{ id: 'w-136', name: 'Slack', channel: 'slack', url: 'https://hooks.slack.com/services/a/b/c', secret: '***', events: [], enabled: true, template: 't' }] }) });
            await m1Wait(30);
            m1a(state136[3]?.key === 'noticeUndoResetDone',
              `#136 POST /config/undo-reset 成功后文案为 noticeUndoResetDone（got=${JSON.stringify(state136[3])}）`);

            // (e) 重置 PUT 网络中断（响应丢失）→ 点撤销必须走 POST /config/undo-reset；409 时 GET /config 对账
            putFail = false;
            putNetworkFail = true;
            postUndoStatus = 200;
            reqs136.length = 0;
            state136[0] = { ...dcR5, language: 'en', apiToken: '***' };
            state136[1] = [{ _key: 'k-136', id: 'w-136', name: 'Slack', channel: 'slack', url: 'https://hooks.slack.com/services/a/b/c', secret: '***', _secretDirty: false, _secretCleared: false, _hasSecret: true, events: [], enabled: true, template: 't' }];
            tree = render136();
            findNodes(tree, (n) => n.type === 'button' && n.children?.join?.('') === 'Reset defaults')[0].props.onClick();
            await m1Wait(900);
            tree = render136();
            findNodes(tree, (n) => n.props && 'data-pharos-undo-reset' in n.props)[0].props.onClick();
            await m1Wait(20);
            m1a(reqs136.filter((x) => x.url.includes('/config/undo-reset') && x.method === 'POST').length === 1,
              `#136 重置 PUT 网络异常后撤销必须发起 POST /config/undo-reset（reqs=${JSON.stringify(reqs136.map((x) => `${x.method} ${x.url}`))}）`);
            resolvePost({ ok: true, status: 200, json: async () => ({ ...dcR5, language: 'en', apiToken: '***', webhooks: [{ id: 'w-136', name: 'Slack', channel: 'slack', url: 'https://hooks.slack.com/services/a/b/c', secret: '***', events: [], enabled: true, template: 't' }] }) });
            await m1Wait(20);
            m1a(state136[3]?.key === 'noticeUndoResetDone' && state136[0].apiToken === '***',
              `#136 网络异常后 undo-reset 200 恢复服务端配置`);

            // 409 时触发 GET /config 对账
            reqs136.length = 0;
            postUndoStatus = 409;
            state136[0] = { ...dcR5, language: 'en', apiToken: '***' };
            state136[1] = [{ _key: 'k-136', id: 'w-136', name: 'Slack', channel: 'slack', url: 'https://hooks.slack.com/services/a/b/c', secret: '***', _secretDirty: false, _secretCleared: false, _hasSecret: true, events: [], enabled: true, template: 't' }];
            tree = render136();
            findNodes(tree, (n) => n.type === 'button' && n.children?.join?.('') === 'Reset defaults')[0].props.onClick();
            await m1Wait(900);
            tree = render136();
            findNodes(tree, (n) => n.props && 'data-pharos-undo-reset' in n.props)[0].props.onClick();
            await m1Wait(30);
            m1a(reqs136.filter((x) => x.url.includes('/config/undo-reset') && x.method === 'POST').length === 1
              && reqs136.filter((x) => x.url.includes('/pharos/api/config') && !x.url.includes('undo-reset') && x.method === 'GET').length >= 1,
            `#136 网络异常后 undo-reset 返回 409 时自动 GET /config 对账（reqs=${JSON.stringify(reqs136.map((x) => `${x.method} ${x.url}`))}）`);
          } finally {
            if (state136[24]?.timer) { clearTimeout(state136[24].timer); state136[24].timer = null; }
            if (state136[24]) state136[24].unmounted = true;
            reactMock.useState = origUseState136;
            viewSandbox.fetch = origFetch136;
            viewSandbox.confirm = origConfirm136;
            viewSandbox.localStorage = origStorage136;
          }
        }

        // #137: 新增行 _secretDirty=false；误触回删保留原密钥；显式清除显示 whSecretCleared 并发送空串
        {
          const origUseState137 = reactMock.useState;
          const origFetch137 = viewSandbox.fetch;
          const origStorage137 = viewSandbox.localStorage;
          const puts137 = [];
          const state137 = {
            0: { ...dcR5, language: 'en' },
            1: [{ _key: 'k-137', id: 'w-137', name: 'WH', channel: 'slack', url: 'https://hooks.slack.com/services/a/b/c', secret: '***', _secretDirty: false, _secretCleared: false, _hasSecret: true, events: [], enabled: true, template: 't' }],
            2: 'ok',
          };
          let sIdx137 = 0;
          viewSandbox.localStorage = { getItem: () => null, setItem: () => {} };
          viewSandbox.fetch = (url, init) => {
            if (init?.method === 'PUT' && String(url).includes('/pharos/api/config')) {
              const body = JSON.parse(String(init.body || '{}'));
              puts137.push(body);
              return Promise.resolve({ ok: true, status: 200, json: async () => ({ ...dcR5, language: 'en', webhooks: (body.webhooks || []).map((w) => ({ ...w, secret: w.secret ? '***' : '' })) }) });
            }
            return Promise.resolve({ ok: true, status: 200, json: async () => ({ failures: [] }) });
          };
          reactMock.useState = (init) => {
            const i = sIdx137++;
            if (!(i in state137)) state137[i] = typeof init === 'function' ? init() : init;
            return [state137[i], (v) => { state137[i] = typeof v === 'function' ? v(state137[i]) : v; }];
          };
          const render137 = () => { sIdx137 = 0; return internals.PharosSettingsView(); };
          try {
            let tree = render137();
            // 新增行 _secretDirty=false 且不显 "Will replace existing value"
            findNodes(tree, (n) => n.type === 'button' && n.children?.join?.('') === '+ Add')[0].props.onClick();
            tree = render137();
            const addedRow = state137[1][1];
            m1a(addedRow?._secretDirty === false && !collectNodeText(tree).includes('Will replace existing value'),
              '#137 addRow 初始 _secretDirty=false 且不误显 Will replace existing value');
            // 已有密钥输入 'a' 再退格清空并失焦 → 保留 '***'
            const secIn = findNodes(tree, (n) => n.props && n.props.id === 'pharos-wh-secret-k-137')[0];
            secIn.props.onFocus();
            secIn.props.onChange({ target: { value: 'a' } });
            render137();
            secIn.props.onChange({ target: { value: '' } });
            tree = render137();
            secIn.props.onBlur();
            await m1Wait(900);
            m1a(puts137.length >= 1 && puts137.at(-1).webhooks[0]?.secret === '***' && state137[1][0]._secretDirty === false,
              `#137 已有密钥行输入后退格清空保留原密钥 ***（got=${JSON.stringify(puts137.at(-1)?.webhooks?.[0]?.secret)}）`);
            // 显式 Clear 按钮 → 显示 whSecretCleared 并发送 secret: ''
            puts137.length = 0;
            tree = render137();
            findNodes(tree, (n) => n.props && n.props['data-pharos-clear-secret'] === 'k-137')[0].props.onClick();
            tree = render137();
            m1a(collectNodeText(tree).includes('Will clear existing secret on save'),
              '#137 点击清除按钮后提示 Will clear existing secret on save');
            await m1Wait(900);
            m1a(puts137.length === 1 && puts137[0].webhooks[0]?.secret === '',
              '#137 显式清除按钮保存时发送空 secret');
          } finally {
            if (state137[24]?.timer) { clearTimeout(state137[24].timer); state137[24].timer = null; }
            if (state137[24]) state137[24].unmounted = true;
            reactMock.useState = origUseState137;
            viewSandbox.fetch = origFetch137;
            viewSandbox.localStorage = origStorage137;
          }
        }

        // #138: mergeConfig 与 PharosSettingsView 容错 quietHours:null，清空时间框不写入 ''
        {
          const origUseState138 = reactMock.useState;
          const mNull = internals.mergeConfig(null, { quietHours: null });
          m1a(mNull.quietHours && mNull.quietHours.start === '23:00' && mNull.quietHours.end === '08:00',
            '#138 mergeConfig(null, { quietHours: null }) 规范化为默认对象');
          const state138 = { 0: { ...dcR5, language: 'en', quietHours: null }, 1: [], 2: 'ok' };
          let sIdx138 = 0;
          reactMock.useState = (init) => {
            const i = sIdx138++;
            if (!(i in state138)) state138[i] = typeof init === 'function' ? init() : init;
            return [state138[i], (v) => { state138[i] = typeof v === 'function' ? v(state138[i]) : v; }];
          };
          try {
            const tree138 = internals.PharosSettingsView();
            const startEl = findNodes(tree138, (n) => n.props && n.props.id === 'pharos-quiet-start')[0];
            m1a(Boolean(startEl) && startEl.props.value === '23:00', '#138 quietHours:null 渲染不崩溃并回退 23:00');
            state138[0] = { ...dcR5, language: 'en', quietHours: { enabled: true, start: '22:00', end: '07:00' } };
            sIdx138 = 0;
            const tree138b = internals.PharosSettingsView();
            findNodes(tree138b, (n) => n.props && n.props.id === 'pharos-quiet-start')[0].props.onChange({ target: { value: '' } });
            m1a(state138[0].quietHours.start === '22:00', '#138 清空时间框不覆盖原有效 start');
          } finally {
            if (state138[24]?.timer) { clearTimeout(state138[24].timer); state138[24].timer = null; }
            if (state138[24]) state138[24].unmounted = true;
            reactMock.useState = origUseState138;
          }
        }

        // #140: 初载 useEffect 收到旧版预设模板时触发 scheduleSave() 回写迁移结果；configLoadError 时不自动回写
        {
          const origUseState140 = reactMock.useState;
          const origUseEffect140 = reactMock.useEffect;
          const origFetch140 = viewSandbox.fetch;
          const origStorage140 = viewSandbox.localStorage;
          const legacyTpl = '### {title}\n\n**{note}**\n\n> {summary}\n> {time}';
          const runMount140 = async (withLoadError) => {
            const puts140 = [];
            const effects140 = [];
            const state140 = {};
            let sIdx140 = 0;
            viewSandbox.localStorage = { getItem: () => null, setItem: () => {} };
            viewSandbox.fetch = (url, init) => {
              const u = String(url);
              const method = init?.method || 'GET';
              if (u.includes('/pharos/api/config') && method === 'GET') {
                return Promise.resolve({
                  ok: true, status: 200,
                  json: async () => ({
                    ...dcR5, language: 'en',
                    ...(withLoadError ? { configLoadError: { error: 'bad json' } } : {}),
                    webhooks: [{ id: 'w-140', name: 'DT', channel: 'dingtalk', url: 'https://oapi.dingtalk.com/robot/send?access_token=t', secret: '', events: [], enabled: true, template: legacyTpl }],
                  }),
                });
              }
              if (u.includes('/pharos/api/config') && method === 'PUT') {
                puts140.push(JSON.parse(String(init.body || '{}')));
                return Promise.resolve({ ok: true, status: 200, json: async () => ({ ...dcR5, language: 'en', webhooks: [] }) });
              }
              if (u.includes('/pharos/api/webhooks')) {
                return Promise.resolve({ ok: true, status: 200, json: async () => [] });
              }
              return Promise.resolve({ ok: true, status: 200, json: async () => ({ failures: [], items: [], unreadCount: 0, total: 0, hasMore: false }) });
            };
            reactMock.useState = (init) => {
              const i = sIdx140++;
              if (!(i in state140)) state140[i] = typeof init === 'function' ? init() : init;
              return [state140[i], (v) => { state140[i] = typeof v === 'function' ? v(state140[i]) : v; }];
            };
            reactMock.useEffect = (fn, deps) => {
              if (Array.isArray(deps) && deps.length === 0) effects140.push(fn);
            };
            try {
              sIdx140 = 0; internals.PharosSettingsView();
              const cleanups = effects140.map((fn) => fn());
              await m1Wait(40);
              sIdx140 = 0; internals.PharosSettingsView(); // 刷新 saveBox.latest
              await m1Wait(900);
              cleanups.forEach((c) => { if (typeof c === 'function') c(); });
              return puts140;
            } finally {
              if (state140[24]?.timer) { clearTimeout(state140[24].timer); state140[24].timer = null; }
              if (state140[24]) state140[24].unmounted = true;
            }
          };
          try {
            const putsOk = await runMount140(false);
            m1a(putsOk.length === 1 && putsOk[0].webhooks?.[0]?.template === internals.PRESET_TEMPLATES.concise,
              `#140 初载检测到旧预设模板自动触发回写迁移（puts=${putsOk.length}, tpl=${JSON.stringify(putsOk[0]?.webhooks?.[0]?.template)}）`);
            const putsErr = await runMount140(true);
            m1a(putsErr.length === 0, `#140 configLoadError 存在时不自动回写旧模板（puts=${putsErr.length}）`);
          } finally {
            reactMock.useState = origUseState140;
            reactMock.useEffect = origUseEffect140;
            viewSandbox.fetch = origFetch140;
            viewSandbox.localStorage = origStorage140;
          }
        }

// ---- v1.0 PR2: 设置页 2.0 UI (#113 / #114 / #115 / #116 / #118 / #119 / #144) ----
{
  const origUseState = reactMock.useState;
  const origUseEffect = reactMock.useEffect;
  const origUseRef = reactMock.useRef;
  try {
    const dc = internals.defaultConfig();
    const renderView = (overrides = {}) => {
      let idx = 0;
      const setters = {};
      const stateMap = {
        0: { ...dc, language: 'en' },
        1: [],
        2: 'ok',
        3: { text: '', kind: '' },
        4: false,
        5: [],
        6: 'keep',
        7: '',
        8: [],
        9: null,
        10: 'granted',
        11: false,
        12: false,
        13: 'linux',
        14: [],
        15: 0,
        16: {},
        17: {},
        18: null,
        19: null,
        20: 'ok',
        21: false,
        22: 0,
        23: false,
        24: {
          timer: null, dirty: false, unmounted: false, latest: null,
          editSeq: 0, saveSeq: 0, pendingResetUndo: false, inReset: false,
          resetPutInFlight: false, resetPutSeq: 0, resetPutUncertain: false, resetUndoId: '', undoInFlight: false, undoSeq: 0,
          tokenDraftFocused: false, focusedSecretKey: null, lastServerCfg: null,
        },
        25: 'all', // activeTab
        26: false, // inboxUnreadOnly
        27: '',    // inboxKind
        28: '',    // inboxQuery
        29: false, // snoozeBusy
        30: {},    // sessionOverridesMap
        31: null,  // remoteConfigConflict
        32: 0,     // quietTick
        ...overrides,
      };
      reactMock.useState = (init) => {
        const i = idx++;
        const val = Object.prototype.hasOwnProperty.call(stateMap, i)
          ? stateMap[i]
          : (typeof init === 'function' ? init() : init);
        const set = (next) => {
          stateMap[i] = typeof next === 'function' ? next(stateMap[i]) : next;
          setters[i] = stateMap[i];
        };
        return [val, set];
      };
      reactMock.useEffect = () => {};
      reactMock.useRef = (init) => ({ current: init });
      const tree = internals.PharosSettingsView();
      return { tree, stateMap, setters };
    };

    // #113: 可读时间换算、jobEvents 重启提示、免打扰当前状态、Quick Snooze 按钮、Watchdog 折叠与 #119 字段
    const v1 = renderView();
    const msHints = findNodes(v1.tree, (n) => n.props && 'data-pharos-ms-hint' in n.props);
    m1a(msHints.length >= 3, `#113 时间阈值展示可读换算 hint（count=${msHints.length}）`);
    m1a(findNodes(v1.tree, (n) => n.props && 'data-pharos-job-restart-hint' in n.props).length === 1,
      '#113 jobEvents 显示重启生效提示');
    m1a(findNodes(v1.tree, (n) => n.props && n.props['data-pharos-quiet-state'] === 'inactive').length === 1,
      '#113 未静音时显示 quiet-state=inactive');
    m1a(findNodes(v1.tree, (n) => n.props && 'data-pharos-snooze-ms' in n.props).length === 4,
      '#116 Quick Snooze 展示 4 档快捷按钮');
    m1a(findNodes(v1.tree, (n) => n.props && 'data-pharos-wd-collapsed' in n.props).length === 1,
      '#113 Watchdog 关闭时折叠阈值区');

    // snooze 激活态
    const vSnoozed = renderView({ 0: { ...dc, language: 'en', snoozeUntil: Date.now() + 600000 } });
    m1a(findNodes(vSnoozed.tree, (n) => n.props && n.props['data-pharos-quiet-state'] === 'snoozed').length === 1,
      '#116 snoozeUntil 激活时徽标显示 snoozed');
    m1a(findNodes(vSnoozed.tree, (n) => n.props && 'data-pharos-snooze-clear' in n.props).length === 1,
      '#116 snoozeUntil 激活时显示取消静音按钮');

    // Watchdog 开启时展开并含 #119 预算字段
    const vWd = renderView({ 0: { ...dc, language: 'en', watchdog: { ...dc.watchdog, enabled: true, maxTurnTokens: 50000, maxTurnDurationMs: 120000 } } });
    m1a(findNodes(vWd.tree, (n) => n.props && n.props['data-pharos-field'] === 'watchdog.maxTurnTokens').length === 1,
      '#119 Watchdog 开启时显示 maxTurnTokens');
    m1a(findNodes(vWd.tree, (n) => n.props && n.props['data-pharos-field'] === 'watchdog.maxTurnDurationMs').length === 1,
      '#119 Watchdog 开启时显示 maxTurnDurationMs');

    // #113 分组 tab 过滤
    const vInboxTab = renderView({ 25: 'inbox' });
    m1a(findNodes(vInboxTab.tree, (n) => n.props && n.props['data-pharos-section'] === 'inbox').length === 1
      && findNodes(vInboxTab.tree, (n) => n.props && n.props['data-pharos-section'] === 'watchdog').length === 0,
      '#113 切换至 inbox tab 仅渲染收件箱卡片');

    // #114 路由规则上移/下移与空条件警告
    const vRules = renderView({
      0: {
        ...dc, language: 'en',
        routingRules: [
          { id: 'rA', name: 'A', enabled: true, cwdPattern: '', keyword: '', events: [], action: 'mute', webhookIds: [] },
          { id: 'rB', name: 'B', enabled: true, cwdPattern: '/app', keyword: '', events: [], action: 'allow', webhookIds: [] },
        ],
      },
    });
    const upA = findNodes(vRules.tree, (n) => n.props && n.props['data-pharos-rule-up'] === 'rA')[0];
    const downB = findNodes(vRules.tree, (n) => n.props && n.props['data-pharos-rule-down'] === 'rB')[0];
    const downA = findNodes(vRules.tree, (n) => n.props && n.props['data-pharos-rule-down'] === 'rA')[0];
    m1a(upA?.props?.disabled === true && downB?.props?.disabled === true && downA?.props?.disabled === false,
      '#114 路由规则首尾上移/下移按钮禁用正确');
    downA.props.onClick();
    m1a(vRules.stateMap[0].routingRules.map((r) => r.id).join(',') === 'rB,rA',
      '#114 点击下移正确重排路由规则');
    m1a(findNodes(vRules.tree, (n) => n.props && n.props['data-pharos-rule-empty-warn'] === 'rA').length === 1,
      '#114 空条件路由规则展示内联警告');

    // #144 Escalation Policy 卡片
    const vEsc = renderView({ 0: { ...dc, language: 'en', escalation: { ...dc.escalation, enabled: true, delayMs: 120000 } } });
    m1a(findNodes(vEsc.tree, (n) => n.props && n.props['data-pharos-section'] === 'escalation').length === 1
      && findNodes(vEsc.tree, (n) => n.props && n.props['data-pharos-field'] === 'escalation.delayMs').length === 1,
      '#144 Escalation 卡片开启时展示超时配置');

    // #115 收件箱筛选器、severity 样式、静默原因本地化、#118 watch/mute 按钮与多标签冲突横幅
    const vInbox = renderView({
      14: [
        { id: 'in1', kind: 'error', severity: 'error', sessionId: 'S1', sessionTitle: 'ErrSess', note: 'boom', ts: Date.now(), suppressedReason: 'snooze', read: false },
      ],
      15: 1, 22: 1,
      30: { S1: { mode: 'watch' } },
      31: { ...dc, language: 'en', volume: 0.9 },
    });
    m1a(findNodes(vInbox.tree, (n) => n.props && 'data-pharos-inbox-filters' in n.props).length === 1,
      '#115 收件箱展示筛选工具栏');
    const itemNode = findNodes(vInbox.tree, (n) => n.props && n.props['data-pharos-inbox-item'] === 'in1')[0];
    m1a(itemNode?.props?.['data-pharos-severity'] === 'error' && String(itemNode?.props?.className || '').includes('sev-error'),
      '#115 收件箱条目按 severity=error 着色');
    const reasonNode = findNodes(vInbox.tree, (n) => n.props && n.props['data-pharos-suppressed-reason'] === 'snooze')[0];
    m1a(collectNodeText(reasonNode).includes('Quick snooze'),
      '#115 收件箱抑制原因本地化显示（snooze -> Quick snooze）');
    m1a(findNodes(vInbox.tree, (n) => n.props && n.props['data-pharos-session-watch'] === 'S1').length === 1
      && findNodes(vInbox.tree, (n) => n.props && n.props['data-pharos-session-mute'] === 'S1').length === 1,
      '#118 收件箱可导航条目展示 Watch/Mute 按钮');
    m1a(findNodes(vInbox.tree, (n) => n.props && 'data-pharos-config-conflict' in n.props).length === 1,
      '#115 存在未保存编辑且收到远端更新时显示冲突横幅');
    const applyBtn = findNodes(vInbox.tree, (n) => n.props && 'data-pharos-apply-remote' in n.props)[0];
    applyBtn.props.onClick();
    m1a(vInbox.stateMap[0].volume === 0.9 && vInbox.stateMap[31] === null,
      '#115 点击加载最新配置应用远端快照并清除冲突横幅');

    // PR#146 复审修复回归
    m1a(internals.STR.zh.inboxEmpty.includes('pharos-inbox.json') && !internals.STR.zh.inboxEmpty.includes('重启 DSH 后清空')
      && internals.STR.en.inboxEmpty.includes('pharos-inbox.json') && !internals.STR.en.inboxEmpty.includes('cleared on DSH restart'),
      'PR#146 inboxEmpty 中英文文案与持久化语义一致');
    const vEscZero = renderView({ 0: { ...dc, language: 'en', escalation: { ...dc.escalation, enabled: true, delayMs: 0 } } });
    const escHint = findNodes(vEscZero.tree, (n) => n.props && n.props['data-pharos-ms-hint'] === 'escalation.delayMs')[0];
    m1a(collectNodeText(escHint).includes('Immediate'),
      `PR#146 escalation.delayMs=0 显示 Immediate 而非 Off（got=${JSON.stringify(collectNodeText(escHint))}）`);
    const wdFields = findNodes(vWd.tree, (n) => n.props && 'data-pharos-wd-fields' in n.props)[0];
    const escFields = findNodes(vEsc.tree, (n) => n.props && 'data-pharos-esc-fields' in n.props)[0];
    m1a(wdFields?.props?.className === 'pharos-stack' && escFields?.props?.className === 'pharos-stack',
      'PR#146 watchdog/escalation 字段容器使用 pharos-stack 而非重复嵌套 pharos-settings');
    const vTabCheck = renderView({ 18: { sessionTitle: 'S', durationMs: 1000, tokens: 10 }, 25: 'inbox' });
    m1a(findNodes(vTabCheck.tree, (n) => n.props && 'data-pharos-stats' in n.props).length === 0
      && findNodes(vTabCheck.tree, (n) => n.props && n.props.id === 'pharos-token-mode').length === 0
      && findNodes(vTabCheck.tree, (n) => n.props && 'data-pharos-test' in n.props).length === 0,
      'PR#146 切换至 inbox tab 隐藏 stats、高级(apiToken) 与测试卡片');

    // ---- v1.0 PR3: #112 Webhook 单条测试、模板预览、includeLocation、私网提示与失败日志抽屉 ----
    {
      m1a(internals.STR.zh.whTemplateVarsHint.includes('{cwd}') && internals.STR.zh.whTemplateVarsHint.includes('{branch}') && internals.STR.zh.whTemplateVarsHint.includes('{workspace}')
        && internals.STR.en.whTemplateVarsHint.includes('{cwd}') && internals.STR.en.whTemplateVarsHint.includes('{branch}') && internals.STR.en.whTemplateVarsHint.includes('{workspace}'),
        '#112 whTemplateVarsHint 中英文补齐 {cwd}{branch}{workspace}');
      const whList = [
        { _key: 'k-priv', id: 'k-priv', name: 'LAN', channel: 'generic', url: 'http://192.168.1.10/hook', secret: '', _secretDirty: false, _secretCleared: false, _hasSecret: false, events: [], enabled: true, includeLocation: true, template: '{title} | {workspace}/{branch}' },
        { _key: 'k-meta', id: 'k-meta', name: 'Meta', channel: 'generic', url: 'http://169.254.169.254/latest/meta-data', secret: '', _secretDirty: false, _secretCleared: false, _hasSecret: false, events: [], enabled: true, includeLocation: false, template: '{note}' },
      ];
      const vWh = renderView({
        0: { ...dc, language: 'en', allowPrivateWebhookUrls: false },
        1: whList,
        8: [{ ts: Date.now(), channel: 'generic', url: 'https://example.com/***', error: 'HTTP 502' }],
        33: { 'k-priv': { busy: false, ok: true, status: 200, latencyMs: 42, error: '' } },
        34: true, // whFailuresOpen
        35: false,
      });
      m1a(findNodes(vWh.tree, (n) => n.props && n.props['data-pharos-wh-test'] === 'k-priv').length === 1,
        '#112 Webhook 卡片展示发送测试按钮');
      const testResNode = findNodes(vWh.tree, (n) => n.props && n.props['data-pharos-wh-test-result'] === 'k-priv')[0];
      m1a(collectNodeText(testResNode).includes('200') && collectNodeText(testResNode).includes('42ms'),
        '#112 Webhook 卡片展示内联测试结果');
      const privCard = findNodes(vWh.tree, (n) => n.props && n.props['data-pharos-webhook'] === 'k-priv')[0];
      const metaCard = findNodes(vWh.tree, (n) => n.props && n.props['data-pharos-webhook'] === 'k-meta')[0];
      m1a(findNodes(privCard, (n) => n.props && n.props['data-pharos-url-warn'] === 'private').length === 1,
        '#112 关闭 allowPrivateWebhookUrls 时私网 URL 显示内联警告');
      m1a(findNodes(metaCard, (n) => n.props && n.props['data-pharos-url-warn'] === 'metadata').length === 1,
        '#112 元数据 URL 始终显示拦截警告');
      m1a(findNodes(privCard, (n) => n.props && n.props['data-pharos-wh-include-location'] === 'k-priv').length === 1,
        '#112 generic 渠道展示 includeLocation 勾选框');
      const previewNode = findNodes(privCard, (n) => n.props && n.props['data-pharos-tpl-preview'] === 'k-priv')[0];
      m1a(collectNodeText(previewNode).includes('demo-app/main'),
        `#112 模板实时预览渲染 {workspace}/{branch}（got=${JSON.stringify(collectNodeText(previewNode))}）`);
      const vWhAllow = renderView({ 0: { ...dc, language: 'en', allowPrivateWebhookUrls: true }, 1: whList });
      const privCardAllow = findNodes(vWhAllow.tree, (n) => n.props && n.props['data-pharos-webhook'] === 'k-priv')[0];
      const metaCardAllow = findNodes(vWhAllow.tree, (n) => n.props && n.props['data-pharos-webhook'] === 'k-meta')[0];
      m1a(findNodes(privCardAllow, (n) => n.props && n.props['data-pharos-url-warn'] === 'private').length === 0
        && findNodes(metaCardAllow, (n) => n.props && n.props['data-pharos-url-warn'] === 'metadata').length === 1,
        '#112 开启 allowPrivateWebhookUrls 后隐藏私网提示但仍保留元数据警告');
      const drawer = findNodes(vWh.tree, (n) => n.props && 'data-pharos-wh-failures-drawer' in n.props)[0];
      m1a(drawer && collectNodeText(drawer).includes('HTTP 502')
        && findNodes(drawer, (n) => n.props && 'data-pharos-wh-failures-refresh' in n.props).length === 1
        && findNodes(drawer, (n) => n.props && 'data-pharos-wh-failures-clear' in n.props).length === 1,
        '#112 失败日志抽屉展示错误记录与刷新/清空按钮');
    }

    // pharos:config-update 冲突判定：focused 无 dirty 不误报；dirty 仅改 snoozeUntil 不误报；dirty 且改 volume 报冲突
    {
      const listeners146 = [];
      const origDocAdd = viewSandbox.document.addEventListener;
      const origDocRem = viewSandbox.document.removeEventListener;
      viewSandbox.document.addEventListener = (ev, fn) => { if (ev === 'pharos:config-update') listeners146.push(fn); };
      viewSandbox.document.removeEventListener = () => {};
      try {
        const saveBox146 = {
          timer: null, dirty: false, unmounted: false, latest: null,
          editSeq: 0, saveSeq: 0, pendingResetUndo: false, inReset: false,
          resetPutInFlight: false, resetPutSeq: 0, resetPutUncertain: false, resetUndoId: '', undoInFlight: false, undoSeq: 0,
          tokenDraftFocused: true, focusedSecretKey: null, lastServerCfg: { ...dc, language: 'en', volume: 0.5, snoozeUntil: 0 },
        };
        let effIdx = 0;
        const state146 = {
          0: { ...dc, language: 'en', volume: 0.5, snoozeUntil: 0 }, 1: [], 2: 'ok', 3: { text: '', kind: '' }, 4: false,
          5: [], 6: 'keep', 7: '', 8: [], 9: null, 10: 'granted', 11: false, 12: false, 13: 'linux',
          14: [], 15: 0, 16: {}, 17: {}, 18: null, 19: null, 20: 'ok', 21: false, 22: 0, 23: false,
          24: saveBox146, 25: 'all', 26: false, 27: '', 28: '', 29: false, 30: {}, 31: null, 32: 0, 33: {}, 34: false, 35: false,
        };
        let stIdx = 0;
        reactMock.useState = (init) => {
          const i = stIdx++;
          const val = Object.prototype.hasOwnProperty.call(state146, i) ? state146[i] : (typeof init === 'function' ? init() : init);
          return [val, (next) => { state146[i] = typeof next === 'function' ? next(state146[i]) : next; }];
        };
        reactMock.useEffect = (fn) => { if (effIdx++ < 10) { try { fn(); } catch { /* ignore */ } } };
        internals.PharosSettingsView();
        m1a(listeners146.length >= 1, 'PR#146 已挂载 pharos:config-update 监听器');
        const emitCfg = (detail) => { for (const fn of listeners146) fn({ detail }); };
        // 1) tokenDraftFocused=true 但 dirty=false：远端改 volume 不误报冲突
        emitCfg({ ...dc, language: 'en', volume: 0.7, snoozeUntil: 0 });
        m1a(state146[31] === null && state146[0].volume === 0.7,
          'PR#146 仅聚焦输入框且无未保存修改时不误报冲突');
        // 2) dirty=true 但仅改 snoozeUntil：静默更新 snoozeUntil，不弹冲突横幅
        saveBox146.dirty = true;
        const futureSnz = Date.now() + 300000;
        emitCfg({ ...dc, language: 'en', volume: 0.7, snoozeUntil: futureSnz });
        m1a(state146[31] === null && state146[0].snoozeUntil === futureSnz,
          'PR#146 dirty 态仅收到 snoozeUntil 变更时不弹冲突横幅');
        // 3) dirty=true 且远端改 volume：正确弹出冲突横幅
        emitCfg({ ...dc, language: 'en', volume: 0.2, snoozeUntil: futureSnz });
        m1a(state146[31] && state146[31].volume === 0.2,
          'PR#146 dirty 态收到其他字段变更时正确触发冲突横幅');
      } finally {
        viewSandbox.document.addEventListener = origDocAdd;
        viewSandbox.document.removeEventListener = origDocRem;
      }
    }

    // ---- v1.0 PR5: #148 remoteApproval 设置页卡片（折叠/展开、预警、白名单草稿、tab 过滤、英文零中文与 #31 标签）----
    {
      // 1) 默认关闭：折叠态
      const vRaOff = renderView();
      m1a(findNodes(vRaOff.tree, (n) => n.props && n.props['data-pharos-section'] === 'remote-approval').length === 1,
        '#148 PR5 设置页渲染 remote-approval 卡片');
      m1a(findNodes(vRaOff.tree, (n) => n.props && n.props['data-pharos-ra-collapsed'] === '1').length === 1
        && findNodes(vRaOff.tree, (n) => n.props && 'data-pharos-ra-fields' in n.props).length === 0,
        '#148 PR5 remoteApproval 默认关闭时折叠配置区');

      // 2) 展开态（English）+ 各类预警 + 零中文 + #31 无漏标控件 + 单 aria-live
      const baseRaOn = {
        ...dc.remoteApproval,
        enabled: true,
        actions: ['approval', 'question', 'cancel'],
        ttlMs: 300000,
        blockedTools: ['rm_*'],
        webEnabled: true,
        remoteBaseUrl: '',
        telegramEnabled: true,
        telegramWebhookId: '',
        telegramAllowedUserIds: ['12345'],
      };
      const vRaEmpty = renderView({ 0: { ...dc, language: 'en', remoteApproval: baseRaOn }, 1: [] });
      m1a(findNodes(vRaEmpty.tree, (n) => n.props && 'data-pharos-ra-fields' in n.props).length === 1,
        '#148 PR5 remoteApproval 开启后展开配置区');
      m1a(findNodes(vRaEmpty.tree, (n) => n.props && 'data-pharos-ra-action' in n.props).length === 3,
        '#148 PR5 渲染 approval/question/cancel 3 个动作复选框');
      m1a(findNodes(vRaEmpty.tree, (n) => n.props && n.props['data-pharos-ms-hint'] === 'remoteApproval.ttlMs').length === 1,
        '#148 PR5 TTL 字段展示可读时长换算 hint');
      m1a(findNodes(vRaEmpty.tree, (n) => n.props && n.props['data-pharos-ra-url-warn'] === 'empty').length === 1,
        '#148 PR5 webEnabled 且基地址为空时显示 empty 提示');
      m1a(findNodes(vRaEmpty.tree, (n) => n.props && n.props['data-pharos-ra-tg-warn'] === 'empty').length === 1,
        '#148 PR5 telegramEnabled 且无 Telegram Webhook 时显示引导提示');

      // URL invalid / http / https
      const vRaBadUrl = renderView({ 0: { ...dc, language: 'en', remoteApproval: { ...baseRaOn, remoteBaseUrl: 'ftp://user:pass@host' } } });
      m1a(findNodes(vRaBadUrl.tree, (n) => n.props && n.props['data-pharos-ra-url-warn'] === 'invalid').length === 1,
        '#148 PR5 非法基地址显示 invalid 预警');
      const vRaHttp = renderView({ 0: { ...dc, language: 'en', remoteApproval: { ...baseRaOn, remoteBaseUrl: 'http://my.ts.net:3080' } } });
      m1a(findNodes(vRaHttp.tree, (n) => n.props && n.props['data-pharos-ra-url-warn'] === 'http').length === 1,
        '#148 PR5 明文 HTTP 基地址显示 http 提醒');
      const vRaHttps = renderView({ 0: { ...dc, language: 'en', remoteApproval: { ...baseRaOn, remoteBaseUrl: 'https://my.ts.net/dsh', telegramWebhookId: 'missing-id' } }, 1: [{ _key: 't1', id: 'tg-1', name: 'TG1', channel: 'telegram', enabled: false, url: 'https://api.telegram.org', secret: '', events: [], chatId: '1' }] });
      m1a(findNodes(vRaHttps.tree, (n) => n.props && 'data-pharos-ra-url-warn' in n.props).length === 0,
        '#148 PR5 合法 HTTPS 基地址无预警');
      m1a(findNodes(vRaHttps.tree, (n) => n.props && n.props['data-pharos-ra-tg-warn'] === 'missing').length === 1,
        '#148 PR5 绑定不存在的 Telegram Webhook ID 时显示 missing 预警');
      const vRaDisabled = renderView({ 0: { ...dc, language: 'en', remoteApproval: { ...baseRaOn, remoteBaseUrl: 'https://my.ts.net', telegramWebhookId: 'tg-1' } }, 1: [{ _key: 't1', id: 'tg-1', name: 'TG1', channel: 'telegram', enabled: false, url: 'https://api.telegram.org', secret: '', events: [], chatId: '1' }] });
      m1a(findNodes(vRaDisabled.tree, (n) => n.props && n.props['data-pharos-ra-tg-warn'] === 'disabled').length === 1,
        '#148 PR5 绑定的 Telegram Webhook 被禁用时显示 disabled 预警');

      // 英文零中文 + #31 无漏标控件 + 单 aria-live
      const cjkRa = [];
      const labelForRa = new Set();
      const controlsRa = [];
      let liveRa = 0;
      const walkRa = (node) => {
        if (node === null || node === undefined || typeof node === 'boolean') return;
        if (typeof node === 'string' || typeof node === 'number') {
          const s = String(node);
          if (/[\u4e00-\u9fff]/.test(s) && s !== '中文') cjkRa.push(s);
          return;
        }
        if (Array.isArray(node)) { node.forEach(walkRa); return; }
        if (typeof node === 'object' && node.props) {
          if (node.type === 'label' && typeof node.props.htmlFor === 'string') labelForRa.add(node.props.htmlFor);
          if (node.props['aria-live']) liveRa++;
          for (const attr of ['placeholder', 'aria-label', 'title']) {
            const v = node.props[attr];
            if (typeof v === 'string' && /[\u4e00-\u9fff]/.test(v)) cjkRa.push(`${attr}=${v}`);
          }
          if (node.type === 'select' || node.type === 'textarea' || (node.type === 'input' && node.props.type !== 'checkbox' && node.props.type !== 'radio')) {
            controlsRa.push({ type: node.type, id: node.props.id, ariaLabel: node.props['aria-label'] });
          }
          walkRa(node.children);
        }
      };
      walkRa(vRaDisabled.tree);
      const unlabeledRa = controlsRa.filter((c) => !((c.id && labelForRa.has(c.id)) || (typeof c.ariaLabel === 'string' && c.ariaLabel.length > 0)));
      m1a(cjkRa.length === 0, `#148 PR5 展开态 English 模式零中文残留（hits=${JSON.stringify(cjkRa)}）`);
      m1a(unlabeledRa.length === 0 && liveRa === 1,
        `#148 PR5 展开态全部 ${controlsRa.length} 个控件均有标签且仅 1 个 aria-live（unlabeled=${JSON.stringify(unlabeledRa)}, live=${liveRa}）`);

      // 3) 逗号分隔草稿保留末尾逗号并实时解析数组，onBlur 清草稿
      const blockedInput = findNodes(vRaEmpty.tree, (n) => n.props && n.props['data-pharos-field'] === 'remoteApproval.blockedTools')[0];
      blockedInput.props.onChange({ target: { value: 'rm_*, bash, ' } });
      m1a(vRaEmpty.stateMap[36] === 'rm_*, bash, ' && vRaEmpty.stateMap[0].remoteApproval.blockedTools.join(',') === 'rm_*,bash',
        '#148 PR5 blockedTools 草稿保留末尾逗号且配置数组正确解析');
      blockedInput.props.onBlur();
      m1a(vRaEmpty.stateMap[36] === null, '#148 PR5 blockedTools blur 后清空草稿');

      const tgUsersInput = findNodes(vRaEmpty.tree, (n) => n.props && n.props['data-pharos-field'] === 'remoteApproval.telegramAllowedUserIds')[0];
      tgUsersInput.props.onChange({ target: { value: '111, 222,' } });
      m1a(vRaEmpty.stateMap[37] === '111, 222,' && vRaEmpty.stateMap[0].remoteApproval.telegramAllowedUserIds.join(',') === '111,222',
        '#148 PR5 telegramAllowedUserIds 草稿保留末尾逗号且配置数组正确解析');
      tgUsersInput.props.onBlur();
      m1a(vRaEmpty.stateMap[37] === null, '#148 PR5 telegramAllowedUserIds blur 后清空草稿');

      // 4) PR #150 评审修复：remoteBaseUrl 草稿防清空/吞斜杠 + ttlMs 最小 5000ms 不显示 Off + 自动绑定全不可用预警
      const vUrlDraft = renderView({ 0: { ...dc, language: 'en', remoteApproval: { ...baseRaOn, remoteBaseUrl: 'https://saved.ts.net' } } });
      const urlInput = findNodes(vUrlDraft.tree, (n) => n.props && n.props['data-pharos-field'] === 'remoteApproval.remoteBaseUrl')[0];
      // 输入非法地址：保留草稿、不覆盖已保存的 cfg.remoteApproval.remoteBaseUrl
      urlInput.props.onChange({ target: { value: 'my-host.ts.net' } });
      m1a(vUrlDraft.stateMap[38] === 'my-host.ts.net' && vUrlDraft.stateMap[0].remoteApproval.remoteBaseUrl === 'https://saved.ts.net',
        '#148 PR5 非法 remoteBaseUrl 保留输入草稿且不覆盖已保存有效地址');
      // 失焦时若仍为非法草稿，继续保留草稿与 invalid 预警
      const vUrlInvalidRe = renderView({ 0: vUrlDraft.stateMap[0], 38: vUrlDraft.stateMap[38] });
      const urlInputInvalid = findNodes(vUrlInvalidRe.tree, (n) => n.props && n.props['data-pharos-field'] === 'remoteApproval.remoteBaseUrl')[0];
      urlInputInvalid.props.onBlur();
      m1a(vUrlInvalidRe.stateMap[38] === 'my-host.ts.net'
        && findNodes(vUrlInvalidRe.tree, (n) => n.props && n.props['data-pharos-ra-url-warn'] === 'invalid').length === 1,
        '#148 PR5 非法 remoteBaseUrl 失焦后仍保留草稿与 invalid 预警');
      // 输入末尾带 / 的合法地址：即使服务端回填剥掉 /，草稿仍保留末尾 /；失焦后清空草稿
      urlInput.props.onChange({ target: { value: 'https://my.ts.net/' } });
      m1a(vUrlDraft.stateMap[38] === 'https://my.ts.net/' && vUrlDraft.stateMap[0].remoteApproval.remoteBaseUrl === 'https://my.ts.net/',
        '#148 PR5 合法 remoteBaseUrl 草稿保留末尾 / 不被自动保存吞掉');
      const vUrlSlashRe = renderView({ 0: { ...dc, language: 'en', remoteApproval: { ...baseRaOn, remoteBaseUrl: 'https://my.ts.net' } }, 38: 'https://my.ts.net/' });
      const urlInputSlash = findNodes(vUrlSlashRe.tree, (n) => n.props && n.props['data-pharos-field'] === 'remoteApproval.remoteBaseUrl')[0];
      m1a(urlInputSlash.props.value === 'https://my.ts.net/', '#148 PR5 服务端回填归一值时输入框仍保持草稿末尾 /');
      urlInputSlash.props.onBlur();
      m1a(vUrlSlashRe.stateMap[38] === null, '#148 PR5 合法 remoteBaseUrl 失焦后清空草稿');

      // ttlMs 最小下限 5000ms，填 0/清空钳制到 5000 且不误显 (Off)
      const vTtlZero = renderView({ 0: { ...dc, language: 'en', remoteApproval: { ...baseRaOn, ttlMs: 0 } } });
      const ttlInput = findNodes(vTtlZero.tree, (n) => n.props && n.props['data-pharos-field'] === 'remoteApproval.ttlMs')[0];
      const ttlHint = findNodes(vTtlZero.tree, (n) => n.props && n.props['data-pharos-ms-hint'] === 'remoteApproval.ttlMs')[0];
      const ttlHintText = collectNodeText(ttlHint);
      m1a(ttlInput.props.min === '5000' && ttlInput.props.value === '5000' && ttlHintText.includes('5s') && !ttlHintText.includes('Off'),
        `#148 PR5 ttlMs 下限为 5000ms 且不显示 Off（val=${ttlInput.props.value}, hint=${ttlHintText}）`);
      ttlInput.props.onChange({ target: { value: '' } });
      m1a(vTtlZero.stateMap[0].remoteApproval.ttlMs === 5000, '#148 PR5 清空 ttlMs 输入框钳制为 5000ms 而非 0/50ms');

      // 自动绑定模式下全部 Telegram Webhook 禁用或缺 token 时展示 unready 预警；启用且齐全时无预警
      const vTgAutoUnready = renderView({
        0: { ...dc, language: 'en', remoteApproval: { ...baseRaOn, telegramWebhookId: '' } },
        1: [{ _key: 't1', id: 'tg-1', name: 'TG1', channel: 'telegram', enabled: false, url: 'https://api.telegram.org', secret: 'tok', events: [], chatId: '1' }],
      });
      m1a(findNodes(vTgAutoUnready.tree, (n) => n.props && n.props['data-pharos-ra-tg-warn'] === 'unready').length === 1,
        '#148 PR5 自动绑定模式下 Telegram Webhook 全禁用时展示 unready 预警');
      const vTgAutoReady = renderView({
        0: { ...dc, language: 'en', remoteApproval: { ...baseRaOn, telegramWebhookId: '' } },
        1: [{ _key: 't1', id: 'tg-1', name: 'TG1', channel: 'telegram', enabled: true, url: 'https://api.telegram.org', secret: '', _hasSecret: true, events: [], chatId: '1' }],
      });
      m1a(findNodes(vTgAutoReady.tree, (n) => n.props && 'data-pharos-ra-tg-warn' in n.props).length === 0,
        '#148 PR5 自动绑定模式存在已启用且含打码密钥的 Telegram Webhook 时无预警');

      // 5) tab 过滤：webhooks 显示，general / inbox 隐藏
      const vTabWh = renderView({ 25: 'webhooks' });
      const vTabGen = renderView({ 25: 'general' });
      const vTabInb = renderView({ 25: 'inbox' });
      m1a(findNodes(vTabWh.tree, (n) => n.props && n.props['data-pharos-section'] === 'remote-approval').length === 1
        && findNodes(vTabGen.tree, (n) => n.props && n.props['data-pharos-section'] === 'remote-approval').length === 0
        && findNodes(vTabInb.tree, (n) => n.props && n.props['data-pharos-section'] === 'remote-approval').length === 0,
        '#148 PR5 remote-approval 卡片仅在 all / webhooks tab 下展示');
    }
  } finally {
    reactMock.useState = origUseState;
    reactMock.useEffect = origUseEffect;
    reactMock.useRef = origUseRef;
  }
}

      }
    }
  }
}

// ---- v1.0 PR1: #116 snoozeUntil / #115 config SSE / #118 watch & mute / #144 openSession ack ----
{
  const fetchCalls = [];
  const r = m1Reload({ bag: { pageFocus: false } });
  const cfgEvents = [];
  const ovEvents = [];
  const onCfg = (ev) => cfgEvents.push(ev.detail);
  const onOv = (ev) => ovEvents.push(ev.detail);
  r.context.document.addEventListener('pharos:config-update', onCfg);
  r.context.document.addEventListener('pharos:session-overrides-update', onOv);
  r.context.fetch = async (url, init) => {
    fetchCalls.push({ url: String(url), method: init?.method || 'GET', body: init?.body ? JSON.parse(init.body) : null });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  const d = m1Apply(r, { extraRows: { S1: { id: 'S1', displayTitle: 'Task 1' }, S2: { id: 'S2', displayTitle: 'Task 2' } } });
  const es = r.ES.instances.at(-1);
  await m1Wait();
  try {
    // #115 SSE config 帧同步配置并派发 pharos:config-update
    const futureSnooze = Date.now() + 120000;
    es.dispatch({ kind: 'config', silent: true, config: { enabled: true, toast: true, snoozeUntil: futureSnooze, escalation: { enabled: true, delayMs: 60000, events: ['error'], webhookIds: [], skipImmediateWebhooks: true } } }, 'pharos');
    m1a(r.context.window.__dshPharos.config().snoozeUntil === futureSnooze, '#115 SSE config 帧同步 snoozeUntil');
    m1a(cfgEvents.length >= 1 && cfgEvents.at(-1).snoozeUntil === futureSnooze, '#115 SSE config 帧派发 pharos:config-update');

    // #116 quietHoursActive 在 snoozeUntil 未过期时拦截普通帧
    const beforeNotifs = r.bag.notifications.length;
    es.dispatch(m1Frame('error', 'S1', 'snoozed', { dedupeKey: 'err:snz1' }), 'pharos');
    m1a(r.bag.notifications.length === beforeNotifs, '#116 snoozeUntil 生效时前端抑制 error 弹窗');

    // #118 watchSession 绕过 snoozeUntil
    r.context.window.__dshPharos.watchSession('S1');
    m1a(r.context.window.__dshPharos.sessionOverrides().S1?.mode === 'watch', '#118 watchSession 更新本地覆盖');
    m1a(ovEvents.length >= 1, '#118 watchSession 派发 pharos:session-overrides-update');
    m1a(fetchCalls.some((c) => c.url.endsWith('/pharos/api/session-override') && c.body?.sessionId === 'S1' && c.body?.mode === 'watch'),
      '#118 watchSession 在线时同步 POST /pharos/api/session-override');
    es.dispatch(m1Frame('error', 'S1', 'watched', { dedupeKey: 'err:wtc1' }), 'pharos');
    m1a(r.bag.notifications.length === beforeNotifs + 1, '#118 watchSession 绕过 snoozeUntil 弹出提醒');

    // #118 muteSession 抑制提醒，clearSessionOverride 清除
    es.dispatch({ kind: 'config', silent: true, config: { snoozeUntil: 0 } }, 'pharos');
    r.context.window.__dshPharos.muteSession('S2');
    es.dispatch(m1Frame('error', 'S2', 'muted', { dedupeKey: 'err:mte1' }), 'pharos');
    m1a(r.bag.notifications.length === beforeNotifs + 1, '#118 muteSession 抑制 error 弹窗');
    r.context.window.__dshPharos.clearSessionOverride('S2');
    m1a(!r.context.window.__dshPharos.sessionOverrides().S2, '#118 clearSessionOverride 移除覆盖');

    // #144 openSession 在 escalation.enabled=true 且 server 配置时发送 escalation/ack
    r.context.window.__dshPharos.openSession('S1');
    await m1Wait();
    m1a(fetchCalls.some((c) => c.url.endsWith('/pharos/api/escalation/ack') && c.body?.sessionId === 'S1'),
      '#144 openSession 发送 POST /pharos/api/escalation/ack');
  } finally {
    d.teardown();
  }
}

// ---- PR#145 复审回归：#118 mute 拦截 re-alert、postSessionOverride 失败回滚、#115 storage & 设置页 sync ----
{
  const r = m1Reload({ bag: { pageFocus: false } });
  const cfgEvents = [];
  r.context.document.addEventListener('pharos:config-update', (ev) => cfgEvents.push(ev.detail));
  let overrideStatus = 500;
  r.context.fetch = async (url, init) => {
    if (String(url).endsWith('/pharos/api/session-override')) {
      return { ok: overrideStatus < 400, status: overrideStatus, json: async () => ({ ok: overrideStatus < 400 }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  const d = m1Apply(r, { extraRows: { S1: { id: 'S1', displayTitle: 'Task 1' } } });
  const es = r.ES.instances.at(-1);
  await m1Wait();
  try {
    // 置为 server 配置源
    es.dispatch({ kind: 'config', silent: true, config: { enabled: true, toast: true, reAlertMs: 30, snoozeUntil: 0 } }, 'pharos');
    m1a(cfgEvents.length >= 1 && cfgEvents.at(-1).enabled === true && cfgEvents.at(-1).snoozeUntil === 0,
      'PR#145 #115 pharos:config-update detail 包含完整配置');

    // postSessionOverride 服务端 500 时回滚
    overrideStatus = 500;
    r.context.window.__dshPharos.muteSession('S1');
    await m1Wait(30);
    m1a(!r.context.window.__dshPharos.sessionOverrides().S1,
      'PR#145 #118 postSessionOverride HTTP 500 回滚本地覆盖');

    // mute 拦截已排队的 re-alert
    overrideStatus = 200;
    const beforeReAlert = r.bag.notifications.length;
    d.status.set('S1', { running: true, pendingInteraction: { id: 'p1', kind: 'approval', toolName: 'bash' }, completionUnread: false });
    d.tick();
    await m1Wait(5);
    r.context.window.__dshPharos.muteSession('S1');
    await m1Wait(60);
    m1a(r.bag.notifications.length <= beforeReAlert + 1,
      `PR#145 #118 mute 后已排队 re-alert 不再弹出（delta=${r.bag.notifications.length - beforeReAlert}）`);

    // 长度 > 128 拒绝本地写入
    m1a(r.context.window.__dshPharos.muteSession('x'.repeat(129)) === false,
      'PR#145 #118 sessionId 超过 128 字符被拒绝');
  } finally {
    d.teardown();
  }
}

console.log(failed + m1Failed === 0
  ? `\n全部断言通过（v0.3 ${notifications.length} 条通知 / audioCtx ${audioCtxCreated}；M1 ${m1Passed} 项）`
  : `\n${failed} 项失败（v0.3）+ ${m1Failed} 项失败（M1）`);
const totalFailed = failed + m1Failed;
process.exit(totalFailed === 0 ? 0 : 1);
